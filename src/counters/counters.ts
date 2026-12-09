import { type SQL, sql } from "drizzle-orm";
import { type GroundworkDatabase, rowsOf, toNumber } from "../internal/db.ts";
import { parseDuration } from "../internal/duration.ts";
import { GroundworkError, isGroundworkError } from "../internal/errors.ts";
import { assertTableColumns } from "../internal/table.ts";
import { storableId } from "../internal/text.ts";
import { assertTimezone } from "../jobs/cron.ts";
import { COUNTER_COLUMNS } from "../schema/counters.ts";
import type {
  Counter,
  CounterOptions,
  CounterPeriod,
  CounterPoint,
  CounterRange,
  CounterRank,
  Counters,
  CountersOptions,
  CounterWriteOptions,
  QuotaOptions,
  QuotaResult,
  QuotaUsage,
} from "./types.ts";

const NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;
const PERIODS: readonly CounterPeriod[] = ["hour", "day", "week", "month", "all"];
const MAX_SERIES = 1_000;
const MAX_TOP = 1_000;
const PRUNE_BATCH = 5_000;

const ms = (column: string) => `(extract(epoch from ${column}) * 1000)::float8`;
const HOUR_MS = 3_600_000;

/**
 * Time zones Postgres reads the way JavaScript does: `"UTC"`, or a tzdata name with a slash.
 * Postgres reads an offset such as `"+03:00"` the POSIX way (as UTC-3), and a name that is also
 * an abbreviation, such as `"CET"` or `"EST"`, as a fixed offset with no summer time, while
 * `Intl` reads both as the zone they look like. Buckets would then start at different times
 * in the database and in the app.
 */
const SAFE_ZONE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;

function validDate(value: unknown, label: string): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new GroundworkError("invalid_argument", `${label} must be a valid Date.`);
  }
  return value.toISOString();
}

function validSubject(subject: unknown, label = "subject"): string {
  if (typeof subject !== "string" || subject === "" || subject.length > 500) {
    throw new GroundworkError(
      "invalid_argument",
      `${label} must be a non-empty string of at most 500 characters.`,
    );
  }
  return storableId(subject, label);
}

/**
 * Counters per subject in time buckets, in your Postgres: activity per day, money earned per
 * week, a leaderboard for the month.
 *
 * ```ts
 * const earned = counters.counter({ name: "economy.earned", period: "day", timezone: "Europe/Istanbul", keep: "100d" });
 * await earned.add(`guild:${guildId}:user:${userId}`, 250);
 * const board = await earned.top({ prefix: `guild:${guildId}:`, from: weekAgo, limit: 10 });
 * ```
 */
export function createCounters(options: CountersOptions): Counters {
  const { db, table, clock } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, COUNTER_COLUMNS, "counters table from groundworkTables()");
  const now = (): SQL => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);

  return {
    counter(counterOptions: CounterOptions): Counter {
      if (typeof counterOptions !== "object" || counterOptions === null) {
        throw new GroundworkError("invalid_config", "counter needs { name, period }.");
      }
      const { name, period } = counterOptions;
      if (typeof name !== "string" || !NAME.test(name)) {
        throw new GroundworkError(
          "invalid_config",
          `Invalid counter name ${JSON.stringify(name)}: use 1 to 128 letters, digits or _ . : / - (for example "economy.earned").`,
        );
      }
      if (!PERIODS.includes(period)) {
        throw new GroundworkError(
          "invalid_config",
          `Counter "${name}" needs a period: ${PERIODS.map((p) => `"${p}"`).join(", ")}.`,
        );
      }
      const timezone = assertTimezone(
        counterOptions.timezone ?? "UTC",
        `timezone of counter "${name}"`,
      );
      if (!SAFE_ZONE.test(timezone)) {
        throw new GroundworkError(
          "invalid_config",
          `The timezone of counter "${name}" must be "UTC" or a name such as "Europe/Paris", not ${JSON.stringify(timezone)}: Postgres reads offsets and abbreviations differently from JavaScript.`,
        );
      }
      let keepMs: number | null = null;
      if (counterOptions.keep !== undefined) {
        if (period === "all") {
          throw new GroundworkError(
            "invalid_config",
            `Counter "${name}" counts all time, so it has nothing to keep for a while; remove keep.`,
          );
        }
        try {
          keepMs = parseDuration(counterOptions.keep, {
            label: `keep of counter "${name}"`,
            minMs: 1,
          });
        } catch (error) {
          // A counter is defined at startup, so a bad keep is a configuration error.
          if (!isGroundworkError(error)) throw error;
          throw new GroundworkError("invalid_config", error.message);
        }
      }

      /** The start of the bucket `at` (an SQL timestamptz) falls in. */
      const bucketOf = (at: SQL): SQL =>
        period === "all"
          ? sql`'1970-01-01T00:00:00Z'::timestamptz`
          : sql`date_trunc(${period}::text, ${at}, ${timezone}::text)`;
      const length = period === "all" ? null : sql.raw(`interval '1 ${period}'`);
      /**
       * When a bucket starting at `bucket` may be pruned. Days and longer end in local time, as
       * months and DST make their lengths vary. An hour is an hour: in local time, the repeated
       * hour of a DST change would end when the second one does.
       */
      const expiresAt = (bucket: SQL): SQL => {
        if (keepMs === null || length === null) return sql`null::timestamptz`;
        const keep = sql`${keepMs}::float8 * interval '1 millisecond'`;
        return period === "hour"
          ? sql`(${bucket}) + interval '1 hour' + ${keep}`
          : sql`((((${bucket}) at time zone ${timezone}::text) + ${length}) at time zone ${timezone}::text) + ${keep}`;
      };
      /** When a bucket starting at `bucket` ends, in local time as for `expiresAt`. */
      const endOf = (bucket: SQL): SQL => {
        if (length === null) return sql`null::timestamptz`;
        return period === "hour"
          ? sql`(${bucket}) + interval '1 hour'`
          : sql`(((${bucket}) at time zone ${timezone}::text) + ${length}) at time zone ${timezone}::text`;
      };
      const quotaOf = (used: number, limit: number, endsMs: unknown): QuotaUsage => ({
        used,
        limit,
        remaining: Math.max(0, limit - used),
        resetsAt: endsMs === null || endsMs === undefined ? null : new Date(toNumber(endsMs)),
      });
      const validLimit = (given: unknown): number => {
        if (typeof given !== "object" || given === null) {
          throw new GroundworkError("invalid_argument", "A quota needs { limit }.");
        }
        const { limit } = given as { limit?: unknown };
        if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
          throw new GroundworkError(
            "invalid_argument",
            "limit must be a finite number, 0 or more.",
          );
        }
        return limit;
      };
      /** The current bucket's total and when it ends, read in a statement of its own. */
      async function current(
        who: string,
        target: GroundworkDatabase,
      ): Promise<{ value: number; endsMs: unknown }> {
        const [row] = rowsOf<{ value: unknown; ends_ms: unknown }>(
          await target.execute(sql`
            with input as materialized (select ${bucketOf(now())} as bucket)
            select (
                select c.value from ${table} c
                where c.name = ${name}::text and c.subject = ${who}::text and c.bucket = input.bucket
              ) as value,
              (extract(epoch from ${endOf(sql`input.bucket`)}) * 1000)::float8 as ends_ms
            from input`),
        );
        const value = row?.value;
        return {
          value: value === null || value === undefined ? 0 : toNumber(value),
          endsMs: row?.ends_ms ?? null,
        };
      }
      const range = (input: CounterRange | undefined, required: boolean): SQL[] => {
        if (period === "all") return [];
        const conditions: SQL[] = [];
        if (input?.from !== undefined || required) {
          conditions.push(
            sql`c.bucket >= ${bucketOf(sql`${validDate(input?.from, "from")}::timestamptz`)}`,
          );
        }
        const to = input?.to === undefined ? now() : sql`${validDate(input.to, "to")}::timestamptz`;
        if (input?.from !== undefined || input?.to !== undefined || required) {
          conditions.push(sql`c.bucket <= ${bucketOf(to)}`);
        }
        return conditions;
      };
      const where = (subject: string | null, conditions: SQL[]) =>
        sql.join(
          [
            sql`c.name = ${name}::text`,
            ...(subject === null ? [] : [sql`c.subject = ${subject}::text`]),
            ...conditions,
          ],
          sql` and `,
        );

      return {
        name,
        period,
        timezone,

        async add(subject, amount = 1, writeOptions: CounterWriteOptions = {}) {
          const who = validSubject(subject);
          if (typeof amount !== "number" || !Number.isFinite(amount)) {
            throw new GroundworkError("invalid_argument", "amount must be a finite number.");
          }
          const at =
            writeOptions.at === undefined
              ? now()
              : sql`${validDate(writeOptions.at, "at")}::timestamptz`;
          const [row] = rowsOf<{ value: unknown }>(
            await (writeOptions.tx ?? db).execute(sql`
              with input as materialized (select ${bucketOf(at)} as bucket, ${now()} as now)
              insert into ${table} as c (name, subject, bucket, value, updated_at, expires_at)
              select ${name}::text, ${who}::text, input.bucket, ${amount}::float8, input.now,
                ${expiresAt(sql`input.bucket`)}
              from input
              on conflict (name, subject, bucket) do update
                set value = c.value + excluded.value, updated_at = excluded.updated_at,
                  expires_at = excluded.expires_at
              returning c.value`),
          );
          return row ? toNumber(row.value) : amount;
        },

        async consume(subject, quotaOptions: QuotaOptions): Promise<QuotaResult> {
          const who = validSubject(subject);
          const limit = validLimit(quotaOptions);
          const amount = quotaOptions.amount ?? 1;
          if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
            throw new GroundworkError(
              "invalid_argument",
              "amount must be a finite number above 0.",
            );
          }
          const target = quotaOptions.tx ?? db;
          // Only a total that stays within the limit is written; a first use is checked too.
          const [row] = rowsOf<{ value: unknown; ends_ms: unknown }>(
            await target.execute(sql`
              with input as materialized (select ${bucketOf(now())} as bucket, ${now()} as now)
              insert into ${table} as c (name, subject, bucket, value, updated_at, expires_at)
              select ${name}::text, ${who}::text, input.bucket, ${amount}::float8, input.now,
                ${expiresAt(sql`input.bucket`)}
              from input
              where ${amount}::float8 <= ${limit}::float8
              on conflict (name, subject, bucket) do update
                set value = c.value + excluded.value, updated_at = excluded.updated_at,
                  expires_at = excluded.expires_at
                where c.value + excluded.value <= ${limit}::float8
              returning c.value, (extract(epoch from ${endOf(sql`c.bucket`)}) * 1000)::float8 as ends_ms`),
          );
          if (row) return { allowed: true, ...quotaOf(toNumber(row.value), limit, row.ends_ms) };
          // Denied: report the total as it is now, in a statement that sees the latest commits.
          const standing = await current(who, target);
          return { allowed: false, ...quotaOf(standing.value, limit, standing.endsMs) };
        },

        async usage(subject, usageOptions) {
          const who = validSubject(subject);
          const limit = validLimit(usageOptions);
          const { value, endsMs } = await current(who, db);
          return quotaOf(value, limit, endsMs);
        },

        async get(subject, getOptions = {}) {
          const who = validSubject(subject);
          const at =
            getOptions.at === undefined
              ? now()
              : sql`${validDate(getOptions.at, "at")}::timestamptz`;
          const [row] = rowsOf<{ value: unknown }>(
            await db.execute(sql`
              select c.value from ${table} c
              where ${where(who, [sql`c.bucket = ${bucketOf(at)}`])}`),
          );
          return row ? toNumber(row.value) : 0;
        },

        async series(subject, seriesRange) {
          const who = validSubject(subject);
          if (typeof seriesRange !== "object" || seriesRange === null) {
            throw new GroundworkError("invalid_argument", "series needs { from }.");
          }
          const from = sql`${validDate(seriesRange.from, "from")}::timestamptz`;
          const to =
            seriesRange.to === undefined
              ? now()
              : sql`${validDate(seriesRange.to, "to")}::timestamptz`;
          if (period === "all") {
            const [row] = rowsOf<{ value: unknown }>(
              await db.execute(sql`select c.value from ${table} c where ${where(who, [])}`),
            );
            return [{ start: new Date(0), value: row ? toNumber(row.value) : 0 }];
          }
          if (period === "hour") {
            // Checked here, as the hourly steps below are made before the limit applies.
            const toMs = seriesRange.to?.getTime() ?? (clock?.now() ?? new Date()).getTime();
            if (toMs - (seriesRange.from as Date).getTime() > (MAX_SERIES + 1) * HOUR_MS) {
              throw new GroundworkError(
                "invalid_argument",
                `series covers more than ${MAX_SERIES} buckets; narrow from and to.`,
              );
            }
          }
          // Days and longer are stepped in local time, so a day stays a local day across DST.
          // Hours are the buckets add() puts instants in, found from points every 15 minutes
          // (every UTC offset is a multiple of that): stepping local time would merge the two
          // hours a clock change repeats, and repeat the hour it skips.
          const steps =
            period === "hour"
              ? sql`
              steps as (
                select candidate.start from (
                  select date_trunc('hour', point, ${timezone}::text) as start
                  from bounds, generate_series(bounds.first, bounds.until, interval '15 minutes') as point
                  union select bounds.last from bounds
                ) candidate, bounds
                where candidate.start >= bounds.first and candidate.start <= bounds.last
              )`
              : sql`
              steps as (
                select (local at time zone ${timezone}::text) as start
                from bounds, generate_series(
                  bounds.first at time zone ${timezone}::text,
                  bounds.last at time zone ${timezone}::text,
                  ${length}
                ) as local
              )`;
          const rows = rowsOf<{ start: unknown; value: unknown; buckets: unknown }>(
            await db.execute(sql`
              with bounds as materialized (
                select ${bucketOf(from)} as first, ${bucketOf(to)} as last, ${to} as until
              ),
              ${steps}
              select ${sql.raw(ms("steps.start"))} as start, coalesce(c.value, 0) as value,
                (select count(*) from steps)::int as buckets
              from steps
              left join ${table} c on c.name = ${name}::text and c.subject = ${who}::text and c.bucket = steps.start
              order by steps.start
              limit ${MAX_SERIES + 1}`),
          );
          if (rows.length > MAX_SERIES) {
            throw new GroundworkError(
              "invalid_argument",
              `series covers more than ${MAX_SERIES} buckets; narrow from and to.`,
            );
          }
          return rows.map(
            (row): CounterPoint => ({
              start: new Date(toNumber(row.start)),
              value: toNumber(row.value),
            }),
          );
        },

        async total(subject, totalRange) {
          const who = validSubject(subject);
          const [row] = rowsOf<{ total: unknown }>(
            await db.execute(sql`
              select coalesce(sum(c.value), 0)::float8 as total from ${table} c
              where ${where(who, range(totalRange, false))}`),
          );
          return row ? toNumber(row.total) : 0;
        },

        async top(topOptions = {}) {
          const limit = topOptions.limit ?? 10;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TOP) {
            throw new GroundworkError(
              "invalid_argument",
              `limit must be an integer from 1 to ${MAX_TOP}.`,
            );
          }
          const conditions = range(topOptions, false);
          if (topOptions.prefix !== undefined) {
            const prefix = validSubject(topOptions.prefix, "prefix");
            const pattern = `${prefix.replace(/[!%_]/g, (c) => `!${c}`)}%`;
            conditions.push(sql`c.subject like ${pattern}::text escape '!'`);
          }
          const rows = rowsOf<{ subject: string; value: unknown }>(
            await db.execute(sql`
              select c.subject, sum(c.value)::float8 as value from ${table} c
              where ${where(null, conditions)}
              group by c.subject
              order by sum(c.value) desc, c.subject
              limit ${limit}`),
          );
          return rows.map(
            (row): CounterRank => ({ subject: row.subject, value: toNumber(row.value) }),
          );
        },

        async reset(subject, resetOptions = {}) {
          const who = validSubject(subject);
          const rows = rowsOf(
            await (resetOptions.tx ?? db).execute(
              sql`delete from ${table} c where ${where(who, [])} returning 1`,
            ),
          );
          return rows.length;
        },
      };
    },

    async prune() {
      let total = 0;
      for (;;) {
        // Skip rows a concurrent add is updating; re-check expiry on the row we delete.
        const [row] = rowsOf<{ deleted: unknown }>(
          await db.execute(sql`
            with input as materialized (select ${now()} as now),
            doomed as (
              select candidate.name, candidate.subject, candidate.bucket
              from ${table} candidate, input
              where candidate.expires_at <= input.now
              limit ${PRUNE_BATCH}
              for update of candidate skip locked
            ),
            deleted as (
              delete from ${table} t using doomed, input
              where t.name = doomed.name and t.subject = doomed.subject and t.bucket = doomed.bucket
                and t.expires_at <= input.now
              returning 1
            )
            select count(*)::int as deleted from deleted`),
        );
        const deleted = row ? toNumber(row.deleted) : 0;
        total += deleted;
        if (deleted < PRUNE_BATCH) return total;
      }
    },
  };
}
