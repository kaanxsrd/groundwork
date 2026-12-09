# @vantedev/groundwork/locks

`@vantedev/groundwork/locks`: distributed locks in Postgres. At most one holder per name across
every process, a lease that frees the lock when its holder crashes, and a fencing token that
goes up with each acquisition.

```ts
import { createLocks } from "@vantedev/groundwork/locks";

const locks = createLocks({ db, table: locksTable });
const outcome = await locks.run("reports.rebuild", async ({ signal }) => rebuild({ signal }));
if (!outcome.acquired) console.log("already running on", outcome.holder?.owner);
```

## Interfaces

### AcquireOptions

#### Properties

##### owner?

> `readonly` `optional` **owner?**: `string`

Who holds it, as `get()` and the CLI show it. Defaults to the `owner` of `createLocks`.

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

Stops waiting for the lock. An aborted wait acquires nothing.

##### ttl?

> `readonly` `optional` **ttl?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long the lock is held without a renewal: if the holder crashes, anyone may take it this
long after its last renewal. `run()` renews it while the function runs. At least `"1s"`;
defaults to `"30s"`.

##### wait?

> `readonly` `optional` **wait?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long to wait for a lock someone else holds, such as `"10s"`. Defaults to not waiting:
`acquire()` returns `null` and `run()` returns `{ acquired: false }` at once.

***

### ListLocksOptions

#### Properties

##### held?

> `readonly` `optional` **held?**: `boolean`

Only locks someone holds now (`true`), or only free ones (`false`). Defaults to both.

##### limit?

> `readonly` `optional` **limit?**: `number`

At most this many, by name. 1 to 1,000; defaults to 100.

***

### Lock

A lock this process holds, from `acquire()`. Renew it with `extend()` before `expiresAt`.

#### Properties

##### expiresAt

> `readonly` **expiresAt**: `Date`

When the lease runs out unless it's renewed. Updated by `extend()`.

##### name

> `readonly` **name**: `string`

##### owner

> `readonly` **owner**: `string`

##### token

> `readonly` **token**: `number`

The fencing token: higher for every acquisition of this name than for any before it, even
once `cleanup()` deleted the lock. Pass it along with what you write under the lock, and have
the store refuse a smaller one: a holder that stalled past its lease and lost the lock then
can't overwrite the next holder's work.

#### Methods

##### extend()

> **extend**(`ttl?`): `Promise`\<`boolean`\>

Renews the lease for `ttl` (the acquisition's, by default) from now. Returns `false` when
the lock was released or someone else has acquired it since.

###### Parameters

###### ttl?

`` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

###### Returns

`Promise`\<`boolean`\>

##### release()

> **release**(): `Promise`\<`boolean`\>

Releases the lock, so anyone may take it at once. Returns `false` when it was no longer
this holder's to release.

###### Returns

`Promise`\<`boolean`\>

***

### LockContext

What `run()` gives the function it runs under the lock.

#### Properties

##### name

> `readonly` **name**: `string`

##### signal

> `readonly` **signal**: `AbortSignal`

Aborted when the lock is lost: a renewal found someone else holding it, or renewals failed
until the lease ran out. Stop writing then, or pass it to what you call.

##### token

> `readonly` **token**: `number`

The fencing token: see [Lock.token](#token).

***

### LockInfo

Who holds a lock, or held it last.

#### Properties

##### acquiredAt

> `readonly` **acquiredAt**: `Date`

##### expiresAt

> `readonly` **expiresAt**: `Date`

##### held

> `readonly` **held**: `boolean`

Whether the lease is still running: someone holds it now.

##### name

> `readonly` **name**: `string`

##### owner

> `readonly` **owner**: `string`

##### token

> `readonly` **token**: `number`

***

### Locks

Distributed locks in Postgres: at most one holder per name across every process, with a lease
that frees the lock when its holder crashes.

#### Methods

##### acquire()

> **acquire**(`name`, `options?`): `Promise`\<[`Lock`](#lock) \| `null`\>

Takes the lock, or returns `null` when someone else holds it (after waiting up to `wait`).
Nothing renews it: call `extend()` before `expiresAt`, and `release()` when done.

###### Parameters

###### name

`string`

###### options?

[`AcquireOptions`](#acquireoptions)

###### Returns

`Promise`\<[`Lock`](#lock) \| `null`\>

##### cleanup()

> **cleanup**(`options?`): `Promise`\<`number`\>

Deletes the rows of locks that nobody has held for `olderThan` (default `"1d"`), and returns
how many. Tokens keep going up for a name that comes back. `createGroundwork` schedules this
every hour.

###### Parameters

###### options?

###### olderThan?

`` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

###### Returns

`Promise`\<`number`\>

##### forceRelease()

> **forceRelease**(`name`): `Promise`\<`boolean`\>

Releases a lock whoever holds it, for an operator. The holder isn't told until its next
renewal fails, so it may still be writing: use fencing tokens where that matters.

###### Parameters

###### name

`string`

###### Returns

`Promise`\<`boolean`\>

##### get()

> **get**(`name`): `Promise`\<[`LockInfo`](#lockinfo) \| `null`\>

Who holds the lock, or held it last. `null` for a name never locked (or cleaned up).

###### Parameters

###### name

`string`

###### Returns

`Promise`\<[`LockInfo`](#lockinfo) \| `null`\>

##### list()

> **list**(`options?`): `Promise`\<[`LockInfo`](#lockinfo)[]\>

Locks by name, held ones or all.

###### Parameters

###### options?

[`ListLocksOptions`](#listlocksoptions)

###### Returns

`Promise`\<[`LockInfo`](#lockinfo)[]\>

##### run()

> **run**\<`T`\>(`name`, `fn`, `options?`): `Promise`\<[`LockOutcome`](#lockoutcome)\<`Awaited`\<`T`\>\>\>

Runs `fn` while holding the lock, renewing the lease as it runs, and releases it afterwards,
also when `fn` throws. When someone else holds the lock (after waiting up to `wait`), `fn`
doesn't run.

```ts
const outcome = await gw.locks.run("reports.rebuild", () => rebuildReports());
if (!outcome.acquired) return Response.json({ running: true }, { status: 409 });
```

###### Type Parameters

###### T

`T`

###### Parameters

###### name

`string`

###### fn

(`lock`) => `T` \| `Promise`\<`T`\>

###### options?

[`AcquireOptions`](#acquireoptions)

###### Returns

`Promise`\<[`LockOutcome`](#lockoutcome)\<`Awaited`\<`T`\>\>\>

***

### LocksOptions

#### Properties

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

Time source. Defaults to the database's `now()`.

##### db

> `readonly` **db**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

##### logger?

> `readonly` `optional` **logger?**: [`Logger`](../groundwork.md#logger-1)

Where a lost lock is reported. Defaults to the console.

##### opentelemetry?

> `readonly` `optional` **opentelemetry?**: [`OpenTelemetryApi`](../groundwork.md#opentelemetryapi)

Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`), to trace `run` and `acquire`. Defaults to no tracing.

##### owner?

> `readonly` `optional` **owner?**: `string`

Who holds the locks this process takes, unless `acquire` says otherwise. Defaults to `<hostname>:<pid>`.

##### table

> `readonly` **table**: [`LocksTable`](schema.md#lockstable)

The `locks` table from `groundworkTables()`.

## Type Aliases

### LockOutcome

> **LockOutcome**\<`T`\> = \{ `acquired`: `true`; `value`: `T`; \} \| \{ `acquired`: `false`; `holder`: [`LockInfo`](#lockinfo) \| `null`; \}

What `run()` returns: the function's value, or who held the lock instead.

#### Type Parameters

##### T

`T`

#### Union Members

##### Type Literal

\{ `acquired`: `true`; `value`: `T`; \}

***

##### Type Literal

\{ `acquired`: `false`; `holder`: [`LockInfo`](#lockinfo) \| `null`; \}

###### acquired

> `readonly` **acquired**: `false`

###### holder

> `readonly` **holder**: [`LockInfo`](#lockinfo) \| `null`

Who held it when this caller gave up, or `null` if it was free again by then.

## Functions

### createLocks()

> **createLocks**(`options`): [`Locks`](#locks)

Distributed locks in Postgres. At most one holder per name across every process, a lease that
frees the lock when its holder crashes, and a fencing token that goes up with each acquisition.

```ts
const locks = createLocks({ db, table: locksTable });
const outcome = await locks.run("reports.rebuild", async ({ signal }) => rebuild({ signal }));
if (!outcome.acquired) console.log("already running on", outcome.holder?.owner);
```

#### Parameters

##### options

[`LocksOptions`](#locksoptions)

#### Returns

[`Locks`](#locks)
