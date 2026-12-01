# HTTP helpers for any server

`@vantedev/groundwork/http` has the same wrappers as the [Next.js helpers](next.md), for any server built on the Web `Request` and `Response`: `Bun.serve`, `Deno.serve`, Hono, Elysia, or Node with a Fetch adapter. It also re-exports `jobsRoute` and `getClientIp`.

```ts
import { createHttpHelpers, jobsRoute } from "@vantedev/groundwork/http";

export const { withApiKey, withRateLimit, withIdempotency, clientIp } = createHttpHelpers(gw, {
  trustProxy: { header: "x-forwarded-for", hops: 1 }, // behind one reverse proxy, such as Caddy
});
```

## The wrappers

Each takes a handler `(request, extras) => Response` and returns a route `(request) => Promise<Response>`. `extras` carries what the wrappers around it found, so nested wrappers and the handler see the API key:

```ts
const writes = gw.rateLimit.rule({ name: "api:writes", limit: 30, window: "1m" });

const createReminder = withApiKey(
  ["reminders:write"],
  withRateLimit(
    writes,
    (_request, { apiKey }) => apiKey.id,
    withIdempotency({ scope: (_request, { apiKey }) => `apikey:${apiKey.id}` }, async (request, { apiKey }) =>
      Response.json(await reminders.create(apiKey.ownerId, await request.json()), { status: 201 }),
    ),
  ),
);
```

| Wrapper | Does |
| --- | --- |
| `withApiKey(scopes, handler)` | Verifies the key against every scope in `scopes`. A failure gets `verify`'s JSON 401, 403 or 429; the key reaches the handler as `extras.apiKey`, and its rate-limit headers go on the response. |
| `withRateLimit(rule, key, handler)` | Checks `rule` for the subject `key(request, extras)` returns, or `{ subject, cost }` for a request that uses more than one unit; `null` lets the request through. Over the limit: a JSON 429 with `Retry-After` and `RateLimit` headers. |
| `withIdempotency({ scope, ttl, required }, handler)` | Makes the handler safe to retry with an `Idempotency-Key` header, as [`idempotency.handle`](idempotency.md) does. |
| `clientIp(request)` | The client's IP from the header `trustProxy` names, or `null`. API-key IP allowlists use it. |

A second argument the server passes reaches `extras` only if it's a plain object. Bun passes its `server` there, and a framework may pass its context; neither is copied in.

## Bun.serve

```ts
Bun.serve({
  port: 4000,
  routes: {
    "/v1/reminders": { POST: createReminder },
    "/internal/jobs": jobsRoute(gw, { secret: () => process.env.CRON_SECRET ?? "", budget: "50s" }),
  },
});
```

## Hono

Hono's handlers take a context, so pass the raw request on:

```ts
app.post("/v1/reminders", (c) => createReminder(c.req.raw));
```

## tRPC

tRPC routes every procedure through one HTTP endpoint, so call the modules from its context and middleware instead of wrapping routes. Verify the key once per request:

```ts
// trpc.ts
import { initTRPC, TRPCError } from "@trpc/server";

export async function createContext({ req }: { req: Request }) {
  return { req, auth: await gw.apiKeys.verify(req, { ip: clientIp(req) }) };
}

const t = initTRPC.context<Awaited<ReturnType<typeof createContext>>>().create();

const CODES = { 401: "UNAUTHORIZED", 403: "FORBIDDEN", 429: "TOO_MANY_REQUESTS" } as const;

/** A procedure that needs a key with every scope in `scopes`. */
export const authed = (...scopes: Scope[]) =>
  t.procedure.use(async ({ ctx, next }) => {
    const auth = ctx.auth;
    if (!auth.ok) throw new TRPCError({ code: CODES[auth.status], message: auth.message });
    const missing = gw.apiKeys.missingScopes(auth.key, scopes);
    if (missing.length > 0) throw new TRPCError({ code: "FORBIDDEN", message: `Missing scopes: ${missing.join(", ")}` });
    return next({ ctx: { ...ctx, apiKey: auth.key } });
  });
```

Verifying without `scopes` checks everything else (revocation, expiry, allowlists, the key's own rate limit). Check scopes per procedure as above, or verify per procedure with `verify(req, { scopes })` if you'd rather spend the query there.

For a mutation that must not run twice when the dashboard retries it, run its body through idempotency with the client's key:

```ts
giveawayStart: authed("giveaways:write")
  .input(schema)
  .mutation(async ({ ctx, input }) => {
    const key = ctx.req.headers.get("idempotency-key");
    if (!key) return startGiveaway(input);
    const result = await gw.idempotency.run(
      { scope: `apikey:${ctx.apiKey.id}`, key, fingerprint: JSON.stringify(input) },
      () => startGiveaway(input),
    );
    if (!result.ok) throw new TRPCError({ code: "CONFLICT", message: result.reason });
    return result.value;
  }),
```

`run` stores the procedure's result and returns it again for a repeat with the same key and input, `ok: false` while the first is still running or when the same key comes with a different input. See [idempotency without HTTP](idempotency.md#without-http-run).
