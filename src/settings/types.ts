import type { AuditActor } from "../audit/types.ts";
import type { Clock } from "../internal/clock.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { StandardSchemaV1 } from "../internal/standard-schema.ts";
import type { SettingsTable } from "../schema/settings.ts";

/**
 * A change to settings: each field may be left out (unchanged), set, or `null` to clear it so
 * its default applies again. Nested objects are merged the same way; arrays are replaced.
 */
export type SettingsPatch<T> = {
  readonly [K in keyof T]?:
    | (T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? SettingsPatch<T[K]> : T[K])
    | null;
};

/** Passed to `onChange` after every change. */
export interface SettingsChange {
  readonly type: "update" | "reset";
  readonly namespace: string;
  readonly scope: string;
  /** The settings before the change, defaults included. */
  readonly before: unknown;
  /** The settings after it, defaults included. */
  readonly after: unknown;
  /** The settings' version after the change. A reset counts as a change. */
  readonly version: number;
  readonly actor: AuditActor;
  /** The transaction the change ran in, if any. Record related writes in it. */
  readonly tx?: GroundworkDatabase | undefined;
}

export interface SettingsOptions {
  readonly db: GroundworkDatabase;
  /** The `settings` table from `groundworkTables()`. */
  readonly table: SettingsTable;
  /** Time source. Defaults to the database's `now()`. */
  readonly clock?: Clock | undefined;
  /**
   * Called after every change, in its transaction when it had one: to record it, or to tell
   * other processes to drop their cached copy (over Redis, say).
   */
  readonly onChange?: ((change: SettingsChange) => void | Promise<void>) | undefined;
}

export interface SettingsDefinition<T> {
  /** What every scope starts with. Not stored, so changing a default applies to every scope that never set that field. */
  readonly defaults: T;
  /**
   * Keep each process's copy for this long, such as `"30s"`, so reading settings on every message
   * doesn't query each time. Changes made in the same process show at once; call `invalidate()`
   * when another process changes them. Defaults to no cache.
   */
  readonly cache?: Duration | undefined;
}

export interface SettingsWriteOptions {
  /** Who made the change, for `onChange` and the audit log. Defaults to the system. */
  readonly actor?: AuditActor | undefined;
  /** Change inside this transaction: it only takes effect if the transaction commits. */
  readonly tx?: GroundworkDatabase | undefined;
  /**
   * Only change it if it's still at this version (from `record()`), or throw `conflict`. Without
   * it, a change made at the same moment by someone else is merged with, not lost.
   */
  readonly version?: number | undefined;
}

export interface SettingsRecord<T> {
  /** The settings, defaults included. */
  readonly value: T;
  /** 0 when nothing was ever stored. */
  readonly version: number;
  readonly updatedAt: Date | null;
  /** The last change's actor, as `type:id`, or `null`. */
  readonly updatedBy: string | null;
}

export interface SettingsHandle<T> {
  readonly namespace: string;
  /** The scope's settings: what was stored, over the defaults, checked against the schema. */
  get(scope: string, options?: { readonly tx?: GroundworkDatabase | undefined }): Promise<T>;
  /** The settings with their version and last change. */
  record(
    scope: string,
    options?: { readonly tx?: GroundworkDatabase | undefined },
  ): Promise<SettingsRecord<T>>;
  /** Merges `patch` into the stored settings and returns the result. See {@link SettingsPatch}. */
  patch(scope: string, patch: SettingsPatch<T>, options?: SettingsWriteOptions): Promise<T>;
  /** Replaces the stored settings with `value` and returns the result. */
  set(scope: string, value: T, options?: SettingsWriteOptions): Promise<T>;
  /**
   * Clears the stored settings, so the defaults apply, and counts as a change: the version goes up.
   * Returns whether anything was stored.
   */
  reset(scope: string, options?: Omit<SettingsWriteOptions, "version">): Promise<boolean>;
  /** Drops this process's cached copy of one scope, or of all of them. */
  invalidate(scope?: string): void;
}

export interface Settings {
  /**
   * Defines a settings namespace whose values a Standard Schema (zod, valibot, arktype…) checks.
   * It does no I/O, so define them at module scope.
   */
  define<TSchema extends StandardSchemaV1>(
    namespace: string,
    definition: SettingsDefinition<StandardSchemaV1.InferOutput<TSchema>> & {
      readonly schema: TSchema;
    },
  ): SettingsHandle<StandardSchemaV1.InferOutput<TSchema>>;
  /** Defines a settings namespace typed by its defaults. */
  define<T extends object>(namespace: string, definition: SettingsDefinition<T>): SettingsHandle<T>;
}
