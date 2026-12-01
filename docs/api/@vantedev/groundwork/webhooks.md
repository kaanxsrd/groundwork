# @vantedev/groundwork/webhooks

`@vantedev/groundwork/webhooks`: signed outbound webhooks, the Standard Webhooks way. Messages
are queued as jobs (in your transaction if you like), signed with each endpoint's secret, and
retried with backoff; `verifyWebhook` checks them on the receiving side.

```ts
import { createWebhooks } from "@vantedev/groundwork/webhooks";

const webhooks = createWebhooks({ jobs, resolve: (id) => findEndpoint(id) });
await webhooks.send(endpointId, { type: "order.paid", data: { orderId } }, { tx });
```

## Interfaces

### VerifyWebhookOptions

#### Properties

##### body

> `readonly` **body**: `string` \| `Uint8Array`\<`ArrayBufferLike`\>

The raw body, exactly as received: re-serialized JSON won't match the signature.

##### headers

> `readonly` **headers**: `Headers` \| `Readonly`\<`Record`\<`string`, `string` \| readonly `string`[] \| `undefined`\>\>

The request's headers: a `Headers`, or Node's `request.headers`.

##### now?

> `readonly` `optional` **now?**: `Date`

Defaults to now.

##### secret

> `readonly` **secret**: `string` \| readonly `string`[]

The endpoint's secret, or several while rotating it.

##### tolerance?

> `readonly` `optional` **tolerance?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How far the timestamp may be from now. Defaults to `"5m"`.

***

### WebhookDelivery

What a delivery job returns, in `jobs.get(jobId).result`.

#### Properties

##### delivered

> `readonly` **delivered**: `boolean`

##### reason?

> `readonly` `optional` **reason?**: [`WebhookFailureReason`](#webhookfailurereason-1)

##### status?

> `readonly` `optional` **status?**: `number`

The endpoint's HTTP status, when it answered.

***

### WebhookEndpoint

Where to deliver, from your own table.

#### Properties

##### headers?

> `readonly` `optional` **headers?**: `Readonly`\<`Record`\<`string`, `string`\>\>

Extra headers, such as the receiver's own auth. They can't replace the `webhook-*` ones.

##### secret

> `readonly` **secret**: `string` \| readonly `string`[]

The endpoint's `whsec_…` secret (from `generateWebhookSecret()`), or several while rotating
it: the message is signed with each, and receivers accept any of them.

##### url

> `readonly` **url**: `string`

An `https:` URL (`http:` works too, for development).

***

### WebhookFailure

#### Properties

##### attempt

> `readonly` **attempt**: `number`

##### endpointId

> `readonly` **endpointId**: `string`

##### id

> `readonly` **id**: `string`

The message's id, its `webhook-id`.

##### message

> `readonly` **message**: `string`

##### reason

> `readonly` **reason**: [`WebhookFailureReason`](#webhookfailurereason-1)

##### type

> `readonly` **type**: `string`

***

### WebhookMessage

#### Properties

##### data

> `readonly` **data**: `unknown`

Any JSON value. It's stored in the job until delivered, so leave secrets out.

##### id?

> `readonly` `optional` **id?**: `string`

Your own id for the message, its `webhook-id`, such as the event's id: sending it again to
the same endpoint while it's still queued does nothing. Defaults to a random `msg_…` id.

##### type

> `readonly` **type**: `string`

The event, such as `"order.paid"`.

***

### Webhooks

#### Properties

##### jobType

> `readonly` **jobType**: `"groundwork.webhook"`

The job type deliveries run as.

#### Methods

##### send()

> **send**(`endpointId`, `message`, `options?`): `Promise`\<[`WebhookSent`](#webhooksent)\>

Queues `message` for one endpoint.

###### Parameters

###### endpointId

`string`

###### message

[`WebhookMessage`](#webhookmessage)

###### options?

[`WebhookSendOptions`](#webhooksendoptions)

###### Returns

`Promise`\<[`WebhookSent`](#webhooksent)\>

##### sendMany()

> **sendMany**(`endpointIds`, `message`, `options?`): `Promise`\<[`WebhookSent`](#webhooksent)[]\>

Queues `message` for each endpoint, up to 1,000, with one id.

###### Parameters

###### endpointIds

readonly `string`[]

###### message

[`WebhookMessage`](#webhookmessage)

###### options?

[`WebhookSendOptions`](#webhooksendoptions)

###### Returns

`Promise`\<[`WebhookSent`](#webhooksent)[]\>

***

### WebhookSendOptions

#### Properties

##### delay?

> `readonly` `optional` **delay?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

Not before this long from now.

##### tx?

> `readonly` `optional` **tx?**: [`GroundworkDatabase`](../groundwork.md#groundworkdatabase)

Queue it in this transaction: it's only sent if the transaction commits.

***

### WebhookSent

#### Properties

##### created

> `readonly` **created**: `boolean`

`false` when a message with this id was already queued for the endpoint.

##### endpointId

> `readonly` **endpointId**: `string`

##### id

> `readonly` **id**: `string`

The message's id, its `webhook-id`.

##### jobId

> `readonly` **jobId**: `string`

The delivery job: `jobs.get(jobId)` shows its attempts and result.

***

### WebhooksOptions

#### Properties

##### backoff?

> `readonly` `optional` **backoff?**: [`BackoffOptions`](jobs/README.md#backoffoptions)

Waits between attempts. Defaults to `5s`, `5m`, `30m`, `2h`, `5h`, `10h`, `10h`: a message
is retried for about a day.

##### checkUrl?

> `readonly` `optional` **checkUrl?**: (`url`) => `boolean` \| `Promise`\<`boolean`\>

Called with each endpoint URL before it's used; return `false` to refuse it. Only `http:` and
`https:` pass in any case. For rules on the URL itself: a DNS check here can't stop DNS
rebinding, since `fetch` looks the host up again (see docs/webhooks.md).

###### Parameters

###### url

`URL`

###### Returns

`boolean` \| `Promise`\<`boolean`\>

##### clock?

> `readonly` `optional` **clock?**: [`Clock`](../groundwork.md#clock)

##### fetch?

> `readonly` `optional` **fetch?**: (`url`, `init`) => `Promise`\<`Response`\>

Defaults to the global `fetch`.

###### Parameters

###### url

`URL`

###### init

`RequestInit`

###### Returns

`Promise`\<`Response`\>

##### jobs

> `readonly` **jobs**: [`Jobs`](jobs/README.md#jobs)

Delivery runs as jobs of type `groundwork.webhook` on these jobs' workers.

##### logger?

> `readonly` `optional` **logger?**: [`Logger`](../groundwork.md#logger-1)

##### maxAttempts?

> `readonly` `optional` **maxAttempts?**: `number`

Attempts per message. Defaults to 8.

##### onFailure?

> `readonly` `optional` **onFailure?**: (`failure`) => `void` \| `Promise`\<`void`\>

Called when a message is given up on: to tell its owner, or to disable the endpoint. Once,
except that a worker stopping at that very moment can make it run again.

###### Parameters

###### failure

[`WebhookFailure`](#webhookfailure)

###### Returns

`void` \| `Promise`\<`void`\>

##### resolve

> `readonly` **resolve**: (`endpointId`) => [`WebhookEndpoint`](#webhookendpoint) \| `Promise`\<[`WebhookEndpoint`](#webhookendpoint) \| `null` \| `undefined`\> \| `null` \| `undefined`

Looks up an endpoint by your id at delivery time, so a changed URL or secret applies to
messages already queued and a deleted endpoint gets none. Return `null` for one that's gone.

###### Parameters

###### endpointId

`string`

###### Returns

[`WebhookEndpoint`](#webhookendpoint) \| `Promise`\<[`WebhookEndpoint`](#webhookendpoint) \| `null` \| `undefined`\> \| `null` \| `undefined`

##### timeout?

> `readonly` `optional` **timeout?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long one attempt may take. Defaults to `"15s"`; at most `"5m"`.

##### userAgent?

> `readonly` `optional` **userAgent?**: `string`

Defaults to `"groundwork-webhooks"`.

## Type Aliases

### WebhookFailureReason

> **WebhookFailureReason** = `"no_endpoint"` \| `"invalid_endpoint"` \| `"gone"` \| `"attempts"`

Why a message was given up on.

***

### WebhookVerifyFailure

> **WebhookVerifyFailure** = `"missing_headers"` \| `"invalid_timestamp"` \| `"timestamp_out_of_range"` \| `"invalid_signature"` \| `"invalid_body"`

Why `verifyWebhook` refused a request.

***

### WebhookVerifyResult

> **WebhookVerifyResult** = \{ `id`: `string`; `ok`: `true`; `payload`: `unknown`; `timestamp`: `Date`; \} \| \{ `ok`: `false`; `reason`: [`WebhookVerifyFailure`](#webhookverifyfailure); \}

#### Union Members

##### Type Literal

\{ `id`: `string`; `ok`: `true`; `payload`: `unknown`; `timestamp`: `Date`; \}

###### id

> `readonly` **id**: `string`

The `webhook-id`: store it to drop a redelivered message.

###### ok

> `readonly` **ok**: `true`

###### payload

> `readonly` **payload**: `unknown`

The parsed body: `{ type, timestamp, data }` for messages groundwork sends.

###### timestamp

> `readonly` **timestamp**: `Date`

***

##### Type Literal

\{ `ok`: `false`; `reason`: [`WebhookVerifyFailure`](#webhookverifyfailure); \}

## Functions

### createWebhooks()

> **createWebhooks**(`options`): [`Webhooks`](#webhooks)

Signed outbound webhooks, the Standard Webhooks way: queued as jobs (in your transaction if
you like), signed with the endpoint's secret, retried with backoff for about a day.

```ts
const webhooks = createWebhooks({ jobs, resolve: (id) => endpoints.find(id) });
await webhooks.send(endpoint.id, { type: "order.paid", data: { orderId } }, { tx });
```

#### Parameters

##### options

[`WebhooksOptions`](#webhooksoptions)

#### Returns

[`Webhooks`](#webhooks)

***

### generateWebhookSecret()

> **generateWebhookSecret**(): `string`

A new endpoint secret: `whsec_` and 32 random bytes in base64, the Standard Webhooks format.
Show it to the endpoint's owner once and store it encrypted.

#### Returns

`string`

***

### signWebhook()

> **signWebhook**(`options`): `string`

The `webhook-signature` header for one message: `v1,<signature>` per secret, space-separated.

#### Parameters

##### options

###### body

`string`

###### id

`string`

###### secret

`string` \| readonly `string`[]

###### timestamp

`number`

Unix seconds: the `webhook-timestamp` header.

#### Returns

`string`

***

### verifyWebhook()

> **verifyWebhook**(`options`): [`WebhookVerifyResult`](#webhookverifyresult)

Checks a webhook request signed the Standard Webhooks way, by groundwork or anyone else: the
signature over the id, the timestamp and the raw body, and the timestamp within `tolerance`.

```ts
const result = verifyWebhook({ secret: process.env.WEBHOOK_SECRET, headers: request.headers, body: await request.text() });
if (!result.ok) return new Response(null, { status: 401 });
```

#### Parameters

##### options

[`VerifyWebhookOptions`](#verifywebhookoptions)

#### Returns

[`WebhookVerifyResult`](#webhookverifyresult)
