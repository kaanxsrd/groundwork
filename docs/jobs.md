# Background jobs

Typed background jobs and schedules on your Postgres. Jobs live in a table in your Drizzle schema and are enqueued inside your transaction. They're claimed in batches by any number of workers, retried with jittered backoff, and recovered automatically when a worker dies. A worker can run as a long-lived process or, for serverless, as a budgeted run from cron or an HTTP request.

**When to use something else:** this is a small, dependable job queue, not a workflow engine. If you need job dependencies, fan-out/fan-in, or tens of thousands of jobs a second, use [pg-boss](https://github.com/timgit/pg-boss) or [graphile-worker](https://worker.graphile.org).

## Quickstart

1. Export the tables and generate a migration ([table factories](schema.md)):

   ```ts
   export const { jobs, jobSchedules } = groundworkTables();
   ```

2. Define jobs once, at module scope:

   ```ts
   import { z } from "zod";

   export const sendReceipt = gw.jobs.define("email.receipt", {
     schema: z.object({ orderId: z.string() }), // any Standard Schema: zod, valibot, arktype…
     maxAttempts: 5,
     async run({ orderId }, { signal, attempt }) {
       await mailer.sendReceipt(orderId, { signal });
     },
   });
   ```

3. Enqueue in the transaction that makes the change. If it rolls back, the job never existed:

   ```ts
   await db.transaction(async (tx) => {
     await tx.insert(orders).values(order);
     await sendReceipt.enqueue({ orderId: order.id }, { tx, dedupeKey: `receipt:${order.id}` });
   });
   ```

4. Run a worker:

   ```ts
   // scripts/worker.ts
   const stop = new AbortController();
   for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop.abort());
   await gw.jobs.work({ concurrency: 4, signal: stop.signal });
   ```

   On serverless, call `await gw.jobs.runOnce({ budget: "10s" })` from a cron-triggered route instead.

   Using only jobs? `createJobs({ db, table: jobs, schedulesTable: jobSchedules })` from `@vantedev/groundwork/jobs` does the same as `gw.jobs` and needs no secret. It takes `lease`, `workerId` (each running process needs its own; the default is unique), `clock` and `logger`; `random` replaces the jitter source in tests. Unlike `gw.jobs`, it doesn't add groundwork's cleanup schedules.

## Defining jobs

```ts
gw.jobs.define(type, { schema, run, maxAttempts, backoff, timeout, priority, concurrencyKey, onExhausted });
```

| Option | Default | Meaning |
| --- | --- | --- |
| `schema` | none | A [Standard Schema](https://standardschema.dev). The payload is checked on enqueue, and again before running; `run` gets the schema's output. Without a schema, annotate `run`'s parameter to type `enqueue`. |
| `run(payload, context)` | required | The handler. What it returns is stored as the job's `result`, which is handy for stats. |
| `maxAttempts` | 5 | Tries before the job fails for good, up to 2,147,483,646. |
| `backoff` | `{ base: "30s", max: "1h" }` | The wait before a retry is random between 0 and `min(max, base × 2^(attempt−1))` ("full jitter"), so failures don't retry in lockstep. A failed job's `runAt` says when it runs again. Or a fixed ladder, `{ delays: ["30s", "2m", "10m", "30m", "1h"] }`: after the n-th failure, wait the n-th delay exactly, and once the list runs out, repeat the last. |
| `timeout` | `"5m"` | After this, `context.signal` aborts and the attempt counts as a failure. `false` for no timeout. |
| `priority` | 0 | Higher runs first. |
| `concurrencyKey` | none | Jobs with the same key run [one at a time](#one-at-a-time-per-key): a string for the whole type, or a function of the payload, such as ``(payload) => `guild:${payload.guildId}` ``. |
| `onExhausted(payload, failure, context)` | none | Called once when the last attempt fails, for example to mark a notification as undeliverable. |

`context` has `id`, `type`, `attempt` (1 on the first try), `maxAttempts`, `createdAt` and `signal`. Pass `signal` to `fetch` and database calls, so a timed-out job actually stops.

**Progress:** `context.progress(value)` stores any JSON value, such as `{ done, total, message }`, that `get(id)` and `list()` return as `progress` while the job runs and after it finishes. A dashboard that started a job can poll `get(id)` to show how far it got. Each call replaces the last one and is one UPDATE, so report every second or so rather than for every item. It resolves `false` if this worker no longer holds the job. A retry starts from `null` again, so an earlier attempt's progress never shows.

```ts
const rebuild = gw.jobs.define("roles.rebuild", {
  async run({ guildId }: { guildId: string }, { progress }) {
    const members = await listMembers(guildId);
    for (const [index, member] of members.entries()) {
      await syncRoles(member);
      if (index % 50 === 0) await progress({ done: index, total: members.length });
    }
    await progress({ done: members.length, total: members.length });
  },
});
```

`progress` needs the `progress` column, which 1.1.0 added to `gw_jobs`. groundwork keeps working before you apply that migration: `get()` and `list()` report `progress: null`, and only `context.progress()` throws, with an `invalid_config` error that says to migrate. Your own Drizzle queries on the jobs table, such as `db.select().from(jobs)`, name every column, so they fail until it's applied.

**Payloads are stored as JSON.** Dates become ISO strings and bigints become strings. Use `z.coerce.date()` (or your library's equivalent) when a payload carries dates. A stored payload that fails the schema (written by an older release, say) fails at once without retrying, since it never would pass. The same goes for a schema whose `validate` throws, so keep it pure: no database or network calls that can fail for a passing reason.

## Enqueueing

```ts
await job.enqueue(payload, { tx, runAt, delay, priority, dedupeKey, maxAttempts, concurrencyKey });
// → { id, created }
```

- `tx`: enqueue inside your transaction.
- `runAt` / `delay`: not before a time, or not before `"10m"` from now.
- `concurrencyKey`: overrides the type's [key](#one-at-a-time-per-key) for this job; `null` runs it without one.
- `dedupeKey`: while a job of the same type and key is pending or running, enqueueing it again returns that job (`created: false`) instead of adding another, even under concurrent enqueues. Once the job finishes, the key is free again. For "only ever once" (one receipt per order, forever), record that in your own table, in the same transaction.
- `replace: true` (with `dedupeKey`) debounces instead: the pending job with that key takes this call's payload, timing, priority and `maxAttempts`, and keeps its id (`created: false`). Each change pushes the job back, so it runs once, after things settle:

  ```ts
  await sendDigest.enqueue({ userId }, { dedupeKey: `digest:${userId}`, delay: "5m", replace: true });
  ```

  If the job with that key is already running, it keeps running but gives up the key, and this call enqueues a new job (`created: true`): the running one may have read its data already, so the latest change still gets a run. With several workers the two can overlap. The running job's current attempt becomes its last, so its out-of-date payload is never retried after the new one: if it fails, it fails for good, and `onExhausted` runs as usual. A running job whose worker has stopped (its lease ran out) is replaced like a pending one.

  A replaced job starts again from attempt 1, so `context.attempt`, the backoff and `retry(id)` treat the new payload as a new job. A running job that gave up its key has its attempts set to its `maxAttempts` (as graphile-worker does), so `retry(id)` still gives it its full `maxAttempts`, but it runs that job's out-of-date payload, perhaps after the newer job. This is graphile-worker's "replace" mode. `enqueueMany` doesn't take `replace`.

### Many at once

`enqueueMany` enqueues up to 1,000 jobs of one type in one statement, instead of one round trip each. Each job takes `enqueue`'s options, except `tx`, which applies to the whole call:

```ts
const results = await sendReceipt.enqueueMany(
  orders.map((order) => ({ payload: { orderId: order.id }, dedupeKey: `receipt:${order.id}` })),
  { tx },
);
// → [{ id, created }, …], in the same order as the jobs
```

- Every job is checked before anything is sent, so one bad job enqueues none. The error says which: `jobs[2]: Invalid payload for job type "email.receipt": …`.
- `dedupeKey` works as it does for `enqueue`, including between jobs in the same call: the first one is created, and the others get its id with `created: false`.
- For more than 1,000 jobs, call it once per 1,000, in the same `tx` if they should commit together.

## One at a time per key

Jobs that share a concurrency key never run at the same time, on any worker, whatever their type. Jobs with other keys, and jobs without one, run alongside them as usual:

```ts
const syncRoles = gw.jobs.define("roles.sync", {
  concurrencyKey: (payload: { guildId: string }) => `guild:${payload.guildId}`,
  async run({ guildId }) {
    await syncGuildRoles(guildId); // two syncs of one guild would fight over its roles
  },
});

await syncRoles.enqueue({ guildId }); // as often as you like: they queue up per guild
```

- **The key:** a string gives every job of the type the same key, so the type runs one job at a time. A function gets the payload as it was enqueued; returning `null` or `undefined` runs that job without a key. `enqueue`'s and `enqueueMany`'s `concurrencyKey` overrides it for one job. A key is up to 500 characters, compared exactly.
- **Across types:** keys are shared by every type, so `` { concurrencyKey: `account:${id}` } `` on a charge job and a refund job keeps the two from running at once for one account.
- **Order:** of the due jobs with a key, a worker takes the first in priority order, and the others wait until it finishes, fails or is retried later. When several workers claim at the same moment, a later job can win the key, so don't rely on the order. A job waiting for its key doesn't hold up others: a worker claims past it.
- **Crashes:** a running job holds its key until it finishes, also when its worker died. Once its lease runs out it's due again itself, and the next worker to claim it takes the key with it, before any other job with that key.
- **Workers:** the worker that finishes a job claims the next one for its key at once. With `notify` on, other workers aren't woken for it, so if only another worker runs that job's type, it starts within that worker's poll.
- **Under the hood:** the claim skips keys that have a running job and takes one job per key, and a unique index on running jobs' keys settles two workers claiming the same key at the same moment: the loser claims again.

`concurrencyKey` needs the `concurrency_key` column and its index, which 1.5.0 added to `gw_jobs`. Until you apply that migration, everything else works, and enqueueing a job with a key throws an `invalid_config` error that says to migrate. Workers look for the column again every minute, so they start using it without a restart. Your own Drizzle queries on the jobs table name every column, so they fail until it's applied.

For work that isn't a job, such as a request that must not run twice at once, use a [lock](locks.md).

## How jobs run

- **Claiming:** a worker claims up to `concurrency` jobs in one statement, using `FOR UPDATE SKIP LOCKED` (so workers never wait on each other), ordered by priority and due time through a partial index. A job whose [concurrency key](#one-at-a-time-per-key) is taken waits.
- **Leases:** a claimed job is leased to its worker (`lease`, default `"1m"`), and the worker renews the lease while the handler runs. If the worker dies, the lease runs out and another worker picks the job up. There's no fixed "stale after 5 minutes" rule.
- **Fencing:** each claim bumps the job's `claims` count, and only the worker holding the latest claim can complete or fail it. A worker that froze and wakes up late can't overwrite the result of the worker that took over. `claims` never goes down, unlike `attempts`, which a replace or `retry` starts again, so this holds even when the attempt number comes round again. If its lease is lost, the handler's `signal` aborts.
- **Failures** are retried with backoff until `maxAttempts`, then the job is marked `failed` and `onExhausted` runs. A job whose worker died during its last attempt also fails, rather than running again.
- **At least once:** a worker can finish the work and die before recording it, and then the job runs again. Make handlers idempotent, for example with an idempotency key on the email provider, or by checking your own state first.

Failures are logged as warnings (and errors when exhausted) with the type, id, attempt and error message. Payloads are never logged.

## Workers

```ts
await gw.jobs.work({ concurrency: 4, pollInterval: "1s", signal });
```

`work` keeps `concurrency` jobs running. It looks for more whenever one finishes, and every `pollInterval` while idle. Aborting `signal` stops it claiming; the promise resolves when running jobs have finished, with a summary (`claimed`, `completed`, `retried`, `failed`, `scheduled`). If the database is unreachable it logs once and keeps retrying.

```ts
const summary = await gw.jobs.runOnce({ budget: "10s", concurrency: 4 });
```

`runOnce` processes due jobs and schedules until nothing is due or the budget is spent, then waits for running jobs to finish. Use it from cron, from an HTTP route, or right after a request (vante.app's "kick"), for example in Next.js `after()`. Keep job timeouts below your platform's request limit.

### Waking workers at once

By default an idle worker looks for jobs every second: a new job waits up to a second, and an idle worker sends a query every second, over 86,000 a day. With `notify`, enqueueing wakes it instead, through Postgres `LISTEN`/`NOTIFY`:

```ts
const gw = createGroundwork({ db, tables, secret, jobs: { notify: true } });
await gw.jobs.work({ signal }); // starts new jobs within milliseconds, and polls every 30 seconds
```

- **Enqueueing** (`enqueue`, `enqueueMany`, a replace, `retry`, `trigger`) sends a notification with the job's type, in the same statement. Inside your transaction, Postgres sends it when the transaction commits, and never if it rolls back. A duplicate that `dedupeKey` turned away sends none.
- **`work()`** listens on a connection of its own. While it listens, an idle worker sleeps until a notification for a type it runs, or until the next delayed job, retry, lease or schedule is due (it asks the database when that is), or until `pollInterval` passes, whichever comes first. `pollInterval` is only a safety net then, and defaults to `"30s"`.
- **When it can't listen**, it polls as it does without `notify`, every `pollInterval` (default `"1s"`): until the connection is up, while it reconnects, and for good if the client can't listen at all (it logs a warning once). When it listens again, it looks for jobs at once, as notifications sent meanwhile went to no one. A notification only wakes a worker, which then claims as usual, so a lost one can delay a job until the next poll, but never lose it.
- **Set `notify` on every process** that enqueues or runs jobs. One that enqueues without it sends nothing, and workers find its jobs at their next poll.
- **Changing the table yourself** sends nothing either, such as a test that makes a job due with an `update` of `run_at`. Send what enqueueing sends, the job's type on the table's channel: `with due as (update gw_jobs set run_at = now() where … returning type) select pg_notify('gw_jobs', type) from due`.

It needs a driver that can listen:

| Driver | Listens |
| --- | --- |
| `postgres` (postgres-js) | Yes, on one extra connection it reconnects itself. |
| `Bun.SQL` | Yes, on one extra connection it reconnects itself, in Bun versions whose `SQL` has `listen()`. |
| `pg` (node-postgres) | With a `Pool`: the worker borrows one of its connections while it runs, so give the pool one more. Not with a single `Client`. |
| Neon's HTTP driver, PGlite, anything else | No: the worker polls. |

Two things to know:

- **Use a direct connection, not a transaction pooler.** PgBouncer in transaction mode (Neon's `-pooler` URLs, Supabase's port 6543) can't hold a `LISTEN`: it seems to work, but notifications don't reliably arrive, which leaves the worker with its 30-second poll. Give the worker's `db` the direct URL, or set `pollInterval` back to `"1s"`.
- **The cost is on commit.** Postgres serialises the commits of transactions that notify, so at thousands of enqueues a second, `notify` can slow enqueueing down; leave it off there. The channel is the jobs table's name, such as `gw_jobs` (a table in a schema gets a hashed name), so two groundwork setups in one database don't wake each other.

## Schedules

Every so often, or on cron slots in a time zone:

```ts
gw.jobs.schedule("security.scan", { every: "1m" }, async ({ scheduledAt }) => {
  return { scanned: await runSecurityScan() };
});

// Mondays at 00:00 in Istanbul.
gw.jobs.schedule("staff.report", { cron: "0 0 * * 1", timezone: "Europe/Istanbul" }, async ({ scheduledAt }) => {
  await postWeeklyReport({ weekEnding: scheduledAt });
});
```

- **Once per tick, cluster-wide:** a tick is claimed by moving the schedule's `next_run_at` forward with a conditional update, so of all your instances exactly one runs it.
- **A tick runs as a job** (`schedule:<name>`), so it gets retries (3 by default), timeouts, history, `result` and health like any other job.
- **No overlap:** a tick is skipped while the previous one is still pending or running.
- **Timing:** a new schedule runs at once; after that, ticks keep to a grid `every` apart, so lag from polling doesn't add up. A tick is due up to `min(every / 10, 5s)` early, so a cron that calls `runOnce` on the same period never misses one by arriving a moment before the slot. If whole slots are missed because nothing ran, the next tick runs at once and the grid restarts from there; missed ticks aren't replayed. `gw.jobs.trigger(name)` makes it due now and restarts the grid.
- **Cron:** five fields (minute, hour, day of month, month, day of week) with `*`, numbers, ranges (`1-5`), lists (`1,15`), steps (`*/15`, `0-30/10`) and names (`jan`, `mon`; Sunday is 0 or 7), or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. When both day fields are restricted, a day matching either runs, as in standard cron. `timezone` is an IANA name and defaults to `"UTC"`, not the server's zone, so a schedule doesn't move when the server does.
  - A slot never runs before its time: unlike an `every` tick, it isn't due early, so a worker polling a moment before midnight leaves a midnight slot to its next poll. The first run is the next slot, not the moment the schedule is defined. Changing the expression or the zone moves the next run to the new next slot.
  - A slot missed while nothing was running runs **once** when a worker is back, however many were missed. Its `scheduledAt` is the slot it missed (the earliest, if several), so a weekly report knows which week it's for, and a handler that shouldn't run late can compare it with now and return.
  - Daylight saving: a local time that doesn't exist that day (when the clocks go forward) is skipped, and one that happens twice (when they go back) runs once, the first time.
  - `trigger(name)` runs it now; the next run is then the next slot.
- **History:** `gw.jobs.list({ schedule: name })` lists a schedule's runs, newest first. Each record's `schedule` is the schedule's name (`null` for enqueued jobs). To run one now and read its result, `trigger(name)`, then `runOnce()`, then `list({ schedule: name, limit: 1 })`.

With rate limiting set up, `createGroundwork` registers `groundwork.rate-limit-cleanup` (hourly `gw.rateLimit.cleanup()`) for you, and with idempotency keys, `groundwork.idempotency-cleanup`. They show in `health()` and `list()` next to yours. Turn them off with `jobs: { rateLimitCleanup: false, idempotencyCleanup: false }`.

## Operations

| Method | Effect |
| --- | --- |
| `get(id)`, `list({ type, schedule, status, since, until, limit, after })` | Job records, newest first: status, attempts, `lastError`, `result`, `progress`, timestamps. For the next page, pass the last record of this one as `after`: `list({ ...filter, after: page.at(-1) })`. |
| `retry(id)` | Runs a failed or cancelled job again from attempt 1. |
| `cancel(id)` | Cancels a pending job. Running jobs can't be cancelled. |
| `handle.cancel({ dedupeKey, tx })` | Cancels the pending job of that type enqueued with `dedupeKey`, such as the unban of a temp ban lifted early. Returns whether there was one; a running job isn't cancelled. With `tx`, only if your transaction commits. The key is free again afterwards. |
| `prune({ completedOlderThan: "7d", failedOlderThan: "30d" })` | Deletes finished jobs, in batches. The only way groundwork removes jobs. |
| `health()` | Per type: `pending`, `running`, `failedLast24h`, `oldestPendingAgeMs` (how long the oldest due job has waited), `lastSuccessAt`. Per schedule: next and last runs, last success, failure and error, `cron` and `timezone` (or `null`), `every` (for a cron schedule, the longest gap between two runs), and `healthy` (a success within three of those intervals). |

Schedule pruning yourself, for example:

```ts
gw.jobs.schedule("jobs.prune", { every: "1d" }, () => gw.jobs.prune({ completedOlderThan: "7d", failedOlderThan: "30d" }));
```

## Tracing

With `opentelemetry` set, each enqueue and each run is a span, and a run continues the trace of the request that enqueued it. See [Tracing with OpenTelemetry](tracing.md).

## Drivers

Every statement the worker runs (claim, renew, complete, fail, tick) is a single statement. It doesn't rely on interactive transactions, and enqueueing in a transaction uses yours. CI tests the `postgres` and `pg` drivers and `Bun.SQL`.

## Replacing a hand-rolled queue

- **vante.app:**
  - `enqueueJob(type, payload)` becomes a `define` handle's `enqueue`, and the handler's `run`/`onExhausted` carry over as they are.
  - `scripts/worker.ts` becomes `work({ signal })`.
  - `claimInterval("security.scan", 60_000)` becomes `schedule("security.scan", { every: "1m" }, …)`.
  - `kickBackgroundWork` becomes `runOnce` in `after()`.
  - What changes: batches instead of one job at a time, leases instead of the 5-minute stale-lock rule, and jittered, capped backoff.
- **VaultDrop:**
  - Each entry of `JOBS` (`everySeconds` + `run` returning stats) becomes a `schedule`; the stats land in the tick's `result`.
  - `jobHealth()` becomes `health().schedules`, `recentJobRuns()` becomes `list({ schedule: names })`, and `?job=<name>` becomes `trigger(name)` then `runOnce()`.
  - Retries become the schedule's `maxAttempts`, without blocking the run.
