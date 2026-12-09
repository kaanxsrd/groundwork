// Type-checked in the smoke project with several TypeScript versions, never run. Each expected
// error below becomes a build failure if the types it guards collapse to `any`.

import * as otel from "@opentelemetry/api";
import {
  createGroundwork,
  type Duration,
  type Groundwork,
  GroundworkError,
  type GroundworkErrorCode,
  isGroundworkError,
  type Logger,
  type OpenTelemetryApi,
  type PreviousSecretsSource,
} from "@vantedev/groundwork";
import { createApiKeys, type VerifyResult } from "@vantedev/groundwork/api-keys";
import { type AuditEntry, createAuditLog, diff } from "@vantedev/groundwork/audit";
import { type BurstHit, createBursts } from "@vantedev/groundwork/bursts";
import {
  type CounterRank,
  type Counters,
  createCounters,
  type QuotaResult,
} from "@vantedev/groundwork/counters";
import { createHttpHelpers } from "@vantedev/groundwork/http";
import { createIdempotency, type Jsonify, type RunResult } from "@vantedev/groundwork/idempotency";
import {
  createJobs,
  type EnqueueResult,
  type RunSummary,
  type StandardSchemaV1,
} from "@vantedev/groundwork/jobs";
import { createLocks, type Lock, type Locks } from "@vantedev/groundwork/locks";
import { createRouteHelpers, getClientIp, jobsRoute } from "@vantedev/groundwork/next";
import {
  createRateLimiter,
  ipSubject,
  type RateLimitResult,
  redisStore,
} from "@vantedev/groundwork/rate-limit";
import { groundworkTables } from "@vantedev/groundwork/schema";
import { createSettings, type Settings } from "@vantedev/groundwork/settings";
import { createTestClock } from "@vantedev/groundwork/testing";
import {
  type CodeResult,
  createTokens,
  type IssuedToken,
  type TokenResult,
  type Tokens,
} from "@vantedev/groundwork/tokens";
import {
  createWebhooks,
  generateWebhookSecret,
  verifyWebhook,
  type WebhookSent,
  type WebhookVerifyResult,
} from "@vantedev/groundwork/webhooks";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

const window: Duration = "15m";
// @ts-expect-error a duration needs a unit
const noUnit: Duration = "15";
// @ts-expect-error unknown error code
new GroundworkError("not_a_code", "x");
const code: GroundworkErrorCode = new GroundworkError("invalid_argument", "x").code;
const logger: Logger = console;
const maybe: unknown = new Error("x");
if (isGroundworkError(maybe)) {
  const narrowed: GroundworkErrorCode = maybe.code;
  void narrowed;
}

const { rateLimits } = groundworkTables();
const ops = groundworkTables({ prefix: "", schema: "ops" });
const opsName: "ops" = ops.schema.schemaName;
// @ts-expect-error there is no schema object without the schema option
groundworkTables().schema;

// Databases from either driver, typed with the app's own schema, are accepted as they are.
declare const pgDb: NodePgDatabase<{ rateLimits: typeof rateLimits }>;
declare const jsDb: PostgresJsDatabase<{ ops: typeof ops.rateLimits }>;
const secret = "x".repeat(32);
const redis = redisStore({ client: { eval: async () => [] } });

const limiter = createRateLimiter({
  db: pgDb,
  table: rateLimits,
  secret,
  clock: createTestClock(),
});
createRateLimiter({ db: jsDb, table: ops.rateLimits, secret, onError: "deny", timeout: "250ms" });
createRateLimiter({ store: redis, secret });
// @ts-expect-error a store and a database at once
createRateLimiter({ db: jsDb, table: rateLimits, store: redis, secret });

const rule = limiter.rule({ name: "login:ip", limit: 5, window: "15m" });
limiter.rule({ name: "api", algorithm: "token-bucket", rate: 10, per: "1s", burst: 120 });
// @ts-expect-error fixed-window options can't take a rate
limiter.rule({ name: "x", limit: 5, window: "15m", rate: 1 });
// @ts-expect-error durations need a unit
limiter.rule({ name: "x", limit: 5, window: 900 });
const result: Promise<RateLimitResult> = rule.check("203.0.113.9", { cost: 2 });
rule.check(ipSubject("2001:db8::1", { ipv6Prefix: 56 }));
declare const maybeIp: string | null;
const maybeSubject: string | null = ipSubject(maybeIp);
// @ts-expect-error a missing address gives a null subject, which check() can't take
rule.check(ipSubject(maybeIp));
// @ts-expect-error ipv6Prefix is a number of bits
ipSubject("::1", { ipv6Prefix: "64" });

const gw = createGroundwork({ db: pgDb, tables: { rateLimits }, secret, logger });
const previous: PreviousSecretsSource = () => [secret];
createGroundwork({ db: pgDb, tables: {}, secret, previousSecrets: [secret, new Uint8Array(32)] });
createGroundwork({ db: pgDb, tables: {}, secret, previousSecrets: previous });
// @ts-expect-error previousSecrets is a list, even for one secret
createGroundwork({ db: pgDb, tables: {}, secret, previousSecrets: secret });
const retry: number = (await gw.rateLimit.rule({ name: "y", limit: 1, window: "1m" }).check("x"))
  .retryAfterMs;

// Audit actions and entity types are inferred from the config, without as const.
const { auditLog } = groundworkTables();
const audit = createAuditLog({
  db: pgDb,
  table: auditLog,
  actions: ["post.create", "post.update"],
  entityTypes: ["post"],
});
const changes = diff({ title: "a", views: 1 }, { title: "b", views: 1 });
const recorded: Promise<AuditEntry<"post.create" | "post.update", "post">> = audit.record(
  {
    actor: { type: "user", id: 1 },
    action: "post.update",
    entity: { type: "post", id: 1 },
    changes,
  },
  { tx: jsDb },
);
// @ts-expect-error not a declared action
audit.record({ actor: { type: "user" }, action: "post.delete" });
// @ts-expect-error not a declared entity type
audit.record({ actor: { type: "user" }, action: "post.create", entity: { type: "user" } });
const page = audit.query({ action: ["post.create"], where: sql`true`, order: "asc", limit: 10 });
const typed = createGroundwork({
  db: jsDb,
  tables: { auditLog },
  secret,
  audit: { actions: ["invoice.send"] },
});
typed.audit.record({ actor: { type: "system" }, action: "invoice.send" });
// @ts-expect-error not a declared action
typed.audit.record({ actor: { type: "system" }, action: "invoice.void" });

// API keys: scopes and wildcards are typed from the config.
const { apiKeys } = groundworkTables();
const keys = createApiKeys({
  db: jsDb,
  table: apiKeys,
  secret,
  namespace: "vnt",
  scopes: { "posts:read": "Read posts", "posts:write": "Write posts" },
  defaultRateLimit: null,
});
keys.create({
  name: "CI",
  scopes: ["posts:read", "posts:*"],
  allowedIps: ["10.0.0.0/8"],
  expiresIn: "90d",
});
// @ts-expect-error not a declared scope
keys.create({ name: "CI", scopes: ["users:read"] });
const verified: Promise<VerifyResult<"posts:read" | "posts:write">> = keys.verify(
  new Request("https://x.test"),
  {
    scopes: ["posts:write"],
    ip: "203.0.113.7",
  },
);
// @ts-expect-error verify needs declared scopes, not wildcards
keys.verify("key", { scopes: ["posts:*"] });
verified.then((result) => {
  // Both branches carry rateLimit and quota as the same type, before narrowing too.
  const limited: RateLimitResult | null = result.rateLimit;
  if (!result.ok) {
    const missing: readonly ("posts:read" | "posts:write")[] = result.missingScopes;
    void missing;
  }
  void limited;
});
// onEvent narrows by type: an update always has before, a rotation always has grace.
createApiKeys({
  db: jsDb,
  table: apiKeys,
  secret,
  namespace: "vnt",
  scopes: { "posts:read": "Read posts" },
  onEvent(event) {
    if (event.type === "update") {
      const before: string = event.before.name;
      void before;
    }
    if (event.type === "rotate") {
      const grace: Duration = event.grace;
      void grace;
    }
    // @ts-expect-error only updates carry before
    if (event.type === "create") void event.before;
  },
});
const gwKeys = createGroundwork({
  db: jsDb,
  tables: { apiKeys, rateLimits },
  secret,
  apiKeys: { namespace: "vnt", scopes: { "billing:read": "Read invoices" } },
});
gwKeys.apiKeys.verify("key", { scopes: ["billing:read"] });
// A configured instance passes where a plain Groundwork is expected, such as a shared helper.
function anyInstance(instance: Groundwork): void {
  void instance;
}
anyInstance(gwKeys);
// The /http wrappers: apiKey flows into nested wrappers, and the route takes any second argument
// a server passes (Bun.serve's server, say).
const http = createHttpHelpers(gwKeys);
const billing = http.withApiKey(
  ["billing:read"],
  http.withRateLimit(
    rateLimits
      ? createRateLimiter({ db: jsDb, table: rateLimits, secret }).rule({
          name: "b",
          limit: 1,
          window: "1s",
        })
      : (null as never),
    (_request, { apiKey }) => apiKey.id,
    async (_request, { apiKey }) => Response.json({ owner: apiKey.ownerId }),
  ),
);
declare const bunServer: { upgrade(request: Request): boolean };
const bunRoute: (request: Request, server: typeof bunServer) => Promise<Response> = billing;
void bunRoute;
// @ts-expect-error not a declared scope
http.withApiKey(["posts:read"], async () => new Response());
anyInstance(
  createGroundwork({ db: jsDb, tables: { auditLog }, secret, audit: { actions: ["post.create"] } }),
);
// @ts-expect-error not a declared scope
gwKeys.apiKeys.verify("key", { scopes: ["posts:read"] });

// Jobs: payloads are typed from a Standard Schema or from run's parameter.
const { jobs: jobsTable, jobSchedules } = groundworkTables();
const jobs = createJobs({ db: jsDb, table: jobsTable, schedulesTable: jobSchedules });
declare const orderSchema: StandardSchemaV1<
  { orderId: string },
  { orderId: string; copies: number }
>;
const receipt = jobs.define("email.receipt", {
  schema: orderSchema,
  maxAttempts: 5,
  backoff: { base: "30s", max: "1h" },
  run(payload, { signal, attempt }) {
    const copies: number = payload.copies;
    return { copies, attempt, aborted: signal.aborted };
  },
});
receipt.enqueue({ orderId: "o1" }, { tx: jsDb, dedupeKey: "receipt:o1", delay: "5m" });
receipt.enqueue({ orderId: "o1" }, { dedupeKey: "digest:o1", delay: "5m", replace: true });
// @ts-expect-error enqueueMany doesn't take replace
receipt.enqueueMany([{ payload: { orderId: "o1" }, dedupeKey: "k", replace: true }]);
// @ts-expect-error orderId must be a string
receipt.enqueue({ orderId: 1 });
const batch: Promise<EnqueueResult[]> = receipt.enqueueMany(
  [
    { payload: { orderId: "o1" }, dedupeKey: "receipt:o1" },
    { payload: { orderId: "o2" }, delay: "1m" },
  ],
  { tx: jsDb },
);
// @ts-expect-error orderId must be a string
receipt.enqueueMany([{ payload: { orderId: 1 } }]);
// @ts-expect-error tx is for the whole call, not one job
receipt.enqueueMany([{ payload: { orderId: "o3" }, tx: jsDb }]);
const annotated = jobs.define("user.welcome", {
  run(payload: { userId: number }) {
    return payload.userId;
  },
});
// @ts-expect-error userId must be a number
annotated.enqueue({ userId: "x" });
// A concurrency key from the payload as it's enqueued, before the schema adds `copies`.
jobs.define("orders.sync", {
  schema: orderSchema,
  concurrencyKey: (payload) => `order:${payload.orderId}`,
  run() {},
});
// @ts-expect-error the schema's input has no copies
jobs.define("orders.bad", { schema: orderSchema, concurrencyKey: (p) => `${p.copies}`, run() {} });
annotated.enqueue({ userId: 1 }, { concurrencyKey: null });
// @ts-expect-error a concurrency key is a string
annotated.enqueue({ userId: 1 }, { concurrencyKey: 1 });
jobs.schedule("reports.nightly", { every: "1d" }, ({ scheduledAt }) => scheduledAt.toISOString());
const worked: Promise<RunSummary> = jobs.work({
  concurrency: 4,
  pollInterval: "1s",
  signal: AbortSignal.timeout(1),
});

// Idempotency: run() returns what JSON gives back, so a Date is a string on every call.
const { idempotencyKeys } = groundworkTables();
const idempotency = createIdempotency({ db: jsDb, table: idempotencyKeys, secret: "s" });
const ran: Promise<RunResult<{ at: string; n: number }>> = idempotency.run(
  { scope: "stripe", key: "evt_1" },
  async () => ({ at: new Date(), n: 1, dropped: () => 1 }),
);
// @ts-expect-error a Date comes back as a string
const asDate: Jsonify<{ at: Date }> = { at: new Date() };
const handled: Promise<Response> = idempotency.handle(
  new Request("https://x"),
  { scope: "u" },
  () => Response.json({}),
);

// Next.js route helpers: what an outer wrapper adds is typed in the wrappers inside it, and the
// result fits the route-handler type Next.js generates.
const { withApiKey, withRateLimit, withIdempotency } = createRouteHelpers(gwKeys, {
  trustProxy: { header: "x-forwarded-for", hops: 1 },
});
const writes = createRateLimiter({ db: jsDb, table: rateLimits, secret: "s" }).rule({
  name: "writes",
  limit: 10,
  window: "1m",
});
const POST = withApiKey(
  ["billing:read"],
  withRateLimit(
    writes,
    (_request, { apiKey }) => apiKey.id,
    withIdempotency(
      { scope: (_request, { apiKey }) => `apikey:${apiKey.id}` },
      async (_request, { apiKey, params }) => Response.json({ id: apiKey.id, ...(await params) }),
    ),
  ),
);
type NextRequestLike = Request & { readonly nextUrl: URL };
type RouteHandlerConfig = {
  POST?: (
    request: NextRequestLike,
    context: { params: Promise<{ id: string }> },
  ) => Promise<Response | undefined> | Response | undefined;
};
const config: RouteHandlerConfig = { POST };
const typedParams = withApiKey<{ params: Promise<{ id: string }> }>(
  ["billing:read"],
  async (_request, { params }) => new Response((await params).id),
);
// @ts-expect-error not a declared scope
withApiKey(["posts:read"], async () => new Response());
const cron: (request: Request) => Promise<Response> = jobsRoute({ jobs }, { secret: "s" });
const ip: string | null = getClientIp(new Headers(), { trustProxy: "vercel" });
// @ts-expect-error not a trustProxy preset
getClientIp(new Headers(), { trustProxy: "fly" });

// Counters, settings, bursts and webhooks.
const {
  counters: countersTable,
  settings: settingsTable,
  bursts: burstsTable,
} = groundworkTables();
const counterStore = createCounters({ db: jsDb, table: countersTable });
const earned = counterStore.counter({
  name: "economy.earned",
  period: "day",
  timezone: "Europe/Istanbul",
  keep: "100d",
});
const dayTotal: Promise<number> = earned.add("guild:1:user:2", 250, { tx: jsDb });
const board: Promise<CounterRank[]> = earned.top({ prefix: "guild:1:", limit: 10 });
const quota: Promise<QuotaResult> = earned.consume("org_1", { limit: 100, amount: 2, tx: jsDb });
const resetsAt: Promise<Date | null> = earned
  .usage("org_1", { limit: 100 })
  .then((u) => u.resetsAt);
// @ts-expect-error a quota needs its limit
earned.consume("org_1", { amount: 1 });

// OpenTelemetry: the app's own @opentelemetry/api module fits, and nothing else does.
const traces: OpenTelemetryApi = otel;
createJobs({ db: jsDb, table: jobsTable, schedulesTable: jobSchedules, opentelemetry: otel });
// @ts-expect-error not the API module
createJobs({ db: jsDb, table: jobsTable, schedulesTable: jobSchedules, opentelemetry: {} });
// @ts-expect-error not a period
counterStore.counter({ name: "x", period: "year" });

declare const guildSchema: StandardSchemaV1<
  { prefix: string; welcome: { enabled: boolean } },
  { prefix: string; welcome: { enabled: boolean } }
>;
const settingsStore = createSettings({ db: jsDb, table: settingsTable });
const guildSettings = settingsStore.define("guild", {
  schema: guildSchema,
  defaults: { prefix: "!", welcome: { enabled: false } },
  cache: "30s",
});
const prefix: Promise<string> = guildSettings.get("g1").then((value) => value.prefix);
guildSettings.patch(
  "g1",
  { welcome: { enabled: true }, prefix: null },
  { actor: { type: "user", id: 1 }, version: 3, tx: jsDb },
);
// @ts-expect-error not a field of these settings
guildSettings.patch("g1", { colour: "red" });
// @ts-expect-error prefix is a string
guildSettings.patch("g1", { prefix: 1 });
const locale: Promise<string> = settingsStore
  .define("user", { defaults: { locale: "en" } })
  .get("u1")
  .then((value) => value.locale);

const joins = createBursts({ db: jsDb, table: burstsTable }).detector({
  name: "raid.joins",
  threshold: 10,
  window: "10s",
  hold: "5m",
});
const raid: Promise<BurstHit> = joins.hit("guild", "member");
// @ts-expect-error a hit takes no transaction
joins.hit("guild", "member", { tx: jsDb });

// Locks: run() hands back the value only when it ran, and who held the lock when it didn't.
const { locks: locksTable } = groundworkTables();
const locks = createLocks({ db: jsDb, table: locksTable });
const rebuilt: Promise<number | string | null> = locks
  .run("reports.rebuild", ({ token, signal }) => (signal.aborted ? 0 : token), { wait: "5s" })
  .then((outcome) => (outcome.acquired ? outcome.value : (outcome.holder?.owner ?? null)));
const held: Promise<Lock | null> = locks.acquire("reports.rebuild", { ttl: "1m" });
// @ts-expect-error ttl is a Duration such as "30s"
locks.acquire("reports.rebuild", { ttl: 30 });

// Tokens: data is typed by the definition, and a result says why it failed.
const { tokens: tokensTable } = groundworkTables();
const tokens = createTokens({ db: jsDb, table: tokensTable, secret });
const passwordReset = tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
const issuedReset: Promise<IssuedToken> = passwordReset.issue("user-1", {
  data: { email: "a@b.c" },
});
// @ts-expect-error data must match the definition
passwordReset.issue("user-1", { data: { mail: "a@b.c" } });
const resetEmail: Promise<string | null> = passwordReset
  .consume("token", { tx: jsDb })
  .then((result: TokenResult<{ email: string }>) =>
    result.ok ? (result.data?.email ?? null) : result.reason,
  );
const verifyCode = tokens.defineCode("email.verify", { length: 6, alphabet: "digits" });
const attemptsLeft: Promise<number> = verifyCode
  .consume("a@b.c", "123456")
  .then((result: CodeResult<unknown>) => (result.ok ? 0 : result.attemptsLeft));
// @ts-expect-error a code's alphabet is "digits" or "alphanumeric"
tokens.defineCode("email.other", { alphabet: "hex" });

const webhooks = createWebhooks({
  jobs,
  resolve: async (id) => ({ url: `https://x.test/${id}`, secret: generateWebhookSecret() }),
  fetch: async () => new Response(),
});
const sent: Promise<WebhookSent> = webhooks.send(
  "ep",
  { type: "order.paid", data: { orderId: "o1" } },
  { tx: jsDb },
);
// @ts-expect-error a message needs its type
webhooks.send("ep", { data: {} });
const hook: WebhookVerifyResult = verifyWebhook({ secret: "s", headers: new Headers(), body: "" });
const everything = createGroundwork({
  db: jsDb,
  tables: groundworkTables(),
  secret,
  webhooks: { resolve: () => null },
});
const fromGw: [Counters, Settings, Locks, Tokens] = [
  everything.counters,
  everything.settings,
  everything.locks,
  everything.tokens,
];

void [window, noUnit, code, opsName, result, retry, recorded, page, verified, worked, maybeSubject];
void [dayTotal, board, prefix, locale, raid, sent, hook, fromGw, rebuilt, held];
void [issuedReset, resetEmail, attemptsLeft, quota, resetsAt, traces];
void [ran, asDate, handled, config, typedParams, cron, ip, batch];
