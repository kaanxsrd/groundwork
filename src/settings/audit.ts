import { diff } from "../audit/diff.ts";
import type { AuditEvent } from "../audit/types.ts";
import type { SettingsChange } from "./types.ts";

/** The audit actions settings changes are recorded as. */
export const SETTINGS_AUDIT_ACTIONS = ["settings.update", "settings.reset"] as const;
export type SettingsAuditAction = (typeof SETTINGS_AUDIT_ACTIONS)[number];

/**
 * An audit entry for a settings change: the actor, `settings.update` or `settings.reset`, the
 * entity `{ type: "settings", id: "<namespace>:<scope>" }`, and the fields that changed. Wire it
 * yourself when you don't use `createGroundwork`:
 *
 * ```ts
 * createSettings({ db, table, onChange: (change) => audit.record(settingsAuditEvent(change), { tx: change.tx }) });
 * ```
 */
export function settingsAuditEvent(
  change: SettingsChange,
): AuditEvent<SettingsAuditAction, "settings"> {
  return {
    actor: change.actor,
    action: change.type === "reset" ? "settings.reset" : "settings.update",
    entity: { type: "settings", id: `${change.namespace}:${change.scope}` },
    summary:
      change.type === "reset"
        ? `Reset the ${change.namespace} settings of ${change.scope} to their defaults`
        : `Changed the ${change.namespace} settings of ${change.scope}`,
    changes: diff(
      change.before as Record<string, unknown>,
      change.after as Record<string, unknown>,
    ),
  };
}
