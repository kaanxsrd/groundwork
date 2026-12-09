// OpenTelemetry: spans from each module, and a job's run continuing the trace it was enqueued in,
// recorded by the real SDK.
import { beforeEach, describe, expect, test } from "bun:test";
import * as otel from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { sql } from "drizzle-orm";
import { createApiKeys } from "../../src/api-keys/api-keys.ts";
import { createIdempotency } from "../../src/idempotency/idempotency.ts";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs } from "../../src/jobs/jobs.ts";
import { createLocks } from "../../src/locks/locks.ts";
import { createRateLimiter } from "../../src/rate-limit/limiter.ts";
import { createTokens } from "../../src/tokens/tokens.ts";
import {
  apiKeys,
  idempotencyKeys,
  jobSchedules,
  jobs as jobsTable,
  locks,
  rateLimits,
  tokens,
} from "../fixtures/schema.ts";
import { createTestDatabase, type TestConnection, useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
const exporter = new InMemorySpanExporter();
otel.trace.setGlobalTracerProvider(
  new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
);
otel.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
otel.propagation.setGlobalPropagator(new W3CTraceContextPropagator());
const tracer = otel.trace.getTracer("test");

beforeEach(() => exporter.reset());

function jobsOn(target: Pick<TestConnection, "db"> = database.current) {
  return createJobs({
    db: target.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    logger: recordingLogger(),
    opentelemetry: otel,
  });
}

/** Runs `fn` inside a span, as a request handler would, and returns the span with the result. */
async function inRequest<T>(fn: () => Promise<T>): Promise<{ span: otel.Span; result: T }> {
  const span = tracer.startSpan("request");
  try {
    const result = await otel.context.with(otel.trace.setSpan(otel.context.active(), span), fn);
    return { span, result };
  } finally {
    span.end();
  }
}

const finished = (name: string) => exporter.getFinishedSpans().filter((span) => span.name === name);

function only(name: string): ReadableSpan {
  const spans = finished(name);
  expect(spans.map((span) => span.name)).toEqual([name]);
  return spans[0] as ReadableSpan;
}

const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

describe("jobs", () => {
  test("a run continues the trace of the request that enqueued it", async () => {
    const jobs = jobsOn();
    const type = unique("mail.send");
    let activeInRun: string | undefined;
    const send = jobs.define(type, {
      run: () => {
        activeInRun = otel.trace.getActiveSpan()?.spanContext().spanId;
      },
    });
    const { span: request, result } = await inRequest(() => send.enqueue({ to: "a@b.c" }));
    expect(await jobs.runOnce()).toMatchObject({ completed: 1 });

    const enqueue = only(`enqueue ${type}`);
    expect(enqueue.kind).toBe(otel.SpanKind.PRODUCER);
    expect(parentOf(enqueue)).toBe(request.spanContext().spanId);
    expect(enqueue.attributes).toMatchObject({
      "messaging.system": "groundwork",
      "messaging.operation.type": "send",
      "messaging.destination.name": type,
      "messaging.message.id": result.id,
      "groundwork.job.created": true,
    });

    const run = only(`process ${type}`);
    expect(run.kind).toBe(otel.SpanKind.CONSUMER);
    expect(run.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(parentOf(run)).toBe(enqueue.spanContext().spanId);
    expect(run.attributes).toMatchObject({
      "messaging.operation.type": "process",
      "messaging.message.id": result.id,
      "groundwork.job.attempt": 1,
      "groundwork.job.outcome": "completed",
    });
    expect(run.status.code).toBe(otel.SpanStatusCode.UNSET);
    // the handler's own spans nest under the run
    expect(activeInRun).toBe(run.spanContext().spanId);
  });

  test("a failed attempt is an error span, with the exception", async () => {
    const jobs = jobsOn();
    const type = unique("mail.fail");
    const fails = jobs.define(type, {
      maxAttempts: 2,
      backoff: { delays: ["1ms"] },
      run: () => {
        throw new Error("smtp down");
      },
    });
    await fails.enqueue({});
    await jobs.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await jobs.runOnce();
    const runs = finished(`process ${type}`);
    expect(runs.map((run) => run.attributes["groundwork.job.outcome"])).toEqual([
      "retried",
      "failed",
    ]);
    for (const run of runs) {
      expect(run.status).toMatchObject({ code: otel.SpanStatusCode.ERROR, message: "smtp down" });
      expect(run.events.map((event) => event.name)).toEqual(["exception"]);
      expect(run.attributes["error.type"]).toBe("Error");
    }
  });

  test("enqueueMany is one span, and every job's run continues it", async () => {
    const jobs = jobsOn();
    const type = unique("batch");
    const batch = jobs.define(type, { run: () => {} });
    await inRequest(() => batch.enqueueMany([{ payload: 1 }, { payload: 2 }, { payload: 3 }]));
    await jobs.runOnce();
    const enqueue = only(`enqueue ${type}`);
    expect(enqueue.attributes).toMatchObject({
      "messaging.batch.message_count": 3,
      "groundwork.jobs.created": 3,
    });
    const runs = finished(`process ${type}`);
    expect(runs).toHaveLength(3);
    for (const run of runs) expect(parentOf(run)).toBe(enqueue.spanContext().spanId);
  });

  test("a replaced job runs in the trace of the enqueue that replaced it", async () => {
    const jobs = jobsOn();
    const type = unique("debounce");
    const sync = jobs.define(type, { run: () => {} });
    await inRequest(() => sync.enqueue({ n: 1 }, { dedupeKey: "k", replace: true }));
    const { span: second } = await inRequest(() =>
      sync.enqueue({ n: 2 }, { dedupeKey: "k", replace: true }),
    );
    await jobs.runOnce();
    const run = only(`process ${type}`);
    expect(run.spanContext().traceId).toBe(second.spanContext().traceId);

    // Enqueued outside a request, a replace starts a trace of its own, and the run follows it.
    const { span: third } = await inRequest(() =>
      sync.enqueue({ n: 3 }, { dedupeKey: "k2", replace: true }),
    );
    exporter.reset();
    await sync.enqueue({ n: 4 }, { dedupeKey: "k2", replace: true });
    const fourth = only(`enqueue ${type}`);
    expect(fourth.parentSpanContext).toBeUndefined();
    await jobs.runOnce();
    const next = only(`process ${type}`);
    expect(parentOf(next)).toBe(fourth.spanContext().spanId);
    expect(next.spanContext().traceId).not.toBe(third.spanContext().traceId);
  });

  test("before the 1.7 migration, jobs run in traces of their own", async () => {
    const own = await createTestDatabase();
    try {
      await own.rows(sql`alter table ${jobsTable} drop column trace_context`);
      const jobs = jobsOn(own);
      const type = unique("old");
      const old = jobs.define(type, { run: () => {} });
      const { span: request } = await inRequest(async () => {
        await old.enqueue({});
        await old.enqueue({}, { dedupeKey: "d", replace: true });
        return old.enqueueMany([{ payload: {} }]);
      });
      expect(await jobs.runOnce()).toMatchObject({ completed: 3, failed: 0 });
      const runs = finished(`process ${type}`);
      expect(runs).toHaveLength(3);
      for (const run of runs) {
        expect(run.spanContext().traceId).not.toBe(request.spanContext().traceId);
      }
      expect(finished(`enqueue ${type}`)).toHaveLength(3);
    } finally {
      await own.close();
    }
  });

  test("without opentelemetry, nothing is traced or stored", async () => {
    const jobs = createJobs({
      db: database.current.db,
      table: jobsTable,
      schedulesTable: jobSchedules,
    });
    const plain = jobs.define(unique("plain"), { run: () => {} });
    const { result } = await inRequest(() => plain.enqueue({}));
    const [row] = await database.current.rows<{ trace: unknown }>(
      sql`select trace_context as trace from ${jobsTable} where id = ${result.id}::uuid`,
    );
    expect(row?.trace ?? null).toBeNull();
    await jobs.runOnce();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["request"]);
  });
});

describe("other modules", () => {
  test("rate limits, API keys, idempotency, locks and tokens record what happened", async () => {
    const { db } = database.current;
    const limiter = createRateLimiter({
      db,
      table: rateLimits,
      secret: TEST_SECRET,
      opentelemetry: otel,
    });
    const rule = limiter.rule({ name: unique("login"), limit: 1, window: "1m" });
    await rule.check("ip-1");
    await rule.check("ip-1");
    expect(finished("groundwork.rate_limit.check").map((span) => span.attributes)).toEqual([
      expect.objectContaining({
        "groundwork.rate_limit.allowed": true,
        "groundwork.rate_limit.remaining": 0,
        "groundwork.rate_limit.rule": rule.name,
      }),
      expect.objectContaining({
        "groundwork.rate_limit.allowed": false,
        "groundwork.rate_limit.cost": 1,
      }),
    ]);

    const keys = createApiKeys({
      db,
      table: apiKeys,
      secret: TEST_SECRET,
      namespace: "otel",
      scopes: { "posts:read": "Read posts" },
      defaultRateLimit: null,
      opentelemetry: otel,
    });
    const { key, record } = await keys.create({ name: "ci", scopes: ["posts:read"] });
    await keys.verify(key);
    await keys.verify("otel_nope");
    expect(finished("groundwork.api_key.verify").map((span) => span.attributes)).toEqual([
      { "groundwork.api_key.ok": true, "groundwork.api_key.id": record.id },
      { "groundwork.api_key.ok": false, "groundwork.api_key.reason": "malformed" },
    ]);

    const idempotency = createIdempotency({
      db,
      table: idempotencyKeys,
      secret: TEST_SECRET,
      opentelemetry: otel,
    });
    const headers = { "idempotency-key": `"order-${Date.now()}"` };
    const again = () =>
      idempotency.handle(
        new Request("https://x.test/orders", { method: "POST", headers }),
        { scope: "user:1" },
        () => Response.json({ id: 1 }, { status: 201 }),
      );
    await again();
    await again();
    expect(finished("groundwork.idempotency.handle").map((span) => span.attributes)).toEqual([
      { "http.response.status_code": 201, "groundwork.idempotency.ran": true },
      { "http.response.status_code": 201, "groundwork.idempotency.ran": false },
    ]);
    await idempotency.run({ scope: "user:1", key: unique("run") }, () => 42);
    expect(only("groundwork.idempotency.run").attributes).toEqual({
      "groundwork.idempotency.replayed": false,
    });

    const lockSet = createLocks({ db, table: locks, opentelemetry: otel });
    const name = unique("rebuild");
    const outcome = await lockSet.run(name, async ({ token }) => {
      expect(await lockSet.acquire(name)).toBeNull();
      return token;
    });
    expect(only("groundwork.lock.run").attributes).toEqual({
      "groundwork.lock.name": name,
      "groundwork.lock.token": outcome.acquired ? outcome.value : -1,
      "groundwork.lock.acquired": true,
    });
    const acquire = only("groundwork.lock.acquire");
    expect(acquire.attributes).toEqual({
      "groundwork.lock.name": name,
      "groundwork.lock.acquired": false,
    });
    // the acquire inside run() is part of its trace
    expect(parentOf(acquire)).toBe(only("groundwork.lock.run").spanContext().spanId);

    const tokenSet = createTokens({ db, table: tokens, secret: TEST_SECRET, opentelemetry: otel });
    const reset = tokenSet.define(unique("reset"));
    const { token } = await reset.issue("u1");
    await reset.consume(token);
    await reset.check(token);
    const verifyCode = tokenSet.defineCode(unique("verify"));
    const { code } = await verifyCode.issue("u1");
    await verifyCode.consume("u1", code === "000000" ? "111111" : "000000");
    expect(only("groundwork.token.consume").attributes).toMatchObject({
      "groundwork.token.purpose": reset.purpose,
      "groundwork.token.ok": true,
    });
    expect(only("groundwork.token.check").attributes).toMatchObject({
      "groundwork.token.ok": false,
      "groundwork.token.reason": "used",
    });
    expect(only("groundwork.code.consume").attributes).toEqual({
      "groundwork.token.purpose": verifyCode.purpose,
      "groundwork.token.ok": false,
      "groundwork.token.reason": "wrong_code",
    });
    // the token itself is never on a span
    for (const span of exporter.getFinishedSpans()) {
      expect(JSON.stringify(span.attributes)).not.toContain(token);
      expect(JSON.stringify(span.attributes)).not.toContain(key);
    }
  });

  test("createGroundwork traces every module it builds, and rejects something else", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { rateLimits, jobs: jobsTable, jobSchedules, tokens },
      secret: TEST_SECRET,
      opentelemetry: otel,
    });
    await gw.rateLimit.rule({ name: unique("gw"), limit: 5, window: "1m" }).check("s");
    const type = unique("gw.job");
    const job = gw.jobs.define(type, { run: () => {} });
    await inRequest(() => job.enqueue({}));
    expect(finished("groundwork.rate_limit.check")).toHaveLength(1);
    expect(finished(`enqueue ${type}`)).toHaveLength(1);

    let thrown: unknown;
    try {
      createGroundwork({
        db: database.current.db,
        tables: {},
        secret: TEST_SECRET,
        opentelemetry: { trace: {} } as never,
      });
    } catch (error) {
      thrown = error;
    }
    expect(isGroundworkError(thrown) && thrown.code).toBe("invalid_config");
    expect(String((thrown as Error).message)).toContain("@opentelemetry/api");
  });
});
