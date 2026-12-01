import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs, type JobsOptions } from "../../src/jobs/index.ts";
import { createTestClock, type TestClock } from "../../src/testing/index.ts";
import { jobSchedules, jobs as jobsTable } from "../fixtures/schema.ts";
import { createTestDatabase, type TestConnection, useTestDatabase } from "../support/database.ts";
import { recordingLogger, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
// A Wednesday. In Istanbul (UTC+3), the next Monday 00:00 is Sunday 6 December, 21:00 UTC.
const WEDNESDAY = Date.parse("2026-12-02T09:00:00Z");
const MONDAY = "2026-12-06T21:00:00.000Z";
const NEXT_MONDAY = "2026-12-13T21:00:00.000Z";
const WEEKLY = { cron: "0 0 * * 1", timezone: "Europe/Istanbul" } as const;

function jobsOn(
  clock: TestClock,
  target: Pick<TestConnection, "db"> = database.current,
  extra: Partial<JobsOptions> = {},
) {
  return createJobs({
    db: target.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    logger: recordingLogger(),
    clock,
    ...extra,
  });
}

async function nextRunOf(name: string): Promise<string> {
  const [row] = await database.current.rows<{ next: string }>(
    sql`select to_char(next_run_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as next from ${jobSchedules} where name = ${name}`,
  );
  return row?.next ?? "missing";
}

async function ticksOf(name: string): Promise<number> {
  const [row] = await database.current.rows<{ count: number }>(
    sql`select count(*)::int as count from ${jobsTable} where type = ${`schedule:${name}`}`,
  );
  return row?.count ?? 0;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("cron schedules", () => {
  test("the first run is the next slot in the schedule's time zone, not now", async () => {
    const clock = createTestClock(WEDNESDAY);
    const jobs = jobsOn(clock);
    const name = unique("weekly");
    const seen: string[] = [];
    jobs.schedule(name, WEEKLY, (context) => {
      seen.push(context.scheduledAt.toISOString());
    });
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 0, completed: 0 });
    expect(await nextRunOf(name)).toBe(MONDAY);

    clock.set(Date.parse(MONDAY) - 60_000);
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 0 });
    clock.set(Date.parse(MONDAY));
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1, completed: 1 });
    expect(seen).toEqual([MONDAY]);
    expect(await nextRunOf(name)).toBe(NEXT_MONDAY);
    // The same slot doesn't run again.
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 0 });
  });

  test("slots missed while nothing ran are caught up once, with scheduledAt the missed slot", async () => {
    const clock = createTestClock(WEDNESDAY);
    const jobs = jobsOn(clock);
    const name = unique("weekly");
    const seen: string[] = [];
    jobs.schedule(name, WEEKLY, (context) => {
      seen.push(context.scheduledAt.toISOString());
    });
    await jobs.runOnce({ budget: "2s" });
    // Down for three weeks: three Mondays passed.
    clock.set(Date.parse("2026-12-24T12:00:00Z"));
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1, completed: 1 });
    expect(seen).toEqual([MONDAY]);
    // The next run is the first slot after now, not the next missed one.
    expect(await nextRunOf(name)).toBe("2026-12-27T21:00:00.000Z");
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 0 });
  });

  test("instances ticking at once run a slot exactly once", async () => {
    const clock = createTestClock(WEDNESDAY);
    const name = unique("weekly");
    const runs: string[] = [];
    const instances = Array.from({ length: 6 }, (_, index) => {
      const jobs = jobsOn(clock, database.current.connect({ max: 2 }), {
        workerId: `worker-${index}`,
      });
      jobs.schedule(name, WEEKLY, (context) => {
        runs.push(context.scheduledAt.toISOString());
      });
      return jobs;
    });
    await Promise.all(instances.map((jobs) => jobs.runOnce({ budget: "2s" })));
    clock.set(Date.parse(MONDAY) + 1_000);
    const summaries = await Promise.all(instances.map((jobs) => jobs.runOnce({ budget: "2s" })));
    expect(summaries.reduce((sum, summary) => sum + summary.scheduled, 0)).toBe(1);
    expect(runs).toEqual([MONDAY]);
    expect(await ticksOf(name)).toBe(1);
  });

  test("a new expression or time zone moves the next run; switching to every runs at once", async () => {
    const clock = createTestClock(WEDNESDAY);
    const name = unique("report");
    const first = jobsOn(clock);
    first.schedule(name, WEEKLY, () => {});
    await first.runOnce({ budget: "2s" });
    expect(await nextRunOf(name)).toBe(MONDAY);

    const utc = jobsOn(clock);
    utc.schedule(name, { cron: "30 4 * * *" }, () => {});
    await utc.runOnce({ budget: "2s" });
    expect(await nextRunOf(name)).toBe("2026-12-03T04:30:00.000Z");

    const every = jobsOn(clock);
    every.schedule(name, { every: "1h" }, () => {});
    expect(await every.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1 });
  });

  test("trigger runs a cron schedule now, then it goes back to its slots", async () => {
    const clock = createTestClock(WEDNESDAY);
    const jobs = jobsOn(clock);
    const name = unique("weekly");
    const seen: string[] = [];
    jobs.schedule(name, WEEKLY, (context) => {
      seen.push(context.scheduledAt.toISOString());
    });
    await jobs.runOnce({ budget: "2s" });
    expect(await jobs.trigger(name)).toBe(true);
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1, completed: 1 });
    expect(seen).toEqual([new Date(WEDNESDAY).toISOString()]);
    expect(await nextRunOf(name)).toBe(MONDAY);
  });

  test("health shows the expression, the zone, and the longest gap as every", async () => {
    const clock = createTestClock(WEDNESDAY);
    const jobs = jobsOn(clock);
    const name = unique("weekdays");
    jobs.schedule(name, { cron: "0 9 * * mon-fri", timezone: "Europe/Istanbul" }, () => {});
    const health = await jobs.health();
    expect(health.schedules.find((entry) => entry.name === name)).toMatchObject({
      cron: "0 9 * * mon-fri",
      timezone: "Europe/Istanbul",
      every: "3d",
      nextRunAt: new Date("2026-12-03T06:00:00.000Z"),
    });
  });

  test("bad options fail when the schedule is defined", () => {
    const jobs = jobsOn(createTestClock(WEDNESDAY));
    const run = () => {};
    for (const options of [
      { cron: "0 0 * * 1", every: "1h" },
      {},
      { every: "1h", timezone: "Europe/Istanbul" },
      { cron: "0 0 30 2 *" },
      { cron: "61 * * * *" },
      { cron: "0 0 * * *", timezone: "Nowhere/Land" },
    ]) {
      expect([options, codeOf(() => jobs.schedule(unique("bad"), options as never, run))]).toEqual([
        options,
        "invalid_config",
      ]);
    }
  });

  test("a slot never runs before its time, even when a worker polls a moment early", async () => {
    const clock = createTestClock(WEDNESDAY);
    const jobs = jobsOn(clock);
    const name = unique("weekly");
    const seen: string[] = [];
    jobs.schedule(name, WEEKLY, (context) => {
      seen.push(context.scheduledAt.toISOString());
    });
    await jobs.runOnce({ budget: "2s" });
    clock.set(Date.parse(MONDAY) - 4_000);
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 0, completed: 0 });
    clock.set(Date.parse(MONDAY));
    expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1, completed: 1 });
    expect(seen).toEqual([MONDAY]);
  });

  test("slots are claimed whatever the session's DateStyle and time zone", async () => {
    // With a non-ISO DateStyle, timestamps as text carry a zone abbreviation, and Postgres 16
    // reads "IST" as Israel rather than India. The claim mustn't depend on that.
    const own = await createTestDatabase();
    try {
      await own.rows(sql.raw(`alter database "${own.name}" set datestyle = 'SQL, MDY'`));
      await own.rows(sql.raw(`alter database "${own.name}" set timezone = 'Asia/Kolkata'`));
      const fresh = own.connect({ max: 2 }); // settings apply to new sessions
      const clock = createTestClock(WEDNESDAY);
      const jobs = jobsOn(clock, fresh);
      const name = unique("hourly");
      const seen: string[] = [];
      jobs.schedule(name, { cron: "0 * * * *", timezone: "Asia/Kolkata" }, (context) => {
        seen.push(context.scheduledAt.toISOString());
      });
      await jobs.runOnce({ budget: "2s" });
      clock.set(Date.parse("2026-12-02T09:30:00Z")); // 15:00 in Kolkata
      expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1 });
      clock.set(Date.parse("2026-12-02T10:30:00Z"));
      expect(await jobs.runOnce({ budget: "2s" })).toMatchObject({ scheduled: 1 });
      expect(seen).toEqual(["2026-12-02T09:30:00.000Z", "2026-12-02T10:30:00.000Z"]);
    } finally {
      await own.close();
    }
  });
});
