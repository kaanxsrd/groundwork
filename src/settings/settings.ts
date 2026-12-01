import { sql } from "drizzle-orm";
import { toJsonValue } from "../audit/json.ts";
import type { AuditActor } from "../audit/types.ts";
import { type GroundworkDatabase, jsonbParam, rowsOf, toNumber } from "../internal/db.ts";
import { parseDuration } from "../internal/duration.ts";
import { GroundworkError, isGroundworkError } from "../internal/errors.ts";
import { type StandardSchemaV1, validateWith } from "../internal/standard-schema.ts";
import { assertTableColumns } from "../internal/table.ts";
import { storable, storableId } from "../internal/text.ts";
import { SETTINGS_COLUMNS } from "../schema/settings.ts";
import type {
  Settings,
  SettingsDefinition,
  SettingsHandle,
  SettingsOptions,
  SettingsRecord,
  SettingsWriteOptions,
} from "./types.ts";

const NAMESPACE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const SYSTEM: AuditActor = { type: "system" };
/**
 * Tries when a concurrent change moved the version, before giving up with `conflict`. Each retry
 * waits a random moment first, so writers racing for one scope spread out instead of colliding
 * again. groundwork only needs `execute()` (Neon's HTTP driver has no transactions), so this is
 * optimistic rather than a lock.
 */
const MAX_ROUNDS = 10;
const BACKOFF_MS = 8;

const pause = (round: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.random() * BACKOFF_MS * round));

const ms = (column: string) => `(extract(epoch from ${column}) * 1000)::float8`;

type Json = Record<string, unknown>;

function isPlain(value: unknown): value is Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Deep merge: objects merge key by key, anything else (arrays included) replaces, `undefined`
 * leaves a key as it is, and `null` removes it.
 */
function merge(base: unknown, patch: unknown): unknown {
  if (!isPlain(patch)) return patch;
  const out: Json = isPlain(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete out[key];
      continue;
    }
    out[key] = isPlain(value) ? merge(out[key], value) : value;
  }
  return out;
}

/**
 * The change's actor, checked as the audit log checks it, so a change the audit log would refuse
 * is refused before it's stored, not after.
 */
function validActor(actor: unknown): AuditActor {
  if (actor === undefined) return SYSTEM;
  if (typeof actor !== "object" || actor === null) {
    throw new GroundworkError("invalid_argument", "actor must be { type, id?, label? }.");
  }
  const { type, id, label } = actor as AuditActor;
  if (typeof type !== "string" || type === "") {
    throw new GroundworkError("invalid_argument", "actor.type must be a non-empty string.");
  }
  storableId(type, "actor.type");
  if (typeof id === "string") storableId(id, "actor.id");
  else if (id !== undefined && id !== null && !(typeof id === "number" && Number.isFinite(id))) {
    throw new GroundworkError("invalid_argument", "actor.id must be a string or a number.");
  }
  if (label !== undefined && label !== null && typeof label !== "string") {
    throw new GroundworkError("invalid_argument", "actor.label must be a string.");
  }
  return actor as AuditActor;
}

function actorName(actor: AuditActor): string | null {
  const id = actor.id ?? actor.label;
  return storable(id === undefined || id === null ? actor.type : `${actor.type}:${id}`);
}

function validScope(scope: unknown): string {
  if (typeof scope !== "string" || scope === "" || scope.length > 500) {
    throw new GroundworkError(
      "invalid_argument",
      "scope must be a non-empty string of at most 500 characters.",
    );
  }
  return storableId(scope, "scope");
}

interface Stored {
  value: Json;
  version: number;
  updatedAt: Date | null;
  updatedBy: string | null;
}

/**
 * Settings per scope (a guild, a user), stored as JSON over defaults, checked against a schema,
 * changed by merging patches.
 *
 * ```ts
 * const guildSettings = settings.define("guild", { schema: GuildSettings, defaults: { prefix: "!", modRoles: [] } });
 * await guildSettings.patch(guildId, { prefix: "?" }, { actor: { type: "user", id: userId } });
 * const { prefix } = await guildSettings.get(guildId);
 * ```
 */
export function createSettings(options: SettingsOptions): Settings {
  const { db, table, clock, onChange } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, SETTINGS_COLUMNS, "settings table from groundworkTables()");
  const now = () => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);
  const defined = new Set<string>();

  function define(
    namespace: string,
    definition: SettingsDefinition<object> & { readonly schema?: StandardSchemaV1 },
  ): SettingsHandle<object> {
    if (typeof namespace !== "string" || !NAMESPACE.test(namespace)) {
      throw new GroundworkError(
        "invalid_config",
        `Invalid settings namespace ${JSON.stringify(namespace)}: use 1 to 128 letters, digits or _ . : / - (for example "guild").`,
      );
    }
    if (defined.has(namespace)) {
      throw new GroundworkError("invalid_config", `Settings "${namespace}" are already defined.`);
    }
    if (typeof definition !== "object" || definition === null || !isPlain(definition.defaults)) {
      throw new GroundworkError(
        "invalid_config",
        `Settings "${namespace}" need defaults: a plain object.`,
      );
    }
    const schema = definition.schema;
    if (schema !== undefined && typeof schema?.["~standard"]?.validate !== "function") {
      throw new GroundworkError(
        "invalid_config",
        `The schema of settings "${namespace}" isn't a Standard Schema (zod, valibot, arktype…).`,
      );
    }
    let cacheMs: number | null = null;
    if (definition.cache !== undefined) {
      try {
        cacheMs = parseDuration(definition.cache, {
          label: `cache of settings "${namespace}"`,
          minMs: 1,
        });
      } catch (error) {
        if (!isGroundworkError(error)) throw error;
        throw new GroundworkError("invalid_config", error.message);
      }
    }
    const defaults = toJsonValue(definition.defaults) as Json;
    defined.add(namespace);
    /**
     * What was stored, not the value built from it: every read builds its own value, so callers
     * never share objects with the cache, the defaults or each other.
     */
    const cache = new Map<string, { stored: Stored; until: number }>();
    /**
     * Bumped by every change this instance makes and every invalidate(). A read only caches what
     * it read if nothing bumped it meanwhile, so a read that started before a change can't put
     * the old value back.
     */
    let generation = 0;

    /** Defaults plus `stored`, checked against the schema. A new object every time. */
    async function effective(stored: Json, what: "argument" | "stored", scope: string) {
      const value = merge(structuredClone(defaults), structuredClone(stored));
      if (schema === undefined) return value as object;
      const checked = await validateWith(schema, value);
      if (checked.ok) return checked.value as object;
      throw new GroundworkError(
        what === "argument" ? "invalid_argument" : "invalid_config",
        what === "argument"
          ? `Invalid ${namespace} settings: ${checked.message}`
          : `The stored ${namespace} settings of ${JSON.stringify(scope)} no longer match the schema: ${checked.message}. Patch or reset them.`,
      );
    }

    /**
     * The settings a change starts from, for `onChange`: like `effective`, but stored settings the
     * schema no longer accepts are returned as they are, so a patch or a reset can still fix them.
     */
    async function lenient(stored: Json, scope: string) {
      try {
        return await effective(stored, "stored", scope);
      } catch (error) {
        if (!isGroundworkError(error)) throw error;
        return merge(structuredClone(defaults), structuredClone(stored)) as object;
      }
    }

    async function read(scope: string, tx: GroundworkDatabase | undefined): Promise<Stored> {
      const [row] = rowsOf<{
        value: string;
        version: unknown;
        updated_at: unknown;
        updated_by: string | null;
      }>(
        await (tx ?? db).execute(sql`
          select s.value::text as value, s.version, ${sql.raw(ms("s.updated_at"))} as updated_at, s.updated_by
          from ${table} s where s.namespace = ${namespace}::text and s.scope = ${scope}::text`),
      );
      if (!row) return { value: {}, version: 0, updatedAt: null, updatedBy: null };
      const value = JSON.parse(row.value) as unknown;
      return {
        value: isPlain(value) ? value : {},
        version: toNumber(row.version),
        updatedAt: new Date(toNumber(row.updated_at)),
        updatedBy: row.updated_by,
      };
    }

    async function recordOf(stored: Stored, scope: string): Promise<SettingsRecord<object>> {
      return {
        value: await effective(stored.value, "stored", scope),
        version: stored.version,
        updatedAt: stored.updatedAt,
        updatedBy: stored.updatedBy,
      };
    }

    /** Caches `stored` unless the cache already has a newer version. */
    function remember(scope: string, stored: Stored) {
      if (cacheMs === null) return;
      const current = cache.get(scope);
      if (current && current.stored.version > stored.version) return;
      cache.set(scope, { stored, until: Date.now() + cacheMs });
    }

    /** After a change: cache what was written, or forget the scope if it was in a transaction. */
    function changed(scope: string, stored: Stored, tx: GroundworkDatabase | undefined) {
      generation++;
      // A change in the caller's transaction may still roll back, so it isn't cached.
      if (tx === undefined) remember(scope, stored);
      else cache.delete(scope);
    }

    /** Writes `next` if the row is still at `version`. Returns the new version, or null if it moved. */
    async function write(
      scope: string,
      next: Json,
      version: number,
      actor: AuditActor,
      tx: GroundworkDatabase | undefined,
    ): Promise<{ version: number; updatedAt: Date } | null> {
      const json = jsonbParam(JSON.stringify(next));
      const by = actorName(actor);
      const target = tx ?? db;
      const rows = rowsOf<{ version: unknown; updated_at: unknown }>(
        await target.execute(
          version === 0
            ? sql`
              insert into ${table} as s (namespace, scope, value, version, updated_at, updated_by)
              values (${namespace}::text, ${scope}::text, ${json}, 1, ${now()}, ${by}::text)
              on conflict (namespace, scope) do nothing
              returning s.version, ${sql.raw(ms("s.updated_at"))} as updated_at`
            : sql`
              update ${table} as s set value = ${json}, version = s.version + 1,
                updated_at = ${now()}, updated_by = ${by}::text
              where s.namespace = ${namespace}::text and s.scope = ${scope}::text and s.version = ${version}::int
              returning s.version, ${sql.raw(ms("s.updated_at"))} as updated_at`,
        ),
      );
      const [row] = rows;
      return row
        ? { version: toNumber(row.version), updatedAt: new Date(toNumber(row.updated_at)) }
        : null;
    }

    /** Read, change, write if unchanged; a concurrent change is merged with by trying again. */
    async function change(
      scope: unknown,
      next: (stored: Json) => Json,
      writeOptions: SettingsWriteOptions,
    ): Promise<object> {
      const key = validScope(scope);
      const actor = validActor(writeOptions.actor);
      if (
        writeOptions.version !== undefined &&
        (!Number.isSafeInteger(writeOptions.version) || writeOptions.version < 0)
      ) {
        throw new GroundworkError("invalid_argument", "version must be an integer of 0 or more.");
      }
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (round > 0) await pause(round);
        const stored = await read(key, writeOptions.tx);
        if (writeOptions.version !== undefined && writeOptions.version !== stored.version) {
          throw new GroundworkError(
            "conflict",
            `The ${namespace} settings of ${JSON.stringify(key)} changed (version ${stored.version}, not ${writeOptions.version}).`,
          );
        }
        const nextStored = toJsonValue(next(stored.value)) as Json;
        const after = await effective(nextStored, "argument", key);
        const before = await lenient(stored.value, key);
        const written = await write(key, nextStored, stored.version, actor, writeOptions.tx);
        if (written === null) {
          if (writeOptions.version !== undefined) {
            throw new GroundworkError(
              "conflict",
              `The ${namespace} settings of ${JSON.stringify(key)} changed while this change was made.`,
            );
          }
          continue;
        }
        changed(
          key,
          {
            value: nextStored,
            version: written.version,
            updatedAt: written.updatedAt,
            updatedBy: actorName(actor),
          },
          writeOptions.tx,
        );
        await onChange?.({
          type: "update",
          namespace,
          scope: key,
          before,
          after,
          version: written.version,
          actor,
          tx: writeOptions.tx,
        });
        return after;
      }
      throw new GroundworkError(
        "conflict",
        `The ${namespace} settings of ${JSON.stringify(key)} kept changing while this change was made; try again.`,
      );
    }

    async function cachedRecord(
      scope: unknown,
      tx: GroundworkDatabase | undefined,
    ): Promise<SettingsRecord<object>> {
      const key = validScope(scope);
      if (tx === undefined && cacheMs !== null) {
        const hit = cache.get(key);
        if (hit && hit.until > Date.now()) return recordOf(hit.stored, key);
      }
      const started = generation;
      const stored = await read(key, tx);
      if (tx === undefined && generation === started) remember(key, stored);
      return recordOf(stored, key);
    }

    return {
      namespace,

      async get(scope, getOptions = {}) {
        return (await cachedRecord(scope, getOptions.tx)).value;
      },

      record(scope, recordOptions = {}) {
        return cachedRecord(scope, recordOptions.tx);
      },

      patch(scope, patch, writeOptions = {}) {
        if (!isPlain(patch)) {
          throw new GroundworkError("invalid_argument", "patch must be a plain object.");
        }
        return change(scope, (stored) => merge(stored, patch) as Json, writeOptions);
      },

      set(scope, value, writeOptions = {}) {
        if (!isPlain(value)) {
          throw new GroundworkError("invalid_argument", "value must be a plain object.");
        }
        // Nulls mean "use the default", as in a patch.
        return change(scope, () => merge({}, value) as Json, writeOptions);
      },

      async reset(scope, resetOptions = {}) {
        const key = validScope(scope);
        const actor = validActor(resetOptions.actor);
        // The row stays, emptied, so its version keeps counting up: a version read before the
        // reset never matches the settings after it.
        const [row] = rowsOf<{ before: string; version: unknown; updated_at: unknown }>(
          await (resetOptions.tx ?? db).execute(sql`
            with prior as (
              select p.value::text as value from ${table} p
              where p.namespace = ${namespace}::text and p.scope = ${key}::text and p.value <> '{}'::jsonb
              for update
            )
            update ${table} as s set value = '{}'::jsonb, version = s.version + 1,
              updated_at = ${now()}, updated_by = ${actorName(actor)}::text
            from prior
            where s.namespace = ${namespace}::text and s.scope = ${key}::text
            returning prior.value as before, s.version, ${sql.raw(ms("s.updated_at"))} as updated_at`),
        );
        if (row === undefined) return false;
        const version = toNumber(row.version);
        changed(
          key,
          {
            value: {},
            version,
            updatedAt: new Date(toNumber(row.updated_at)),
            updatedBy: actorName(actor),
          },
          resetOptions.tx,
        );
        const before = JSON.parse(row.before) as unknown;
        await onChange?.({
          type: "reset",
          namespace,
          scope: key,
          before: await lenient(isPlain(before) ? before : {}, key),
          after: await effective({}, "stored", key),
          version,
          actor,
          tx: resetOptions.tx,
        });
        return true;
      },

      invalidate(scope) {
        generation++;
        if (scope === undefined) cache.clear();
        else cache.delete(scope);
      },
    };
  }

  return { define: define as Settings["define"] };
}
