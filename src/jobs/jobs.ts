import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { type SQL, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { toJsonValue } from "../audit/json.ts";
import type { Clock } from "../internal/clock.ts";
import {
  type GroundworkDatabase,
  jsonbParam,
  pgCode,
  pgMessage,
  rowsOf,
  toNumber,
} from "../internal/db.ts";
import { type Duration, isDuration, MAX_TIMER_MS, parseDuration } from "../internal/duration.ts";
import { errorText, GroundworkError, isGroundworkError } from "../internal/errors.ts";
import { renewEveryMs } from "../internal/lease.ts";
import { consoleLogger, createOnceLogger, type Logger } from "../internal/logger.ts";
import { afterCondition, newestFirst } from "../internal/page.ts";
import { type StandardSchemaV1, validateWith } from "../internal/standard-schema.ts";
import { assertTableColumns } from "../internal/table.ts";
import {
  carrierOf,
  createTelemetry,
  type OpenTelemetryApi,
  type SpanAttributes,
  type SpanHandle,
} from "../internal/telemetry.ts";
import { isStorable, storable } from "../internal/text.ts";
import {
  JOB_COLUMNS,
  JOB_SCHEDULE_COLUMNS,
  type JobSchedulesTable,
  type JobsTable,
} from "../schema/jobs.ts";
import { backoffDelayMs, ladderDelayMs } from "./backoff.ts";
import { type CronSchedule, longestGapMs, parseCron } from "./cron.ts";
import { notifyChannel, startListening } from "./listen.ts";
import type {
  CancelOptions,
  ConcurrencyKey,
  CronScheduleOptions,
  EnqueueManyItem,
  EnqueueManyOptions,
  EnqueueOptions,
  EnqueueResult,
  JobContext,
  JobFailure,
  JobHandle,
  JobListFilter,
  JobRecord,
  JobStatus,
  Jobs,
  JobsHealth,
  RunOnceOptions,
  RunSummary,
  ScheduleContext,
  ScheduleOptions,
  WorkOptions,
} from "./types.ts";

export interface JobsOptions {
  readonly db: GroundworkDatabase;
  /** The `jobs` table from `groundworkTables()`. */
  readonly table: JobsTable;
  /** The `jobSchedules` table from `groundworkTables()`. */
  readonly schedulesTable: JobSchedulesTable;
  /**
   * How long a claimed job is reserved for its worker. Workers renew it while the job runs, so a
   * job is only picked up again if its worker stops (a crash, a kill, a lost connection). Defaults
   * to `"1m"`.
   */
  readonly lease?: Duration | undefined;
  /**
   * Identifies this worker in `locked_by`. Defaults to `<hostname>:<pid>:<random>`.
   * Each running process needs its own: two that share one can finish each other's jobs.
   */
  readonly workerId?: string | undefined;
  /**
   * Wakes idle workers as soon as a job is enqueued, with Postgres `LISTEN`/`NOTIFY`, instead of
   * at their next poll. Enqueueing sends a notification (inside a transaction, once it commits),
   * and `work()` listens on a connection of its own, so its poll is only a safety net and
   * defaults to `"30s"`. Set it on every process that enqueues or works. Needs postgres-js,
   * Bun SQL or a node-postgres `Pool` on a direct connection (not a transaction pooler); without
   * one, `work()` polls as usual. Defaults to `false`.
   */
  readonly notify?: boolean | undefined;
  /** Defaults to Postgres's time. Inject one in tests. */
  readonly clock?: Clock | undefined;
  /** Defaults to `console` (warnings and errors only). */
  readonly logger?: Logger | undefined;
  /**
   * Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`), to trace enqueueing
   * and each run. A run continues the trace of the request that enqueued it, once the jobs table
   * has the 1.7 `trace_context` column. Defaults to no tracing.
   */
  readonly opentelemetry?: OpenTelemetryApi | undefined;
  /** For tests: the random source for backoff jitter. Defaults to `Math.random`. */
  readonly random?: (() => number) | undefined;
}

const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
const SCHEDULE_PREFIX = "schedule:";
const MAX_LIST = 1_000;
const MAX_ENQUEUE_MANY = 1_000;
const PRUNE_BATCH = 5_000;
const MAX_ERROR_LENGTH = 2_000;
/**
 * SQLSTATEs for a value Postgres can't store, which retrying doesn't change: invalid JSON or text
 * (22P02), a character the encoding can't hold such as `\u0000` (22P05, 22021), and a value over
 * a size limit (54000).
 */
const UNSTORABLE = new Set(["22P02", "22P05", "22021", "54000"]);
const MAX_BACKOFF_STEPS = 100;
/**
 * The largest `maxAttempts`: one less than Postgres's `integer`, which `attempts` and
 * `max_attempts` are, because a claim can take `attempts` one past `max_attempts`.
 */
const MAX_ATTEMPTS = 2_147_483_646;
/** Postgres's largest `integer`. */
const MAX_INT = 2_147_483_647;
/** Claim rounds per call at most, when jobs were left out for sharing a concurrency key. */
const CLAIM_ROUNDS = 4;
/**
 * How often to look again for a column added after 1.0 (`concurrency_key` in 1.5, `trace_context`
 * in 1.7) while the table doesn't have it.
 */
const ADDED_COLUMN_RECHECK_MS = 60_000;
/** A schedule's tick may run this early at most (and never more than a tenth of `every`). */
const SCHEDULE_EARLY_MAX_MS = 5_000;
/** `work()`'s default poll while it listens for notifications: only a safety net then. */
const LISTEN_POLL_MS = 30_000;

interface Handler {
  readonly type: string;
  readonly schema: StandardSchemaV1 | undefined;
  readonly run: (payload: unknown, context: JobContext) => unknown;
  readonly onExhausted:
    | ((payload: unknown, failure: JobFailure, context: JobContext) => unknown)
    | undefined;
  readonly maxAttempts: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** A fixed retry ladder, used instead of base and max when set. */
  readonly backoffDelaysMs: readonly number[] | null;
  readonly timeoutMs: number | null;
  readonly priority: number;
  readonly concurrencyKey: ConcurrencyKey<unknown> | undefined;
  /** Set for schedule jobs: the schedule's name. */
  readonly schedule: string | undefined;
}

interface ScheduleEntry {
  readonly name: string;
  /** For a cron schedule, the longest gap between two runs. */
  readonly every: Duration;
  readonly everyMs: number;
  readonly maxAttempts: number;
  /** `null` for an `every` schedule. */
  readonly cron: CronSchedule | null;
  /** What the schedules table's `every` column holds: the duration, or `cron:<expression>|<zone>`. */
  readonly stored: string;
}

const CRON_PREFIX = "cron:";

/** A whole number of milliseconds as the largest unit that divides it: `604800000` is `"1w"`. */
function asDuration(ms: number): Duration {
  for (const [unit, size] of [
    ["w", 604_800_000],
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1_000],
  ] as const) {
    if (ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
}

interface StoredJob {
  id: string;
  type: string;
  payload: unknown;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  claims: number;
  run_at: number;
  locked_until: number | null;
  locked_by: string | null;
  dedupe_key: string | null;
  last_error: string | null;
  result: unknown;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
  /** Only in records read by get() and list(). */
  progress?: unknown;
  /** Only in records read by get() and list(). */
  concurrency_key?: string | null;
  /** Only in claimed records, while tracing is on. */
  trace_context?: unknown;
}

/**
 * A timestamp as whole milliseconds, all a JavaScript Date holds. Whole, they print exactly with
 * any extra_float_digits; a fraction such as .123999 could print as .124 and move a page cursor.
 */
const ms = (column: string) => `floor(extract(epoch from ${column}) * 1000)::float8`;

const RECORD_FIELDS = `
  'id', j.id::text, 'type', j.type, 'payload', j.payload, 'status', j.status, 'priority', j.priority,
  'attempts', j.attempts, 'max_attempts', j.max_attempts, 'claims', j.claims, 'run_at', ${ms("j.run_at")},
  'locked_until', ${ms("j.locked_until")}, 'locked_by', j.locked_by, 'dedupe_key', j.dedupe_key,
  'last_error', j.last_error, 'result', j.result, 'created_at', ${ms("j.created_at")},
  'started_at', ${ms("j.started_at")}, 'completed_at', ${ms("j.completed_at")}, 'updated_at', ${ms("j.updated_at")}`;

const RECORD = sql.raw(`jsonb_build_object(${RECORD_FIELDS})::text`);

/**
 * RECORD plus the trace context stored when the job was enqueued, for a claim while tracing is
 * on. Read through to_jsonb(j), which gives null before the 1.7 migration adds the column.
 */
const RECORD_TRACED = sql.raw(
  `jsonb_build_object(${RECORD_FIELDS}, 'trace_context', to_jsonb(j) -> 'trace_context')::text`,
);

/** OpenTelemetry's messaging attributes for a job span. */
const messaging = (type: string, operation: "send" | "process"): SpanAttributes => ({
  "messaging.system": "groundwork",
  "messaging.operation.type": operation,
  "messaging.operation.name": operation === "send" ? "enqueue" : "process",
  "messaging.destination.name": type,
});

/**
 * RECORD plus the latest run's progress and the concurrency key, for get() and list(). Read
 * through to_jsonb(j), which gives null for a column the table doesn't have yet, so these keep
 * working before the migrations that add them are applied. Progress from an earlier claim (a
 * previous attempt) is left out.
 */
const RECORD_WITH_PROGRESS = sql.raw(`(jsonb_build_object(
  'id', j.id::text, 'type', j.type, 'payload', j.payload, 'status', j.status, 'priority', j.priority,
  'attempts', j.attempts, 'max_attempts', j.max_attempts, 'claims', j.claims, 'run_at', ${ms("j.run_at")},
  'locked_until', ${ms("j.locked_until")}, 'locked_by', j.locked_by, 'dedupe_key', j.dedupe_key,
  'last_error', j.last_error, 'result', j.result, 'created_at', ${ms("j.created_at")},
  'started_at', ${ms("j.started_at")}, 'completed_at', ${ms("j.completed_at")}, 'updated_at', ${ms("j.updated_at")},
  'progress', case when to_jsonb(j) #>> '{progress,claim}' = j.claims::text
    then to_jsonb(j) #> '{progress,value}' end,
  'concurrency_key', to_jsonb(j) ->> 'concurrency_key'
))::text`);

const toDate = (value: number | null) => (value === null ? null : new Date(value));

/** When a schedule's tick was due: its payload's `scheduledAt`, or the job's creation if that's missing. */
function scheduledAtOf(job: StoredJob): Date {
  const stored = (job.payload as { scheduledAt?: unknown } | null)?.scheduledAt;
  const at = typeof stored === "string" ? new Date(stored) : new Date(Number.NaN);
  return Number.isNaN(at.getTime()) ? new Date(job.created_at) : at;
}

function toRecord(row: StoredJob): JobRecord {
  return {
    id: row.id,
    type: row.type,
    schedule: row.type.startsWith(SCHEDULE_PREFIX) ? row.type.slice(SCHEDULE_PREFIX.length) : null,
    status: row.status,
    payload: row.payload,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    claims: row.claims,
    runAt: new Date(row.run_at),
    lockedUntil: toDate(row.locked_until),
    lockedBy: row.locked_by,
    dedupeKey: row.dedupe_key,
    concurrencyKey: row.concurrency_key ?? null,
    lastError: row.last_error,
    result: row.result,
    progress: row.progress ?? null,
    createdAt: new Date(row.created_at),
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    updatedAt: new Date(row.updated_at),
  };
}

/** A dedupe or concurrency key. Not cleaned like free text: two different keys must never become one. */
const isKey = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= 500 && isStorable(value);

const KEY_RULE =
  "a non-empty string of at most 500 characters, without \\u0000 or a lone surrogate";

function validKey(value: unknown, label: string): string {
  if (!isKey(value)) throw new GroundworkError("invalid_argument", `${label} must be ${KEY_RULE}.`);
  return value;
}

function validateName(value: unknown, label: string): string {
  if (typeof value !== "string" || !NAME_PATTERN.test(value)) {
    throw new GroundworkError(
      "invalid_config",
      `Invalid ${label} ${JSON.stringify(value)}: use 1 to 100 letters, digits or _ . : - (for example "email.receipt").`,
    );
  }
  return value;
}

function positiveInt(
  value: unknown,
  label: string,
  code: "invalid_config" | "invalid_argument",
): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new GroundworkError(code, `${label} must be a positive integer.`);
  }
  return value as number;
}

function attemptsLimit(
  value: unknown,
  label: string,
  code: "invalid_config" | "invalid_argument",
): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_ATTEMPTS) {
    throw new GroundworkError(code, `${label} must be an integer from 1 to 2,147,483,646.`);
  }
  return value as number;
}

function integer(
  value: unknown,
  label: string,
  code: "invalid_config" | "invalid_argument",
): number {
  if (!Number.isSafeInteger(value) || Math.abs(value as number) > 1_000_000) {
    throw new GroundworkError(
      code,
      `${label} must be an integer between -1,000,000 and 1,000,000.`,
    );
  }
  return value as number;
}

/**
 * Creates background jobs and schedules on your Postgres.
 *
 * ```ts
 * const jobs = createJobs({ db, table: tables.jobs, schedulesTable: tables.jobSchedules });
 * export const sendReceipt = jobs.define("email.receipt", {
 *   schema: z.object({ orderId: z.string() }),
 *   async run({ orderId }, { signal }) { await mailer.send(orderId, { signal }); },
 * });
 * await sendReceipt.enqueue({ orderId }, { tx, dedupeKey: `receipt:${orderId}` });
 * await jobs.work({ signal });
 * ```
 */
export function createJobs(options: JobsOptions): Jobs {
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_config", "createJobs needs an options object.");
  }
  const { db, table, schedulesTable, clock } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, JOB_COLUMNS, "jobs table from groundworkTables()");
  assertTableColumns(
    schedulesTable,
    JOB_SCHEDULE_COLUMNS,
    "jobSchedules table from groundworkTables()",
  );
  const leaseMs = parseDuration(options.lease ?? "1m", {
    label: "lease",
    minMs: 1_000,
    maxMs: MAX_TIMER_MS,
  });
  const workerId =
    options.workerId ?? `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
  if (typeof workerId !== "string" || workerId === "") {
    throw new GroundworkError("invalid_config", "workerId must be a non-empty string.");
  }
  const random = options.random ?? Math.random;
  const logger = options.logger ?? consoleLogger;
  const telemetry = createTelemetry(options.opentelemetry);
  const once = createOnceLogger(logger);
  if (options.notify !== undefined && typeof options.notify !== "boolean") {
    throw new GroundworkError("invalid_config", "notify must be true or false.");
  }
  /** The `NOTIFY` channel, when `notify` is on. */
  const channel = options.notify === true ? notifyChannel(table) : null;
  /**
   * For the `returning` list of a statement that makes a job due: tells listening workers, with
   * the job's type. Postgres sends it when the transaction commits, once per channel and payload.
   */
  const notifying = (type: SQL): SQL =>
    channel === null ? sql`` : sql`, pg_notify(${channel}::text, ${type}) as notified`;

  const handlers = new Map<string, Handler>();
  const schedules = new Map<string, ScheduleEntry>();
  let schedulesSynced = false;

  /** The time a statement works with: the injected clock, else Postgres's `now()`. */
  const now = (): SQL => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);
  /** The same time in JavaScript, for cron arithmetic. Without a clock, this process's. */
  const nowMs = (): number => (clock ? clock.now().getTime() : Date.now());
  /**
   * The time to judge a lease by. `now()` is when the transaction began, which inside a caller's
   * long transaction can be well before the lease ran out.
   */
  const current = (): SQL =>
    clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`statement_timestamp()`;
  const lease = sql`${leaseMs}::float8 * interval '1 millisecond'`;

  function addHandler(
    type: string,
    definition: Record<string, unknown>,
    defaults: { maxAttempts: number; base: Duration; max: Duration; timeout: Duration },
    schedule?: string,
  ): Handler {
    if (handlers.has(type)) {
      throw new GroundworkError(
        "invalid_config",
        `Job type "${type}" is already defined; define each type once.`,
      );
    }
    if (typeof definition.run !== "function") {
      throw new GroundworkError("invalid_config", `Job type "${type}" needs a run function.`);
    }
    const schema = definition.schema as StandardSchemaV1 | undefined;
    if (schema !== undefined && typeof schema?.["~standard"]?.validate !== "function") {
      throw new GroundworkError(
        "invalid_config",
        `The schema of job type "${type}" isn't a Standard Schema (zod, valibot, arktype…).`,
      );
    }
    const concurrencyKey = definition.concurrencyKey;
    if (
      concurrencyKey !== undefined &&
      typeof concurrencyKey !== "function" &&
      !isKey(concurrencyKey)
    ) {
      throw new GroundworkError(
        "invalid_config",
        `concurrencyKey of "${type}" must be a function of the payload, or ${KEY_RULE}.`,
      );
    }
    if (definition.onExhausted !== undefined && typeof definition.onExhausted !== "function") {
      throw new GroundworkError(
        "invalid_config",
        `onExhausted of job type "${type}" must be a function.`,
      );
    }
    const backoff = (definition.backoff ?? {}) as {
      base?: unknown;
      max?: unknown;
      delays?: unknown;
    };
    let backoffDelaysMs: number[] | null = null;
    if (backoff.delays !== undefined) {
      if (backoff.base !== undefined || backoff.max !== undefined) {
        throw new GroundworkError(
          "invalid_config",
          `backoff of "${type}" takes either delays, or base and max, not both.`,
        );
      }
      if (
        !Array.isArray(backoff.delays) ||
        backoff.delays.length === 0 ||
        backoff.delays.length > MAX_BACKOFF_STEPS
      ) {
        throw new GroundworkError(
          "invalid_config",
          `backoff.delays of "${type}" must be a list of 1 to ${MAX_BACKOFF_STEPS} durations, such as ["30s", "2m", "1h"].`,
        );
      }
      backoffDelaysMs = backoff.delays.map((delay: unknown, index: number) =>
        parseDuration(delay as Duration, { label: `backoff.delays[${index}] of "${type}"` }),
      );
    }
    const timeout = definition.timeout === undefined ? defaults.timeout : definition.timeout;
    const handler: Handler = {
      type,
      schema,
      run: definition.run as Handler["run"],
      onExhausted: definition.onExhausted as Handler["onExhausted"],
      concurrencyKey: concurrencyKey as Handler["concurrencyKey"],
      maxAttempts:
        definition.maxAttempts === undefined
          ? defaults.maxAttempts
          : attemptsLimit(definition.maxAttempts, `maxAttempts of "${type}"`, "invalid_config"),
      backoffBaseMs: parseDuration((backoff.base ?? defaults.base) as Duration, {
        label: `backoff.base of "${type}"`,
      }),
      backoffMaxMs: parseDuration((backoff.max ?? defaults.max) as Duration, {
        label: `backoff.max of "${type}"`,
      }),
      backoffDelaysMs,
      timeoutMs:
        timeout === false
          ? null
          : parseDuration(timeout as Duration, {
              label: `timeout of "${type}"`,
              minMs: 1,
              maxMs: MAX_TIMER_MS,
            }),
      priority:
        definition.priority === undefined
          ? 0
          : integer(definition.priority, `priority of "${type}"`, "invalid_config"),
      schedule,
    };
    handlers.set(type, handler);
    return handler;
  }

  async function payloadFor(handler: Handler, payload: unknown): Promise<unknown> {
    if (handler.schema) {
      const checked = await validateWith(handler.schema, payload);
      if (!checked.ok) {
        throw new GroundworkError(
          "invalid_argument",
          `Invalid payload for job type "${handler.type}": ${checked.message}`,
        );
      }
    }
    return toJsonValue(payload);
  }

  /** A job checked and ready to insert. `runAt` and `delayMs` are both null for "now". */
  interface Prepared {
    readonly json: unknown;
    readonly priority: number;
    readonly maxAttempts: number;
    readonly dedupeKey: string | null;
    readonly concurrencyKey: string | null;
    readonly runAt: Date | null;
    readonly delayMs: number | null;
  }

  /** Validates one job's payload and options, as `enqueue` and `enqueueMany` both need. */
  async function prepare(
    handler: Handler,
    payload: unknown,
    enqueueOptions: Omit<EnqueueOptions, "tx">,
  ): Promise<Prepared> {
    const json = await payloadFor(handler, payload);
    const priority =
      enqueueOptions.priority === undefined
        ? handler.priority
        : integer(enqueueOptions.priority, "priority", "invalid_argument");
    const maxAttempts =
      enqueueOptions.maxAttempts === undefined
        ? handler.maxAttempts
        : attemptsLimit(enqueueOptions.maxAttempts, "maxAttempts", "invalid_argument");
    const dedupeKey =
      enqueueOptions.dedupeKey === undefined || enqueueOptions.dedupeKey === null
        ? null
        : validKey(enqueueOptions.dedupeKey, "dedupeKey");
    const concurrencyKey = concurrencyKeyFor(handler, payload, enqueueOptions.concurrencyKey);
    if (enqueueOptions.runAt !== undefined && enqueueOptions.delay !== undefined) {
      throw new GroundworkError("invalid_argument", "Pass runAt or delay, not both.");
    }
    let runAt: Date | null = null;
    let delayMs: number | null = null;
    if (enqueueOptions.runAt !== undefined) {
      if (!(enqueueOptions.runAt instanceof Date) || Number.isNaN(enqueueOptions.runAt.getTime())) {
        throw new GroundworkError("invalid_argument", "runAt must be a valid Date.");
      }
      runAt = enqueueOptions.runAt;
    } else if (enqueueOptions.delay !== undefined) {
      delayMs = parseDuration(enqueueOptions.delay, { label: "delay" });
    }
    return { json, priority, maxAttempts, dedupeKey, concurrencyKey, runAt, delayMs };
  }

  /** The enqueue option, else the type's key: as it is, or from the (checked) payload. */
  function concurrencyKeyFor(handler: Handler, payload: unknown, given: unknown): string | null {
    if (given === null) return null;
    if (given !== undefined) return validKey(given, "concurrencyKey");
    const source = handler.concurrencyKey;
    if (source === undefined || typeof source === "string") return source ?? null;
    const derived = source(payload);
    return derived === null || derived === undefined
      ? null
      : validKey(derived, `The concurrencyKey of "${handler.type}"`);
  }

  /** `, concurrency_key` for an insert's column list, when a job has a key. */
  const keyColumn = (key: string | null): SQL => (key === null ? sql`` : sql`, concurrency_key`);
  const keyValue = (key: string | null): SQL => (key === null ? sql`` : sql`, ${key}::text`);

  /**
   * Runs a statement that writes `concurrency_key` when `uses` is true. Without the column, the
   * app hasn't applied the 1.5 migration: the error says so, instead of "column does not exist".
   */
  async function withKeyColumn<T>(uses: boolean, run: () => PromiseLike<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!uses || pgCode(error) !== "42703") throw error;
      throw new GroundworkError(
        "invalid_config",
        `The jobs table has no concurrency_key column yet (${pgMessage(error)}). Generate a migration with drizzle-kit and apply it: 1.5.0 added "concurrency_key".`,
        { cause: error },
      );
    }
  }

  /** The jobs table, quoted for `to_regclass`. */
  const tableRef = (() => {
    const { name, schema } = getTableConfig(table);
    const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
    return schema === undefined ? quote(name) : `${quote(schema)}.${quote(name)}`;
  })();
  /** Columns added after 1.0 that statements only write once a migration has added them. */
  type AddedColumn = "concurrency_key" | "trace_context";
  const columnsSeen = new Set<AddedColumn>();
  let columnsCheckedAt = Number.NEGATIVE_INFINITY;

  /**
   * Whether the jobs table has `column`: `concurrency_key` came in 1.5, `trace_context` in 1.7.
   * Until it has, this looks again at most once a minute, so workers pick up a migration applied
   * while they run. A missing column isn't an error here, so it's safe inside a caller's
   * transaction.
   */
  async function hasColumn(column: AddedColumn, target: GroundworkDatabase = db): Promise<boolean> {
    if (columnsSeen.has(column)) return true;
    if (performance.now() - columnsCheckedAt < ADDED_COLUMN_RECHECK_MS) return false;
    const rows = rowsOf<{ name: string }>(
      await target.execute(sql`
        select attname::text as name from pg_attribute
        where attrelid = to_regclass(${tableRef}::text)
          and attname in ('concurrency_key', 'trace_context') and not attisdropped`),
    );
    columnsCheckedAt = performance.now();
    for (const row of rows) columnsSeen.add(row.name as AddedColumn);
    return columnsSeen.has(column);
  }
  const hasKeyColumn = (target?: GroundworkDatabase) => hasColumn("concurrency_key", target);

  /**
   * The trace context to store with jobs enqueued now (the enqueue span's), or `null` to leave
   * `trace_context` out: when tracing is off, or the table doesn't have the column yet. Then runs
   * start traces of their own.
   */
  type TraceWrite = { readonly json: string | null } | null;
  async function traceWrite(target: GroundworkDatabase): Promise<TraceWrite> {
    if (!telemetry.enabled || !(await hasColumn("trace_context", target))) return null;
    const carrier = telemetry.carrier();
    return { json: carrier === null ? null : JSON.stringify(carrier) };
  }
  const traceColumn = (trace: TraceWrite): SQL => (trace === null ? sql`` : sql`, trace_context`);
  const traceValue = (trace: TraceWrite): SQL =>
    trace === null ? sql`` : sql`, ${jsonbParam(trace.json)}`;

  function enqueue(
    handler: Handler,
    payload: unknown,
    enqueueOptions: EnqueueOptions = {},
  ): Promise<EnqueueResult> {
    return telemetry.span(
      `enqueue ${handler.type}`,
      { kind: "producer", attributes: messaging(handler.type, "send") },
      async (span) => {
        const result = await enqueueTraced(handler, payload, enqueueOptions);
        span.set({ "messaging.message.id": result.id, "groundwork.job.created": result.created });
        return result;
      },
    );
  }

  async function enqueueTraced(
    handler: Handler,
    payload: unknown,
    enqueueOptions: EnqueueOptions,
  ): Promise<EnqueueResult> {
    const replace = enqueueOptions.replace ?? false;
    if (typeof replace !== "boolean") {
      throw new GroundworkError("invalid_argument", "replace must be true or false.");
    }
    const prepared = await prepare(handler, payload, enqueueOptions);
    const { json, priority, maxAttempts, dedupeKey, concurrencyKey, ...when } = prepared;
    const runAt: SQL =
      when.runAt !== null
        ? sql`${when.runAt.toISOString()}::timestamptz`
        : when.delayMs !== null
          ? sql`input.now + ${when.delayMs}::float8 * interval '1 millisecond'`
          : sql`input.now`;

    const target = enqueueOptions.tx ?? db;
    if (replace && dedupeKey === null) {
      throw new GroundworkError(
        "invalid_argument",
        "replace needs a dedupeKey: it replaces the pending job with that key.",
      );
    }
    const trace = await traceWrite(target);
    if (replace && dedupeKey !== null) {
      return enqueueReplacing(handler, prepared, dedupeKey, runAt, target, trace);
    }
    for (let round = 0; round < 3; round++) {
      const rows = rowsOf<{ id: string; created: boolean }>(
        await withKeyColumn(concurrencyKey !== null, () =>
          target.execute(sql`
          with input as materialized (select ${now()} as now),
          inserted as (
            insert into ${table} as j (type, payload, priority, max_attempts, run_at, dedupe_key${keyColumn(concurrencyKey)}${traceColumn(trace)}, created_at, updated_at)
            select ${handler.type}::text, ${jsonbParam(JSON.stringify(json))}, ${priority}::int, ${maxAttempts}::int,
              ${runAt}, ${dedupeKey}::text${keyValue(concurrencyKey)}${traceValue(trace)}, input.now, input.now
            from input
            on conflict (type, dedupe_key) where dedupe_key is not null and status in ('pending', 'running') do nothing
            returning j.id::text as id${notifying(sql`j.type`)}
          )
          select id, true as created from inserted
          union all
          select j.id::text, false from ${table} j
          where ${dedupeKey}::text is not null and j.type = ${handler.type}::text and j.dedupe_key = ${dedupeKey}::text
            and j.status in ('pending', 'running') and not exists (select 1 from inserted)
          limit 1`),
        ),
      );
      const row = rows[0];
      if (row) return { id: row.id, created: row.created === true };
      // The duplicate committed after this statement's snapshot was taken: look for it again.
      const [existing] = rowsOf<{ id: string }>(
        await target.execute(
          sql`select id::text as id from ${table} where type = ${handler.type}::text and dedupe_key = ${dedupeKey}::text
            and status in ('pending', 'running') limit 1`,
        ),
      );
      if (existing) return { id: existing.id, created: false };
      // No live job has the key any more: the duplicate finished, or a replace took its key. The
      // key is free, as if this call had come a moment later, so try again. A finished job with
      // the key isn't the answer: it may be any earlier job that had it.
    }
    throw new Error("enqueue found neither a new job nor the duplicate it collided with");
  }

  /**
   * `enqueue` with `replace`, to debounce, as graphile-worker's "replace" mode does:
   *
   * - A pending job with the key gets this call's payload, timing, priority and maxAttempts, and
   *   keeps its id. Its attempts start again from 0; its claims don't, since they fence workers.
   * - So does a running job whose lease ran out (its worker is gone): it goes back to pending,
   *   so the old worker can no longer finish it.
   * - A running job that's alive keeps running, but gives up the key, and a new job is enqueued.
   *   Its payload may be out of date, and dropping this call would lose the latest one.
   *
   * The first statement replaces or inserts. If it does neither, a live running job holds the
   * key: the second statement takes the key from it, and the first runs again.
   */
  async function enqueueReplacing(
    handler: Handler,
    job: Prepared,
    dedupeKey: string,
    runAt: SQL,
    target: GroundworkDatabase,
    trace: TraceWrite,
  ): Promise<EnqueueResult> {
    const payload = jsonbParam(JSON.stringify(job.json));
    // The replaced job carries this call's trace context, or none.
    const setTrace = trace === null ? sql`` : sql`, trace_context = ${jsonbParam(trace.json)}`;
    const mine = sql`j.type = ${handler.type}::text and j.dedupe_key = ${dedupeKey}::text`;
    const key = job.concurrencyKey;
    // The replaced job takes this call's key, or loses the one it had.
    const setKey =
      key !== null
        ? sql`, concurrency_key = ${key}::text`
        : (await hasKeyColumn(target))
          ? sql`, concurrency_key = null`
          : sql``;
    for (let attempt = 0; attempt < 5; attempt++) {
      const [row] = rowsOf<{ id: string; created: boolean }>(
        await withKeyColumn(key !== null, () =>
          target.execute(sql`
          with input as materialized (select ${now()} as now, ${current()} as current),
          replaced as (
            update ${table} as j set payload = ${payload}, run_at = ${runAt},
              priority = ${job.priority}::int${setKey}${setTrace},
              -- The new payload's tries start from 0. Claims fence workers, so they stay.
              attempts = 0, max_attempts = ${job.maxAttempts}::int, last_error = null,
              status = 'pending', locked_by = null, locked_until = null, updated_at = input.now
            from input
            where ${mine}
              and (j.status = 'pending' or (j.status = 'running' and j.locked_until <= input.current))
            returning j.id::text as id${notifying(sql`j.type`)}
          ),
          inserted as (
            insert into ${table} as j (type, payload, priority, max_attempts, run_at, dedupe_key${keyColumn(key)}${traceColumn(trace)}, created_at, updated_at)
            select ${handler.type}::text, ${payload}, ${job.priority}::int, ${job.maxAttempts}::int,
              ${runAt}, ${dedupeKey}::text${keyValue(key)}${traceValue(trace)}, input.now, input.now
            from input
            where not exists (select 1 from replaced)
            on conflict (type, dedupe_key) where dedupe_key is not null and status in ('pending', 'running') do nothing
            returning j.id::text as id${notifying(sql`j.type`)}
          )
          select id, false as created from replaced
          union all
          select id, true from inserted`),
        ),
      );
      if (row) return { id: row.id, created: row.created === true };
      // A live running job holds the key. It keeps running without it, and the loop enqueues
      // this one. Its current attempt becomes its last, as graphile-worker does it: its payload
      // is out of date, so it must not be retried after (or alongside) the newer job. Only
      // attempts change, so its worker still owns it, and a retry gets its full maxAttempts.
      // If the job finished, was replaced or lost its lease meanwhile, this changes nothing, and
      // the next round inserts or replaces.
      await target.execute(sql`
        update ${table} as j set dedupe_key = null, attempts = greatest(j.attempts, j.max_attempts),
          updated_at = ${now()}
        where ${mine} and j.status = 'running' and j.locked_until > ${current()}`);
    }
    // Other callers kept taking the key between the two statements.
    throw new GroundworkError(
      "conflict",
      "enqueue with replace kept colliding with other enqueues of the same key; try again.",
    );
  }

  /**
   * Enqueues jobs of one type in one statement. Every job is checked first, so a bad one
   * enqueues nothing. Ids are generated here, so each result can be matched to its job whatever
   * order Postgres inserts them in. Of the jobs that share a `dedupeKey`, only the first is
   * inserted, as if they'd been enqueued one after another.
   */
  function enqueueMany(
    handler: Handler,
    items: readonly EnqueueManyItem<unknown>[],
    manyOptions: EnqueueManyOptions = {},
  ): Promise<EnqueueResult[]> {
    return telemetry.span(
      `enqueue ${handler.type}`,
      {
        kind: "producer",
        attributes: {
          ...messaging(handler.type, "send"),
          ...(Array.isArray(items) ? { "messaging.batch.message_count": items.length } : {}),
        },
      },
      async (span) => {
        const results = await enqueueManyTraced(handler, items, manyOptions);
        span.set({ "groundwork.jobs.created": results.filter((result) => result.created).length });
        return results;
      },
    );
  }

  async function enqueueManyTraced(
    handler: Handler,
    items: readonly EnqueueManyItem<unknown>[],
    manyOptions: EnqueueManyOptions,
  ): Promise<EnqueueResult[]> {
    if (!Array.isArray(items)) {
      throw new GroundworkError(
        "invalid_argument",
        "enqueueMany needs a list of jobs, such as [{ payload }, { payload, dedupeKey }].",
      );
    }
    if (items.length > MAX_ENQUEUE_MANY) {
      throw new GroundworkError(
        "invalid_argument",
        `enqueueMany takes at most ${MAX_ENQUEUE_MANY} jobs at a time; split larger batches.`,
      );
    }
    if (typeof manyOptions !== "object" || manyOptions === null) {
      throw new GroundworkError("invalid_argument", "enqueueMany's options must be an object.");
    }
    if (items.length === 0) return [];

    const prepared = await Promise.all(
      items.map(async (item, index) => {
        try {
          // Without this, a bare payload would be read as options and enqueue no payload at all.
          if (typeof item !== "object" || item === null || !("payload" in item)) {
            throw new GroundworkError(
              "invalid_argument",
              "each job needs a payload: { payload, dedupeKey?, delay?, … }.",
            );
          }
          if ("replace" in item && item.replace !== undefined) {
            throw new GroundworkError(
              "invalid_argument",
              "enqueueMany doesn't take replace; use enqueue for each job you want to replace.",
            );
          }
          if ("tx" in item && item.tx !== undefined) {
            throw new GroundworkError(
              "invalid_argument",
              "tx goes on the call, not on a job: enqueueMany(jobs, { tx }).",
            );
          }
          return await prepare(handler, item.payload, item);
        } catch (error) {
          if (!isGroundworkError(error)) throw error;
          throw new GroundworkError(error.code, `jobs[${index}]: ${error.message}`, {
            cause: error,
          });
        }
      }),
    );
    const records = prepared.map((job, i) => ({
      i,
      id: randomUUID(),
      // As text, so a null payload is stored as JSON null, as enqueue() stores it.
      payload: JSON.stringify(job.json),
      priority: job.priority,
      max_attempts: job.maxAttempts,
      run_at: job.runAt?.toISOString() ?? null,
      delay_ms: job.delayMs,
      dedupe_key: job.dedupeKey,
      concurrency_key: job.concurrencyKey,
    }));
    // Only a call with a key needs the 1.5 column.
    const keyed = records.some((record) => record.concurrency_key !== null);

    const target = manyOptions.tx ?? db;
    const trace = await traceWrite(target);
    type Batch = typeof records;
    const insertBatch = async (batch: Batch) =>
      rowsOf<{ kind: "inserted" | "existing"; id: string; dedupe_key: string | null }>(
        await withKeyColumn(keyed, () =>
          target.execute(sql`
        with input as materialized (select ${now()} as now),
        items as (
          select * from jsonb_to_recordset(${jsonbParam(JSON.stringify(batch))}) as t(
            i int, id uuid, payload text, priority int, max_attempts int, run_at timestamptz,
            delay_ms float8, dedupe_key text${keyed ? sql`, concurrency_key text` : sql``})
        ),
        firsts as (
          select * from items where dedupe_key is null
          union all
          (select distinct on (dedupe_key) * from items where dedupe_key is not null
            order by dedupe_key, i)
        ),
        inserted as (
          insert into ${table} as j (id, type, payload, priority, max_attempts, run_at, dedupe_key${keyed ? sql`, concurrency_key` : sql``}${traceColumn(trace)}, created_at, updated_at)
          select f.id, ${handler.type}::text, f.payload::jsonb, f.priority, f.max_attempts,
            coalesce(f.run_at, input.now + coalesce(f.delay_ms, 0) * interval '1 millisecond'),
            f.dedupe_key${keyed ? sql`, f.concurrency_key` : sql``}${traceValue(trace)}, input.now, input.now
          from firsts as f, input
          -- In key order, so concurrent calls that share keys wait for each other's keys in the
          -- same order and can't deadlock. Ids were made in the app, so results keep the caller's.
          order by f.dedupe_key nulls last, f.i
          on conflict (type, dedupe_key) where dedupe_key is not null and status in ('pending', 'running') do nothing
          returning j.id::text as id, j.dedupe_key${notifying(sql`j.type`)}
        )
        select 'inserted' as kind, id, dedupe_key from inserted
        union all
        -- The snapshot can still show a job that finished while the insert waited for it, so a
        -- key this statement inserted isn't reported as existing too.
        select 'existing', j.id::text, j.dedupe_key from ${table} as j
        where j.type = ${handler.type}::text and j.status in ('pending', 'running')
          and j.dedupe_key in (select dedupe_key from items where dedupe_key is not null)
          and j.dedupe_key not in (select dedupe_key from inserted where dedupe_key is not null)`),
        ),
      );

    const inserted = new Set<string>();
    const byKey = new Map<string, string>();
    const unresolved = (batch: Batch) =>
      batch.filter(
        (record) =>
          !inserted.has(record.id) && record.dedupe_key !== null && !byKey.has(record.dedupe_key),
      );
    // Every job goes in the first round. A later round only has keyed jobs whose duplicate
    // vanished (see below), and stops once each has a job.
    let batch: Batch = records;
    for (let round = 0; round < 3 && batch.length > 0; round++) {
      const rows = await insertBatch(batch);
      // A job this call created wins over anything else with its key.
      for (const row of rows) {
        if (row.kind !== "inserted") continue;
        inserted.add(row.id);
        if (row.dedupe_key !== null) byKey.set(row.dedupe_key, row.id);
      }
      for (const row of rows) {
        if (row.kind === "existing" && row.dedupe_key !== null && !byKey.has(row.dedupe_key)) {
          byKey.set(row.dedupe_key, row.id);
        }
      }
      // A duplicate that committed after this statement's snapshot was taken: look for those
      // again. The rest of the batch is committed, so throwing would strand it.
      const unknownKeys = [
        ...new Set(unresolved(batch).flatMap((record) => record.dedupe_key ?? [])),
      ];
      if (unknownKeys.length > 0) {
        const found = rowsOf<{ id: string; dedupe_key: string }>(
          await target.execute(sql`
            select id::text as id, dedupe_key from ${table}
            where type = ${handler.type}::text and status in ('pending', 'running')
              and dedupe_key in (${sql.join(
                unknownKeys.map((key) => sql`${key}::text`),
                sql`, `,
              )})`),
        );
        for (const row of found) byKey.set(row.dedupe_key, row.id);
      }
      // A key no live job has any more: the duplicate finished, or a replace took its key. The
      // key is free, so those jobs go in again.
      batch = unresolved(batch);
    }

    return records.map((record) => {
      if (inserted.has(record.id)) return { id: record.id, created: true };
      const existing = record.dedupe_key === null ? undefined : byKey.get(record.dedupe_key);
      if (existing === undefined) {
        throw new Error("enqueueMany found neither a new job nor the duplicate it collided with");
      }
      return { id: existing, created: false };
    });
  }

  /**
   * Cancels the pending job of this type with this dedupe key. At most one exists: the unique
   * index allows one pending or running job per key. A running job isn't touched.
   */
  async function cancelByKey(handler: Handler, cancelOptions: CancelOptions): Promise<boolean> {
    if (typeof cancelOptions !== "object" || cancelOptions === null) {
      throw new GroundworkError("invalid_argument", "cancel needs { dedupeKey }.");
    }
    const { dedupeKey } = cancelOptions;
    if (
      typeof dedupeKey !== "string" ||
      dedupeKey === "" ||
      dedupeKey.length > 500 ||
      !isStorable(dedupeKey)
    ) {
      throw new GroundworkError(
        "invalid_argument",
        "dedupeKey must be a non-empty string of at most 500 characters, without \\u0000 or a lone surrogate.",
      );
    }
    const rows = rowsOf(
      await (cancelOptions.tx ?? db).execute(sql`
        update ${table} set status = 'cancelled', completed_at = ${now()}, updated_at = ${now()}
        where type = ${handler.type}::text and dedupe_key = ${dedupeKey}::text and status = 'pending'
        returning 1`),
    );
    return rows.length > 0;
  }

  // ── Schedules ──────────────────────────────────────────────────────────────

  const everySchedules = () => [...schedules.values()].filter((s) => s.cron === null);
  const cronSchedules = () => [...schedules.values()].filter((s) => s.cron !== null);
  const scheduleValues = (entries: readonly ScheduleEntry[]) =>
    sql.join(
      entries.map(
        (s) =>
          sql`(${s.name}::text, ${s.stored}::text, ${s.everyMs}::float8, ${s.maxAttempts}::int)`,
      ),
      sql`, `,
    );

  async function syncSchedules(): Promise<void> {
    if (schedulesSynced || schedules.size === 0) return;
    // A new `every` schedule is due at once, and keeps its next run when its interval changes. A
    // cron schedule's first run is its next slot, and that's worked out again when its expression
    // or time zone changes, or when it replaces an `every` schedule of the same name.
    const at = nowMs();
    const rows = sql.join(
      [...schedules.values()].map((s) => {
        const first = s.cron === null ? null : new Date(s.cron.next(at)).toISOString();
        return sql`(${s.name}::text, ${s.stored}::text, ${first}::timestamptz)`;
      }),
      sql`, `,
    );
    await db.execute(sql`
      insert into ${schedulesTable} as s (name, every, next_run_at, created_at, updated_at)
      select v.name, v.every, coalesce(v.first_run, ${now()}), ${now()}, ${now()}
      from (values ${rows}) as v(name, every, first_run)
      on conflict (name) do update set every = excluded.every, updated_at = excluded.updated_at,
        next_run_at = case
          when excluded.every like ${`${CRON_PREFIX}%`} or s.every like ${`${CRON_PREFIX}%`}
            then excluded.next_run_at
          else s.next_run_at
        end
      where s.every is distinct from excluded.every`);
    schedulesSynced = true;
  }

  /**
   * One statement per tick: move each due schedule's next run forward (a conditional update, so
   * of several instances only one wins) and enqueue its job. The job's dedupe key skips a tick
   * while the previous one is still pending or running.
   *
   * Ticks keep to a grid: the next run is the previous slot plus `every`, not now plus `every`,
   * so a poll's lag doesn't add up. A tick is due up to `min(every / 10, 5s)` early, so a cron
   * that calls a moment before the slot still runs it, instead of every other time. When whole
   * slots were missed (nothing ran), the grid restarts from now, rather than catching up.
   */
  async function tickSchedules(): Promise<number> {
    if (schedules.size === 0) return 0;
    await syncSchedules();
    const every = everySchedules();
    const crons = cronSchedules();
    // `every` schedules tick in this statement. Cron schedules' next slot needs JavaScript, so
    // this only finds the due ones, and tickCrons claims them.
    const everyTick =
      every.length === 0
        ? sql``
        : sql`,
        v (name, every, every_ms, max_attempts) as (values ${scheduleValues(every)}),
        due as (
          update ${schedulesTable} as s
          set next_run_at = case
                when s.next_run_at + v.every_ms * interval '1 millisecond' > input.now
                  then s.next_run_at + v.every_ms * interval '1 millisecond'
                else input.now + v.every_ms * interval '1 millisecond'
              end,
            last_run_at = input.now, updated_at = input.now
          from input, v
          where s.name = v.name
            and s.next_run_at <= input.now + least(v.every_ms / 10, ${SCHEDULE_EARLY_MAX_MS}::float8) * interval '1 millisecond'
          returning s.name, v.max_attempts
        ),
        enqueued as (
          insert into ${table} (type, payload, max_attempts, run_at, dedupe_key, created_at, updated_at)
          select ${SCHEDULE_PREFIX} || due.name,
            jsonb_build_object('scheduledAt', to_char(input.now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
            due.max_attempts, input.now, 'tick', input.now, input.now
          from due, input
          on conflict (type, dedupe_key) where dedupe_key is not null and status in ('pending', 'running') do nothing
          returning 1
        )`;
    const cronDue =
      crons.length === 0
        ? sql``
        : sql`,
        cron_due as (
          select s.name, to_char(s.next_run_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as slot, ${sql.raw(ms("s.next_run_at"))} as slot_ms
          from ${schedulesTable} s, input
          where s.name in (${sql.join(
            crons.map((s) => sql`${s.name}::text`),
            sql`, `,
          )})
            and s.next_run_at <= input.now
        )`;
    const [row] = rowsOf<{ enqueued: unknown; cron_due: string | null; now: unknown }>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)${everyTick}${cronDue}
        select ${every.length === 0 ? sql`0` : sql`(select count(*) from enqueued)`}::int as enqueued,
          ${
            crons.length === 0
              ? sql`null::text`
              : sql`(select coalesce(json_agg(json_build_object('name', name, 'slot', slot, 'slot_ms', slot_ms)), '[]'::json)::text from cron_due)`
          } as cron_due,
          ${sql.raw(ms("input.now"))} as now
        from input`),
    );
    if (!row) return 0;
    let enqueued = toNumber(row.enqueued);
    if (row.cron_due !== null) {
      const due = JSON.parse(row.cron_due) as { name: string; slot: string; slot_ms: number }[];
      if (due.length > 0) enqueued += await tickCrons(due, toNumber(row.now));
    }
    return enqueued;
  }

  /**
   * Claims due cron slots and enqueues their jobs, in one statement. Each claim is a
   * compare-and-swap on the slot read a moment ago, so of several instances only one moves a
   * schedule on. A slot missed while nothing ran is taken once, late, with `scheduledAt` the
   * slot itself; the next run is the first slot after both now and that slot.
   */
  async function tickCrons(
    due: readonly { name: string; slot: string; slot_ms: number }[],
    dbNowMs: number,
  ): Promise<number> {
    const claims = due.flatMap((slot) => {
      const entry = schedules.get(slot.name);
      if (!entry?.cron) return [];
      const next = entry.cron.next(Math.max(dbNowMs, toNumber(slot.slot_ms)));
      return [
        sql`(${slot.name}::text, ${slot.slot}::timestamptz, ${new Date(next).toISOString()}::timestamptz, ${entry.maxAttempts}::int)`,
      ];
    });
    if (claims.length === 0) return 0;
    const [row] = rowsOf<{ enqueued: unknown }>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now),
        v (name, slot, next_run, max_attempts) as (values ${sql.join(claims, sql`, `)}),
        due as (
          update ${schedulesTable} as s
          set next_run_at = v.next_run, last_run_at = input.now, updated_at = input.now
          from input, v
          where s.name = v.name and s.next_run_at = v.slot
          returning s.name, v.slot, v.max_attempts
        ),
        enqueued as (
          insert into ${table} (type, payload, max_attempts, run_at, dedupe_key, created_at, updated_at)
          select ${SCHEDULE_PREFIX} || due.name,
            jsonb_build_object('scheduledAt', to_char(due.slot at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
            due.max_attempts, input.now, 'tick', input.now, input.now
          from due, input
          on conflict (type, dedupe_key) where dedupe_key is not null and status in ('pending', 'running') do nothing
          returning 1
        )
        select (select count(*) from enqueued)::int as enqueued`),
    );
    return row ? toNumber(row.enqueued) : 0;
  }

  // ── Running jobs ───────────────────────────────────────────────────────────

  /**
   * Claims up to `limit` due jobs, in priority order. Of the due jobs that share a concurrency
   * key, only the first is claimed, and none while a job with the key is running. Jobs left out
   * that way don't use up `limit`: another round claims in their place, past the keys now running.
   */
  async function claim(limit: number): Promise<StoredJob[]> {
    const types = [...handlers.keys()];
    if (types.length === 0 || limit < 1) return [];
    const claimed: StoredJob[] = [];
    for (let round = 0; round < CLAIM_ROUNDS && claimed.length < limit; round++) {
      const keyed = await hasKeyColumn();
      let batch: { jobs: StoredJob[]; skipped: number };
      try {
        batch = await claimBatch(types, limit - claimed.length, keyed);
      } catch (error) {
        // Another worker claimed a job with one of the same keys at the same moment, and won;
        // the next round sees it running. Without the column in view, a migration added it while
        // this worker ran: look again.
        if (pgCode(error) !== "23505") throw error;
        if (!keyed) columnsCheckedAt = Number.NEGATIVE_INFINITY;
        continue;
      }
      claimed.push(...batch.jobs);
      if (batch.skipped === 0) break;
    }
    return claimed;
  }

  async function claimBatch(
    types: readonly string[],
    limit: number,
    keyed: boolean,
  ): Promise<{ jobs: StoredJob[]; skipped: number }> {
    // A running job holds its key until it finishes, even past its lease: then it's due again
    // itself, and the next worker to claim it takes the key with it.
    const keyIsFree = keyed
      ? sql`and (c.concurrency_key is null or not exists (
              select 1 from ${table} r
              where r.concurrency_key = c.concurrency_key and r.status = 'running' and r.id <> c.id))`
      : sql``;
    // FOR UPDATE can't be combined with DISTINCT or window functions, so the first job of each
    // key is picked from the locked candidates.
    const picked = keyed
      ? sql`select id from (
              select id, concurrency_key, row_number() over (
                partition by concurrency_key order by priority desc, run_at, id) as n
              from candidates
            ) ranked
            where concurrency_key is null or n = 1`
      : sql`select id from candidates`;
    const rows = await executeRecords(sql`
        with input as materialized (select ${now()} as now),
        candidates as (
          select c.id${keyed ? sql`, c.concurrency_key, c.priority, c.run_at` : sql``}
          from ${table} c, input
          where c.status in ('pending', 'running') and c.run_at <= input.now
            and c.type in (${sql.join(
              types.map((type) => sql`${type}::text`),
              sql`, `,
            )})
            ${keyIsFree}
          order by c.priority desc nulls last, c.run_at, c.id
          limit ${limit}
          for update of c skip locked
        ),
        picked as (${picked}),
        claimed as (
          update ${table} as j
          set status = 'running', attempts = least(j.attempts::bigint + 1, ${MAX_INT}::bigint)::int,
            claims = j.claims + 1,
            locked_by = ${workerId}::text,
            locked_until = input.now + ${lease}, run_at = input.now + ${lease},
            started_at = coalesce(j.started_at, input.now), updated_at = input.now
          from picked, input
          where j.id = picked.id
          returning ${telemetry.enabled ? RECORD_TRACED : RECORD} as record
        )
        select record, (select count(*) from candidates) - (select count(*) from picked) as skipped
        from claimed`);
    return {
      jobs: rows.map((row) => JSON.parse(row.record as string) as StoredJob),
      skipped: rows.length === 0 ? 0 : toNumber(rows[0]?.skipped),
    };
  }

  /**
   * Runs a statement that selects `RECORD`s. If a column is missing, the app hasn't applied a
   * migration this version needs: the error says so, instead of "column does not exist".
   */
  async function selectRecords(statement: SQL): Promise<StoredJob[]> {
    const rows = await executeRecords(statement);
    return rows.map((row) => JSON.parse(row.record as string) as StoredJob);
  }

  /** {@link selectRecords}, with each row as it came. Every worker claims first, so a table
   * without a column this version uses shows up here. */
  async function executeRecords(statement: SQL): Promise<Record<string, unknown>[]> {
    let result: unknown;
    try {
      result = await db.execute(statement);
    } catch (error) {
      if (pgCode(error) !== "42703") throw error;
      throw new GroundworkError(
        "invalid_config",
        `The jobs table is missing a column this version of groundwork uses (${pgMessage(error)}). Generate a migration with drizzle-kit and apply it: 0.4.0 added "claims".`,
        { cause: error },
      );
    }
    return rowsOf<Record<string, unknown>>(result);
  }

  /** Only the worker holding the latest claim may change a running job. */
  const owned = (job: StoredJob) =>
    sql`j.id = ${job.id}::uuid and j.status = 'running' and j.locked_by = ${workerId}::text and j.claims = ${job.claims}::int`;

  /**
   * Stores what a running handler reports, with the claim that reported it. Only while this
   * worker still holds the job; after it lost the lease the report is dropped. Returns whether
   * it was stored.
   */
  async function reportProgress(job: StoredJob, value: unknown): Promise<boolean> {
    const json = JSON.stringify(toJsonValue(value));
    try {
      const rows = rowsOf(
        await db.execute(sql`
          update ${table} as j
          set progress = jsonb_build_object('claim', j.claims, 'value', ${jsonbParam(json)}),
            updated_at = ${now()}
          where ${owned(job)} returning 1`),
      );
      return rows.length > 0;
    } catch (error) {
      if (pgCode(error) !== "42703") throw error;
      throw new GroundworkError(
        "invalid_config",
        `The jobs table has no progress column yet (${pgMessage(error)}). Generate a migration with drizzle-kit and apply it: 1.1.0 added "progress".`,
        { cause: error },
      );
    }
  }

  async function extendLease(job: StoredJob): Promise<boolean> {
    const rows = rowsOf(
      await db.execute(sql`
        update ${table} as j set locked_until = ${now()} + ${lease}, run_at = ${now()} + ${lease}, updated_at = ${now()}
        where ${owned(job)} returning 1`),
    );
    return rows.length > 0;
  }

  async function complete(job: StoredJob, handler: Handler, result: unknown): Promise<boolean> {
    const scheduleUpdate = handler.schedule
      ? sql`, touched as (
          update ${schedulesTable} set last_success_at = ${now()}, last_error = null, updated_at = ${now()}
          where name = ${handler.schedule}::text and exists (select 1 from done))`
      : sql``;
    const [row] = rowsOf<{ done: unknown }>(
      await db.execute(sql`
        with done as (
          update ${table} as j set status = 'completed', completed_at = ${now()}, result = ${jsonbParam(JSON.stringify(toJsonValue(result)))},
            last_error = null, locked_by = null, locked_until = null, updated_at = ${now()}
          where ${owned(job)} returning 1
        )${scheduleUpdate}
        select count(*)::int as done from done`),
    );
    return row !== undefined && toNumber(row.done) === 1;
  }

  async function fail(
    job: StoredJob,
    handler: Handler,
    error: unknown,
    permanent: boolean,
  ): Promise<"retried" | "failed" | "lost"> {
    const { name, message } = errorText(error);
    const lastError = storable(`${name}: ${message}`.slice(0, MAX_ERROR_LENGTH));
    const exhausted = permanent || job.attempts >= job.max_attempts;
    const delayMs = exhausted
      ? 0
      : handler.backoffDelaysMs
        ? ladderDelayMs(job.attempts, handler.backoffDelaysMs)
        : backoffDelayMs(job.attempts, handler.backoffBaseMs, handler.backoffMaxMs, random);
    const scheduleUpdate = handler.schedule
      ? sql`, touched as (
          update ${schedulesTable} set last_failure_at = ${now()}, last_error = ${lastError}::text, updated_at = ${now()}
          where name = ${handler.schedule}::text and exists (select 1 from done))`
      : sql``;
    // Decided against the row, not the claimed copy: giving up its key to a replace makes the
    // running attempt the last one after the job was claimed.
    const final = sql`(${exhausted}::boolean or j.attempts >= j.max_attempts)`;
    const [row] = rowsOf<{ status: string }>(
      await db.execute(sql`
        with done as (
          update ${table} as j set
            status = case when ${final} then 'failed' else 'pending' end,
            run_at = case when ${final} then j.run_at
              else ${now()} + ${delayMs}::float8 * interval '1 millisecond' end,
            completed_at = case when ${final} then ${now()} else null end,
            last_error = ${lastError}::text, locked_by = null, locked_until = null, updated_at = ${now()}
          where ${owned(job)} returning j.status
        )${scheduleUpdate}
        select status from done`),
    );
    if (!row) return "lost";
    const failed = row.status === "failed";
    const context = { type: job.type, id: job.id, attempt: job.attempts, error: { name, message } };
    if (failed && !exhausted) {
      logger.warn(
        `Job "${job.type}" failed and isn't retried: a newer job with its dedupe key replaced it.`,
        context,
      );
    } else if (failed) {
      logger.error(`Job "${job.type}" failed for good after ${job.attempts} attempt(s).`, context);
    } else {
      logger.warn(`Job "${job.type}" failed; retrying in ${Math.ceil(delayMs / 1000)}s.`, context);
    }
    return failed ? "failed" : "retried";
  }

  interface Counters {
    claimed: number;
    completed: number;
    retried: number;
    failed: number;
    scheduled: number;
  }

  /** Runs a claimed job in a span that continues the trace it was enqueued in. */
  function execute(job: StoredJob, counters: Counters): Promise<void> {
    return telemetry.span(
      `process ${job.type}`,
      {
        kind: "consumer",
        parent: carrierOf(job.trace_context),
        attributes: {
          ...messaging(job.type, "process"),
          "messaging.message.id": job.id,
          "groundwork.job.attempt": job.attempts,
        },
      },
      (span) => executeTraced(job, counters, span),
    );
  }

  async function executeTraced(job: StoredJob, counters: Counters, span: SpanHandle) {
    const handler = handlers.get(job.type);
    if (!handler) return; // claim only selects known types
    const controller = new AbortController();
    const context: JobContext | ScheduleContext = {
      id: job.id,
      type: job.type,
      attempt: job.attempts,
      maxAttempts: job.max_attempts,
      signal: controller.signal,
      createdAt: new Date(job.created_at),
      progress: (value: unknown) => reportProgress(job, value),
      ...(handler.schedule
        ? {
            scheduledAt: scheduledAtOf(job),
          }
        : {}),
    };
    const record = (outcome: "retried" | "failed" | "lost", error?: unknown) => {
      span.set({ "groundwork.job.outcome": outcome });
      if (error !== undefined) span.fail(error);
      if (outcome === "lost") {
        logger.warn(
          `Job "${job.type}" finished after this worker lost its lease; another worker owns it now.`,
          {
            type: job.type,
            id: job.id,
            attempt: job.attempts,
          },
        );
      } else counters[outcome]++;
    };
    const runExhausted = async (payload: unknown, error: unknown) => {
      if (!handler.onExhausted) return;
      try {
        await handler.onExhausted(payload, { ...errorText(error), attempt: job.attempts }, context);
      } catch (hookError) {
        logger.error(`onExhausted of job "${job.type}" threw.`, {
          id: job.id,
          error: errorText(hookError),
        });
      }
    };

    // Its worker stopped during the last attempt (the lease ran out): that attempt counts.
    if (job.attempts > job.max_attempts) {
      const error = new Error("The worker running the last attempt stopped before finishing.");
      record(await fail(job, handler, error, true), error);
      await runExhausted(job.payload, error);
      return;
    }

    let payload = job.payload;
    if (handler.schema) {
      // A schema that throws (a transform calling new Date(x).toISOString(), say) is as final as
      // one that rejects: the same payload would make it throw again.
      const checked = await validateWith(handler.schema, job.payload).catch((thrown: unknown) => {
        const { name, message } = errorText(thrown);
        return { ok: false as const, message: `the schema threw ${name}: ${message}` };
      });
      if (!checked.ok) {
        // A payload that doesn't validate never will: fail now instead of retrying.
        const error = new GroundworkError(
          "invalid_argument",
          `Invalid payload: ${checked.message}`,
        );
        record(await fail(job, handler, error, true), error);
        await runExhausted(job.payload, error);
        return;
      }
      payload = checked.value;
    }

    const timer =
      handler.timeoutMs === null
        ? undefined
        : setTimeout(() => {
            const error = new Error(`Timed out after ${handler.timeoutMs}ms.`);
            error.name = "TimeoutError";
            controller.abort(error);
          }, handler.timeoutMs);
    const heartbeat = setInterval(() => {
      extendLease(job)
        .then((kept) => {
          if (!kept && !controller.signal.aborted) {
            const error = new Error("This worker lost the job's lease.");
            error.name = "LeaseLostError";
            controller.abort(error);
          }
        })
        .catch((error: unknown) => {
          once.once("warn", "heartbeat", "Could not renew a job lease; retrying.", {
            error: errorText(error),
          });
        });
    }, renewEveryMs(leaseMs));
    try {
      const running = Promise.resolve().then(() => handler.run(payload, context));
      // A handler that ignores the signal keeps running, but its outcome no longer counts.
      running.catch(() => {});
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
          once: true,
        });
      });
      aborted.catch(() => {});
      let result: unknown;
      try {
        result = await Promise.race([running, aborted]);
      } catch (error) {
        const outcome = await fail(job, handler, error, false);
        record(outcome, error);
        if (outcome === "failed") await runExhausted(payload, error);
        return;
      }
      // The handler succeeded. Nothing after this counts as a failed attempt: retrying would
      // repeat its side effects, and onExhausted would report work that was done.
      if (await completeSucceeded(job, handler, result)) {
        counters.completed++;
        span.set({ "groundwork.job.outcome": "completed" });
      } else record("lost");
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
    }
  }

  /**
   * Marks a job whose handler succeeded as completed. A result that can't be stored (a `toJSON`
   * that throws, or JSON beyond what `jsonb` holds) is stored as `null` instead, with an error
   * logged. Any other error, a lost connection say, propagates: the job stays running until its
   * lease runs out and then runs again, as after a crash.
   */
  async function completeSucceeded(
    job: StoredJob,
    handler: Handler,
    result: unknown,
  ): Promise<boolean> {
    let stored: unknown;
    try {
      stored = toJsonValue(result);
      JSON.stringify(stored);
    } catch (error) {
      return completeWithoutResult(job, handler, error);
    }
    try {
      return await complete(job, handler, stored);
    } catch (error) {
      if (!UNSTORABLE.has(pgCode(error) ?? "")) throw error;
      return completeWithoutResult(job, handler, error);
    }
  }

  async function completeWithoutResult(job: StoredJob, handler: Handler, error: unknown) {
    logger.error(
      `Job "${job.type}" succeeded, but its result can't be stored; it's stored as null.`,
      {
        id: job.id,
        error: errorText(error),
      },
    );
    return complete(job, handler, null);
  }

  /**
   * While listening: how long until the next job this worker runs is due (including a running
   * one whose lease would run out), and the next of its schedules. Both `null` if there's none.
   * Measured on the database's clock (or the injected one), so the app's clock doesn't matter.
   */
  async function nextDue(): Promise<{ jobInMs: number | null; scheduleInMs: number | null }> {
    const types = [...handlers.keys()];
    const names = [...schedules.keys()];
    const list = (values: readonly string[]) =>
      sql.join(
        values.map((value) => sql`${value}::text`),
        sql`, `,
      );
    const [row] = rowsOf<{ job_ms: unknown; schedule_ms: unknown; now_ms: unknown }>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        select
          ${
            types.length === 0
              ? sql`null::float8`
              : sql`(select ${sql.raw(ms("min(j.run_at)"))} from ${table} j
                  where j.status in ('pending', 'running') and j.run_at > input.now
                    and j.type in (${list(types)}))`
          } as job_ms,
          ${
            names.length === 0
              ? sql`null::float8`
              : sql`(select ${sql.raw(ms("min(s.next_run_at)"))} from ${schedulesTable} s
                  where s.name in (${list(names)}))`
          } as schedule_ms,
          ${sql.raw(ms("input.now"))} as now_ms
        from input`),
    );
    if (!row) return { jobInMs: null, scheduleInMs: null };
    const nowMs = toNumber(row.now_ms);
    // One millisecond late rather than early: the columns are rounded down to the millisecond.
    const until = (value: unknown) =>
      value === null || value === undefined ? null : Math.max(0, toNumber(value) - nowMs + 1);
    return { jobInMs: until(row.job_ms), scheduleInMs: until(row.schedule_ms) };
  }

  async function loop(settings: {
    concurrency: number;
    deadline: number | null;
    signal: AbortSignal | undefined;
    pollMs: number;
    /** With `notify`: the poll while listening, a safety net for lost notifications. */
    listenPollMs: number | null;
    mode: "once" | "work";
  }): Promise<RunSummary> {
    const started = performance.now();
    const counters: Counters = { claimed: 0, completed: 0, retried: 0, failed: 0, scheduled: 0 };
    const inFlight = new Set<Promise<void>>();
    // Called once when the next job finishes. One set of listeners instead of a `.then` on every
    // running job each time round, which piled up on long jobs.
    const onFinish = new Set<() => void>();
    const nextFinish = () => new Promise<void>((resolve) => onFinish.add(resolve));
    const stopping = () =>
      settings.signal?.aborted === true ||
      (settings.deadline !== null && performance.now() >= settings.deadline);
    let lastTick = Number.NEGATIVE_INFINITY;
    // Whether a job finished or (with `notify`) a notification came since this round began: then
    // this round's view of what's due may be out of date, and it mustn't sleep on it.
    let woken = false;
    // With `notify`: whether the listen is up, and (as `performance.now()`) when one of this
    // worker's schedules is next due.
    let listening = false;
    let scheduleDueAt = Number.POSITIVE_INFINITY;
    const wakers = new Set<() => void>();
    const wake = () => {
      woken = true;
      for (const waker of [...wakers]) waker();
    };

    const wait = (msToWait: number) =>
      new Promise<void>((resolve) => {
        // A job that finished, or a notification for a job, while this round was busy (its claim,
        // or its look at what's due next, may not have seen it); or an abort then, which fired
        // its event before anyone listened.
        if (woken || settings.signal?.aborted === true) {
          resolve();
          return;
        }
        const timer = setTimeout(done, msToWait);
        settings.signal?.addEventListener("abort", done, { once: true });
        onFinish.add(done);
        wakers.add(done);
        function done() {
          clearTimeout(timer);
          // Without this, every idle poll of a long-running worker would leave a listener behind.
          settings.signal?.removeEventListener("abort", done);
          onFinish.delete(done);
          wakers.delete(done);
          resolve();
        }
      });

    const listener =
      settings.listenPollMs === null || channel === null
        ? null
        : startListening(
            db,
            channel,
            {
              notify(type) {
                if (!handlers.has(type)) return;
                // A trigger(), or a retried tick: the schedule is due now.
                if (type.startsWith(SCHEDULE_PREFIX)) scheduleDueAt = Number.NEGATIVE_INFINITY;
                wake();
              },
              listening() {
                listening = true;
                once.reset("listen");
                logger.info?.("The job worker is listening for new jobs.", { channel });
                // Anything enqueued while it wasn't listening sent its notification to no one.
                wake();
              },
              lost() {
                listening = false;
                once.once(
                  "warn",
                  "listen",
                  "The job worker lost its LISTEN connection; it polls every pollInterval until it's back.",
                );
              },
              failed(error) {
                listening = false;
                once.once(
                  "warn",
                  "listen",
                  "The job worker can't LISTEN for new jobs; it polls every pollInterval and keeps trying.",
                  { error: errorText(error) },
                );
              },
            },
            (attempt) => Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5)),
          );
    if (settings.listenPollMs !== null && channel !== null && listener === null) {
      once.once(
        "warn",
        "listen-unsupported",
        "notify is on, but this database's client can't LISTEN (it needs postgres-js, Bun SQL or a node-postgres Pool); the job worker polls instead.",
      );
    }

    try {
      while (!stopping()) {
        woken = false;
        try {
          const pollMs =
            listening && settings.listenPollMs !== null ? settings.listenPollMs : settings.pollMs;
          const at = performance.now();
          if (at - lastTick >= pollMs || at >= scheduleDueAt) {
            lastTick = at;
            scheduleDueAt = Number.POSITIVE_INFINITY;
            counters.scheduled += await tickSchedules();
          }
          const free = settings.concurrency - inFlight.size;
          const claimed = free > 0 ? await claim(free) : [];
          if (claimed.length > 0) once.reset("claim");
          counters.claimed += claimed.length;
          for (const job of claimed) {
            const promise: Promise<void> = execute(job, counters)
              .catch((error: unknown) => {
                // Only the database calls that record the outcome get here. The job stays
                // running until its lease runs out, then runs again; the other jobs go on.
                logger.error(
                  `Job "${job.type}" ran, but its outcome couldn't be recorded; it runs again after its lease.`,
                  { id: job.id, error: errorText(error) },
                );
              })
              .finally(() => {
                inFlight.delete(promise);
                // It may have set a retry or enqueued a follow-up the round didn't see.
                woken = true;
                const listeners = [...onFinish];
                onFinish.clear();
                for (const listener of listeners) listener();
              });
            inFlight.add(promise);
          }
          if (inFlight.size >= settings.concurrency) {
            await nextFinish();
          } else if (claimed.length < free) {
            // Nothing more is due right now.
            if (settings.mode === "once") {
              if (inFlight.size > 0) {
                await nextFinish(); // a finishing job may have enqueued another
              } else if (!woken) {
                break;
              }
              // Otherwise a job finished during this round's claim, after the claim had looked:
              // it may have freed a concurrency key or enqueued another, so look again.
            } else if (listening) {
              // Notifications wake it for new jobs. Delayed jobs, retries and schedules send
              // none when they come due, so it sleeps until the first of them.
              const due = await nextDue();
              if (due.scheduleInMs !== null) {
                scheduleDueAt = Math.min(scheduleDueAt, performance.now() + due.scheduleInMs);
              }
              await wait(Math.min(pollMs, due.jobInMs ?? pollMs, due.scheduleInMs ?? pollMs));
            } else {
              await wait(settings.pollMs);
            }
          }
        } catch (error) {
          if (settings.mode === "once") throw error;
          // A table that needs a migration isn't an outage, so its own message leads the log.
          once.once(
            "error",
            "claim",
            isGroundworkError(error) && error.code === "invalid_config"
              ? `${error.message} The job worker keeps retrying.`
              : "The job worker could not reach the database; it keeps retrying.",
            {
              error: errorText(error),
            },
          );
          await wait(settings.pollMs);
        }
      }
    } finally {
      await Promise.allSettled([...inFlight]);
      await listener?.stop();
    }
    return { ...counters, durationMs: Math.round(performance.now() - started) };
  }

  const validConcurrency = (value: unknown) =>
    value === undefined ? 4 : positiveInt(value, "concurrency", "invalid_argument");
  const validId = (id: unknown): id is string =>
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

  const jobs: Jobs = {
    define(type: string, definition: object) {
      validateName(type, "job type");
      if (type.startsWith(SCHEDULE_PREFIX)) {
        throw new GroundworkError(
          "invalid_config",
          `Job types can't start with "${SCHEDULE_PREFIX}"; that prefix is for schedules.`,
        );
      }
      if (typeof definition !== "object" || definition === null) {
        throw new GroundworkError(
          "invalid_config",
          `Job type "${type}" needs a definition object.`,
        );
      }
      const handler = addHandler(type, definition as Record<string, unknown>, {
        maxAttempts: 5,
        base: "30s",
        max: "1h",
        timeout: "5m",
      });
      return {
        type,
        enqueue: (payload: unknown, enqueueOptions?: EnqueueOptions) =>
          enqueue(handler, payload, enqueueOptions),
        enqueueMany: (
          items: readonly EnqueueManyItem<unknown>[],
          manyOptions?: EnqueueManyOptions,
        ) => enqueueMany(handler, items, manyOptions),
        cancel: (cancelOptions: CancelOptions) => cancelByKey(handler, cancelOptions),
      } as JobHandle<string, unknown>;
    },

    schedule(name: string, scheduleOptions: ScheduleOptions | CronScheduleOptions, run) {
      validateName(name, "schedule name");
      if (schedules.has(name)) {
        throw new GroundworkError("invalid_config", `Schedule "${name}" is already defined.`);
      }
      const given = (
        typeof scheduleOptions === "object" && scheduleOptions !== null ? scheduleOptions : {}
      ) as { every?: unknown; cron?: unknown; timezone?: unknown };
      if ((given.every === undefined) === (given.cron === undefined)) {
        throw new GroundworkError(
          "invalid_config",
          `Schedule "${name}" needs either { every }, such as "1h", or { cron }, such as "0 9 * * 1-5".`,
        );
      }
      let cron: CronSchedule | null = null;
      let every: Duration;
      let everyMs: number;
      if (given.cron !== undefined) {
        try {
          cron = parseCron(given.cron, given.timezone ?? "UTC");
        } catch (error) {
          if (isGroundworkError(error)) {
            throw new GroundworkError("invalid_config", `Schedule "${name}": ${error.message}`);
          }
          throw error;
        }
        everyMs = longestGapMs(cron, nowMs());
        every = asDuration(everyMs);
      } else {
        if (given.timezone !== undefined) {
          throw new GroundworkError(
            "invalid_config",
            `Schedule "${name}": timezone only applies to { cron } schedules.`,
          );
        }
        if (!isDuration(given.every)) {
          throw new GroundworkError(
            "invalid_config",
            `Schedule "${name}" needs { every }, such as "1h".`,
          );
        }
        every = given.every;
        everyMs = parseDuration(given.every, {
          label: `every of schedule "${name}"`,
          minMs: 1_000,
        });
      }
      const handler = addHandler(
        `${SCHEDULE_PREFIX}${name}`,
        {
          ...scheduleOptions,
          run: (_payload: unknown, context: JobContext) => run(context as ScheduleContext),
        },
        { maxAttempts: 3, base: "5s", max: "1m", timeout: "5m" },
        name,
      );
      schedules.set(name, {
        name,
        every,
        everyMs,
        maxAttempts: handler.maxAttempts,
        cron,
        stored: cron === null ? every : `${CRON_PREFIX}${cron.expression}|${cron.timezone}`,
      });
      schedulesSynced = false;
    },

    async trigger(name) {
      if (!schedules.has(name)) return false;
      await syncSchedules();
      const rows = rowsOf(
        await db.execute(sql`
          with triggered as (
            update ${schedulesTable} set next_run_at = ${now()}, updated_at = ${now()}
            where name = ${name}::text
            returning 1 as one${notifying(sql`${SCHEDULE_PREFIX}::text || name`)}
          )
          select one from triggered`),
      );
      return rows.length > 0;
    },

    runOnce(runOptions: RunOnceOptions = {}) {
      if ((runOptions as { budgetMs?: unknown }).budgetMs !== undefined) {
        throw new GroundworkError(
          "invalid_argument",
          'runOnce takes budget, a duration such as "10s"; budgetMs was removed in 1.0.',
        );
      }
      const budgetMs =
        runOptions.budget === undefined
          ? 10_000
          : parseDuration(runOptions.budget, { label: "budget", minMs: 1 });
      return loop({
        concurrency: validConcurrency(runOptions.concurrency),
        deadline: performance.now() + budgetMs,
        signal: undefined,
        pollMs: 0,
        listenPollMs: null,
        mode: "once",
      });
    },

    work(workOptions: WorkOptions = {}) {
      const pollMs = parseDuration(workOptions.pollInterval ?? "1s", {
        label: "pollInterval",
        maxMs: MAX_TIMER_MS,
        minMs: 10,
      });
      return loop({
        concurrency: validConcurrency(workOptions.concurrency),
        deadline: null,
        signal: workOptions.signal,
        pollMs,
        // While it listens, the poll is only a safety net, so a longer one is the default.
        listenPollMs:
          channel === null
            ? null
            : workOptions.pollInterval === undefined
              ? LISTEN_POLL_MS
              : pollMs,
        mode: "work",
      });
    },

    async get(id) {
      if (!validId(id)) return null;
      const [job] = await selectRecords(
        sql`select ${RECORD_WITH_PROGRESS} as record from ${table} j where j.id = ${id}::uuid`,
      );
      return job ? toRecord(job) : null;
    },

    async list(filter: JobListFilter = {}) {
      const limit = filter.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST) {
        throw new GroundworkError(
          "invalid_argument",
          `limit must be an integer from 1 to ${MAX_LIST}.`,
        );
      }
      const conditions: SQL[] = [];
      const listOf = (value: string | readonly string[]) =>
        (Array.isArray(value) ? value : [value]) as string[];
      const inList = (column: string, values: string[]) =>
        values.length === 0
          ? sql`false`
          : sql`${sql.raw(column)} in (${sql.join(
              values.map((v) => sql`${v}::text`),
              sql`, `,
            )})`;
      if (filter.type !== undefined) conditions.push(inList("j.type", listOf(filter.type)));
      if (filter.schedule !== undefined) {
        const names = listOf(filter.schedule).map((name) => `${SCHEDULE_PREFIX}${name}`);
        conditions.push(inList("j.type", names));
      }
      if (filter.status !== undefined) conditions.push(inList("j.status", listOf(filter.status)));
      if (filter.since !== undefined) {
        if (!(filter.since instanceof Date) || Number.isNaN(filter.since.getTime())) {
          throw new GroundworkError("invalid_argument", "since must be a valid Date.");
        }
        conditions.push(sql`j.created_at >= ${filter.since.toISOString()}::timestamptz`);
      }
      if (filter.until !== undefined) {
        if (!(filter.until instanceof Date) || Number.isNaN(filter.until.getTime())) {
          throw new GroundworkError("invalid_argument", "until must be a valid Date.");
        }
        conditions.push(sql`j.created_at < ${filter.until.toISOString()}::timestamptz`);
      }
      if (filter.after !== undefined) conditions.push(afterCondition("j", filter.after));
      const where =
        conditions.length === 0 ? sql`` : sql`where ${sql.join(conditions, sql` and `)}`;
      const jobs = await selectRecords(
        sql`select ${RECORD_WITH_PROGRESS} as record from ${table} j ${where} order by ${newestFirst("j")} limit ${limit}`,
      );
      return jobs.map(toRecord);
    },

    async retry(id) {
      if (!validId(id)) return false;
      try {
        const rows = rowsOf(
          await db.execute(sql`
            with retried as (
              update ${table} set status = 'pending', attempts = 0, run_at = ${now()}, completed_at = null,
                locked_by = null, locked_until = null, updated_at = ${now()}
              where id = ${id}::uuid and status in ('failed', 'cancelled')
              returning 1 as one${notifying(sql`type`)}
            )
            select one from retried`),
        );
        return rows.length > 0;
      } catch (error) {
        // Another job with the same dedupe key is already pending or running.
        if (pgCode(error) === "23505") return false;
        throw error;
      }
    },

    async cancel(id) {
      if (!validId(id)) return false;
      const rows = rowsOf(
        await db.execute(sql`
          update ${table} set status = 'cancelled', completed_at = ${now()}, updated_at = ${now()}
          where id = ${id}::uuid and status = 'pending' returning 1`),
      );
      return rows.length > 0;
    },

    async prune(pruneOptions) {
      if (typeof pruneOptions !== "object" || pruneOptions === null) {
        throw new GroundworkError(
          "invalid_argument",
          'prune needs { completedOlderThan }, such as "7d".',
        );
      }
      const completedMs = parseDuration(pruneOptions.completedOlderThan, {
        label: "completedOlderThan",
        minMs: 1,
      });
      const failedMs =
        pruneOptions.failedOlderThan === undefined
          ? completedMs
          : parseDuration(pruneOptions.failedOlderThan, { label: "failedOlderThan", minMs: 1 });
      let total = 0;
      for (;;) {
        const [row] = rowsOf<{ deleted: unknown }>(
          await db.execute(sql`
            with input as materialized (select ${now()} as now),
            doomed as (
              select j.id from ${table} j, input
              where (j.status in ('completed', 'cancelled') and j.completed_at < input.now - ${completedMs}::float8 * interval '1 millisecond')
                 or (j.status = 'failed' and j.completed_at < input.now - ${failedMs}::float8 * interval '1 millisecond')
              limit ${PRUNE_BATCH}
            ),
            deleted as (delete from ${table} where id in (select id from doomed) returning 1)
            select count(*)::int as deleted from deleted`),
        );
        const deleted = row ? toNumber(row.deleted) : 0;
        total += deleted;
        if (deleted < PRUNE_BATCH) return total;
      }
    },

    async health(): Promise<JobsHealth> {
      await syncSchedules();
      const typeRows = rowsOf<{
        type: string;
        pending: unknown;
        running: unknown;
        failed_last_day: unknown;
        oldest_pending_age_ms: unknown;
        last_success: unknown;
      }>(
        await db.execute(sql`
          with input as materialized (select ${now()} as now)
          select j.type,
            count(*) filter (where j.status = 'pending')::int as pending,
            count(*) filter (where j.status = 'running')::int as running,
            count(*) filter (where j.status = 'failed' and j.completed_at > input.now - interval '24 hours')::int as failed_last_day,
            ${sql.raw(ms("input.now"))} - ${sql.raw(ms("min(j.run_at) filter (where j.status = 'pending' and j.run_at <= input.now)"))} as oldest_pending_age_ms,
            ${sql.raw(ms("max(j.completed_at) filter (where j.status = 'completed')"))} as last_success
          from ${table} j, input
          group by j.type, input.now`),
      );
      const byType = new Map(typeRows.map((row) => [row.type, row]));
      const known = [...new Set([...handlers.keys(), ...byType.keys()])].sort();
      const types = known.map((type) => {
        const row = byType.get(type);
        const number = (value: unknown) =>
          value === null || value === undefined ? 0 : toNumber(value);
        return {
          type,
          pending: number(row?.pending),
          running: number(row?.running),
          failedLast24h: number(row?.failed_last_day),
          oldestPendingAgeMs:
            row?.oldest_pending_age_ms === null || row?.oldest_pending_age_ms === undefined
              ? null
              : Math.max(0, Math.round(toNumber(row.oldest_pending_age_ms))),
          lastSuccessAt:
            row?.last_success === null || row?.last_success === undefined
              ? null
              : new Date(toNumber(row.last_success)),
        };
      });

      const names = [...schedules.keys()];
      const scheduleRows =
        names.length === 0
          ? []
          : rowsOf<{
              name: string;
              every: string;
              next_run_at: unknown;
              last_run_at: unknown;
              last_success_at: unknown;
              last_failure_at: unknown;
              last_error: string | null;
              now: unknown;
            }>(
              await db.execute(sql`
                with input as materialized (select ${now()} as now)
                select s.name, s.every, ${sql.raw(ms("s.next_run_at"))} as next_run_at, ${sql.raw(ms("s.last_run_at"))} as last_run_at,
                  ${sql.raw(ms("s.last_success_at"))} as last_success_at, ${sql.raw(ms("s.last_failure_at"))} as last_failure_at,
                  s.last_error, ${sql.raw(ms("input.now"))} as now
                from ${schedulesTable} s, input
                where s.name in (${sql.join(
                  names.map((name) => sql`${name}::text`),
                  sql`, `,
                )})
                order by s.name`),
            );
      const optionalDate = (value: unknown) =>
        value === null || value === undefined ? null : new Date(toNumber(value));
      const schedulesHealth = scheduleRows.map((row) => {
        const entry = schedules.get(row.name);
        const lastSuccess = optionalDate(row.last_success_at);
        return {
          name: row.name,
          every: (entry?.every ?? row.every) as Duration,
          cron: entry?.cron?.expression ?? null,
          timezone: entry?.cron?.timezone ?? null,
          nextRunAt: new Date(toNumber(row.next_run_at)),
          lastRunAt: optionalDate(row.last_run_at),
          lastSuccessAt: lastSuccess,
          lastFailureAt: optionalDate(row.last_failure_at),
          lastError: row.last_error,
          healthy:
            lastSuccess !== null &&
            entry !== undefined &&
            toNumber(row.now) - lastSuccess.getTime() < entry.everyMs * 3,
        };
      });
      return { types, schedules: schedulesHealth };
    },
  };
  return jobs;
}
