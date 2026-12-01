# Settings

Settings per scope, such as a guild, a user or a team: stored as JSON over defaults, checked against a schema, changed by merging patches, with every change passed to `onChange` and, if you want, recorded in the audit log.

```ts
import { z } from "zod";

const GuildSettings = z.object({
  prefix: z.string().min(1).max(5),
  modRoles: z.array(z.string()),
  welcome: z.object({ enabled: z.boolean(), channel: z.string().nullable() }),
});

export const guildSettings = gw.settings.define("guild", {
  schema: GuildSettings,
  defaults: { prefix: "!", modRoles: [], welcome: { enabled: false, channel: null } },
  cache: "30s",
});

const { prefix } = await guildSettings.get(guildId);
await guildSettings.patch(guildId, { welcome: { enabled: true } }, { actor: { type: "user", id: userId } });
```

Export the `settings` table from your schema (`const { settings } = groundworkTables()`) and generate its migration. On its own: `createSettings({ db, table: settings })` from `@vantedev/groundwork/settings`.

## Defining settings

`define(namespace, { defaults, schema, cache })` does no I/O, so define them at module scope. The namespace (letters, digits and `_ . : / -`) keeps one kind of settings apart from another in the table; each can be defined once per instance.

- **`defaults`**: what every scope starts with. Defaults aren't stored, so changing one applies to every scope that never set that field.
- **`schema`**: any [Standard Schema](https://standardschema.dev) (zod, valibot, arktype…). Every value `get()` returns and every change is checked against it, and its output type is the settings' type. Without one, the type comes from `defaults`.
- **`cache`**: keeps each process's copy for this long, so reading settings on every message doesn't query each time. A change made through the same instance shows at once, unless it was made in a transaction: that one shows once the copy expires after the commit, or at once if you call `invalidate(scope)` after committing. A change made by another process shows once the copy expires, or at once if you call `invalidate(scope)` when you hear of it (see `onChange`). Every read returns its own object, so changing what `get()` returned changes nothing else.

## Reading and changing

| Method | |
| --- | --- |
| `get(scope)` | The stored settings over the defaults, checked against the schema. |
| `record(scope)` | `{ value, version, updatedAt, updatedBy }`. `version` is 0 when nothing was ever stored. |
| `patch(scope, patch, options)` | Merges `patch` into the stored settings and returns the result. |
| `set(scope, value, options)` | Replaces the stored settings and returns the result. |
| `reset(scope, options)` | Clears the stored settings, so the defaults apply. It's a change like any other: the version goes up, and `onChange` hears of it. Returns whether anything was stored. |
| `invalidate(scope?)` | Drops this process's cached copy of one scope, or all of them. |

How a patch merges:

- A field left out stays as it is.
- A field set to a value replaces it. Nested objects merge the same way, field by field.
- Arrays are replaced whole, never merged: `{ modRoles: ["123"] }` makes the list exactly `["123"]`.
- `null` clears a field, so its default applies again. (`set` treats `null` the same way.) To store `null` itself as a value, make it the field's default.

The whole result is checked against the schema before anything is stored, so an invalid change throws `invalid_argument` and changes nothing.

Options for `patch`, `set` and `reset`:

- **`actor`**: who made the change, such as `{ type: "user", id: userId }`, for `onChange` and the audit log. Defaults to `{ type: "system" }`. `record().updatedBy` keeps it as `type:id`.
- **`tx`**: make the change in your transaction, so it only takes effect if the transaction commits. With the audit log (below), the entry is written in the same transaction. Without `tx`, the change is stored first and recorded right after: if recording fails, the call throws although the change was stored. The actor is checked before anything is stored, so the usual reason, an actor the audit log refuses, can't cause that.
- **`version`** (not for `reset`): only change the settings if they're still at this version from `record()`, or throw `conflict`. Use it for a dashboard form, so one admin's save doesn't overwrite what another saved after the form was opened.

Without `version`, two changes to one scope at the same moment are both kept: a change reads the settings, merges, and writes only if nobody wrote in between; if somebody did, it reads again and retries, up to ten times, then throws `conflict`.

## Settings the schema no longer accepts

If you tighten the schema, stored settings may stop matching it. `get()` then throws `invalid_config` instead of returning them, so the bot doesn't run on settings its code doesn't expect. A `patch` that makes them valid again, or a `reset`, fixes it.

## Changes and the audit log

`onChange(change)` gets every change: `type` (`"update"` or `"reset"`), `namespace`, `scope`, `before` and `after` (defaults included), `version`, `actor` and `tx`. It runs after the change, in its transaction when it had one. Use it to tell your other processes to drop their cached copy:

```ts
const gw = createGroundwork({
  db,
  tables,
  secret,
  settings: { onChange: (change) => redis.publish("settings", `${change.namespace}:${change.scope}`) },
});
```

With `createGroundwork`, changes are also recorded in the audit log once you declare the actions:

```ts
audit: { actions: ["settings.update", "settings.reset", /* your own */] },
```

Each entry has the actor, the entity `{ type: "settings", id: "guild:<scope>" }` and the fields that changed. Leave out `"settings.reset"` to record resets as `settings.update`. If you list `audit.entityTypes`, include `"settings"`. Declaring the actions without passing the `auditLog` table is an `invalid_config` error when you first use `gw.settings`. Using `createSettings` on its own, record them with `settingsAuditEvent`:

```ts
import { createSettings, settingsAuditEvent } from "@vantedev/groundwork/settings";

createSettings({ db, table, onChange: (change) => audit.record(settingsAuditEvent(change), { tx: change.tx }) });
```

## Limits

Scopes are up to 500 characters, stored as you give them. One containing `\u0000` or a lone surrogate is refused. Settings are stored as JSON, so use strings, numbers, booleans, arrays and plain objects: dates become ISO strings, `undefined` fields are dropped, and text Postgres's `jsonb` can't hold (a NUL, a lone surrogate) is stored with U+FFFD in its place.
