// What every command gets: the global options, the project's config, and a database connection
// opened on first use and closed when the command ends.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAuditLog } from "../audit/audit-log.ts";
import type { AuditLog } from "../audit/types.ts";
import { createJobs } from "../jobs/jobs.ts";
import type { Jobs } from "../jobs/types.ts";
import { type CliConfig, loadConfig, loadEnv } from "./config.ts";
import { type Connection, connect } from "./database.ts";
import { interactive } from "./prompts.ts";
import { print } from "./terminal.ts";

export interface Context {
  readonly cwd: string;
  readonly json: boolean;
  /** Take defaults instead of asking. */
  readonly yes: boolean;
  readonly version: string;
  /** Whether prompts can be shown: a terminal, and neither --yes nor --json. */
  readonly canAsk: boolean;
  config(): CliConfig;
  connect(): Promise<Connection>;
  jobs(): Promise<Jobs>;
  audit(): Promise<AuditLog<string, string>>;
  /** JSON with --json, otherwise the lines. */
  out(data: unknown, lines: () => readonly string[]): void;
  close(): Promise<void>;
}

let cachedVersion: string | undefined;

/** groundwork's version, from its package.json (one folder above src/ and dist/). */
export function packageVersion(): string {
  if (cachedVersion === undefined) {
    try {
      const pkg = JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ) as { version?: string };
      cachedVersion = pkg.version ?? "0.0.0";
    } catch {
      cachedVersion = "0.0.0";
    }
  }
  return cachedVersion;
}

export function createContext(options: {
  readonly cwd?: string | undefined;
  readonly config?: string | undefined;
  readonly json?: boolean | undefined;
  readonly yes?: boolean | undefined;
}): Context {
  const cwd = resolve(options.cwd ?? process.cwd());
  let config: CliConfig | undefined;
  let connection: Promise<Connection> | undefined;
  let jobs: Promise<Jobs> | undefined;
  let audit: Promise<AuditLog<string, string>> | undefined;
  const json = options.json === true;
  const yes = options.yes === true;
  const context: Context = {
    cwd,
    json,
    yes,
    version: packageVersion(),
    canAsk: interactive() && !yes && !json,
    config() {
      if (config === undefined) {
        config = loadConfig(cwd, options.config);
        loadEnv(config);
      }
      return config;
    },
    connect() {
      connection ??= connect(context.config());
      return connection;
    },
    jobs() {
      jobs ??= context
        .connect()
        .then((db) =>
          createJobs({ db: db.db, table: db.tables.jobs, schedulesTable: db.tables.jobSchedules }),
        );
      return jobs;
    },
    audit() {
      // `actions` only checks what's recorded; the CLI reads, so any list will do
      audit ??= context
        .connect()
        .then((db) =>
          createAuditLog({ db: db.db, table: db.tables.auditLog, actions: ["cli.read"] }),
        );
      return audit;
    },
    out(data, lines) {
      if (json) print(JSON.stringify(data, null, 2));
      else print(...lines());
    },
    async close() {
      if (connection === undefined) return;
      const open = connection;
      connection = undefined;
      await open.then((db) => db.close()).catch(() => {});
    },
  };
  return context;
}
