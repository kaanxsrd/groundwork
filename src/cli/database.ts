// Connects the CLI to the project's database. On Bun it uses Bun's built-in SQL client; on Node it
// loads `postgres` or `pg` from the project, so the CLI brings no driver of its own.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type SQL, sql } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { type GroundworkDatabase, rowsOf } from "../internal/db.ts";
import { type GroundworkTables, groundworkTables } from "../schema/index.ts";
import type { CliConfig } from "./config.ts";
import { CliError } from "./errors.ts";

export type Driver = "bun-sql" | "postgres" | "pg";

export interface Target {
  readonly host: string;
  readonly port: string;
  readonly database: string;
  readonly user: string;
}

export interface Connection {
  readonly db: GroundworkDatabase;
  readonly tables: GroundworkTables<string | undefined>;
  readonly target: Target;
  readonly driver: Driver;
  /** Runs a query and returns its rows. */
  rows<T>(query: SQL): Promise<T[]>;
  close(): Promise<void>;
}

/** The host, port, database and user in a connection URL, without the password. */
export function targetOf(url: string): Target {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(
      "The database URL isn't a valid URL.",
      "It looks like postgres://user:password@host:5432/database.",
    );
  }
  return {
    host: decodeURIComponent(parsed.hostname) || "localhost",
    port: parsed.port || "5432",
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "postgres",
    user: decodeURIComponent(parsed.username) || "postgres",
  };
}

export function describeTarget(target: Target): string {
  return `${target.user}@${target.host}:${target.port}/${target.database}`;
}

/** A module from the project's dependencies, looked up from its root and its schema's folder. */
async function importFromProject(config: CliConfig, name: string): Promise<unknown> {
  const bases = [
    join(config.root, "package.json"),
    join(config.root, config.paths.schema, "index.js"),
    import.meta.url,
  ];
  for (const base of bases) {
    try {
      const resolved = createRequire(base).resolve(name);
      return await import(pathToFileURL(resolved).href);
    } catch {
      // not from here
    }
  }
  return null;
}

interface BunSqlClient {
  close(options?: { timeout?: number }): Promise<void>;
}

/** The database URL from the config's environment variable, or a clear error. */
export function databaseUrl(config: CliConfig): string {
  const url = process.env[config.database.url];
  if (url === undefined || url.trim() === "") {
    const files = config.database.envFiles.filter((file) => existsSync(join(config.root, file)));
    throw new CliError(
      `${config.database.url} isn't set.`,
      files.length > 0
        ? `It's not in ${files.join(" or ")} either. Set it, or point "database.url" in groundwork.config.json at another variable.`
        : `Set it in the environment or in a .env file at ${config.root}.`,
    );
  }
  return url;
}

export async function connect(config: CliConfig): Promise<Connection> {
  const url = databaseUrl(config);
  const target = targetOf(url);
  const tables = groundworkTables({
    prefix: config.tables.prefix,
    ...(config.tables.schema ? { schema: config.tables.schema } : {}),
  }) as GroundworkTables<string | undefined>;

  let db: GroundworkDatabase;
  let close: () => Promise<void>;
  let driver: Driver;
  const bun = (
    globalThis as { Bun?: { SQL?: new (url: string, options?: object) => BunSqlClient } }
  ).Bun;
  if (bun?.SQL) {
    const client = new bun.SQL(url, { max: 4, idleTimeout: 30 });
    const { drizzle } = (await import("drizzle-orm/bun-sql")) as unknown as {
      drizzle: (options: { client: unknown }) => GroundworkDatabase;
    };
    db = drizzle({ client });
    close = () => client.close({ timeout: 2 });
    driver = "bun-sql";
  } else {
    const postgres = (await importFromProject(config, "postgres")) as {
      default?: (url: string, options?: object) => { end(options?: object): Promise<void> };
    } | null;
    const pg = postgres?.default
      ? null
      : ((await importFromProject(config, "pg")) as {
          default?: { Pool: new (options: object) => { end(): Promise<void> } };
          Pool?: new (options: object) => { end(): Promise<void> };
        } | null);
    if (postgres?.default) {
      const client = postgres.default(url, { max: 4, onnotice: () => {} });
      const { drizzle } = (await import("drizzle-orm/postgres-js")) as unknown as {
        drizzle: (options: { client: unknown }) => GroundworkDatabase;
      };
      db = drizzle({ client });
      close = () => client.end({ timeout: 2 });
      driver = "postgres";
    } else {
      const Pool = pg?.default?.Pool ?? pg?.Pool;
      if (!Pool) {
        throw new CliError(
          "No Postgres driver found.",
          "Install `postgres` or `pg` in the project, or run the CLI with Bun (`bunx --bun @vantedev/groundwork`), which has one built in.",
        );
      }
      const pool = new Pool({ connectionString: url, max: 4 });
      const { drizzle } = (await import("drizzle-orm/node-postgres")) as unknown as {
        drizzle: (options: { client: unknown }) => GroundworkDatabase;
      };
      db = drizzle({ client: pool });
      close = () => pool.end();
      driver = "pg";
    }
  }
  return {
    db,
    tables,
    target,
    driver,
    rows: async <T>(query: SQL) => rowsOf<T>(await db.execute(query)),
    close,
  };
}

/** The quoted, schema-qualified name of a table, for messages and `to_regclass`. */
export function qualifiedName(table: PgTable): string {
  const config = getTableConfig(table);
  return config.schema ? `${config.schema}.${config.name}` : config.name;
}

/** Which of `tables` exist in the database. */
export async function existingTables(
  connection: Connection,
  tables: readonly PgTable[],
): Promise<Set<PgTable>> {
  const names = tables.map(qualifiedName);
  const rows = await connection.rows<{ name: string; found: boolean }>(
    sql`select n.name, to_regclass(n.name) is not null as found
        from unnest(${sql.raw(`array[${names.map((name) => `'${name.replaceAll("'", "''")}'`).join(",")}]::text[]`)}) as n(name)`,
  );
  const found = new Set(rows.filter((row) => row.found).map((row) => row.name));
  return new Set(tables.filter((table) => found.has(qualifiedName(table))));
}
