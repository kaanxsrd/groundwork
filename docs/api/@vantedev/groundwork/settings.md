# @vantedev/groundwork/settings

`@vantedev/groundwork/settings`: settings per scope (a guild, a user, a team), stored as JSON
over defaults, checked against a schema, changed by merging patches, with every change passed
to `onChange` for the audit log or cache invalidation.

```ts
import { createSettings } from "@vantedev/groundwork/settings";

const settings = createSettings({ db, table: settingsTable });
export const guildSettings = settings.define("guild", { defaults: { prefix: "!", welcome: { enabled: false } } });
await guildSettings.patch(guildId, { welcome: { enabled: true } });
```

## Interfaces

### Settings

#### Methods

##### define()

###### Call Signature

> **define**\<`TSchema`\>(`namespace`, `definition`): [`SettingsHandle`](#settingshandle)\<[`InferOutput`](jobs/namespaces/StandardSchemaV1.md#inferoutput)\<`TSchema`\>\>

Defines a settings namespace whose values a Standard Schema (zod, valibot, arktype…) checks.
It does no I/O, so define them at module scope.

###### Type Parameters

###### TSchema

`TSchema` *extends* [`StandardSchemaV1`](jobs/README.md#standardschemav1)\<`unknown`, `unknown`\>

###### Parameters

###### namespace

`string`

###### definition

[`SettingsDefinition`](#settingsdefinition)\<[`InferOutput`](jobs/namespaces/StandardSchemaV1.md#inferoutput)\<`TSchema`\>\> & `object`

###### Returns

[`SettingsHandle`](#settingshandle)\<[`InferOutput`](jobs/namespaces/StandardSchemaV1.md#inferoutput)\<`TSchema`\>\>

###### Call Signature

> **define**\<`T`\>(`namespace`, `definition`): [`SettingsHandle`](#settingshandle)\<`T`\>

Defines a settings namespace typed by its defaults.

###### Type Parameters

###### T

`T` *extends* `object`

###### Parameters

###### namespace

`string`

###### definition

[`SettingsDefinition`](#settingsdefinition)\<`T`\>

###### Returns

[`SettingsHandle`](#settingshandle)\<`T`\>

***

### SettingsChange

Passed to `onChange` after every change.

#### Properties

##### actor

> `readonly` **actor**: [`AuditActor`](audit.md#auditactor)

##### after

> `readonly` **after**: `unknown`

The settings after it, defaults included.

##### before

> `readonly` **before**: `unknown`

The settings before the change, defaults included.

##### namespace

> `readonly` **namespace**: `string`

##### scope

> `readonly` **scope**: `string`

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

The transaction the change ran in, if any. Record related writes in it.

##### type

> `readonly` **type**: `"reset"` \| `"update"`

##### version

> `readonly` **version**: `number`

The settings' version after the change. A reset counts as a change.

***

### SettingsDefinition

#### Type Parameters

##### T

`T`

#### Properties

##### cache?

> `readonly` `optional` **cache?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

Keep each process's copy for this long, such as `"30s"`, so reading settings on every message
doesn't query each time. Changes made in the same process show at once; call `invalidate()`
when another process changes them. Defaults to no cache.

##### defaults

> `readonly` **defaults**: `T`

What every scope starts with. Not stored, so changing a default applies to every scope that never set that field.

***

### SettingsHandle

#### Type Parameters

##### T

`T`

#### Properties

##### namespace

> `readonly` **namespace**: `string`

#### Methods

##### get()

> **get**(`scope`, `options?`): `Promise`\<`T`\>

The scope's settings: what was stored, over the defaults, checked against the schema.

###### Parameters

###### scope

`string`

###### options?

###### tx?

[`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

###### Returns

`Promise`\<`T`\>

##### invalidate()

> **invalidate**(`scope?`): `void`

Drops this process's cached copy of one scope, or of all of them.

###### Parameters

###### scope?

`string`

###### Returns

`void`

##### patch()

> **patch**(`scope`, `patch`, `options?`): `Promise`\<`T`\>

Merges `patch` into the stored settings and returns the result. See [SettingsPatch](#settingspatch).

###### Parameters

###### scope

`string`

###### patch

[`SettingsPatch`](#settingspatch)\<`T`\>

###### options?

[`SettingsWriteOptions`](#settingswriteoptions)

###### Returns

`Promise`\<`T`\>

##### record()

> **record**(`scope`, `options?`): `Promise`\<[`SettingsRecord`](#settingsrecord)\<`T`\>\>

The settings with their version and last change.

###### Parameters

###### scope

`string`

###### options?

###### tx?

[`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

###### Returns

`Promise`\<[`SettingsRecord`](#settingsrecord)\<`T`\>\>

##### reset()

> **reset**(`scope`, `options?`): `Promise`\<`boolean`\>

Clears the stored settings, so the defaults apply, and counts as a change: the version goes up.
Returns whether anything was stored.

###### Parameters

###### scope

`string`

###### options?

`Omit`\<[`SettingsWriteOptions`](#settingswriteoptions), `"version"`\>

###### Returns

`Promise`\<`boolean`\>

##### set()

> **set**(`scope`, `value`, `options?`): `Promise`\<`T`\>

Replaces the stored settings with `value` and returns the result.

###### Parameters

###### scope

`string`

###### value

`T`

###### options?

[`SettingsWriteOptions`](#settingswriteoptions)

###### Returns

`Promise`\<`T`\>

***

### SettingsOptions

#### Properties

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

Time source. Defaults to the database's `now()`.

##### db

> `readonly` **db**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

##### onChange?

> `readonly` `optional` **onChange?**: (`change`) => `void` \| `Promise`\<`void`\>

Called after every change, in its transaction when it had one: to record it, or to tell
other processes to drop their cached copy (over Redis, say).

###### Parameters

###### change

[`SettingsChange`](#settingschange)

###### Returns

`void` \| `Promise`\<`void`\>

##### table

> `readonly` **table**: [`SettingsTable`](schema.md#settingstable)

The `settings` table from `groundworkTables()`.

***

### SettingsRecord

#### Type Parameters

##### T

`T`

#### Properties

##### updatedAt

> `readonly` **updatedAt**: `Date` \| `null`

##### updatedBy

> `readonly` **updatedBy**: `string` \| `null`

The last change's actor, as `type:id`, or `null`.

##### value

> `readonly` **value**: `T`

The settings, defaults included.

##### version

> `readonly` **version**: `number`

0 when nothing was ever stored.

***

### SettingsWriteOptions

#### Properties

##### actor?

> `readonly` `optional` **actor?**: [`AuditActor`](audit.md#auditactor)

Who made the change, for `onChange` and the audit log. Defaults to the system.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Change inside this transaction: it only takes effect if the transaction commits.

##### version?

> `readonly` `optional` **version?**: `number`

Only change it if it's still at this version (from `record()`), or throw `conflict`. Without
it, a change made at the same moment by someone else is merged with, not lost.

## Type Aliases

### SettingsAuditAction

> **SettingsAuditAction** = *typeof* [`SETTINGS_AUDIT_ACTIONS`](#settings_audit_actions)\[`number`\]

***

### SettingsPatch

> **SettingsPatch**\<`T`\> = \{ readonly \[K in keyof T\]?: (T\[K\] extends readonly unknown\[\] ? T\[K\] : T\[K\] extends object ? SettingsPatch\<T\[K\]\> : T\[K\]) \| null \}

A change to settings: each field may be left out (unchanged), set, or `null` to clear it so
its default applies again. Nested objects are merged the same way; arrays are replaced.

#### Type Parameters

##### T

`T`

## Variables

### SETTINGS\_AUDIT\_ACTIONS

> `const` **SETTINGS\_AUDIT\_ACTIONS**: readonly \[`"settings.update"`, `"settings.reset"`\]

The audit actions settings changes are recorded as.

## Functions

### createSettings()

> **createSettings**(`options`): [`Settings`](#settings)

Settings per scope (a guild, a user), stored as JSON over defaults, checked against a schema,
changed by merging patches.

```ts
const guildSettings = settings.define("guild", { schema: GuildSettings, defaults: { prefix: "!", modRoles: [] } });
await guildSettings.patch(guildId, { prefix: "?" }, { actor: { type: "user", id: userId } });
const { prefix } = await guildSettings.get(guildId);
```

#### Parameters

##### options

[`SettingsOptions`](#settingsoptions)

#### Returns

[`Settings`](#settings)

***

### settingsAuditEvent()

> **settingsAuditEvent**(`change`): [`AuditEvent`](audit.md#auditevent)\<`"settings.update"` \| `"settings.reset"`, `"settings"`\>

An audit entry for a settings change: the actor, `settings.update` or `settings.reset`, the
entity `{ type: "settings", id: "<namespace>:<scope>" }`, and the fields that changed. Wire it
yourself when you don't use `createGroundwork`:

```ts
createSettings({ db, table, onChange: (change) => audit.record(settingsAuditEvent(change), { tx: change.tx }) });
```

#### Parameters

##### change

[`SettingsChange`](#settingschange)

#### Returns

[`AuditEvent`](audit.md#auditevent)\<`"settings.update"` \| `"settings.reset"`, `"settings"`\>
