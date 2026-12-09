---
"@vantedev/groundwork": minor
---

**Jobs that share a `concurrencyKey` run one at a time**, on any worker and across types, while jobs with other keys run alongside:

```ts
const syncRoles = gw.jobs.define("roles.sync", {
  concurrencyKey: (payload: { guildId: string }) => `guild:${payload.guildId}`,
  run: ({ guildId }) => syncGuildRoles(guildId),
});
```

A string key covers the whole type; `enqueue` and `enqueueMany` take `concurrencyKey` to override it, or `null` for none. A job waiting for its key doesn't hold up other jobs, a running job keeps its key until it finishes (also when its worker died), and a unique index settles two workers claiming one key at the same moment. `get()` and `list()` return each job's `concurrencyKey`.

It needs a new nullable `concurrency_key` column and a partial unique index on `gw_jobs`: generate the migration with drizzle-kit. Until it's applied, everything else works as before and only enqueueing with a key throws, with an `invalid_config` error that says so; workers pick the column up within a minute, without a restart. See [the jobs guide](https://groundwork.vante.app/docs/jobs#one-at-a-time-per-key).
