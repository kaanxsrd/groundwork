# @vantedev/groundwork

## 1.7.0

### Minor Changes

- 430e527: **Quotas on counters:** `consume(subject, { limit, amount, tx })` counts a use only if the bucket's total stays within `limit`, in one statement, so uses at the same moment never get past it. It returns `{ allowed, used, limit, remaining, resetsAt }`, where `resetsAt` is when the bucket ends in the counter's time zone. `usage(subject, { limit })` gives the same without counting.
  
  ```ts
  const generations = gw.counters.counter({ name: "ai.generations", period: "month" });
  const quota = await generations.consume(org.id, { limit: PLANS[org.plan].generations });
  if (!quota.allowed) return Response.json({ resetsAt: quota.resetsAt }, { status: 429 });
  ```
- 430e527: **Tracing with OpenTelemetry.** Pass your `@opentelemetry/api`, and groundwork records spans in your app's traces:
  
  ```ts
  import * as otel from "@opentelemetry/api";
  
  const gw = createGroundwork({ db, tables, secret, opentelemetry: otel });
  ```
  
  - Jobs: an `enqueue <type>` producer span per `enqueue()` or `enqueueMany()`, and a `process <type>` consumer span per attempt, with OpenTelemetry's messaging attributes and the outcome. A run continues the trace of the request that enqueued it, through a new nullable `trace_context` column on `jobs`; until the migration adds it, jobs work as before and runs start traces of their own.
  - `groundwork.rate_limit.check`, `groundwork.api_key.verify`, `groundwork.idempotency.handle` and `.run`, `groundwork.lock.run` and `.acquire`, and `groundwork.token.consume`, `.check` and `groundwork.code.consume`, with what happened as attributes. Spans never carry secrets, keys, tokens, codes or rate-limit subjects.
  - groundwork doesn't depend on OpenTelemetry: it uses the module you pass. Each `create*` function takes the same option.
  
  See [the tracing guide](https://groundwork.vante.app/docs/tracing).

## 1.6.0

### Minor Changes

- 514edaf: **`groundwork locks` in the CLI:** lists who holds which lock and until when (`--all` adds free ones), shows one with `show <name>`, and frees a stuck holder's lock with `release <name>`, after asking.
- 514edaf: **One-time tokens and codes: `gw.tokens`.** For password resets, email changes, invites, magic links and codes a person types, kept in a new `tokens` table:
  
  ```ts
  const passwordReset = gw.tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
  const { token } = await passwordReset.issue(user.id, { data: { email: user.email } });
  const result = await passwordReset.consume(token, { tx }); // { ok: true, subject, data } or { ok: false, reason }
  
  const emailCode = gw.tokens.defineCode("email.verify"); // six digits, ten minutes, five tries
  const checked = await emailCode.consume(email, typedCode); // "wrong_code" with attemptsLeft
  ```
  
  - Only an HMAC of each token or code is stored, with a key derived from the app secret. After a secret rotation, ones issued under `previousSecrets` keep working until they expire.
  - A token works at most `maxUses` times (default 1), even when used at the same moment. `consume({ tx })` only counts if your transaction commits; `check()` looks without using it.
  - A code only works with its subject, ignores spaces and dashes, and stops working after `maxAttempts` wrong guesses, even guesses that arrive at once. A new code replaces the subject's previous one. `alphabet: "alphanumeric"` leaves out look-alike characters and matches in any case.
  - Failures say why: `not_found`, `expired`, `used`, `revoked`, and for codes `wrong_code` and `too_many_attempts`.
  - `revoke({ id } | { subject })`, `list(subject)` and `gw.tokens.revokeAll(subject)`; `createGroundwork` cleans up spent tokens hourly as `groundwork.tokens-cleanup`.
  
  Export `tokens` from your schema (`const { tokens } = groundworkTables()`) and generate its migration. On its own: `createTokens` from `@vantedev/groundwork/tokens`. See [the tokens guide](https://groundwork.vante.app/docs/tokens).

## 1.5.0

### Minor Changes

- 5b5ec01: **Distributed locks: `gw.locks`.** One holder per name across every process, kept in a new `locks` table:
  
  ```ts
  const outcome = await gw.locks.run("reports.rebuild", ({ signal }) => rebuildReports({ signal }));
  if (!outcome.acquired) return Response.json({ running: true }, { status: 409 });
  ```
  
  - `run()` renews the lease every third of its `ttl` (default `"30s"`) while the function runs, releases the lock afterwards, and aborts its `signal` if the lock is lost. `wait: "10s"` queues up instead of giving up at once.
  - A crashed holder's lock frees itself when its lease ends. `acquire()` returns a `Lock` to `extend()` and `release()` yourself.
  - Each acquisition gets a higher fencing token, also after `cleanup()` deleted the lock, for writes that must never come from a holder that lost it.
  - `get`, `list` and `forceRelease` for operators; `createGroundwork` cleans up locks unused for a day, hourly, as `groundwork.locks-cleanup`.
  - Unlike advisory locks, they aren't tied to a connection, so they work through PgBouncer and Supavisor and show who holds them.
  
  Export `locks` from your schema (`const { locks } = groundworkTables()`) and generate its migration. On its own: `createLocks` from `@vantedev/groundwork/locks`. See [the locks guide](https://groundwork.vante.app/docs/locks).
- 5b5ec01: **Jobs that share a `concurrencyKey` run one at a time**, on any worker and across types, while jobs with other keys run alongside:
  
  ```ts
  const syncRoles = gw.jobs.define("roles.sync", {
    concurrencyKey: (payload: { guildId: string }) => `guild:${payload.guildId}`,
    run: ({ guildId }) => syncGuildRoles(guildId),
  });
  ```
  
  A string key covers the whole type; `enqueue` and `enqueueMany` take `concurrencyKey` to override it, or `null` for none. A job waiting for its key doesn't hold up other jobs, a running job keeps its key until it finishes (also when its worker died), and a unique index settles two workers claiming one key at the same moment. `get()` and `list()` return each job's `concurrencyKey`.
  
  It needs a new nullable `concurrency_key` column and a partial unique index on `gw_jobs`: generate the migration with drizzle-kit. Until it's applied, everything else works as before and only enqueueing with a key throws, with an `invalid_config` error that says so; workers pick the column up within a minute, without a restart. See [the jobs guide](https://groundwork.vante.app/docs/jobs#one-at-a-time-per-key).

### Patch Changes

- 5b5ec01: `runOnce()` no longer stops early when the last job in flight finishes while the worker is claiming: that job may have enqueued a follow-up, or freed a concurrency key, after the claim looked. The worker now claims once more before it returns.

## 1.4.0

### Minor Changes

- 4937115: **A `groundwork` command: generators, a setup check, ops from the terminal and a live dashboard.** It comes with the package and needs no other dependencies; under Node it connects with the `postgres` or `pg` your project has, under Bun with Bun's own client.
  
  ```sh
  npx @vantedev/groundwork make job email.receipt   # also schedule, settings, table, worker
  npx @vantedev/groundwork make route posts/[id]    # Next.js: also feature, jobs-route
  npx @vantedev/groundwork doctor                   # env, database, every column, jobs, LISTEN/NOTIFY
  npx @vantedev/groundwork jobs retry --failed
  npx @vantedev/groundwork ui                       # jobs, schedules, audit log and keys, live
  ```
  
  - `make` writes the code the docs recommend, with your project's import style, formats it with your Biome or Prettier, and never overwrites without `--force`. It finds your groundwork instance, database and schema by itself; `groundwork init` writes them to `groundwork.config.json` to change.
  - Your own templates go in `.groundwork/templates/<name>/`: a `files/` folder that mirrors the project, with `{{variables}}`, filters, conditions and loops, plus questions and lines to add to existing files in `template.json`. `builtins` in the config hides the built-in templates a project doesn't use.
  - `doctor` compares every groundwork table with the columns this version expects, so a missed migration shows up before a deploy. It exits 1 when a check fails.
  - `jobs`, `schedules`, `audit` and `keys` list, show, retry, cancel, enqueue, prune, trigger, follow, create, suspend and revoke, with `--json` for scripts. Keys made by the CLI are recorded in the audit log as the app records them.
  - `completion` prints shell completion for bash, zsh, fish and PowerShell, including your templates' names.
  
  See [the CLI guide](https://groundwork.vante.app/docs/cli).

## 1.3.0

### Minor Changes

- 094a50a: **Workers wake at once for new jobs, with `notify`.** Enqueueing sends a Postgres `NOTIFY` in the same statement (inside a transaction, when it commits), and `work()` listens for it on a connection of its own, so a new job starts within milliseconds instead of at the next poll:
  
  ```ts
  const gw = createGroundwork({ db, tables, secret, jobs: { notify: true } });
  await gw.jobs.work({ signal });
  ```
  
  While it listens, an idle worker also sleeps until the next delayed job, retry or schedule is due, so its poll is only a safety net and defaults to `"30s"` instead of `"1s"`. It listens with postgres-js, Bun SQL or a node-postgres `Pool`; with anything else, or while it reconnects, it polls as before. It's off by default, needs no migration, and `createJobs` takes it as `notify` too. Use a direct connection for the worker: a transaction pooler can't hold a `LISTEN`.

### Patch Changes

- 094a50a: `work()` no longer sleeps through what happened while it waited on the database. An abort then made it resolve only after one more `pollInterval`, and a job that finished then (and set a retry or enqueued a follow-up) waited for the next poll. Both now take effect at once.

## 1.2.0

### Minor Changes

- 53b2ad2: **Burst detection, in `@vantedev/groundwork/bursts` and as `gw.bursts`.** A detector trips when enough different members hit a scope within a window, such as a raid of joins, and stays tripped for `hold` while the burst goes on:
  
  ```ts
  const joins = gw.bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
  const raid = await joins.hit(guildId, memberId);
  if (raid.trippedNow) await alertModerators(guildId, raid.members);
  if (raid.tripped) await quarantine(memberId);
  ```
  
  Exactly one hit per trip gets `trippedNow`, even across processes, and hits made at the same moment can't slip under the threshold. `status()`, `reset()` and `cleanup()` complete it, and `createGroundwork` schedules the cleanup hourly as `groundwork.bursts-cleanup`. It needs the new `bursts` table: export it from your schema and generate its migration.
- 9876fc1: **Counters and leaderboards, in `@vantedev/groundwork/counters` and as `gw.counters`.** A counter adds numbers per subject in hour, day, week or month buckets in a time zone, or in one all-time total. It answers "how much today", "the last 90 days" and "the top 10 this week" with one query each:
  
  ```ts
  const earned = gw.counters.counter({ name: "economy.earned", period: "day", timezone: "Europe/Istanbul", keep: "100d" });
  await earned.add(`guild:${guildId}:user:${userId}`, 250); // returns the day's new total
  const board = await earned.top({ prefix: `guild:${guildId}:`, from: weekStart, limit: 10 });
  ```
  
  `series()` fills empty buckets with 0, for charts. `add()` returns the bucket's new total in the same statement, for caps. `keep` and `prune()` delete old buckets, and `createGroundwork` schedules the prune hourly as `groundwork.counters-prune`. It needs the new `counters` table: export it from your schema and generate its migration.
- 0f0ecf8: **Settings per scope, in `@vantedev/groundwork/settings` and as `gw.settings`.** Define a namespace with defaults and a Standard Schema, then read and patch the settings of a guild, a user or a team:
  
  ```ts
  const guildSettings = gw.settings.define("guild", { schema: GuildSettings, defaults: { prefix: "!", modRoles: [] }, cache: "30s" });
  await guildSettings.patch(guildId, { prefix: "?" }, { actor: { type: "user", id: userId } });
  const { prefix } = await guildSettings.get(guildId);
  ```
  
  Patches deep-merge (arrays are replaced, `null` brings back the default), the result is checked against the schema before it's stored, and concurrent changes to one scope are retried rather than lost. `version` rejects a stale form save with `conflict`. `onChange` sees every change with its before and after, and `createGroundwork` records them in the audit log once `audit.actions` includes `"settings.update"`. It needs the new `settings` table: export it from your schema and generate its migration.
- 78b9e09: Smaller additions:
  
  - **Pages:** `jobs.list()` and `apiKeys.list()` take `after`, the last record of the previous page: `list({ ...filter, after: page.at(-1) })`. Records created in the same millisecond are neither skipped nor repeated.
  - **`jobs.list({ until })`:** jobs created before a time, to go with `since`.
  - **A cost from `withRateLimit`'s key function:** return `{ subject, cost }` when a request uses more than one unit, such as a batch of events. Works in `/next` and `/http`.
  - **`outageRetry`:** how long the rate limiter skips a store that failed before trying it again (default `"5s"`), on `createRateLimiter` and `createGroundwork`'s `rateLimit`.
  - **`createRecordingLogger()`,** from `@vantedev/groundwork/testing`: a logger that keeps every line for assertions.
- 316960c: **Signed outbound webhooks, in `@vantedev/groundwork/webhooks` and as `gw.webhooks`.** Messages are queued as jobs (in your transaction if you like), signed the Standard Webhooks way with each endpoint's `whsec_…` secret, and retried with backoff for about a day:
  
  ```ts
  const gw = createGroundwork({ db, tables, secret, webhooks: { resolve: (id) => findEndpoint(id), onFailure } });
  await gw.webhooks.send(endpointId, { type: "order.paid", data: { orderId } }, { tx });
  ```
  
  Endpoints stay in your own table: `resolve(endpointId)` returns `{ url, secret, headers }` at delivery time. A 410 answer, a deleted endpoint or an invalid URL ends a message at once, and `onFailure` hears of every message given up on. Redirects aren't followed, and `checkUrl` lets you refuse a URL before it's used. If your users enter the URLs, docs/webhooks.md covers what else it takes to keep deliveries out of your own network. `verifyWebhook`, `signWebhook` and `generateWebhookSecret` cover the receiving side and work with any Standard Webhooks sender or receiver. Deliveries are jobs of type `groundwork.webhook`, so `gw.jobs.get()` and `gw.jobs.list()` show their attempts. No new table.

## 1.1.0

### Minor Changes

- 17c0d39: **A job can report its progress.** `context.progress(value)` stores any JSON value, such as `{ done: 40, total: 120 }`, and `jobs.get(id)` and `jobs.list()` return it as `progress`, so a dashboard can show how far a job it started has got. Each call replaces the last, and a retry starts from `null` again.
  
  ```ts
  gw.jobs.define("roles.rebuild", {
    async run({ guildId }: { guildId: string }, { progress }) {
      await progress({ done: 0, total: 120 });
    },
  });
  ```
  
  **The jobs table has a new nullable column, `progress`.** Run `npx drizzle-kit generate` (or `push`) and apply it. groundwork itself keeps working before you do, so you can deploy first: `get()` and `list()` report `progress: null`, and only `progress()` throws an `invalid_config` error that says to migrate. Your own Drizzle queries on the jobs table, such as `db.select().from(jobs)`, name every column, so they fail until it's applied.
- 2001e1f: **Bun's built-in clients are supported and tested.** groundwork runs on `Bun.SQL`, through `drizzle-orm/bun-sql`, and its Redis rate-limit store takes Bun's `RedisClient` with a one-line adapter:
  
  ```ts
  const store = redisStore({
    client: { eval: (script, keys, args) => redis.send("EVAL", [script, String(keys.length), ...keys, ...args]) },
  });
  ```
  
  CI now runs the whole integration suite on Bun.SQL as well as on postgres-js and pg, and the Redis store's conformance tests on Bun's client as well as on ioredis and node-redis.
  
  One fix made this work: Bun.SQL reports a Postgres error's SQLSTATE in `errno`, not `code`. groundwork read only `code`, so on Bun it couldn't recognise a unique violation (the retry when two new API keys collide) or a missing column (the "migrate your jobs table" message).
- 111456d: A job handle can cancel a pending job by its dedupe key, so code that enqueued it doesn't have to keep its id. With `tx`, the cancel only takes effect if your transaction commits:
  
  ```ts
  await unban.enqueue({ guildId, userId }, { dedupeKey: `unban:${guildId}:${userId}`, delay: "7d" });
  // The ban is lifted early:
  await unban.cancel({ dedupeKey: `unban:${guildId}:${userId}` });
  ```
  
  It returns whether there was such a job. A job that's already running isn't cancelled.
- 76418ba: **Schedules can run on cron slots in a time zone.**
  
  ```ts
  gw.jobs.schedule("staff.report", { cron: "0 0 * * 1", timezone: "Europe/Istanbul" }, ({ scheduledAt }) => postWeeklyReport(scheduledAt));
  ```
  
  Five fields with ranges, lists, steps and names, or `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly`. `timezone` is an IANA name and defaults to `"UTC"`. Like `{ every }` schedules, a slot is claimed once across all instances and runs as a job with retries. A slot never runs before its time, and the first run is the next slot, not the moment the schedule is defined. A slot missed while nothing was running runs once when a worker is back, with `scheduledAt` the missed slot. Daylight saving is handled: a skipped local time is skipped, and a repeated one runs once. No dependency was added, and no migration is needed.
  
  `health()`'s schedules have `cron` and `timezone` (`null` for `every` schedules), and for a cron schedule `every` is the longest gap between two runs.
- c6e367e: **`@vantedev/groundwork/http`: the route wrappers for any server built on `Request` and `Response`,** such as `Bun.serve`, Deno, Hono or Elysia. `createHttpHelpers(gw)` gives `withApiKey`, `withRateLimit`, `withIdempotency` and `clientIp`, which work like the Next.js helpers, with the API key passed to nested wrappers and the handler in `extras`. The subpath also exports `jobsRoute` and `getClientIp`.
  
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

## 1.0.0

### Major Changes

- 0dfc560: **groundwork 1.0: the API is stable.** From here on groundwork follows semver: a minor release adds, a patch fixes, and only a major breaks. [docs/releasing.md](https://github.com/kaanxsrd/groundwork/blob/main/docs/releasing.md#versions) says what counts as breaking. groundwork 1.x works with Drizzle 0.45; Drizzle 1.0 will come with groundwork 2.0, since the table types are tied to the Drizzle major. There's no migration in this release.
  
  What to update from 0.4:
  
  - **`runOnce({ budgetMs })` and `jobsRoute(gw, { budgetMs })` take `budget`, a duration:** `{ budget: "50s" }`. Passing `budgetMs` throws, with a message that names the new option.
  - **`verify()`'s failure result always has `missingScopes`, `rateLimit` and `quota`:** an empty list and `null` when they don't apply, as the success result has `rateLimit` and `quota`. Before, they were missing. Code that checks `=== undefined` needs `=== null`, or `.length === 0` for `missingScopes`.
  - **`ApiKeyEvent` is a union on `type`:** an `update` always has `before`, a `rotate` `grace`, and a `revoke` or `suspend` `reason` (`string | null`). Read them after narrowing on `type`.
  - **`RateLimitStore` is opaque:** stores come from `redisStore()` and `memoryStore()`, and `Policy`, `ConsumeInput` and `StoreState` are no longer exported. A store of your own was the one interface marked as unstable; it isn't supported in 1.x.
  - **`backoffDelayMs` is no longer exported.** A failed job's `runAt` says when it runs again.
  - **`enqueue(…, { replace: true })` throws a `GroundworkError` with the new code `conflict`** after losing every retry to concurrent enqueues of the same key, instead of a plain `Error`.
  
  Additions:
  
  - `jobsRoute`'s `secret` can be a function, called on the first request, so `next build` works without `CRON_SECRET`. Its `budget` and `concurrency` are checked when it's created, so a typo fails at startup instead of on every cron call.
  - `Groundwork`'s type parameters default to `string`, so a configured instance can be passed where a plain `Groundwork` is expected.

### Patch Changes

- e650179: groundwork works on a postgres-js client with a built-in column transform (`postgres.camel`, `postgres.pascal` or `postgres.kebab`). Before, such a client renamed the columns groundwork reads: a rate-limit check failed with "Expected a number from the database" and fell back to its in-memory store, and API keys, the audit log, jobs and idempotency failed too. Your JSON was never at risk, because groundwork already read job payloads, audit metadata and stored responses as text, which the transforms don't rename. A custom `transform` that renames columns some other way still isn't supported.
- c453016: Jobs: four fixes to how a worker runs them.
  
  - **A job whose handler succeeded is never retried because of its result.** Before, if the result couldn't be stored, the job counted as a failed attempt: it ran again, repeating its side effects, until it ran out of attempts and `onExhausted` reported work that was done. Such a result is now stored as `null`, with an error logged. A database error while recording the outcome leaves the job to its lease, as a crash would.
  - **A schema whose `validate` throws** (a transform calling `new Date(x).toISOString()` on an older payload, say) **fails the job at once**, with the real error as `lastError`. Before, the job sat in `running` until its lease ran out, its error was never logged, and `runOnce()` threw, so no other job in that call ran.
  - **One job's error no longer stops `runOnce()`** or the other jobs of a `work()` loop. It's logged, and the job runs again after its lease.
  - **`work()` no longer leaks memory while a job runs for a long time.** Every idle poll added a reaction to each running job's promise: at the default 1s poll, about 86,000 a day for one long job.
- 51ac842: A `cost: 0` check (a peek) no longer starts a fixed window, or restarts an expired one, in any store. It reads the state and writes nothing, as documented. Before, a peek on a new subject started its window, so the window ended earlier than the first real request's would have.
- c453016: Strings Postgres can't store no longer make a write throw. Postgres refuses `\u0000` in `text` and `jsonb`, and `jsonb` also refuses a lone surrogate: half of an emoji, which `text.slice(0, 100)` can leave, or which a client can send. An audit entry, a job's payload or result, or an API key's name, metadata or revoke reason with one used to throw, rolling back the caller's transaction with it. Now each is stored with U+FFFD (�) in its place, as text parameters already did for lone surrogates. Identifiers are refused with `invalid_argument` instead, in writes and in filters, because cleaning could make two of them the same, and a filter with the original value wouldn't find the row: a job's `dedupeKey`, an audit entry's actor and entity ids and types, request id and IP, an API key's `ownerId`, and an idempotency `scope`.

## 0.4.0

### Minor Changes

- b6f06da: **The jobs table has a new column, `claims`. Run `npx drizzle-kit generate` and apply the migration before you deploy this version.** It adds `"claims" integer DEFAULT 0 NOT NULL` to `gw_jobs`, which is instant in Postgres. Until it's applied, `runOnce()`, `get()` and `list()` throw an `invalid_config` error that says to migrate, and `work()` logs that error and keeps retrying.
  
  `claims` counts every time a worker claimed the job, and is now what fences workers: only the worker holding the latest claim can complete or fail a job, or renew its lease. Before, the attempt number did that. Since `retry(id)` starts `attempts` again from 0, a worker that stalled past its lease could find its attempt number current again under the same worker id, and complete a retried job with its old result. `claims` never goes down, so that can't happen. `attempts` is now only the count of tries, and job records have `claims` too.
  
  During a rolling deploy, instances still on 0.3 fence workers by attempt number, which a `replace` can change under them, and their `enqueue` can throw when a `replace` takes a key at the wrong moment. Start using `replace` once every instance runs this version. Each process also needs its own `workerId` (the default is unique): a 0.3 and a 0.4 process that share one can finish each other's jobs.
- d74d840: Job handles have `enqueueMany(jobs, { tx })`: up to 1,000 jobs of one type in one statement, each with `enqueue`'s options (`runAt`, `delay`, `priority`, `dedupeKey`, `maxAttempts`), and results in the same order. Every job is checked first, so one bad job enqueues none, and the error names it (`jobs[2]: …`). A `dedupeKey` also applies between jobs in the same call: the first is created, and the others get its id.
  
  ```ts
  await sendReceipt.enqueueMany(
    orders.map((order) => ({ payload: { orderId: order.id }, dedupeKey: `receipt:${order.id}` })),
    { tx },
  );
  ```
- 4073a05: `ipSubject(ip)`, from `@vantedev/groundwork/rate-limit`, is the subject to rate-limit an IP address by. An IPv6 address counts as its `/64` network, so a client can't escape a limit by sending each request from another address in it; `{ ipv6Prefix: 56 }` widens that. IPv4 addresses count one by one, and IPv4-mapped IPv6 (`::ffff:203.0.113.7`) counts as the IPv4 address. `null` passes through, so `withRateLimit(rule, (request) => ipSubject(clientIp(request)), handler)` works as before when there's no trusted proxy. The docs now use it in every IP example. Switching a rule to it starts that rule's counts over.
- 2cc678a: The app secret can be changed without invalidating API keys or idempotency keys: move the old one to `previousSecrets`, on `createGroundwork`, `createApiKeys` or `createIdempotency`.
  
  ```ts
  createGroundwork({ db, tables, secret: newSecret, previousSecrets: [oldSecret] });
  ```
  
  - API keys stored under a previous secret still verify, in the same single statement, and move to the new secret the first time they're used.
  - Idempotency keys stored under a previous secret are still replayed (or answered 409 or 422) until they expire, so a retry across the change doesn't run twice. While `previousSecrets` is set, each new key is stored under every secret, so during a rolling deploy two copies of a request on instances of either step still run once. A request that crashed under the old secret is taken over as before.
  - Rate limits start over.
  
  It takes a list, newest first, or a function that returns one on first use, as `secret` does. The core-concepts docs explain how to rotate with several instances (two deploys) and how to tell when the old secret can go. The use that moves a key off a previous secret or a `legacyHash` is now always recorded in `lastUsedAt`, even within a minute of the last one.
- 7f4240d: `enqueue(payload, { dedupeKey, replace: true })` debounces a job: the pending job with that key takes this call's payload, timing, priority and `maxAttempts`, and keeps its id (`created: false`). It starts again from attempt 1, so its backoff and `retry(id)` treat the new payload as a new job.
  
  ```ts
  await sendDigest.enqueue({ userId }, { dedupeKey: `digest:${userId}`, delay: "5m", replace: true });
  ```
  
  If the job with the key is already running, it keeps running without the key, and a new job is enqueued with the latest payload, so no change is lost. Its current attempt becomes its last (its `attempts` is set to its `maxAttempts`, as graphile-worker does), so its out-of-date payload is never retried after the new one. A running job whose worker has stopped is replaced like a pending one, and that worker can no longer complete it. Without `replace`, `dedupeKey` keeps the existing job as before.

### Patch Changes

- 5a87112: `enqueue` with a `dedupeKey` no longer throws "found neither a new job nor the duplicate it collided with" when the job it collided with commits just after the statement starts, and changes before it's looked up again:
  
  - If that job finished, or a `replace` took its key, the key is free, so the job is enqueued (`created: true`), as it would have been a moment later.
  - If another job with the key is pending or running by then, `enqueue` returns that one's id with `created: false`. An older finished job with the key is never returned.
- 634954d: A `maxAttempts` above 2,147,483,646, one less than the most the `attempts` and `max_attempts` columns hold, is refused when a job type or schedule is defined (`invalid_config`) or a job is enqueued (`invalid_argument`). Before, the type could be defined, and enqueueing failed in Postgres with "integer out of range".

## 0.3.2

### Patch Changes

- 889ab7e: JSON values (job payloads and results, audit `changes` and `metadata`, API-key scopes, IP and origin lists, and `metadata`) are sent to Postgres as text and cast to `jsonb` there, so every driver stores them as JSON. postgres-js runs `JSON.stringify` on parameters the server types as `jsonb`. Drizzle 0.45 turns that off on the postgres-js clients it wraps, but Drizzle 1.0 doesn't, and the JSON groundwork had already encoded was encoded twice: job payloads, results and audit changes were stored as JSON strings, and creating an API key failed with "cannot extract elements from a scalar". Nothing changes on Drizzle 0.45 or with node-postgres.

## 0.3.1

### Patch Changes

- 51bad95: `apiKeys.create()` fixes when recording the key fails (the audit entry, or your `onEvent`):
  
  - A unique violation from that hook no longer makes `create()` draw and insert another key. Only a collision on the new key's own prefix is retried.
  - Without a `tx`, the key it just inserted is deleted before the error is rethrown, so no active key is left whose plaintext nobody received.
  
  The docs no longer say changes are recorded in the same transaction without `tx`. groundwork only calls `db.execute()` and can't open one itself.
- b327209: `apiKeys.rotate()` retries when the new key's prefix collides with an existing one, as `create()` does, instead of failing with a raw database error. A per-key `rateLimit.limit` above 2,147,483,647 is rejected as an invalid argument instead of failing in Postgres.
- 4e7bb46: - A schedule run whose stored payload has no `scheduledAt` (a hand-written row, say) gets the job's creation time, not an Invalid Date.
  - If adding groundwork's cleanup schedules throws when `gw.jobs` is first used (a bad `idempotency.ttl`, say), later accesses throw too. Before, they returned an instance without the cleanup schedules.
- 7667db1: Job and idempotency leases are renewed every third of the lease, also for short leases. The interval used to be at least 1 second, so a `lease: "1s"` was renewed exactly as it ran out, and another worker could claim a job (or another request take over a key) while it was still running. A 2-second lease was renewed at half its length instead of a third.
- ebbfedc: Durations that drive a timer are capped at 24 days, the longest a `setTimeout` can wait, and anything longer is rejected when configured. Before, a job `timeout: "30d"` made every attempt time out after 1 ms. An oversized `lease`, `pollInterval` or rate-limit `timeout` made its timer fire every millisecond. The cap covers job and schedule `timeout`, jobs and idempotency `lease`, `work({ pollInterval })` and the rate limiter's `timeout`.
- fbd9d73: `jobs.work({ signal })` no longer adds an abort listener to `signal` on every idle poll. A long-running worker used to leak one listener per poll (about 86,400 a day at a 1-second poll), until Node warned about a possible memory leak.

## 0.3.0

### Minor Changes

- f2b0df8: Jobs and schedules take a fixed retry ladder: `backoff: { delays: ["30s", "2m", "10m", "30m", "1h"] }`. After the n-th failed attempt the job waits the n-th delay exactly, with no jitter, and once the list runs out the last delay repeats. It's checked when the job is defined: 1 to 100 valid durations, and not together with `base` or `max`. `BackoffOptions` is now a union of the two forms, so an interface that extended it needs to become a type.
- 392e465: Schedules keep to a grid and tolerate a caller that's slightly early. **This changes when schedules run:**
  
  - The next tick is the previous slot plus `every`, not the time the last tick ran plus `every`. Poll lag no longer adds up: a `"1m"` schedule under a worker polling every 5 seconds used to drift to roughly one tick every 60–65 seconds.
  - A tick is due up to `min(every / 10, 5s)` early. A cron that calls `runOnce` every minute, a moment before a `"1m"` schedule's slot, used to run it only every other minute. It now runs every time.
  - As before, missed slots aren't replayed: after an outage the next tick runs at once, and the grid restarts from there. `trigger(name)` restarts the grid too.

## 0.2.0

### Minor Changes

- 377fc30: `audit.query({ offset })` skips that many entries, for admin pages with page numbers, with `count()` for the total. Up to 100,000, and not together with `cursor`. Unlike cursors, offsets can show an entry twice or skip one while the log grows.
- 5191063: `jobs.list({ schedule })` lists one or more schedules' runs by name, and every job record has `schedule`, the schedule's name, or `null` for an enqueued job. The jobs docs also explain why an external cron on the same period as a schedule can run it only every other time.
- 1bda996: `secret` can be a function, called once on first use: the first rate-limit check, key hash or idempotency claim. You can create `gw` at module scope when the environment isn't set during `next build`, and a worker that only cleans up or runs jobs needs no secret. A plain secret is still checked at startup, and both forms derive the same keys. The docs now say that reusing an existing app secret, such as `BETTER_AUTH_SECRET`, is safe.
- 1f1b911: `pinoLogger(logger)` adapts pino, or any logger whose methods take `(context, message)`, to groundwork's `Logger`.
- 971ef36: `apiKeys.verify()` returns the checks behind its headers. On success, `rateLimit` and `quota` (`limit`, `remaining`, `resetAt`), or `null` when the key has none. On a `rate_limited` or `quota_exceeded` failure, the check that denied it. Apps that send their own rate-limit headers no longer parse groundwork's.

## 0.1.0

### Minor Changes

- d6c1960: Package skeleton: ESM-only subpath exports (`@vantedev/groundwork`, `/schema`, `/rate-limit`, `/audit`, `/api-keys`, `/jobs`, `/idempotency`, `/next`, `/testing`), with `drizzle-orm` as the only peer dependency. The root entry exports `GroundworkError`, `isGroundworkError` and the shared `Duration`, `Logger`, `Clock` and `Secret` types.
- ab377d2: Rate limiting, and the table factories it stores its counters in.
  
  - `@vantedev/groundwork/schema`: `groundworkTables({ prefix, schema })` returns Drizzle tables for your schema. The default prefix is `gw_`. When `schema` is set, the returned schema object must be exported too, so drizzle-kit generates `CREATE SCHEMA`.
  - `@vantedev/groundwork/rate-limit`: `createRateLimiter()` with fixed-window and token-bucket rules.
    - Each check is one SQL statement, correct under concurrency across app instances. Time comes from the database unless a `clock` is injected.
    - A request whose `cost` doesn't fit is denied and uses nothing.
    - Results include `RateLimit-Policy`, `RateLimit` (draft-ietf-httpapi-ratelimit-headers-11) and `Retry-After` headers.
    - If the store fails or times out (default `"1s"`), rules fall back to `onError: "memory" | "allow" | "deny"`. A circuit breaker stops retrying for 5 seconds, and the outage is logged once.
    - `reset()` can join a transaction. `cleanup()` deletes in batches.
    - `memoryStore()` and an optional `redisStore()`, which takes any client with `eval` and adds no dependency.
  - `createGroundwork({ db, tables, secret })` exposes the limiter as `gw.rateLimit`.
  - `@vantedev/groundwork/testing`: `createTestClock()`.
- 8a132d1: Audit log.
  
  - `groundworkTables()` now also returns `auditLog` (`gw_audit_log`). It is append-only: identity ids, `occurred_at` defaults to the transaction's `now()`, and every filter column is indexed together with `(occurred_at, id)`.
  - `@vantedev/groundwork/audit`: `createAuditLog({ db, table, actions, entityTypes?, redact?, redactDefaults? })`.
    - Actions and entity types are inferred from the config.
    - `record(event, { tx })` writes inside your transaction; `recordMany` writes up to 1,000 entries in one statement, all or none.
    - Events are validated before anything is sent, and recording throws rather than swallowing errors.
    - `changes` and `metadata` are redacted at any depth, using `DEFAULT_REDACT` plus your rules, and normalised to JSON.
    - `query()` uses keyset pagination on `(occurred_at, id)` and filters by action, actor, entity, request id, time range, literal text search, or any Drizzle `where`. It reads newest first, or oldest first with `order: "asc"`.
    - `count()` takes the same filters; `prune({ olderThan })` deletes in batches.
  - `diff(before, after, { ignore })` returns only the changed fields, as `[before, after]`.
  - `createGroundwork({ audit: { actions } })` exposes the log as `gw.audit`.
- e7b1e91: Scoped API keys.
  
  - `groundworkTables()` now also returns `apiKeys` (`gw_api_keys`). Only an HMAC of each key is stored, under a unique index. The table also keeps a partial index on the previous hash, used during rotation grace periods.
  - `@vantedev/groundwork/api-keys`: `createApiKeys({ db, table, secret, namespace, scopes, rateLimiter })`, or `gw.apiKeys` from `createGroundwork({ apiKeys })`.
    - Keys look like `<namespace>_<12 hex>_<43 base64url>` with a CRC32 checksum suffix. Typos and foreign keys are rejected without a database lookup, and keys without a checksum still verify.
    - Scopes are typed from the config and can be granted as `resource:*` wildcards.
    - `verify(request | headers | key, { scopes, ip, origin })` finds the key, current or within its rotation grace period, in one query.
      - It returns `{ ok: true, key, headers }`, or `{ ok: false, reason, status, response }`. Reasons: `missing`, `malformed`, `invalid`, `revoked`, `expired`, `suspended`, `ip_denied`, `origin_denied`, `forbidden_scope`, `rate_limited`, `quota_exceeded`.
      - The JSON response carries RFC 6750 `WWW-Authenticate` headers.
    - IPv4 and IPv6 CIDR allowlists, which also match IPv4-mapped addresses, and origin allowlists.
    - Per-key rate limit (default 60/min) and daily quota through the rate limiter.
    - Lifecycle: `create`, `update`, `rotate({ grace })`, `suspend({ for })`, `reinstate`, `revoke`, `delete`, `get`, `list`. Every method takes `{ actor, tx }`.
    - `lastUsedAt` and `lastUsedIp` are written at most once a minute, in the background (`waitUntil` hook).
    - `legacyHash` keeps keys from an older system working, and upgrades each one on first use.
    - `redactKeys(text)`.
  - With the audit log wired, every key change is recorded as `api_key.*`, which `gw.audit` accepts automatically. `apiKeyAuditEvent()` maps events for standalone use.
- 1761981: Background jobs and schedules.
  
  - `groundworkTables()` now also returns `jobs` (`gw_jobs`) and `jobSchedules` (`gw_job_schedules`).
    - Status is checked text, not an enum, so nothing extra has to be exported.
    - A partial claim index on `(priority desc, run_at, id)`, so a claim reads only the next few rows.
    - A partial unique index on `(type, dedupe_key)` while a job is pending or running.
  - `@vantedev/groundwork/jobs`: `createJobs({ db, table, schedulesTable, lease })`, or `gw.jobs` from `createGroundwork`.
    - `define(type, { schema, run, maxAttempts, backoff, timeout, priority, onExhausted })` returns a typed handle. Payloads are typed from a Standard Schema (zod, valibot, arktype…), which also validates them, or from `run`'s parameter.
    - `enqueue(payload, { tx, runAt, delay, priority, dedupeKey, maxAttempts })` returns `{ id, created }`.
    - Workers claim batches with `FOR UPDATE SKIP LOCKED` in one statement. Each job is leased, and the lease is renewed while the handler runs; a dead worker's jobs come back when its lease ends. The attempt number fences out late results from a worker that lost its lease.
    - Retries use capped exponential backoff with full jitter. Timeouts abort `context.signal`.
    - `work({ concurrency, pollInterval, signal })` finishes running jobs on abort. `runOnce({ budgetMs, concurrency })` is for cron and HTTP triggers.
    - `schedule(name, { every }, fn)`: each tick runs exactly once across instances, as a job, so it gets retries, history and health. Overlapping ticks are skipped. `trigger(name)` runs a schedule now.
    - `get`, `list`, `retry`, `cancel`, `prune`, and `health()`, which reports per-type queue stats and per-schedule last success, failure and health.
  - `createGroundwork` schedules `gw.rateLimit.cleanup()` hourly when rate limiting is set up.
- 5de6fdf: Idempotency keys and Next.js route helpers.
  
  - `groundworkTables()` now also returns `idempotencyKeys` (`gw_idempotency_keys`). Keys and request fingerprints are stored as HMACs; responses are stored as JSON text.
  - `@vantedev/groundwork/idempotency`: `createIdempotency({ db, table, secret, ttl, lease })`, or `gw.idempotency` from `createGroundwork`.
    - `handle(request, { scope, required, ttl, fingerprint }, handler)` follows draft-ietf-httpapi-idempotency-key-header-08. A completed 2xx or 3xx response is replayed with `Idempotent-Replayed: true`; reuse with a different body, path or method is a 422; a duplicate while the first request runs is a 409; a missing (when `required`) or malformed key is a 400. Errors aren't stored, so clients can retry.
    - Concurrent duplicates run the handler once. A running request holds its key with a lease that is renewed while it runs, so a crashed request frees its key within `lease` (default `"30s"`).
    - `Set-Cookie` and per-request headers are never stored.
    - `run({ scope, key, fingerprint }, fn)` does the same for anything that isn't an HTTP handler, and returns the stored JSON value, typed with `Jsonify<T>`.
    - `cleanup()` deletes expired keys. `createGroundwork` schedules it hourly once you use `gw.jobs` (`jobs: { idempotencyCleanup: false }` turns it off).
  - `@vantedev/groundwork/next`, with no dependency on `next`:
    - `createRouteHelpers(gw, { trustProxy })` returns `withApiKey(scopes, handler)`, `withRateLimit(rule, key, handler)`, `withIdempotency(options, handler)` and `clientIp(request)`. Wrappers nest, and what an outer one adds (`context.apiKey`) is typed in the ones inside.
    - `jobsRoute(gw, { secret, budgetMs, concurrency })`: a bearer-protected HTTP trigger for `gw.jobs.runOnce()`, for Vercel Cron and other schedulers. `?schedule=<name>` runs a schedule now.
    - `getClientIp(request, { trustProxy })` reads only the header you trust: `"vercel"`, `"cloudflare"`, or `{ header, hops }` for `X-Forwarded-For` behind your own proxies. The default, `"none"`, reads nothing.
  - `examples/next-app` uses every module in a Next.js 16 app.
- First public release, as `@vantedev/groundwork` (the unscoped name `groundwork` belongs to another package on npm). Import from `@vantedev/groundwork`, `@vantedev/groundwork/schema`, `@vantedev/groundwork/next` and the other subpaths. New guides cover testing your app and migrating from hand-rolled tables.
