/**
 * `@vantedev/groundwork/bursts`: burst detection, such as raids. A detector trips when enough
 * different members hit a scope within a window, tells exactly one caller it tripped, and stays
 * tripped while the burst goes on.
 *
 * ```ts
 * import { createBursts } from "@vantedev/groundwork/bursts";
 *
 * const bursts = createBursts({ db, table: burstsTable });
 * const joins = bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
 * const raid = await joins.hit(guildId, memberId);
 * if (raid.trippedNow) await alertModerators(guildId, raid.members);
 * ```
 *
 * @module @vantedev/groundwork/bursts
 */
export { createBursts } from "./bursts.ts";
export type {
  BurstDetector,
  BurstDetectorOptions,
  BurstHit,
  BurstStatus,
  Bursts,
  BurstsOptions,
} from "./types.ts";
