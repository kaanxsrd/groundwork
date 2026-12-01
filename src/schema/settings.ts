import { integer, jsonb, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { TableFactory } from "./factory.ts";

/**
 * One row per settings namespace and scope: a guild's settings, a user's preferences.
 *
 * - `namespace`: the settings' name, such as `guild`.
 * - `scope`: whose settings these are (a guild id). Stored as is.
 * - `value`: what was set, as JSON. Defaults aren't stored, so a new default applies to every
 *   scope that never set that field.
 * - `version`: goes up by one on every change. Writes compare it, so two changes at once can't
 *   lose one of them.
 * - `updated_by`: the actor of the last change, as `type:id`, or `null`.
 */
export function buildSettingsTable<TSchema extends string | undefined>(
  factory: TableFactory<TSchema>,
) {
  const tableName = factory.name("settings");
  const primary = factory.name("settings_pkey");
  return factory.table(
    tableName,
    {
      namespace: text("namespace").notNull(),
      scope: text("scope").notNull(),
      value: jsonb("value").$type<unknown>().notNull(),
      version: integer("version").notNull().default(1),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
      updatedBy: text("updated_by"),
    },
    (t) => [primaryKey({ name: primary, columns: [t.namespace, t.scope] })],
  );
}

/** The settings table, as returned by `groundworkTables()`. */
export type SettingsTable<TSchema extends string | undefined = string | undefined> = ReturnType<
  typeof buildSettingsTable<TSchema>
>;

/** Column names the settings' SQL relies on. */
export const SETTINGS_COLUMNS = [
  "namespace",
  "scope",
  "value",
  "version",
  "updated_at",
  "updated_by",
] as const;
