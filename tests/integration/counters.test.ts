import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { createCounters } from "../../src/counters/index.ts";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createTestClock, type TestClock } from "../../src/testing/index.ts";
import { counters as countersTable, jobSchedules, jobs } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function countersAt(clock: TestClock) {
  return createCounters({ db: database.current.db, table: countersTable, clock });
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

const iso = (date: Date) => date.toISOString();

describe("counters", () => {
  test("add returns the bucket's running total, and days split at local midnight", async () => {
    // 20:30 UTC is 23:30 in Istanbul (UTC+3): the next Istanbul day starts at 21:00 UTC.
    const clock = createTestClock("2026-12-01T20:30:00Z");
    const earned = countersAt(clock).counter({
      name: unique("earned"),
      period: "day",
      timezone: "Europe/Istanbul",
    });
    expect(await earned.add("u1", 100)).toBe(100);
    expect(await earned.add("u1", 50)).toBe(150);
    expect(await earned.add("u1", -20)).toBe(130);
    expect(await earned.add("u2")).toBe(1);
    clock.set("2026-12-01T21:00:00Z"); // 00:00 in Istanbul
    expect(await earned.add("u1", 7)).toBe(7);
    expect(await earned.get("u1")).toBe(7);
    expect(await earned.get("u1", { at: new Date("2026-12-01T20:59:59Z") })).toBe(130);
    expect(await earned.get("nobody")).toBe(0);
  });

  test("series has one point per bucket, zeros included, on local days across DST", async () => {
    // Europe/Berlin moves its clocks forward on 29 March 2026, so that day is 23 hours long.
    const clock = createTestClock("2026-03-31T10:00:00Z");
    const visits = countersAt(clock).counter({
      name: unique("visits"),
      period: "day",
      timezone: "Europe/Berlin",
    });
    await visits.add("page", 3, { at: new Date("2026-03-28T12:00:00Z") });
    await visits.add("page", 5, { at: new Date("2026-03-30T12:00:00Z") });
    await visits.add("page", 2);
    const points = await visits.series("page", { from: new Date("2026-03-28T12:00:00Z") });
    expect(points.map((point) => [iso(point.start), point.value])).toEqual([
      ["2026-03-27T23:00:00.000Z", 3], // 28 March, 00:00 CET
      ["2026-03-28T23:00:00.000Z", 0], // 29 March, 00:00 CET
      ["2026-03-29T22:00:00.000Z", 5], // 30 March, 00:00 CEST
      ["2026-03-30T22:00:00.000Z", 2], // 31 March
    ]);
    expect(await visits.total("page")).toBe(10);
    expect(await visits.total("page", { from: new Date("2026-03-30T00:00:00Z") })).toBe(7);
  });

  test("weeks start on Monday, and months on the 1st, in the counter's zone", async () => {
    const clock = createTestClock("2026-12-02T12:00:00Z"); // a Wednesday
    const weekly = countersAt(clock).counter({
      name: unique("weekly"),
      period: "week",
      timezone: "Europe/Istanbul",
    });
    await weekly.add("u", 1);
    const [point] = await weekly.series("u", { from: new Date("2026-12-02T12:00:00Z") });
    expect(point && iso(point.start)).toBe("2026-11-29T21:00:00.000Z"); // Monday 00:00 Istanbul
    const monthly = countersAt(clock).counter({ name: unique("monthly"), period: "month" });
    await monthly.add("u", 4);
    const [month] = await monthly.series("u", {
      from: new Date("2026-12-31T23:00:00Z"),
      to: new Date("2026-12-31T23:00:00Z"),
    });
    expect(month && [iso(month.start), month.value]).toEqual(["2026-12-01T00:00:00.000Z", 4]);
  });

  test("top is a leaderboard over a range, within a prefix, highest first", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const name = unique("board");
    const board = countersAt(clock).counter({ name, period: "day" });
    await board.add("guild:1:alice", 30);
    await board.add("guild:1:bob", 50);
    await board.add("guild:1:carol", 30);
    await board.add("guild:2:dave", 999);
    await board.add("guild:1:alice", 100, { at: new Date("2026-11-20T12:00:00Z") });
    expect(await board.top({ prefix: "guild:1:", from: new Date("2026-12-01T00:00:00Z") })).toEqual(
      [
        { subject: "guild:1:bob", value: 50 },
        { subject: "guild:1:alice", value: 30 },
        { subject: "guild:1:carol", value: 30 },
      ],
    );
    expect((await board.top({ prefix: "guild:1:", limit: 1 }))[0]).toEqual({
      subject: "guild:1:alice",
      value: 130,
    });
    // A prefix is matched literally, so % and _ in it aren't wildcards.
    expect(await board.top({ prefix: "guild:_:" })).toEqual([]);
  });

  test("an all-time counter has one bucket", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const wins = countersAt(clock).counter({ name: unique("wins"), period: "all" });
    await wins.add("u", 2);
    clock.advance("400d");
    expect(await wins.add("u", 3)).toBe(5);
    expect(await wins.total("u")).toBe(5);
    expect(await wins.series("u", { from: new Date(0) })).toEqual([
      { start: new Date(0), value: 5 },
    ]);
  });

  test("concurrent adds are all counted, and one in a rolled-back transaction isn't", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const hits = countersAt(clock).counter({ name: unique("hits"), period: "hour" });
    await Promise.all(Array.from({ length: 50 }, () => hits.add("page")));
    expect(await hits.get("page")).toBe(50);
    await database.current.db
      .transaction(async (tx) => {
        await hits.add("page", 10, { tx });
        throw new Error("roll back");
      })
      .catch(() => {});
    expect(await hits.get("page")).toBe(50);
    expect(await hits.reset("page")).toBe(1);
    expect(await hits.get("page")).toBe(0);
  });

  test("consume counts within the limit only, and the quota resets with the month", async () => {
    // 21:30 UTC on Dec 31 is 00:30 on Jan 1 in Istanbul: a new month there.
    const clock = createTestClock("2026-12-31T20:30:00Z");
    const generations = countersAt(clock).counter({
      name: unique("ai.generations"),
      period: "month",
      timezone: "Europe/Istanbul",
    });
    const first = await generations.consume("org_1", { limit: 3 });
    expect(first).toEqual({
      allowed: true,
      used: 1,
      limit: 3,
      remaining: 2,
      resetsAt: new Date("2026-12-31T21:00:00Z"),
    });
    expect(await generations.consume("org_1", { limit: 3, amount: 2 })).toMatchObject({
      allowed: true,
      used: 3,
      remaining: 0,
    });
    // a denied use counts nothing
    expect(await generations.consume("org_1", { limit: 3 })).toMatchObject({
      allowed: false,
      used: 3,
      remaining: 0,
    });
    expect(await generations.get("org_1")).toBe(3);
    // more than the limit at once is denied before anything is written
    expect(await generations.consume("org_2", { limit: 3, amount: 4 })).toMatchObject({
      allowed: false,
      used: 0,
      remaining: 3,
    });
    expect(await generations.get("org_2")).toBe(0);
    // a plan with a higher limit can use more of the same bucket
    expect((await generations.consume("org_1", { limit: 10 })).used).toBe(4);
    // a use given back
    await generations.add("org_1", -1);
    expect(await generations.usage("org_1", { limit: 3 })).toEqual({
      used: 3,
      limit: 3,
      remaining: 0,
      resetsAt: new Date("2026-12-31T21:00:00Z"),
    });

    clock.advance("1h");
    expect(await generations.usage("org_1", { limit: 3 })).toEqual({
      used: 0,
      limit: 3,
      remaining: 3,
      resetsAt: new Date("2027-01-31T21:00:00Z"),
    });
    expect((await generations.consume("org_1", { limit: 3 })).allowed).toBe(true);
  });

  test("consume never goes past the limit, even all at once, and counts in a transaction", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const exports_ = countersAt(clock).counter({ name: unique("exports"), period: "day" });
    const results = await Promise.all(
      Array.from({ length: 40 }, () => exports_.consume("team", { limit: 7 })),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(7);
    expect(await exports_.get("team")).toBe(7);

    const rollback = new Error("roll back");
    await database.current.db
      .transaction(async (tx) => {
        expect((await exports_.consume("other", { limit: 1, tx })).allowed).toBe(true);
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(await exports_.get("other")).toBe(0);

    const forever = countersAt(clock).counter({ name: unique("lifetime"), period: "all" });
    expect(await forever.consume("u", { limit: 1 })).toMatchObject({
      allowed: true,
      resetsAt: null,
    });
    expect(await forever.usage("u", { limit: 1 })).toMatchObject({ remaining: 0, resetsAt: null });

    expect(await codeOf(() => exports_.consume("team", {} as never))).toBe("invalid_argument");
    expect(await codeOf(() => exports_.consume("team", { limit: -1 }))).toBe("invalid_argument");
    expect(await codeOf(() => exports_.consume("team", { limit: 5, amount: 0 }))).toBe(
      "invalid_argument",
    );
    expect(await codeOf(() => exports_.usage("team", undefined as never))).toBe("invalid_argument");
  });

  test("prune deletes buckets past keep, and nothing newer", async () => {
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const counters = countersAt(clock);
    const name = unique("kept");
    const daily = counters.counter({ name, period: "day", keep: "2d" });
    const forever = counters.counter({ name: unique("forever"), period: "day" });
    await daily.add("u", 1, { at: new Date("2026-11-25T12:00:00Z") }); // ended 26 Nov: past keep
    await daily.add("u", 1, { at: new Date("2026-11-29T12:00:00Z") }); // ends 30 Nov: within keep
    await daily.add("u", 1);
    await forever.add("u", 1, { at: new Date("2020-01-01T00:00:00Z") });
    expect(await counters.prune()).toBe(1);
    expect(await daily.total("u")).toBe(2);
    expect(await forever.total("u")).toBe(1);
    const [row] = await database.current.rows<{ n: number }>(
      sql`select count(*)::int as n from ${countersTable} where name = ${name}`,
    );
    expect(row?.n).toBe(2);
  });

  test("hourly series have each bucket once across DST, as add() made them", async () => {
    const clock = createTestClock("2026-11-01T09:00:00Z");
    const hourly = countersAt(clock).counter({
      name: unique("hourly"),
      period: "hour",
      timezone: "America/New_York",
    });
    // 1 November 2026: 01:00 to 01:59 happens twice in New York, first in EDT, then in EST.
    await hourly.add("u", 1, { at: new Date("2026-11-01T05:30:00Z") }); // 01:30 EDT
    await hourly.add("u", 10, { at: new Date("2026-11-01T06:30:00Z") }); // 01:30 EST
    const fall = await hourly.series("u", {
      from: new Date("2026-11-01T04:00:00Z"),
      to: new Date("2026-11-01T07:59:00Z"),
    });
    expect(fall.map((point) => [iso(point.start), point.value])).toEqual([
      ["2026-11-01T04:00:00.000Z", 0],
      ["2026-11-01T05:00:00.000Z", 1],
      ["2026-11-01T06:00:00.000Z", 10],
      ["2026-11-01T07:00:00.000Z", 0],
    ]);
    // 8 March 2026: 02:00 to 02:59 doesn't happen.
    await hourly.add("u", 5, { at: new Date("2026-03-08T07:30:00Z") }); // 03:30 EDT
    const spring = await hourly.series("u", {
      from: new Date("2026-03-08T06:00:00Z"),
      to: new Date("2026-03-08T08:00:00Z"),
    });
    expect(spring.map((point) => [iso(point.start), point.value])).toEqual([
      ["2026-03-08T06:00:00.000Z", 0], // 01:00 EST
      ["2026-03-08T07:00:00.000Z", 5], // 03:00 EDT
      ["2026-03-08T08:00:00.000Z", 0],
    ]);
    // A zone half an hour off UTC, whose hours start at :30.
    const india = countersAt(clock).counter({
      name: unique("india"),
      period: "hour",
      timezone: "Asia/Kolkata",
    });
    await india.add("u", 2, { at: new Date("2026-11-01T08:45:00Z") });
    const points = await india.series("u", {
      from: new Date("2026-11-01T07:45:00Z"),
      to: new Date("2026-11-01T08:45:00Z"),
    });
    expect(points.map((point) => [iso(point.start), point.value])).toEqual([
      ["2026-11-01T07:30:00.000Z", 0],
      ["2026-11-01T08:30:00.000Z", 2],
    ]);
  });

  test("zones Postgres reads differently from JavaScript are refused", async () => {
    const counters = countersAt(createTestClock("2026-12-01T12:00:00Z"));
    // Postgres reads "+03:00" as UTC-3 and "CET" as +01:00 all year; JavaScript doesn't.
    for (const timezone of ["+03:00", "+0300", "CET", "EET", "EST", "MST"]) {
      expect(
        await codeOf(() => counters.counter({ name: unique("zone"), period: "day", timezone })),
      ).toBe("invalid_config");
    }
    for (const timezone of ["UTC", "Etc/UTC", "Etc/GMT-3", "Europe/Paris"]) {
      expect(counters.counter({ name: unique("zone"), period: "day", timezone }).timezone).toBe(
        timezone,
      );
    }
    // Etc/GMT-3 is UTC+3 to both.
    const plus3 = counters.counter({ name: unique("plus3"), period: "day", timezone: "Etc/GMT-3" });
    await plus3.add("u", 1, { at: new Date("2026-12-01T22:30:00Z") });
    const [day] = await plus3.series("u", {
      from: new Date("2026-12-01T22:30:00Z"),
      to: new Date("2026-12-01T22:30:00Z"),
    });
    expect(day && iso(day.start)).toBe("2026-12-01T21:00:00.000Z");
  });

  test("bad options and arguments are refused", async () => {
    const counters = countersAt(createTestClock("2026-12-01T12:00:00Z"));
    for (const options of [
      { name: "has space", period: "day" },
      { name: "x", period: "year" },
      { name: "x", period: "day", timezone: "Nowhere/Land" },
      { name: "x", period: "all", keep: "1d" },
      { name: "x", period: "day", keep: "soon" },
    ]) {
      expect(await codeOf(() => counters.counter(options as never))).toBe("invalid_config");
    }
    const ok = counters.counter({ name: unique("ok"), period: "day" });
    for (const call of [
      () => ok.add("", 1),
      () => ok.add("a\u0000b", 1),
      () => ok.add("u", Number.NaN),
      () => ok.series("u", {} as never),
      () => ok.top({ limit: 0 }),
      () => ok.total("u", { from: new Date("nope") }),
    ]) {
      expect(await codeOf(call)).toBe("invalid_argument");
    }
  });

  test("createGroundwork accepts and ignores an app's own counters, settings and bursts", async () => {
    // As with import * as tables from "./schema", when the app has tables of these names.
    const appTables = {
      jobs,
      jobSchedules,
      counters: pgTable("app_counters", { id: integer("id").primaryKey() }),
      settings: pgTable("app_settings", { key: text("key").primaryKey() }),
      bursts: { notATable: true },
    };
    const gw = createGroundwork({
      db: database.current.db,
      tables: appTables,
      secret: TEST_SECRET,
      logger: recordingLogger(),
    });
    const health = await gw.jobs.health();
    expect(health.schedules.map((schedule) => schedule.name)).not.toContain(
      "groundwork.counters-prune",
    );
    for (const use of [() => gw.counters, () => gw.settings, () => gw.bursts]) {
      expect(await codeOf(use)).toBe("invalid_config");
    }
    expect(() => gw.counters).toThrow("pass tables: { ...tables, counters: gwCounters }");
  });

  test("createGroundwork gives gw.counters and prunes them every hour", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { counters: countersTable, jobs, jobSchedules },
      secret: TEST_SECRET,
      logger: recordingLogger(),
    });
    const counter = gw.counters.counter({ name: unique("gw"), period: "day" });
    expect(await counter.add("u", 2)).toBe(2);
    const health = await gw.jobs.health();
    expect(health.schedules.map((schedule) => schedule.name)).toContain(
      "groundwork.counters-prune",
    );
  });
});
