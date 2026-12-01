# @vantedev/groundwork/http

`@vantedev/groundwork/http`: API keys, rate limits, idempotency and a jobs trigger for any server
built on the Web `Request` and `Response`: `Bun.serve`, `Deno.serve`, Hono (`c.req.raw`),
Elysia, or Node with a Fetch adapter. For Next.js route handlers, `@vantedev/groundwork/next`
types the route context for you.

```ts
import { createHttpHelpers, jobsRoute } from "@vantedev/groundwork/http";

const { withApiKey, withRateLimit } = createHttpHelpers(gw);
const perKey = gw.rateLimit.rule({ name: "api:writes", limit: 30, window: "1m" });

Bun.serve({
  routes: {
    "/v1/reminders": {
      POST: withApiKey(["reminders:write"], withRateLimit(perKey, (_request, { apiKey }) => apiKey.id,
        async (request, { apiKey }) => Response.json(await createReminder(apiKey, await request.json()))),
      ),
    },
    "/internal/jobs": jobsRoute(gw, { secret: () => process.env.CRON_SECRET ?? "" }),
  },
});
```

## Interfaces

### HttpHelperModules

The modules the helpers use: pass `gw` from `createGroundwork`, or your own modules.

#### Type Parameters

##### TScope

`TScope` *extends* `string` = `string`

#### Properties

##### apiKeys?

> `readonly` `optional` **apiKeys?**: [`ApiKeys`](api-keys.md#apikeys)\<`TScope`\>

##### idempotency?

> `readonly` `optional` **idempotency?**: [`Idempotency`](idempotency.md#idempotency)

***

### HttpHelpers

#### Type Parameters

##### TScope

`TScope` *extends* `string`

#### Methods

##### clientIp()

> **clientIp**(`input`): `string` \| `null`

The client's IP, from the header `trustProxy` names, or `null`.

###### Parameters

###### input

`Request` \| `Headers`

###### Returns

`string` \| `null`

##### withApiKey()

###### Call Signature

> **withApiKey**(`scopes`, `handler`): [`HttpRoute`](#httproute)

Requires an API key with every scope in `scopes`. Failures get the JSON 401, 403 or 429 from
`verify`; the key reaches the handler as `extras.apiKey`, and its rate-limit headers are added
to the response. Wrappers nested inside see `apiKey` too.

###### Parameters

###### scopes

readonly `TScope`[]

###### handler

[`HttpHandler`](#httphandler)\<[`ApiKeyContext`](next.md#apikeycontext)\<`TScope`\>\>

###### Returns

[`HttpRoute`](#httproute)

###### Call Signature

> **withApiKey**\<`TExtras`\>(`scopes`, `handler`): [`HttpRoute`](#httproute)\<`TExtras`\>

With extras a wrapper outside this one adds. (A separate overload, so that nested wrappers'
types are inferred on TypeScript 5.9 too.)

###### Type Parameters

###### TExtras

`TExtras` *extends* `object`

###### Parameters

###### scopes

readonly `TScope`[]

###### handler

[`HttpHandler`](#httphandler)\<`TExtras` & [`ApiKeyContext`](next.md#apikeycontext)\<`TScope`\>\>

###### Returns

[`HttpRoute`](#httproute)\<`TExtras`\>

##### withIdempotency()

> **withIdempotency**\<`TExtras`\>(`options`, `handler`): [`HttpRoute`](#httproute)\<`TExtras`\>

Makes the handler safe to retry with an `Idempotency-Key` header. See `Idempotency.handle`.

###### Type Parameters

###### TExtras

`TExtras` *extends* `object` = \{ \}

###### Parameters

###### options

[`HttpIdempotencyOptions`](#httpidempotencyoptions)\<`TExtras`\>

###### handler

[`HttpHandler`](#httphandler)\<`TExtras`\>

###### Returns

[`HttpRoute`](#httproute)\<`TExtras`\>

##### withRateLimit()

> **withRateLimit**\<`TExtras`\>(`rule`, `key`, `handler`): [`HttpRoute`](#httproute)\<`TExtras`\>

Checks `rule` for the subject `key` returns (`null` lets the request through unlimited).
Over the limit: a JSON 429 with `Retry-After` and `RateLimit` headers. Otherwise the
rate-limit headers are added to the handler's response.

###### Type Parameters

###### TExtras

`TExtras` *extends* `object` = \{ \}

###### Parameters

###### rule

[`RateLimitRule`](rate-limit.md#ratelimitrule)

###### key

(`request`, `extras`) => [`RateLimitSubject`](next.md#ratelimitsubject) \| `Promise`\<RateLimitSubject \| null \| undefined\> \| `null` \| `undefined`

###### handler

[`HttpHandler`](#httphandler)\<`TExtras`\>

###### Returns

[`HttpRoute`](#httproute)\<`TExtras`\>

***

### HttpHelpersOptions

#### Properties

##### trustProxy?

> `readonly` `optional` **trustProxy?**: [`TrustProxy`](next.md#trustproxy-2)

Where the client's IP comes from, for API-key allowlists and `clientIp()`. Defaults to `"none"`.

***

### HttpIdempotencyOptions

#### Extends

- `Omit`\<[`HandleOptions`](idempotency.md#handleoptions), `"scope"`\>

#### Type Parameters

##### TExtras

`TExtras` *extends* `object`

#### Properties

##### fingerprint?

> `readonly` `optional` **fingerprint?**: `string` \| `Uint8Array`\<`ArrayBufferLike`\>

What identifies the request, instead of its method, path and body. Pass it when you've already
read the body, for example the validated input as JSON.

###### Inherited from

[`HandleOptions`](idempotency.md#handleoptions).[`fingerprint`](idempotency.md#fingerprint)

##### required?

> `readonly` `optional` **required?**: `boolean`

Reject requests without an `Idempotency-Key` header (400). Defaults to `false`: they run unprotected.

###### Inherited from

[`HandleOptions`](idempotency.md#handleoptions).[`required`](idempotency.md#required)

##### scope

> `readonly` **scope**: `string` \| ((`request`, `extras`) => `string` \| `Promise`\<`string`\>)

Whose keys these are, or a function that works it out from the request.

##### ttl?

> `readonly` `optional` **ttl?**: `` `${number}ms` `` \| `` `${number}s` `` \| `` `${number}m` `` \| `` `${number}h` `` \| `` `${number}d` `` \| `` `${number}w` ``

How long a completed response is replayed. Defaults to the module's `ttl`.

###### Inherited from

[`HandleOptions`](idempotency.md#handleoptions).[`ttl`](idempotency.md#ttl)

## Type Aliases

### HttpHandler

> **HttpHandler**\<`TExtras`\> = (`request`, `extras`) => `Response` \| `Promise`\<`Response`\>

A request handler. `extras` holds what the wrappers around it found: `apiKey` inside
`withApiKey`, or whatever a plain object passed to the outermost wrapper carried.

#### Type Parameters

##### TExtras

`TExtras` *extends* `object` = \{ \}

#### Parameters

##### request

`Request`

##### extras

`TExtras`

#### Returns

`Response` \| `Promise`\<`Response`\>

***

### HttpRoute

> **HttpRoute**\<`TExtras`\> = (`request`, `extras?`) => `Promise`\<`Response`\>

What the wrappers return: a handler for `Bun.serve`, `Deno.serve`, Hono (`c.req.raw`) or any
server that speaks `Request` and `Response`. A second argument reaches the handler's `extras`
only when it's a plain object, so Bun's `server` or a framework's context isn't copied in.

#### Type Parameters

##### TExtras

`TExtras` *extends* `object` = \{ \}

#### Parameters

##### request

`Request`

##### extras?

`TExtras`

#### Returns

`Promise`\<`Response`\>

## Functions

### createHttpHelpers()

> **createHttpHelpers**\<`TScope`\>(`modules`, `options?`): [`HttpHelpers`](#httphelpers)\<`TScope`\>

The same wrappers as `@vantedev/groundwork/next`, for any server built on `Request` and
`Response`. Create them once:

```ts
const { withApiKey, withRateLimit, withIdempotency } = createHttpHelpers(gw, {
  trustProxy: { header: "x-forwarded-for", hops: 1 },
});

Bun.serve({
  routes: {
    "/v1/giveaways": {
      POST: withApiKey(["giveaways:write"], async (request, { apiKey }) =>
        Response.json(await startGiveaway(apiKey.ownerId, await request.json()), { status: 201 }),
      ),
    },
  },
});
```

#### Type Parameters

##### TScope

`TScope` *extends* `string` = `string`

#### Parameters

##### modules

[`HttpHelperModules`](#httphelpermodules)\<`TScope`\>

##### options?

[`HttpHelpersOptions`](#httphelpersoptions) = `{}`

#### Returns

[`HttpHelpers`](#httphelpers)\<`TScope`\>

## References

### ApiKeyContext

Re-exports [ApiKeyContext](next.md#apikeycontext)

***

### ClientIpOptions

Re-exports [ClientIpOptions](next.md#clientipoptions)

***

### getClientIp

Re-exports [getClientIp](next.md#getclientip)

***

### jobsRoute

Re-exports [jobsRoute](next.md#jobsroute)

***

### JobsRouteOptions

Re-exports [JobsRouteOptions](next.md#jobsrouteoptions)

***

### RateLimitSubject

Re-exports [RateLimitSubject](next.md#ratelimitsubject)

***

### TrustProxy

Re-exports [TrustProxy](next.md#trustproxy-2)
