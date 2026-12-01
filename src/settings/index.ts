/**
 * `@vantedev/groundwork/settings`: settings per scope (a guild, a user, a team), stored as JSON
 * over defaults, checked against a schema, changed by merging patches, with every change passed
 * to `onChange` for the audit log or cache invalidation.
 *
 * ```ts
 * import { createSettings } from "@vantedev/groundwork/settings";
 *
 * const settings = createSettings({ db, table: settingsTable });
 * export const guildSettings = settings.define("guild", { defaults: { prefix: "!", welcome: { enabled: false } } });
 * await guildSettings.patch(guildId, { welcome: { enabled: true } });
 * ```
 *
 * @module @vantedev/groundwork/settings
 */
export { SETTINGS_AUDIT_ACTIONS, type SettingsAuditAction, settingsAuditEvent } from "./audit.ts";
export { createSettings } from "./settings.ts";
export type {
  Settings,
  SettingsChange,
  SettingsDefinition,
  SettingsHandle,
  SettingsOptions,
  SettingsPatch,
  SettingsRecord,
  SettingsWriteOptions,
} from "./types.ts";
