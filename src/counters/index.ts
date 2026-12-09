/**
 * `@vantedev/groundwork/counters`: counters per subject in time buckets (hour, day, week, month
 * or all time, in a time zone), with series for charts and leaderboards, in your Postgres.
 *
 * ```ts
 * import { createCounters } from "@vantedev/groundwork/counters";
 *
 * const counters = createCounters({ db, table: counters });
 * const earned = counters.counter({ name: "economy.earned", period: "week", timezone: "Europe/Istanbul" });
 * await earned.add(`guild:${guildId}:user:${userId}`, 250);
 * const board = await earned.top({ prefix: `guild:${guildId}:`, limit: 10 });
 * ```
 *
 * @module @vantedev/groundwork/counters
 */
export { createCounters } from "./counters.ts";
export type {
  Counter,
  CounterOptions,
  CounterPeriod,
  CounterPoint,
  CounterRange,
  CounterRank,
  Counters,
  CountersOptions,
  CounterWriteOptions,
  QuotaOptions,
  QuotaResult,
  QuotaUsage,
} from "./types.ts";
