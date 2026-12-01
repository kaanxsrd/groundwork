import type { Clock } from "../internal/clock.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { BurstsTable } from "../schema/bursts.ts";

export interface BurstsOptions {
  readonly db: GroundworkDatabase;
  /** The `bursts` table from `groundworkTables()`. */
  readonly table: BurstsTable;
  /** Time source. Defaults to the database's `now()`. */
  readonly clock?: Clock | undefined;
}

export interface BurstDetectorOptions {
  /** Letters, digits and `_ . : / -`, up to 128 characters, such as `"raid.joins"`. */
  readonly name: string;
  /** How many different members within `window` trip the detector. 2 to 100,000. */
  readonly threshold: number;
  /** How recent a hit must be to count, such as `"10s"`. */
  readonly window: Duration;
  /**
   * How long the detector stays tripped after the last hit that kept the count at the
   * threshold, such as `"5m"`. Defaults to `window`.
   */
  readonly hold?: Duration | undefined;
  /** How many members a tripped detector returns, newest first. 1 to 1,000; defaults to 100. */
  readonly maxMembers?: number | undefined;
}

/** A scope's state. */
export interface BurstStatus {
  /** Different members that hit the scope within the window. */
  readonly count: number;
  /** Whether the detector is tripped for the scope. */
  readonly tripped: boolean;
  /** When the tripped state ends unless the burst goes on, or `null` when it isn't tripped. */
  readonly until: Date | null;
  /** While tripped: the window's members, newest first, up to `maxMembers`. Otherwise empty. */
  readonly members: string[];
}

export interface BurstHit extends BurstStatus {
  /**
   * Whether this hit tripped the detector. Exactly one hit gets `true` per trip, even across
   * processes, so it's the one to raise the alarm.
   */
  readonly trippedNow: boolean;
}

export interface BurstDetector {
  readonly name: string;
  readonly threshold: number;
  /** Records that `member` hit `scope` now and returns the scope's state after it. */
  hit(scope: string, member: string): Promise<BurstHit>;
  /** The scope's state, without a hit. */
  status(scope: string): Promise<BurstStatus>;
  /** Forgets the scope's hits and ends its tripped state. Returns how many rows went. */
  reset(scope: string): Promise<number>;
}

export interface Bursts {
  /** Defines a detector. It does no I/O, so define them at module scope. */
  detector(options: BurstDetectorOptions): BurstDetector;
  /** Deletes hits past their window and trips past their hold, in batches. Returns how many. */
  cleanup(): Promise<number>;
}
