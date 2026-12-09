# @vantedev/groundwork/tokens

`@vantedev/groundwork/tokens`: one-time tokens for links (password resets, email changes,
invites, magic links) and short codes to type (email codes, confirmations). Only their HMACs
are stored; each works at most as often as allowed, even when used at the same moment, and a
code allows only a few wrong guesses.

```ts
import { createTokens } from "@vantedev/groundwork/tokens";

const tokens = createTokens({ db, table: tokensTable, secret });
const emailCode = tokens.defineCode("email.verify", { expiresIn: "10m" });
const { code } = await emailCode.issue(email);
const result = await emailCode.consume(email, typedCode);
if (!result.ok && result.reason === "wrong_code") return `Wrong code, ${result.attemptsLeft} tries left`;
```

## Interfaces

### CodeDefinition

#### Properties

##### alphabet?

> `readonly` `optional` **alphabet?**: `"digits"` \| `"alphanumeric"`

`"digits"` (the default), or `"alphanumeric"`: digits 2 to 9 and letters without I, L and O,
which can't be mistaken for each other, matched case-insensitively.

##### expiresIn?

> `readonly` `optional` **expiresIn?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long a code works. Defaults to `"10m"`.

##### length?

> `readonly` `optional` **length?**: `number`

Characters in a code, 4 to 12. Defaults to 6.

##### maxAttempts?

> `readonly` `optional` **maxAttempts?**: `number`

Wrong guesses before the code stops working. Defaults to 5.

***

### CodeFailure

#### Properties

##### attemptsLeft

> `readonly` **attemptsLeft**: `number`

Wrong guesses left on the subject's current code; 0 when there's no code to guess.

##### ok

> `readonly` **ok**: `false`

##### reason

> `readonly` **reason**: [`CodeFailureReason`](#codefailurereason-1)

***

### CodeHandle

Short codes a person types, such as a six-digit email code. Each works only with its subject.

#### Extends

- `Handle`\<`TData`\>

#### Type Parameters

##### TData

`TData`

#### Properties

##### purpose

> `readonly` **purpose**: `string`

###### Inherited from

`Handle.purpose`

#### Methods

##### consume()

> **consume**(`subject`, `code`, `options?`): `Promise`\<[`CodeResult`](#coderesult)\<`TData`\>\>

Checks the code against the subject's current one and uses it if it matches. A wrong guess
counts against `maxAttempts`, even when guesses arrive at the same moment.

###### Parameters

###### subject

`string`

###### code

`string`

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<[`CodeResult`](#coderesult)\<`TData`\>\>

##### issue()

> **issue**(`subject`, `options?`): `Promise`\<[`IssuedCode`](#issuedcode)\>

Issues a code and revokes the subject's previous one for this purpose.

###### Parameters

###### subject

`string`

###### options?

[`IssueOptions`](#issueoptions)\<`TData`\>

###### Returns

`Promise`\<[`IssuedCode`](#issuedcode)\>

##### list()

> **list**(`subject`): `Promise`\<[`TokenInfo`](#tokeninfo)\<`TData`\>[]\>

A subject's tokens or codes for this purpose that still work, newest first.

###### Parameters

###### subject

`string`

###### Returns

`Promise`\<[`TokenInfo`](#tokeninfo)\<`TData`\>[]\>

###### Inherited from

`Handle.list`

##### revoke()

> **revoke**(`target`, `options?`): `Promise`\<`number`\>

Stops a token or code working: one by id, or all of a subject's for this purpose. Returns how many.

###### Parameters

###### target

[`RevokeTarget`](#revoketarget)

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<`number`\>

###### Inherited from

`Handle.revoke`

***

### Issued

#### Extended by

- [`IssuedCode`](#issuedcode)
- [`IssuedToken`](#issuedtoken)

#### Properties

##### expiresAt

> `readonly` **expiresAt**: `Date`

##### id

> `readonly` **id**: `string`

***

### IssuedCode

#### Extends

- [`Issued`](#issued)

#### Properties

##### code

> `readonly` **code**: `string`

Send it, and forget it: only its hash is stored.

##### expiresAt

> `readonly` **expiresAt**: `Date`

###### Inherited from

[`Issued`](#issued).[`expiresAt`](#expiresat)

##### id

> `readonly` **id**: `string`

###### Inherited from

[`Issued`](#issued).[`id`](#id)

***

### IssuedToken

#### Extends

- [`Issued`](#issued)

#### Properties

##### expiresAt

> `readonly` **expiresAt**: `Date`

###### Inherited from

[`Issued`](#issued).[`expiresAt`](#expiresat)

##### id

> `readonly` **id**: `string`

###### Inherited from

[`Issued`](#issued).[`id`](#id)

##### token

> `readonly` **token**: `string`

43 URL-safe characters. Send it, and forget it: only its hash is stored.

***

### IssueOptions

#### Extended by

- [`IssueTokenOptions`](#issuetokenoptions)

#### Type Parameters

##### TData

`TData`

#### Properties

##### data?

> `readonly` `optional` **data?**: `TData`

Any JSON, returned when the token is used, such as the address being verified.

##### expiresIn?

> `readonly` `optional` **expiresIn?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

Overrides the definition's `expiresIn`.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Issue inside this transaction: the token only exists if it commits.

***

### IssueTokenOptions

#### Extends

- [`IssueOptions`](#issueoptions)\<`TData`\>

#### Type Parameters

##### TData

`TData`

#### Properties

##### data?

> `readonly` `optional` **data?**: `TData`

Any JSON, returned when the token is used, such as the address being verified.

###### Inherited from

[`IssueOptions`](#issueoptions).[`data`](#data)

##### expiresIn?

> `readonly` `optional` **expiresIn?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

Overrides the definition's `expiresIn`.

###### Inherited from

[`IssueOptions`](#issueoptions).[`expiresIn`](#expiresin-1)

##### maxUses?

> `readonly` `optional` **maxUses?**: `number`

Overrides the definition's `maxUses`.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Issue inside this transaction: the token only exists if it commits.

###### Inherited from

[`IssueOptions`](#issueoptions).[`tx`](#tx)

***

### TokenDefinition

#### Properties

##### expiresIn?

> `readonly` `optional` **expiresIn?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long a token works. Defaults to `"1h"`.

##### maxUses?

> `readonly` `optional` **maxUses?**: `number`

How many times it can be used, such as 25 for an invite link. Defaults to 1.

***

### TokenFailure

#### Properties

##### ok

> `readonly` **ok**: `false`

##### reason

> `readonly` **reason**: [`TokenFailureReason`](#tokenfailurereason-1)

***

### TokenHandle

Long random tokens for links: password resets, email changes, invites, magic links.

#### Extends

- `Handle`\<`TData`\>

#### Type Parameters

##### TData

`TData`

#### Properties

##### purpose

> `readonly` **purpose**: `string`

###### Inherited from

`Handle.purpose`

#### Methods

##### check()

> **check**(`token`, `options?`): `Promise`\<[`TokenResult`](#tokenresult)\<`TData`\>\>

Whether the token works, without using it: for the page that shows a "new password" form.

###### Parameters

###### token

`string`

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<[`TokenResult`](#tokenresult)\<`TData`\>\>

##### consume()

> **consume**(`token`, `options?`): `Promise`\<[`TokenResult`](#tokenresult)\<`TData`\>\>

Uses the token once. It works at most `maxUses` times, even when used at the same moment.

###### Parameters

###### token

`string`

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<[`TokenResult`](#tokenresult)\<`TData`\>\>

##### issue()

> **issue**(`subject`, `options?`): `Promise`\<[`IssuedToken`](#issuedtoken)\>

###### Parameters

###### subject

`string`

###### options?

[`IssueTokenOptions`](#issuetokenoptions)\<`TData`\>

###### Returns

`Promise`\<[`IssuedToken`](#issuedtoken)\>

##### list()

> **list**(`subject`): `Promise`\<[`TokenInfo`](#tokeninfo)\<`TData`\>[]\>

A subject's tokens or codes for this purpose that still work, newest first.

###### Parameters

###### subject

`string`

###### Returns

`Promise`\<[`TokenInfo`](#tokeninfo)\<`TData`\>[]\>

###### Inherited from

`Handle.list`

##### revoke()

> **revoke**(`target`, `options?`): `Promise`\<`number`\>

Stops a token or code working: one by id, or all of a subject's for this purpose. Returns how many.

###### Parameters

###### target

[`RevokeTarget`](#revoketarget)

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<`number`\>

###### Inherited from

`Handle.revoke`

***

### TokenInfo

A token or code that still works, from `list()`.

#### Type Parameters

##### TData

`TData` = `unknown`

#### Properties

##### attempts

> `readonly` **attempts**: `number`

Wrong guesses so far; always 0 for a token.

##### createdAt

> `readonly` **createdAt**: `Date`

##### data

> `readonly` **data**: `TData` \| `null`

##### expiresAt

> `readonly` **expiresAt**: `Date`

##### id

> `readonly` **id**: `string`

##### kind

> `readonly` **kind**: `"token"` \| `"code"`

##### maxAttempts

> `readonly` **maxAttempts**: `number` \| `null`

##### maxUses

> `readonly` **maxUses**: `number`

##### purpose

> `readonly` **purpose**: `string`

##### subject

> `readonly` **subject**: `string`

##### uses

> `readonly` **uses**: `number`

***

### Tokens

#### Methods

##### cleanup()

> **cleanup**(`options?`): `Promise`\<`number`\>

Deletes tokens and codes that stopped working more than `olderThan` ago (default `"1d"`),
and returns how many. `createGroundwork` schedules this every hour.

###### Parameters

###### options?

###### olderThan?

`` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

###### Returns

`Promise`\<`number`\>

##### define()

> **define**\<`TData`\>(`purpose`, `definition?`): [`TokenHandle`](#tokenhandle)\<`TData`\>

Defines tokens for one purpose. `data` is typed by the type parameter:

```ts
const passwordReset = gw.tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
```

###### Type Parameters

###### TData

`TData` = `unknown`

###### Parameters

###### purpose

`string`

###### definition?

[`TokenDefinition`](#tokendefinition)

###### Returns

[`TokenHandle`](#tokenhandle)\<`TData`\>

##### defineCode()

> **defineCode**\<`TData`\>(`purpose`, `definition?`): [`CodeHandle`](#codehandle)\<`TData`\>

Defines short codes for one purpose, such as `email.verify`.

###### Type Parameters

###### TData

`TData` = `unknown`

###### Parameters

###### purpose

`string`

###### definition?

[`CodeDefinition`](#codedefinition)

###### Returns

[`CodeHandle`](#codehandle)\<`TData`\>

##### revokeAll()

> **revokeAll**(`subject`, `options?`): `Promise`\<`number`\>

Revokes every token and code of a subject, whatever its purpose: for a deleted account.

###### Parameters

###### subject

`string`

###### options?

[`UseOptions`](#useoptions)

###### Returns

`Promise`\<`number`\>

***

### TokensOptions

#### Properties

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

For tests: the time to use instead of the database's `now()`.

##### db

> `readonly` **db**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

##### opentelemetry?

> `readonly` `optional` **opentelemetry?**: [`OpenTelemetryApi`](../groundwork.md#opentelemetryapi)

Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`), to trace each use of a token or code. Defaults to no tracing.

##### previousSecrets?

> `readonly` `optional` **previousSecrets?**: [`PreviousSecretsSource`](../groundwork.md#previoussecretssource)

Secrets used before `secret`: tokens issued under one of them keep working until they expire.

##### secret

> `readonly` **secret**: [`SecretSource`](../groundwork.md#secretsource)

The app secret, or a function that returns it on first use. Tokens and codes are stored as
HMACs with a subkey derived from it. `cleanup()` never needs it.

##### table

> `readonly` **table**: [`TokensTable`](schema.md#tokenstable)

The `tokens` table from `groundworkTables()`.

***

### TokenUse

A token or code that worked.

#### Type Parameters

##### TData

`TData`

#### Properties

##### data

> `readonly` **data**: `TData` \| `null`

What `issue()` was given, or `null`.

##### expiresAt

> `readonly` **expiresAt**: `Date`

##### id

> `readonly` **id**: `string`

##### maxUses

> `readonly` **maxUses**: `number`

##### ok

> `readonly` **ok**: `true`

##### subject

> `readonly` **subject**: `string`

##### uses

> `readonly` **uses**: `number`

Uses so far: from `consume()`, counting this one; from `check()`, before it.

***

### UseOptions

#### Properties

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Use it inside this transaction, so it's only used up if the transaction commits, together
with what it was used for (setting the new password, say).

## Type Aliases

### CodeFailureReason

> **CodeFailureReason** = [`TokenFailureReason`](#tokenfailurereason-1) \| `"wrong_code"` \| `"too_many_attempts"`

Why a code didn't work. `wrong_code` leaves `attemptsLeft` tries; on the last wrong one it's
`too_many_attempts`. A new code for the same subject replaces the previous one.

***

### CodeResult

> **CodeResult**\<`TData`\> = [`TokenUse`](#tokenuse)\<`TData`\> \| [`CodeFailure`](#codefailure)

#### Type Parameters

##### TData

`TData`

***

### RevokeTarget

> **RevokeTarget** = \{ `id`: `string`; \} \| \{ `subject`: `string`; \}

What `revoke()` revokes: one token by id, or every one of a subject's.

***

### TokenFailureReason

> **TokenFailureReason** = `"not_found"` \| `"expired"` \| `"used"` \| `"revoked"`

Why a token didn't work: there's none like it (never issued, for another purpose, or cleaned
up), it expired, it was used up, or it was revoked.

***

### TokenResult

> **TokenResult**\<`TData`\> = [`TokenUse`](#tokenuse)\<`TData`\> \| [`TokenFailure`](#tokenfailure)

#### Type Parameters

##### TData

`TData`

## Functions

### createTokens()

> **createTokens**(`options`): [`Tokens`](#tokens)

One-time tokens for links and short codes to type, stored only as HMACs, used at most as often
as allowed even under concurrent use, with a cap on wrong guesses for codes.

```ts
const tokens = createTokens({ db, table: tokensTable, secret });
const passwordReset = tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
const { token } = await passwordReset.issue(user.id, { data: { email: user.email } });
const result = await passwordReset.consume(tokenFromLink);
if (!result.ok) return showError(result.reason); // "expired", "used", …
```

#### Parameters

##### options

[`TokensOptions`](#tokensoptions)

#### Returns

[`Tokens`](#tokens)
