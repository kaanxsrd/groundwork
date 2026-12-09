# @vantedev/groundwork/counters

`@vantedev/groundwork/counters`: counters per subject in time buckets (hour, day, week, month
or all time, in a time zone), with series for charts and leaderboards, in your Postgres.

```ts
import { createCounters } from "@vantedev/groundwork/counters";

const counters = createCounters({ db, table: counters });
const earned = counters.counter({ name: "economy.earned", period: "week", timezone: "Europe/Istanbul" });
await earned.add(`guild:${guildId}:user:${userId}`, 250);
const board = await earned.top({ prefix: `guild:${guildId}:`, limit: 10 });
```

## Interfaces

### Counter

#### Properties

##### name

> `readonly` **name**: `string`

##### period

> `readonly` **period**: [`CounterPeriod`](#counterperiod-1)

##### timezone

> `readonly` **timezone**: `string`

#### Methods

##### add()

> **add**(`subject`, `amount?`, `options?`): `Promise`\<`number`\>

Adds `amount` (default 1, may be negative) to `subject`'s current bucket, atomically, and
returns the bucket's new total: `await dailyLoss.add(userId, lost) > cap` checks a cap in the
same statement that counts.

###### Parameters

###### subject

`string`

###### amount?

`number`

###### options?

[`CounterWriteOptions`](#counterwriteoptions)

###### Returns

`Promise`\<`number`\>

##### consume()

> **consume**(`subject`, `options`): `Promise`\<[`QuotaResult`](#quotaresult)\>

Adds `amount` to `subject`'s current bucket only if the total stays within `limit`, for a
quota such as 100 generations a month on the free plan. Calls at the same moment never take
the total past the limit. A denied call counts nothing. Give a use back with
`add(subject, -amount)`, if the work it paid for failed.

###### Parameters

###### subject

`string`

###### options

[`QuotaOptions`](#quotaoptions)

###### Returns

`Promise`\<[`QuotaResult`](#quotaresult)\>

##### get()

> **get**(`subject`, `options?`): `Promise`\<`number`\>

The current bucket's total for `subject` (or the bucket `at` falls in). 0 if nothing was added.

###### Parameters

###### subject

`string`

###### options?

###### at?

`Date`

###### Returns

`Promise`\<`number`\>

##### reset()

> **reset**(`subject`, `options?`): `Promise`\<`number`\>

Deletes every bucket of `subject` in this counter. Returns how many there were.

###### Parameters

###### subject

`string`

###### options?

###### tx?

[`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

###### Returns

`Promise`\<`number`\>

##### series()

> **series**(`subject`, `range`): `Promise`\<[`CounterPoint`](#counterpoint)[]\>

One point per bucket in the range, oldest first, with 0 for buckets nothing was added to:
ready for a chart. `from` is required; at most 1,000 buckets.

###### Parameters

###### subject

`string`

###### range

[`CounterRange`](#counterrange) & `object`

###### Returns

`Promise`\<[`CounterPoint`](#counterpoint)[]\>

##### top()

> **top**(`options?`): `Promise`\<[`CounterRank`](#counterrank)[]\>

A leaderboard: subjects by their sum over the range, highest first (ties by subject).
`prefix` keeps subjects that start with it, such as `"guild:1:"`.

###### Parameters

###### options?

[`CounterRange`](#counterrange) & `object`

###### Returns

`Promise`\<[`CounterRank`](#counterrank)[]\>

##### total()

> **total**(`subject`, `range?`): `Promise`\<`number`\>

The sum over the range's buckets, or over every bucket kept if there's no range.

###### Parameters

###### subject

`string`

###### range?

[`CounterRange`](#counterrange)

###### Returns

`Promise`\<`number`\>

##### usage()

> **usage**(`subject`, `options`): `Promise`\<[`QuotaUsage`](#quotausage)\>

Where `subject` stands against `limit` in the current bucket, without counting anything.

###### Parameters

###### subject

`string`

###### options

###### limit

`number`

###### Returns

`Promise`\<[`QuotaUsage`](#quotausage)\>

***

### CounterOptions

#### Properties

##### keep?

> `readonly` `optional` **keep?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long to keep a bucket after it ends; `prune()` deletes it then. Defaults to forever.
Not for `"all"`.

##### name

> `readonly` **name**: `string`

Letters, digits and `_ . : / -`, up to 128 characters, such as `economy.earned`.

##### period

> `readonly` **period**: [`CounterPeriod`](#counterperiod-1)

##### timezone?

> `readonly` `optional` **timezone?**: `string`

The IANA time zone buckets start in, such as `"Europe/Istanbul"`. Defaults to `"UTC"`.

***

### CounterPoint

#### Properties

##### start

> `readonly` **start**: `Date`

When the bucket starts.

##### value

> `readonly` **value**: `number`

***

### CounterRange

Buckets from the one `from` falls in to the one `to` falls in, both included.

#### Properties

##### from?

> `readonly` `optional` **from?**: `Date`

##### to?

> `readonly` `optional` **to?**: `Date`

Defaults to now.

***

### CounterRank

#### Properties

##### subject

> `readonly` **subject**: `string`

##### value

> `readonly` **value**: `number`

***

### Counters

#### Methods

##### counter()

> **counter**(`options`): [`Counter`](#counter)

Defines a counter. It does no I/O, so define them at module scope.

###### Parameters

###### options

[`CounterOptions`](#counteroptions)

###### Returns

[`Counter`](#counter)

##### prune()

> **prune**(): `Promise`\<`number`\>

Deletes buckets past their counter's `keep`, in batches. Returns how many it deleted.

###### Returns

`Promise`\<`number`\>

***

### CountersOptions

#### Properties

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

Time source. Defaults to the database's `now()`. Inject one in tests.

##### db

> `readonly` **db**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

##### table

> `readonly` **table**: [`CountersTable`](schema.md#counterstable)

The `counters` table from `groundworkTables()`.

***

### CounterWriteOptions

#### Properties

##### at?

> `readonly` `optional` **at?**: `Date`

Count it in the bucket this time falls in, instead of now's.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Write inside this transaction: it only counts if the transaction commits.

***

### QuotaOptions

#### Properties

##### amount?

> `readonly` `optional` **amount?**: `number`

How much this use counts. Defaults to 1; must be more than 0.

##### limit

> `readonly` **limit**: `number`

The most the current bucket may hold, such as the subject's plan allows. 0 or more.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Count it inside this transaction: it only counts if the transaction commits.

***

### QuotaResult

A subject's use of a quota in the current bucket.

#### Extends

- [`QuotaUsage`](#quotausage)

#### Properties

##### allowed

> `readonly` **allowed**: `boolean`

Whether it was counted: `false` when it would have taken the total past `limit`.

##### limit

> `readonly` **limit**: `number`

###### Inherited from

[`QuotaUsage`](#quotausage).[`limit`](#limit-2)

##### remaining

> `readonly` **remaining**: `number`

`limit - used`, never below 0.

###### Inherited from

[`QuotaUsage`](#quotausage).[`remaining`](#remaining-1)

##### resetsAt

> `readonly` **resetsAt**: `Date` \| `null`

When the bucket ends and the count starts again. `null` for `period: "all"`.

###### Inherited from

[`QuotaUsage`](#quotausage).[`resetsAt`](#resetsat-1)

##### used

> `readonly` **used**: `number`

The bucket's total: after this use when it was allowed, as it stands when it wasn't.

###### Inherited from

[`QuotaUsage`](#quotausage).[`used`](#used-1)

***

### QuotaUsage

A subject's use of a quota in the current bucket.

#### Extended by

- [`QuotaResult`](#quotaresult)

#### Properties

##### limit

> `readonly` **limit**: `number`

##### remaining

> `readonly` **remaining**: `number`

`limit - used`, never below 0.

##### resetsAt

> `readonly` **resetsAt**: `Date` \| `null`

When the bucket ends and the count starts again. `null` for `period: "all"`.

##### used

> `readonly` **used**: `number`

The bucket's total: after this use when it was allowed, as it stands when it wasn't.

## Type Aliases

### CounterPeriod

> **CounterPeriod** = `"hour"` \| `"day"` \| `"week"` \| `"month"` \| `"all"`

How a counter splits time: one total per hour, day, week (from Monday) or month in its time
zone, or `"all"` for a single all-time total.

## Functions

### createCounters()

> **createCounters**(`options`): [`Counters`](#counters)

Counters per subject in time buckets, in your Postgres: activity per day, money earned per
week, a leaderboard for the month.

```ts
const earned = counters.counter({ name: "economy.earned", period: "day", timezone: "Europe/Istanbul", keep: "100d" });
await earned.add(`guild:${guildId}:user:${userId}`, 250);
const board = await earned.top({ prefix: `guild:${guildId}:`, from: weekAgo, limit: 10 });
```

#### Parameters

##### options

[`CountersOptions`](#countersoptions)

#### Returns

[`Counters`](#counters)
