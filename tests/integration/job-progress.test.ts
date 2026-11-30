import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs } from "../../src/jobs/index.ts";
import { jobSchedules, jobs as jobsTable } from "../fixtures/schema.ts";
import { createTestDatabase, type TestConnection, useTestDatabase } from "../support/database.ts";
import { recordingLogger, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function jobsOn(target: Pick<TestConnection, "db"> = database.current) {
  return createJobs({
    db: target.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    logger: recordingLogger(),
  });
}

/** A promise and the function that resolves it. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("job progress", () => {
  test("get() shows what the running handler last reported, and keeps it after", async () => {
    const jobs = jobsOn();
    const reported = gate();
    const finish = gate();
    const handle = jobs.define(unique("import"), {
      async run(_payload: unknown, context) {
        expect(await context.progress({ done: 0, total: 3 })).toBe(true);
        expect(await context.progress({ done: 2, total: 3, message: "almost" })).toBe(true);
        reported.open();
        await finish.opened;
        return { imported: 3 };
      },
    });
    const { id } = await handle.enqueue({});
    expect((await jobs.get(id))?.progress).toBeNull();

    const running = jobs.runOnce({ budget: "5s" });
    await reported.opened;
    expect(await jobs.get(id)).toMatchObject({
      status: "running",
      progress: { done: 2, total: 3, message: "almost" },
    });
    finish.open();
    expect(await running).toMatchObject({ completed: 1 });
    expect(await jobs.get(id)).toMatchObject({
      status: "completed",
      result: { imported: 3 },
      progress: { done: 2, total: 3, message: "almost" },
    });
    expect((await jobs.list({ type: handle.type }))[0]?.progress).toEqual({
      done: 2,
      total: 3,
      message: "almost",
    });
  });

  test("a retry starts from null, not from the previous attempt's progress", async () => {
    const jobs = jobsOn();
    const seen: unknown[] = [];
    let attempt = 0;
    const handle = jobs.define(unique("flaky"), {
      maxAttempts: 2,
      backoff: { delays: ["0s"] },
      async run(_payload: unknown, context) {
        attempt++;
        if (attempt === 1) {
          await context.progress({ step: "first try" });
          throw new Error("try again");
        }
        seen.push((await jobs.get(context.id))?.progress);
        await context.progress({ step: "second try" });
      },
    });
    const { id } = await handle.enqueue({});
    // The retry is due at once, so one run does both attempts.
    expect(await jobs.runOnce({ budget: "5s" })).toMatchObject({ retried: 1, completed: 1 });
    expect(seen).toEqual([null]);
    expect(await jobs.get(id)).toMatchObject({
      status: "completed",
      progress: { step: "second try" },
    });
  });

  test("strings Postgres can't store are stored with U+FFFD", async () => {
    const jobs = jobsOn();
    const handle = jobs.define(unique("emoji"), {
      async run(_payload: unknown, context) {
        await context.progress({ message: "Ana 😀".slice(0, 5) });
      },
    });
    const { id } = await handle.enqueue({});
    await jobs.runOnce({ budget: "5s" });
    expect((await jobs.get(id))?.progress).toEqual({ message: "Ana �" });
  });

  test("without the progress column, everything else works and progress() says to migrate", async () => {
    const own = await createTestDatabase();
    try {
      await own.rows(sql`alter table ${jobsTable} drop column progress`);
      const jobs = jobsOn(own);
      let thrown: unknown;
      const reporter = jobs.define(unique("reporter"), {
        async run(_payload: unknown, context) {
          thrown = await context.progress({ done: 1 }).catch((error: unknown) => error);
        },
      });
      const silent = jobs.define(unique("silent"), { run: () => "ok" });
      const { id } = await silent.enqueue({});
      await reporter.enqueue({});
      expect(await jobs.runOnce({ budget: "5s" })).toMatchObject({ completed: 2, failed: 0 });
      expect(await jobs.get(id)).toMatchObject({
        status: "completed",
        result: "ok",
        progress: null,
      });
      expect((await jobs.list({ type: silent.type })).length).toBe(1);
      expect(isGroundworkError(thrown) && thrown.code).toBe("invalid_config");
      expect(String((thrown as Error).message)).toContain('added "progress"');
    } finally {
      await own.close();
    }
  });
});
