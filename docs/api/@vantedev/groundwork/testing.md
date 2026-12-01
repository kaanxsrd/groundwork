# @vantedev/groundwork/testing

`@vantedev/groundwork/testing`: helpers for testing apps that use groundwork.

## Interfaces

### LoggedLine

One line a [RecordingLogger](#recordinglogger) kept.

#### Properties

##### context?

> `readonly` `optional` **context?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

##### level

> `readonly` **level**: `"debug"` \| `"info"` \| `"warn"` \| `"error"`

##### message

> `readonly` **message**: `string`

***

### RecordingLogger

A logger that keeps what it's given, for assertions.

#### Extends

- `Required`\<[`Logger`](../groundwork.md#logger-1)\>

#### Properties

##### lines

> `readonly` **lines**: readonly [`LoggedLine`](#loggedline)[]

Every line so far, oldest first.

#### Methods

##### clear()

> **clear**(): `void`

Forgets the lines so far.

###### Returns

`void`

##### debug()

> **debug**(`message`, `context?`): `void`

###### Parameters

###### message

`string`

###### context?

`Readonly`\<`Record`\<`string`, `unknown`\>\>

###### Returns

`void`

###### Inherited from

[`Logger`](../groundwork.md#logger-1).[`debug`](../groundwork.md#debug-1)

##### error()

> **error**(`message`, `context?`): `void`

###### Parameters

###### message

`string`

###### context?

`Readonly`\<`Record`\<`string`, `unknown`\>\>

###### Returns

`void`

###### Inherited from

[`Logger`](../groundwork.md#logger-1).[`error`](../groundwork.md#error-1)

##### info()

> **info**(`message`, `context?`): `void`

###### Parameters

###### message

`string`

###### context?

`Readonly`\<`Record`\<`string`, `unknown`\>\>

###### Returns

`void`

###### Inherited from

[`Logger`](../groundwork.md#logger-1).[`info`](../groundwork.md#info-1)

##### warn()

> **warn**(`message`, `context?`): `void`

###### Parameters

###### message

`string`

###### context?

`Readonly`\<`Record`\<`string`, `unknown`\>\>

###### Returns

`void`

###### Inherited from

[`Logger`](../groundwork.md#logger-1).[`warn`](../groundwork.md#warn-1)

***

### TestClock

A clock that only moves when you move it.

#### Extends

- [`Clock`](../groundwork.md#clock)

#### Methods

##### advance()

> **advance**(`by`): `Date`

Moves forward by a duration, or by a number of milliseconds. Returns the new time.

###### Parameters

###### by

`number` \| `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

###### Returns

`Date`

##### now()

> **now**(): `Date`

###### Returns

`Date`

###### Inherited from

[`Clock`](../groundwork.md#clock).[`now`](../groundwork.md#now)

##### set()

> **set**(`to`): `Date`

Jumps to a time (a `Date`, epoch milliseconds or an ISO string). Returns it.

###### Parameters

###### to

`string` \| `number` \| `Date`

###### Returns

`Date`

## Functions

### createRecordingLogger()

> **createRecordingLogger**(): [`RecordingLogger`](#recordinglogger)

Creates a logger that records instead of printing. Pass it as `logger`, then check what
groundwork said, or that it said nothing:

```ts
const logger = createRecordingLogger();
const gw = createGroundwork({ db, tables, secret, logger });
expect(logger.lines.filter((line) => line.level === "error")).toEqual([]);
```

#### Returns

[`RecordingLogger`](#recordinglogger)

***

### createTestClock()

> **createTestClock**(`start?`): [`TestClock`](#testclock)

Creates a clock for tests. Pass it as `clock` to groundwork modules, then move time yourself:

```ts
const clock = createTestClock("2026-01-01T00:00:00Z");
const limiter = createRateLimiter({ db, table, secret, clock });
clock.advance("15m");
```

#### Parameters

##### start?

`string` \| `number` \| `Date` = `"2026-01-01T00:00:00.000Z"`

#### Returns

[`TestClock`](#testclock)
