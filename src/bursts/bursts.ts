import { type SQL, sql } from "drizzle-orm";
import { rowsOf, toNumber } from "../internal/db.ts";
import { parseDuration } from "../internal/duration.ts";
import { GroundworkError, isGroundworkError } from "../internal/errors.ts";
import { assertTableColumns } from "../internal/table.ts";
import { storableId } from "../internal/text.ts";
import { BURST_COLUMNS } from "../schema/bursts.ts";
import type {
  BurstDetector,
  BurstDetectorOptions,
  BurstStatus,
  Bursts,
  BurstsOptions,
} from "./types.ts";

const NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;
const CLEANUP_BATCH = 5_000;
/** The member of the row that marks a tripped detector. Members are never empty. */
const TRIP = "";

const ms = (column: string) => `(extract(epoch from ${column}) * 1000)::float8`;

function validId(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "" || value.length > 500) {
    throw new GroundworkError(
      "invalid_argument",
      `${label} must be a non-empty string of at most 500 characters.`,
    );
  }
  return storableId(value, label);
}

function configDuration(value: unknown, label: string): number {
  try {
    return parseDuration(value as never, { label, minMs: 1 });
  } catch (error) {
    // Detectors are defined at startup, so a bad duration is a configuration error.
    if (!isGroundworkError(error)) throw error;
    throw new GroundworkError("invalid_config", error.message);
  }
}

const dateOrNull = (value: unknown) =>
  value === null || value === undefined ? null : new Date(toNumber(value));

/**
 * Burst detection: trips when `threshold` different members hit a scope within `window`, such as
 * ten accounts joining a guild within ten seconds, and stays tripped for `hold` after the burst.
 *
 * ```ts
 * const joins = bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
 * const raid = await joins.hit(guildId, memberId);
 * if (raid.trippedNow) await alertModerators(guildId, raid.members);
 * if (raid.tripped) await quarantine(memberId);
 * ```
 */
export function createBursts(options: BurstsOptions): Bursts {
  const { db, table, clock } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, BURST_COLUMNS, "bursts table from groundworkTables()");
  const now = (): SQL => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);
  const interval = (msValue: number) => sql`make_interval(secs => ${msValue / 1000}::float8)`;

  return {
    detector(detectorOptions: BurstDetectorOptions): BurstDetector {
      if (typeof detectorOptions !== "object" || detectorOptions === null) {
        throw new GroundworkError("invalid_config", "detector needs { name, threshold, window }.");
      }
      const { name, threshold } = detectorOptions;
      if (typeof name !== "string" || !NAME.test(name)) {
        throw new GroundworkError(
          "invalid_config",
          `Invalid burst detector name ${JSON.stringify(name)}: use 1 to 128 letters, digits or _ . : / - (for example "raid.joins").`,
        );
      }
      if (!Number.isSafeInteger(threshold) || threshold < 2 || threshold > 100_000) {
        throw new GroundworkError(
          "invalid_config",
          `The threshold of burst detector "${name}" must be a whole number from 2 to 100000.`,
        );
      }
      const windowMs = configDuration(detectorOptions.window, `window of burst detector "${name}"`);
      const holdMs =
        detectorOptions.hold === undefined
          ? windowMs
          : configDuration(detectorOptions.hold, `hold of burst detector "${name}"`);
      const maxMembers = detectorOptions.maxMembers ?? 100;
      if (!Number.isSafeInteger(maxMembers) || maxMembers < 1 || maxMembers > 1_000) {
        throw new GroundworkError(
          "invalid_config",
          `maxMembers of burst detector "${name}" must be a whole number from 1 to 1000.`,
        );
      }

      // A name can't contain "|", so the name and the scope can't run into each other.
      const keyOf = (scope: unknown) => `${name}|${validId(scope, "scope")}`;

      /** The count, any live trip, and the window's members when it's tripped or at the threshold. */
      async function state(key: string): Promise<{
        count: number;
        heldUntil: Date | null;
        nowMs: number;
        members: string[];
      }> {
        const [row] = rowsOf<{
          n: unknown;
          held_until: unknown;
          now_ms: unknown;
          members: string | null;
        }>(
          await db.execute(sql`
            with input as materialized (select ${now()} as now),
            recent as (
              select count(*)::int as n from ${table} b, input
              where b.key = ${key}::text and b.member <> ${TRIP}::text and b.expires_at > input.now
            ),
            held as (
              select s.expires_at from ${table} s, input
              where s.key = ${key}::text and s.member = ${TRIP}::text and s.expires_at > input.now
            )
            select r.n,
              (select ${sql.raw(ms("held.expires_at"))} from held) as held_until,
              (select ${sql.raw(ms("input.now"))} from input) as now_ms,
              case when r.n >= ${threshold}::int or exists (select 1 from held) then (
                select coalesce(json_agg(m.member order by m.at desc, m.member), '[]')::text
                from (
                  select b.member, b.at from ${table} b, input
                  where b.key = ${key}::text and b.member <> ${TRIP}::text and b.expires_at > input.now
                  order by b.at desc, b.member
                  limit ${maxMembers}::int
                ) m
              ) end as members
            from recent r`),
        );
        return {
          count: row ? toNumber(row.n) : 0,
          heldUntil: dateOrNull(row?.held_until),
          nowMs: toNumber(row?.now_ms),
          members: row?.members ? (JSON.parse(row.members) as string[]) : [],
        };
      }

      /**
       * Trips the detector, or extends a trip, holding the trip row's lock so exactly one caller
       * learns it tripped it: the one that inserted the row, or revived an expired one.
       */
      async function trip(key: string): Promise<{ fresh: boolean; until: Date }> {
        const [row] = rowsOf<{
          inserted_until: unknown;
          updated_until: unknown;
          prior_until: unknown;
          now_ms: unknown;
        }>(
          await db.execute(sql`
            with input as materialized (select ${now()} as now),
            prior as materialized (
              select t.expires_at from ${table} t
              where t.key = ${key}::text and t.member = ${TRIP}::text
              for update
            ),
            inserted as (
              insert into ${table} as t (key, member, at, expires_at)
              select ${key}::text, ${TRIP}::text, input.now, input.now + ${interval(holdMs)} from input
              where not exists (select 1 from prior)
              on conflict (key, member) do nothing
              returning t.expires_at
            ),
            updated as (
              update ${table} as t set
                at = case when t.expires_at <= input.now then input.now else t.at end,
                expires_at = greatest(t.expires_at, input.now + ${interval(holdMs)})
              from input
              where t.key = ${key}::text and t.member = ${TRIP}::text and exists (select 1 from prior)
              returning t.expires_at
            )
            select
              (select ${sql.raw(ms("inserted.expires_at"))} from inserted) as inserted_until,
              (select ${sql.raw(ms("updated.expires_at"))} from updated) as updated_until,
              (select ${sql.raw(ms("prior.expires_at"))} from prior) as prior_until,
              (select ${sql.raw(ms("input.now"))} from input) as now_ms`),
        );
        const nowMs = toNumber(row?.now_ms);
        const inserted = dateOrNull(row?.inserted_until);
        const updated = dateOrNull(row?.updated_until);
        const prior = dateOrNull(row?.prior_until);
        // Neither: another hit inserted the row while this one waited, so the trip is theirs.
        return {
          fresh: inserted !== null || (prior !== null && prior.getTime() <= nowMs),
          until: inserted ?? updated ?? new Date(nowMs + holdMs),
        };
      }

      return {
        name,
        threshold,

        async hit(scope, member) {
          const key = keyOf(scope);
          const who = validId(member, "member");
          // Committed before counting, so of hits made at the same moment, the last to commit
          // counts all the others.
          await db.execute(sql`
            with input as materialized (select ${now()} as now)
            insert into ${table} as b (key, member, at, expires_at)
            select ${key}::text, ${who}::text, input.now, input.now + ${interval(windowMs)} from input
            on conflict (key, member) do update set
              at = greatest(b.at, excluded.at),
              expires_at = greatest(b.expires_at, excluded.expires_at)`);
          const seen = await state(key);
          if (seen.count < threshold) {
            const tripped = seen.heldUntil !== null;
            return {
              count: seen.count,
              tripped,
              trippedNow: false,
              until: seen.heldUntil,
              members: tripped ? seen.members : [],
            };
          }
          const tripped = await trip(key);
          return {
            count: seen.count,
            tripped: true,
            trippedNow: tripped.fresh,
            until: tripped.until,
            members: seen.members,
          };
        },

        async status(scope): Promise<BurstStatus> {
          const seen = await state(keyOf(scope));
          const tripped = seen.heldUntil !== null;
          return {
            count: seen.count,
            tripped,
            until: seen.heldUntil,
            members: tripped ? seen.members : [],
          };
        },

        async reset(scope) {
          const [row] = rowsOf<{ deleted: unknown }>(
            await db.execute(sql`
              with deleted as (delete from ${table} b where b.key = ${keyOf(scope)}::text returning 1)
              select count(*)::int as deleted from deleted`),
          );
          return row ? toNumber(row.deleted) : 0;
        },
      } satisfies BurstDetector;
    },

    async cleanup() {
      let total = 0;
      for (;;) {
        // Skip rows a concurrent hit is updating; re-check expiry on the row we delete.
        const [row] = rowsOf<{ deleted: unknown }>(
          await db.execute(sql`
            with input as materialized (select ${now()} as now),
            doomed as (
              select candidate.key, candidate.member
              from ${table} candidate, input
              where candidate.expires_at <= input.now
              limit ${CLEANUP_BATCH}
              for update of candidate skip locked
            ),
            deleted as (
              delete from ${table} t using doomed, input
              where t.key = doomed.key and t.member = doomed.member and t.expires_at <= input.now
              returning 1
            )
            select count(*)::int as deleted from deleted`),
        );
        const deleted = row ? toNumber(row.deleted) : 0;
        total += deleted;
        if (deleted < CLEANUP_BATCH) return total;
      }
    },
  };
}
