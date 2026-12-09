# groundwork docs

- [Core concepts](core-concepts.md): durations, the app secret, errors, logging and clocks. Shared by every module.
- [Table factories](schema.md): putting groundwork's tables in your Drizzle schema.
- [The CLI](cli.md): generators for jobs, routes, features and your own templates, a setup check, and the queue, audit log, API keys and locks from a terminal or a live dashboard.
- [Rate limiting](rate-limiting.md): fixed windows, token buckets, headers, failure modes, Redis.
- [Audit log](audit.md): recording in transactions, diffs, redaction, querying, retention, tamper resistance.
- [API keys](api-keys.md): key format, scopes, verification, rotation, allowlists, per-key limits, migration from vante.app.
- [Background jobs](jobs.md): defining and enqueueing jobs, workers, leases, retries, one job at a time per key, schedules, health.
- [Idempotency keys](idempotency.md): safe retries for HTTP handlers, webhooks and anything else, with stored responses.
- [Counters, quotas and leaderboards](counters.md): numbers per subject in hour, day, week or month buckets in a time zone, with series for charts, top-N leaderboards, and quotas that never go past their limit.
- [Settings](settings.md): settings per guild, user or team over defaults, checked against a schema, changed by merging patches, every change audited.
- [Burst detection](bursts.md): trips when enough different members hit a scope within a window, such as a raid, with exactly one alert per trip.
- [Distributed locks](locks.md): one holder per name across every process, with leases that free a crashed holder's locks and fencing tokens for safe writes.
- [One-time tokens and codes](tokens.md): password reset links, invites, magic links and email codes, stored as HMACs, used at most as often as allowed, with a cap on wrong guesses.
- [Webhooks](webhooks.md): signed outbound webhooks the Standard Webhooks way, queued in your transaction and retried for a day, with `verifyWebhook` for receivers.
- [Next.js route helpers](next.md): `withApiKey`, `withRateLimit`, `withIdempotency`, a cron route for jobs, and the client's IP.
- [HTTP helpers for any server](http.md): the same wrappers for `Bun.serve`, Deno, Hono and tRPC.
- [Bots and long-running backends](backend.md): cooldowns, strikes, schedules in your time zone, temp bans, debouncing, duplicate events and dashboard jobs, on Bun.
- [Testing your app](testing.md): real Postgres, the test clock, running jobs and calling routes in tests.
- [Tracing with OpenTelemetry](tracing.md): spans for jobs, rate limits, API keys, idempotency, locks and tokens, with each job's run in the trace of the request that enqueued it.
- [Migrating from hand-rolled tables](migrating.md): what to do with old data, module by module and app by app.
- [Releasing](releasing.md): for maintainers, how a version gets to npm with provenance.
- [API reference](api/README.md): every export of every entry point, with its options and types. Generated from the source with `bun run docs:api`.

[`examples/next-app`](../examples/next-app) shows every module in one app.
