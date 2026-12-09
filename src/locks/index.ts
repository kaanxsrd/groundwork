/**
 * `@vantedev/groundwork/locks`: distributed locks in Postgres. At most one holder per name across
 * every process, a lease that frees the lock when its holder crashes, and a fencing token that
 * goes up with each acquisition.
 *
 * ```ts
 * import { createLocks } from "@vantedev/groundwork/locks";
 *
 * const locks = createLocks({ db, table: locksTable });
 * const outcome = await locks.run("reports.rebuild", async ({ signal }) => rebuild({ signal }));
 * if (!outcome.acquired) console.log("already running on", outcome.holder?.owner);
 * ```
 *
 * @module @vantedev/groundwork/locks
 */
export { createLocks } from "./locks.ts";
export type {
  AcquireOptions,
  ListLocksOptions,
  Lock,
  LockContext,
  LockInfo,
  LockOutcome,
  Locks,
  LocksOptions,
} from "./types.ts";
