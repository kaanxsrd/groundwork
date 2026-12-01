import { describe, expect, test } from "bun:test";
import { createApiKeys } from "../../src/api-keys/index.ts";
import { createHttpHelpers } from "../../src/http/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createJobs } from "../../src/jobs/index.ts";
import { createRateLimiter } from "../../src/rate-limit/index.ts";
import { apiKeys, jobSchedules, jobs as jobsTable, rateLimits } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function jobsWith() {
  return createJobs({
    db: database.current.db,
    table: jobsTable,
    schedulesTable: jobSchedules,
    logger: recordingLogger(),
  });
}

describe("pages with after", () => {
  test("jobs.list walks every job once, even many created in the same instant", async () => {
    const jobs = jobsWith();
    const handle = jobs.define(unique("paged"), { run() {} });
    // One statement: all 25 share created_at to the microsecond.
    await handle.enqueueMany(Array.from({ length: 25 }, (_, n) => ({ payload: { n } })));
    const seen: string[] = [];
    let page = await jobs.list({ type: handle.type, limit: 10 });
    const sizes: number[] = [];
    while (page.length > 0) {
      sizes.push(page.length);
      seen.push(...page.map((record) => record.id));
      page = await jobs.list({ type: handle.type, limit: 10, after: page.at(-1) });
    }
    expect(sizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
    // Pages continue the first page's order.
    expect(seen).toEqual((await jobs.list({ type: handle.type, limit: 100 })).map((r) => r.id));
  });

  test("jobs.list's until keeps jobs created before it", async () => {
    const jobs = jobsWith();
    const handle = jobs.define(unique("until"), { run() {} });
    const first = await handle.enqueue({});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cut = new Date();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.enqueue({});
    expect((await jobs.list({ type: handle.type, until: cut })).map((r) => r.id)).toEqual([
      first.id,
    ]);
  });

  test("apiKeys.list pages the same way, and bad cursors are refused", async () => {
    const keys = createApiKeys({
      db: database.current.db,
      table: apiKeys,
      secret: TEST_SECRET,
      namespace: "tst",
      scopes: { "a:read": "Read" },
      defaultRateLimit: null,
    });
    const owner = unique("owner");
    for (let n = 0; n < 7; n++)
      await keys.create({ name: `k${n}`, scopes: ["a:read"], ownerId: owner });
    const ids: string[] = [];
    let page = await keys.list({ ownerId: owner, limit: 3 });
    while (page.length > 0) {
      ids.push(...page.map((record) => record.id));
      page = await keys.list({ ownerId: owner, limit: 3, after: page.at(-1) });
    }
    expect(new Set(ids).size).toBe(7);
    for (const after of [
      {},
      { id: "nope", createdAt: new Date() },
      { id: ids[0], createdAt: "x" },
    ]) {
      const error = await keys.list({ after: after as never }).catch((thrown: unknown) => thrown);
      expect(isGroundworkError(error) && error.code).toBe("invalid_argument");
    }
  });
});

describe("withRateLimit with a cost from the key function", () => {
  test("{ subject, cost } uses that much of the limit", async () => {
    const limiter = createRateLimiter({
      db: database.current.db,
      table: rateLimits,
      secret: TEST_SECRET,
    });
    const rule = limiter.rule({ name: unique("batch"), limit: 5, window: "1m" });
    const { withRateLimit } = createHttpHelpers({});
    const route = withRateLimit(
      rule,
      async (request) => ({ subject: "client-1", cost: Number(request.headers.get("x-events")) }),
      async () => new Response("ok"),
    );
    const call = (events: number) =>
      route(
        new Request("https://x.test/ingest", {
          method: "POST",
          headers: { "x-events": String(events) },
        }),
      );
    expect((await call(3)).status).toBe(200);
    expect((await call(3)).status).toBe(429); // 3 + 3 > 5, and nothing is used
    expect((await call(2)).status).toBe(200);
    const bad = withRateLimit(
      rule,
      () => ({ cost: 1 }) as never,
      async () => new Response("ok"),
    );
    const error = await bad(new Request("https://x.test/")).catch((thrown: unknown) => thrown);
    expect(isGroundworkError(error) && error.code).toBe("invalid_argument");
  });
});
