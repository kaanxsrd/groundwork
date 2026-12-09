import type { Clock } from "../internal/clock.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { CountersTable } from "../schema/counters.ts";

/**
 * How a counter splits time: one total per hour, day, week (from Monday) or month in its time
 * zone, or `"all"` for a single all-time total.
 */
export type CounterPeriod = "hour" | "day" | "week" | "month" | "all";

export interface CountersOptions {
  readonly db: GroundworkDatabase;
  /** The `counters` table from `groundworkTables()`. */
  readonly table: CountersTable;
  /** Time source. Defaults to the database's `now()`. Inject one in tests. */
  readonly clock?: Clock | undefined;
}

export interface CounterOptions {
  /** Letters, digits and `_ . : / -`, up to 128 characters, such as `economy.earned`. */
  readonly name: string;
  readonly period: CounterPeriod;
  /** The IANA time zone buckets start in, such as `"Europe/Istanbul"`. Defaults to `"UTC"`. */
  readonly timezone?: string | undefined;
  /**
   * How long to keep a bucket after it ends; `prune()` deletes it then. Defaults to forever.
   * Not for `"all"`.
   */
  readonly keep?: Duration | undefined;
}

export interface CounterWriteOptions {
  /** Write inside this transaction: it only counts if the transaction commits. */
  readonly tx?: GroundworkDatabase | undefined;
  /** Count it in the bucket this time falls in, instead of now's. */
  readonly at?: Date | undefined;
}

export interface QuotaOptions {
  /** The most the current bucket may hold, such as the subject's plan allows. 0 or more. */
  readonly limit: number;
  /** How much this use counts. Defaults to 1; must be more than 0. */
  readonly amount?: number | undefined;
  /** Count it inside this transaction: it only counts if the transaction commits. */
  readonly tx?: GroundworkDatabase | undefined;
}

/** A subject's use of a quota in the current bucket. */
export interface QuotaUsage {
  /** The bucket's total: after this use when it was allowed, as it stands when it wasn't. */
  readonly used: number;
  readonly limit: number;
  /** `limit - used`, never below 0. */
  readonly remaining: number;
  /** When the bucket ends and the count starts again. `null` for `period: "all"`. */
  readonly resetsAt: Date | null;
}

export interface QuotaResult extends QuotaUsage {
  /** Whether it was counted: `false` when it would have taken the total past `limit`. */
  readonly allowed: boolean;
}

/** Buckets from the one `from` falls in to the one `to` falls in, both included. */
export interface CounterRange {
  readonly from?: Date | undefined;
  /** Defaults to now. */
  readonly to?: Date | undefined;
}

export interface CounterPoint {
  /** When the bucket starts. */
  readonly start: Date;
  readonly value: number;
}

export interface CounterRank {
  readonly subject: string;
  readonly value: number;
}

export interface Counter {
  readonly name: string;
  readonly period: CounterPeriod;
  readonly timezone: string;
  /**
   * Adds `amount` (default 1, may be negative) to `subject`'s current bucket, atomically, and
   * returns the bucket's new total: `await dailyLoss.add(userId, lost) > cap` checks a cap in the
   * same statement that counts.
   */
  add(subject: string, amount?: number, options?: CounterWriteOptions): Promise<number>;
  /**
   * Adds `amount` to `subject`'s current bucket only if the total stays within `limit`, for a
   * quota such as 100 generations a month on the free plan. Calls at the same moment never take
   * the total past the limit. A denied call counts nothing. Give a use back with
   * `add(subject, -amount)`, if the work it paid for failed.
   */
  consume(subject: string, options: QuotaOptions): Promise<QuotaResult>;
  /** Where `subject` stands against `limit` in the current bucket, without counting anything. */
  usage(subject: string, options: { readonly limit: number }): Promise<QuotaUsage>;
  /** The current bucket's total for `subject` (or the bucket `at` falls in). 0 if nothing was added. */
  get(subject: string, options?: { readonly at?: Date | undefined }): Promise<number>;
  /**
   * One point per bucket in the range, oldest first, with 0 for buckets nothing was added to:
   * ready for a chart. `from` is required; at most 1,000 buckets.
   */
  series(subject: string, range: CounterRange & { readonly from: Date }): Promise<CounterPoint[]>;
  /** The sum over the range's buckets, or over every bucket kept if there's no range. */
  total(subject: string, range?: CounterRange): Promise<number>;
  /**
   * A leaderboard: subjects by their sum over the range, highest first (ties by subject).
   * `prefix` keeps subjects that start with it, such as `"guild:1:"`.
   */
  top(
    options?: CounterRange & {
      readonly limit?: number | undefined;
      readonly prefix?: string | undefined;
    },
  ): Promise<CounterRank[]>;
  /** Deletes every bucket of `subject` in this counter. Returns how many there were. */
  reset(
    subject: string,
    options?: { readonly tx?: GroundworkDatabase | undefined },
  ): Promise<number>;
}

export interface Counters {
  /** Defines a counter. It does no I/O, so define them at module scope. */
  counter(options: CounterOptions): Counter;
  /** Deletes buckets past their counter's `keep`, in batches. Returns how many it deleted. */
  prune(): Promise<number>;
}
