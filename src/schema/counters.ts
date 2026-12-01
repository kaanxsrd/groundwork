import { doublePrecision, index, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { TableFactory } from "./factory.ts";

/**
 * One row per counter, subject and time bucket.
 *
 * - `name`: the counter's name, such as `economy.earned`.
 * - `subject`: what is counted, as the app gives it (a user id, `guild:1:user:2`). Stored as is,
 *   because leaderboards return it.
 * - `bucket`: the start of the bucket (hour, day, week or month in the counter's time zone), or
 *   the Unix epoch for an all-time counter.
 * - `value`: the sum of what was added in that bucket.
 * - `expires_at`: when `prune()` may delete the row (the bucket's end plus the counter's `keep`),
 *   or `null` to keep it.
 */
export function buildCountersTable<TSchema extends string | undefined>(
  factory: TableFactory<TSchema>,
) {
  const tableName = factory.name("counters");
  const primary = factory.name("counters_pkey");
  const bucketIndex = factory.name("counters_name_bucket_idx");
  const expiresIndex = factory.name("counters_expires_at_idx");
  return factory.table(
    tableName,
    {
      name: text("name").notNull(),
      subject: text("subject").notNull(),
      bucket: timestamp("bucket", { withTimezone: true }).notNull(),
      value: doublePrecision("value").notNull().default(0),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
      expiresAt: timestamp("expires_at", { withTimezone: true }),
    },
    (t) => [
      primaryKey({ name: primary, columns: [t.name, t.subject, t.bucket] }),
      index(bucketIndex).on(t.name, t.bucket),
      index(expiresIndex).on(t.expiresAt),
    ],
  );
}

/** The counters table, as returned by `groundworkTables()`. */
export type CountersTable<TSchema extends string | undefined = string | undefined> = ReturnType<
  typeof buildCountersTable<TSchema>
>;

/** Column names the counters' SQL relies on. */
export const COUNTER_COLUMNS = [
  "name",
  "subject",
  "bucket",
  "value",
  "updated_at",
  "expires_at",
] as const;
