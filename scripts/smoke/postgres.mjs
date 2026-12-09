// Runs in the smoke project under plain Node: migrates a fresh database with the SQL drizzle-kit
// generated from groundworkTables(), then uses every module against it through the published API.
import assert from "node:assert/strict";
import * as otel from "@opentelemetry/api";
import { createGroundwork } from "@vantedev/groundwork";
import { groundworkTables } from "@vantedev/groundwork/schema";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const maintenanceUrl = process.env.SMOKE_DATABASE_URL;
const migrationsFolder = process.env.SMOKE_MIGRATIONS;
assert.ok(maintenanceUrl && migrationsFolder, "SMOKE_DATABASE_URL and SMOKE_MIGRATIONS are set");

const admin = postgres(maintenanceUrl, { max: 1, onnotice: () => {} });
const name = `gw_smoke_${Date.now().toString(36)}`;
await admin.unsafe(`create database "${name}"`);
try {
  const url = new URL(maintenanceUrl);
  url.pathname = `/${name}`;
  const client = postgres(url.toString(), { max: 4, onnotice: () => {} });
  const db = drizzle({ client });
  await migrate(db, { migrationsFolder });

  const gw = createGroundwork({
    db,
    tables: groundworkTables(),
    secret: "smoke-test-secret-0123456789abcdefghij",
    // The API without an SDK, as an app that hasn't set tracing up yet has it: no-op spans.
    opentelemetry: otel,
    audit: { actions: ["smoke.run"] },
    apiKeys: {
      namespace: "smk",
      scopes: { "posts:read": "Read posts", "posts:write": "Write posts" },
    },
  });
  const rule = gw.rateLimit.rule({ name: "smoke", limit: 2, window: "1m" });
  const results = await Promise.all([1, 2, 3, 4].map(() => rule.check("203.0.113.9")));
  assert.equal(results.filter((r) => r.allowed).length, 2);
  assert.ok(
    results.every((r) => r.degraded === false),
    "Postgres answered, not the fallback",
  );
  assert.match(results.find((r) => !r.allowed)?.headers["Retry-After"] ?? "", /^\d+$/);

  const [row] = await client`select used, key from gw_rate_limits`;
  assert.equal(row.used, 2);
  assert.notEqual(row.key, "203.0.113.9");

  // Audit: recorded inside a transaction, redacted before it reaches the table, read back.
  await db.transaction(async (tx) => {
    await gw.audit.record(
      {
        actor: { type: "system" },
        action: "smoke.run",
        metadata: { nested: { password: "p4ss" } },
      },
      { tx },
    );
  });
  const [stored] = await client`select metadata::text as metadata from gw_audit_log`;
  assert.ok(!stored.metadata.includes("p4ss"), "the password never reached the table");
  const { entries, nextCursor } = await gw.audit.query({ action: "smoke.run" });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].metadata, { nested: { password: "[redacted]" } });
  assert.equal(nextCursor, null);

  // API keys: created once, stored as a hash, verified from a Request, rejected with a JSON 403.
  const { key, record } = await gw.apiKeys.create({ name: "smoke", scopes: ["posts:read"] });
  assert.match(key, /^smk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}[0-9A-Za-z]{6}$/);
  const request = new Request("https://api.test/", { headers: { authorization: `Bearer ${key}` } });
  const ok = await gw.apiKeys.verify(request, { scopes: ["posts:read"] });
  assert.equal(ok.ok, true);
  const denied = await gw.apiKeys.verify(request, { scopes: ["posts:write"] });
  assert.equal(denied.ok, false);
  assert.equal(denied.response.status, 403);
  assert.deepEqual((await denied.response.json()).error.missingScopes, ["posts:write"]);
  const [keyRow] = await client`select row_to_json(k)::text as row from gw_api_keys k`;
  assert.ok(!keyRow.row.includes(key.slice(17, 40)), "the key itself is never stored");
  const [entry] = (await gw.audit.query({ action: "api_key.create" })).entries;
  assert.equal(entry.entity.id, record.id);

  // Jobs: enqueued in a transaction and run once; the cleanup schedules are registered.
  const ran = [];
  const greet = gw.jobs.define("smoke.greet", {
    run(payload) {
      ran.push(payload.name);
      return { greeted: payload.name };
    },
  });
  await db.transaction(async (tx) => {
    await greet.enqueue({ name: "node" }, { tx, dedupeKey: "greet:node" });
  });
  let syncing = 0;
  let mostSyncing = 0;
  const sync = gw.jobs.define("smoke.sync", {
    concurrencyKey: (payload) => `guild:${payload.guild}`,
    async run() {
      syncing += 1;
      mostSyncing = Math.max(mostSyncing, syncing);
      await new Promise((resolve) => setTimeout(resolve, 20));
      syncing -= 1;
    },
  });
  await sync.enqueueMany([{ payload: { guild: "1" } }, { payload: { guild: "1" } }]);
  const summary = await gw.jobs.runOnce();
  assert.equal(summary.completed, 9, "the three jobs and the six cleanup ticks");
  assert.deepEqual(ran, ["node"]);
  assert.equal(mostSyncing, 1, "jobs that share a concurrency key ran one at a time");
  const health = await gw.jobs.health();
  assert.ok(health.types.find((t) => t.type === "smoke.greet").lastSuccessAt instanceof Date);
  assert.deepEqual(health.schedules.map((s) => s.name).sort(), [
    "groundwork.bursts-cleanup",
    "groundwork.counters-prune",
    "groundwork.idempotency-cleanup",
    "groundwork.locks-cleanup",
    "groundwork.rate-limit-cleanup",
    "groundwork.tokens-cleanup",
  ]);

  // Idempotency and the route helpers: a retry replays, through groundwork/next as an app uses it.
  const { createRouteHelpers, jobsRoute } = await import("@vantedev/groundwork/next");
  const { withApiKey, withIdempotency } = createRouteHelpers(gw);
  const { key: writer } = await gw.apiKeys.create({ name: "writer", scopes: ["posts:write"] });
  let created = 0;
  const POST = withApiKey(
    ["posts:write"],
    withIdempotency({ scope: (_request, { apiKey }) => `apikey:${apiKey.id}` }, async () =>
      Response.json({ id: ++created }, { status: 201 }),
    ),
  );
  const post = () =>
    POST(
      new Request("https://api.test/posts", {
        method: "POST",
        headers: { authorization: `Bearer ${writer}`, "idempotency-key": "smoke-key-0001" },
        body: "{}",
      }),
      { params: Promise.resolve({}) },
    );
  const [first, again] = [await post(), await post()];
  assert.deepEqual([first.status, again.status, created], [201, 201, 1]);
  assert.deepEqual(await again.json(), { id: 1 });
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  const cron = jobsRoute(gw, { secret: "smoke-cron-secret-0123456789" });
  const triggered = await cron(
    new Request("https://api.test/jobs", {
      headers: { authorization: "Bearer smoke-cron-secret-0123456789" },
    }),
  );
  assert.equal(triggered.status, 200);
  assert.equal((await triggered.json()).failed, 0);

  // Counters, settings and bursts, on the tables the migration made.
  const earned = gw.counters.counter({
    name: "smoke.earned",
    period: "day",
    timezone: "Europe/Istanbul",
  });
  assert.equal(await earned.add("guild:1:a", 5), 5);
  await earned.add("guild:1:b", 9);
  assert.deepEqual(await earned.top({ prefix: "guild:1:" }), [
    { subject: "guild:1:b", value: 9 },
    { subject: "guild:1:a", value: 5 },
  ]);
  const generations = gw.counters.counter({ name: "smoke.generations", period: "month" });
  assert.equal((await generations.consume("org_1", { limit: 2, amount: 2 })).allowed, true);
  const over = await generations.consume("org_1", { limit: 2 });
  assert.equal(over.allowed, false);
  assert.ok(over.resetsAt instanceof Date, "a month's quota resets");
  const guild = gw.settings.define("smoke.guild", {
    defaults: { prefix: "!", flags: { a: true } },
  });
  assert.deepEqual(await guild.patch("g1", { flags: { b: true } }), {
    prefix: "!",
    flags: { a: true, b: true },
  });
  assert.equal((await guild.record("g1")).version, 1);
  const joins = gw.bursts.detector({ name: "smoke.joins", threshold: 3, window: "1m" });
  const hits = await Promise.all(["a", "b", "c", "d"].map((member) => joins.hit("g1", member)));
  assert.equal(hits.filter((hit) => hit.trippedNow).length, 1);

  // Locks: one holder at a time, released when the function returns.
  const rebuilt = await gw.locks.run("smoke.rebuild", async ({ token }) => {
    assert.equal(await gw.locks.acquire("smoke.rebuild"), null, "held while it runs");
    return token;
  });
  assert.equal(rebuilt.acquired, true);
  assert.equal((await gw.locks.get("smoke.rebuild")).token, rebuilt.value, "the fencing token");
  assert.equal((await gw.locks.get("smoke.rebuild")).held, false);

  // Tokens: a link token works once; a code works with its subject, and wrong guesses count.
  const reset = gw.tokens.define("smoke.reset", { expiresIn: "1h" });
  const { token } = await reset.issue("user-1", { data: { email: "ana@example.com" } });
  assert.deepEqual((await reset.consume(token)).data, { email: "ana@example.com" });
  assert.equal((await reset.consume(token)).reason, "used");
  const emailCode = gw.tokens.defineCode("smoke.verify", { maxAttempts: 3 });
  const { code } = await emailCode.issue("ana@example.com");
  const wrongCode = code === "000000" ? "111111" : "000000";
  assert.equal((await emailCode.consume("ana@example.com", wrongCode)).attemptsLeft, 2);
  assert.equal((await emailCode.consume("ana@example.com", code)).ok, true);

  // Webhooks: delivered by Node's own fetch to a local server, which verifies them.
  const { createServer } = await import("node:http");
  const { generateWebhookSecret, verifyWebhook } = await import("@vantedev/groundwork/webhooks");
  const hookSecret = generateWebhookSecret();
  const deliveries = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      deliveries.push(verifyWebhook({ secret: hookSecret, headers: request.headers, body }));
      response.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  const hooks = createGroundwork({
    db,
    tables: groundworkTables(),
    secret: "smoke-test-secret-0123456789abcdefghij",
    webhooks: {
      resolve: () => ({ url: `http://127.0.0.1:${address.port}/hook`, secret: hookSecret }),
    },
  });
  const sent = await hooks.webhooks.send("endpoint", { type: "smoke.done", data: { ok: true } });
  const delivered = await hooks.jobs.runOnce();
  server.close();
  assert.equal(delivered.completed, 1, JSON.stringify(delivered));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].ok, true, JSON.stringify(deliveries[0]));
  assert.equal(deliveries[0].id, sent.id);
  assert.deepEqual(deliveries[0].payload.data, { ok: true });
  await client.end();
} finally {
  await admin.unsafe(`drop database if exists "${name}" with (force)`);
  await admin.end();
}
