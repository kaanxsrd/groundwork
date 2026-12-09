import type { Clock } from "../internal/clock.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { Logger } from "../internal/logger.ts";
import type { OpenTelemetryApi } from "../internal/telemetry.ts";
import type { LocksTable } from "../schema/locks.ts";

export interface LocksOptions {
  readonly db: GroundworkDatabase;
  /** The `locks` table from `groundworkTables()`. */
  readonly table: LocksTable;
  /** Time source. Defaults to the database's `now()`. */
  readonly clock?: Clock | undefined;
  /** Where a lost lock is reported. Defaults to the console. */
  readonly logger?: Logger | undefined;
  /** Who holds the locks this process takes, unless `acquire` says otherwise. Defaults to `<hostname>:<pid>`. */
  readonly owner?: string | undefined;
  /** Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`), to trace `run` and `acquire`. Defaults to no tracing. */
  readonly opentelemetry?: OpenTelemetryApi | undefined;
}

export interface AcquireOptions {
  /**
   * How long the lock is held without a renewal: if the holder crashes, anyone may take it this
   * long after its last renewal. `run()` renews it while the function runs. At least `"1s"`;
   * defaults to `"30s"`.
   */
  readonly ttl?: Duration | undefined;
  /**
   * How long to wait for a lock someone else holds, such as `"10s"`. Defaults to not waiting:
   * `acquire()` returns `null` and `run()` returns `{ acquired: false }` at once.
   */
  readonly wait?: Duration | undefined;
  /** Who holds it, as `get()` and the CLI show it. Defaults to the `owner` of `createLocks`. */
  readonly owner?: string | undefined;
  /** Stops waiting for the lock. An aborted wait acquires nothing. */
  readonly signal?: AbortSignal | undefined;
}

/** A lock this process holds, from `acquire()`. Renew it with `extend()` before `expiresAt`. */
export interface Lock {
  readonly name: string;
  readonly owner: string;
  /**
   * The fencing token: higher for every acquisition of this name than for any before it, even
   * once `cleanup()` deleted the lock. Pass it along with what you write under the lock, and have
   * the store refuse a smaller one: a holder that stalled past its lease and lost the lock then
   * can't overwrite the next holder's work.
   */
  readonly token: number;
  /** When the lease runs out unless it's renewed. Updated by `extend()`. */
  readonly expiresAt: Date;
  /**
   * Renews the lease for `ttl` (the acquisition's, by default) from now. Returns `false` when
   * the lock was released or someone else has acquired it since.
   */
  extend(ttl?: Duration): Promise<boolean>;
  /**
   * Releases the lock, so anyone may take it at once. Returns `false` when it was no longer
   * this holder's to release.
   */
  release(): Promise<boolean>;
}

/** What `run()` gives the function it runs under the lock. */
export interface LockContext {
  readonly name: string;
  /** The fencing token: see {@link Lock.token}. */
  readonly token: number;
  /**
   * Aborted when the lock is lost: a renewal found someone else holding it, or renewals failed
   * until the lease ran out. Stop writing then, or pass it to what you call.
   */
  readonly signal: AbortSignal;
}

/** Who holds a lock, or held it last. */
export interface LockInfo {
  readonly name: string;
  readonly owner: string;
  readonly token: number;
  readonly acquiredAt: Date;
  readonly expiresAt: Date;
  /** Whether the lease is still running: someone holds it now. */
  readonly held: boolean;
}

/** What `run()` returns: the function's value, or who held the lock instead. */
export type LockOutcome<T> =
  | { readonly acquired: true; readonly value: T }
  | {
      readonly acquired: false;
      /** Who held it when this caller gave up, or `null` if it was free again by then. */
      readonly holder: LockInfo | null;
    };

export interface ListLocksOptions {
  /** Only locks someone holds now (`true`), or only free ones (`false`). Defaults to both. */
  readonly held?: boolean | undefined;
  /** At most this many, by name. 1 to 1,000; defaults to 100. */
  readonly limit?: number | undefined;
}

/**
 * Distributed locks in Postgres: at most one holder per name across every process, with a lease
 * that frees the lock when its holder crashes.
 */
export interface Locks {
  /**
   * Runs `fn` while holding the lock, renewing the lease as it runs, and releases it afterwards,
   * also when `fn` throws. When someone else holds the lock (after waiting up to `wait`), `fn`
   * doesn't run.
   *
   * ```ts
   * const outcome = await gw.locks.run("reports.rebuild", () => rebuildReports());
   * if (!outcome.acquired) return Response.json({ running: true }, { status: 409 });
   * ```
   */
  run<T>(
    name: string,
    fn: (lock: LockContext) => T | Promise<T>,
    options?: AcquireOptions,
  ): Promise<LockOutcome<Awaited<T>>>;
  /**
   * Takes the lock, or returns `null` when someone else holds it (after waiting up to `wait`).
   * Nothing renews it: call `extend()` before `expiresAt`, and `release()` when done.
   */
  acquire(name: string, options?: AcquireOptions): Promise<Lock | null>;
  /** Who holds the lock, or held it last. `null` for a name never locked (or cleaned up). */
  get(name: string): Promise<LockInfo | null>;
  /** Locks by name, held ones or all. */
  list(options?: ListLocksOptions): Promise<LockInfo[]>;
  /**
   * Releases a lock whoever holds it, for an operator. The holder isn't told until its next
   * renewal fails, so it may still be writing: use fencing tokens where that matters.
   */
  forceRelease(name: string): Promise<boolean>;
  /**
   * Deletes the rows of locks that nobody has held for `olderThan` (default `"1d"`), and returns
   * how many. Tokens keep going up for a name that comes back. `createGroundwork` schedules this
   * every hour.
   */
  cleanup(options?: { readonly olderThan?: Duration | undefined }): Promise<number>;
}
