---
"@vantedev/groundwork": minor
---

**`@vantedev/groundwork/http`: the route wrappers for any server built on `Request` and `Response`,** such as `Bun.serve`, Deno, Hono or Elysia. `createHttpHelpers(gw)` gives `withApiKey`, `withRateLimit`, `withIdempotency` and `clientIp`, which work like the Next.js helpers, with the API key passed to nested wrappers and the handler in `extras`. The subpath also exports `jobsRoute` and `getClientIp`.

```ts
const { withApiKey } = createHttpHelpers(gw);

Bun.serve({
  routes: {
    "/v1/notes": { POST: withApiKey(["notes:write"], async (request, { apiKey }) => Response.json(await createNote(apiKey, request))) },
  },
});
```

A second argument the server passes, such as Bun's `server`, reaches `extras` only if it's a plain object.

`apiKeys.missingScopes(key, scopes)` lists the scopes a verified key doesn't grant, `resource:*` included, without a query. It's for checking scopes per procedure after verifying once per request, as in the tRPC middleware in [docs/http.md](https://github.com/kaanxsrd/groundwork/blob/main/docs/http.md#trpc).

The new guide [docs/backend.md](https://github.com/kaanxsrd/groundwork/blob/main/docs/backend.md) shows groundwork in a Discord bot or any long-running Bun process. It covers shared command cooldowns, strikes, schedules in your time zone, temp bans and reminders as jobs, debouncing, duplicate gateway events, an audit trail for dashboard changes, API keys for the bot's API, and dashboard jobs with progress.
