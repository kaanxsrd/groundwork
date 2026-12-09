import { bigint, index, text, timestamp } from "drizzle-orm/pg-core";
import type { TableFactory } from "./factory.ts";

/**
 * Distributed locks: one row per lock name, kept for a while after a release.
 *
 * - `name`: the lock, such as `reports.rebuild` or `sync:user_42`.
 * - `owner`: who holds it, or held it last.
 * - `token`: goes up with every acquisition: one more than the last, or the time in
 *   milliseconds if that's higher, so it keeps going up after the row is cleaned up. A holder can
 *   pass it to what it writes, which then refuses a smaller one: a fencing token.
 * - `acquired_at`: when the current or last holder got it.
 * - `expires_at`: when the lease runs out unless it's renewed. A released lock has a time in the
 *   past, and anyone may take it from then on.
 */
export function buildLocksTable<TSchema extends string | undefined>(
  factory: TableFactory<TSchema>,
) {
  const tableName = factory.name("locks");
  const expiresIndex = factory.name("locks_expires_at_idx");
  return factory.table(
    tableName,
    {
      name: text("name").primaryKey(),
      owner: text("owner").notNull(),
      token: bigint("token", { mode: "number" }).notNull(),
      acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
      expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    },
    (t) => [index(expiresIndex).on(t.expiresAt)],
  );
}

/** The locks table, as returned by `groundworkTables()`. */
export type LocksTable<TSchema extends string | undefined = string | undefined> = ReturnType<
  typeof buildLocksTable<TSchema>
>;

/** Column names the locks' SQL relies on. */
export const LOCK_COLUMNS = ["name", "owner", "token", "acquired_at", "expires_at"] as const;
