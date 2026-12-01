# @vantedev/groundwork/bursts

`@vantedev/groundwork/bursts`: burst detection, such as raids. A detector trips when enough
different members hit a scope within a window, tells exactly one caller it tripped, and stays
tripped while the burst goes on.

```ts
import { createBursts } from "@vantedev/groundwork/bursts";

const bursts = createBursts({ db, table: burstsTable });
const joins = bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
const raid = await joins.hit(guildId, memberId);
if (raid.trippedNow) await alertModerators(guildId, raid.members);
```

## Interfaces

### BurstDetector

#### Properties

##### name

> `readonly` **name**: `string`

##### threshold

> `readonly` **threshold**: `number`

#### Methods

##### hit()

> **hit**(`scope`, `member`): `Promise`\<[`BurstHit`](#bursthit)\>

Records that `member` hit `scope` now and returns the scope's state after it.

###### Parameters

###### scope

`string`

###### member

`string`

###### Returns

`Promise`\<[`BurstHit`](#bursthit)\>

##### reset()

> **reset**(`scope`): `Promise`\<`number`\>

Forgets the scope's hits and ends its tripped state. Returns how many rows went.

###### Parameters

###### scope

`string`

###### Returns

`Promise`\<`number`\>

##### status()

> **status**(`scope`): `Promise`\<[`BurstStatus`](#burststatus)\>

The scope's state, without a hit.

###### Parameters

###### scope

`string`

###### Returns

`Promise`\<[`BurstStatus`](#burststatus)\>

***

### BurstDetectorOptions

#### Properties

##### hold?

> `readonly` `optional` **hold?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long the detector stays tripped after the last hit that kept the count at the
threshold, such as `"5m"`. Defaults to `window`.

##### maxMembers?

> `readonly` `optional` **maxMembers?**: `number`

How many members a tripped detector returns, newest first. 1 to 1,000; defaults to 100.

##### name

> `readonly` **name**: `string`

Letters, digits and `_ . : / -`, up to 128 characters, such as `"raid.joins"`.

##### threshold

> `readonly` **threshold**: `number`

How many different members within `window` trip the detector. 2 to 100,000.

##### window

> `readonly` **window**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How recent a hit must be to count, such as `"10s"`.

***

### BurstHit

A scope's state.

#### Extends

- [`BurstStatus`](#burststatus)

#### Properties

##### count

> `readonly` **count**: `number`

Different members that hit the scope within the window.

###### Inherited from

[`BurstStatus`](#burststatus).[`count`](#count-1)

##### members

> `readonly` **members**: `string`[]

While tripped: the window's members, newest first, up to `maxMembers`. Otherwise empty.

###### Inherited from

[`BurstStatus`](#burststatus).[`members`](#members-1)

##### tripped

> `readonly` **tripped**: `boolean`

Whether the detector is tripped for the scope.

###### Inherited from

[`BurstStatus`](#burststatus).[`tripped`](#tripped-1)

##### trippedNow

> `readonly` **trippedNow**: `boolean`

Whether this hit tripped the detector. Exactly one hit gets `true` per trip, even across
processes, so it's the one to raise the alarm.

##### until

> `readonly` **until**: `Date` \| `null`

When the tripped state ends unless the burst goes on, or `null` when it isn't tripped.

###### Inherited from

[`BurstStatus`](#burststatus).[`until`](#until-1)

***

### Bursts

#### Methods

##### cleanup()

> **cleanup**(): `Promise`\<`number`\>

Deletes hits past their window and trips past their hold, in batches. Returns how many.

###### Returns

`Promise`\<`number`\>

##### detector()

> **detector**(`options`): [`BurstDetector`](#burstdetector)

Defines a detector. It does no I/O, so define them at module scope.

###### Parameters

###### options

[`BurstDetectorOptions`](#burstdetectoroptions)

###### Returns

[`BurstDetector`](#burstdetector)

***

### BurstsOptions

#### Properties

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

Time source. Defaults to the database's `now()`.

##### db

> `readonly` **db**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

##### table

> `readonly` **table**: [`BurstsTable`](schema.md#burststable)

The `bursts` table from `groundworkTables()`.

***

### BurstStatus

A scope's state.

#### Extended by

- [`BurstHit`](#bursthit)

#### Properties

##### count

> `readonly` **count**: `number`

Different members that hit the scope within the window.

##### members

> `readonly` **members**: `string`[]

While tripped: the window's members, newest first, up to `maxMembers`. Otherwise empty.

##### tripped

> `readonly` **tripped**: `boolean`

Whether the detector is tripped for the scope.

##### until

> `readonly` **until**: `Date` \| `null`

When the tripped state ends unless the burst goes on, or `null` when it isn't tripped.

## Functions

### createBursts()

> **createBursts**(`options`): [`Bursts`](#bursts)

Burst detection: trips when `threshold` different members hit a scope within `window`, such as
ten accounts joining a guild within ten seconds, and stays tripped for `hold` after the burst.

```ts
const joins = bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
const raid = await joins.hit(guildId, memberId);
if (raid.trippedNow) await alertModerators(guildId, raid.members);
if (raid.tripped) await quarantine(memberId);
```

#### Parameters

##### options

[`BurstsOptions`](#burstsoptions)

#### Returns

[`Bursts`](#bursts)
