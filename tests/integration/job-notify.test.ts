// `notify`: enqueueing sends a NOTIFY, and an idle worker that listens wakes for it instead of at
// its next poll. Every worker here polls once a minute, so a job that runs within seconds was
// woken by a notification, or by the worker's own count of when the next job was due.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { createGroundwork } from "../../src/index.ts";
import { createJobs, type Jobs, type JobsOptions } from "../../src/jobs/index.ts";
import { notifyChannel } from "../../src/jobs/listen.ts";
import { altJobSchedules, altJobs, jobSchedules, jobs as jobsTable } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

setDefaultTimeout(30_000);
const database = useTestDatabase();
/** Long enough that nothing in these tests could be found by polling. */
const POLL = "1m";

function jobsWith(extra: Partial<JobsOptions> = {}) {
  const logger = recordingLogger();
  const jobs = createJobs({
    db: database.current.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    notify: true,
    logger,
    ...extra,
  });
  return { jobs, logger };
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const listenLines = (logger: ReturnType<typeof recordingLogger>) =>
  logger.lines.filter((line) => line.message === "The job worker is listening for new jobs.");

/** Starts a worker and resolves once it listens. */
async function startWorker(
  jobs: Jobs,
  logger: ReturnType<typeof recordingLogger>,
  options: { pollInterval?: "1m" | "50ms" } = { pollInterval: POLL },
) {
  const stop = new AbortController();
  const working = jobs.work({ ...options, signal: stop.signal });
  await waitUntil(() => listenLines(logger).length > 0);
  // Its first round may still be on its way to sleep; let it get there.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return {
    working,
    async stop() {
      stop.abort();
      return working;
    },
  };
}

/** Sessions of this database whose last statement was a LISTEN. */
async function listenSessions(): Promise<number> {
  const [row] = await database.current.rows<{ count: number }>(
    sql`select count(*)::int as count from pg_stat_activity
        where datname = current_database() and query ilike 'listen %'`,
  );
  return row?.count ?? 0;
}

describe("what enqueueing sends", () => {
  let raw: postgres.Sql;
  const received: string[] = [];
  beforeAll(async () => {
    raw = postgres(database.current.url, { max: 1, onnotice: () => {} });
    await raw.listen(notifyChannel(jobsTable), (payload) => received.push(payload));
  });
  afterAll(async () => {
    await raw.end({ timeout: 5 });
  });
  /** What arrives after `action`, once things are quiet again. */
  async function sentBy(action: () => Promise<unknown>): Promise<string[]> {
    const from = received.length;
    await action();
    await new Promise((resolve) => setTimeout(resolve, 200));
    return received.slice(from);
  }

  test("the channel is the table's name, or a hash of a name in a schema", () => {
    expect(notifyChannel(jobsTable)).toBe("gw_jobs");
    expect(notifyChannel(altJobs)).toMatch(/^groundwork_jobs_[0-9a-f]{16}$/);
  });

  test("enqueue, enqueueMany, replace, retry and trigger send the job's type", async () => {
    const { jobs } = jobsWith();
    const type = unique("sent");
    const handle = jobs.define(type, { run() {} });
    expect(await sentBy(() => handle.enqueue({}))).toEqual([type]);
    expect(await sentBy(() => handle.enqueue({}, { delay: "1h" }))).toEqual([type]);
    // One statement, so Postgres sends identical notifications once.
    expect(await sentBy(() => handle.enqueueMany([{ payload: 1 }, { payload: 2 }]))).toEqual([
      type,
    ]);
    const key = unique("key");
    // Each call goes through sentBy, so its notification can't arrive during the next one's.
    expect(await sentBy(() => handle.enqueue({ v: 1 }, { dedupeKey: key, delay: "1h" }))).toEqual([
      type,
    ]);
    expect(await sentBy(() => handle.enqueue({ v: 2 }, { dedupeKey: key, replace: true }))).toEqual(
      [type],
    );

    let id = "";
    await sentBy(async () => {
      id = (await handle.enqueue({}, { delay: "1h" })).id;
    });
    expect(await sentBy(() => jobs.cancel(id))).toEqual([]);
    expect(await sentBy(() => jobs.retry(id))).toEqual([type]);

    const name = unique("sched");
    jobs.schedule(name, { every: "1h" }, () => {});
    // The first call creates the schedule's row.
    expect(await sentBy(() => jobs.trigger(name))).toEqual([`schedule:${name}`]);
    expect(await sentBy(() => jobs.trigger(name))).toEqual([`schedule:${name}`]);
  });

  test("nothing when no job is made due: a duplicate, a cancel, a missing retry", async () => {
    const { jobs } = jobsWith();
    const type = unique("quiet");
    const handle = jobs.define(type, { run() {} });
    const key = unique("key");
    expect(await sentBy(() => handle.enqueue({}, { dedupeKey: key }))).toEqual([type]);
    expect(await sentBy(() => handle.enqueue({}, { dedupeKey: key }))).toEqual([]);
    expect(await sentBy(() => handle.cancel({ dedupeKey: key }))).toEqual([]);
    expect(await sentBy(() => jobs.retry("00000000-0000-4000-8000-000000000000"))).toEqual([]);
  });

  test("in a transaction: sent when it commits, never if it rolls back", async () => {
    const { jobs } = jobsWith();
    const type = unique("tx");
    const handle = jobs.define(type, { run() {} });
    const before: string[] = [];
    const sent = await sentBy(() =>
      database.current.db.transaction(async (tx) => {
        await handle.enqueue({}, { tx });
        await new Promise((resolve) => setTimeout(resolve, 150));
        before.push(...received.filter((payload) => payload === type));
      }),
    );
    expect(before).toEqual([]);
    expect(sent).toEqual([type]);

    const rolledBack = await sentBy(() =>
      database.current.db
        .transaction(async (tx) => {
          await handle.enqueue({}, { tx });
          throw new Error("roll back");
        })
        .catch(() => {}),
    );
    expect(rolledBack).toEqual([]);
  });

  test("without notify, nothing is sent", async () => {
    const { jobs } = jobsWith({ notify: false });
    const handle = jobs.define(unique("off"), { run() {} });
    expect(await sentBy(() => handle.enqueue({}))).toEqual([]);
  });
});

describe("a listening worker", () => {
  test("runs a new job at once, though it polls once a minute", async () => {
    const { jobs, logger } = jobsWith();
    let ranAt = 0;
    const handle = jobs.define(unique("now"), {
      run() {
        ranAt = Date.now();
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      const enqueuedAt = Date.now();
      await handle.enqueue({});
      await waitUntil(() => ranAt > 0, 5_000);
      expect(ranAt - enqueuedAt).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });

  test("a job enqueued in a transaction runs once it commits", async () => {
    const { jobs, logger } = jobsWith();
    let ranAt = 0;
    const handle = jobs.define(unique("tx-run"), {
      run() {
        ranAt = Date.now();
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      let committedAt = 0;
      await database.current.db.transaction(async (tx) => {
        await handle.enqueue({}, { tx });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(ranAt).toBe(0);
        committedAt = Date.now();
      });
      await waitUntil(() => ranAt > 0, 5_000);
      expect(ranAt - committedAt).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });

  test("a delayed job runs when it's due, though nothing notifies then", async () => {
    const { jobs, logger } = jobsWith();
    let ranAt = 0;
    const handle = jobs.define(unique("delayed"), {
      run() {
        ranAt = Date.now();
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      const enqueuedAt = Date.now();
      await handle.enqueue({}, { delay: "1500ms" });
      await waitUntil(() => ranAt > 0, 10_000);
      expect(ranAt - enqueuedAt).toBeGreaterThanOrEqual(1_400);
      expect(ranAt - enqueuedAt).toBeLessThan(5_000);
    } finally {
      await worker.stop();
    }
  });

  test("a failed job is retried after its backoff", async () => {
    const { jobs, logger } = jobsWith();
    const runs: number[] = [];
    const handle = jobs.define(unique("retried"), {
      backoff: { delays: ["1s"] },
      run() {
        runs.push(Date.now());
        if (runs.length === 1) throw new Error("first try fails");
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      await handle.enqueue({});
      await waitUntil(() => runs.length === 2, 10_000);
      const [first = 0, second = 0] = runs;
      expect(second - first).toBeGreaterThanOrEqual(900);
      expect(second - first).toBeLessThan(5_000);
    } finally {
      await worker.stop();
    }
  });

  test("schedules tick on time", async () => {
    const { jobs, logger } = jobsWith();
    const ticks: number[] = [];
    jobs.schedule(unique("every"), { every: "2s" }, () => {
      ticks.push(Date.now());
    });
    const worker = await startWorker(jobs, logger);
    try {
      await waitUntil(() => ticks.length >= 3, 10_000);
      const [first = 0, second = 0, third = 0] = ticks;
      for (const gap of [second - first, third - second]) {
        expect(gap).toBeGreaterThanOrEqual(1_400);
        expect(gap).toBeLessThan(3_500);
      }
    } finally {
      await worker.stop();
    }
  });

  test("trigger() and retry() wake it", async () => {
    const { jobs, logger } = jobsWith();
    const name = unique("triggered");
    let ticks = 0;
    jobs.schedule(name, { every: "1h" }, () => {
      ticks += 1;
    });
    let failures = 0;
    const handle = jobs.define(unique("exhausted"), {
      maxAttempts: 1,
      run() {
        failures += 1;
        if (failures === 1) throw new Error("fails for good");
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      await waitUntil(() => ticks === 1); // a new schedule is due at once
      const triggeredAt = Date.now();
      expect(await jobs.trigger(name)).toBe(true);
      await waitUntil(() => ticks === 2, 5_000);
      expect(Date.now() - triggeredAt).toBeLessThan(3_000);

      const { id } = await handle.enqueue({});
      await waitUntil(async () => (await jobs.get(id))?.status === "failed", 5_000);
      const retriedAt = Date.now();
      expect(await jobs.retry(id)).toBe(true);
      await waitUntil(async () => (await jobs.get(id))?.status === "completed", 5_000);
      expect(Date.now() - retriedAt).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });

  test("listens again after losing its connection, and runs what came meanwhile", async () => {
    const { jobs, logger } = jobsWith();
    let ranAt = 0;
    const handle = jobs.define(unique("reconnect"), {
      run() {
        ranAt = Date.now();
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      await database.current.rows(
        sql`select pg_terminate_backend(pid) from pg_stat_activity
            where datname = current_database() and query ilike 'listen %' and pid <> pg_backend_pid()`,
      );
      // Enqueued at once, most likely while nothing listens: only the reconnect can find it.
      const enqueuedAt = Date.now();
      await handle.enqueue({});
      await waitUntil(() => ranAt > 0, 15_000);
      expect(ranAt - enqueuedAt).toBeLessThan(10_000);
      await waitUntil(() => listenLines(logger).length >= 2, 15_000);

      // And it still hears new jobs.
      ranAt = 0;
      const again = Date.now();
      await handle.enqueue({});
      await waitUntil(() => ranAt > 0, 5_000);
      expect(ranAt - again).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });

  test("stops listening when work() stops", async () => {
    const { jobs, logger } = jobsWith();
    jobs.define(unique("stop"), { run() {} });
    const worker = await startWorker(jobs, logger);
    expect(await listenSessions()).toBeGreaterThan(0);
    await worker.stop();
    await waitUntil(async () => (await listenSessions()) === 0, 5_000);
  });

  test("a jobs table in a schema uses its own channel", async () => {
    const logger = recordingLogger();
    const jobs = createJobs({
      db: database.current.db,
      table: altJobs,
      schedulesTable: altJobSchedules,
      notify: true,
      logger,
    });
    let ran = false;
    const handle = jobs.define(unique("alt"), {
      run() {
        ran = true;
      },
    });
    const worker = await startWorker(jobs, logger);
    try {
      const enqueuedAt = Date.now();
      await handle.enqueue({});
      await waitUntil(() => ran, 5_000);
      expect(Date.now() - enqueuedAt).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });
});

describe("when the worker can't listen", () => {
  test("it polls every pollInterval and says why, once", async () => {
    const logger = recordingLogger();
    // A database without a driver client behind it, as Neon's HTTP driver or a mock would be.
    const jobs = createJobs({
      db: { execute: (query) => database.current.db.execute(query) },
      table: jobsTable,
      schedulesTable: jobSchedules,
      notify: true,
      logger,
    });
    let runs = 0;
    const handle = jobs.define(unique("polled"), {
      run() {
        runs += 1;
      },
    });
    const stop = new AbortController();
    const working = jobs.work({ pollInterval: "50ms", signal: stop.signal });
    try {
      await handle.enqueue({});
      await handle.enqueue({});
      await waitUntil(() => runs === 2, 5_000);
    } finally {
      stop.abort();
      await working;
    }
    // A second run of the worker doesn't say it again.
    const again = new AbortController();
    const second = jobs.work({ pollInterval: "50ms", signal: again.signal });
    again.abort();
    await second;
    const warnings = logger.lines.filter((line) => line.message.includes("can't LISTEN"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe("warn");
  });
});

describe("configuration", () => {
  test("notify must be a boolean", () => {
    expect(() =>
      createJobs({
        db: database.current.db,
        table: jobsTable,
        schedulesTable: jobSchedules,
        notify: "yes" as unknown as boolean,
      }),
    ).toThrow("notify must be true or false.");
  });

  test("createGroundwork passes jobs.notify on", async () => {
    const logger = recordingLogger();
    const gw = createGroundwork({
      db: database.current.db,
      tables: { jobs: jobsTable, jobSchedules },
      secret: TEST_SECRET,
      jobs: { notify: true },
      logger,
    });
    let ranAt = 0;
    const handle = gw.jobs.define(unique("gw"), {
      run() {
        ranAt = Date.now();
      },
    });
    const worker = await startWorker(gw.jobs, logger);
    try {
      const enqueuedAt = Date.now();
      await handle.enqueue({});
      await waitUntil(() => ranAt > 0, 5_000);
      expect(ranAt - enqueuedAt).toBeLessThan(3_000);
    } finally {
      await worker.stop();
    }
  });
});
