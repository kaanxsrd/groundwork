---
"@vantedev/groundwork": minor
---

**Bun's built-in clients are supported and tested.** groundwork runs on `Bun.SQL`, through `drizzle-orm/bun-sql`, and its Redis rate-limit store takes Bun's `RedisClient` with a one-line adapter:

```ts
const store = redisStore({
  client: { eval: (script, keys, args) => redis.send("EVAL", [script, String(keys.length), ...keys, ...args]) },
});
```

CI now runs the whole integration suite on Bun.SQL as well as on postgres-js and pg, and the Redis store's conformance tests on Bun's client as well as on ioredis and node-redis.

One fix made this work: Bun.SQL reports a Postgres error's SQLSTATE in `errno`, not `code`. groundwork read only `code`, so on Bun it couldn't recognise a unique violation (the retry when two new API keys collide) or a missing column (the "migrate your jobs table" message).
