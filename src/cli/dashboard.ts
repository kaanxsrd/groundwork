// `groundwork ui`: a full-screen dashboard of the queue, schedules, audit log and API keys, live.
// It redraws every couple of seconds and, when the driver can LISTEN, the moment a job is enqueued.
import { basename } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { sql } from "drizzle-orm";
import type { ApiKeyRecord, ApiKeys } from "../api-keys/types.ts";
import type { AuditEntry } from "../audit/types.ts";
import { notifyChannel, startListening } from "../jobs/listen.ts";
import type { JobRecord, JobStatus, JobsHealth } from "../jobs/types.ts";
import { actorOf, entityOf } from "./commands/audit.ts";
import {
  jobTime,
  listSchedules,
  SCHEDULE_STATE,
  type ScheduleRow,
  STATUS_COLOR,
  STATUS_MARK,
  scheduleEvery,
  triggerSchedule,
} from "./commands/jobs.ts";
import { loadApiKeys } from "./commands/keys.ts";
import type { Context } from "./context.ts";
import { type Connection, describeTarget, existingTables } from "./database.ts";
import { CliError } from "./errors.ts";
import type { Key } from "./prompts.ts";
import {
  c,
  pad,
  relativeTime,
  shortDuration,
  symbols,
  truncate,
  visibleWidth,
} from "./terminal.ts";

export type Tab = "overview" | "jobs" | "schedules" | "audit" | "keys";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "jobs", label: "Jobs" },
  { id: "schedules", label: "Schedules" },
  { id: "audit", label: "Audit" },
  { id: "keys", label: "Keys" },
];
const FILTERS: readonly (JobStatus | "all")[] = [
  "all",
  "pending",
  "running",
  "failed",
  "completed",
  "cancelled",
];
const SPARK = "▁▂▃▄▅▆▇█";

interface Data {
  health: JobsHealth | null;
  schedules: ScheduleRow[];
  counts: Partial<Record<JobStatus, number>>;
  /** Completed jobs per minute, the last 30 minutes, oldest first. */
  throughput: number[];
  jobs: JobRecord[];
  audit: AuditEntry[];
  keys: ApiKeyRecord[] | null;
  keysError: string | null;
  loadedAt: Date | null;
  latencyMs: number;
}

interface Confirm {
  readonly message: string;
  readonly action: () => Promise<string>;
}

interface State {
  tab: Tab;
  cursor: Record<Tab, number>;
  filter: (typeof FILTERS)[number];
  search: string;
  typing: boolean;
  detail: boolean;
  help: boolean;
  confirm: Confirm | null;
  flash: { text: string; error: boolean; until: number } | null;
  live: "listening" | "polling";
  error: string | null;
}

/** Cuts a line with escape codes to `width` columns on screen, closing any open style. */
function clip(line: string, width: number): string {
  if (visibleWidth(line) <= width) return line;
  let out = "";
  let shown = 0;
  for (let index = 0; index < line.length; ) {
    if (line[index] === "\x1b" && line[index + 1] === "[") {
      // an escape sequence: ESC [ parameters, up to a letter
      let end = index + 2;
      while (end < line.length && !/[A-Za-z]/.test(line[end] ?? "A")) end += 1;
      out += line.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (shown >= width - 1) {
      out += "…";
      break;
    }
    const char = String.fromCodePoint(line.codePointAt(index) ?? 32);
    out += char;
    shown += 1;
    index += char.length;
  }
  return out.length === stripped(out).length ? out : `${out}\x1b[0m`;
}

/** `text` without escape codes. */
const stripped = (text: string) => stripVTControlCharacters(text);

function sparkline(values: readonly number[]): string {
  const max = Math.max(1, ...values);
  return values
    .map((value) =>
      value === 0
        ? c.dim("·")
        : c.indigo(SPARK[Math.min(7, Math.floor((value / max) * 7.999))] ?? ""),
    )
    .join("");
}

function tile(
  label: string,
  value: number | string,
  color: (text: string) => string,
  width: number,
): string[] {
  const inner = Math.max(8, width - 2);
  return [
    c.dim(`╭${"─".repeat(inner)}╮`),
    `${c.dim("│")}${pad(` ${c.dim(label)}`, inner)}${c.dim("│")}`,
    `${c.dim("│")}${pad(` ${c.bold(color(String(value)))}`, inner)}${c.dim("│")}`,
    c.dim(`╰${"─".repeat(inner)}╯`),
  ];
}

/** Lines side by side, `gap` apart. */
function beside(blocks: readonly string[][], gap = 1): string[] {
  const height = Math.max(...blocks.map((block) => block.length));
  const widths = blocks.map((block) => Math.max(0, ...block.map(visibleWidth)));
  const lines: string[] = [];
  for (let row = 0; row < height; row++) {
    lines.push(
      blocks.map((block, index) => pad(block[row] ?? "", widths[index] ?? 0)).join(" ".repeat(gap)),
    );
  }
  return lines;
}

/** A window of `rows` around `cursor`. */
function windowOf<T>(
  items: readonly T[],
  cursor: number,
  rows: number,
): { start: number; items: T[] } {
  const start = Math.min(
    Math.max(0, cursor - Math.floor(rows / 2)),
    Math.max(0, items.length - rows),
  );
  return { start, items: items.slice(start, start + rows) };
}

function json(value: unknown): string[] {
  return (JSON.stringify(value, null, 2) ?? "null").split("\n");
}

export interface DashboardOptions {
  /** Print one frame and return, without a terminal. */
  readonly once?: boolean | undefined;
  readonly tab?: Tab | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** The terminal to read keys from and draw on. Defaults to the process's; tests pass their own. */
  readonly terminal?:
    | { readonly input: TerminalInput; readonly output: TerminalOutput }
    | undefined;
}

/** What the dashboard reads keys from: a TTY's stdin, or a stream acting as one. */
export interface TerminalInput extends NodeJS.ReadableStream {
  readonly isTTY?: boolean | undefined;
  setRawMode(mode: boolean): unknown;
}

/** What the dashboard draws on. */
export interface TerminalOutput extends NodeJS.WritableStream {
  readonly isTTY?: boolean | undefined;
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
}

export const DASHBOARD_TABS: readonly Tab[] = TABS.map((tab) => tab.id);

export async function dashboard(context: Context, options: DashboardOptions = {}): Promise<void> {
  const stdin: TerminalInput = options.terminal?.input ?? process.stdin;
  const stdout: TerminalOutput = options.terminal?.output ?? process.stdout;
  if (!options.once && (!stdin.isTTY || !stdout.isTTY)) {
    throw new CliError(
      "The dashboard needs a terminal.",
      "Print one frame with groundwork ui --once, or try groundwork jobs stats.",
    );
  }
  const config = context.config();
  const connection: Connection = await context.connect();
  const jobsModule = await context.jobs();
  const audit = await context.audit();
  const { tables } = connection;
  const present = await existingTables(connection, [
    tables.jobs,
    tables.jobSchedules,
    tables.auditLog,
    tables.apiKeys,
  ]);
  const hasJobs = present.has(tables.jobs) && present.has(tables.jobSchedules);
  const hasAudit = present.has(tables.auditLog);
  const hasKeys = present.has(tables.apiKeys);

  const data: Data = {
    health: null,
    schedules: [],
    counts: {},
    throughput: Array.from({ length: 30 }, () => 0),
    jobs: [],
    audit: [],
    keys: null,
    keysError: null,
    loadedAt: null,
    latencyMs: 0,
  };
  const state: State = {
    tab: "overview",
    cursor: { overview: 0, jobs: 0, schedules: 0, audit: 0, keys: 0 },
    filter: "all",
    search: "",
    typing: false,
    detail: false,
    help: false,
    confirm: null,
    flash: null,
    live: "polling",
    error: null,
  };

  let keysModule: ApiKeys<string> | null = null;
  if (hasKeys) {
    try {
      keysModule = await loadApiKeys(context);
    } catch (error) {
      data.keysError = (error as Error).message;
    }
  }

  const flash = (text: string, error = false) => {
    state.flash = { text, error, until: Date.now() + 4_000 };
  };

  // ── data ────────────────────────────────────────────────────────────────────────────────
  let loading: Promise<void> | null = null;
  let queued = false;
  async function load(): Promise<void> {
    const started = performance.now();
    if (hasJobs) {
      const filter = state.filter;
      const [health, counts, throughput, jobs, scheduleRows] = await Promise.all([
        jobsModule.health(),
        connection.rows<{ status: JobStatus; count: string }>(
          sql`select status, count(*)::text as count from ${tables.jobs} group by status`,
        ),
        connection.rows<{ minute: number; count: string }>(
          sql`select (extract(epoch from now() - date_trunc('minute', completed_at)) / 60)::int as minute,
                     count(*)::text as count
              from ${tables.jobs}
              where status = 'completed' and completed_at > now() - interval '30 minutes'
              group by 1`,
        ),
        jobsModule.list({ ...(filter === "all" ? {} : { status: filter }), limit: 500 }),
        listSchedules(context),
      ]);
      data.health = health;
      data.schedules = scheduleRows;
      data.counts = Object.fromEntries(counts.map((row) => [row.status, Number(row.count)]));
      const buckets = Array.from({ length: 30 }, () => 0);
      for (const row of throughput) {
        const index = 29 - Number(row.minute);
        if (index >= 0 && index < 30) buckets[index] = Number(row.count);
      }
      data.throughput = buckets;
      data.jobs = jobs;
    }
    if (hasAudit) data.audit = (await audit.query({ limit: 200 })).entries;
    if (keysModule) data.keys = await keysModule.list({ limit: 500 });
    data.latencyMs = performance.now() - started;
    data.loadedAt = new Date();
  }
  function refresh(): void {
    if (loading) {
      queued = true;
      return;
    }
    loading = load()
      .then(() => {
        state.error = null;
      })
      .catch((error: unknown) => {
        state.error = (error as Error).message.split("\n")[0] ?? "Loading failed";
      })
      .finally(() => {
        loading = null;
        draw();
        if (queued) {
          queued = false;
          refresh();
        }
      });
  }

  // ── views ───────────────────────────────────────────────────────────────────────────────
  const visibleJobs = () => {
    const search = state.search.toLowerCase();
    return search
      ? data.jobs.filter(
          (job) => job.type.toLowerCase().includes(search) || job.id.startsWith(search),
        )
      : data.jobs;
  };
  const visibleAudit = () => {
    const search = state.search.toLowerCase();
    return search
      ? data.audit.filter((entry) =>
          `${entry.action} ${actorOf(entry)} ${entityOf(entry)} ${entry.summary ?? ""}`
            .toLowerCase()
            .includes(search),
        )
      : data.audit;
  };
  const schedules = (): ScheduleRow[] => data.schedules;
  const itemCount = (tab: Tab): number =>
    tab === "jobs"
      ? visibleJobs().length
      : tab === "schedules"
        ? schedules().length
        : tab === "audit"
          ? visibleAudit().length
          : tab === "keys"
            ? (data.keys?.length ?? 0)
            : 0;

  function rowLine(selected: boolean, text: string, width: number): string {
    const marker = selected ? c.indigo(symbols.pointer) : " ";
    const line = `${marker} ${text}`;
    return selected ? c.bold(clip(line, width)) : clip(line, width);
  }

  function overview(width: number, height: number): string[] {
    if (!hasJobs) return [c.dim("No jobs tables here yet. groundwork doctor says what's missing.")];
    const counts = data.counts;
    const failed24 = data.health?.types.reduce((sum, type) => sum + type.failedLast24h, 0) ?? 0;
    const tileWidth = Math.max(14, Math.min(24, Math.floor((width - 4) / 4)));
    const lines = beside([
      tile("pending", counts.pending ?? 0, c.blue, tileWidth),
      tile("running", counts.running ?? 0, c.cyan, tileWidth),
      tile("failed 24h", failed24, failed24 ? c.red : c.green, tileWidth),
      tile("completed", counts.completed ?? 0, c.green, tileWidth),
    ]);
    const total = data.throughput.reduce((sum, value) => sum + value, 0);
    lines.push(
      "",
      `${c.bold("Throughput")} ${c.dim(`completed per minute, last 30m: ${total} total`)}`,
      `  ${sparkline(data.throughput)}  ${c.dim(`${Math.max(...data.throughput)}/min peak`)}`,
      "",
      c.bold("Types"),
    );
    const types = [...(data.health?.types ?? [])].sort(
      (a, b) => b.pending + b.running - (a.pending + a.running),
    );
    const typeRows = Math.max(
      1,
      Math.min(types.length, Math.floor((height - lines.length - 6) / 2)),
    );
    if (types.length === 0) lines.push(c.dim("  No jobs yet."));
    for (const type of types.slice(0, typeRows)) {
      lines.push(
        clip(
          `  ${pad(truncate(type.type, 30), 30)} ${c.blue(pad(String(type.pending), 6, "right"))} pending ${c.cyan(pad(String(type.running), 4, "right"))} running ${type.failedLast24h ? c.red(pad(String(type.failedLast24h), 4, "right")) : c.dim(pad("0", 4, "right"))} failed  ${c.dim(`last ok ${relativeTime(type.lastSuccessAt)}`)}`,
          width,
        ),
      );
    }
    const list = schedules();
    const behind = list.filter(
      (schedule) => schedule.state === "behind" || schedule.state === "failing",
    );
    const nextDue = [...list].sort((a, b) => a.nextRunAt.getTime() - b.nextRunAt.getTime())[0];
    lines.push(
      "",
      `${c.bold("Schedules")}  ${list.length} total${behind.length ? `, ${c.yellow(`${behind.length} behind or failing`)}` : list.length ? `, ${c.green("all healthy")}` : ""}${nextDue ? c.dim(`  next: ${nextDue.name} ${relativeTime(nextDue.nextRunAt)}`) : ""}`,
    );
    if (hasAudit && data.audit.length > 0) {
      lines.push("", c.bold("Recent activity"));
      const room = Math.max(1, height - lines.length);
      for (const entry of data.audit.slice(0, room)) {
        lines.push(
          clip(
            `  ${c.dim(relativeTime(entry.occurredAt).padEnd(9))} ${pad(truncate(actorOf(entry), 20), 20)} ${c.lavender(entry.action)} ${c.dim(entityOf(entry))}`,
            width,
          ),
        );
      }
    }
    return lines.slice(0, height);
  }

  function jobsView(width: number, height: number): string[] {
    if (!hasJobs) return [c.dim("No jobs tables here yet.")];
    const jobs = visibleJobs();
    const filters = FILTERS.map((filter) =>
      filter === state.filter ? c.inverse(` ${filter} `) : c.dim(` ${filter} `),
    ).join("");
    const head = [
      `${filters}  ${state.search || state.typing ? `${c.dim("/")}${state.search}${state.typing ? c.inverse(" ") : ""}` : c.dim("/ to search")}  ${c.dim(`${jobs.length} shown`)}`,
      "",
    ];
    const detailHeight = state.detail ? Math.floor(height / 2) : 0;
    const rows = Math.max(1, height - head.length - 1 - detailHeight);
    const cursor = Math.min(state.cursor.jobs, Math.max(0, jobs.length - 1));
    const view = windowOf(jobs, cursor, rows);
    const lines = [
      ...head,
      c.dim(
        `  ${pad("ID", 9)}${pad("TYPE", 30)} ${pad("STATUS", 12)} ${pad("TRY", 6)} ${pad("WHEN", 16)} ERROR`,
      ),
    ];
    if (jobs.length === 0) lines.push(c.dim("  No jobs match."));
    view.items.forEach((job, offset) => {
      const selected = view.start + offset === cursor;
      const status = STATUS_COLOR[job.status](pad(`${STATUS_MARK[job.status]} ${job.status}`, 12));
      lines.push(
        rowLine(
          selected,
          `${c.dim(job.id.slice(0, 8))} ${pad(truncate(job.type, 29), 30)}${status} ${pad(`${job.attempts}/${job.maxAttempts}`, 6)} ${pad(truncate(jobTime(job), 16), 16)} ${c.red((job.lastError ?? "").split("\n")[0] ?? "")}`,
          width,
        ),
      );
    });
    const job = jobs[cursor];
    if (state.detail && job) {
      while (lines.length < height - detailHeight) lines.push("");
      lines.push(c.dim(symbols.line.repeat(width)));
      const detail = [
        `${c.bold(job.type)} ${c.dim(job.id)}  ${STATUS_COLOR[job.status](job.status)}  ${c.dim(`attempt ${job.attempts}/${job.maxAttempts}, created ${relativeTime(job.createdAt)}`)}`,
        ...(job.lockedBy
          ? [c.dim(`worker ${job.lockedBy}, lease ${relativeTime(job.lockedUntil)}`)]
          : []),
        `${c.bold("payload")} ${json(job.payload).join(" ")}`,
        ...(job.result !== null && job.result !== undefined
          ? [`${c.bold("result")}  ${json(job.result).join(" ")}`]
          : []),
        ...(job.lastError ? job.lastError.split("\n").map((line) => c.red(line)) : []),
      ];
      lines.push(...detail.slice(0, detailHeight - 1).map((line) => clip(line, width)));
    }
    return lines;
  }

  function schedulesView(width: number, height: number): string[] {
    if (!hasJobs) return [c.dim("No jobs tables here yet.")];
    const list = schedules();
    const lines = [
      c.dim(
        `  ${pad("SCHEDULE", 30)} ${pad("WHEN", 26)} ${pad("NEXT", 12)} ${pad("LAST RUN", 12)} STATUS`,
      ),
    ];
    if (list.length === 0)
      lines.push(c.dim("  No schedules yet: a worker records each one the first time it runs."));
    const cursor = Math.min(state.cursor.schedules, Math.max(0, list.length - 1));
    const view = windowOf(list, cursor, height - 4);
    view.items.forEach((schedule, offset) => {
      lines.push(
        rowLine(
          view.start + offset === cursor,
          `${pad(truncate(schedule.name, 30), 30)} ${pad(truncate(scheduleEvery(schedule), 26), 26)} ${pad(relativeTime(schedule.nextRunAt), 12)} ${pad(relativeTime(schedule.lastRunAt), 12)} ${SCHEDULE_STATE[schedule.state].color(SCHEDULE_STATE[schedule.state].text)}`,
          width,
        ),
      );
    });
    const selected = list[cursor];
    if (selected?.lastError) {
      lines.push(
        "",
        c.bold(c.red("Last error")),
        ...selected.lastError
          .split("\n")
          .slice(0, 4)
          .map((line) => clip(`  ${c.red(line)}`, width)),
      );
    }
    return lines;
  }

  function auditView(width: number, height: number): string[] {
    if (!hasAudit) return [c.dim("No audit log table here.")];
    const entries = visibleAudit();
    const detailHeight = state.detail ? Math.floor(height / 2) : 0;
    const lines = [
      `${state.search || state.typing ? `${c.dim("/")}${state.search}${state.typing ? c.inverse(" ") : ""}` : c.dim("/ to search")}  ${c.dim(`${entries.length} of the latest ${data.audit.length}`)}`,
      "",
    ];
    const cursor = Math.min(state.cursor.audit, Math.max(0, entries.length - 1));
    const view = windowOf(entries, cursor, Math.max(1, height - lines.length - detailHeight));
    if (entries.length === 0) lines.push(c.dim("  No entries."));
    view.items.forEach((entry, offset) => {
      lines.push(
        rowLine(
          view.start + offset === cursor,
          `${c.dim(pad(relativeTime(entry.occurredAt), 10))} ${pad(truncate(actorOf(entry), 22), 22)} ${c.lavender(pad(truncate(entry.action, 28), 28))} ${pad(truncate(entityOf(entry), 22), 22)} ${c.dim(entry.summary ?? "")}`,
          width,
        ),
      );
    });
    const entry = entries[cursor];
    if (state.detail && entry) {
      while (lines.length < height - detailHeight) lines.push("");
      lines.push(c.dim(symbols.line.repeat(width)));
      const detail = [
        `${c.bold(entry.action)} ${c.dim(`#${entry.id} ${entry.occurredAt.toISOString()}`)}${entry.requestId ? c.dim(` request ${entry.requestId}`) : ""}${entry.ip ? c.dim(` from ${entry.ip}`) : ""}`,
        ...(entry.changes ? [`${c.bold("changes")}  ${json(entry.changes).join(" ")}`] : []),
        ...(entry.metadata ? [`${c.bold("metadata")} ${json(entry.metadata).join(" ")}`] : []),
      ];
      lines.push(...detail.slice(0, detailHeight - 1).map((line) => clip(line, width)));
    }
    return lines;
  }

  function keysView(width: number, height: number): string[] {
    if (!hasKeys) return [c.dim("No API keys table here.")];
    if (data.keysError) return [c.yellow(`${symbols.warn} ${data.keysError}`)];
    const keys = data.keys ?? [];
    const prefixWidth = Math.max(6, ...(data.keys ?? []).map((key) => key.prefix.length));
    const lines = [
      c.dim(
        `  ${pad("NAME", 24)} ${pad("PREFIX", prefixWidth)} ${pad("STATUS", 10)} ${pad("LAST USED", 12)} SCOPES`,
      ),
    ];
    if (keys.length === 0) lines.push(c.dim("  No keys. groundwork keys create makes one."));
    const cursor = Math.min(state.cursor.keys, Math.max(0, keys.length - 1));
    const view = windowOf(keys, cursor, height - 2);
    const colors: Record<ApiKeyRecord["status"], (text: string) => string> = {
      active: c.green,
      suspended: c.yellow,
      expired: c.dim,
      revoked: c.red,
    };
    view.items.forEach((key, offset) => {
      lines.push(
        rowLine(
          view.start + offset === cursor,
          `${pad(truncate(key.name, 24), 24)} ${c.lavender(pad(key.prefix, prefixWidth))} ${colors[key.status](pad(key.status, 10))} ${pad(relativeTime(key.lastUsedAt), 12)} ${c.dim(key.scopes.join(", "))}`,
          width,
        ),
      );
    });
    return lines;
  }

  const HINTS: Record<Tab, string> = {
    overview: "1-5 tabs  r refresh  ? help  q quit",
    jobs: "↑↓ move  enter details  f filter  / search  R retry  c cancel  ? help  q quit",
    schedules: "↑↓ move  t run now  ? help  q quit",
    audit: "↑↓ move  enter details  / search  ? help  q quit",
    keys: "↑↓ move  x revoke  s suspend 1h  u reinstate  ? help  q quit",
  };

  function helpView(): string[] {
    return [
      c.bold("Keys"),
      "",
      `  ${c.lavender("1-5, tab, ←→")}   switch tabs`,
      `  ${c.lavender("↑↓, j k")}        move; ${c.lavender("pgup pgdn g G")} jump`,
      `  ${c.lavender("enter")}          details (jobs, audit); ${c.lavender("esc")} closes`,
      `  ${c.lavender("/")}              search; ${c.lavender("esc")} clears`,
      `  ${c.lavender("f")}              jobs: cycle the status filter`,
      `  ${c.lavender("R")}              jobs: retry the failed or cancelled job`,
      `  ${c.lavender("c")}              jobs: cancel the pending job`,
      `  ${c.lavender("t")}              schedules: make it due now`,
      `  ${c.lavender("x  s  u")}        keys: revoke, suspend for 1h, reinstate`,
      `  ${c.lavender("r")}              refresh now`,
      `  ${c.lavender("q, ctrl+c")}      quit`,
      "",
      c.dim(
        `It refreshes every 2s${state.live === "listening" ? ", and the moment a job is enqueued (LISTEN)" : ""}.`,
      ),
    ];
  }

  /** The whole screen, one string per row. */
  function frame(width: number, height: number): string[] {
    const lines: string[] = [];
    const live = state.error
      ? c.red(`${symbols.fail} error`)
      : options.once
        ? ""
        : state.live === "listening"
          ? c.green(`${symbols.info} live`)
          : c.yellow(`${symbols.info} polling`);
    const right = `${live} ${c.dim(`${describeTarget(connection.target)}  ${shortDuration(data.latencyMs)}`)}`;
    const left = ` ${c.bold(c.indigo("◆ groundwork"))} ${c.dim(basename(config.root))}`;
    lines.push(
      clip(
        `${left}${" ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 1))}${right}`,
        width,
      ),
    );
    const tabs = TABS.map((tab, index) => {
      const label = ` ${index + 1} ${tab.label}${tab.id !== "overview" && itemCount(tab.id) ? c.dim(` ${itemCount(tab.id)}`) : ""} `;
      return tab.id === state.tab ? c.inverse(c.bold(label)) : label;
    }).join(c.dim("│"));
    lines.push(clip(` ${tabs}`, width), c.dim(symbols.line.repeat(width)));
    const bodyHeight = height - lines.length - 2;
    const body = state.help
      ? helpView()
      : state.tab === "overview"
        ? overview(width - 2, bodyHeight)
        : state.tab === "jobs"
          ? jobsView(width - 2, bodyHeight)
          : state.tab === "schedules"
            ? schedulesView(width - 2, bodyHeight)
            : state.tab === "audit"
              ? auditView(width - 2, bodyHeight)
              : keysView(width - 2, bodyHeight);
    for (let row = 0; row < bodyHeight; row++) lines.push(clip(` ${body[row] ?? ""}`, width));
    lines.push(c.dim(symbols.line.repeat(width)));
    if (state.flash && state.flash.until < Date.now()) state.flash = null;
    const footer = state.confirm
      ? c.yellow(` ${symbols.warn} ${state.confirm.message} ${c.bold("y")}/n`)
      : state.flash
        ? state.flash.error
          ? c.red(` ${symbols.fail} ${state.flash.text}`)
          : c.green(` ${symbols.ok} ${state.flash.text}`)
        : state.error
          ? c.red(` ${symbols.fail} ${state.error}`)
          : c.dim(
              ` ${HINTS[state.tab]}${data.loadedAt ? `   updated ${data.loadedAt.toLocaleTimeString()}` : ""}`,
            );
    lines.push(clip(footer, width));
    return lines;
  }

  function draw(): void {
    const lines = frame(Math.max(40, stdout.columns ?? 100), Math.max(12, stdout.rows ?? 30));
    stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\n")}\x1b[J`);
  }

  if (options.once) {
    // one frame of one tab, printed and done: for CI logs, scripts and screenshots
    state.tab = options.tab ?? "overview";
    await load();
    const lines = frame(options.width ?? Math.max(40, stdout.columns ?? 120), options.height ?? 32);
    stdout.write(`${lines.map((line) => line.trimEnd()).join("\n")}\n`);
    return;
  }

  // ── input ───────────────────────────────────────────────────────────────────────────────
  function ask(message: string, action: () => Promise<string>): void {
    state.confirm = { message, action };
  }
  function run(action: () => Promise<string>): void {
    action()
      .then((message) => flash(message))
      .catch((error: unknown) => flash((error as Error).message.split("\n")[0] ?? "Failed", true))
      .finally(refresh);
  }

  let resolveExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  function onKey(input: string | undefined, key: Key = {}): void {
    if (key.ctrl && key.name === "c") {
      resolveExit();
      return;
    }
    if (state.confirm) {
      const confirm = state.confirm;
      state.confirm = null;
      if (input === "y" || input === "Y") run(confirm.action);
      draw();
      return;
    }
    if (state.typing) {
      if (key.name === "return" || key.name === "enter") state.typing = false;
      else if (key.name === "escape") {
        state.typing = false;
        state.search = "";
      } else if (key.name === "backspace") state.search = state.search.slice(0, -1);
      else if (input && input >= " " && !key.ctrl && !key.meta) state.search += input;
      state.cursor[state.tab] = 0;
      draw();
      return;
    }
    if (state.help) {
      state.help = false;
      draw();
      return;
    }
    const count = itemCount(state.tab);
    const move = (delta: number) => {
      state.cursor[state.tab] = Math.max(0, Math.min(count - 1, state.cursor[state.tab] + delta));
    };
    const page = Math.max(1, (stdout.rows ?? 30) - 10);
    const tabIndex = TABS.findIndex((tab) => tab.id === state.tab);
    const switchTo = (index: number) => {
      const next = TABS[(index + TABS.length) % TABS.length];
      if (next) {
        state.tab = next.id;
        state.detail = false;
        state.search = "";
      }
    };
    if (input === "q") {
      resolveExit();
      return;
    }
    if (input && /^[1-5]$/.test(input)) switchTo(Number(input) - 1);
    else if (key.name === "tab" || key.name === "right") switchTo(tabIndex + (key.shift ? -1 : 1));
    else if (key.name === "left") switchTo(tabIndex - 1);
    else if (key.name === "up" || input === "k") move(-1);
    else if (key.name === "down" || input === "j") move(1);
    else if (key.name === "pageup") move(-page);
    else if (key.name === "pagedown") move(page);
    else if (input === "g" || key.name === "home") state.cursor[state.tab] = 0;
    else if (input === "G" || key.name === "end") state.cursor[state.tab] = Math.max(0, count - 1);
    else if (input === "?") state.help = true;
    else if (input === "r") {
      refresh();
      flash("Refreshing");
    } else if (key.name === "escape") {
      state.detail = false;
      state.search = "";
    } else if (
      (key.name === "return" || key.name === "enter") &&
      (state.tab === "jobs" || state.tab === "audit")
    ) {
      state.detail = !state.detail;
    } else if (input === "/" && (state.tab === "jobs" || state.tab === "audit")) {
      state.typing = true;
    } else if (input === "f" && state.tab === "jobs") {
      state.filter = FILTERS[(FILTERS.indexOf(state.filter) + 1) % FILTERS.length] ?? "all";
      state.cursor.jobs = 0;
      refresh();
    } else if (state.tab === "jobs" && (input === "R" || input === "c")) {
      const job = visibleJobs()[state.cursor.jobs];
      if (job && input === "R") {
        ask(`Retry ${job.type} ${job.id.slice(0, 8)}?`, async () =>
          (await jobsModule.retry(job.id))
            ? "Pending again"
            : "Only failed or cancelled jobs can be retried",
        );
      } else if (job) {
        ask(`Cancel ${job.type} ${job.id.slice(0, 8)}?`, async () =>
          (await jobsModule.cancel(job.id)) ? "Cancelled" : "Only pending jobs can be cancelled",
        );
      }
    } else if (state.tab === "schedules" && input === "t") {
      const schedule = schedules()[state.cursor.schedules];
      if (schedule) {
        ask(`Run ${schedule.name} now?`, async () =>
          (await triggerSchedule(context, schedule.name))
            ? `${schedule.name} is due now`
            : "It's gone",
        );
      }
    } else if (
      state.tab === "keys" &&
      keysModule &&
      (input === "x" || input === "s" || input === "u")
    ) {
      const record = data.keys?.[state.cursor.keys];
      const keys = keysModule;
      const actor = { type: "system", label: "groundwork CLI" } as const;
      if (record && input === "x") {
        ask(`Revoke ${record.name} (${record.prefix})? It stops working for good.`, async () =>
          (await keys.revoke(record.id, { actor })) ? "Revoked" : "It's gone",
        );
      } else if (record && input === "s") {
        ask(`Suspend ${record.name} for 1h?`, async () =>
          (await keys.suspend(record.id, { for: "1h", actor })) ? "Suspended for 1h" : "It's gone",
        );
      } else if (record) {
        run(async () =>
          (await keys.reinstate(record.id, { actor })) ? "Reinstated" : "It's gone",
        );
      }
    }
    draw();
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────────────────
  const listener = hasJobs
    ? startListening(
        connection.db,
        notifyChannel(tables.jobs),
        {
          notify: () => refresh(),
          listening: () => {
            state.live = "listening";
            draw();
          },
          lost: () => {
            state.live = "polling";
          },
          failed: () => {
            state.live = "polling";
          },
        },
        (attempt) => Math.min(30_000, 1_000 * 2 ** attempt),
      )
    : null;

  stdout.write("\x1b[?1049h\x1b[?25l");
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on("keypress", onKey);
  const onResize = () => draw();
  stdout.on("resize", onResize);
  const timer = setInterval(refresh, 2_000);
  const ticker = setInterval(draw, 1_000);
  const restore = () => {
    stdout.write("\x1b[?25h\x1b[?1049l");
  };
  process.once("exit", restore);
  draw();
  refresh();

  await exited;
  clearInterval(timer);
  clearInterval(ticker);
  stdin.off("keypress", onKey);
  stdout.off("resize", onResize);
  stdin.setRawMode(false);
  stdin.pause();
  restore();
  process.off("exit", restore);
  await listener?.stop().catch(() => {});
  await loading;
}
