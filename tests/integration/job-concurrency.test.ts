import { describe, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { GroundworkDatabase } from "../../src/internal/db.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs } from "../../src/jobs/index.ts";
import { jobSchedules, jobs as jobsTable } from "../fixtures/schema.ts";
import { createTestDatabase, type TestConnection, useTestDatabase } from "../support/database.ts";
import { recordingLogger, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function jobsOn(target: Pick<TestConnection, "db"> = database.current, logger = recordingLogger()) {
  return createJobs({ db: target.db, table: jobsTable, schedulesTable: jobSchedules, logger });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

/** Counts the jobs running at once, per key and in all. */
function tracker() {
  const running = new Map<string, number>();
  const most = new Map<string, number>();
  let total = 0;
  let mostTotal = 0;
  return {
    async run(key: string, ms: number) {
      running.set(key, (running.get(key) ?? 0) + 1);
      most.set(key, Math.max(most.get(key) ?? 0, running.get(key) ?? 0));
      total += 1;
      mostTotal = Math.max(mostTotal, total);
      await sleep(ms);
      running.set(key, (running.get(key) ?? 0) - 1);
      total -= 1;
    },
    most: (key: string) => most.get(key) ?? 0,
    get mostTotal() {
      return mostTotal;
    },
  };
}

describe("job concurrency keys", () => {
  test("jobs sharing a key run one at a time across workers; other keys run alongside", async () => {
    const type = unique("sync");
    const [a, b] = [unique("guild-a"), unique("guild-b")];
    const seen = tracker();
    const define = (jobs: ReturnType<typeof jobsOn>) =>
      jobs.define(type, {
        concurrencyKey: (payload: { key: string | null; n: number }) => payload.key,
        run: (payload: { key: string | null; n: number }) =>
          seen.run(payload.key ?? `free-${payload.n}`, 40),
      });
    // Four workers, each on its own connection pool, all racing for the same jobs.
    const workers = [
      jobsOn(),
      ...Array.from({ length: 3 }, () => jobsOn(database.current.connect({ max: 3 }))),
    ];
    const handles = workers.map(define);
    const payloads = [
      ...Array.from({ length: 5 }, (_, n) => ({ key: a, n })),
      ...Array.from({ length: 5 }, (_, n) => ({ key: b, n })),
      ...Array.from({ length: 4 }, (_, n) => ({ key: null, n })),
    ];
    await handles[0]?.enqueueMany(payloads.map((payload) => ({ payload })));

    const summaries = await Promise.all(
      workers.map((jobs) => jobs.runOnce({ budget: "20s", concurrency: 4 })),
    );
    expect(summaries.reduce((sum, summary) => sum + summary.completed, 0)).toBe(14);
    expect(seen.most(a)).toBe(1);
    expect(seen.most(b)).toBe(1);
    // a and b, and the jobs without a key, didn't wait for each other
    expect(seen.mostTotal).toBeGreaterThanOrEqual(3);
  });

  test("a key also holds across job types", async () => {
    const key = unique("account");
    const seen = tracker();
    const jobs = jobsOn();
    const charge = jobs.define(unique("charge"), {
      concurrencyKey: key,
      run: () => seen.run(key, 30),
    });
    const refund = jobs.define(unique("refund"), { run: () => seen.run(key, 30) });
    await charge.enqueue({});
    await charge.enqueue({});
    await refund.enqueue({}, { concurrencyKey: key });
    expect(await jobs.runOnce({ budget: "10s", concurrency: 4 })).toMatchObject({ completed: 3 });
    expect(seen.most(key)).toBe(1);
  });

  test("a running job holds its key; the next one runs when it finishes", async () => {
    const key = unique("report");
    const jobs = jobsOn();
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const handle = jobs.define(unique("report"), {
      concurrencyKey: key,
      async run(payload: { name: string }) {
        order.push(`start ${payload.name}`);
        if (payload.name === "first") await blocked;
        order.push(`end ${payload.name}`);
      },
    });
    const free = jobs.define(unique("free"), { run: () => order.push("free") });
    await handle.enqueue({ name: "first" });
    const worker = jobs.runOnce({ budget: "10s" });
    await sleep(100);
    await handle.enqueue({ name: "second" }, { priority: 10 });
    await free.enqueue({});

    // another worker claims around the running key, not the job waiting for it
    const other = jobsOn();
    other.define(handle.type, { concurrencyKey: key, run: () => order.push("other worker") });
    other.define(free.type, { run: () => order.push("free on the other worker") });
    const otherSummary = await other.runOnce({ budget: "1s" });
    expect(otherSummary.claimed).toBeLessThanOrEqual(1);
    expect(order).not.toContain("start second");
    expect(order).not.toContain("other worker");

    release();
    await worker;
    expect(order.indexOf("end first")).toBeLessThan(order.indexOf("start second"));
  });

  test("runOnce() doesn't stop while a job that freed a key finished during its claim", async () => {
    // Each claim answers 150ms late, so the keyed job finishes while a claim that found its key
    // taken is on its way back, and nothing is in flight when it gets back.
    const dialect = new PgDialect();
    const real = database.current.db;
    const slowClaims = {
      async execute(query: SQL) {
        const result = await real.execute(query);
        if (dialect.sqlToQuery(query).sql.includes("skip locked")) await sleep(150);
        return result;
      },
    } as unknown as GroundworkDatabase;
    const jobs = createJobs({
      db: slowClaims,
      table: jobsTable,
      schedulesTable: jobSchedules,
      logger: recordingLogger(),
    });
    const key = unique("slow");
    const ran: string[] = [];
    const keyed = jobs.define(unique("keyed"), {
      concurrencyKey: key,
      async run(payload: { n: number }) {
        await sleep(50);
        ran.push(`keyed ${payload.n}`);
      },
    });
    // It finishes at once, so the worker claims again while the first keyed job runs.
    const quick = jobs.define(unique("quick"), { run: () => ran.push("quick") });
    await keyed.enqueue({ n: 1 });
    await keyed.enqueue({ n: 2 });
    await quick.enqueue({});
    expect(await jobs.runOnce({ budget: "10s" })).toMatchObject({ completed: 3 });
    expect(ran.sort()).toEqual(["keyed 1", "keyed 2", "quick"]);
  });

  test("a job whose worker died keeps its key, and runs again before the next one", async () => {
    const key = unique("export");
    const jobs = jobsOn();
    const order: string[] = [];
    const handle = jobs.define(unique("export"), {
      concurrencyKey: key,
      async run(payload: { name: string }) {
        order.push(`start ${payload.name}`);
        await sleep(30);
        order.push(`end ${payload.name}`);
      },
    });
    const { id } = await handle.enqueue({ name: "orphan" });
    // its worker claimed it and died: running, with the lease long gone
    await database.current.rows(sql`
      update ${jobsTable} set status = 'running', attempts = 1, claims = 1, locked_by = 'gone',
        locked_until = now() - interval '1 minute', run_at = now() - interval '1 minute'
      where id = ${id}::uuid`);
    // a job with the key and a higher priority must still wait for it
    await handle.enqueue({ name: "next" }, { priority: 100 });
    expect(await jobs.runOnce({ budget: "10s", concurrency: 4 })).toMatchObject({ completed: 2 });
    expect(order).toEqual(["start orphan", "end orphan", "start next", "end next"]);
  });

  test("the key comes from the type, the payload or enqueue, and shows in get() and list()", async () => {
    const jobs = jobsOn();
    const guild = jobs.define(unique("guild"), {
      concurrencyKey: (payload: { guildId: string }) => `guild:${payload.guildId}`,
      run: () => {},
    });
    const fixed = jobs.define(unique("fixed"), { concurrencyKey: "reports", run: () => {} });
    const plain = jobs.define(unique("plain"), { run: () => {} });
    const keyOf = async (promise: Promise<{ id: string }>) =>
      (await jobs.get((await promise).id))?.concurrencyKey;

    expect(await keyOf(guild.enqueue({ guildId: "1" }))).toBe("guild:1");
    expect(await keyOf(guild.enqueue({ guildId: "2" }, { concurrencyKey: "mine" }))).toBe("mine");
    expect(await keyOf(guild.enqueue({ guildId: "3" }, { concurrencyKey: null }))).toBeNull();
    expect(await keyOf(fixed.enqueue({}))).toBe("reports");
    expect(await keyOf(plain.enqueue({}))).toBeNull();
    const [listed] = await jobs.list({ type: guild.type, limit: 1 });
    expect(listed && "concurrencyKey" in listed).toBe(true);

    const many = await guild.enqueueMany([
      { payload: { guildId: "4" } },
      { payload: { guildId: "5" }, concurrencyKey: "other" },
    ]);
    expect(
      await Promise.all(many.map(async ({ id }) => (await jobs.get(id))?.concurrencyKey)),
    ).toEqual(["guild:4", "other"]);
    await jobs.runOnce({ budget: "5s" });
  });

  test("replace gives the pending job this call's key, or takes its old one away", async () => {
    const jobs = jobsOn();
    const handle = jobs.define(unique("digest"), { run: () => {} });
    const dedupeKey = unique("digest");
    const first = await handle.enqueue({}, { dedupeKey, concurrencyKey: "old" });
    const second = await handle.enqueue({}, { dedupeKey, replace: true, concurrencyKey: "new" });
    expect(second).toEqual({ id: first.id, created: false });
    expect((await jobs.get(first.id))?.concurrencyKey).toBe("new");
    await handle.enqueue({}, { dedupeKey, replace: true });
    expect((await jobs.get(first.id))?.concurrencyKey).toBeNull();
    await jobs.runOnce({ budget: "5s" });
  });

  test("keys are checked", async () => {
    const jobs = jobsOn();
    expect(() => jobs.define(unique("bad"), { concurrencyKey: 5 as never, run: () => {} })).toThrow(
      "concurrencyKey",
    );
    expect(() => jobs.define(unique("empty"), { concurrencyKey: "", run: () => {} })).toThrow();
    const handle = jobs.define(unique("checked"), {
      concurrencyKey: (payload: { key: unknown }) => payload.key as string,
      run: () => {},
    });
    expect(await codeOf(() => handle.enqueue({ key: "" }))).toBe("invalid_argument");
    expect(await codeOf(() => handle.enqueue({ key: 7 }))).toBe("invalid_argument");
    expect(await codeOf(() => handle.enqueue({ key: "x".repeat(501) }))).toBe("invalid_argument");
    expect(await codeOf(() => handle.enqueue({ key: null }, { concurrencyKey: "" }))).toBe(
      "invalid_argument",
    );
    expect(await codeOf(() => handle.enqueue({ key: null }))).toBeUndefined();
  });

  test("before the 1.5 migration, jobs without a key work and a key says to migrate", async () => {
    const own = await createTestDatabase();
    try {
      await own.rows(sql`alter table ${jobsTable} drop column concurrency_key`);
      const logger = recordingLogger();
      const jobs = jobsOn(own, logger);
      const plain = jobs.define(unique("plain"), { run: () => "ok" });
      const keyed = jobs.define(unique("keyed"), { concurrencyKey: "k", run: () => {} });
      const { id } = await plain.enqueue({});
      const replaced = await plain.enqueue({}, { dedupeKey: "d", replace: true });
      await plain.enqueueMany([{ payload: {} }]);
      expect(await jobs.runOnce({ budget: "5s" })).toMatchObject({ completed: 3, failed: 0 });
      expect(await jobs.get(id)).toMatchObject({ status: "completed", concurrencyKey: null });
      expect((await jobs.get(replaced.id))?.status).toBe("completed");

      const attempts: (() => Promise<unknown>)[] = [
        () => keyed.enqueue({}),
        () => plain.enqueue({}, { concurrencyKey: "k" }),
        () => plain.enqueueMany([{ payload: {}, concurrencyKey: "k" }]),
        () => plain.enqueue({}, { dedupeKey: "e", replace: true, concurrencyKey: "k" }),
      ];
      for (const attempt of attempts) {
        const thrown = await attempt().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(isGroundworkError(thrown) && thrown.code).toBe("invalid_config");
        expect(String((thrown as Error).message)).toContain('1.5.0 added "concurrency_key"');
      }
      expect(logger.lines.filter((line) => line.level === "error")).toEqual([]);
    } finally {
      await own.close();
    }
  });
});
