# Groundwork plan

> **Working name.** Postgres-only, Drizzle-native building blocks for the plumbing every app rebuilds: rate limiting, audit logs, scoped API keys, background jobs and idempotency keys.
>
> Status: draft, 2026-11-19. This file is the source of truth. Update it as decisions are made.

## 1. Why this exists

The same pieces have been written again in almost every app I've built:

| Piece | Where it exists today | What's weak about it |
| --- | --- | --- |
| Rate limiting | `vante.app` (Postgres fixed window + memory fallback), `VaultDrop` (Postgres fixed window, hashed subjects, optional Redis), `bubblehouse-dk` (`app_rate_limit`), `Hookline` (Redis token bucket), `Faultline` (in-memory `Map`) | Five implementations. Faultline's only works inside one process. |
| Audit log | `vante.app` (`audit_logs`), `bubblehouse-dk` (`audit_log` with `changes`), plus audit code in `vante-new-frontend` and `Hookline` | Different columns everywhere, no shared diff or redaction |
| Scoped API keys | `vante.app` (prefix + HMAC + rotation grace + scopes + suspend), key tables in `VaultDrop` and `Hookline` | Only vante.app's is complete, and it can't be reused |
| Background jobs | `vante.app` (`jobs` + `SKIP LOCKED` + backoff + `scripts/worker.ts`), `VaultDrop` (runner + health + HTTP trigger), `bubblehouse-dk` (mail outbox + `run-jobs.ts`) | Claims one job at a time, untyped payloads, enqueue can't join a transaction, fixed stale-lock timeout, no jitter |
| Idempotency keys | `VaultDrop` | Only in one app |

**For me:** install one package instead of copying code, so a fix lands in every app.

**For everyone else:** many people self-host Next.js + Drizzle + Postgres. The existing options each cover one piece, and most need Redis or a hosted service:

- `rate-limiter-flexible` has a Postgres store, but it manages its own table outside Drizzle.
- `@upstash/ratelimit` needs Redis.
- `pg-boss` and `graphile-worker` run their own schema and migrations.
- Unkey is a service.
- better-auth's `apiKey` plugin ties keys to better-auth users.

**The pitch:** the tables live in *your* Drizzle schema, migrations go through *your* drizzle-kit, every write can join *your* transaction, every name is typed, and you don't need Redis.

## 2. Principles

1. **Postgres is the only infrastructure.** Redis can be an optional adapter, never a requirement.
2. **Tables live in the app's Drizzle schema.** The library exports table factories. The app re-exports them, and the app's drizzle-kit generates migrations. The library never runs DDL.
3. **Every write accepts a transaction** (`{ tx }`), so audit entries and enqueued jobs commit or roll back with the business change.
4. **Names are defined once and typed everywhere.** The app declares scopes, audit actions and job types, and TypeScript checks every use. Use `const` type parameters so callers never need `as const`.
5. **The core is framework-agnostic.** It takes Web `Request`/`Headers`. Next.js helpers live in a separate entry point.
6. **Secure by default:**
   - HMAC-hash API keys and rate-limit subjects (no raw keys, no raw IPs used as keys).
   - Use timing-safe comparisons.
   - Redact configured audit fields.
   - Never log secrets.
7. **Testable:** inject `clock` and `logger`, and use no global state outside an explicit memory fallback.
8. **Small:** `drizzle-orm` is the only peer dependency. Payload validation uses Standard Schema (types only), so zod, valibot and arktype all work.
9. **One database round trip on hot paths** (rate-limit check, key verify) wherever possible.

## 3. Non-goals for v1

- Auth, sessions and users (better-auth covers these).
- UI or dashboard components (maybe headless helpers later).
- MySQL, SQLite, D1 or edge runtimes.
- A hosted service.
- Competing with pg-boss at scale: no workflows, fan-out or cron-expression parser in v1.

## 4. Package layout

```
groundwork/
  src/
    index.ts        createGroundwork() wiring everything together
    schema/         table factories
    rate-limit/
    audit/
    api-keys/
    jobs/
    idempotency/
    next/           Next.js route helpers (no `next` import; see the Phase 5 log)
    testing/        fake clock, db reset, helpers for apps testing their own code
    internal/       durations ('15m', '90d'), HMAC/HKDF, CIDR matching, errors
  tests/
    unit/
    integration/    real Postgres via docker compose
  examples/
    next-app/       minimal Next.js app using every module
  docs/
```

Subpath exports: `groundwork`, `groundwork/schema`, `groundwork/rate-limit`, `groundwork/audit`, `groundwork/api-keys`, `groundwork/jobs`, `groundwork/idempotency`, `groundwork/next`, `groundwork/testing`. Each module also works standalone (`createRateLimiter({ db, table, secret })`). `createGroundwork` just wires them together. *Published as `@vantedev/groundwork` (decided 2026-11-20), so every subpath above is imported as `@vantedev/groundwork/…`.*

**Tooling** (match my other repos):

- Bun 1.4 for dev and tests, TypeScript strict at the same major as my apps, Biome.
- Build ESM + `.d.ts` with tsdown. If its declaration output doesn't work with our TypeScript version, use plain `tsc` (decide in Phase 0).
- `bun test`, and Postgres through `docker compose`.
- GitHub Actions CI:
  - full suite under Bun;
  - a smoke script against the built package under Node 22;
  - the oldest and newest supported Postgres majors;
  - both `postgres` (postgres-js) and `pg` (node-postgres) drivers.
- Changesets for versions and CHANGELOG, and npm publish with provenance.
- ESM only.

**Drivers:** accept any Drizzle `PgDatabase`. ~~The jobs module needs interactive transactions, so document that `neon-http` won't work for jobs (use the Neon websocket driver or a pooled TCP driver).~~ *Corrected in Phase 4: every groundwork statement is a single statement; only passing `{ tx }` needs a driver with transactions.*

## 5. API sketch (target developer experience)

```ts
import { groundworkTables } from "groundwork/schema";

export const { rateLimits, auditLog, apiKeys, jobs, jobSchedules, idempotencyKeys } =
  groundworkTables({ prefix: "gw_" });
```

```ts
import { createGroundwork } from "groundwork";
import * as tables from "@/db/schema/groundwork";

export const gw = createGroundwork({
  db,
  tables,
  secret: env.GROUNDWORK_SECRET,
  logger,
  audit: {
    actions: ["post.create", "post.update", "post.delete", "api_key.revoke"],
    redact: ["password", "token"],
  },
  apiKeys: {
    namespace: "vnt",
    scopes: { "posts:read": "Read posts", "posts:write": "Create and edit posts" },
  },
});
```

The single `secret` is split into per-purpose subkeys with HKDF (`rate-limit`, `api-keys`, `idempotency`). Secret rotation (`previousSecrets`) was a later feature; it landed after 0.3.2 (see the log). Without it, changing the secret invalidates every API key, so the docs must say so.

**Rate limiting**

```ts
const loginLimit = gw.rateLimit.rule({ name: "login:ip", limit: 5, window: "15m" });
const apiLimit = gw.rateLimit.rule({ name: "api", algorithm: "token-bucket", rate: 10, per: "1s", burst: 120 });

const result = await loginLimit.check(ip);
if (!result.allowed) return new Response("Too many attempts", { status: 429, headers: result.headers });
```

**Audit log**

```ts
await db.transaction(async (tx) => {
  const [before] = await tx.select().from(posts).where(eq(posts.id, id));
  const [after] = await tx.update(posts).set(input).where(eq(posts.id, id)).returning();
  await gw.audit.record(
    {
      actor: { type: "user", id: user.id },
      action: "post.update",
      entity: { type: "post", id },
      changes: diff(before, after),
    },
    { tx },
  );
});
```

**API keys**

```ts
const { key, record } = await gw.apiKeys.create({
  name: "CI deploy",
  scopes: ["posts:write"],
  ownerId: user.id,
  expiresIn: "90d",
});

const auth = await gw.apiKeys.verify(request, { scopes: ["posts:write"] });
if (!auth.ok) return auth.response;
auth.key.id;
```

`key` is shown once. Only the hash is stored. `auth.response` is a JSON 401/403/429 with the right headers.

**Jobs**

```ts
export const sendReceipt = gw.jobs.define("email.receipt", {
  schema: z.object({ orderId: z.string() }),
  maxAttempts: 5,
  async run({ orderId }, ctx) {},
});

await db.transaction(async (tx) => {
  await tx.insert(orders).values(order);
  await sendReceipt.enqueue({ orderId: order.id }, { tx, dedupeKey: `receipt:${order.id}` });
});

gw.jobs.schedule("rate-limit-cleanup", { every: "1h" }, () => gw.rateLimit.cleanup());

await gw.jobs.work({ concurrency: 4, signal });
```

`gw.jobs.work()` is the long-running worker. For serverless or cron, use the HTTP trigger:

```ts
import { jobsRoute } from "groundwork/next";
export const POST = jobsRoute(gw, { secret: env.CRON_SECRET, budgetMs: 10_000 });
```

The sketch is a direction, not a contract. Improve it if a better shape appears, and log why.

## 6. Module specs

### 6.1 Rate limiting

- Algorithms:
  - **fixed window**: a single upsert, as in `vante.app`;
  - **token bucket**: a single upsert that computes the refill in SQL, porting Hookline's Lua script.
  - Sliding window is a later feature.
- `check(subject, { cost })` makes one round trip and returns `{ allowed, limit, remaining, resetAt, retryAfter, headers }`.
- Keys are stored as `HMAC(name + subject)`, so raw IPs never reach the table.
- `onError: "memory" | "allow" | "deny"`, default `"memory"`. Log the fallback once, not on every request.
- `headers`: `Retry-After`, plus the IETF RateLimit header fields. Check the current draft for the exact field names.
- `reset(subject)`, and `cleanup()` to delete expired rows. It's registered as a schedule automatically when the jobs module is used.
- **Decided in Phase 1** (details in the Decisions log):
  - a request whose cost doesn't fit is denied and uses nothing, in both algorithms;
  - time comes from the store (Postgres `clock_timestamp()`, Redis `TIME`) unless a `clock` is injected;
  - the result has `retryAfterMs` instead of `retryAfter`, plus `degraded`;
  - an optional `redisStore()` takes any client with `eval(script, keys, args)`, so there's no Redis dependency.
- **Must-pass tests:**
  - 100 concurrent checks against `limit: 10` allow exactly 10;
  - window rollover with a fake clock;
  - token-bucket refill math;
  - the memory fallback is used when the DB is down.

### 6.2 Audit log

- `record(event, { tx })` and `recordMany`. Append-only: the library never updates or deletes rows except in `prune`.
- An event has:
  - an actor: `{ type: "user" | "api_key" | "system" | string, id?, label? }`;
  - an action (typed), and an optional entity `{ type, id }`;
  - an optional `summary`, `changes`, `metadata`, `ip` and `requestId`.
- `diff(before, after, { ignore })` returns only the changed fields as `{ field: [before, after] }`.
- Redaction replaces configured keys anywhere in `changes` and `metadata` with `"[redacted]"`.
- `query({ action, actorId, entity, from, to, cursor, limit })` uses keyset pagination on `(occurred_at, id)`.
- `prune({ olderThan: "365d" })`.
- Docs include a SQL snippet that revokes `UPDATE`/`DELETE` on the table from the app role, for people who want it tamper-resistant.
- **Decided in Phase 2** (details in the Decisions log):
  - `record()` throws instead of swallowing errors;
  - `entityTypes` is optional and typed like `actions`;
  - redaction matches keys that contain a rule, on top of `DEFAULT_REDACT`;
  - `count()`, `search`, `where` and `order: "asc"` were added to cover the apps' read paths.
- **Must-pass tests:**
  - a record inside a rolled-back transaction disappears;
  - redaction works on nested objects;
  - pagination returns no duplicates or gaps under concurrent inserts.

### 6.3 Scoped API keys

- Key format: `<namespace>_<12-hex prefix>_<43-char base64url secret>` (vante.app's format), plus an optional CRC32 checksum suffix. The checksum rejects typos without a DB hit and helps secret scanners spot leaked keys.
- Store `HMAC-SHA256(key)` and look keys up by that hash through a unique index.
- Lifecycle:
  - `create`, `update`, `revoke(reason)`, `suspend(duration, reason)` and `reinstate`;
  - `rotate({ grace: "24h" })`, which keeps the previous hash valid until the grace period ends;
  - `expiresAt`, and `list` / `get`.
- `verify(requestOrRawKey, { scopes, ip, origin })` returns a discriminated union:
  - `{ ok: true, key }`, or
  - `{ ok: false, reason, status, response }`, where `reason` is one of `missing | malformed | invalid | revoked | expired | suspended | forbidden_scope | ip_denied | origin_denied | rate_limited | quota_exceeded`.
- Scopes match exactly or by `resource:*`. Scope names are typed from the app's config.
- IP allowlist supports IPv4 and IPv6 CIDR. Test this heavily.
- Each key gets its own rate limit and an optional daily quota, both through 6.1.
- `lastUsedAt`/`lastUsedIp` are written at most once a minute per key, not on every request.
- An optional `onEvent` hook (create, rotate, revoke, suspend) writes to the audit log automatically when both modules are wired.
- **Decided in Phase 3** (details in the Decisions log):
  - the daily quota is a day-long window from the first request, as in vante.app;
  - `legacyHash` keeps vante.app's existing keys working and upgrades each on first use;
  - `gw.audit` accepts and types `api_key.*` actions automatically;
  - `update`, `reinstate` and `delete` are audited too;
  - `delete` (revoked keys only) and `redactKeys` were added for vante.app parity.
- **Must-pass tests:**
  - every `reason` path;
  - the rotation grace window (old key works before it ends and fails after);
  - CIDR edge cases;
  - a malformed key never hits the DB.

### 6.4 Background jobs

- `define(type, { schema, run, maxAttempts, backoff, timeout })` returns a typed handle with `enqueue`.
- `enqueue(payload, { tx, runAt, delay, priority, dedupeKey })`. `dedupeKey` is enforced by a partial unique index while the job is pending or running.
- **Claim:** one statement claims a batch atomically. It runs `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED LIMIT n) RETURNING *` and sets `status = running`, `locked_until = now() + lease`, `attempts + 1` and `locked_by`.
- **Crash recovery:** running jobs whose `locked_until < now()` can be claimed again. This replaces vante.app's fixed 5-minute stale-lock rule.
- **Backoff:** exponential with full jitter, capped. `onExhausted` hook.
- **Timeout:** the handler gets `ctx.signal` (an AbortSignal) and `ctx.attempt`.
- `runOnce({ budgetMs, concurrency })` returns counts. It's for HTTP or cron triggers and replaces the `run-jobs.ts` + `CRON_SECRET` pattern.
- `work({ concurrency, pollInterval, signal })` is the long-running loop. On abort it finishes in-flight jobs before exiting. LISTEN/NOTIFY wake-up was a later feature; it landed as `notify` in 1.3.0 (see the log).
- **Schedules:** `schedule(name, { every }, fn)`. A row in `job_schedules` is claimed with a conditional update, so only one instance runs each tick. This replaces vante.app's `claimInterval`. There's no cron syntax in v1.
- **Operations:**
  - `retry(id)`, `cancel(id)` and `prune({ completedOlderThan })`;
  - `health()`: per job type, the pending, running and failed (last 24h) counts, the oldest pending age and the last success. This is VaultDrop's `jobHealth`.
- **Decided in Phase 4** (details in the Decisions log):
  - a schedule tick runs as a job (`schedule:<name>`), so it gets retries, history and health, and overlapping ticks are skipped;
  - leases are renewed while a handler runs, and the attempt number fences out late results (since 2026-11-25, a separate claim count; see the log);
  - the worker uses only single statements, so no interactive transactions are needed;
  - `trigger(name)`, `list()` and per-schedule health were added for VaultDrop parity.
- **Must-pass tests:**
  - 8 workers and 500 jobs: every job completes exactly once;
  - a "killed" worker's jobs are recovered after the lease ends;
  - a job enqueued in a rolled-back transaction never runs;
  - `dedupeKey` blocks duplicates;
  - two instances never run the same schedule tick.

### 6.5 Idempotency keys

- `withIdempotency(request, { scope, ttl }, handler)` reads the `Idempotency-Key` header and stores a hash of the request body:
  - **same key and body, request completed:** replay the stored response;
  - **same key, different body:** 422;
  - **same key, request still in progress:** 409.
- Based on VaultDrop's `idempotency` table.
- **Decided in Phase 5** (details in the Decisions log):
  - it's `gw.idempotency.handle(request, { scope, ttl, required, fingerprint }, handler)`, with `withIdempotency(options, handler)` in `groundwork/next`;
  - the status codes follow the IETF draft (400/422/409), and only 2xx and 3xx responses are stored;
  - a running request holds its key with a renewed lease, so a crash frees it;
  - `run(input, fn)` covers anything that isn't an HTTP handler, and storing less than the full response.
- **Must-pass tests:**
  - concurrent duplicates: the handler runs once;
  - replay returns the same status and body;
  - the TTL expires.

### 6.6 `groundwork/next`

- `withApiKey(scopes, handler)`, `withRateLimit(rule, keyFn, handler)`, `jobsRoute(gw, { secret, budgetMs })` and `withIdempotency`.
- `getClientIp(headers, { trustProxy })`. Proxy headers are untrusted by default. Presets: `vercel`, `cloudflare` (`cf-connecting-ip`), `x-forwarded-for` with a hop count.
- Read the installed Next.js docs before writing this. Next 16 has breaking changes.
- **Decided in Phase 5:** the wrappers come from `createRouteHelpers(gw, { trustProxy })`, so they're bound to one instance and one proxy setup, with the signatures above. `jobsRoute` and `getClientIp` are standalone. Nothing imports `next` or `server-only`.

## 7. Phases

Each phase ends with:

- `bun run check` green and all tests green;
- a docs section for what was built;
- a changeset;
- this file updated (checkboxes and the Decisions log);
- a report to me.

Don't start the next phase until I approve.

### Phase 0: Repo setup
- [x] `package.json` with subpath exports, Bun, TypeScript strict, Biome, tsdown (or `tsc`) build
- [x] `docker-compose.yml` with Postgres, plus `db:up` / `db:down` scripts like my other repos
- [x] Test harness: per-test-file schema or database isolation, migrations generated by drizzle-kit from the table factories
- [x] CI: lint, typecheck, Bun tests against Postgres (2 majors × 2 drivers), Node smoke test of the built output
- [x] Changesets, LICENSE (see Open decisions), README skeleton, CONTRIBUTING, SECURITY
- [x] `internal/`: durations, HMAC/HKDF, errors. CIDR can wait for Phase 3.
- [x] Spend 30 minutes checking the alternatives in section 1 again, and note anything worth copying or any reason to drop a module
- **Done when:** CI is green with one real integration test that creates tables and talks to Postgres.

### Phase 1: Schema factories + rate limiting
- [x] `groundworkTables({ prefix, schema })`, with every table generated by the same factory
- [x] Fixed-window and token-bucket rules, failure modes, headers, `reset`, `cleanup`
- [x] Optional Redis store for rate limiting (in v1, decided 2026-11-19)
- [x] All 6.1 must-pass tests
- **Done when:** the Faultline in-memory limiter could be swapped out with no loss of features.

### Phase 2: Audit log
- [x] `record`, `recordMany`, `diff`, redaction, `query`, `prune`, typed actions
- [x] All 6.2 must-pass tests
- **Done when:** vante.app's and bubblehouse-dk's audit needs are covered.

### Phase 3: Scoped API keys
- [x] Full lifecycle, `verify`, CIDR, per-key limit and quota through Phase 1, the audit hook through Phase 2
- [x] All 6.3 must-pass tests
- **Done when:** everything vante.app's `src/features/api-keys` does is possible, except country checks (out of scope).

### Phase 4: Background jobs
- [x] `define`/`enqueue` (in transactions), batch claim, leases, backoff, timeouts, `runOnce`, `work`, schedules, `health`, ops
- [x] All 6.4 must-pass tests, including the multi-worker race test
- **Done when:** vante.app's `worker.ts` + `features/jobs` and VaultDrop's runner can both be replaced.

### Phase 5: Idempotency + Next.js helpers + example
- [x] 6.5 and 6.6
- [x] `examples/next-app` uses every module end to end and runs in CI
- **Done when:** the README quickstart works copy-pasted into a fresh Next.js app.

### Phase 6: Docs + 0.1 release
- [x] README in the same style as my other repos (banner, badges, quickstart, a short section per module, a comparison table with honest trade-offs)
- [x] `docs/` with one page per module, plus migration notes for moving from hand-rolled tables
- [x] Publish `0.1.0` with provenance *(published 2026-11-20 as `@vantedev/groundwork`, by hand and so without provenance; later releases get provenance through trusted publishing)*

### Phase 7: Dogfooding, then 1.0
- [x] Faultline: swap the in-memory limiter (this fixes the multi-instance problem). *Merged 2026-11-20.*
- [x] vante.app: rate limiting, audit, API keys, jobs. *Merged 2026-11-20.*
- [x] VaultDrop: rate limiting, jobs, idempotency. *Merged 2026-11-20.*
- [x] bubblehouse-dk: audit, mail outbox through jobs. *Decided 2026-11-23: neither moves; bubblehouse-dk keeps both. It uses groundwork's rate limiting instead (see the log).*
- [x] For each app, record the lines removed and any API pain it exposed, and fix that pain in groundwork, not in the app. *Recorded below; fixed in 0.2.0 (released 2026-11-23). Hookline's web API got rate limiting too.*
- [ ] Move to Drizzle 1.0 once it's released, as groundwork 2.0 (decided 2026-11-24, changed 2026-11-27, section 9; prepared in draft PR #1): peer `^1.0.0`, tables typed for 1.0, `tests/migrations` converted with `drizzle-kit up`, the test harness's database type, the docs (the quickstart's `drizzle()` call, `drizzle-kit up` in the migration notes), the smoke test's driver types, and the five apps.
- **1.0 when:** at least 2 apps run it in production, there are no open correctness bugs, and the public API is documented and stable. *From 2026-11-24 also after the move to Drizzle 1.0; since 2026-11-27, on Drizzle 0.45 (section 9).* *Released 2026-11-27 (see the log).*

## 8. Reference code (sibling folders)

Read these before writing each module. Keep what works and fix what section 1 calls weak.

- **Rate limiting:**
  - `../vante.app/src/lib/rate-limit.ts`
  - `../vante.app/src/db/schema/system.ts` (`rate_limits`)
  - `../VaultDrop/src/server/ratelimit.ts`
  - `../Hookline/apps/web/lib/api/rate-limit.ts` (token bucket)
  - `../Faultline/apps/web/lib/rate-limit.ts` (what we replace first)
- **Audit:**
  - `../vante.app/src/db/schema/system.ts` (`audit_logs`)
  - `../bubblehouse-dk/src/server/db/schema/operations.ts` (`audit_log`)
- **API keys:**
  - `../vante.app/src/db/schema/api.ts`
  - `../vante.app/src/features/api-keys/` (`crypto.ts`, `service.ts`, `scopes.ts`)
- **Jobs:**
  - `../vante.app/src/features/jobs/` (`queue.ts`, `scheduler.ts`, `retention.ts`) and `../vante.app/scripts/worker.ts`
  - `../VaultDrop/src/server/jobs/runner.ts`, `../VaultDrop/src/app/api/internal/jobs/route.ts` and `../VaultDrop/scripts/run-jobs.ts`
  - `../bubblehouse-dk/src/server/jobs/` (mail outbox) and `../bubblehouse-dk/scripts/run-jobs.ts`
- **Idempotency:** `../VaultDrop/src/server/db/schema/app.ts` (the `idempotency` table and `usage_counters`)

## 9. Open decisions (ask me)

- **Name and npm scope:** `groundwork` is a working name. Check npm and GitHub before Phase 6. **Decided 2026-11-20: `@vantedev/groundwork`** (`groundwork` is taken on npm, and the `vante` org couldn't be created), in the public repository `kaanxsrd/groundwork`.
- **License:** MIT recommended. My apps use GPL-3.0, but GPL on a *library* stops many companies from using it. **Decided 2026-11-19: MIT.**
- **Redis adapter for rate limiting** in v1 or later? Hookline uses Redis today. **Decided 2026-11-19: in v1.**
- **Minimum Postgres version.** **Decided 2026-11-19: 16. CI tests 16 and 18.**
- **Default table prefix:** `gw_`, or plain names (`rate_limits`) that might clash with tables the apps already have? **Decided 2026-11-19: `gw_`.**
- **Faultline and PostgreSQL 15.** Faultline's docs promised PG15+, but groundwork's minimum is 16. **Decided 2026-11-23: Faultline requires 16.** Its images already ran 17; only its docs changed.
- **Drizzle 1.0.** It's at `1.0.0-rc.6`. groundwork's runtime works on it since the 2026-11-24 fix, but the table types are tied to the Drizzle major groundwork is built against (see the log). The choices were: drop 0.45 for 1.0 in a 0.x minor once Drizzle 1.0 is out, and make that the line groundwork 1.0 freezes; widen the peer to `^0.45.0 || ^1.0.0` now, with tables typed for 0.45 only; or ship groundwork 1.0 on 0.45 and move to Drizzle 1.0 in 2.0. **Decided 2026-11-24: the first.** groundwork stays on 0.45 until Drizzle 1.0 is released, then a 0.x minor moves to it, and groundwork 1.0 comes after that move. Until then CI runs the suite against Drizzle's `rc` tag. **Changed 2026-11-27, by the owner:** Drizzle 1.0 is taking long, so groundwork 1.0 ships now on Drizzle 0.45 (the third option), and the move to Drizzle 1.0 becomes groundwork 2.0. Draft PR #1 holds it.
- **bubblehouse-dk's audit log and mail outbox.** **Decided 2026-11-23: both stay bubblehouse-dk's own.** The outbox works and sends a live shop's payment mail. The audit log would need renamed columns at six readers, new ids and an import that duplicates on re-runs, for no new capability. 0.3.0's retry ladder would cover the outbox's retry schedule if it ever moves.

## 10. Decisions log

Add one line per decision: `YYYY-MM-DD: decision, and why`.

- 2026-11-19: Postgres-only, Drizzle-native, a single package with subpath exports, ESM only.
- 2026-11-19: License MIT, minimum Postgres 16, default prefix `gw_`, Redis rate-limit adapter in v1 (owner's answers to section 9). CI tests Postgres 16 and 18; 19 is only at rc1 on Docker Hub, and 14 reached EOL on 2026-11-12.
- 2026-11-19: Build with plain `tsc` (TypeScript 7.0.2, the apps' major), not tsdown. tsdown 0.23.7 works, but it warns that its TS 7.0 declaration path is deprecated and will be removed in its next minor. `tsc` gives unbundled ESM, `.d.ts` files and maps, one output file per source file. Revisit once TypeScript 7.1 is stable.
- 2026-11-19: Relative imports end in `.ts`, using `module: nodenext` and `rewriteRelativeImportExtensions`. Bun and drizzle-kit load the sources as they are, and `tsc` rewrites them to `.js`. The emitted `.d.ts` files keep `.ts` specifiers. The smoke test shows TypeScript 5.9, 6.0 and 7.0 resolve them under `nodenext` and `bundler`, with `skipLibCheck` off.
- 2026-11-19: The test harness gives each test file its own database, cloned with `CREATE DATABASE … TEMPLATE` from a template migrated once from the drizzle-kit output. This is stronger isolation than per-file schemas, because drizzle-kit SQL can contain `"public".` references. The template name contains a hash of the migrations. Building and cloning run under an advisory lock, so `bun test --parallel` is safe, and CI runs the tests both ways. Stale clones are dropped after an hour.
- 2026-11-19: Until Phase 1 brings the factories, the harness runs on a fixture probe table (`tests/fixtures/schema.ts`). Phase 1 replaces it with `groundworkTables()`, exactly as an app would. `db:drift` checks the committed migrations against the fixture schema in a temp copy. drizzle-kit exits 0 after some failures, so the check requires drizzle-kit's success message instead of trusting the exit code.
- 2026-11-19: CI starts Postgres with the repo's `docker-compose.yml` (tmpfs, `fsync=off`, `max_connections=300`) instead of a `services:` container, so CI and laptops run the same server. GitHub services can't pass server flags.
- 2026-11-19: The smoke test installs the packed tarball into a project in the OS temp dir, outside the repo, so nothing resolves from the repo's `node_modules`. It imports every subpath on Node 22, checks that internals are blocked by `exports`, runs publint and attw, and type-checks a consumer with `@ts-expect-error` lines, which fail if the types collapse to `any`.
- 2026-11-19: `Duration` is the template literal `` `${number}${"ms"|"s"|"m"|"h"|"d"|"w"}` ``. Bare numbers are rejected so `60` can't mean seconds when ms were meant. Months and years are left out because their length varies.
- 2026-11-19: Subkeys come from HKDF-SHA256 with salt `groundwork/v1` and info `groundwork/v1/<purpose>`, 32 bytes each, from a secret of at least 32 bytes. These strings are frozen as part of the storage format: a golden-value test fails if they change, and a second test checks them against RFC 5869 written out with plain HMAC. Multi-part HMAC input is length-prefixed, so `["ab","c"]` and `["a","bc"]` can't collide. This fixes the ambiguity in PLAN's `HMAC(name + subject)`.
- 2026-11-19: One error class, `GroundworkError`, with a typed `code` (`invalid_config`, `invalid_argument` so far). `isGroundworkError()` checks a `Symbol.for` brand, so it still works when two copies of the package are installed. Expected outcomes (a denied check, a rejected key) are result values, not throws.
- 2026-11-19: The `Logger` interface takes `(message, context)`, like vante.app's logger and `console`. Only `warn` and `error` are required. pino needs a one-line adapter, which is documented. By default warnings and errors go to `console` with a `[groundwork]` prefix. "Log once" state lives in a per-instance wrapper, not in module globals.
- 2026-11-19: `Clock` is `{ now(): Date }`. Whether rate limiting reads time from the clock or from Postgres is a Phase 1 question (see section 11).
- 2026-11-19: The `drizzle-orm` peer range is `^0.45.0`, the version the apps use. 1.0 is at rc.5. Test it and widen the range before 0.1.0, because a peer mismatch makes `npm install` fail.
- 2026-11-19: Engines `node >=22`. Bun 1.4 is what we test. Biome uses double quotes (Faultline, VaultDrop and Hookline do; vante.app uses single). Markdown is excluded from Biome, because Biome 2.6 reformats it, including this file.
- 2026-11-19: The changesets release workflow (publish with provenance) waits for Phase 6. A workflow that can publish shouldn't exist before there's something to publish. `package.json` has no `repository` field until the name is decided, and npm provenance requires one.
- 2026-11-19 (Phase 1): The owner replied "continue" to the Phase 0 report, which I took as approval of the section 11 rate-limit proposals: store time by default, and a cost that doesn't fit uses nothing. vante.app, VaultDrop and Faultline all count denied hits, so one oversized batch burns the window. Redis comes through a structural `eval` client.
- 2026-11-19: One `gw_rate_limits` table serves both algorithms: `key`, `rule`, `used`, `updated_at`, `expires_at`, with an index on `expires_at`. A token bucket stores tokens taken (`used`), not tokens left, so a missing row means "nothing used" for both algorithms and `cleanup()` has one rule. The `rule` column is plaintext for operators. The subject never is.
- 2026-11-19: Fixed windows start at a subject's first request (like vante.app and Faultline), not at epoch-aligned boundaries (VaultDrop's way), so subjects don't all reset together. The up-to-2× burst across a boundary is documented. Calendar-aligned windows (for daily quotas) can be an additive option in Phase 3 if quotas need them.
- 2026-11-19: Each check is one statement. `INSERT … ON CONFLICT DO UPDATE … WHERE <fits>` locks the row and re-checks the latest version, and an outer `LEFT JOIN` reads the current row when nothing was consumed. Denials therefore cost no second query. A denial computed from a slightly stale snapshot clamps `remaining` below `cost`. A mutation test (dropping the `WHERE`) fails 17 tests, including both 100-way races.
- 2026-11-19: Storage key = HMAC over `["rl1", algorithm, rule, subject]`, length-prefixed, with a golden test. The algorithm is part of the key, so two rules with the same name but different algorithms never share a row. Rule names are limited to `[A-Za-z0-9_.:/-]{1,128}`, because they go into structured-field headers. `limit`, `rate` and `burst` are positive integers (the header's `q` must be an integer). `cost` is any finite number ≥ 0, and `cost: 0` peeks.
- 2026-11-19: Headers follow draft-11. `RateLimit-Policy: "name";q;w` describes a token bucket by its sustained rate in whole seconds. `RateLimit: "name";r;t` uses `t` = `Retry-After` when denied (draft section 6). There are no `X-RateLimit-*` or old `RateLimit-Limit`-style headers (VaultDrop, Hookline); apps can build them from the result fields.
- 2026-11-19: Failure handling:
  - `onError` defaults to `"memory"` and can be overridden per rule; default `timeout` is `"1s"`.
  - After a failure, a circuit breaker skips the store for 5 seconds, so a dead database doesn't add a connect timeout to every request.
  - Each outage is logged once at `error`, and recovery at `info`.
  - The memory fallback belongs to each limiter instance, which fixes vante.app's module-global `Map`. It's a bounded LRU (10k). Denied hits refresh recency, found by a test: otherwise a client being limited drifts to the front, gets evicted and gets a fresh allowance.
- 2026-11-19: `check` doesn't take `{ tx }`, despite principle 3. A failed login usually rolls back, and its attempt must still count. A check inside a long transaction would also hold the counter's row lock. `reset` takes `{ tx }` (Postgres store only; other stores throw).
- 2026-11-19: `cleanup()` deletes in batches of 5,000 with `FOR UPDATE SKIP LOCKED` and re-checks expiry on delete, so it never waits on, or deletes, a row a check is extending. It stays manual until Phase 4 schedules it.
- 2026-11-19: The Redis store is one Lua script with the SQL store's semantics. It uses `TIME` by default. Its TTLs are relative (`PEXPIRE` plus 1 s of slack), so an injected clock far from real time can't expire keys early. Replies are strings, because Redis truncates Lua numbers. It runs `EVAL` every time; `EVALSHA` caching is a possible optimisation.
- 2026-11-19: `GroundworkDatabase` is the structural `{ execute(query) }`. It accepts every driver, schema-typed databases and transactions. Results are normalised (array vs `{ rows }`), and times are selected as epoch ms in `float8` so both drivers return plain numbers.
- 2026-11-19: `groundworkTables({ schema })` returns the `PgSchema`, because without it exported drizzle-kit omits `CREATE SCHEMA` (verified). Every name is validated eagerly, because Drizzle runs `extraConfig` lazily (found by a test). Prefix and schema must be lower case.
- 2026-11-19: `createGroundwork()` checks `db`, `tables` and the secret at startup, but builds each module lazily, so a missing table throws on first use. That way an app that only uses audit later won't need a rate-limit table.
- 2026-11-19: Public option types accept explicit `undefined`, for consumers on `exactOptionalPropertyTypes`. The rule-options union marks the other algorithm's fields `?: never`, because otherwise `{ limit, window, rate }` type-checks: TypeScript's excess-property check passes for unions when any member has the property.
- 2026-11-19: Faultline parity is shown by a differential test against a model of its limiter. I wrote the model from its behaviour rather than copying the code: Faultline is GPL-3.0 and this repo is MIT. 15,000 random cost-1 operations give identical answers. With batches, groundwork lets strictly more through without exceeding the limit. The one change for callers is that `check` is async.
- 2026-11-19: The smoke test now migrates a real database and rate-limits through the packed package on Node. The consumer type check keeps `skipLibCheck` off but ignores errors located inside `node_modules/drizzle-orm/`: its sqlite and singlestore declarations fail under TypeScript 5.9. Errors anywhere else, including our `.d.ts` files, fail the step, and a planted error proves it.
- 2026-11-19: Dependency changes:
  - removed tsdown (unused since the Phase 0 build decision);
  - added ioredis and redis as devDependencies, for the Redis store tests only;
  - Redis 8 is in docker compose and CI.
  
  The fixture schema now calls `groundworkTables()` twice, once with the default and once with prefix `alt_` in schema `groundwork_alt`. Its migration replaces Phase 0's probe table.
- 2026-11-19 (Phase 2): The owner replied "continue" to the Phase 1 report, which I took as approval of Phase 1. The open questions (daily quotas, legacy key hashes, Drizzle 1.0, `PROMPT.md`, a GitHub repo) don't affect Phase 2 and are still open.
- 2026-11-19: `gw_audit_log` columns: `id`, `occurred_at`, `actor_type`, `actor_id`, `actor_label`, `action`, `entity_type`, `entity_id`, `summary`, `changes`, `metadata`, `ip`, `request_id`.
  - `id` is a `bigint GENERATED ALWAYS AS IDENTITY` (Drizzle mode `number`), so nothing can supply ids.
  - Both reference tables are covered: vante.app's `actor`/`summary`/`metadata`/`ip`, and bubblehouse-dk's `actor_id`/`actor_role`/`description`/`changes`. Its role becomes `actor_label`, and a null actor becomes `actor_type: "system"`. `docs/audit.md` has a migration SQL snippet for each.
  - Indexes: `(occurred_at, id)`, plus action, entity and actor, each followed by `(occurred_at, id)`, so filtered pages never sort.
- 2026-11-19: `occurred_at` defaults to `now()`, the transaction's start time, not `clock_timestamp()`. An entry recorded with a change then carries the same timestamp as that change, matching Drizzle's `defaultNow()` on app tables. Explicit `occurredAt` (for imports) and an injected clock override it.
- 2026-11-19: `record()` throws on invalid events (`invalid_argument`, before anything is sent) and on database errors. Both reference apps swallow and log audit errors, but inside a transaction a swallowed error has already aborted the transaction, so the business commit fails later with a confusing message. The docs show the one-line catch for best-effort logging.
- 2026-11-19: Actions are required and inferred through `const` type parameters, so there's no `as const`, and they're also checked at runtime. `entityTypes` is optional and typed the same way, because bubblehouse-dk types its entity types; it's an addition to the plan's sketch. `createGroundwork({ audit: { actions } })` carries both types through to `gw.audit`.
- 2026-11-19: Redaction rules:
  - A string matches any key that *contains* it, ignoring case, `_` and `-`, so the sketch's `redact: ["token"]` also covers `accessToken`/`refresh_token`. A RegExp is tested against the raw key.
  - `DEFAULT_REDACT` (password, passwd, secret, token, apiKey, authorization, cookie, privateKey) always applies unless `redactDefaults: false`. Secure by default, with over-matching (`tokenCount`) as the safer failure.
  - Redaction and JSON normalisation happen in one walk: Dates become ISO strings, bigints strings, `undefined` and functions are dropped, Maps and Sets become objects and arrays, cycles become `"[circular]"`, and depth is capped at 32. The input is never mutated.
  - `summary`, `actor.label` and `ip` are not redacted, which the docs say.
- 2026-11-19: `query()` uses keyset pagination on `(occurred_at, id)` with an opaque cursor. The cursor carries `occurred_at` as microsecond ISO text, because a JS Date's milliseconds would skip or repeat entries that share a millisecond, and it records the order. JSON and timestamps are selected as text, so both drivers return the same thing.
- 2026-11-19: Bug found by the must-pass pagination test: `ORDER BY id` resolved to the `id::text` output alias (Postgres prefers output names in ORDER BY), so ties sorted as text while the cursor compared numbers, and concurrent pages returned duplicates. ORDER BY now uses the qualified table columns. Mutation check: dropping the id tie-breaker from the cursor makes the same test report 281 missing entries.
- 2026-11-19: The pagination guarantee as documented: no entry appears twice, and every entry committed before the walk started appears exactly once. Entries committed during the walk may or may not appear: a long transaction that commits after the walk passed its timestamp isn't seen. That's inherent to any timestamp-ordered log, short of commit-timestamp tracking.
- 2026-11-19: `count()` and the `search`/`where` filters go beyond the plan. They cover what the apps use today: bubblehouse-dk's totals and free-text search, and its order timeline, which needs `changes->>'orderNumber'`. Both apps paginate with page numbers and offsets; groundwork offers cursors plus `count()`, which means newer/older navigation instead of page jumping. Offsets could be added later if dogfooding needs them.
- 2026-11-19: `recordMany` is capped at 1,000 events per call, because 12 parameters per row stay far below Postgres's limit of 65,535, and it's one statement so it's all-or-none without a transaction. `prune` deletes in batches of 5,000 ordered by `(occurred_at, id)`.
- 2026-11-19: The table-shape check is shared (`internal/table.ts`) by the rate-limit and audit modules. The smoke test now records, redacts and queries an audit entry through the packed package on Node, and type-checks typed actions on TS 5.9, 6.0 and 7.0. The fixtures gained `auditLog` and `altAuditLog` through an incremental migration (`0001_audit_log`), the way an app would adopt a new module.
- 2026-11-19 (Phase 3): The owner replied "continue" to the Phase 2 report, which I took as approval, including the proposal that `gw.audit` accepts groundwork's `api_key.*` actions. The two open Phase 3 questions were settled by what vante.app does today, because the done criterion is vante.app parity:
  - the daily quota is a day-long window starting at a key's first request, not calendar-aligned;
  - existing keys keep working through `legacyHash`.
  
  Still open: page numbers for the audit UI, Drizzle 1.0, `PROMPT.md`, and a GitHub repo.
- 2026-11-19: Key format: `<ns>_<12 hex>_<43 base64url>` (vante.app's), plus a 6-character base62 CRC32 suffix, as GitHub's tokens have.
  - The HMAC covers the key without the suffix, so keys with and without a checksum verify alike and vante.app's keys parse unchanged.
  - Parsing uses fixed-length checks only, so there's no regex backtracking.
  - CRC32 is implemented in-house, because `zlib.crc32` needs Node 22.2 and engines say `>=22`. A test compares it with zlib, and another proves every single-character substitution of a real key is rejected (about 33k cases).
- 2026-11-19: `gw_api_keys` columns:
  - **From vante.app:** prefix, key hash, previous hash and expiry, scopes, rate limit, daily quota, origins, IPs, expiry, revocation, suspension, rotation, last use, `created_by`.
  - **Added:** `owner_id` (the plan's `ownerId`) and `metadata` (vante.app's country list goes here, since country checks are out of scope).
  - **Changed:** `rate_limit_window` is a duration string instead of vante.app's fixed per-minute column.
  - **Indexes:** unique on `key_hash` and `prefix`, partial on `previous_key_hash`, and `(owner_id, created_at)`.
- 2026-11-19: Every query returns the record as one `jsonb_build_object(...)` text column, so one parser serves create, get, list, update and verify, and both drivers return identical shapes. `text[]` parameters travel as JSON (`jsonb_array_elements_text` with ordinality), because Drizzle's `sql` expands JS arrays into `($1, $2)` lists. `update` reads the old row and writes the new one in one statement (a `for update` CTE plus `update`), so the audit diff is exact without needing PG 18's `RETURNING OLD`.
- 2026-11-19: `verify` checks in vante.app's order:
  1. parse (no DB);
  2. one lookup that matches the current hash, the previous hash within its grace period, or the legacy hash;
  3. timing-safe confirmation of which hash matched;
  4. revoked, expired, suspended;
  5. IP, then origin, before scopes, so a request from the wrong network learns nothing about scopes;
  6. per-key rate limit, then quota, only after everything else passed.
  
  A key with a rate limit and a quota costs 3 round trips. Folding them into the lookup's statement is a possible optimisation; it isn't done because it would couple the API-key SQL to the Postgres rate-limit store (and rule out Redis).
- 2026-11-19: Statuses follow vante.app: missing, malformed, invalid, revoked and expired are 401; suspended, ip_denied, origin_denied and forbidden_scope are 403; rate_limited and quota_exceeded are 429. Bodies are `{ error: { code, message, missingScopes? } }`, with RFC 6750 `WWW-Authenticate` (`invalid_token`, `insufficient_scope` with `scope="…"`), `Cache-Control: no-store`, and rate-limit headers on 429s. vante.app's error codes (`missing_api_key`, …) become the plan's reasons; its `X-RateLimit-*` headers become draft-11 headers, which dogfooding has to account for.
- 2026-11-19: Origin checks follow vante.app: a request without `Origin` isn't held to the allowlist, because only browsers send it and anything else can forge it. Origins are canonical (`URL.origin`: lower case, default port dropped). The literal `null` origin is denied.
- 2026-11-19: IP allowlists are CIDR (vante.app only matches exact addresses; its stored values stay valid).
  - Everything is compared as 128 bits, with IPv4 mapped into `::ffff:0:0/96`, so IPv4 rules match the IPv4-mapped form Node reports.
  - Strict parsing: no octal-looking octets, and host bits set (`10.0.0.1/8`) is rejected with a "did you mean" hint. Zone ids are stripped; text is canonical RFC 5952.
  - Stored entries that fail to parse are skipped, which fails closed. 61 edge-case unit tests.
- 2026-11-19: Per-key limits run through `gw.rateLimit`, with one rule name per kind (`<ns>:key`, `<ns>:key.daily`) and the key id as subject, so changing a key's limit keeps its counter.
  - The default is 60 per minute (vante.app's). If no rate limiter is available, startup fails unless `defaultRateLimit: null`, so a key is never silently unlimited.
  - Setting a limit or quota without a limiter is an `invalid_argument`.
- 2026-11-19: `lastUsedAt`/`lastUsedIp` are updated only after a successful verify, at most once a minute per key.
  - Two guards: an in-memory map per instance, and a SQL condition on `last_used_at`. A second instance reads the fresh timestamp and skips, as a test shows.
  - The write runs in the background through an optional `waitUntil` (Next.js `after`, `ctx.waitUntil`), and failures are logged once. vante.app wrote it on every successful request.
- 2026-11-19: `legacyHash(key)` returns the old system's stored hash. Lookup uses `key_hash in (new, legacy)` in the same single query. A legacy match is upgraded to groundwork's hash in the background, so the old pepper can be retired once every key has been used. `docs/api-keys.md` has the copy-over SQL for vante.app.
- 2026-11-19: Audit events cover create, update, rotate, revoke, suspend, reinstate and delete (vante.app audits all of them; the plan named four). They are written through `onEvent` in the mutation's `tx`, so a rolled-back revoke leaves neither the revocation nor its entry. Without a `tx` the two are separate statements, which the docs say. Entries name the key and its prefix, never the key; update entries carry a diff of the policy fields.
- 2026-11-19: Lifecycle details: `rotate` returns `null` for revoked keys. Rotating during a grace period ends the older key (vante.app does the same). `delete` only deletes revoked keys. `reinstate` and `suspend` skip revoked keys. Invalid UUIDs return `null`/`false` instead of a SQL error. `expiresAt` must be in the future.
- 2026-11-19: Mutation checks:
  - removing the grace expiry (SQL and JS) fails the rotation test;
  - disabling the IP check fails the CIDR test;
  - a typo'd key in the "never hits the DB" test proves the checksum works.
  
  A first-run flake (two keys created at the same fake-clock instant tie-broke `list()` order by random UUID) was a test issue, fixed by advancing the clock. 5× reruns on both drivers: 125/125.
- 2026-11-19: Failure results carry `prefix`, the presented key's display prefix, whenever it parsed (so for invalid keys too). vante.app logs it for failed attempts, and only having `key` (set when the record is found) would have lost that.
- 2026-11-19 (Phase 4): The owner replied "continue" to the Phase 3 report, which I took as approval of Phase 3 and of both recommendations:
  - API-key verify keeps up to 3 round trips;
  - jobs are positioned as simple typed jobs in your schema, with pg-boss and graphile-worker documented as the next step.
- 2026-11-19: `gw_jobs` follows vante.app's `jobs` columns (uuid id, type, jsonb payload, status, attempts, max_attempts default 5, run_at, last_error, created_at, completed_at).
  - **Added:** priority, a lease (`locked_until`, `locked_by`), `dedupe_key`, a jsonb `result` (VaultDrop's run stats), `started_at`, `updated_at`.
  - **Status:** checked `text`, because a Postgres enum would need its own export for drizzle-kit (the `pgSchema` trap again).
  - `gw_job_schedules` holds name, every, `next_run_at`, and last run/success/failure/error.
- 2026-11-19: Claiming:
  - One statement, `UPDATE … FROM (SELECT … FOR UPDATE OF c SKIP LOCKED LIMIT n)`, which claims up to the free concurrency at once (vante.app claims one at a time).
  - A claim sets `run_at` to the lease expiry, so "due" and "dead worker" are one condition, `status in (pending, running) and run_at <= now`, served by one partial index on `(priority desc, run_at, id)`. `EXPLAIN` showed adding `id` turns a bitmap scan plus sort into an ordered index scan that stops at `LIMIT` (cost 384 → 1.6 on 20k rows).
  - Workers only claim types they've defined, so rolling deploys and mixed apps don't steal jobs.
- 2026-11-19: Leases replace vante.app's fixed 5-minute stale-lock rule.
  - The lease defaults to `"1m"` and is renewed every lease/3 while the handler runs, so long jobs keep their lease and dead workers lose theirs within a minute.
  - Fencing: complete, fail and renew all require `locked_by` plus the claimed `attempts`. A late result from a worker that lost its lease is dropped and logged, and if renewal finds the lease gone the handler's signal aborts.
  - A reclaim that pushes `attempts` past `max_attempts` fails the job without running it, because the dead worker's attempt counts.
  - Mutation checks: removing `FOR UPDATE … SKIP LOCKED` fails the 8×500 race test, and removing fencing fails the killed-worker test.
- 2026-11-19: Retries use capped exponential backoff with full jitter, `random(0, min(max, base × 2^(attempt−1)))`. Job defaults are `base "30s"` (vante.app's base) and `max "1h"`; schedule defaults are 3 attempts with `base "5s"`, `max "1m"`, as in VaultDrop. Timeouts default to `"5m"` and abort `context.signal`. A handler that ignores the signal keeps running, but its outcome no longer counts.
- 2026-11-19: Payloads are validated with Standard Schema (types copied into `internal/`, as the spec allows), on enqueue and again before running.
  - A stored payload that fails validation fails at once without retrying.
  - Payload types come from the schema's input/output, or from `run`'s annotated parameter, through two `define` overloads.
  - Payloads are stored as JSON (Dates become strings, which the docs call out).
  - zod is a devDependency for tests only.
- 2026-11-19: Schedules (`schedule(name, { every }, fn)`) run as jobs of type `schedule:<name>`, rather than inline as in VaultDrop.
  - One statement both claims the tick, by moving `next_run_at` forward conditionally (exactly one instance wins), and enqueues the job with dedupe key `tick`, so a tick is skipped while the previous one is pending or running.
  - Ticks get retries, timeouts, `result` (VaultDrop's stats), history and health for free. Completion and failure update the schedule's last success/failure/error in the same statement.
  - New schedules are due at once; after that, `next = now + every`. There's no cron syntax, as planned.
  - `trigger(name)` makes a schedule due now (VaultDrop's `?job=<name>`). `health().schedules[].healthy` follows VaultDrop's rule: a success within 3 intervals.
- 2026-11-19: `runOnce({ budgetMs, concurrency })` stops claiming once the budget is spent and waits for running jobs. It keeps going while jobs finish, in case they enqueue follow-ups. `work()` waits `pollInterval` when idle (woken early when a job finishes). On abort it stops claiming and resolves after running jobs finish; it logs database outages once and retries. LISTEN/NOTIFY is still a later feature.
- 2026-11-19: `createGroundwork` registers `groundwork.rate-limit-cleanup` (hourly) when rate limiting is configured, as §6.1 asked; `jobs: { rateLimitCleanup: false }` turns it off. Job pruning is left to the app, and the docs show a one-line schedule for it.
- 2026-11-19: The plan said jobs need interactive transactions and so can't run on neon-http. The worker uses only single statements, so that limit no longer holds; I corrected the README's requirements line. Only `postgres` and `pg` are tested.
- 2026-11-19: Not done:
  - **Permanent dedupe.** bubblehouse-dk's outbox needs "once ever" for `(order, kind)`, while `dedupeKey` is active-only, as the plan says. It's flagged for Phase 7, and the docs suggest keeping that state in the app's own table.
  - Batch `enqueueMany`.
  - Job dependencies and LISTEN/NOTIFY.
- 2026-11-19: Test-setup issues found and fixed:
  - jobs enqueued without the workers' fake clock were in the "future" for them;
  - advancing a fake clock by a full lease correctly expired a running tick's lease.
  
  Neither was a library bug.
- 2026-11-19 (Phase 5): The owner replied "continue" to the Phase 4 report, which I took as approval of Phase 4 and of both recommendations:
  - **`next` and `server-only`:** neither is a dependency. `groundwork/next` turned out not to need `next` at all, so `drizzle-orm` stays the only peer. Route handlers take a Web `Request` and `{ params: Promise<…> }`, and Next's generated route validator accepts any function of that shape. `server-only` isn't needed: groundwork imports `node:crypto`, so a client bundle fails anyway.
  - **bubblehouse-dk's once-ever outbox** keeps that state in its own table; no new jobs API.
- 2026-11-19: Before starting, a stray edit (`rowsOf(  n`) in `src/jobs/jobs.ts` after the Phase 4 commit broke the build. The owner chose to revert it, so the file is back to the committed version.
- 2026-11-19: `gw_idempotency_keys` follows VaultDrop's `idempotency_keys` (scope, key, request hash, stored response, created).
  - **Hashed:** the primary key is HMAC(subkey, [`http`|`run`, scope, client key]), so raw keys are never stored and `run()` keys never collide with HTTP ones. The fingerprint is a keyed HMAC too, because an unkeyed hash of a small JSON body can be guessed. The subkey is the `idempotency` purpose reserved in Phase 0.
  - **Leases:** `locked_by` and `locked_until`, renewed every lease/3 (default lease `"30s"`). This fixes VaultDrop's weak spot: there, a crashed request leaves its key "in progress" for 24 hours. Completing or releasing requires `locked_by`, so a late finisher can't overwrite a retry's result.
  - **`response` is `text` holding JSON**, not `jsonb`: jsonb rejects `\u0000`, which a stored body may contain.
  - `expires_at` is set at the start and again on completion (`ttl` from completion, default `"24h"`, like Stripe and VaultDrop). An expired row, or an abandoned one whose lease ran out, means the same as no row.
- 2026-11-19: Claiming is one statement: `INSERT … ON CONFLICT DO UPDATE … WHERE` (expired, or abandoned with the same fingerprint), plus a fallback select of the existing row. A row committed after the statement's snapshot is invisible to that select, so an empty result is retried with a fresh snapshot up to 3 times. After that it's treated as in progress, the safe answer. This is the same pattern as job enqueue. Fingerprints are compared with `timingSafeEqual`.
- 2026-11-19: HTTP behaviour follows draft-ietf-httpapi-idempotency-key-header-08:
  - 400 `idempotency_key_missing` (only with `required: true`; the default runs the handler unprotected, as VaultDrop does);
  - 400 `idempotency_key_invalid`;
  - 422 `idempotency_key_reused`;
  - 409 `idempotency_key_in_use`, with `Retry-After: 1`.

  The error body is groundwork's usual `{ error: { code, message } }`, not problem+json; the draft only shows problem+json as an example. Keys are 8–255 visible ASCII characters, sent bare (Stripe, VaultDrop) or as the draft's sf-string. The default fingerprint is method + path with query + body bytes, read from `request.clone()` so the handler can still read the body. `fingerprint` overrides it once the body has been read.
- 2026-11-19: Only 2xx and 3xx responses are stored. A 4xx, 5xx or throw releases the key, as VaultDrop does on a throw. Storing a 429 or 409 would replay a transient error for a day, and a failed request is by convention one that did nothing. Stripe also stores 5xx; groundwork doesn't, and documents that handlers should be transactional.
  - Never stored: `Set-Cookie` (credentials), per-request headers (`RateLimit*`, `Retry-After`, `Date`, `Content-Length`, hop-by-hop).
  - Bodies are stored as UTF-8 text when valid, else base64. Replays get `Idempotent-Replayed: true`, the header name Stripe and VaultDrop use.
  - The first response is rebuilt from the bytes that were stored, so the first call and a replay are byte-identical.
- 2026-11-19: `run({ scope, key, fingerprint, ttl }, fn)` was added beyond the plan. VaultDrop's route stores only `{ id, expiresAt }` and derives the receipt token (a credential) on every replay, which `handle()` alone couldn't express. It's also the natural API for webhook events.
  - It returns `{ ok, value, replayed }` or `{ ok: false, reason: "mismatch" | "in_progress" }`.
  - The value is the JSON round trip on the first call too, so it never differs between calls, and its type is `Jsonify<T>`: `Date` becomes `string`, and functions and `undefined` properties drop out or become optional. The type is checked on TS 5.9, 6.0 and 7.0.
- 2026-11-19: `createGroundwork` gets `tables.idempotencyKeys`, `idempotency: { ttl, lease }` and `gw.idempotency`. `gw.jobs` also schedules `groundwork.idempotency-cleanup` hourly; `jobs: { idempotencyCleanup: false }` turns it off.
- 2026-11-19: The `groundwork/next` signatures are as the plan wrote them, but bound to one instance: `createRouteHelpers(gw, { trustProxy })` returns `withApiKey(scopes, handler)`, `withRateLimit(rule, key, handler)`, `withIdempotency(options, handler)` and `clientIp(request)`. `withApiKey(scopes, handler)` has nowhere else to get `gw` from. The factory also gives one place for `trustProxy`, which `withApiKey` needs for IP allowlists.
  - Handlers get Next's `(request, context)`, and wrappers add to the context: `context.apiKey`.
  - Plain nested generic wrappers don't infer what an outer wrapper adds. I tested the shapes in a scratch project: a non-generic first overload of `withApiKey` makes nested `withRateLimit` and `withIdempotency` infer `apiKey`, and a second generic overload takes `withApiKey<RouteContext<"/posts/[id]">>` for typed params.
  - `withRateLimit`'s key function may return `null` to skip limiting.
- 2026-11-19: `jobsRoute(gw, { secret, budgetMs, concurrency })` answers GET and POST (Vercel Cron sends GET with `Authorization: Bearer $CRON_SECRET`).
  - The secret must be at least 16 characters with no whitespace, checked at startup. Tokens are compared as HMAC digests, so the time doesn't depend on length either.
  - `?schedule=<name>` calls `trigger(name)` first, as VaultDrop's `?job=` does (404 if unknown). The response is the `RunSummary`.
- 2026-11-19: `getClientIp(input, { trustProxy })`:
  - **Presets:** `"none"` (the default) reads nothing; `"vercel"` reads `X-Real-IP`; `"cloudflare"` reads `CF-Connecting-IP`; `{ header, hops }` takes the entry `hops` from the right.
  - **Why `"none"`:** Next's `next start` sets `X-Forwarded-For` only when the client didn't send one (`??=` in base-server.js), so on a bare server every header is spoofable.
  - **Vercel:** its docs say it overwrites `X-Forwarded-For`, and that `X-Real-IP` is identical.
  - Ports and brackets are stripped, and addresses are canonicalised with the CIDR module's parser (now exported internally as `canonicalIp`). Bad `trustProxy` values throw at startup.
  - vante.app's IPv6 /64 bucketing for rate limits isn't done; it's for Phase 7.
- 2026-11-19: Next.js 16.4.6's `create-next-app` turns on `cacheComponents` by default. With it, a GET handler that reads nothing from the request is prerendered at build. Next tracks `request.headers` access as dynamic (`proxyNextRequest`), so every groundwork wrapper and `jobsRoute` run at request time. The docs say to call `await connection()` in other GET routes, as the example's health route does.
- 2026-11-19: `examples/next-app` is the app `create-next-app` 16.4.6 generates (Cache Components on), plus every module:
  - admin-only key creation;
  - posts with a per-key write limit, idempotency, an audit entry and a job enqueued in the same transaction;
  - a daily retention schedule, the cron route, the audit log and queue health.

  Its migrations are generated by its own drizzle-kit and committed. It depends on `groundwork@^0.1.0`, so `npm install` works there once 0.1 is published; until then, `node scripts/example.mjs dev` runs it from the checkout. Vercel Hobby fails a deploy whose cron runs more than once a day (Vercel's cron docs), so its `vercel.json` runs `/api/jobs` daily.
- 2026-11-19: `scripts/example.mjs` (`bun run example`, a new CI job) installs the packed tarball into two apps outside the repo, which keeps Turbopack's root and drizzle-orm to one copy each. It builds each with `next build`, starts it with `next start` and drives it over HTTP:
  - **examples/next-app:** every module, with migration drift checked;
  - **the README quickstart:** a fresh `create-next-app` project, with the README's `filename="…"` blocks and its `npm install` / `npx drizzle-kit` lines run as written (groundwork swapped for the tarball). That is the Phase 5 "done when", checked on every push. `next build` type-checks the quickstart's code, which Biome doesn't see (Markdown is excluded).
- 2026-11-20: Run under `npx -p node@22`, npm leaves `npm_config_package=node@22` in the environment, and the script's own `npx create-next-app@…` then ran inside that package instead. `scripts/example.mjs` drops the variable for everything it starts. CI uses `setup-node`, so only local runs hit this.
- 2026-11-19: Root dev tooling:
  - I briefly added `next` and `react` as root devDependencies to read Next's docs. With `react` there, Biome 2 switched on its React rules and called `useTestDatabase()` a hook, so they live only in the example now.
  - Biome's example override allows default exports and extensionless imports (Next's conventions), and generated example migrations are excluded. An early `biome check --write` had rewritten the example's imports to `.ts`; I reverted that once the override was in.
- 2026-11-19: Mutation checks, each caught and restored byte-for-byte:
  - a takeover of live keys fails 16 tests, including all three concurrency must-pass tests;
  - no fingerprint check fails 5 tests;
  - no expiry fails the TTL must-pass test;
  - no lease heartbeat fails the lease-renewal test;
  - no fencing on completion fails the crash-recovery test.
- 2026-11-19: Not done:
  - a `{ tx }` option to store the result inside the handler's own transaction, which would close the "crashed after commit, before storing" gap (documented);
  - problem+json error bodies;
  - waiting for an in-flight duplicate instead of answering 409;
  - IPv6 /64 bucketing.
- 2026-11-20 (Phase 6): The owner replied "continue" to the Phase 5 report, which I took as approval of Phase 5.
- 2026-11-20: Two Phase 6 decisions, asked and answered:
  - **Name:** `groundwork` is taken on npm by an unrelated scaffolding tool (0.2.1, last changed 2023). The package is now **`@vante/groundwork`**, matching `author: "Vante"`. Every import is `@vante/groundwork/<subpath>`; the product is still called groundwork. The unscoped `groundwork-pg` and `drizzle-groundwork` were the alternatives (the second reads like an official Drizzle package).
  - **Repository:** the owner approved creating **public** `kaanxsrd/groundwork`, where the five sibling apps live, and pushing `main`. npm provenance needs a public repository. The first GitHub Actions run passed all 7 jobs on Linux, including the Next.js example and README quickstart.
- 2026-11-20: §9 had asked to check the name before Phase 6, and I should have raised it in an earlier report; it came up when Phase 5 ended.
- 2026-11-20: The rename is a scripted, reviewed replacement of import specifiers, install commands, changeset front matter and backticked import paths. It leaves the Docker database URLs (`postgres://groundwork:groundwork@…`) and the product name alone. `package.json` gained `repository` (provenance checks it against the publishing repo), `homepage`, `bugs` and `publishConfig.access: "public"` (scoped packages are private otherwise); a unit test pins them. `scripts/example.mjs` and the smoke test read the name from `package.json`, so a future rename is one line.
- 2026-11-20: A literal NUL byte had been committed in `docs/schema.md` in Phase 5, where a Python edit turned the text `\u0000` into the character. Git showed the file as binary. Fixed, and every tracked file was scanned: it was the only one.
- 2026-11-20: Releases follow VaultDrop's CLI process (`docs/publishing-cli.md` there), adapted for Changesets:
  - `bun x changeset version`, commit, tag `vX.Y.Z`.
  - `.github/workflows/release.yml` runs in a protected `npm` environment. It checks that the tag matches the version, that no changesets are left, and that `repository` and `access` are set. Then it runs Biome, tsc, the full suite against Postgres and Redis, and the smoke test, and publishes with `npm publish --provenance --access public`.
  - npm only connects trusted publishing to a package that exists, so the first release uses an `NPM_TOKEN` environment secret once. Published from the workflow, 0.1.0 still gets provenance. The token is then replaced by trusted publishing and tokens are disallowed. [docs/releasing.md](docs/releasing.md) has every step, including a manual fallback without provenance.
- 2026-11-20: `bun x changeset version` turned the seven changesets (Phases 0–5 and the rename) into 0.1.0 and `CHANGELOG.md`. Publishing is the one step left. It needs the owner to create the `vante` npm organization and the token, and to approve pushing the release commit and the `v0.1.0` tag. Nothing has been published.
- 2026-11-20: The README follows VaultDrop's and Hookline's layout:
  - light and dark banners (hand-written SVG, rendered and checked), badges including CI and npm, and a links row;
  - "Why", a two-column "What's inside" grid, the CI-tested quickstart (kept byte for byte), a short section per module with code, and "Compared with", which says for each module when another tool fits better;
  - requirements, a documentation table, and a footer.
  
  It no longer says "one round trip on hot paths". A rate-limit check is one, but key verification can take up to three (the Phase 3 decision).
- 2026-11-20: New docs:
  - `docs/migrating.md`: the side-by-side approach, what to do with each module's old data (with links to the per-module SQL), an atomic move of vante.app's pending jobs, and an order per app;
  - `docs/testing.md`: real Postgres, `createTestClock` (and the shared-clock pitfall found in Phase 4), `runOnce()` in tests, calling route handlers directly, and asserting the logger stayed quiet;
  - `docs/releasing.md`.
  
  The example's README now describes installing from npm, with `node scripts/example.mjs dev` for running it against the checkout.
- 2026-11-20: The npm org `vante` couldn't be created, so the package is **`@vantedev/groundwork`**, under the owner's npm user `vantedev`, which also publishes `vaultdrop` and `hookline-cli`. A user scope needs no organization. 0.1.0 was never published, so the rename breaks nothing; this supersedes `@vante/groundwork` above.
- 2026-11-20: The first release is published by hand from a clean checkout, as VaultDrop's CLI was, so 0.1.0 has no provenance; trusted publishing gives every later release provenance. The release workflow now skips publishing when the tagged version is already on npm, so tagging `v0.1.0` afterwards only runs the checks.
- 2026-11-20: At the owner's request, every commit message was rewritten to Conventional Commits, without "Phase" wording or co-author trailers. The GitHub repository was then deleted and recreated, so its cached contributor list starts fresh. Claude Code files (`.claude/`, `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`, `PROMPT.md`) are ignored by git.
- 2026-11-20: Published `@vantedev/groundwork@0.1.0` by hand, confirmed with 2FA in the browser. Its shasum (`7b638162…`) matches the tarball built and dry-run from `180427c`, and installing it from npm into an empty project loads all 9 subpaths on Node 22. While npm processed the new package, it showed a placeholder version `0.0.0-stage` ("Temporary package placeholder for staged publishing"); `latest` then moved to 0.1.0. `v0.1.0` is tagged on `180427c`.
- 2026-11-20: The release workflow's run for `v0.1.0` failed in the smoke test before the (skipped) publish step: `npm@latest` is now npm 12, whose `npm pack --json` prints an object keyed by package name instead of an array. The smoke and example scripts now read both shapes (tested under npm 12 and Node 22's npm), and the workflow pins `npm@11`, which still has trusted publishing. The `v0.1.0` run stays red; the tag isn't moved.
- 2026-11-20 (Phase 7): groundwork runs in all five apps, each on a `feat/groundwork` branch. Nothing is merged or pushed, and old tables are kept until a later migration drops them. Lines are app code without tests, migrations, docs or lockfiles (added/removed):
  - **Faultline** (+60/−30): its in-memory `Map` limiter is now `gw.rateLimit` in Postgres, so limits hold across instances. A separate commit moves Next.js to 16.4.6: `next build` refuses 16.4.3, which has advisories.
  - **vante.app** (+551/−561): rate limiting, API keys (moved with `legacyHash`, so no key is re-issued), audit and jobs, with data migrations for keys, audit entries and pending jobs, each tested.
  - **VaultDrop** (+307/−260): rate limiting (Redis optional), idempotency through `run()` and its four jobs as schedules. Also fixed the admin page's rate-limit panel, which still read the old table. Checked in a production build: the worker runs every schedule, and the cron route answers as before. A separate commit moves Next.js to 16.4.6.
  - **bubblehouse-dk** (+67/−31): `rateLimit()` keeps its nine callers and the password-reset limit. Checked in a production build: 429 after 120 requests.
  - **Hookline** (+43/−38): the REST API's Redis token bucket is groundwork's token-bucket rule on `redisStore`. If Redis is down it now keeps counting in memory instead of failing open. The Go edge and worker read `api_key` and `idempotency_key` themselves, so those stay Hookline's.

  The mechanism code went away (the limiter SQL and Lua, the queue's claim and retry logic, idempotency's state machine). Glue kept the totals flat: lazy instances, pino adapters, wrappers that keep each app's signatures, and rule caches. 0.2.0 removes most of that glue.
- 2026-11-20: API pain found while dogfooding, and what 0.2.0 does about it:
  - **The secret was needed at construction.** Four apps wrapped groundwork in a lazy getter (it isn't set during `next build`), and Faultline's worker, which has no secret, skipped rate-limit cleanup. Fixed: `secret` can be a function, called once on first use.
  - **verify only returned headers.** vante.app keeps `X-RateLimit-*` and parsed the numbers back out. Fixed: `rateLimit` and `quota` in the result.
  - **No offsets in audit queries.** vante.app and bubblehouse-dk have numbered pages; vante.app read the table directly. Fixed: `query({ offset })`, up to 100,000, as the 2026-11-19 entry left open.
  - **Schedule runs leaked the `schedule:` prefix** into VaultDrop's job pages. Fixed: `list({ schedule })` and a `schedule` field on records.
  - **pino needs its arguments swapped**; VaultDrop and bubblehouse-dk each wrote the adapter. Fixed: `pinoLogger()`.
  - **Docs only:** renaming table exports that collide with the app's own (`import * as tables` picks up the app's `auditLog`); defining rules per request when the limit varies (three apps cached rules in a `Map` because the docs said "once, at module scope"); reusing an app secret is safe; an external cron on the same period as a schedule runs it only every other time.
  - **Not fixed, for later:**
    - `db` must exist at construction, but VaultDrop's `getDb()` is async, so it keeps one instance per connection.
    - `run()`'s `Jsonify<T>` needs a cast for a generic `T`.
    - bubblehouse-dk's audit table can't move without renaming columns at every reader, and `gw_audit_log` ids are identities, so its idempotent Mongo import would duplicate entries. A column mapping or explicit ids would make that move cheap.
    - Its outbox needs a fixed retry ladder, which `backoff` can't express.
    - Ticks are due `every` after the last one. A small tolerance, or a fixed grid, would make cron-driven schedules keep time.
- 2026-11-20: **bubblehouse-dk departs from the checklist.** Its audit log has six readers and three direct writers (two of them scripts that can't import `server-only` code), and its Mongo import writes ids of its own. Moving it would add code, change ids and lose the import's idempotency, for no new capability. Its mail outbox sends inline after payments, injects senders and a clock in tests, and retries on a fixed ladder (30 s, 2 min, 10 min, 30 min, then hourly). In a live shop's payment mail, I didn't want to change that behaviour without asking. It got rate limiting instead. Both moves are still open (section 9).
- 2026-11-20: Things noticed in the apps, not fixed (they aren't groundwork's):
  - Faultline's e2e "resolves and reopens several issues" fails on its main too: its events lack the `timestamp` its schema requires.
  - bubblehouse-dk's `bun audit` shows a dev-only esbuild advisory through drizzle-kit.
  - Faultline's docs promise PostgreSQL 15+. groundwork passes 158 of 159 tests on PG15; only the harness's version check fails. The supported range is an open decision in section 9.
- 2026-11-20: 0.2.0 is versioned (`22eb535`), with all 535 tests and the smoke test passing. It isn't tagged or pushed yet; the release waits for the owner. Once it's out, the apps can drop their glue: lazy getters, logger adapters, rule maps, vante.app's header parsing and VaultDrop's prefix handling.
- 2026-11-20: The owner merged all five apps' `feat/groundwork` branches (Faultline #1, vante.app #2, VaultDrop #15, bubblehouse-dk #3, Hookline #1). CI is green on every app's `main`.
- 2026-11-23: Hookline is the first app running groundwork in production (REST API rate limits), deployed on Railway from `0189635`. Getting there fixed three CI problems unrelated to groundwork: a new Go advisory in `klauspost/compress`, production images still on Go 1.27.3, and GoReleaser picking up the `deployed/production` tag as a version. It also fixed the deploy's Migrate check, which read the logs before the container had printed "Migrations applied.". Faultline's `main` CI was red since 2026-11-04 because an e2e test sent events without the required `timestamp`; that's fixed too.
- 2026-11-23: **Published 0.2.0** through trusted publishing, with provenance (shasum `6e472450…`). It took three attempts:
  1. `ENEEDAUTH`. npm logs why the OIDC exchange failed only at verbose level, and the workflow still passed an empty `NODE_AUTH_TOKEN` from the deleted `NPM_TOKEN` secret.
  2. With the owner's approval, `v0.2.0` moved from `34a675f` to `9f6593e`, which drops the token and prints npm's `oidc` log lines on failure. Nothing had been published under the old tag. The exchange then said `OIDC token exchange error - package not found`: no trusted-publisher entry on npmjs.com matched the run.
  3. The owner fixed the entry (repository `kaanxsrd/groundwork`, workflow `release.yml`, environment `npm`). Re-running the job published it.

  A fresh install loads all 9 subpaths, and `npm audit signatures` verifies the attestation. `docs/releasing.md` now covers `ENEEDAUTH` and how to check the trusted publisher.
- 2026-11-23: All five apps moved to 0.2.0, each on a `refactor/groundwork-0.2` branch, and pushed. They dropped the lazy getters, pino adapters, rule maps, vante.app's header parsing and VaultDrop's prefix handling. Faultline's worker now runs rate-limit cleanup without the secret. Each app's tests pass, and behaviour is unchanged.
- 2026-11-23: For 0.3.0, three items from the "not fixed, for later" list:
  - **Retry ladders:** `backoff: { delays: [...] }`, for bubblehouse-dk's outbox schedule (30 s, 2 min, 10 min, 30 min, then hourly). The owner chose not to move that outbox yet.
  - **Schedule timing:** ticks keep to a grid and are due up to `min(every / 10, 5s)` early. Missed slots aren't replayed. The owner chose this timing change over keeping the docs workaround.
  - **An async database:** documented, with no API change. groundwork only calls `execute()`, so `{ execute: async (q) => (await getDb()).execute(q) }` works.

  Still open: `run()`'s `Jsonify<T>` cast for generic results; an audit column mapping or explicit ids for bubblehouse-dk's audit log; Faultline and PostgreSQL 15.
- 2026-11-23: **Published 0.3.0** (first try, trusted publishing, provenance). VaultDrop's and vante.app's branches moved to it, as the two apps with schedules. The rest only rate-limit, which 0.3.0 doesn't change. The `Jsonify<T>` cast is documented rather than changed: no signature can avoid it without claiming JSON keeps `Date`s. The owner decided the two open items: Faultline requires PostgreSQL 16 (docs only), and bubblehouse-dk keeps its audit log and outbox. Nothing from Phase 7's dogfooding is left open.
- 2026-11-24: Toward 1.0's "documented and stable public API": an audit of all 138 exports against the docs found eight runtime exports no page mentioned (documented in `a52484b`). A generated API reference, `docs/api/`, now covers every type; TypeDoc runs from `tools/api-docs` on TypeScript 6, and CI fails if it's stale.
- 2026-11-24: Toward 1.0's "no open correctness bugs": a review of `src/` found nine issues, all fixed in 0.3.1, each with a test:
  - A long-running `work({ signal })` leaked one abort listener per idle poll.
  - `apiKeys.create()` retried on a unique violation thrown by its audit hook, inserting extra keys. Without a `tx`, a failed audit write also left an active key nobody held. Only the insert is retried now, and that key is deleted. The docs no longer claim the change and its audit entry share a transaction without `tx`.
  - A 1 s lease (jobs or idempotency) was renewed exactly as it expired. Renewal is now every third of the lease.
  - A job timeout over 24.8 days fired after 1 ms. Durations that drive a timer are now capped at 24 days when configured.
  - `rotate()` didn't retry a prefix collision; a per-key limit had no upper bound; a missing `scheduledAt` gave an Invalid Date; and `gw.jobs` could be cached without its cleanup schedules.

  1.0 still needs two apps confirmed in production. Hookline and vante.app serve groundwork today. VaultDrop and Faultline deploy, but can't reach their databases, as on their 20 November builds; that problem isn't groundwork's.
- 2026-11-24: Drizzle 1.0 (`1.0.0-rc.6`, the `rc` tag; `latest` is still 0.45.4), tried for the open question from 2026-11-19. With 1.0 installed, `src/` type-checks unchanged and node-postgres passes everything, but postgres-js failed 37 of 172 integration tests:
  - **The bug:** postgres-js runs `JSON.stringify` on any parameter the server types as `jsonb`. Drizzle 0.45 turns that off on every postgres-js client it wraps; 1.0 doesn't. groundwork bound already-encoded JSON as `$n::jsonb`, so it was encoded twice: job payloads, results and audit changes were stored as JSON strings, and creating an API key failed. Fixed: JSON goes as a `text` parameter and Postgres casts it (`jsonbParam`), which every driver sends unchanged. `tests/integration/json-params.test.ts` puts a postgres-js client's own serializers back after Drizzle wrapped it, so it covers this on 0.45 too; the old code fails 3 of its 4 tests. With the fix, all 172 pass on 1.0 with both drivers.
  - **Types:** groundwork's own API accepts a Drizzle 1.0 database as it is (`GroundworkDatabase` is structural). The table types don't carry over: the emitted `.d.ts` spells out the installed Drizzle's column types (`PgColumn<{ columnType: "PgUUID" … }>` from 0.45, `PgBuildColumn` from 1.0), so a package built against 0.45 can't be used in `db.select().from(tables.auditLog)` on 1.0, and the other way round. `docs/audit.md` and `docs/schema.md` show such queries. One package can't type its tables for both majors without types that pick a branch by Drizzle version and report errors under `skipLibCheck: false`.
  - **Migrations:** drizzle-kit 1.0 refuses the old folder format until `drizzle-kit up` converts it (Drizzle's own one-time step), and then finds no changes in the fixture schema. A fresh 1.0 `generate` gives the same DDL in a new spelling (`PRIMARY KEY` without `NOT NULL`, no `USING btree`). Drizzle 1.0's `migrate()` throws on a folder with `meta/_journal.json`, so the test harness and the smoke test would need converted migrations to run on 1.0.
  - The peer range stays `^0.45.0` until the owner decides how to support 1.0 (section 9).
- 2026-11-24: The owner chose to move to Drizzle 1.0 once it's released, and to hold groundwork 1.0 until then. A new CI job, `drizzle-next`, installs `drizzle-orm@rc` and `drizzle-kit@rc`, converts `tests/migrations` with `drizzle-kit up`, type-checks `src/`, checks drift, and runs the integration suite with both drivers on Postgres 18. Run locally on rc.6, everything passes (176 tests per driver), and the test template is built by Drizzle 1.0's own `migrate()`. The job has `continue-on-error`, so a new release candidate can break it without blocking `main`. When Drizzle 1.0 is out, the move replaces it.
- 2026-11-24: **Published 0.3.2** (the JSON fix) through trusted publishing, with provenance (shasum `be2744ee…`). The CI run on `main` passed all 8 jobs, `drizzle-next` included, on rc.6. A fresh install loads all 9 subpaths, and `npm audit signatures` verifies the attestation. The owner approved the publish; approving the environment from the CLI was refused as bypassing the review it exists for.
- 2026-11-24: **Secret rotation**, the one feature the docs promised ("`previousSecrets` is planned"). Its name came from section 5; the rest are defaults, for the owner to review before release:
  - **API:** `previousSecrets` on `createGroundwork`, `createApiKeys` and `createIdempotency`: a list of secrets, newest first, or a function called on first use, as `secret` is. A list is checked at startup, and errors name the entry (`previousSecrets[1]`) but never show it. `PreviousSecretsSource` is exported from the root, next to `SecretSource`. The rate limiter doesn't take it: counts start over, which costs a subject at most one fresh window.
  - **API keys:** each previous secret adds a candidate hash to verify's one statement, next to the current and legacy hashes; every candidate is compared, timing-safely. A match that isn't the current hash moves the key to it in the background, the `legacyHash` mechanism generalised. That write now also records the use, despite the once-a-minute limit, so "used since the change" is exactly `last_used_at` after it. The docs give the query for keys that still need the old secret. A key can't be moved without being used, since only its HMAC is stored.
  - **Idempotency:** a retry that straddles the change must not run twice (a double charge, say). With previous secrets, the claim gains an `earlier` CTE: an unexpired row stored under a previous secret is answered as it is, with its own secret's fingerprint. If its request crashed and this is the same request, the row is deleted in the statement that claims the current key. A first version only skipped crashed rows, which let the crashed request's late completion land on its old row, after which retries replayed it instead of the rescuer's response. Deleting it makes that completion fail with "lease ran out", as a takeover does today. Nothing is ever inserted under a previous secret, so the check can't race with an insert. Without previous secrets the statement is unchanged apart from a null `key` column.
  - **Rollouts:** with several instances, rotate in two deploys (add the new secret to `previousSecrets`, then swap), so no instance stores what another can't read. A test covers both sides verifying each other's keys.
  - **Tests:** 13 integration tests (both drivers, five runs each), including 20-way races for a stored result and for taking over a crashed request; 4 unit tests; a smoke-test type check. Mutation checks, each caught and restored byte for byte: never freeing a crashed earlier row fails 2 tests; freeing it whatever its fingerprint fails 1; ignoring earlier rows fails 6; dropping the previous-secret candidates fails 6; moving a key without recording the use fails 1; never moving it fails 3.
- 2026-11-24: **IPv6 subjects**, the vante.app bucketing the Phase 5 log left for later and `docs/migrating.md` called "not built in yet". `ipSubject(ip, { ipv6Prefix })` from `@vantedev/groundwork/rate-limit` returns the subject to limit an address by:
  - **IPv6 by network**, `/64` by default (32 to 128 allowed): one client usually holds a whole `/64` and can send each request from another address in it, so `login:ip` limited per address limited nothing. Formatted canonically with the prefix (`2001:db8:1:2::/64`), so it can't equal an IPv4 subject.
  - **IPv4 by address.** Wider would lump together everyone behind one carrier-grade NAT.
  - **IPv4-mapped IPv6 as IPv4.** vante.app's `ipBucket()` turned every `::ffff:…` address into `0000:0000:0000:0000::/64`, one bucket for all of them, which one abuser could use up. groundwork's CIDR parser already canonicalises mapped addresses, so `ipSubject` reuses it (`ipNetwork` in `internal/cidr.ts`).
  - `null` passes through, to fit `clientIp(request)` and `withRateLimit`'s "null isn't counted"; a non-address throws `invalid_argument` without echoing it, since subjects are kept out of errors. Overloads return `string` for a `string`, so `rule.check(ipSubject(ip))` type-checks and a nullable address doesn't.
  - It's a helper, not a default: subjects are the app's choice, and changing them would silently reset existing limits. Every IP example in the docs and README now uses it.
  - 8 unit tests; mutation checks: no masking fails 3, mapped addresses treated as IPv6 fail 3.
- 2026-11-24: **`enqueueMany`**, the batch enqueue the Phase 4 log left out. `handle.enqueueMany(jobs, { tx })`:
  - **One statement** for up to 1,000 jobs of one type (bigger batches are refused; call it per 1,000 in one `tx`). The jobs travel as one `jsonb` parameter through `jsonb_to_recordset`; each payload is JSON text cast per row, because `jsonb_to_recordset` turns a JSON `null` in a `jsonb` column into SQL `NULL`, and `enqueue(undefined)` stores JSON `null`.
  - **Per-job options** (`runAt`, `delay`, `priority`, `dedupeKey`, `maxAttempts`), validated by the same `prepare()` that `enqueue` now uses, so both refuse the same input. `tx` is per call: a job can't name another transaction. Every job is checked before anything is sent, so one bad job enqueues none, and errors are prefixed `jobs[i]:`. A job without a `payload` key is refused, or `enqueueMany([order])` would read the order as options and enqueue no payload.
  - **Results in order.** Ids are generated in the app (`randomUUID`), so each result matches its job without relying on the order of `INSERT … RETURNING`.
  - **Dedupe:** against existing jobs, an `existing` branch returns their ids in the same statement. Between jobs in one call, `distinct on (dedupe_key) … order by i` inserts only the first, as two `enqueue` calls in a row would. A duplicate committed after the statement's snapshot is looked up afterwards, as `enqueue` does.
  - 7 integration tests, including 10 concurrent calls racing on the same 5 keys. Mutation checks: the last duplicate winning fails 1; an existing-jobs branch that finds nothing fails 1 (the follow-up lookup would have hidden it, so that test also asserts one statement); unprefixed errors fail 1; accepting a bare payload fails 1; a null payload as SQL `NULL` fails 1.
- 2026-11-24: **Debouncing with `replace`**, graphile-worker's `jobKey` "replace" mode from section 11. `enqueue(payload, { dedupeKey, replace: true })`:
  - **A pending job** with the key takes the call's payload, timing, priority and `maxAttempts`, in place: same id, `created: false`. It keeps its attempt count. Attempts fence workers (a worker can only finish the attempt it claimed), so the count only ever grows; resetting it on replace could let a stale worker's attempt number match again.
  - **A running job whose lease ran out** (its worker is gone) is replaced the same way and set back to pending. The old worker's late completion then fails the fence and logs "lost its lease".
  - **A running job that's alive** keeps running but gives up the key, and a new job is enqueued (`created: true`). Dropping the call would lose the latest change, since the running job may have read its data already. With several workers the two can overlap; the docs say so.
  - Taking the key from a running job is a second statement: data-modifying CTEs run against one snapshot in no fixed order, so clearing the key and inserting can't share a statement. The first statement replaces or inserts; if it did neither, a live job holds the key, the second statement takes it, and the first runs again (up to 5 times). Inside a `tx`, the replace and the taken key commit or roll back together.
  - Without `replace`, nothing changes. `enqueueMany` refuses `replace` (it isn't in its item type, and is rejected at run time): a batch version needs that second statement per key.
  - 8 integration tests, run three times per driver: including 20 concurrent replaces of one key, and 60 replaces while two workers run, checking that the key is never held twice and that the newest payload always runs. Mutation checks: never taking the key from a running job, not replacing a dead worker's job in place, keeping the old owner on a replaced job, and keeping the old `run_at` each fail 1.
- 2026-11-24: **A fresh review** of `previousSecrets`, `ipSubject` and `enqueueMany`, by an agent given only the code (PROMPT.md section 3). It proved five bugs with a throwaway test; each now has a regression test that failed before its fix:
  1. **Idempotency could run a request twice during the documented two-deploy rollout.** My `earlier` check assumed nothing is inserted under a previous secret, but in step 2 some instances still store the old secret's key while others store the new one's. Different keys never conflict, so two copies arriving together ran twice (19 of 150 simultaneous pairs in a test). **Redesigned:** while `previousSecrets` is set, a claim holds a row under every secret, in byte order so claims can't deadlock, each by the existing takeover rule. Every pair of instances that can run at once shares a secret, so the unique index orders them. A claim counts only with every row; otherwise the other rows answer (mismatch, then a stored result, then in progress), and its partial rows are deleted. A multi-row completion locks all its rows in key order and stores only if it holds every one, so a zombie that a single-secret instance partly took over can't half-complete. The `earlier`/`freed` CTEs are gone, and without previous secrets the statement is `main`'s exactly again. Rows double while rotating, until their ttl.
  2. **Fixed by 1:** a request still running past its ttl under the old secret was run again after the change, since `earlier` filtered on `expires_at` alone. The takeover rule refuses while the lease is live.
  3. **`enqueueMany` deadlocked** when two calls shared keys in a different order. Rows now go in key order.
  4. **`enqueueMany` returned a finished job's id** for an in-batch duplicate, when the old job finished while the insert waited for it. A key the statement inserted is no longer reported as existing.
  5. **The docs' "still needs the old secret" query missed rotated keys** whose old body was used in its grace period, which moves nothing. The query now lists keys rotated before the change unless used after their grace period, and the test runs the query as the docs print it.
  
  Also from the review: `enqueue` and `enqueueMany` no longer throw "found neither…" when the duplicate committed after the snapshot and finished before the follow-up lookup (it now takes the newest job with the key, whatever its status; for `enqueueMany` the throw came after the rest of the batch had committed). A per-job `tx` in `enqueueMany` is refused, not ignored. The docs mention that a key used on both steps moves back and forth until the rollout ends. Mutation checks on the redesign: claiming only under the current secret fails 10 tests, counting a partial claim fails 8, keeping a partial claim's rows fails 2, completing with only some rows fails 1, and no fixed key order fails 1 (a deadlock).
- 2026-11-24: **A second fresh review**, of the idempotency redesign, debouncing and the `enqueueMany` fixes. It proved three bugs and found a fourth; each now has a test that failed before its fix:
  1. **Deadlocks with previous secrets.** Claims and completions locked a claim's rows in byte order, but release (after a failed handler), the lease heartbeat and cleanup took them in whatever order the plan read them: index (collation) order, or where rows sit on disk. A claim from a duplicate and a release could each hold one row and wait for the other. CI's postgres:18-alpine sorts text in byte order (musl), which hid it; the reviewer reproduced it with an ICU column and with rows on pages in reverse order. **Fixed:** every statement that changes several rows of a claim first locks them `order by key collate "C" for update`, and cleanup locks its batch `for update skip locked`, so it never waits on a claim. Single-row statements are unchanged. `tests/integration/idempotency-lock-order.test.ts` gives the key column an `en-x-icu` collation and turns off sequential and bitmap scans in its own database, so the bug shows on CI's image; it reproduced the deadlock (Postgres logged `deadlock detected`) before the fix. Cleanup's `skip locked` has no test of its own.
  2. **A debounced job could fail without running.** Replacing kept `attempts` (the fencing token) but overwrote `max_attempts`, so a job replaced on its last attempt failed for good on its next claim. **Fixed:** `max_attempts = attempts + maxAttempts`, and `last_error` is cleared.
  3. **A superseded running job retried its stale payload after the newest one ran**, because `fail()` decided from the claimed copy. **Fixed** as graphile-worker does: giving up the key caps `max_attempts` at the attempts used, and `fail()` now decides "for good" in SQL against the row. If the stale run fails, `onExhausted` runs as for any job that fails for good; special-casing it couldn't cover a superseded job whose worker crashed, which looks the same as a last attempt.
  4. **The fallback lookup could return a finished job** with a later `created_at` than the live duplicate (enqueued in a long transaction). It now prefers pending and running jobs.
  
  Mutation checks: locking a claim's rows in collation order fails the lock-order test (the first try, ICU order descending, happened to equal byte order for that key and wasn't a real mutation); resetting a replaced job's budget fails 2; letting a superseded job keep its retries fails 2; deciding from the claimed copy fails 1; a fallback that ignores status fails 1.
- 2026-11-25: **A third fresh review**, of the second review's two fixes only (`b34c300`, `c744e68`). The lock order holds under any collation and plan: `mine` is materialized, and its rows are locked under a sort on `key collate "C"` before the outer statement runs. It proved three bugs, and one more risk; each now has a test that failed before its fix (`634954d`):
  1. **A replace overflowed `integer`.** `max_attempts = attempts + maxAttempts` added two int4s, and `maxAttempts` was only checked to be a positive safe integer, so `2_147_483_647` made every replace after the first attempt fail with "integer out of range". The sum is clamped in bigint, and a `maxAttempts` above 2,147,483,647 is refused when defined or enqueued (a patch changeset: before, defining worked and enqueueing failed in Postgres).
  2. **A dead worker's job could be given up instead of replaced.** If the lease ran out between the replace's two statements, the second took its key and cut its retries, so it failed for good with its old payload and `onExhausted` ran. The second statement now requires a live lease, and the next round replaces the job in place.
  3. **"found neither" was still reachable.** When a replace took the duplicate's key between `enqueue`'s statement and its lookup, no row had the key. The changeset said this no longer throws; for `enqueueMany` it threw after the rest of the batch had committed. Both now insert again, up to three rounds (`enqueueMany` re-sends only the unresolved keyed jobs).
  4. **Test gap:** reverting the heartbeat or cleanup half of `b34c300` passed every test. Two tests now cover them (`4f829a3`); each revert fails with `deadlock detected` on both drivers.

  Docs: the replace JSDoc, `docs/jobs.md` and the changeset no longer say a replace takes the call's `maxAttempts` outright, and say that `context.attempt` and backoff carry on from the attempts used. Mutation checks: no clamp fails 1, no cap fails 1, no lease check fails 1, one round in `enqueue` fails 1, one round in `enqueueMany` fails 1. The changed files passed 3 runs per driver.

  **Not fixed:**
  - Without a `tx`, a connection lost between giving up the key and inserting leaves the running job without its key or its retries, and no new job. The caller gets the error, and retrying the call enqueues the job. With a `tx`, both commit or neither.
  - **Open, for the owner:** `retry(id)` resets `attempts` to 0 but keeps `max_attempts`, which now holds attempts used plus the budget. A retried replaced job gets more tries than asked for (3 instead of 2 in the review's test), and a retried superseded job gets only the attempts it had used (1 instead of 5). `context.attempt` and backoff also carry on after a replace. All of it comes from `attempts` doubling as the fencing token. Fixing it properly needs a fence that isn't `attempts`, which means a new column or a per-claim token in `locked_by`. *Decided the same day; see the next entry.*
- 2026-11-25: **A claim count fences workers, not the attempt number.** The owner chose a new column over a per-claim token in `locked_by` (which would change what `lockedBy` shows) and over keeping the design (where `retry` would reset `max_attempts` from the type, dropping a per-enqueue `maxAttempts`).
  - **Schema:** `gw_jobs.claims integer not null default 0`, the first column added after a release. Apps run `drizzle-kit generate` and apply it before deploying; adding it is instant. `JOB_COLUMNS` and the docs list it. Until it's applied, the claim, which every worker runs first, turns Postgres's `42703` into an `invalid_config` error that says to migrate. groundwork checks the Drizzle table object at startup, not the database, so the error can't come earlier.
  - **Fence:** each claim adds 1 to `claims`. Completing, failing and renewing require `claims` to match, not `attempts`. `claims` never goes down, so `attempts` is free to start again.
  - **Replace** sets `attempts = 0` and `max_attempts` to the call's, as graphile-worker does. `context.attempt`, backoff and `retry` treat the new payload as a new job. The overflow clamp from earlier today is gone with the addition; the `maxAttempts` cap stays.
  - **Giving up a key** sets `attempts = greatest(attempts, max_attempts)`, as graphile-worker does, instead of lowering `max_attempts`. The running worker still owns the job (it's fenced by `claims`), `fail()` sees the attempt as the last, and `retry` gives it its full `maxAttempts`. Its record shows attempts at the maximum, though it ran once.
  - **`retry`** is unchanged (`attempts = 0`). This also closes a gap older than 0.4.0: a worker that stalled past its lease on attempt 1, with its job then retried and claimed again by the same worker id, could complete it with its old result. A test now covers that, and the same case through a replace.
  - `JobRecord` gains `claims`, since records mirror every column. `pgCode` moved to `internal/db.ts` for jobs and API keys, next to a new `pgMessage`.
  - **Mixed versions during a rolling deploy:** 0.3 workers fence on `attempts`, and every claim still bumps it, so takeovers between versions stay fenced. Replace (new in 0.4.0) isn't: giving up the key of a job a 0.3 worker is running raises its `attempts`, so that worker's result is dropped as "lost its lease", and when its lease runs out the job fails as if its worker had stopped (`onExhausted` runs). The changeset says to start using `replace` once every worker runs 0.4.
  - 4 new or reworked tests: the stalled worker (replace and retry), attempts and backoff after a replace, retry of a replaced and of a superseded job, and the missing-column error. Mutation checks: fencing on `attempts` fails 4 tests (a superseded job's own worker is fenced out too); not counting claims fails 3; a replace that keeps attempts fails 5; lowering `max_attempts` on give-up fails 1; not touching attempts on give-up fails 2; no migration message fails 1.
- 2026-11-25: **0.4.0 is versioned** (`0515dc2`), at the owner's request to prepare it locally: `main` was fast-forwarded to `feat/replace-jobs`, and `changeset version` turned seven changesets (five minor, two patch) into the changelog. The `claims` migration is moved to the top of its entry by hand. `examples/next-app` now depends on `^0.4.0`; its `^0.1.0` only allowed 0.1.x from npm, which CI's tarball install hid. On the versioned tree: Biome, tsc, 391 unit tests, 228 integration tests with each driver, the smoke test, and the example and README quickstart end to end all pass. Nothing is pushed or tagged; the release waits for the owner, who also wanted to review the `previousSecrets` defaults (2026-11-24 entry) first.
- 2026-11-25: **A fourth fresh review**, of the claim count (`b6f06da`) and the third review's fixes (`634954d`), before release. The fence holds in a 0.4-only deploy: only the claim sets `running`, and every statement that finishes or renews a job goes through it. The review proved four bugs and listed test and docs gaps; each bug now has a test that failed before its fix. 0.4.0 isn't published, so its changelog entry is corrected in place rather than through new changesets.
  1. **One job could stop the whole queue.** Giving up a key sets `attempts` to `max_attempts`. With `maxAttempts: 2_147_483_647`, the claim after its worker died overflowed `attempts + 1`, failing every claim, so no job of any type that worker handles ran again. `maxAttempts` is now capped at 2,147,483,646, and the claim's increment saturates, so a job whose workers kept dying past even that is still claimed and failed.
  2. **A reused key returned yesterday's job.** When a replace took the duplicate's key, the follow-up lookup took any job with the key "whatever its status", so an unpruned finished job came back with `created: false`, and nothing was enqueued. The lookup now takes only a pending or running job. If none is left (the duplicate finished, or a replace took its key), the key is free, so the call goes round and inserts, as it would have a moment later. This replaces the second review's "return the finished duplicate": a finished job with the key may be any earlier one.
  3. **Inside a caller's transaction, replace judged leases by the transaction's start.** `now()` is when the transaction began, so a lease that ran out since looked alive, and the dead worker's job was given up and failed with its old payload. Replace's lease checks now use `statement_timestamp()` (or the injected clock).
  4. **The migrate error was hidden.** `work()` logged it as "could not reach the database", and `get()`/`list()` threw Postgres's own error. All three now go through one helper that turns `42703` into the `invalid_config` error, and `work()` puts that error's message in the log line.

  Also: tests that only `42703` is translated, that `get()` returns `claims`, and that a 0.3-style takeover (attempts bumped, `claims` not) fences out a stalled 0.4 run. `JobRecord.attempts` and `docs/schema.md` say what `attempts` reads after a give-up or a dead worker; `docs/jobs.md` says a retried superseded job runs its old payload. The example's migration was regenerated in place, which a database that ran the old one can't apply; `scripts/example.mjs generate <name>` now adds a migration, and `0001_jobs_claims` follows the unchanged `0000_init`.

  **Not fixed, documented:** a 0.3 and a 0.4 process that share one `workerId` can finish each other's jobs, since 0.3 claims don't bump `claims`. Fencing on `attempts` too would fence out a superseded job's own worker, and the case needs two live processes with one id across versions (Heroku preboot with `workerId: process.env.DYNO`, say). The `workerId` docs now say each process needs its own, and the changelog says so for the rollout. Mutation checks: no saturation fails 1, the old cap fails 1, judging leases by the transaction's start fails 1, a lookup that takes finished jobs fails 2 (each of `enqueue` and `enqueueMany`), the outage headline fails 1, translating every error fails 1.
- 2026-11-25: **Published 0.4.0** through trusted publishing, with provenance (shasum `52de879c…`, `gitHead` `7b7eae8`). With the owner's approval, `main` was pushed (`6d8c1d0..7b7eae8`) and the annotated `v0.4.0` tag with it. CI on `main` passed all 8 jobs, `drizzle-next` included, so the `claims` migration also runs on Drizzle 1.0's migrator. The owner approved the `npm` environment, and the release job ran the full suite and the smoke test before publishing. A fresh install on Node 24 loads all 9 subpaths, its `gw_jobs` has `claims`, and `npm audit signatures` verifies the attestation. The four feature branches stay local; `main` has everything in them.
- 2026-11-25: vante.app and VaultDrop, the two apps that run jobs, moved to 0.4.0, each on a local `fix/groundwork-0.4.0` branch from its `main` (vante.app `b81be32`, VaultDrop `2b774a8`). Each has the version bump and a drizzle-kit migration that adds only `gw_jobs.claims`, so neither schema had drifted. vante.app: typecheck, 258 unit and 25 integration tests on its migrated database. VaultDrop: typecheck, and 78 tests on a fresh database migrated from scratch. vante.app's and VaultDrop's Biome checks failed on their own `main` too, because neither had a `.gitattributes`, so `core.autocrlf` gave this Windows checkout CRLF files. Each branch now adds groundwork's `* text=auto eol=lf` in its own commit (vante.app `70cbac4`, VaultDrop `df35348`). Nothing stored changes, since every text file was already LF. Both full checks pass. bubblehouse-dk has the same gap (585 CRLF files here).
- 2026-11-25: At the owner's request ("do all for me"), the branches went up as pull requests, none merged: vante.app #5 and VaultDrop #20 (the 0.4.0 upgrade and the `.gitattributes`), and bubblehouse-dk #5 (the `.gitattributes` alone, from its `main`; its 441 tests pass). CI passes on VaultDrop (all 9 checks) and bubblehouse-dk (all 3). vante.app's only check, the Vercel preview, fails as it did on #4: `DATABASE_URL` is set for Production only, so `next build` stops collecting route config. That's the app's configuration, not the upgrade. Its production deploys from `main` succeed. Faultline, bubblehouse-dk and Hookline stay on 0.2.0: they only rate-limit, which hasn't changed since.
- 2026-11-27: The owner merged all three: VaultDrop #20 (squashed, `0ced55b`), vante.app #5 (`d60b842`) and bubblehouse-dk #5 (`409a246`). Both production deploys are Ready. VaultDrop's `claims` migration was applied to production before its merge. vante.app's production database had the column already, since 2026-11-25 09:46 UTC. Its local `.env` pointed at production, and Bun loads `.env` by itself, so the agent's `bun run db:migrate`, meant for the Docker database while testing the upgrade, migrated production. Only `0010` was pending and 0.3 ignores the column, so nothing broke, and the owner's run today found nothing to apply. The owner ran today's migrations: auto mode blocked the agent from reading either app's production secrets, and vante.app's `DATABASE_URL` is a Sensitive Vercel variable that `vercel env pull` can't return. vante.app's `.env` now points at its Docker Postgres. Before running an app's script that connects to a database, check which host it resolves. For the next release that adds a column, each upgrade pull request should say to migrate production before merging. Neon's plan has no room for a preview database, so vante.app turned off preview deployments (#6): `git.deploymentEnabled` is `{"**": false, "main": true}`, since `*` misses branch names with a slash. #6 got no preview, and its merge still deployed to production.
- 2026-11-27: **The owner asked for a stable 1.0 now** ("it will take a long time for drizzle 1.0 … fix each bug and make a stable 1.0.0 release"). A stable release can't need a Drizzle release candidate, since `npm install` gets 0.45 from `latest` and would refuse the peer, so 1.0 is on Drizzle 0.45 and the move becomes 2.0 (section 9). The work is on `feat/1.0`.
- 2026-11-27: **Column transforms.** A postgres-js client with `postgres.camel`, `pascal` or `kebab` renames result columns, and every module failed on one (87 of 221 integration tests with `camel`). `rowsOf()` now reverses the three: every column groundwork reads is lower snake_case with no underscore before a digit. `health()`'s `failed_24h`, which `camel` made `failed24h`, is `failed_last_day`. JSON was never at risk, since groundwork reads it as text and the transforms only rename keys inside `json`/`jsonb` values. `GW_TEST_TRANSFORM` runs the whole suite on such a client, and CI does once with `pascal`; a focused test checks every module with snake_case JSON keys and fails 11 of 18 without the fix.
- 2026-11-27: **Two fresh reviews before 1.0**, by agents given only the code: one for correctness and security, one reading the public API as if freezing it. The correctness review found no security bug. It proved six bugs, each now with a test that failed before its fix:
  1. A result Postgres couldn't store made a succeeded job count as failed: it ran again, then `onExhausted` reported work that was done. Such a result is stored as `null`, with an error logged; a database error while recording the outcome leaves the job to its lease.
  2. `\u0000`, and a lone surrogate in `jsonb`, made audit entries, enqueues and API-key writes throw inside the caller's transaction. `storable()` (in `src/internal/text.ts`) puts U+FFFD in their place in JSON strings and keys and in free-text columns, as text parameters already did for lone surrogates. A `dedupeKey` is refused instead: cleaning could make two keys one.
  3. A schema whose `validate` throws left the job running until its lease ran out, logged nothing, and made `runOnce()` throw. It now fails the job at once with the real error, and one job's error never stops `runOnce()` or other jobs.
  4. `work()` added a `.then` to every running job's promise on each idle poll: about 86,000 a day for one long job. One listener set replaces it.
  5. A `cost: 0` peek started a fixed window, or restarted an expired one, in all three stores. Each answers a peek without writing now.
  6. `jobsRoute` didn't check `budgetMs` or `concurrency` until a request came, so a typo made every cron call a 500. It checks both at startup.
- 2026-11-27: **The API review's changes**, all made before 1.0 because they break: `budgetMs` became `budget: Duration` (runOnce and jobsRoute, the only input durations in milliseconds; passing `budgetMs` throws a message naming the new option); `ApiKeyEvent` is a union on `type`; `VerifyResult`'s failure branch has `missingScopes`, `rateLimit` and `quota` like the success branch, not optional fields; `RateLimitStore` is opaque, because its contract only fits today's two algorithms (no app had a custom store); `backoffDelayMs` is no longer exported; a new `conflict` error code replaces a plain `Error` when `replace` keeps losing to concurrent enqueues; `Groundwork`'s type parameters default to `string`; and `jobsRoute`'s secret can be a function, as `createGroundwork`'s could. Departures from the review:
  - **The API-key failure reasons stay as they are** (`missing`, `forbidden_scope`…), not prefixed with `api_key_`. vante.app branches on `reason === "forbidden_scope"`, and apps hand the codes to their own clients, so renaming them would break third parties. docs/releasing.md now names them as part of the stable contract.
  - **A `suspend` event has no `until`:** it's on the key as `suspendedUntil`.
  - **A table that needs a migration stays `invalid_config`**; the docs now say which `invalid_config` errors only a request can find.
  - Left as additive for 1.x: a cost from `withRateLimit`'s key function, pagination for `apiKeys.list` and `jobs.list`, `from`/`to` filters on jobs, a configurable circuit-breaker wait, a `details` field on `GroundworkError`, and a recording logger in `./testing`.
  Docs: a 1.x version policy (docs/releasing.md "Versions"), and the stale 0.x wording ("when the jobs module lands", "exactly once") is gone. `release.yml` now also refuses a prerelease Drizzle and an example whose groundwork range is stale. The example depends on `^1.0.0`.
  **Known and not fixed**, each unproven or out of reach: a key-prefix collision during `apiKeys.create` inside a caller's transaction aborts it instead of retrying (48 random bits); `rotate()` without `tx` stays made if its audit write fails, and the new key is never shown; a job's `delay` counts from the start of the caller's transaction; and the rate limiter has no single probe after a store outage, so every request in the second after each 5s break waits the full timeout.
- 2026-11-27: **A third fresh review, of the branch's own changes**, proved four bugs, each now with a test that failed before its fix:
  1. A Postgres peek always said `allowed: true`, even over a lowered limit, while memory and Redis said `false`. It now decides from the row it read, with the same `fits` as the other stores.
  2. Identifiers still threw on `\u0000`: an API key's `ownerId`, an audit entry's `actor.type` and `entity.type`, and an idempotency `scope`.
  3. Cleaning identifiers broke lookups, since a filter with the original value didn't match what was stored.
  Both now follow one rule: free text is cleaned, identifiers (ids, types, scopes, owner ids, request ids, IPs, `dedupeKey`) are refused with `invalid_argument` in writes and in filters, through `storableId()`.
  4. `jobsRoute(gw)` without options threw a raw `TypeError`; it's `invalid_config` again.
  Noted, not changed: a schema whose `validate` throws now fails the job for good, so docs/jobs.md says to keep it pure.
- 2026-11-27: **Published 1.0.0** through trusted publishing, with provenance (`gitHead` `278cf90`, SLSA v1). `feat/1.0` was fast-forwarded into `main`, versioned with `changeset version` (one major and four patch changesets), and pushed with the annotated `v1.0.0` tag. On the release commit, all of these passed: Biome, tsc, 399 unit tests, 265 integration tests with each driver, with `postgres.pascal` and with parallel workers, drift, the API reference, the smoke test, and the example and README quickstart end to end. CI on `main` passed all 9 jobs, the Drizzle 1.0 release candidate included. The owner approved the `npm` environment. A fresh install from npm loads all 9 subpaths, and `npm audit signatures` verifies the attestation. vante.app and VaultDrop are still on 0.4.0.
- 2026-11-30: **The owner asked for groundwork to fit backend projects**, starting with vante-new-bots (Discord bots on Bun) and the `discord-ts-bot` template. A survey of the bots found the following. They use Bun.SQL and Bun's RedisClient. Their API runs on `Bun.serve` with tRPC. They have 22 `Bun.cron` jobs in Europe/Istanbul time, in-memory command cooldowns, Redis `INCR`/`EXPIRE` counters, and reminders, temp bans and giveaways polled from tables with no retries. Their API has one shared `API_TOKEN`, and dashboard config writes leave no audit record. The owner chose four features (Bun support, cron schedules with a time zone, job progress, helpers for Fetch servers with a bots guide) and asked for extras, all for a 1.1.0 on `feat/backend`:
  - **Bun support:** the integration suite runs on Bun.SQL in CI, and the Redis store on Bun's client. Bun.SQL reports a SQLSTATE in `errno`, not `code`, so `pgCode()` had missed unique violations and missing columns there; it reads both now.
  - **Cron schedules:** `schedule(name, { cron, timezone }, fn)` in `src/jobs/cron.ts`, with no new dependency, as `Intl` gives wall-clock time. A schedule's `every` column holds `cron:<expression>|<zone>`, so there's no migration. The every-schedules' tick statement also finds due cron slots, and a compare-and-swap claims each one, so the usual poll is still one round trip. A missed slot runs once, with `scheduledAt` the slot. `ScheduleHealth` gains `cron` and `timezone`, and `every` is the longest gap.
  - **Job progress:** `context.progress(value)` stores `{ claim, value }` in a new nullable `progress` column. `get()` and `list()` read it through `to_jsonb(j)`, which gives `null` before the migration, so only `progress()` needs it. Progress from an earlier claim is hidden, so nothing else has to clear it.
  - **`@vantedev/groundwork/http`:** `createHttpHelpers` gives the `/next` wrappers for any `Request`/`Response` server, plus `jobsRoute` and `getClientIp`. A second argument the server passes reaches `extras` only if it's a plain object, so Bun's `server` isn't copied in. `apiKeys.missingScopes()` serves tRPC middleware that verifies once per request. docs/http.md covers Bun.serve, Hono and tRPC; docs/backend.md maps the bots' patterns onto groundwork.
  - **Extra:** `handle.cancel({ dedupeKey, tx })`, for a temp ban lifted early.
  - **Not added: a lock primitive.** The bots' "once per period, given back if it fails" claims are a limit-1 rate rule plus `reset()`, which docs/backend.md shows. Their cross-process mutexes don't exist, since each feature lives in one process. A lock would be API to keep for no proven need.
- 2026-12-01: **A fresh review of `feat/backend`** proved seven bugs and a cron-semantics difference, all fixed, each with a test that failed first:
  - Cron times were wrong in zones more than 12 hours ahead of UTC (Chatham skipped runs, Auckland ran a repeated hour at its second occurrence), because the offsets were sampled only 12 hours either side. Unit tests now compare `next()` with a minute-by-minute `Intl` reference around every 2026 offset change in eight zones.
  - `longestGapMs` counted 1,000 runs, so a busy weekday schedule looked unhealthy every weekend, and defining one blocked for over a second. The gap is measured day by day now, and `next()` skips minutes clearly before its start; both take milliseconds.
  - `*/n` in a day field counts as `*` for the day rule, as in Vixie cron.
  - Cron slots were due 5 seconds early, as `every` ticks are, so midnight jobs ran on the previous day; cron slots are due only once passed.
  - The slot claim compared `next_run_at::text`, which depends on the session's `DateStyle`. On Postgres 16, "IST" read as Israel, and the schedule never ran. The slot is an ISO UTC string now, and the integration test fails on Postgres 16 without the fix.
  - `schedule()`'s two overloads made `Parameters<Jobs["schedule"]>` lose `{ every }`, which breaks 1.0 code. It takes `ScheduleOptions | CronScheduleOptions` again, and each type has `?: never` for the other's key.
  - An `/http` route's `extras` was required, though the docs call it with the request alone.
  Also corrected: the progress docs now say an app's own `select().from(jobs)` needs the column too. Not changed: the first cron slot comes from the app's clock while ticks use the database's, so a large skew could run or skip the slot nearest the definition. That's unproven, and it only touches a schedule's first slot.
- 2026-12-01: **1.2.0 on `feat/1.2`, after the owner asked for more features for the bots and backends and chose all five proposed:**
  - **Small additions** (the 1.x list from the API review): `after` cursors for `jobs.list` and `apiKeys.list` (newest first, on `created_at` truncated to the millisecond that JavaScript dates hold, then `id`), `until` on `jobs.list`, a `{ subject, cost }` return from `withRateLimit`'s key function, `outageRetry` for the rate limiter's wait after a store outage, and `createRecordingLogger()` in `./testing`. Not added: a `details` field on `GroundworkError`, with no caller that needs it yet.
  - **Counters** (`./counters`, table `counters`): a sum per name, subject and bucket. Buckets come from `date_trunc(period, at, zone)`, so a day is a local day across DST, and `series()` steps them in local time with zeros filled in. `add()` returns the bucket's total from its upsert, for caps without a race. Each row carries its own `expires_at`, so `prune()` needs no counter definitions and can run from any process.
  - **Settings** (`./settings`, table `settings`): only what a scope changed is stored, over defaults that aren't. Patches deep-merge, arrays replace, and `null` brings back the default. The merged result is checked against the Standard Schema before it's stored. Writes are optimistic on a `version` column, since groundwork only needs `execute()` and Neon's HTTP driver has no transactions: a concurrent change is retried, with jittered backoff, up to ten times, and an explicit `version` makes a stale form save a `conflict`. Stored settings that a tightened schema refuses make `get()` throw `invalid_config`, but `patch` and `reset` start from them leniently so they can fix them. `createGroundwork` audits changes only when `audit.actions` includes `settings.update`, so `gw.audit`'s types don't change.
  - **Burst detection** (`./bursts`, table `bursts`): distinct members per scope within a window, one row per member, plus a row with member `''` while tripped. A hit commits its row before counting, so of simultaneous hits the last to commit sees them all. At the threshold, the trip row is taken `for update`, and only the caller that inserts it, or revives an expired one, gets `trippedNow`. A test of 30 simultaneous hits gets exactly one. There's no `tx` option, since the hit has to commit before it counts.
  - **Webhooks** (`./webhooks`, no table): delivery jobs of type `groundwork.webhook`, signed as Standard Webhooks v1 (checked against the specification's example). Endpoints stay in the app's table behind `resolve()`, read at delivery time. Failures that retrying can't fix (410, a missing endpoint, a non-http(s) URL, a `checkUrl` refusal, a bad secret) complete the job with `delivered: false` and call `onFailure`, since jobs have no "fail now" switch. Redirects aren't followed, and fetch errors are described without the URL. `createGroundwork` defines the job type whenever `webhooks` is configured, so a worker that never touches `gw.webhooks` still delivers.
  - The test migration `0007` adds all three tables. Apps add them only if they export them: they're additive, and a module throws `invalid_config` naming its missing table.
- 2026-12-01: **Two fresh reviews of `feat/1.2`**, one of counters, bursts and the small additions and one of settings, webhooks and `createGroundwork`, proved eleven bugs. All are fixed, each with a test that failed first:
  1. **Name collisions:** an app's own `counters`, `settings` or `bursts` export, which `import * as tables` passes along (vante.app has a `settings` table), failed to compile, and `getJobs()` threw building the cleanups for it. The three keys take any value now. The cleanups run only for groundwork's tables, and using the module explains how to pass groundwork's table under another name.
  2. **Hourly series across DST:** they stepped local time, merging the two buckets of a repeated hour and repeating a skipped one. Hourly series now collect the distinct buckets `add()` uses for points every 15 minutes.
  3. **Ambiguous zones:** counters took zones Postgres reads differently from `Intl`: `+03:00` as UTC-3, and `CET` or `EST` as fixed offsets. They take `UTC` or a slash-separated name now.
  4. **Page cursors under `extra_float_digits = 0`:** fractional milliseconds printed rounded, so `after` repeated a row forever. Job and API-key times are whole milliseconds now.
  5. **Settings versions after a reset:** a reset deleted the row and versions restarted, so a stale `version` could match. A reset now empties the row and bumps the version.
  6. **Shared settings objects:** nested defaults and the cached value were shared with callers. Each read builds its own value from the cached JSON.
  7. **Stale settings cache:** a read in flight during a change or an `invalidate()` cached the old value. A generation counter and a version check stop it.
  8. **Saved but reported as failed:** a settings actor the audit log refuses saved the change and then threw. The actor is checked first.
  9. **Declared but not recorded:** declaring `settings.update` without the `auditLog` table silently recorded nothing. It's `invalid_config` now.
  10. **Bad secret lists:** an endpoint with an empty secret list, or more than ten, was retried for a day. It gives up at once as `invalid_endpoint`.
  11. **Webhook ids with dots:** an id with a dot made the signed text ambiguous (the specification forbids them). They're refused, and secrets need the specification's 24 bytes.
  **Docs:**
  - Given-up webhooks are `completed` jobs, not `failed` ones.
  - `checkUrl` can't stop DNS rebinding, so docs/webhooks.md shows a `fetch` that checks the address it connects to. Its first version was never run and had a hole: a URL holding an IP address skips the DNS lookup, so `http://127.0.0.1/` got through. Found and fixed on 2026-12-03, before the tag, by running the page's own code against a local server. It works on Node. Bun's built-in `undici` ignores `dispatcher`, so there it protects nothing, and the page says so.
  - `onFailure` can run twice if a worker stops at that moment.
  - docs/next.md's `cost` came from a client header, which a cost of 0 bypasses.
  - The bots guide sends webhooks without configuring them, and its moderation example would have duplicated `gw.settings`' audit entries.
  **Not changed:**
  - The default webhook backoff has no jitter, and `Retry-After` is ignored. Both are recommendations in the specification, not requirements.
  - Settings writes without `tx` are stored before they're audited, as API-key changes are. The docs say so.
- 2026-12-03: **Published 1.1.0** through trusted publishing, with provenance (shasum `c37ff820…`, `gitHead` `7c9a5f8`, SLSA v1), after the owner approved the `npm` environment.
- 2026-12-03: **Published 1.2.0** the same way (shasum `e34b2f2a…`, `gitHead` `79338bf`, SLSA v1). With the owner's approval, `feat/1.2` was merged into `main`, versioned with `changeset version`, and pushed. The first CI run on `main` failed on a settings cache test that assumed its held query had already run (`b93f908` fixed the test). On `79338bf` all 11 CI jobs passed. The annotated `v1.2.0` tag was pushed only after 1.1.0 was on npm, as `latest` goes to whichever version publishes last. A fresh install from npm on Node 24 loads all 14 subpaths, passes the smoke test's Postgres and type checks, and `npm audit signatures` verifies the attestation. npm served the version about six minutes after the release job turned green ("Your package is being processed"), so a 404 right after a release isn't a failed one. vante.app and VaultDrop are on 1.0.0: the owner merged both upgrades (vante.app #7, VaultDrop #23) on 2026-11-30.
- 2026-12-04: vante.app and VaultDrop moved to 1.2.0, each on a local `chore/groundwork-1.2.0` branch from its `main` (vante.app `c7b297f`, VaultDrop `95e9413`), not pushed. Each has the version bump and a drizzle-kit migration that adds only `gw_jobs.progress`; no source changed, and neither app uses a 1.1 or 1.2 feature yet. vante.app: check, 258 unit and 25 integration tests, and a production build. VaultDrop: check, 78 tests on PGlite and on Postgres 18, and a production build. Both suites also pass without the column, as the changelog promises, so the order of migrating and deploying doesn't matter here. vante.app's migration ran only on its Docker database: the host was checked first, and the column was missing there before and present after. Faultline, Hookline and bubblehouse-dk stay on 0.2.0, as decided on 2026-11-23: they only rate-limit. Drizzle 1.0 is still `1.0.0-rc.6`, so the draft pull request #1 keeps waiting; it conflicts with `main` by now and needs a merge before it's finished.
- 2026-12-04: With the owner's approval, both 1.2.0 upgrades were pushed, merged and deployed the same day (VaultDrop #25, squashed as `9a98151`; vante.app #8, merge `41d3305`). VaultDrop's nine checks passed; vante.app has no CI, so its local run counted. Both sites and their health routes answer 200. The `progress` migrations still have to run on both production databases; the owner does that. VaultDrop's production deployments aren't listed in GitHub's deployments API, so look in `vercel ls`.
- 2026-12-08: The owner applied the `progress` migrations to both production databases. The dev dependencies moved to postgres 4.2.0, ioredis 6.1.1, redis 6.4.0 and Biome 2.6.10 (#2), with every check passing.
- 2026-12-08: **`notify` for jobs, on `feat/listen-notify`, which the owner chose from three proposals** (wake-up on enqueue, OpenTelemetry spans, and sliding-window rate limits, which I advised against since the token bucket covers them). The polling it replaces costs the bots a query a second per idle worker, and up to a second before a new job starts.
  - **Sending:** `pg_notify(channel, type)` sits in the `returning` list of each statement that makes a job due (enqueue, the replace, `enqueueMany`, `retry`, `trigger`), so there's no extra round trip, and Postgres sends it at commit, once per channel and payload. A data-modifying CTE runs to completion and computes its `returning` list even where the outer query reads none of it, which a probe confirmed before relying on it. A schedule tick sends nothing, since the worker that ticked claims the job next; a failed job's retry neither, since the worker that failed it looks at what's due next.
  - **Listening:** `work()` reads the driver client from the Drizzle database's `$client`. postgres-js and Bun SQL have `listen()`, on a connection of their own that they reconnect, calling `onlisten` each time. A node-postgres `Pool` lends a connection for the worker's life, and groundwork reconnects it (1 s, doubling to 30 s). PGlite, whose `listen` takes a transaction as its third argument, and a single `pg.Client` are left polling, with a warning once. Each (re)listen wakes the worker, since notifications sent meanwhile went to no one.
  - **Sleeping:** while listening, an idle round asks the database (on its clock) when the next job of its types is due (`run_at` after now, so a running job's lease counts) and when its next schedule is, and sleeps until then, a notification, or `pollInterval`, which defaults to 30 s while listening. A notification or a finished job during a round sets a flag that the round's sleep checks first, so a job committed after the round's claim doesn't wait for the poll.
  - **Off by default:** Postgres takes a database-wide lock at the commit of every transaction that notifies, which serialises enqueuers at high rates. The channel is the jobs table's name, or a hash of it when it isn't a plain lowercase identifier (a schema, capitals, over 63 bytes), so every driver quotes it the same way. A transaction pooler can't hold a `LISTEN`; the docs say to give the worker a direct URL.
  - **Two old bugs it exposed,** harmless with a 1 s poll and real with 30 s. An abort that landed while the worker waited on the database fired before the round's sleep listened for it, so `work()` resolved a whole `pollInterval` later. And a job that finished during that wait (having set a retry) left the round's view of what's due stale, so the worker slept through the retry; the full suite caught it with two of the three drivers. Both are fixed through the flag above. A test with a slow `db` fails without the first fix.
  - **Tests:** 17 integration tests per driver and with `postgres.pascal`: what each call sends, nothing for a duplicate, a cancel or a missing retry, nothing before commit or after a rollback; with a one-minute poll, a new job, a job in a transaction, a delayed job, a backoff retry, schedule ticks, `trigger()` and `retry()` all run within seconds; after `pg_terminate_backend` on the listening session it listens again and runs what was enqueued meanwhile; it unlistens when it stops; a table in a schema; the fallback for a client that can't listen; `createGroundwork`'s option. 8 unit tests cover the channel name, driver detection, retries, a hung subscription on stop, and the `Pool`'s reconnect.
- 2026-12-08: **Published 1.3.0** through trusted publishing, with provenance (shasum `813487fb…`, `gitHead` `511e9c0`), after the owner approved the `npm` environment. #3 was squashed into `main` (`094a50a`) once its 11 checks passed, Postgres 16 and the Drizzle 1.0 release candidate included, then versioned with `changeset version` and pushed with the annotated `v1.3.0` tag. npm served it about 90 seconds after the run, and `npm audit signatures` verifies it.
- 2026-12-08: discord-ts-bot moved to 1.3.0 with `jobs.notify` on, on `feat/groundwork-1.3`. Bun's `idleTimeout` (the template's 30 s) doesn't close the listening connection: a probe with 2 s still got a notification after 6 s idle. Its reminder test made a job due with a direct `update` of `run_at`, which sends nothing, so the worker slept through it; the test now notifies as enqueueing does, and `docs/jobs.md` says how. All 30 of its tests pass.
- 2026-12-08: **A docs site, in `website/`, on `feat/docs-site`,** which the owner asked for, built with Fumadocs 16 on Next.js 16. It has its own `package.json` and lockfile, like `tools/api-docs`, so the package and its checks don't depend on it.
  - **One source:** `website/scripts/sync-docs.mjs` makes the pages from `docs/*.md`, the README's quickstart and "Why", `CHANGELOG.md` and `docs/api`, into `website/content/docs`, which git ignores, before every `dev`, `typecheck` and `build`. Titles come from each file's first heading, descriptions from `docs/README.md`, and the sidebar's sections and icons from a list in the script. Links between docs become site links, other repository links become GitHub links, and a link to a missing file fails the build. `filename=` on a code block becomes Fumadocs' `title=`, and an `npm install` block becomes a tab per package manager. Guides and the API reference are two root folders with a switcher.
  - **The home page** follows the README banner: slate, with the modules as indigo strata on "your postgres", plus a tabbed showcase of the README's own code, the principles, the modules, the 1.3 wake-up and the runtimes. It has search, a Markdown copy of each page, `llms.txt`, and social cards.
  - **Checks:** a crawl of the built site found one broken anchor, and it was in `docs/migrating.md` itself (`budgetms`, from before `budgetMs` became `budget`), so GitHub had it too; fixed there. A new CI job type-checks and builds the site. Root Biome covers `website/` with the overrides the example app has, plus Tailwind's CSS directives.
  - **Hosting:** with the owner's approval, #4 was squashed into `main` (`a5a2887`) once its 13 checks passed, and the site is live at https://groundwork-docs-dun.vercel.app (the plain `groundwork-docs.vercel.app` was taken). It's the Vercel project `groundwork-docs` in the `vante-development` team, connected to the repository: a push to `main` deploys production, and a branch gets a preview. Settings: root directory `website`, with files outside it included (the sync reads `docs/`), Node 24, no pull-request comments, and an ignore command that skips the build unless `website/`, `docs/`, the README, the changelog or `package.json` changed. The first production build took 28 s; a crawl of the live site found no broken links, and the social cards use the production domain. `.vercel` is git-ignored. `lib/shared.ts` used to read `../package.json` when it loaded, which the proxy and the search route would have done on Vercel, where there's no repository around them; the sync now writes `content/version.json` for the home page instead.
  - **The domain:** the owner added `groundwork.vante.app` (`vante.app` is on Vercel DNS in the same team). The README links to it from a badge, its nav and its Documentation section, the repository's website field points to it, and so does `homepage` in `package.json`, which npm shows from the next release on. Social cards take the address from `VERCEL_PROJECT_PRODUCTION_URL`, which Vercel sets to the shortest custom domain when it builds.
- 2026-12-08: **A `groundwork` command, on `feat/cli`,** which the owner asked for, to make developing their Next.js apps and the bot template faster: generators, a setup check, ops from the terminal and a live dashboard. It ships in the package as a `bin` (`dist/cli/main.js`) for the next minor, 1.4.0.
  - **No dependencies:** arguments with `node:util` `parseArgs`, prompts and the dashboard on raw `readline` keypresses and ANSI codes, colours off without a terminal or with `NO_COLOR`. The database comes from the project: Bun's `SQL` under Bun, otherwise `postgres` or `pg` resolved from the project's root, then from groundwork's own folder. Tables come from `groundworkTables()` with the configured prefix and schema. The URL is only ever printed as `user@host:port/database`.
  - **Config:** `groundwork.config.json` is optional. Without it the CLI reads the source: the files calling `createGroundwork` and `drizzle(`, how the project imports them (a workspace package, the `@/*` path from `tsconfig.json`, or a relative path), the schema from `drizzle.config` or a `schema/index.ts`, the table prefix and the key namespace. `init` writes what it found for the owner to check. `.env.local` and `.env` are read without overriding the environment.
  - **Generators:** built-in templates are TypeScript in `src/cli/make/builtin.ts`, so they compile into `dist` with no files to copy. A project's own go in `.groundwork/templates/<name>/` (`template.json` and a `files/` tree that mirrors the project). The template language is small and strict: variables with case filters, `if`/`unless`/`else` with `==`, `each`, block-tag lines removed, and an unknown variable is an error with its file and line, except `deps.*`, which is false. Nothing is written until the whole plan is known, an existing file needs `--force`, a path can't leave the project, and an injection already present is skipped. The route template builds its nesting in code rather than text, so the output reads like hand-written code before any formatter runs; afterwards the project's Biome or Prettier runs if it has one.
  - **Ops:** `doctor` (env, Postgres 16+, every table's columns against the factories, jobs waiting over 5 minutes, expired leases, failures, schedules, and with `--notify` a LISTEN/NOTIFY round trip), `jobs`, `schedules`, `audit` (with `--follow`) and `keys`. `jobs.health()` only reports schedules defined in the calling process, so the CLI reads the schedules table itself and judges a schedule from its row: behind after 2 minutes overdue, failing when its last run failed. `trigger` sets `next_run_at` to now, since `jobs.trigger()` needs the schedule defined locally. Keys use the app's secret and namespace, and record `apiKeyAuditEvent`s with the CLI as the actor when the audit table exists.
  - **The dashboard** (`ui`): overview, jobs, schedules, audit and keys tabs, refreshed every 2 s and on the jobs channel's notifications, with confirmations before anything changes. Its terminal is injectable, which is how the test drives it, and `--once` prints one frame.
  - **Found while testing:** a `void db.execute(…)` never ran (Drizzle queries are lazy until `then`), which made `doctor --notify` blame a pooler on a direct connection; schema detection used the file calling `groundworkTables()`; templates failed without zod; and a route with no wrappers left unused imports and untyped parameters.
  - **Tests:** every template is generated into a Next.js app and a Bun backend and typechecked with `strict`, `exactOptionalPropertyTypes` and `noUnusedLocals` against groundwork's source; 13 integration tests run the commands against Postgres (a key the CLI creates verifies in `createGroundwork` and is in the audit log) and drive the dashboard with keypresses; 23 unit tests cover the template language, detection, `.env` parsing and arguments. The smoke test runs the npm-linked `groundwork` from the packed tarball and generates a file with it. The build fails if the bin is missing or lost its shebang.
- 2026-12-09: **Generators for discord-ts-bot, and what they needed from the CLI,** on `feat/cli` and on the bot's local `feat/groundwork-cli` branch.
  - **The bot's templates** in its `.groundwork/templates`: `command` (category, options of each kind, aliases, a permission, a cooldown; a text option that isn't last gets `rest: false`, since by prefix the last one takes the rest of the message), `component` (a button with a helper that builds it from the definition's `id`, or a select menu), `modal`, `context`, `event`, `cron`, and `plugin` (a package with a manager on `bot.<name>`, optionally a job and a schedule defined in its constructor, as `@plugin/reminders` does, added to the app's `package.json` and to `plugins` in `main.ts`). Jobs and schedules live in plugins there and `Bot` starts the worker itself, so its config offers only the `table` built-in. `main.ts` got a comment inside `plugins` to inject before; with it, Biome keeps the array on several lines. Every template, with a spread of answers, passed the bot's `tsc`, `biome ci` and all 30 of its tests, which load every generated file through the framework's own checks; the generated files were removed afterwards.
  - **For the CLI:** a `list` prompt (comma-separated, `pattern` checks each item), a `json` filter that writes an answer as a string literal (the formatter then gives it the project's quotes), extra `paths` keys for templates, and `builtins` to choose the built-in templates offered. Biome now runs as `check --write --linter-enabled=false`, which also sorts imports as `biome ci` wants them, falling back on `format`. Two injections into one file were reported as one line added; they're one change counting both now. The new `filters` table first shadowed a local of the same name, which the bot run caught.
  - **The command's name:** an unrelated npm package is called `groundwork`, with a `groundwork` bin. `npx groundwork` offers to install it wherever this package's bin isn't linked, such as a workspace root under Bun's isolated linker. The docs say `npx @vantedev/groundwork`, or a `"gw": "groundwork"` script, and the smoke test runs the scoped form.
- 2026-12-09: **Published 1.4.0** through trusted publishing, with provenance (shasum `1ae876d3…`, `gitHead` `5156403`), after the owner approved the `npm` environment. #5 was squashed into `main` (`4937115`) once its 13 checks passed; its first run failed only because `docs/api` was stale: the CLI imports `node:` modules, so TypeDoc's program also has Node's declarations of `Error.cause` and `captureStackTrace`, and `GroundworkError`'s inherited members gained them. Locally before the tag: `check` and all 845 tests, Redis included. `npx @vantedev/groundwork@1.4.0` runs from an empty folder, and a fresh install's attestation verifies. Before the release, `npx @vantedev/groundwork` failed with "could not determine executable to run", since 1.3.0 has no bin; npx can keep that copy cached, so `@1.4.0` or `@latest` is the safe spelling for a while. discord-ts-bot moved to 1.4.0 with the generators and a `gw` script (#4, merge `dc95df8`): its one check passed, and locally `tsc`, `biome ci` and all 30 tests.
- 2026-12-09: **Locks and per-key job concurrency for 1.5.0, on `feat/1.5`,** after the owner asked to keep improving the project with useful features. Both come up in every app this serves: a dashboard's "rebuild" button or a cron route that must not run twice, and a bot whose jobs for one guild must not overlap.
  - **`gw.locks`:** one row per name in a new `locks` table. Taking a lock is one `INSERT … ON CONFLICT DO UPDATE … WHERE expires_at <= now`; renew and release match on name, owner and token. `run()` renews every third of the ttl, aborts its signal when a renewal finds the lock gone or a local watchdog sees the lease end first (so a hung renewal still aborts), and releases in `finally` after the last renewal settles. Not advisory locks: those are tied to a connection, so they break behind PgBouncer or Supavisor in transaction mode, can't be listed with their holder, and don't survive a reconnect.
  - **Fencing tokens stay monotonic across `cleanup()`:** a token is `greatest(last + 1, now in ms)`. Counting from 1 would restart a name's tokens after its row is deleted, so a holder that stalled past a cleanup would hold a higher token than the next holder.
  - **Renewal races a release:** a renewal blocked behind a release rechecks its row with the release applied, but compared it against the time the statement started, and extended the released lock (a test caught it 3 times out of 3). The renewal now compares against `clock_timestamp()`, which the recheck reads again.
  - **`concurrencyKey`:** a nullable `concurrency_key` column and a unique index on it `where concurrency_key is not null and status = 'running'`, so only the claim (the one place a job becomes `running`) can conflict. The claim skips keys with a running job (`not exists`, served by that index), keeps the first job per key from its locked candidates (`row_number()`, since `FOR UPDATE` can't be combined with `DISTINCT`), and claims again when keys left jobs out, so free slots fill past a key with many due jobs. Two workers that pick the same key at once: one gets 23505 and claims again. Keys are global, not per type, so a charge and a refund for one account can share one.
  - **Before the migration:** workers look the column up in `pg_attribute` (a query that can't fail, so it's safe in a caller's transaction), use the old claim without it, and look again every minute. Enqueueing with a key gives an `invalid_config` error that says to migrate, the way `progress` did in 1.1.0.
  - **CI found a `runOnce()` race:** the smoke test saw 7 of 8 jobs. When the last job in flight finished while the worker was claiming, the claim had already looked, nothing was in flight any more, and `runOnce` returned, leaving the job that finish had freed a key for (or a follow-up it enqueued, which was possible before 1.5 too). It now claims once more when a job finished during the round. A test makes the claim answer late to force that interleaving; it failed 3 times out of 3 before the fix. The example app also needed its own migration (`examples/next-app/drizzle/0003_locks_and_concurrency.sql`).
  - **Checked:** `check`, all 868 tests, the integration suite on node-postgres, Bun SQL and with `postgres.pascal` (400 each), `db:drift`, the smoke test (the packed package on Node and TypeScript 5.9, 6.0 and 7.0), and the docs site's build. Mutations confirmed the tests catch a claim that ignores keys and a renewal that uses `now()`.
- 2026-12-09: **Published 1.5.0** through trusted publishing, with provenance (shasum `e1cad635…`, `gitHead` `c1451fe`), after the owner approved the `npm` environment. #6 was squashed into `main` (`5b5ec01`) once its 13 checks passed; its first run failed on the smoke test (the `runOnce()` race above) and on the example app's missing migration. Locally before the tag: `check` and all 869 tests. npm served it about three minutes after the run; a fresh install verifies its registry signature and attestation, `@vantedev/groundwork/locks` imports, and `npx groundwork --version` prints 1.5.0. The docs site shows v1.5.0 with the locks guide. discord-ts-bot stays on 1.4.0: its one job (`reminder.deliver`) needs no key, and moving would mean a migration for the new column, which waits until the owner wants its database changed.
- 2026-12-09: **One-time tokens and codes, and `groundwork locks`, for 1.6.0, on `feat/1.6`,** continuing the owner's request for useful features. Every app this serves sends password reset links, email codes or invites, and each hand-rolls a table for them that usually stores the token in plain text, forgets to make "use once" atomic, or lets a six-digit code be guessed.
  - **One table, two kinds:** `kind` is `token` (43 random base64url characters, for links) or `code` (4 to 12 characters a person types). Both are stored as an HMAC-SHA256 under a new `tokens` HKDF purpose, so a leaked database alone can't be used to try codes. A code's HMAC includes its subject, and a code is looked up by subject: short codes collide across subjects, so the unique index on `hash` only covers tokens.
  - **Purposes are defined once, as a token or a code, with `data` typed by `define<TData>()`.** The purpose goes into the HMAC, so a password-reset token can't be replayed as an email-change one even if both handlers forget to check.
  - **Using one is a single `UPDATE`:** a token's adds a use only while `uses < max_uses`, it isn't revoked and hasn't expired; a code's targets the subject's latest usable code and adds either a use or a wrong guess depending on whether the hash matches. The row lock makes concurrent guesses take turns, so `maxAttempts` holds under concurrency (mutation: dropping the attempts check, or the uses check, fails the concurrent tests). A second, read-only query explains a failure.
  - **A new code revokes every earlier unrevoked code of that subject and purpose,** used and expired ones too, so the only unrevoked code is the latest and a failed guess is explained by it (a test caught "used" instead of "expired" when only usable codes were revoked).
  - **Codes need rate limiting on top:** each new code allows `maxAttempts` more guesses, so the docs say to rate-limit sending and checking per subject and IP, with the snippet.
  - **`groundwork locks`** lists held locks (`--all` adds free ones), shows one, and `release`s one after a confirmation. It wraps `forceRelease` and says when nobody holds the lock.
  - **Checked:** `check` (468 unit tests), the integration suite on postgres-js, node-postgres, Bun SQL and with `postgres.pascal` (418 each, 16 of them for tokens and 1 for the locks command), `db:drift`, the smoke test (the packed package on Node, a token and a code against Postgres, and the tokens types on TypeScript 5.9, 6.0 and 7.0), and the docs site's build. The example app needed no migration: it exports only the tables it uses.
- 2026-12-09: **Published 1.6.0** through trusted publishing, with provenance (shasum `38f36d84…`, `gitHead` `b37bfc4`, Sigstore log index 4308295281), after the owner approved the `npm` environment. #7 was squashed into `main` (`514edaf`) once its 13 checks passed on the first run, with the noreply address as the squash commit's author. Locally before the tag: `check` and all 886 tests. npm took a few minutes to serve it after the run (a `npm view` straight after the publish gave a 404); a fresh install verifies its registry signature and attestation, `@vantedev/groundwork/tokens` imports, and `npx groundwork --version` prints 1.6.0 with the `locks` command. The docs site shows v1.6.0 with the tokens guide and its API page.
- 2026-12-09: **OpenTelemetry tracing and quotas on counters, for 1.7.0, on `feat/1.7`,** continuing the owner's request for useful features. Tracing was one of the three proposals for 1.3 (the owner chose `notify` then). It matters most on Vercel, where `@vercel/otel` already sends each request's trace. Quotas are the per-plan monthly limits a SaaS needs ("100 generations a month on the free plan"), which counters could count but not cap atomically.
  - **No dependency:** the app passes its own `@opentelemetry/api` module, and groundwork types only the six functions it calls (`trace.getTracer`, `trace.setSpan`, `context.active`, `context.with`, `propagation.inject`, `propagation.extract`), as methods, so the real module fits. The smoke test checks that on TypeScript 5.9, 6.0 and 7.0, and runs every module under Node with the API but no SDK. Without the option, modules return their methods unwrapped, so tracing costs nothing when it's off.
  - **Jobs follow the messaging conventions:** an `enqueue <type>` producer span per call and a `process <type>` consumer span per attempt, a child of the enqueue span. The enqueue span's context goes into a new nullable `trace_context` jsonb column. Writes include it only once `pg_attribute` shows the column, through the 1.5 check, now shared by both added columns; claims read it through `to_jsonb(j)`, so workers keep working before the migration and only lose the link. A replace stores the replacing call's context. A failed attempt is an error span, also when it will be retried.
  - **Other modules are wrapped from the outside,** so their logic is unchanged: the rate-limit check, API key verify, idempotency `handle`/`run`, lock `run`/`acquire`, and token and code use, with outcomes as attributes and an error status only for a throw. No span carries a secret, key, token, code or rate-limit subject.
  - **Quotas:** `counter.consume(subject, { limit, amount })` is the counter's upsert with `where c.value + excluded.value <= limit` on the update and `where amount <= limit` on the insert. A denied use reads the total in a second statement, which sees the latest commits, for `used`. `resetsAt` is the bucket's end in the counter's time zone. `usage()` reads without counting. Giving a use back is `add(subject, -amount)`. The limit comes with each call, so it follows the subject's plan.
  - **Checked:** `check` (468 unit tests), all 896 tests on postgres-js, node-postgres and Bun SQL, the integration suite with `postgres.pascal` (428), `db:drift`, the smoke test, and the docs site's build. Mutations: dropping the run span's stored parent fails 3 tracing tests; dropping either quota guard fails the quota tests. The example app gets a migration for `trace_context`, since it exports `jobs`.
- 2026-12-09: **Published 1.7.0** through trusted publishing, with provenance (shasum `ff2ed993…`, `gitHead` `53db084`, Sigstore log index 4308937421), after the owner approved the `npm` environment. #8 was squashed into `main` (`430e527`), with the noreply address as the squash commit's author. Its first run failed one of 13 checks: on Postgres 16 with Bun SQL, in the step that runs the integration suite again with four parallel workers, a rate-limit store call took over its 1000 ms timeout and a cleanup count came up one short. The column-transforms client that timed out had no tracing, and the step passed twice locally and on the re-run, so the slowness came from the runner's load rather than the change. Locally before the tag: `check` and all 896 tests. A fresh install verifies its registry signature and attestation, `createGroundwork` takes the real `@opentelemetry/api` and refuses another object, counters have `consume` and `usage`, and `npx groundwork --version` prints 1.7.0. The docs site shows 1.7.0 with the tracing guide.

## 11. Alternatives check (2026-11-19)

The Phase 0 re-check of section 1. Versions are from the npm registry. Two claims were confirmed against the published tarballs: the pg-boss Drizzle adapter and `RateLimiterDrizzle`. The rest comes from each project's docs and changelogs.

**What changed since section 1 was written**

- **pg-boss 12.38** can now enqueue inside the app's Drizzle transaction (`fromDrizzle(tx)`), and transactional workers get a `tx` too. It still owns a `pgboss` schema and migrates on `start()`. ([adapters](https://pgboss.io/api/adapters), [workers](https://pgboss.io/api/workers))
- **rate-limiter-flexible 11.5** ships `RateLimiterDrizzle`. The table lives in your Drizzle schema, and each consume is one atomic upsert (made atomic in 11.4.0, 2026-11-08). It has fixed window only, uses the app's clock, takes no `tx`, and stores plain-string keys. ([wiki](https://github.com/animir/node-rate-limiter-flexible/wiki/Drizzle))
- **better-auth's API keys** moved to `@better-auth/api-key`. It has no rotation and no IP allowlist, and hashes with unkeyed SHA-256.
- **Unkey** shipped rotation with a 15 m–24 h grace period and root-key IP allowlists. Its open-source status is unclear: the GitHub repo returned 404 on 2026-11-19.
- No library bundles these five pieces. The nearest small ones are drizzle-audit (a `pgAuditTable()` factory that intercepts ORM writes), @absolutejs/queue-postgres (SKIP LOCKED with the table in your schema) and keypal (keys with a Drizzle adapter).

**Reasons to drop a module:** none. **To reposition:** jobs, and the fixed-window half of rate limiting. Proposals are below. None of them is applied yet, because they change the specs in section 6.

1. **Jobs (6.4):** *adopted in Phase 4: `docs/jobs.md` opens with when to use pg-boss or graphile-worker instead. `jobKey` modes and OTel names are not done.* "enqueue inside your transaction" no longer sets us apart. What does: the tables live in your schema and drizzle-kit, job types are typed, the claim is a single statement with leases (graphile-worker without Pro leaves crashed jobs locked for up to 4 hours), and there's an HTTP `runOnce` for serverless. Say so in the README, and document pg-boss as the next step for workflows or very high volume. Ideas worth copying:
   - graphile-worker's `jobKey` modes (`replace`, `preserve_run_at`) for debouncing;
   - pg-boss keeps expiry and heartbeat as separate settings;
   - OpenTelemetry-compatible span names (later).
2. **Rate limiting (6.1):** *adopted in Phase 1, except the response fields: there's no `reason` (the fallback mode is in `degraded`), `resetAt` stays a `Date` as in section 5, and the wait is `retryAfterMs`.* Lead with token bucket, typed rules, headers and the in-memory fallback. Phase 1 needs three decisions:
   - **time source:** Postgres `now()` avoids clock skew between app instances, but the fake-clock must-pass test needs the injected clock. Proposal: the SQL uses a timestamp parameter from the injected clock when one is given, and Postgres time otherwise;
   - **over-budget cost:** when `cost` is more than what's left, reject without consuming. @upstash/ratelimit 2.2 changed to this;
   - **response fields:** `reason` and `resetAt` in milliseconds, as upstash returns.
   
   RateLimit headers: the current draft is [draft-ietf-httpapi-ratelimit-headers-11](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/) (`RateLimit` and `RateLimit-Policy` fields). Re-check it in Phase 1.
3. **API keys (6.3):** the planned `reason` enum is close to Unkey's verify codes, so keep it. Copy GitHub's approach for checksums and prefixes that secret scanners can recognize ([GitHub blog](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/)). Also, **vante.app stores `HMAC(pepper, key)` with the raw pepper, but groundwork will use an HKDF subkey.** Existing vante keys won't verify after the Phase 7 migration unless Phase 3 adds a verify-only legacy hash option or the keys are re-issued. Decide in Phase 3.
4. **Idempotency (6.5):** *adopted in Phase 5.* The least crowded space, so feature it. Follow [draft-ietf-httpapi-idempotency-key-header-08](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/): 400 when a required key is missing, 422 for a different body, 409 while the first request is in flight.
5. **Audit (6.2):** drizzle-audit is the closest rival. Keep explicit, typed, in-transaction `record()` rather than ORM interception.
