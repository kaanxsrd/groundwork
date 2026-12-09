// `groundwork jobs` and `groundwork schedules`: see and steer the queue from a terminal.
import { sql } from "drizzle-orm";
import { type Duration, isDuration, parseDuration } from "../../internal/duration.ts";
import type { JobRecord, JobStatus } from "../../jobs/types.ts";
import { JOB_STATUSES } from "../../schema/jobs.ts";
import { type Command, int, list, str } from "../args.ts";
import type { Context } from "../context.ts";
import { CliError } from "../errors.ts";
import { confirm } from "../prompts.ts";
import { c, relativeTime, shortDuration, symbols, table } from "../terminal.ts";

export const STATUS_COLOR: Record<JobStatus, (text: string) => string> = {
  pending: c.blue,
  running: c.cyan,
  completed: c.green,
  failed: c.red,
  cancelled: c.dim,
};

export const STATUS_MARK: Record<JobStatus, string> = {
  pending: symbols.pending,
  running: "◐",
  completed: symbols.ok,
  failed: symbols.fail,
  cancelled: "⊘",
};

function duration(raw: string | undefined, flag: string): Duration | undefined {
  if (raw === undefined) return undefined;
  if (!isDuration(raw))
    throw new CliError(`--${flag} takes a duration such as 30m, 7d or 2w, not "${raw}".`);
  return raw;
}

function statuses(raw: readonly string[]): JobStatus[] {
  const values = raw
    .flatMap((item) => item.split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  for (const value of values) {
    if (!(JOB_STATUSES as readonly string[]).includes(value)) {
      throw new CliError(`--status is one of ${JOB_STATUSES.join(", ")}, not "${value}".`);
    }
  }
  return values as JobStatus[];
}

const firstLine = (text: string | null) => (text ?? "").split("\n")[0] ?? "";

/** When a job happened last: finished, started, or due. */
export function jobTime(job: JobRecord): string {
  if (job.completedAt) return relativeTime(job.completedAt);
  if (job.status === "running" && job.startedAt) return `started ${relativeTime(job.startedAt)}`;
  if (job.status === "pending")
    return job.runAt.getTime() > Date.now()
      ? relativeTime(job.runAt)
      : `due ${relativeTime(job.runAt)}`;
  return relativeTime(job.updatedAt);
}

export function jobTable(jobs: readonly JobRecord[], wide = false): string[] {
  return table(jobs, [
    {
      header: "ID",
      value: (job) => (wide ? job.id : job.id.slice(0, 8)),
      color: (text) => c.dim(text),
    },
    { header: "TYPE", value: (job) => job.type, max: 32 },
    {
      header: "STATUS",
      value: (job) => `${STATUS_MARK[job.status]} ${job.status}`,
      color: (text, job) => STATUS_COLOR[job.status](text),
    },
    { header: "TRY", value: (job) => `${job.attempts}/${job.maxAttempts}`, align: "right" },
    { header: "WHEN", value: jobTime },
    {
      header: "ERROR",
      value: (job) => firstLine(job.lastError),
      color: (text) => c.red(text),
      max: wide ? 120 : 48,
    },
  ]);
}

/** A job by its id, or by the first characters of it as `jobs list` shows them. */
async function findJob(context: Context, id: string): Promise<JobRecord> {
  const jobs = await context.jobs();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    const job = await jobs.get(id);
    if (!job) throw new CliError(`There's no job ${id}.`);
    return job;
  }
  if (!/^[0-9a-f-]{4,}$/i.test(id)) throw new CliError(`"${id}" isn't a job id.`);
  const connection = await context.connect();
  const rows = await connection.rows<{ id: string }>(
    sql`select id::text as id from ${connection.tables.jobs} where id::text like ${`${id.toLowerCase()}%`} limit 2`,
  );
  if (rows.length === 0) throw new CliError(`There's no job starting with ${id}.`);
  if (rows.length > 1)
    throw new CliError(`More than one job starts with ${id}: give more of the id.`);
  return (await jobs.get(rows[0]?.id ?? "")) as JobRecord;
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2) ?? "null";

const jobsList: Command = {
  name: "list",
  aliases: ["ls"],
  summary: "List jobs, newest first",
  options: {
    status: {
      type: "string",
      short: "s",
      multiple: true,
      value: "status",
      description: `${JOB_STATUSES.join(", ")} (repeat, or comma-separate)`,
    },
    type: {
      type: "string",
      short: "t",
      multiple: true,
      value: "type",
      description: "Only these types",
    },
    schedule: { type: "string", value: "name", description: "Only runs of this schedule" },
    since: { type: "string", value: "duration", description: "Created in the last 1h, 7d…" },
    limit: {
      type: "string",
      short: "l",
      value: "n",
      description: "How many (default 25, at most 1000)",
    },
    wide: { type: "boolean", short: "w", description: "Full ids and errors" },
  },
  examples: [
    "groundwork jobs list --status failed",
    "groundwork jobs list -t email.receipt -s pending,running --since 1h",
    "groundwork jobs list --json --limit 1000 | jq '.[].lastError'",
  ],
  async run(context, args) {
    const jobs = await context.jobs();
    const since = duration(str(args.values, "since"), "since");
    const status = statuses(list(args.values, "status"));
    const types = list(args.values, "type");
    const schedule = str(args.values, "schedule");
    const records = await jobs.list({
      ...(status.length > 0 ? { status } : {}),
      ...(types.length > 0 ? { type: types } : {}),
      ...(schedule ? { schedule } : {}),
      ...(since ? { since: new Date(Date.now() - parseDuration(since)) } : {}),
      limit: int(args.values, "limit", 25, 1000),
    });
    context.out(records, () =>
      records.length === 0
        ? [c.dim("No jobs match.")]
        : jobTable(records, args.values.wide === true),
    );
    return undefined;
  },
};

const jobsShow: Command = {
  name: "show",
  aliases: ["get"],
  summary: "Show a job: payload, result, error",
  usage: "<id>",
  examples: ["groundwork jobs show 0193a2b4"],
  async run(context, args) {
    const id = args.positionals[0];
    if (!id)
      throw new CliError(
        "Which job?",
        "groundwork jobs show <id> (the first 8 characters will do)",
      );
    const job = await findJob(context, id);
    const row = (label: string, value: string) => `  ${c.dim(label.padEnd(12))} ${value}`;
    const at = (date: Date | null) =>
      date ? `${date.toISOString()} ${c.dim(`(${relativeTime(date)})`)}` : c.dim("—");
    context.out(job, () => [
      `${c.bold(job.type)}  ${STATUS_COLOR[job.status](`${STATUS_MARK[job.status]} ${job.status}`)}`,
      c.dim(job.id),
      "",
      row(
        "attempts",
        `${job.attempts} of ${job.maxAttempts}${job.claims > job.attempts ? c.dim(` (${job.claims} claims)`) : ""}`,
      ),
      row("priority", String(job.priority)),
      ...(job.schedule ? [row("schedule", job.schedule)] : []),
      ...(job.dedupeKey ? [row("dedupe key", job.dedupeKey)] : []),
      ...(job.concurrencyKey ? [row("concurrency key", job.concurrencyKey)] : []),
      row("created", at(job.createdAt)),
      row("run at", at(job.runAt)),
      row("started", at(job.startedAt)),
      row("finished", at(job.completedAt)),
      ...(job.startedAt && job.completedAt
        ? [row("took", shortDuration(job.completedAt.getTime() - job.startedAt.getTime()))]
        : []),
      ...(job.lockedBy
        ? [row("worker", `${job.lockedBy} ${c.dim(`until ${relativeTime(job.lockedUntil)}`)}`)]
        : []),
      ...(job.progress !== null && job.progress !== undefined
        ? [row("progress", pretty(job.progress))]
        : []),
      "",
      c.bold("Payload"),
      ...pretty(job.payload)
        .split("\n")
        .map((line) => `  ${line}`),
      ...(job.result !== null && job.result !== undefined
        ? [
            "",
            c.bold("Result"),
            ...pretty(job.result)
              .split("\n")
              .map((line) => `  ${line}`),
          ]
        : []),
      ...(job.lastError
        ? [
            "",
            c.bold(c.red("Error")),
            ...job.lastError.split("\n").map((line) => `  ${c.red(line)}`),
          ]
        : []),
    ]);
    return undefined;
  },
};

async function bulk(
  context: Context,
  ids: readonly string[],
  action: "retry" | "cancel",
): Promise<{ id: string; done: boolean }[]> {
  const jobs = await context.jobs();
  const results: { id: string; done: boolean }[] = [];
  for (const raw of ids) {
    const job = await findJob(context, raw);
    results.push({ id: job.id, done: await jobs[action](job.id) });
  }
  return results;
}

const jobsRetry: Command = {
  name: "retry",
  summary: "Run failed or cancelled jobs again from attempt 1",
  usage: "[ids...]",
  options: {
    failed: { type: "boolean", description: "Every failed job (with --type, of those types)" },
    type: {
      type: "string",
      short: "t",
      multiple: true,
      value: "type",
      description: "With --failed: only these types",
    },
  },
  examples: [
    "groundwork jobs retry 0193a2b4",
    "groundwork jobs retry --failed --type email.receipt",
  ],
  async run(context, args) {
    let ids = [...args.positionals];
    if (args.values.failed === true) {
      const jobs = await context.jobs();
      const types = list(args.values, "type");
      const failed = await jobs.list({
        status: "failed",
        limit: 1000,
        ...(types.length ? { type: types } : {}),
      });
      if (failed.length === 0) {
        context.out([], () => [c.dim("No failed jobs.")]);
        return undefined;
      }
      if (
        context.canAsk &&
        !(await confirm({
          message: `Retry ${failed.length} failed job${failed.length === 1 ? "" : "s"}?`,
        }))
      ) {
        return 1;
      }
      ids = failed.map((job) => job.id);
    }
    if (ids.length === 0)
      throw new CliError("Which jobs?", "groundwork jobs retry <id>…, or --failed");
    const results = await bulk(context, ids, "retry");
    context.out(results, () =>
      results.map((result) =>
        result.done
          ? `${c.green(symbols.ok)} ${result.id} ${c.dim("is pending again")}`
          : `${c.yellow(symbols.warn)} ${result.id} ${c.dim("wasn't failed or cancelled")}`,
      ),
    );
    return results.some((result) => !result.done) ? 1 : undefined;
  },
};

const jobsCancel: Command = {
  name: "cancel",
  summary: "Cancel pending jobs",
  usage: "<ids...>",
  async run(context, args) {
    if (args.positionals.length === 0)
      throw new CliError("Which jobs?", "groundwork jobs cancel <id>…");
    const results = await bulk(context, args.positionals, "cancel");
    context.out(results, () =>
      results.map((result) =>
        result.done
          ? `${c.green(symbols.ok)} ${result.id} ${c.dim("cancelled")}`
          : `${c.yellow(symbols.warn)} ${result.id} ${c.dim("isn't pending (a running job can't be cancelled)")}`,
      ),
    );
    return results.some((result) => !result.done) ? 1 : undefined;
  },
};

const jobsEnqueue: Command = {
  name: "enqueue",
  aliases: ["add"],
  summary: "Enqueue a job by type, for testing or a one-off",
  usage: "<type>",
  options: {
    payload: {
      type: "string",
      short: "p",
      value: "json",
      description: "The payload, as JSON (default {})",
    },
    delay: { type: "string", value: "duration", description: "Run it after 30s, 5m…" },
    priority: { type: "string", value: "n", description: "Higher runs first" },
    "dedupe-key": {
      type: "string",
      value: "key",
      description: "Skip it when a job with this key is waiting",
    },
    "concurrency-key": {
      type: "string",
      value: "key",
      description: "Run it one at a time with other jobs with this key",
    },
  },
  examples: ['groundwork jobs enqueue email.receipt --payload \'{"orderId":"o_123"}\''],
  async run(context, args) {
    const type = args.positionals[0];
    if (!type) throw new CliError("Which type?", "groundwork jobs enqueue <type> --payload '{…}'");
    const raw = str(args.values, "payload") ?? "{}";
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new CliError(
        "--payload isn't valid JSON.",
        `Quote it for your shell: --payload '{"id":"x"}'`,
      );
    }
    const jobs = await context.jobs();
    // A handler is needed to define the type here; this process never runs it.
    const handle = jobs.define(type, { run: () => undefined });
    const delay = duration(str(args.values, "delay"), "delay");
    const priority = str(args.values, "priority");
    const dedupeKey = str(args.values, "dedupe-key");
    // The type's own concurrencyKey lives in the app's define(), which this process doesn't load.
    const concurrencyKey = str(args.values, "concurrency-key");
    const result = await handle.enqueue(payload, {
      ...(delay ? { delay } : {}),
      ...(priority !== undefined ? { priority: Number(priority) } : {}),
      ...(dedupeKey ? { dedupeKey } : {}),
      ...(concurrencyKey ? { concurrencyKey } : {}),
    });
    context.out(result, () => [
      `${c.green(symbols.ok)} Enqueued ${c.lavender(type)} ${c.dim(JSON.stringify(result))}`,
      c.dim("  A worker that has imported this type runs it."),
    ]);
    return undefined;
  },
};

const jobsPrune: Command = {
  name: "prune",
  summary: "Delete finished jobs older than a while",
  options: {
    completed: {
      type: "string",
      value: "duration",
      description: "Completed and cancelled older than this (default 7d)",
    },
    failed: {
      type: "string",
      value: "duration",
      description: "Failed older than this (default: --completed)",
    },
  },
  examples: ["groundwork jobs prune", "groundwork jobs prune --completed 1d --failed 30d --yes"],
  async run(context, args) {
    const completed = duration(str(args.values, "completed"), "completed") ?? "7d";
    const failed = duration(str(args.values, "failed"), "failed");
    if (context.canAsk) {
      const ok = await confirm({
        message: `Delete jobs finished over ${completed} ago${failed ? ` (failed: over ${failed})` : ""}?`,
        default: true,
      });
      if (!ok) return 1;
    }
    const jobs = await context.jobs();
    const deleted = await jobs.prune({
      completedOlderThan: completed,
      ...(failed ? { failedOlderThan: failed } : {}),
    });
    context.out({ deleted }, () => [
      `${c.green(symbols.ok)} Deleted ${deleted} job${deleted === 1 ? "" : "s"}`,
    ]);
    return undefined;
  },
};

const jobsStats: Command = {
  name: "stats",
  aliases: ["health"],
  summary: "Pending, running and failed, per type",
  async run(context) {
    const jobs = await context.jobs();
    const health = await jobs.health();
    context.out(health, () => {
      if (health.types.length === 0) return [c.dim("No jobs yet.")];
      return table(health.types, [
        { header: "TYPE", value: (type) => type.type, max: 40 },
        {
          header: "PENDING",
          value: (type) => String(type.pending),
          align: "right",
          color: (text, type) => (type.pending ? c.blue(text) : c.dim(text)),
        },
        {
          header: "RUNNING",
          value: (type) => String(type.running),
          align: "right",
          color: (text, type) => (type.running ? c.cyan(text) : c.dim(text)),
        },
        {
          header: "FAILED 24H",
          value: (type) => String(type.failedLast24h),
          align: "right",
          color: (text, type) => (type.failedLast24h ? c.red(text) : c.dim(text)),
        },
        {
          header: "OLDEST WAITING",
          value: (type) =>
            type.oldestPendingAgeMs === null ? "—" : shortDuration(type.oldestPendingAgeMs),
        },
        { header: "LAST SUCCESS", value: (type) => relativeTime(type.lastSuccessAt) },
      ]);
    });
    return undefined;
  },
};

export const jobs: Command = {
  name: "jobs",
  aliases: ["j"],
  group: "Operate",
  summary: "List, inspect, retry, cancel and prune jobs",
  subcommands: [jobsList, jobsShow, jobsStats, jobsRetry, jobsCancel, jobsEnqueue, jobsPrune],
  run: (context, args) => (jobsStats.run as NonNullable<Command["run"]>)(context, args),
};

/**
 * How a schedule is doing, from its row alone (the CLI doesn't have the app's definitions):
 * `behind` when it's been due for over 2 minutes, so no worker is running it; `failing` when its
 * last run failed; `new` before its first run.
 */
export type ScheduleState = "ok" | "behind" | "failing" | "new";

export interface ScheduleRow {
  readonly name: string;
  /** A duration such as `1h`, or `null` for a cron schedule. */
  readonly every: string | null;
  readonly cron: string | null;
  readonly timezone: string | null;
  readonly nextRunAt: Date;
  readonly lastRunAt: Date | null;
  readonly lastSuccessAt: Date | null;
  readonly lastFailureAt: Date | null;
  readonly lastError: string | null;
  readonly state: ScheduleState;
}

const BEHIND_MS = 2 * 60_000;

/** Every schedule in the table, as workers recorded them. */
export async function listSchedules(context: Context): Promise<ScheduleRow[]> {
  const connection = await context.connect();
  const rows = await connection.rows<{
    name: string;
    every: string;
    next_run_at: string | Date;
    last_run_at: string | Date | null;
    last_success_at: string | Date | null;
    last_failure_at: string | Date | null;
    last_error: string | null;
    overdue_ms: string | number;
  }>(
    sql`select name, every, next_run_at, last_run_at, last_success_at, last_failure_at, last_error,
          (extract(epoch from now() - next_run_at) * 1000)::bigint::text as overdue_ms
        from ${connection.tables.jobSchedules} order by next_run_at, name`,
  );
  const date = (value: string | Date | null) => (value === null ? null : new Date(value));
  return rows.map((row) => {
    // a cron schedule is stored as `cron:<expression>|<time zone>`
    const cron = row.every.startsWith("cron:") ? row.every.slice(5).split("|") : null;
    const lastSuccessAt = date(row.last_success_at);
    const lastFailureAt = date(row.last_failure_at);
    const state: ScheduleState =
      Number(row.overdue_ms) > BEHIND_MS
        ? "behind"
        : lastFailureAt && (!lastSuccessAt || lastFailureAt > lastSuccessAt)
          ? "failing"
          : lastSuccessAt === null
            ? "new"
            : "ok";
    return {
      name: row.name,
      every: cron ? null : row.every,
      cron: cron?.[0] ?? null,
      timezone: cron?.[1] ?? null,
      nextRunAt: new Date(row.next_run_at),
      lastRunAt: date(row.last_run_at),
      lastSuccessAt,
      lastFailureAt,
      lastError: row.last_error,
      state,
    };
  });
}

export const SCHEDULE_STATE: Record<
  ScheduleState,
  { text: string; color: (text: string) => string }
> = {
  ok: { text: `${symbols.ok} healthy`, color: c.green },
  new: { text: `${symbols.pending} not run yet`, color: c.dim },
  behind: { text: `${symbols.warn} behind`, color: c.yellow },
  failing: { text: `${symbols.fail} failing`, color: c.red },
};

export function scheduleEvery(schedule: ScheduleRow): string {
  return schedule.cron
    ? `${schedule.cron}${schedule.timezone ? ` ${schedule.timezone}` : ""}`
    : `every ${schedule.every}`;
}

export function scheduleTable(schedules: readonly ScheduleRow[]): string[] {
  return table(schedules, [
    { header: "SCHEDULE", value: (schedule) => schedule.name, max: 36 },
    { header: "WHEN", value: scheduleEvery, max: 32 },
    { header: "NEXT", value: (schedule) => relativeTime(schedule.nextRunAt) },
    { header: "LAST RUN", value: (schedule) => relativeTime(schedule.lastRunAt) },
    {
      header: "STATUS",
      value: (schedule) => SCHEDULE_STATE[schedule.state].text,
      color: (text, schedule) => SCHEDULE_STATE[schedule.state].color(text),
    },
    {
      header: "LAST ERROR",
      value: (schedule) => firstLine(schedule.lastError),
      color: (text) => c.red(text),
      max: 40,
    },
  ]);
}

const schedulesList: Command = {
  name: "list",
  aliases: ["ls"],
  summary: "List schedules and when they run next",
  async run(context) {
    const schedules = await listSchedules(context);
    context.out(schedules, () =>
      schedules.length === 0
        ? [c.dim("No schedules yet: a worker records each one the first time it runs.")]
        : scheduleTable(schedules),
    );
    return undefined;
  },
};

/** Makes a schedule due now; the next worker to poll runs it. */
export async function triggerSchedule(context: Context, name: string): Promise<boolean> {
  const connection = await context.connect();
  const table = connection.tables.jobSchedules;
  const rows = await connection.rows<{ name: string }>(
    sql`update ${table} set next_run_at = now(), updated_at = now() where name = ${name} returning name`,
  );
  return rows.length > 0;
}

const schedulesTrigger: Command = {
  name: "trigger",
  aliases: ["run"],
  summary: "Make a schedule due now",
  usage: "<name>",
  description:
    "Moves the schedule's next run to now. The next worker to poll runs it once, then it carries on as before.",
  async run(context, args) {
    const name = args.positionals[0];
    if (!name) throw new CliError("Which schedule?", "groundwork schedules trigger <name>");
    if (!(await triggerSchedule(context, name))) {
      throw new CliError(`There's no schedule called ${name}.`, "See groundwork schedules list.");
    }
    context.out({ triggered: name }, () => [
      `${c.green(symbols.ok)} ${c.lavender(name)} is due now ${c.dim("(a worker runs it at its next poll)")}`,
    ]);
    return undefined;
  },
};

export const schedules: Command = {
  name: "schedules",
  aliases: ["s"],
  group: "Operate",
  summary: "List schedules, or run one now",
  subcommands: [schedulesList, schedulesTrigger],
  run: (context, args) => (schedulesList.run as NonNullable<Command["run"]>)(context, args),
};
