// `groundwork doctor`: checks the setup from the environment to the jobs, and says how to fix
// what's wrong. Exits 1 when a check fails, so CI and deploy scripts can run it.
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { startListening } from "../../jobs/listen.ts";
import type { Command } from "../args.ts";
import type { Context } from "../context.ts";
import { type Connection, databaseUrl, describeTarget, targetOf } from "../database.ts";
import { CliError } from "../errors.ts";
import { c, print, relativeTime, shortDuration, symbols } from "../terminal.ts";
import { listSchedules } from "./jobs.ts";

export type Status = "ok" | "warn" | "fail" | "skip";

export interface Check {
  readonly section: string;
  readonly name: string;
  readonly status: Status;
  readonly detail: string;
  readonly hint?: string | undefined;
}

const MIN_POSTGRES = 160_000;
const MIN_SECRET_BYTES = 32;
const TABLE_NAMES: Readonly<Record<string, string>> = {
  rateLimits: "rate limits",
  auditLog: "audit log",
  apiKeys: "API keys",
  jobs: "jobs",
  jobSchedules: "job schedules",
  idempotencyKeys: "idempotency keys",
  counters: "counters",
  settings: "settings",
  bursts: "bursts",
  locks: "locks",
  tokens: "tokens",
};

/** The tables `groundworkTables()` makes, keyed by module. */
export function tableEntries(connection: Connection): [string, PgTable][] {
  return Object.entries(connection.tables as unknown as Record<string, unknown>).filter(
    (entry): entry is [string, PgTable] =>
      entry[0] !== "schema" && typeof entry[1] === "object" && entry[1] !== null,
  );
}

/** Each groundwork table's columns that the database is missing, or `null` for a missing table. */
export async function compareTables(
  connection: Connection,
): Promise<{ key: string; name: string; missing: string[] | null }[]> {
  const entries = tableEntries(connection).map(([key, table]) => {
    const config = getTableConfig(table);
    return {
      key,
      schema: config.schema ?? "public",
      name: config.name,
      columns: config.columns.map((column) => column.name),
    };
  });
  const rows = await connection.rows<{
    table_schema: string;
    table_name: string;
    column_name: string;
  }>(
    sql`select table_schema, table_name, column_name from information_schema.columns
        where table_name in (${sql.join(
          entries.map((entry) => sql`${entry.name}`),
          sql`, `,
        )})`,
  );
  return entries.map((entry) => {
    const found = new Set(
      rows
        .filter((row) => row.table_schema === entry.schema && row.table_name === entry.name)
        .map((row) => row.column_name),
    );
    const qualified = entry.schema === "public" ? entry.name : `${entry.schema}.${entry.name}`;
    if (found.size === 0) return { key: entry.key, name: qualified, missing: null };
    return {
      key: entry.key,
      name: qualified,
      missing: entry.columns.filter((column) => !found.has(column)),
    };
  });
}

/** Sends a NOTIFY and waits for it on a LISTEN, to catch transaction poolers. */
async function notifyRoundTrip(connection: Connection): Promise<"ok" | "unsupported" | "lost"> {
  const channel = `groundwork_doctor_${randomBytes(6).toString("hex")}`;
  return new Promise((resolve) => {
    let done = false;
    let listener: ReturnType<typeof startListening> = null;
    const finish = (result: "ok" | "unsupported" | "lost") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void (listener?.stop() ?? Promise.resolve()).finally(() => resolve(result));
    };
    const timer = setTimeout(() => finish("lost"), 4_000);
    listener = startListening(
      connection.db,
      channel,
      {
        notify: () => finish("ok"),
        listening: () => {
          // Drizzle queries are lazy: `then` is what sends it
          connection.db.execute(sql`select pg_notify(${channel}, 'ping')`).then(
            () => {},
            () => finish("lost"),
          );
        },
        lost: () => {},
        failed: () => finish("lost"),
      },
      () => 60_000,
    );
    if (listener === null) finish("unsupported");
  });
}

async function runChecks(context: Context, options: { notify: boolean }): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (check: Check) => {
    checks.push(check);
    if (!context.json) print(line(check));
  };
  const section = (name: string) => {
    if (!context.json) print("", c.bold(name));
  };

  section("Project");
  const config = context.config();
  add({
    section: "project",
    name: "config",
    status: "ok",
    detail: config.file
      ? `${config.file}`
      : `detected (${config.preset}); groundwork init writes it down`,
  });
  add({
    section: "project",
    name: "imports",
    status: "ok",
    detail: `gw from ${config.imports.groundwork}, db from ${config.imports.db}`,
  });

  section("Environment");
  let url: string | null = null;
  try {
    url = databaseUrl(config);
    const target = targetOf(url);
    const pooled = /-pooler\.|pooler\.supabase|:6543\b/.test(url);
    add({
      section: "environment",
      name: config.database.url,
      status: pooled ? "warn" : "ok",
      detail: describeTarget(target),
      hint: pooled
        ? "This looks like a transaction pooler: fine for requests, but workers need the direct URL for LISTEN."
        : undefined,
    });
  } catch (error) {
    add({
      section: "environment",
      name: config.database.url,
      status: "fail",
      detail: (error as Error).message,
      hint: error instanceof CliError ? error.hint : undefined,
    });
  }
  const secret = process.env[config.secret];
  add(
    secret === undefined || secret === ""
      ? {
          section: "environment",
          name: config.secret,
          status: "warn",
          detail: "not set",
          hint: "API keys, webhooks and idempotency need it. Make one: groundwork secret",
        }
      : Buffer.byteLength(secret, "utf8") < MIN_SECRET_BYTES
        ? {
            section: "environment",
            name: config.secret,
            status: "fail",
            detail: `shorter than ${MIN_SECRET_BYTES} bytes`,
            hint: "Make a new one: groundwork secret",
          }
        : { section: "environment", name: config.secret, status: "ok", detail: "set, long enough" },
  );
  if (url === null) return checks;

  section("Database");
  let connection: Connection;
  try {
    connection = await context.connect();
    const started = performance.now();
    const [info] = await connection.rows<{ num: string; version: string }>(
      sql`select current_setting('server_version_num') as num, current_setting('server_version') as version`,
    );
    const latency = performance.now() - started;
    const num = Number(info?.num ?? 0);
    add({
      section: "database",
      name: "connection",
      status: latency > 250 ? "warn" : "ok",
      detail: `${connection.driver}, ${shortDuration(latency)} round trip`,
      hint: latency > 250 ? "Slow: is the database far from here?" : undefined,
    });
    add({
      section: "database",
      name: "postgres",
      status: num >= MIN_POSTGRES ? "ok" : "fail",
      detail: (info?.version ?? "unknown").split(" ")[0] ?? "unknown",
      hint: num >= MIN_POSTGRES ? undefined : "groundwork needs PostgreSQL 16 or newer.",
    });
  } catch (error) {
    add({
      section: "database",
      name: "connection",
      status: "fail",
      detail: (error as Error).message.split("\n")[0] ?? "failed",
      hint: "Is the database running, and the URL right? Run groundwork doctor --json for the details.",
    });
    return checks;
  }

  section("Tables");
  const tables = await compareTables(connection);
  const present = new Set<string>();
  for (const table of tables) {
    const label = TABLE_NAMES[table.key] ?? table.key;
    if (table.missing === null) {
      add({
        section: "tables",
        name: table.name,
        status: "skip",
        detail: `no table (${label} unused, or not migrated)`,
      });
    } else if (table.missing.length > 0) {
      present.add(table.key);
      add({
        section: "tables",
        name: table.name,
        status: "fail",
        detail: `missing ${table.missing.join(", ")}`,
        hint: "A groundwork update added columns: generate a migration with drizzle-kit and apply it.",
      });
    } else {
      present.add(table.key);
      add({ section: "tables", name: table.name, status: "ok", detail: label });
    }
  }
  if (present.size === 0) {
    add({
      section: "tables",
      name: "groundwork",
      status: "fail",
      detail: `no tables with the prefix "${config.tables.prefix}"`,
      hint: "Export groundworkTables() from your schema, then generate and apply a migration. Or is the prefix different? Set tables.prefix.",
    });
  }

  if (present.has("jobs") && present.has("jobSchedules")) {
    section("Jobs");
    const jobs = await context.jobs();
    const health = await jobs.health();
    const [stuck] = await connection.rows<{ count: string }>(
      sql`select count(*)::text as count from ${connection.tables.jobs}
          where status = 'running' and locked_until < now()`,
    );
    const [due] = await connection.rows<{ count: string; oldest: Date | string | null }>(
      sql`select count(*)::text as count, min(run_at) as oldest from ${connection.tables.jobs}
          where status = 'pending' and run_at <= now()`,
    );
    const dueCount = Number(due?.count ?? 0);
    const oldest = due?.oldest ? new Date(due.oldest) : null;
    const waiting = oldest ? Date.now() - oldest.getTime() : 0;
    add({
      section: "jobs",
      name: "due",
      status: dueCount > 0 && waiting > 5 * 60_000 ? "warn" : "ok",
      detail:
        dueCount === 0
          ? "none waiting"
          : `${dueCount} waiting, oldest since ${relativeTime(oldest)}`,
      hint:
        dueCount > 0 && waiting > 5 * 60_000
          ? "Jobs wait over 5 minutes: is a worker (or the cron route) running?"
          : undefined,
    });
    const stuckCount = Number(stuck?.count ?? 0);
    add({
      section: "jobs",
      name: "leases",
      status: stuckCount > 0 ? "warn" : "ok",
      detail: stuckCount === 0 ? "no expired leases" : `${stuckCount} running past their lease`,
      hint:
        stuckCount > 0
          ? "A worker stopped mid-job. The next worker to poll picks them up again."
          : undefined,
    });
    const failed = health.types.reduce((sum, type) => sum + type.failedLast24h, 0);
    add({
      section: "jobs",
      name: "failures",
      status: failed > 0 ? "warn" : "ok",
      detail: failed === 0 ? "none in 24h" : `${failed} failed in 24h`,
      hint: failed > 0 ? "See them: groundwork jobs list --status failed" : undefined,
    });
    for (const schedule of await listSchedules(context)) {
      const error = schedule.lastError?.split("\n")[0];
      add({
        section: "jobs",
        name: `schedule ${schedule.name}`,
        status: schedule.state === "behind" || schedule.state === "failing" ? "warn" : "ok",
        detail:
          schedule.state === "behind"
            ? `behind: due ${relativeTime(schedule.nextRunAt)}`
            : schedule.state === "failing"
              ? `failing${error ? `: ${error}` : ""}`
              : `next ${relativeTime(schedule.nextRunAt)}`,
        hint:
          schedule.state === "behind"
            ? "No worker has run it: is one running, with this schedule imported?"
            : undefined,
      });
    }
  }

  if (options.notify) {
    section("Notifications");
    const result = await notifyRoundTrip(connection);
    add(
      result === "ok"
        ? {
            section: "notify",
            name: "LISTEN/NOTIFY",
            status: "ok",
            detail: "a notification made it back",
          }
        : result === "unsupported"
          ? {
              section: "notify",
              name: "LISTEN/NOTIFY",
              status: "skip",
              detail: `the ${connection.driver} driver can't LISTEN here`,
            }
          : {
              section: "notify",
              name: "LISTEN/NOTIFY",
              status: "warn",
              detail: "the notification never arrived",
              hint: "A transaction pooler drops LISTEN. Give workers with notify: true the direct URL.",
            },
    );
  }
  return checks;
}

const MARK: Record<Status, string> = {
  ok: symbols.ok,
  warn: symbols.warn,
  fail: symbols.fail,
  skip: symbols.pending,
};
const COLOR: Record<Status, (text: string) => string> = {
  ok: c.green,
  warn: c.yellow,
  fail: c.red,
  skip: c.dim,
};

function line(check: Check): string {
  const color = COLOR[check.status];
  const head = `  ${color(MARK[check.status])} ${check.name.padEnd(22)} ${check.status === "skip" ? c.dim(check.detail) : check.detail}`;
  return check.hint ? `${head}\n    ${c.dim(`${symbols.arrow} ${check.hint}`)}` : head;
}

export const doctor: Command = {
  name: "doctor",
  aliases: ["check"],
  group: "Project",
  summary: "Check the env, database, tables and jobs",
  description: [
    "Checks the setup end to end: the database URL and secret, the connection and Postgres version,",
    "every groundwork table against the columns this version expects (to catch a missed migration),",
    "and how the jobs are doing. Exits 1 when a check fails.",
  ].join("\n"),
  options: {
    notify: {
      type: "boolean",
      description: "Also check LISTEN/NOTIFY gets through (catches poolers)",
    },
  },
  examples: ["groundwork doctor", "groundwork doctor --notify", "groundwork doctor --json"],
  async run(context, args) {
    if (!context.json) print(c.bold(`${c.indigo("groundwork")} doctor`));
    const checks = await runChecks(context, { notify: args.values.notify === true });
    const failed = checks.filter((check) => check.status === "fail").length;
    const warned = checks.filter((check) => check.status === "warn").length;
    if (context.json) print(JSON.stringify({ ok: failed === 0, checks }, null, 2));
    else {
      print(
        "",
        failed > 0
          ? c.red(`${symbols.fail} ${failed} failed${warned ? `, ${warned} to look at` : ""}`)
          : warned > 0
            ? c.yellow(`${symbols.warn} All good, with ${warned} to look at`)
            : c.green(`${symbols.ok} All good`),
      );
    }
    return failed > 0 ? 1 : undefined;
  },
};
