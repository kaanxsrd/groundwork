// The CLI's ops commands against a real database: doctor, jobs, schedules, audit, keys and locks.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { runCli } from "../../src/cli/cli.ts";
import { setColors } from "../../src/cli/terminal.ts";
import { createGroundwork } from "../../src/index.ts";
import { createLocks } from "../../src/locks/locks.ts";
import { apiKeys, auditLog, jobSchedules, jobs, locks, rateLimits } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { TEST_SECRET } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
const root = join(import.meta.dir, "..", "..", "tmp", `cli-ops-${process.pid}`);
const URL_VAR = "GW_CLI_TEST_DATABASE_URL";
const SECRET_VAR = "GW_CLI_TEST_SECRET";

/** Runs the CLI in the test project and returns its exit code and what it printed. */
function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return capture(["--cwd", root, "--yes", ...args]);
}

async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv);
    return { code, out, err };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

async function json<T>(...args: string[]): Promise<T> {
  const result = await cli(...args, "--json");
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.out) as T;
}

beforeAll(() => {
  setColors(false);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ops-app" }));
  writeFileSync(
    join(root, "groundwork.config.json"),
    JSON.stringify({
      preset: "backend",
      imports: { groundwork: "./src/groundwork", db: "./src/db" },
      database: { url: URL_VAR, envFiles: [] },
      secret: SECRET_VAR,
      apiKeys: { namespace: "clit" },
    }),
  );
  process.env[URL_VAR] = database.current.url;
  process.env[SECRET_VAR] = TEST_SECRET;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env[URL_VAR];
  delete process.env[SECRET_VAR];
});

describe("groundwork doctor", () => {
  test("passes on a migrated database, and lists every table", async () => {
    const report = await json<{ ok: boolean; checks: { name: string; status: string }[] }>(
      "doctor",
    );
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.name === "postgres")?.status).toBe("ok");
    expect(report.checks.find((check) => check.name === "gw_jobs")?.status).toBe("ok");
  });

  test("fails, with a hint, when the URL isn't set", async () => {
    const saved = process.env[URL_VAR];
    delete process.env[URL_VAR];
    try {
      const result = await cli("doctor", "--json");
      expect(result.code).toBe(1);
      const report = JSON.parse(result.out) as {
        ok: boolean;
        checks: { name: string; status: string }[];
      };
      expect(report.checks.find((check) => check.name === URL_VAR)?.status).toBe("fail");
    } finally {
      process.env[URL_VAR] = saved;
    }
  });

  test("never prints the password", async () => {
    const result = await cli("doctor");
    expect(result.out).toContain("groundwork@127.0.0.1:54330");
    expect(result.out).not.toContain("groundwork:groundwork@");
  });
});

describe("groundwork jobs", () => {
  test("enqueue, list, show, cancel and retry", async () => {
    const enqueued = await json<{ id: string; created: boolean }>(
      "jobs",
      "enqueue",
      "cli.test",
      "--payload",
      '{"n":1}',
      "--delay",
      "1h",
      "--concurrency-key",
      "cli:1",
    );
    expect(enqueued.created).toBe(true);

    const listed = await json<{ id: string; type: string; status: string }[]>(
      "jobs",
      "list",
      "--type",
      "cli.test",
    );
    expect(listed.map((job) => [job.id, job.status])).toEqual([[enqueued.id, "pending"]]);

    // the first 8 characters, as the table shows them, are enough
    const shown = await json<{ id: string; payload: unknown }>(
      "jobs",
      "show",
      enqueued.id.slice(0, 8),
    );
    expect(shown).toMatchObject({ id: enqueued.id, payload: { n: 1 }, concurrencyKey: "cli:1" });

    expect((await json<{ done: boolean }[]>("jobs", "cancel", enqueued.id))[0]?.done).toBe(true);
    const cancelled = await json<{ status: string }>("jobs", "show", enqueued.id);
    expect(cancelled.status).toBe("cancelled");

    expect((await json<{ done: boolean }[]>("jobs", "retry", enqueued.id))[0]?.done).toBe(true);
    expect((await json<{ status: string }>("jobs", "show", enqueued.id)).status).toBe("pending");

    // a pending job can't be retried: exit code 1
    const again = await cli("jobs", "retry", enqueued.id);
    expect(again.code).toBe(1);

    const stats = await json<{ types: { type: string; pending: number }[] }>("jobs", "stats");
    expect(stats.types.find((type) => type.type === "cli.test")?.pending).toBe(1);
  });

  test("an unknown id and a bad status are clear errors", async () => {
    const missing = await cli("jobs", "show", "00000000-0000-4000-8000-000000000000");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("There's no job");
    const bad = await cli("jobs", "list", "--status", "done");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("--status is one of");
  });
});

describe("groundwork schedules", () => {
  test("trigger makes a schedule due now", async () => {
    await database.current.db.execute(
      sql`insert into ${jobSchedules} (name, every, next_run_at) values ('cli.nightly', '1d', now() + interval '1 day')`,
    );
    const listed = await json<{ name: string }[]>("schedules", "list");
    expect(listed.map((schedule) => schedule.name)).toContain("cli.nightly");
    await json("schedules", "trigger", "cli.nightly");
    const [row] = await database.current.rows<{ due: boolean }>(
      sql`select next_run_at <= now() as due from ${jobSchedules} where name = 'cli.nightly'`,
    );
    expect(row?.due).toBe(true);
    const missing = await cli("schedules", "trigger", "nope");
    expect(missing.code).toBe(1);
  });
});

describe("groundwork keys and audit", () => {
  test("a key made by the CLI verifies in the app, and the audit log has it", async () => {
    const created = await json<{
      key: string;
      record: { id: string; name: string; scopes: string[] };
    }>("keys", "create", "CI deploys", "--scope", "posts:read,posts:write", "--expires", "30d");
    expect(created.key.startsWith("clit_")).toBe(true);
    expect(created.record.scopes).toEqual(["posts:read", "posts:write"]);

    // the app, with the same secret and namespace, accepts it
    const gw = createGroundwork({
      db: database.current.db,
      tables: { apiKeys, auditLog, rateLimits, jobs, jobSchedules },
      secret: TEST_SECRET,
      apiKeys: { namespace: "clit", scopes: { "posts:read": "Read", "posts:write": "Write" } },
    });
    const verified = await gw.apiKeys.verify(created.key, { scopes: ["posts:write"] });
    expect(verified.ok).toBe(true);

    const listed = await json<{ id: string; status: string }[]>("keys", "list");
    expect(listed.find((key) => key.id === created.record.id)?.status).toBe("active");

    const revoked = await json<{ status: string }>(
      "keys",
      "revoke",
      created.record.id,
      "--reason",
      "test",
    );
    expect(revoked.status).toBe("revoked");
    expect((await gw.apiKeys.verify(created.key)).ok).toBe(false);

    const entries = await json<{ action: string; actor: { label: string | null } }[]>(
      "audit",
      "--action",
      "api_key.create,api_key.revoke",
    );
    expect(entries.map((entry) => entry.action).sort()).toEqual([
      "api_key.create",
      "api_key.revoke",
    ]);
    expect(entries[0]?.actor.label).toBe("groundwork CLI");
  });

  test("keys need the secret", async () => {
    const saved = process.env[SECRET_VAR];
    delete process.env[SECRET_VAR];
    try {
      const result = await cli("keys", "list");
      expect(result.code).toBe(1);
      expect(result.err).toContain(`${SECRET_VAR} isn't set`);
    } finally {
      process.env[SECRET_VAR] = saved;
    }
  });
});

describe("groundwork locks", () => {
  test("lists held locks, shows one, and frees it so the next holder can take it", async () => {
    const app = createLocks({ db: database.current.db, table: locks, owner: "worker-7" });
    const name = `cli.lock.${process.pid}.${Date.now()}`;
    const held = await app.acquire(name, { ttl: "5m" });
    expect(held).not.toBeNull();

    const listed = await json<{ name: string; owner: string; held: boolean }[]>("locks");
    expect(listed.find((lock) => lock.name === name)).toMatchObject({
      owner: "worker-7",
      held: true,
    });
    const text = await cli("locks", "list");
    expect(text.code).toBe(0);
    expect(text.out).toContain(name);
    expect(text.out).toContain("worker-7");

    expect(await json<{ token: number }>("locks", "show", name)).toMatchObject({
      name,
      token: held?.token,
    });
    expect(await json("locks", "release", name)).toMatchObject({
      name,
      released: true,
      owner: "worker-7",
    });
    expect(await held?.extend()).toBe(false);
    expect(await app.acquire(name)).not.toBeNull();

    // a free lock shows up with --all only
    await app.forceRelease(name);
    const free = await json<{ name: string }[]>("locks", "--limit", "1000");
    expect(free.some((lock) => lock.name === name)).toBe(false);
    const all = await json<{ name: string; held: boolean }[]>(
      "locks",
      "list",
      "--all",
      "--limit",
      "1000",
    );
    expect(all.find((lock) => lock.name === name)?.held).toBe(false);

    const again = await cli("locks", "release", name);
    expect(again.code).toBe(1);
    expect(again.err).toContain(`Nobody holds the lock ${name}`);
    const missing = await cli("locks", "show", `${name}.never`);
    expect(missing.code).toBe(1);
  });
});

describe("groundwork itself", () => {
  test("an unknown command suggests the closest", async () => {
    const result = await cli("jbos");
    expect(result.code).toBe(1);
    expect(result.err).toContain("Did you mean jobs?");
  });

  test("secret prints 32 random bytes", async () => {
    const result = await cli("secret");
    expect(Buffer.from(result.out.trim(), "base64")).toHaveLength(32);
  });

  test("completion lists commands, flags and templates", async () => {
    const top = await capture(["__complete"]);
    expect(top.out.split("\n")).toEqual(expect.arrayContaining(["make", "jobs", "ui", "--json"]));
    const make = await capture(["__complete", "make"]);
    expect(make.out.split("\n")).toEqual(expect.arrayContaining(["job", "schedule", "--dry-run"]));
  });
});

describe("groundwork ui", () => {
  test("switches tabs, filters, and retries a failed job with keys", async () => {
    const { PassThrough } = await import("node:stream");
    const { stripVTControlCharacters } = await import("node:util");
    const { dashboard } = await import("../../src/cli/dashboard.ts");
    const { createContext } = await import("../../src/cli/context.ts");

    // a failed job to retry
    const enqueued = await json<{ id: string }>(
      "jobs",
      "enqueue",
      "cli.ui",
      "--payload",
      '{"n":7}',
    );
    await database.current.db.execute(
      sql`update ${jobs} set status = 'failed', attempts = 1, last_error = 'boom from the test' where id = ${enqueued.id}`,
    );

    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 140, rows: 32 });
    let screen = "";
    output.on("data", (chunk) => {
      screen += String(chunk);
    });
    const shows = async (text: string) => {
      const deadline = Date.now() + 10_000;
      while (!stripVTControlCharacters(screen).includes(text)) {
        if (Date.now() > deadline) throw new Error(`The dashboard never showed "${text}"`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const press = async (keys: string, expected: string) => {
      screen = "";
      input.write(keys);
      await shows(expected);
    };

    const context = createContext({ cwd: root });
    const closed = dashboard(context, { terminal: { input, output } });
    await shows("Overview");
    await shows("cli.ui");
    await press("2", "enter details");
    await press("f", " pending ");
    await press("ff", " failed ");
    await shows("boom from the test");
    await press("R", "Retry cli.ui");
    await press("y", "Pending again");
    expect((await json<{ status: string }>("jobs", "show", enqueued.id)).status).toBe("pending");
    await press("?", "switch tabs");
    await press("x", "enter details");
    await press("3", "t run now");
    await press("4", "/ to search");
    input.write("q");
    await closed;
    await context.close();
    // it leaves the alternate screen and shows the cursor again
    expect(screen.endsWith("\x1b[?25h\x1b[?1049l")).toBe(true);
  }, 30_000);

  test("--once prints one frame without a terminal", async () => {
    const result = await cli("ui", "--once", "--tab", "jobs", "--width", "100", "--no-color");
    expect(result.code).toBe(0);
    expect(result.out).toContain("1 Overview");
    expect(result.out).toContain("cli.test");
    expect(result.out.split("\n").every((line) => line.length <= 100)).toBe(true);
  });
});
