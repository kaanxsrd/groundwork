import { GroundworkError } from "../internal/errors.ts";

/**
 * Five-field cron expressions (minute, hour, day of month, month, day of week) evaluated in an
 * IANA time zone, without a dependency: `Intl` turns instants into local wall-clock time.
 *
 * - Fields take `*`, numbers, ranges (`1-5`), lists (`1,15`) and steps (`*\/15`, `0-30/10`).
 *   Months and days of the week also take names (`jan`, `mon`); Sunday is 0 or 7.
 * - `@yearly` (`@annually`), `@monthly`, `@weekly`, `@daily` (`@midnight`) and `@hourly`.
 * - When both day of month and day of week are restricted, a day matching either runs, as in
 *   Vixie cron: `0 0 1 * mon` is the 1st of each month and every Monday.
 * - Daylight saving: a local time that doesn't exist that day (it's skipped) is skipped, and one
 *   that happens twice (the clocks go back) runs once, at its first occurrence.
 */
export interface CronSchedule {
  /** The expression as given, trimmed. */
  readonly expression: string;
  readonly timezone: string;
  /** The first run strictly after `afterMs` (epoch milliseconds). */
  next(afterMs: number): number;
  /**
   * The longest gap between two runs over the year from `fromMs` (or longer, until two days have
   * runs), measured day by day: the widest spacing within a day, and from each day's last run to
   * the next day's first. At least one minute.
   */
  longestGapMs(fromMs: number): number;
}

interface Field {
  readonly values: readonly number[];
  /** Starts with `*` (so `*` or `*\/2`), which matters for the day rule, as in Vixie cron. */
  readonly star: boolean;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day of month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTHS, offset: 1 },
  { label: "day of week", min: 0, max: 7, names: DAYS, offset: 0 },
] as const;

/** How far ahead to look for a run: long enough for "29 February on a Monday" (28 years). */
const SEARCH_DAYS = 366 * 29;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

function invalid(expression: string, why: string): GroundworkError {
  return new GroundworkError(
    "invalid_config",
    `Invalid cron expression ${JSON.stringify(expression)}: ${why}.`,
  );
}

function parseField(text: string, spec: (typeof FIELDS)[number], expression: string): Field {
  const values = new Set<number>();
  const number = (part: string): number => {
    const names = "names" in spec ? spec.names : undefined;
    const named = names?.indexOf(part.toLowerCase()) ?? -1;
    if (named !== -1 && "offset" in spec) return named + spec.offset;
    if (!/^\d+$/.test(part)) throw invalid(expression, `"${part}" isn't a valid ${spec.label}`);
    const value = Number(part);
    if (value < spec.min || value > spec.max) {
      throw invalid(expression, `${spec.label} ${value} is out of range (${spec.min}-${spec.max})`);
    }
    return value;
  };
  for (const item of text.split(",")) {
    const [range = "", stepText, extra] = item.split("/");
    if (extra !== undefined || range === "") {
      throw invalid(expression, `"${item}" isn't a valid ${spec.label}`);
    }
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw invalid(expression, `"${item}" has an invalid step`);
      }
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = spec.min;
      to = spec.label === "day of week" ? 6 : spec.max;
    } else if (range.includes("-")) {
      const [a = "", b = "", more] = range.split("-");
      if (more !== undefined) throw invalid(expression, `"${item}" isn't a valid ${spec.label}`);
      from = number(a);
      to = number(b);
      if (from > to) throw invalid(expression, `"${item}" runs backwards`);
    } else {
      from = number(range);
      // "5/15" means from 5 to the end, every 15.
      to = stepText === undefined ? from : spec.label === "day of week" ? 6 : spec.max;
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  if (spec.label === "day of week" && values.delete(7)) values.add(0);
  return { values: [...values].sort((a, b) => a - b), star: text.startsWith("*") };
}

/** Local wall-clock fields of an instant in `timezone`, with a cached formatter per zone. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

interface Local {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localAt(ms: number, timezone: string): Local {
  const local: Local = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of formatterFor(timezone).formatToParts(ms)) {
    if (part.type in local) local[part.type as keyof Local] = Number(part.value);
  }
  return local;
}

/** How far ahead of UTC `timezone` is at `ms`, in milliseconds. */
function offsetAt(ms: number, timezone: string): number {
  const l = localAt(ms, timezone);
  return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) - (ms - (ms % 1000));
}

/**
 * The instant of a local wall-clock minute, or `null` if it doesn't exist that day. When it
 * happens twice, the earlier.
 */
function instantOf(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number | null {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  // The instant is within 14 hours of asUtc (UTC offsets run from -12 to +14), and an offset
  // changes at most once in that span, so the offsets a day either side cover both sides of it.
  const candidates = new Set([
    asUtc - offsetAt(asUtc - DAY_MS, timezone),
    asUtc - offsetAt(asUtc + DAY_MS, timezone),
  ]);
  let found: number | null = null;
  for (const candidate of candidates) {
    const l = localAt(candidate, timezone);
    const matches =
      l.year === year &&
      l.month === month &&
      l.day === day &&
      l.hour === hour &&
      l.minute === minute;
    if (matches && (found === null || candidate < found)) found = candidate;
  }
  return found;
}

/** Checks that `timezone` is an IANA time zone `Intl` knows. */
export function assertTimezone(timezone: unknown, label: string): string {
  if (typeof timezone !== "string" || timezone === "") {
    throw new GroundworkError(
      "invalid_config",
      `${label} must be an IANA time zone, such as "Europe/Istanbul".`,
    );
  }
  try {
    formatterFor(timezone);
  } catch {
    throw new GroundworkError(
      "invalid_config",
      `${label} ${JSON.stringify(timezone)} isn't a time zone this runtime knows; use an IANA name such as "Europe/Istanbul".`,
    );
  }
  return timezone;
}

/** Parses `expression`, checks `timezone`, and checks that the schedule ever runs. */
export function parseCron(expression: unknown, timezone: unknown = "UTC"): CronSchedule {
  if (typeof expression !== "string" || expression.trim() === "") {
    throw new GroundworkError(
      "invalid_config",
      'cron must be a cron expression, such as "0 9 * * 1-5".',
    );
  }
  const trimmed = expression.trim();
  const zone = assertTimezone(timezone, "timezone");
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed;
  if (expanded.startsWith("@")) throw invalid(trimmed, `unknown macro ${expanded}`);
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw invalid(
      trimmed,
      `use five fields (minute hour day-of-month month day-of-week), not ${parts.length}`,
    );
  }
  const [minutes, hours, doms, months, dows] = FIELDS.map((spec, index) =>
    parseField(parts[index] as string, spec, trimmed),
  ) as [Field, Field, Field, Field, Field];
  const monthSet = new Set(months.values);
  const domSet = new Set(doms.values);
  const dowSet = new Set(dows.values);

  const dayMatches = (year: number, month: number, day: number): boolean => {
    if (!monthSet.has(month)) return false;
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (doms.star || dows.star) return domSet.has(day) && dowSet.has(weekday);
    return domSet.has(day) || dowSet.has(weekday);
  };

  /** Every minute of the day that runs, as minutes since midnight, in order. */
  const times = hours.values.flatMap((hour) => minutes.values.map((minute) => hour * 60 + minute));
  let widestInDay = 0;
  for (let index = 1; index < times.length; index++) {
    widestInDay = Math.max(widestInDay, (times[index] as number) - (times[index - 1] as number));
  }

  /** The local date `offset` days after `start`'s. */
  const dayAfter = (start: Local, offset: number) => {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
  };

  const schedule: CronSchedule = {
    expression: trimmed,
    timezone: zone,
    next(afterMs) {
      const start = localAt(afterMs, zone);
      // Wall-clock times on the first day more than three hours before afterMs (by its own
      // offset) are behind it whatever a daylight-saving change does, so skip them without
      // asking Intl. Offsets change by at most two hours.
      const roughOffset = offsetAt(afterMs, zone);
      for (let offset = 0; offset < SEARCH_DAYS; offset++) {
        const { year, month, day } = dayAfter(start, offset);
        if (!dayMatches(year, month, day)) continue;
        const midnight = Date.UTC(year, month - 1, day);
        for (const time of times) {
          if (offset === 0 && midnight + time * MINUTE_MS - roughOffset < afterMs - 3 * 3_600_000) {
            continue;
          }
          const at = instantOf(zone, year, month, day, Math.floor(time / 60), time % 60);
          if (at !== null && at > afterMs) return at;
        }
      }
      throw invalid(trimmed, "it never runs");
    },
    longestGapMs(fromMs) {
      const start = localAt(fromMs, zone);
      /** The first or last run that exists on a day (a daylight-saving gap can skip some). */
      const edge = (year: number, month: number, day: number, ordered: readonly number[]) => {
        for (const time of ordered) {
          const at = instantOf(zone, year, month, day, Math.floor(time / 60), time % 60);
          if (at !== null) return at;
        }
        return null;
      };
      const reversed = [...times].reverse();
      let longest = widestInDay * MINUTE_MS;
      let previousLast: number | null = null;
      let daysWithRuns = 0;
      for (let offset = 0; offset < SEARCH_DAYS; offset++) {
        if (offset >= 366 && daysWithRuns >= 2) break;
        const { year, month, day } = dayAfter(start, offset);
        if (!dayMatches(year, month, day)) continue;
        const first = edge(year, month, day, times);
        const last = edge(year, month, day, reversed);
        if (first === null || last === null) continue;
        if (previousLast !== null) longest = Math.max(longest, first - previousLast);
        previousLast = last;
        daysWithRuns++;
      }
      return Math.max(longest, MINUTE_MS);
    },
  };

  // A schedule that can never run (30 February) fails here, at startup.
  schedule.next(Date.UTC(2000, 0, 1));
  return schedule;
}

/** The longest gap between two runs, over the year from `fromMs`. See `CronSchedule.longestGapMs`. */
export function longestGapMs(schedule: CronSchedule, fromMs: number): number {
  return schedule.longestGapMs(fromMs);
}
