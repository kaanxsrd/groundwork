import { afterAll, describe, expect, test } from "bun:test";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs } from "../../src/jobs/index.ts";
import { createTestClock, type TestClock } from "../../src/testing/index.ts";
import {
  createWebhooks,
  generateWebhookSecret,
  verifyWebhook,
  type WebhookEndpoint,
  type WebhookFailure,
  type WebhooksOptions,
} from "../../src/webhooks/index.ts";
import { jobSchedules, jobs as jobsTable } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
const SECRET = generateWebhookSecret();

interface Received {
  headers: Headers;
  body: string;
}
const received: Received[] = [];
let answer = 200;
const receiver = Bun.serve({
  port: 0,
  async fetch(request) {
    received.push({ headers: request.headers, body: await request.text() });
    return new Response("ok", { status: answer });
  },
});
afterAll(() => receiver.stop(true));
const RECEIVER_URL = `http://127.0.0.1:${receiver.port}/hooks?token=hunter2`;

function setup(extra: Partial<WebhooksOptions> = {}, clock?: TestClock) {
  const failures: WebhookFailure[] = [];
  const endpoints = new Map<string, WebhookEndpoint>([
    [
      "ep_1",
      {
        url: RECEIVER_URL,
        secret: SECRET,
        headers: { authorization: "Bearer x", "webhook-id": "spoofed" },
      },
    ],
  ]);
  const jobs = createJobs({
    db: database.current.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    logger: recordingLogger(),
    clock,
  });
  const webhooks = createWebhooks({
    jobs,
    resolve: (id) => endpoints.get(id) ?? null,
    onFailure: (failure) => {
      failures.push(failure);
    },
    clock,
    ...extra,
  });
  return { jobs, webhooks, endpoints, failures };
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("webhooks", () => {
  test("delivers a signed message that verifyWebhook accepts", async () => {
    received.length = 0;
    answer = 200;
    const { jobs, webhooks } = setup();
    const sent = await webhooks.send("ep_1", { type: "order.paid", data: { orderId: 7 } });
    expect(sent).toMatchObject({ endpointId: "ep_1", created: true });
    expect(sent.id).toMatch(/^msg_[A-Za-z0-9_]{24}$/);
    expect(await jobs.runOnce()).toMatchObject({ completed: 1 });

    const [request] = received;
    expect(request?.headers.get("webhook-id")).toBe(sent.id);
    expect(request?.headers.get("authorization")).toBe("Bearer x");
    expect(request?.headers.get("content-type")).toBe("application/json");
    const verified = verifyWebhook({
      secret: SECRET,
      headers: request?.headers as Headers,
      body: request?.body ?? "",
    });
    expect(verified).toMatchObject({
      ok: true,
      id: sent.id,
      payload: { type: "order.paid", data: { orderId: 7 }, timestamp: expect.any(String) },
    });
    expect((await jobs.get(sent.jobId))?.result).toEqual({ delivered: true, status: 200 });
  });

  test("a failed attempt is retried, signed again, and the error never shows the URL", async () => {
    received.length = 0;
    const clock = createTestClock("2026-12-01T12:00:00Z");
    const { jobs, webhooks } = setup({}, clock);
    answer = 503;
    const sent = await webhooks.send("ep_1", { type: "ping", data: null });
    expect(await jobs.runOnce()).toMatchObject({ retried: 1 });
    const first = await jobs.get(sent.jobId);
    expect([first?.status, first?.lastError]).toEqual([
      "pending",
      "Error: The endpoint answered 503.",
    ]);
    answer = 200;
    clock.advance("5s");
    expect(await jobs.runOnce()).toMatchObject({ completed: 1 });
    expect(received.map((request) => request.headers.get("webhook-timestamp"))).toEqual([
      String(Date.parse("2026-12-01T12:00:00Z") / 1000),
      String(Date.parse("2026-12-01T12:00:05Z") / 1000),
    ]);
    expect(new Set(received.map((request) => request.headers.get("webhook-id")))).toEqual(
      new Set([sent.id]),
    );

    // A network error is described without the URL, which can hold a token.
    const failing = setup(
      {
        fetch: async (url) => {
          throw new TypeError(`Unable to connect to ${String(url)}`, {
            cause: { code: "ECONNREFUSED" },
          });
        },
      },
      clock,
    );
    const lost = await failing.webhooks.send("ep_1", { type: "ping", data: null });
    await failing.jobs.runOnce();
    const record = await failing.jobs.get(lost.jobId);
    expect(record?.lastError).toBe("Error: The request failed (ECONNREFUSED).");
    await failing.jobs.cancel(lost.jobId);
  });

  test("gives up once attempts run out, or at once on 410, a deleted endpoint or a refused URL", async () => {
    const clock = createTestClock("2026-12-01T13:00:00Z");
    const statuses: Record<string, number> = {
      "https://a.example/": 500,
      "https://b.example/": 410,
    };
    const { jobs, webhooks, endpoints, failures } = setup(
      {
        maxAttempts: 2,
        backoff: { delays: ["1s"] },
        fetch: async (url) => new Response(null, { status: statuses[String(url)] ?? 200 }),
        checkUrl: (url) => url.hostname !== "10.0.0.1",
      },
      clock,
    );
    endpoints.set("down", { url: "https://a.example/", secret: SECRET });
    endpoints.set("gone", { url: "https://b.example/", secret: SECRET });
    endpoints.set("private", { url: "http://10.0.0.1/", secret: SECRET });
    endpoints.set("ftp", { url: "ftp://c.example/", secret: SECRET });
    endpoints.set("badsecret", { url: "https://c.example/", secret: "whsec_short" });
    endpoints.set("nosecret", { url: "https://c.example/", secret: [] });
    endpoints.set("toomany", { url: "https://c.example/", secret: Array(11).fill(SECRET) });
    const all = ["down", "gone", "deleted", "private", "ftp", "badsecret", "nosecret", "toomany"];
    for (const endpoint of all) {
      await webhooks.send(endpoint, { type: "ping", data: null });
    }
    await jobs.runOnce();
    clock.advance("1s");
    await jobs.runOnce();
    expect(failures.map((failure) => [failure.endpointId, failure.reason]).sort()).toEqual([
      ["badsecret", "invalid_endpoint"],
      ["deleted", "no_endpoint"],
      ["down", "attempts"],
      ["ftp", "invalid_endpoint"],
      ["gone", "gone"],
      ["nosecret", "invalid_endpoint"],
      ["private", "invalid_endpoint"],
      ["toomany", "invalid_endpoint"],
    ]);
    expect(failures.find((failure) => failure.endpointId === "down")).toMatchObject({
      attempt: 2,
      message: "The endpoint answered 500.",
    });
  });

  test("an attempt that takes too long is aborted", async () => {
    const clock = createTestClock("2026-12-01T14:00:00Z");
    const { jobs, webhooks } = setup(
      {
        timeout: "50ms",
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      },
      clock,
    );
    const sent = await webhooks.send("ep_1", { type: "ping", data: null });
    await jobs.runOnce();
    expect((await jobs.get(sent.jobId))?.lastError).toBe("Error: No answer within 0.05s.");
    await jobs.cancel(sent.jobId);
  });

  test("queued in a transaction only if it commits; an id is sent once while queued", async () => {
    const clock = createTestClock("2026-12-01T15:00:00Z");
    const { jobs, webhooks } = setup(
      { fetch: async () => new Response(null, { status: 204 }) },
      clock,
    );
    let jobId = "";
    await database.current.db
      .transaction(async (tx) => {
        jobId = (await webhooks.send("ep_1", { type: "ping", data: null }, { tx })).jobId;
        throw new Error("roll back");
      })
      .catch(() => {});
    expect(await jobs.get(jobId)).toBeNull();

    const first = await webhooks.send("ep_1", { id: "evt_1", type: "ping", data: 1 });
    const again = await webhooks.send("ep_1", { id: "evt_1", type: "ping", data: 1 });
    expect([first.created, again.created, again.jobId]).toEqual([true, false, first.jobId]);
    const many = await webhooks.sendMany(["ep_1", "ep_2", "ep_3"], {
      id: "evt_2",
      type: "ping",
      data: 2,
    });
    expect(many.map((sent) => [sent.endpointId, sent.id, sent.created])).toEqual([
      ["ep_1", "evt_2", true],
      ["ep_2", "evt_2", true],
      ["ep_3", "evt_2", true],
    ]);
    expect(await webhooks.sendMany([], { type: "ping", data: 0 })).toEqual([]);
    await jobs.runOnce();
  });

  test("bad options and messages are refused", async () => {
    const jobs = createJobs({
      db: database.current.db,
      table: jobsTable,
      schedulesTable: jobSchedules,
    });
    for (const options of [
      { jobs, resolve: "nope" },
      { jobs: {}, resolve: () => null },
      { jobs, resolve: () => null, timeout: "10m" },
    ]) {
      expect(await codeOf(() => createWebhooks(options as never))).toBe("invalid_config");
    }
    const { webhooks } = setup();
    for (const call of [
      () => webhooks.send("", { type: "ping", data: null }),
      () => webhooks.send("ep_1", { type: "has space", data: null }),
      () => webhooks.send("ep_1", { type: "ping", data: null, id: "bad id" }),
      // The signed text is id.timestamp.body, so an id with a dot could be read two ways.
      () => webhooks.send("ep_1", { type: "ping", data: null, id: "evt.1764590000" }),
      () => webhooks.send("ep\u0000", { type: "ping", data: null }),
      () => webhooks.sendMany("ep_1" as never, { type: "ping", data: null }),
    ]) {
      expect(await codeOf(call)).toBe("invalid_argument");
    }
  });

  test("createGroundwork: any worker can deliver, and gw.webhooks needs its options", async () => {
    received.length = 0;
    answer = 200;
    const options = {
      db: database.current.db,
      tables: { jobs: jobsTable, jobSchedules },
      secret: TEST_SECRET,
      logger: recordingLogger(),
      webhooks: { resolve: () => ({ url: RECEIVER_URL, secret: SECRET }) },
    };
    const web = createGroundwork(options);
    const worker = createGroundwork(options);
    const sent = await web.webhooks.send("anything", { type: "ping", data: null });
    // The worker never touched gw.webhooks, yet knows the job type.
    expect(await worker.jobs.runOnce()).toMatchObject({ completed: 1 });
    expect(received[0]?.headers.get("webhook-id")).toBe(sent.id);

    const bare = createGroundwork({ ...options, webhooks: undefined });
    expect(await codeOf(() => bare.webhooks)).toBe("invalid_config");
  });
});
