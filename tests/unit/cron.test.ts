import { describe, expect, test } from "bun:test";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { longestGapMs, parseCron } from "../../src/jobs/cron.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

/** The next `count` runs after `fromIso`, as UTC ISO strings. */
function runs(expression: string, timezone: string, fromIso: string, count = 3): string[] {
  const schedule = parseCron(expression, timezone);
  const out: string[] = [];
  let cursor = at(fromIso);
  for (let index = 0; index < count; index++) {
    cursor = schedule.next(cursor);
    out.push(iso(cursor));
  }
  return out;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("parseCron", () => {
  test("refuses malformed expressions and unknown time zones at startup", () => {
    for (const expression of [
      "",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "5-1 * * * *",
      "*/0 * * * *",
      "a * * * *",
      "1,,2 * * * *",
      "@every",
      "0 0 30 2 *", // never runs
    ]) {
      expect([expression, codeOf(() => parseCron(expression))]).toEqual([
        expression,
        "invalid_config",
      ]);
    }
    for (const timezone of ["", "Mars/Olympus", 3]) {
      expect(codeOf(() => parseCron("0 0 * * *", timezone))).toBe("invalid_config");
    }
  });

  test("minute, hour, ranges, lists, steps and names", () => {
    expect(runs("*/15 * * * *", "UTC", "2026-03-02T10:07:00Z")).toEqual([
      "2026-03-02T10:15:00.000Z",
      "2026-03-02T10:30:00.000Z",
      "2026-03-02T10:45:00.000Z",
    ]);
    expect(runs("0 9 * * mon-fri", "UTC", "2026-03-06T09:00:00Z")).toEqual([
      "2026-03-09T09:00:00.000Z", // Friday's 09:00 is not after itself; next is Monday
      "2026-03-10T09:00:00.000Z",
      "2026-03-11T09:00:00.000Z",
    ]);
    expect(runs("30 4 1,15 jan,jul *", "UTC", "2026-01-10T00:00:00Z")).toEqual([
      "2026-01-15T04:30:00.000Z",
      "2026-07-01T04:30:00.000Z",
      "2026-07-15T04:30:00.000Z",
    ]);
    expect(runs("5/20 * * * *", "UTC", "2026-01-01T00:00:00Z")).toEqual([
      "2026-01-01T00:05:00.000Z",
      "2026-01-01T00:25:00.000Z",
      "2026-01-01T00:45:00.000Z",
    ]);
    // Sunday is 0 or 7.
    expect(runs("0 12 * * 7", "UTC", "2026-03-02T00:00:00Z", 1)).toEqual([
      "2026-03-08T12:00:00.000Z",
    ]);
  });

  test("macros", () => {
    expect(runs("@daily", "UTC", "2026-05-05T13:00:00Z", 1)).toEqual(["2026-05-06T00:00:00.000Z"]);
    expect(runs("@weekly", "UTC", "2026-05-05T13:00:00Z", 1)).toEqual(["2026-05-10T00:00:00.000Z"]);
    expect(runs("@monthly", "UTC", "2026-05-05T13:00:00Z", 1)).toEqual([
      "2026-06-01T00:00:00.000Z",
    ]);
    expect(runs("@hourly", "UTC", "2026-05-05T13:00:00Z", 1)).toEqual(["2026-05-05T14:00:00.000Z"]);
    expect(runs("@YEARLY", "UTC", "2026-05-05T13:00:00Z", 1)).toEqual(["2027-01-01T00:00:00.000Z"]);
  });

  test("a restricted day of month and day of week match either, as in Vixie cron", () => {
    // The 13th of each month, and every Friday.
    expect(runs("0 0 13 * fri", "UTC", "2026-03-01T00:00:00Z", 4)).toEqual([
      "2026-03-06T00:00:00.000Z",
      "2026-03-13T00:00:00.000Z",
      "2026-03-20T00:00:00.000Z",
      "2026-03-27T00:00:00.000Z",
    ]);
    // With one of them *, both must match: Fridays in March only.
    expect(runs("0 0 * 3 fri", "UTC", "2026-03-25T00:00:00Z", 2)).toEqual([
      "2026-03-27T00:00:00.000Z",
      "2027-03-05T00:00:00.000Z",
    ]);
  });

  test("leap days", () => {
    expect(runs("0 0 29 2 *", "UTC", "2026-01-01T00:00:00Z", 2)).toEqual([
      "2028-02-29T00:00:00.000Z",
      "2032-02-29T00:00:00.000Z",
    ]);
  });

  test("in a time zone: Europe/Istanbul is UTC+3 all year", () => {
    // Monday 00:00 in Istanbul is Sunday 21:00 UTC.
    expect(runs("0 0 * * 1", "Europe/Istanbul", "2026-11-30T12:00:00Z", 2)).toEqual([
      "2026-12-06T21:00:00.000Z",
      "2026-12-13T21:00:00.000Z",
    ]);
    expect(runs("20 4 * * *", "Europe/Istanbul", "2026-07-01T00:00:00Z", 1)).toEqual([
      "2026-07-01T01:20:00.000Z",
    ]);
  });

  test("daylight saving: a skipped local time is skipped, a repeated one runs once", () => {
    // Europe/Berlin moves 02:00 → 03:00 on 29 March 2026: 02:30 doesn't exist that day.
    expect(runs("30 2 * * *", "Europe/Berlin", "2026-03-28T12:00:00Z", 2)).toEqual([
      "2026-03-30T00:30:00.000Z",
      "2026-03-31T00:30:00.000Z",
    ]);
    // It moves 03:00 → 02:00 on 25 October 2026: 02:30 happens twice, and runs at the first.
    expect(runs("30 2 * * *", "Europe/Berlin", "2026-10-24T12:00:00Z", 2)).toEqual([
      "2026-10-25T00:30:00.000Z",
      "2026-10-26T01:30:00.000Z",
    ]);
    // An hourly schedule runs every real hour across both changes, never twice in one.
    const spring = runs("0 * * * *", "Europe/Berlin", "2026-03-29T00:30:00Z", 3);
    expect(spring).toEqual([
      "2026-03-29T01:00:00.000Z",
      "2026-03-29T02:00:00.000Z",
      "2026-03-29T03:00:00.000Z",
    ]);
  });

  test("next is strictly after the given time, even at a run's exact minute", () => {
    const schedule = parseCron("0 0 * * *", "UTC");
    const midnight = at("2026-06-01T00:00:00Z");
    expect(iso(schedule.next(midnight))).toBe("2026-06-02T00:00:00.000Z");
    expect(iso(schedule.next(midnight - 1))).toBe("2026-06-01T00:00:00.000Z");
  });

  test("longestGapMs is the widest spacing between runs", () => {
    const from = at("2026-01-01T00:00:00Z");
    expect(longestGapMs(parseCron("*/5 * * * *"), from)).toBe(5 * 60_000);
    expect(longestGapMs(parseCron("0 9 * * mon-fri"), from)).toBe(3 * 86_400_000);
    expect(longestGapMs(parseCron("0 0 * * 1", "Europe/Istanbul"), from)).toBe(7 * 86_400_000);
  });
});
