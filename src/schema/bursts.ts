import { index, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { TableFactory } from "./factory.ts";

/**
 * Recent hits of burst detectors: one row per detector scope and member, plus one row with an
 * empty `member` while the detector is tripped.
 *
 * - `key`: the detector's name and the scope, such as `raid:joins` and a guild id.
 * - `member`: who hit it (a user id), stored as is because a tripped detector returns the
 *   members of the burst. `''` marks the tripped state.
 * - `at`: the member's latest hit, or when the detector tripped.
 * - `expires_at`: when the hit leaves the window, or when the hold ends. `cleanup()` deletes rows
 *   from then on.
 */
export function buildBurstsTable<TSchema extends string | undefined>(
  factory: TableFactory<TSchema>,
) {
  const tableName = factory.name("bursts");
  const primary = factory.name("bursts_pkey");
  const recentIndex = factory.name("bursts_key_at_idx");
  const expiresIndex = factory.name("bursts_expires_at_idx");
  return factory.table(
    tableName,
    {
      key: text("key").notNull(),
      member: text("member").notNull(),
      at: timestamp("at", { withTimezone: true }).notNull(),
      expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    },
    (t) => [
      primaryKey({ name: primary, columns: [t.key, t.member] }),
      index(recentIndex).on(t.key, t.at),
      index(expiresIndex).on(t.expiresAt),
    ],
  );
}

/** The bursts table, as returned by `groundworkTables()`. */
export type BurstsTable<TSchema extends string | undefined = string | undefined> = ReturnType<
  typeof buildBurstsTable<TSchema>
>;

/** Column names the burst detectors' SQL relies on. */
export const BURST_COLUMNS = ["key", "member", "at", "expires_at"] as const;
