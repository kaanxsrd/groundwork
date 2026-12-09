import { randomInt } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { toJsonValue } from "../audit/json.ts";
import {
  hmacSha256Parts,
  lazyPreviousSubkeys,
  lazySubkey,
  randomBase64Url,
} from "../internal/crypto.ts";
import { type GroundworkDatabase, jsonbParam, rowsOf, toNumber } from "../internal/db.ts";
import { type Duration, parseDuration } from "../internal/duration.ts";
import { GroundworkError } from "../internal/errors.ts";
import { assertTableColumns } from "../internal/table.ts";
import { createTelemetry, type SpanAttributes, traced } from "../internal/telemetry.ts";
import { isStorable } from "../internal/text.ts";
import { TOKEN_COLUMNS } from "../schema/tokens.ts";
import type {
  CodeDefinition,
  CodeFailureReason,
  CodeHandle,
  CodeResult,
  RevokeTarget,
  TokenDefinition,
  TokenFailureReason,
  TokenHandle,
  TokenInfo,
  TokenResult,
  Tokens,
  TokensOptions,
  TokenUse,
  UseOptions,
} from "./types.ts";

const PURPOSE_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
const SUBJECT_MAX = 500;
const TOKEN_BYTES = 32;
/** 32 bytes in base64url, without padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DIGITS = "0123456789";
/** No 0, 1, I, L or O, which look alike. */
const ALPHANUMERIC = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** Longer input is a guess that can't match: it's counted, but not hashed as given. */
const CODE_INPUT_MAX = 64;
const LIST_MAX = 100;
const CLEANUP_BATCH = 5_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ms = (column: string) => sql.raw(`(extract(epoch from ${column}) * 1000)::float8`);

/** Whether row `t` still works at `input.now`. */
const USABLE = sql.raw(`t.revoked_at is null and t.expires_at > input.now and t.uses < t.max_uses
  and (t.max_attempts is null or t.attempts < t.max_attempts)`);

/** Why row `t` doesn't work, in the order a person can do something about it. */
const REASON = sql.raw(`case
  when t.revoked_at is not null then 'revoked'
  when t.uses >= t.max_uses then 'used'
  when t.max_attempts is not null and t.attempts >= t.max_attempts then 'too_many_attempts'
  when t.expires_at <= input.now then 'expired'
  else 'used' end`);

const USE_COLUMNS = sql.raw(`t.id::text as id, t.subject, t.data::text as data, t.uses, t.max_uses,
  (extract(epoch from t.expires_at) * 1000)::float8 as expires_ms`);

function validPurpose(purpose: unknown): string {
  if (typeof purpose !== "string" || !PURPOSE_PATTERN.test(purpose)) {
    throw new GroundworkError(
      "invalid_config",
      `Invalid purpose ${JSON.stringify(purpose)}: use 1 to 100 letters, digits or _ . : - (for example "password-reset").`,
    );
  }
  return purpose;
}

function validSubject(subject: unknown): string {
  // Not cleaned like free text: two different subjects must never become one.
  if (
    typeof subject !== "string" ||
    subject === "" ||
    subject.length > SUBJECT_MAX ||
    !isStorable(subject)
  ) {
    throw new GroundworkError(
      "invalid_argument",
      `subject must be a non-empty string of at most ${SUBJECT_MAX} characters, without \\u0000 or a lone surrogate.`,
    );
  }
  return subject;
}

function boundedInt(
  value: unknown,
  label: string,
  min: number,
  max: number,
  code: "invalid_config" | "invalid_argument",
): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new GroundworkError(
      code,
      `${label} must be an integer from ${min} to ${max.toLocaleString("en-US")}.`,
    );
  }
  return value as number;
}

function lifetime(
  value: unknown,
  label: string,
  code: "invalid_config" | "invalid_argument",
): number {
  try {
    return parseDuration(value as Duration, { label, minMs: 1_000 });
  } catch (error) {
    if (error instanceof GroundworkError && error.code !== code) {
      throw new GroundworkError(code, error.message, { cause: error });
    }
    throw error;
  }
}

function useOptions(options: UseOptions | undefined): UseOptions {
  if (options === undefined) return {};
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_argument", "Options must be an object, such as { tx }.");
  }
  return options;
}

interface UseRow {
  id: string;
  subject: string;
  data: string | null;
  uses: unknown;
  max_uses: unknown;
  expires_ms: unknown;
}

function useOf<TData>(row: UseRow): TokenUse<TData> {
  return {
    ok: true,
    id: row.id,
    subject: row.subject,
    data: row.data === null ? null : (JSON.parse(row.data) as TData),
    uses: toNumber(row.uses),
    maxUses: toNumber(row.max_uses),
    expiresAt: new Date(toNumber(row.expires_ms)),
  };
}

/**
 * One-time tokens for links and short codes to type, stored only as HMACs, used at most as often
 * as allowed even under concurrent use, with a cap on wrong guesses for codes.
 *
 * ```ts
 * const tokens = createTokens({ db, table: tokensTable, secret });
 * const passwordReset = tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
 * const { token } = await passwordReset.issue(user.id, { data: { email: user.email } });
 * const result = await passwordReset.consume(tokenFromLink);
 * if (!result.ok) return showError(result.reason); // "expired", "used", …
 * ```
 */
export function createTokens(options: TokensOptions): Tokens {
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_config", "createTokens needs { db, table, secret }.");
  }
  const { db, table, clock } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, TOKEN_COLUMNS, "tokens table from groundworkTables()");
  if (options.secret === undefined) {
    throw new GroundworkError("invalid_config", "createTokens needs the app secret.");
  }
  const telemetry = createTelemetry(options.opentelemetry);
  /** What a span says about a use: the purpose, and whether it worked or why not. */
  const outcome =
    (purpose: string) =>
    (result: { ok: boolean; reason?: string }): SpanAttributes => ({
      "groundwork.token.purpose": purpose,
      "groundwork.token.ok": result.ok,
      ...(result.reason === undefined ? {} : { "groundwork.token.reason": result.reason }),
    });
  const subkey = lazySubkey(options.secret, "tokens");
  const previousSubkeys = lazyPreviousSubkeys(options.previousSecrets, "tokens");
  const defined = new Set<string>();

  const now = (): SQL => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);
  const interval = (msValue: number) => sql`make_interval(secs => ${msValue / 1000}::float8)`;

  /** The hash under the current secret first, then under each previous one. */
  function hashes(parts: readonly string[]): string[] {
    return [subkey(), ...previousSubkeys()].map((key) =>
      hmacSha256Parts(key, parts).toString("hex"),
    );
  }
  const hashList = (values: readonly string[]) =>
    sql.join(
      values.map((value) => sql`${value}::text`),
      sql`, `,
    );
  const dataParam = (data: unknown): SQL =>
    data === undefined ? sql`null::jsonb` : jsonbParam(JSON.stringify(toJsonValue(data)));

  function define(purpose: string): string {
    const checked = validPurpose(purpose);
    if (defined.has(checked)) {
      throw new GroundworkError("invalid_config", `Tokens for "${checked}" are already defined.`);
    }
    defined.add(checked);
    return checked;
  }

  function issueOptions(given: unknown): {
    data?: unknown;
    expiresIn?: Duration;
    maxUses?: number;
    tx?: GroundworkDatabase;
  } {
    if (given === undefined) return {};
    if (typeof given !== "object" || given === null) {
      throw new GroundworkError("invalid_argument", "issue()'s options must be an object.");
    }
    return given as never;
  }

  async function insert(
    target: GroundworkDatabase,
    values: {
      kind: "token" | "code";
      purpose: string;
      subject: string;
      hash: string;
      data: unknown;
      maxUses: number;
      maxAttempts: number | null;
      lifetimeMs: number;
    },
  ): Promise<{ id: string; expiresAt: Date }> {
    // A new code replaces the subject's previous ones, used and expired ones too: only the latest
    // code is ever unrevoked, so it's the one a failed guess is explained by.
    const replace =
      values.kind === "code"
        ? sql`, replaced as (
            update ${table} as t set revoked_at = input.now from input
            where t.kind = 'code' and t.purpose = ${values.purpose}::text
              and t.subject = ${values.subject}::text and t.revoked_at is null
            returning 1
          )`
        : sql``;
    const [row] = rowsOf<{ id: string; expires_ms: unknown }>(
      await target.execute(sql`
        with input as materialized (select ${now()} as now)${replace}
        insert into ${table} (kind, purpose, subject, hash, data, max_uses, max_attempts, expires_at, created_at)
        select ${values.kind}::text, ${values.purpose}::text, ${values.subject}::text, ${values.hash}::text,
          ${dataParam(values.data)}, ${values.maxUses}::int, ${values.maxAttempts}::int,
          input.now + ${interval(values.lifetimeMs)}, input.now
        from input
        returning id::text as id, ${ms("expires_at")} as expires_ms`),
    );
    if (!row) throw new Error("issue inserted no token");
    return { id: row.id, expiresAt: new Date(toNumber(row.expires_ms)) };
  }

  async function revoke(target: GroundworkDatabase, where: SQL): Promise<number> {
    const rows = rowsOf(
      await target.execute(sql`
        with input as materialized (select ${now()} as now)
        update ${table} as t set revoked_at = input.now
        from input
        where ${where} and ${USABLE}
        returning 1`),
    );
    return rows.length;
  }

  function revokeTarget(purpose: string, given: RevokeTarget): SQL | null {
    if (typeof given !== "object" || given === null) {
      throw new GroundworkError("invalid_argument", "revoke() needs { id } or { subject }.");
    }
    if ("id" in given && given.id !== undefined) {
      if (typeof given.id !== "string") {
        throw new GroundworkError("invalid_argument", "id must be a string.");
      }
      // An id that can't be one matches nothing.
      if (!UUID.test(given.id)) return null;
      return sql`t.id = ${given.id}::uuid and t.purpose = ${purpose}::text`;
    }
    if ("subject" in given) {
      return sql`t.subject = ${validSubject(given.subject)}::text and t.purpose = ${purpose}::text`;
    }
    throw new GroundworkError("invalid_argument", "revoke() needs { id } or { subject }.");
  }

  async function list<TData>(purpose: string, subject: unknown): Promise<TokenInfo<TData>[]> {
    const checked = validSubject(subject);
    const rows = rowsOf<Record<string, unknown>>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        select t.id::text as id, t.kind, t.purpose, t.subject, t.data::text as data, t.uses,
          t.max_uses, t.attempts, t.max_attempts, ${ms("t.created_at")} as created_ms,
          ${ms("t.expires_at")} as expires_ms
        from ${table} as t, input
        where t.subject = ${checked}::text and t.purpose = ${purpose}::text and ${USABLE}
        order by t.created_at desc, t.id desc
        limit ${LIST_MAX}`),
    );
    return rows.map((row) => ({
      id: String(row.id),
      kind: row.kind === "code" ? "code" : "token",
      purpose: String(row.purpose),
      subject: String(row.subject),
      data: row.data === null ? null : (JSON.parse(String(row.data)) as TData),
      uses: toNumber(row.uses),
      maxUses: toNumber(row.max_uses),
      attempts: toNumber(row.attempts),
      maxAttempts: row.max_attempts === null ? null : toNumber(row.max_attempts),
      createdAt: new Date(toNumber(row.created_ms)),
      expiresAt: new Date(toNumber(row.expires_ms)),
    }));
  }

  return {
    define<TData = unknown>(purpose: string, definition: TokenDefinition = {}): TokenHandle<TData> {
      if (typeof definition !== "object" || definition === null) {
        throw new GroundworkError("invalid_config", "A token definition must be an object.");
      }
      const checked = define(purpose);
      const defaultLifetimeMs = lifetime(
        definition.expiresIn ?? "1h",
        `expiresIn of "${checked}"`,
        "invalid_config",
      );
      const defaultMaxUses =
        definition.maxUses === undefined
          ? 1
          : boundedInt(
              definition.maxUses,
              `maxUses of "${checked}"`,
              1,
              1_000_000,
              "invalid_config",
            );
      const hashesOf = (token: string) => hashes(["token", checked, token]);

      async function find(
        token: unknown,
        given: UseOptions | undefined,
        use: boolean,
      ): Promise<TokenResult<TData>> {
        if (typeof token !== "string") {
          throw new GroundworkError("invalid_argument", "The token must be a string.");
        }
        const target = useOptions(given).tx ?? db;
        // Not one of ours: no need to ask the database.
        if (!TOKEN_PATTERN.test(token)) return { ok: false, reason: "not_found" };
        const candidates = hashList(hashesOf(token));
        const mine = sql`t.kind = 'token' and t.purpose = ${checked}::text and t.hash in (${candidates})`;
        const [row] = rowsOf<UseRow>(
          await target.execute(
            use
              ? sql`
                with input as materialized (select ${now()} as now)
                update ${table} as t set uses = t.uses + 1, used_at = input.now
                from input
                where ${mine} and ${USABLE}
                returning ${USE_COLUMNS}`
              : sql`
                with input as materialized (select ${now()} as now)
                select ${USE_COLUMNS} from ${table} as t, input
                where ${mine} and ${USABLE}`,
          ),
        );
        if (row) return useOf<TData>(row);
        const [failed] = rowsOf<{ reason: TokenFailureReason }>(
          await target.execute(sql`
            with input as materialized (select ${now()} as now)
            select ${REASON} as reason from ${table} as t, input
            where ${mine}
            limit 1`),
        );
        return { ok: false, reason: failed?.reason ?? "not_found" };
      }

      return {
        purpose: checked,
        async issue(subject, given) {
          const issue = issueOptions(given);
          const lifetimeMs =
            issue.expiresIn === undefined
              ? defaultLifetimeMs
              : lifetime(issue.expiresIn, "expiresIn", "invalid_argument");
          const maxUses =
            issue.maxUses === undefined
              ? defaultMaxUses
              : boundedInt(issue.maxUses, "maxUses", 1, 1_000_000, "invalid_argument");
          const token = randomBase64Url(TOKEN_BYTES);
          const [hash] = hashesOf(token);
          const issued = await insert(issue.tx ?? db, {
            kind: "token",
            purpose: checked,
            subject: validSubject(subject),
            hash: hash as string,
            data: issue.data,
            maxUses,
            maxAttempts: null,
            lifetimeMs,
          });
          return { ...issued, token };
        },
        consume: traced(
          telemetry,
          "groundwork.token.consume",
          (token: string, given?: UseOptions) => find(token, given, true),
          { result: outcome(checked) },
        ),
        check: traced(
          telemetry,
          "groundwork.token.check",
          (token: string, given?: UseOptions) => find(token, given, false),
          { result: outcome(checked) },
        ),
        async revoke(target, given) {
          const where = revokeTarget(checked, target);
          return where === null ? 0 : revoke(useOptions(given).tx ?? db, where);
        },
        list: (subject) => list<TData>(checked, subject),
      };
    },

    defineCode<TData = unknown>(
      purpose: string,
      definition: CodeDefinition = {},
    ): CodeHandle<TData> {
      if (typeof definition !== "object" || definition === null) {
        throw new GroundworkError("invalid_config", "A code definition must be an object.");
      }
      const checked = define(purpose);
      const defaultLifetimeMs = lifetime(
        definition.expiresIn ?? "10m",
        `expiresIn of "${checked}"`,
        "invalid_config",
      );
      const length =
        definition.length === undefined
          ? 6
          : boundedInt(definition.length, `length of "${checked}"`, 4, 12, "invalid_config");
      const alphabetName = definition.alphabet ?? "digits";
      if (alphabetName !== "digits" && alphabetName !== "alphanumeric") {
        throw new GroundworkError(
          "invalid_config",
          `alphabet of "${checked}" must be "digits" or "alphanumeric".`,
        );
      }
      const alphabet = alphabetName === "digits" ? DIGITS : ALPHANUMERIC;
      const maxAttempts =
        definition.maxAttempts === undefined
          ? 5
          : boundedInt(
              definition.maxAttempts,
              `maxAttempts of "${checked}"`,
              1,
              100,
              "invalid_config",
            );
      /** What a person typed, as the code was made: without spaces or dashes, letters in upper case. */
      const normalize = (code: string) => {
        const bare = code.replace(/[\s-]/g, "");
        return alphabetName === "alphanumeric" ? bare.toUpperCase() : bare;
      };
      const hashesOf = (subject: string, code: string) => hashes(["code", checked, subject, code]);

      const handle: CodeHandle<TData> = {
        purpose: checked,
        async issue(subject, given) {
          const issue = issueOptions(given);
          if (issue.maxUses !== undefined) {
            throw new GroundworkError(
              "invalid_argument",
              "A code is used once; it takes no maxUses.",
            );
          }
          const lifetimeMs =
            issue.expiresIn === undefined
              ? defaultLifetimeMs
              : lifetime(issue.expiresIn, "expiresIn", "invalid_argument");
          const checkedSubject = validSubject(subject);
          let code = "";
          for (let i = 0; i < length; i++) code += alphabet[randomInt(alphabet.length)];
          const [hash] = hashesOf(checkedSubject, code);
          const issued = await insert(issue.tx ?? db, {
            kind: "code",
            purpose: checked,
            subject: checkedSubject,
            hash: hash as string,
            data: issue.data,
            maxUses: 1,
            maxAttempts,
            lifetimeMs,
          });
          return { ...issued, code };
        },

        async consume(subject, code, given): Promise<CodeResult<TData>> {
          const checkedSubject = validSubject(subject);
          if (typeof code !== "string") {
            throw new GroundworkError("invalid_argument", "The code must be a string.");
          }
          const target = useOptions(given).tx ?? db;
          const typed = normalize(code);
          // Too long to be a code: still a guess, but one that can't match.
          const candidates = hashList(
            typed.length > CODE_INPUT_MAX ? ["-"] : hashesOf(checkedSubject, typed),
          );
          const mine = sql`t.kind = 'code' and t.purpose = ${checked}::text and t.subject = ${checkedSubject}::text`;
          const [row] = rowsOf<
            UseRow & { matched: unknown; attempts: unknown; max_attempts: unknown }
          >(
            await target.execute(sql`
              with input as materialized (select ${now()} as now),
              latest as (
                select t.id from ${table} as t, input
                where ${mine} and ${USABLE}
                order by t.created_at desc, t.id desc
                limit 1
              )
              update ${table} as t set
                uses = t.uses + case when t.hash in (${candidates}) then 1 else 0 end,
                attempts = t.attempts + case when t.hash in (${candidates}) then 0 else 1 end,
                used_at = case when t.hash in (${candidates}) then input.now else t.used_at end
              from latest, input
              where t.id = latest.id and ${USABLE}
              returning ${USE_COLUMNS}, case when t.hash in (${candidates}) then 1 else 0 end as matched,
                t.attempts, t.max_attempts`),
          );
          if (row) {
            if (toNumber(row.matched) === 1) return useOf<TData>(row);
            const attemptsLeft = Math.max(0, toNumber(row.max_attempts) - toNumber(row.attempts));
            return {
              ok: false,
              reason: attemptsLeft > 0 ? "wrong_code" : "too_many_attempts",
              attemptsLeft,
            };
          }
          // No code works: say why, from the one most likely to be the latest.
          const [failed] = rowsOf<{ reason: CodeFailureReason }>(
            await target.execute(sql`
              with input as materialized (select ${now()} as now)
              select ${REASON} as reason from ${table} as t, input
              where ${mine}
              order by (t.revoked_at is null) desc, t.created_at desc, t.id desc
              limit 1`),
          );
          return { ok: false, reason: failed?.reason ?? "not_found", attemptsLeft: 0 };
        },

        async revoke(target, given) {
          const where = revokeTarget(checked, target);
          return where === null ? 0 : revoke(useOptions(given).tx ?? db, where);
        },
        list: (subject) => list<TData>(checked, subject),
      };
      return {
        ...handle,
        consume: traced(telemetry, "groundwork.code.consume", handle.consume, {
          result: outcome(checked),
        }),
      };
    },

    async revokeAll(subject, given) {
      return revoke(useOptions(given).tx ?? db, sql`t.subject = ${validSubject(subject)}::text`);
    },

    async cleanup(cleanupOptions = {}) {
      const ageMs = parseDuration(cleanupOptions.olderThan ?? "1d", { label: "olderThan" });
      let total = 0;
      for (;;) {
        // Rows that stopped working before then: expired, revoked, or used up. Skip rows a use
        // is updating, and check again on the row being deleted.
        const stale = sql.raw(`(c.expires_at <= input.before or c.revoked_at <= input.before
          or (c.uses >= c.max_uses and c.used_at <= input.before))`);
        const [row] = rowsOf<{ deleted: unknown }>(
          await db.execute(sql`
            with input as materialized (select ${now()} - ${interval(ageMs)} as before),
            doomed as (
              select c.id from ${table} as c, input
              where ${stale}
              limit ${CLEANUP_BATCH}
              for update of c skip locked
            ),
            deleted as (
              delete from ${table} as c using doomed, input
              where c.id = doomed.id and ${stale}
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
