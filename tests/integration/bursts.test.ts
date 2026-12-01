import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createBursts } from "../../src/bursts/index.ts";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createTestClock, type TestClock } from "../../src/testing/index.ts";
import { bursts as burstsTable, jobSchedules, jobs } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function burstsAt(clock?: TestClock) {
  return createBursts({ db: database.current.db, table: burstsTable, clock });
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("bursts", () => {
  test("trips at the threshold of different members, once, and holds", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const joins = burstsAt(clock).detector({
      name: unique("joins"),
      threshold: 3,
      window: "10s",
      hold: "1m",
    });
    expect(await joins.hit("g1", "a")).toEqual({
      count: 1,
      tripped: false,
      trippedNow: false,
      until: null,
      members: [],
    });
    clock.advance("1s");
    // The same member again doesn't add to the count.
    expect((await joins.hit("g1", "a")).count).toBe(1);
    clock.advance("1s");
    expect((await joins.hit("g1", "b")).tripped).toBe(false);
    clock.advance("1s");
    const third = await joins.hit("g1", "c");
    expect(third).toEqual({
      count: 3,
      tripped: true,
      trippedNow: true,
      until: new Date("2026-12-01T12:01:03Z"),
      members: ["c", "b", "a"],
    });
    clock.advance("1s");
    const fourth = await joins.hit("g1", "d");
    expect([fourth.tripped, fourth.trippedNow, fourth.count]).toEqual([true, false, 4]);
    expect(fourth.until).toEqual(new Date("2026-12-01T12:01:04Z"));
    // Other scopes are separate.
    expect((await joins.hit("g2", "a")).tripped).toBe(false);

    // The window empties, but the hold keeps it tripped.
    clock.advance("30s");
    const calm = await joins.hit("g1", "e");
    expect([calm.count, calm.tripped, calm.trippedNow]).toEqual([1, true, false]);
    expect(calm.until).toEqual(new Date("2026-12-01T12:01:04Z"));
    expect(calm.members).toEqual(["e"]);

    clock.set("2026-12-01T12:01:05Z");
    expect(await joins.status("g1")).toEqual({
      count: 0,
      tripped: false,
      until: null,
      members: [],
    });
  });

  test("a burst after the hold ended trips again", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const joins = burstsAt(clock).detector({ name: unique("again"), threshold: 2, window: "5s" });
    await joins.hit("g", "a");
    expect((await joins.hit("g", "b")).trippedNow).toBe(true);
    clock.advance("1m");
    // The expired trip row is still there (no cleanup ran), and is revived, not extended.
    await joins.hit("g", "c");
    const again = await joins.hit("g", "d");
    expect([again.tripped, again.trippedNow]).toEqual([true, true]);
    expect(again.until).toEqual(new Date("2026-12-01T12:01:05Z"));
  });

  test("of many hits at the same moment, exactly one trips it", async () => {
    const joins = burstsAt().detector({ name: unique("raid"), threshold: 10, window: "1m" });
    const hits = await Promise.all(
      Array.from({ length: 30 }, (_, n) => joins.hit("guild", `member-${n}`)),
    );
    expect(hits.filter((hit) => hit.trippedNow).length).toBe(1);
    const status = await joins.status("guild");
    expect([status.count, status.tripped, status.members.length]).toEqual([30, true, 30]);
  });

  test("members are capped at maxMembers, newest first", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const joins = burstsAt(clock).detector({
      name: unique("capped"),
      threshold: 2,
      window: "1m",
      maxMembers: 2,
    });
    for (const member of ["a", "b", "c", "d"]) {
      await joins.hit("g", member);
      clock.advance("1s");
    }
    const status = await joins.status("g");
    expect([status.count, status.members]).toEqual([4, ["d", "c"]]);
  });

  test("reset forgets a scope; cleanup deletes what expired", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const bursts = burstsAt(clock);
    const name = unique("clean");
    const joins = bursts.detector({ name, threshold: 2, window: "10s", hold: "1m" });
    await joins.hit("g1", "a");
    await joins.hit("g1", "b"); // trips: two member rows and a trip row
    await joins.hit("g2", "a");
    expect(await joins.reset("g2")).toBe(1);
    // Other tests' rows share the table, so count this detector's.
    const left = async () => {
      const [row] = await database.current.rows<{ n: number }>(
        sql`select count(*)::int as n from ${burstsTable} where key like ${`${name}|%`}`,
      );
      return row?.n;
    };
    expect(await left()).toBe(3);
    clock.advance("30s"); // the hits expired, the trip hasn't
    expect(await bursts.cleanup()).toBeGreaterThanOrEqual(2);
    expect(await left()).toBe(1);
    expect((await joins.status("g1")).tripped).toBe(true);
    clock.advance("1m");
    expect(await bursts.cleanup()).toBeGreaterThanOrEqual(1);
    expect(await left()).toBe(0);
  });

  test("bad options and arguments are refused", async () => {
    const bursts = burstsAt();
    for (const options of [
      { name: "has space", threshold: 2, window: "1s" },
      { name: "x", threshold: 1, window: "1s" },
      { name: "x", threshold: 2.5, window: "1s" },
      { name: "x", threshold: 2, window: "soon" },
      { name: "x", threshold: 2, window: "1s", hold: 0 },
      { name: "x", threshold: 2, window: "1s", maxMembers: 0 },
    ]) {
      expect(await codeOf(() => bursts.detector(options as never))).toBe("invalid_config");
    }
    const ok = bursts.detector({ name: unique("ok"), threshold: 2, window: "1s" });
    for (const call of [
      () => ok.hit("", "a"),
      () => ok.hit("g", ""),
      () => ok.hit("g", "a\u0000b"),
      () => ok.status("x".repeat(501)),
    ]) {
      expect(await codeOf(call)).toBe("invalid_argument");
    }
  });

  test("createGroundwork gives gw.bursts and cleans them up every hour", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { bursts: burstsTable, jobs, jobSchedules },
      secret: TEST_SECRET,
      logger: recordingLogger(),
    });
    const joins = gw.bursts.detector({ name: unique("gw"), threshold: 2, window: "1s" });
    expect((await joins.hit("g", "a")).count).toBe(1);
    const health = await gw.jobs.health();
    expect(health.schedules.map((schedule) => schedule.name)).toContain(
      "groundwork.bursts-cleanup",
    );
  });
});
