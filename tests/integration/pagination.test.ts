import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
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
  test("pages end, and repeat nothing, when the server prints floats with fewer digits", async () => {
    // extra_float_digits = 0 (a DBA's or a pooler's setting) prints 15 significant digits, so a
    // fractional millisecond like .123999 used to come back as .124 and the cursor row repeated.
    const type = unique("rounded");
    const keys = createApiKeys({
      db: database.current.db,
      table: apiKeys,
      secret: TEST_SECRET,
      namespace: "rnd",
      scopes: { "a:read": "Read" },
      defaultRateLimit: null,
    });
    const owner = unique("owner");
    for (let n = 0; n < 4; n++) await keys.create({ name: `k${n}`, scopes: [], ownerId: owner });
    await database.current.db.transaction(async (tx) => {
      await tx.execute(sql`set local extra_float_digits = 0`);
      const jobs = createJobs({ db: tx, table: jobsTable, schedulesTable: jobSchedules });
      const handle = jobs.define(type, { run() {} });
      await handle.enqueueMany(Array.from({ length: 4 }, (_, n) => ({ payload: { n } })));
      await tx.execute(
        sql`update ${jobsTable} set created_at = '2026-12-01T12:00:00.123999Z' where type = ${type}`,
      );
      await tx.execute(
        sql`update ${apiKeys} set created_at = '2026-12-01T12:00:00.123999Z' where owner_id = ${owner}`,
      );
      const seenJobs: string[] = [];
      let jobPage = await jobs.list({ type, limit: 2 });
      for (let pages = 0; jobPage.length > 0 && pages < 6; pages++) {
        seenJobs.push(...jobPage.map((record) => record.id));
        jobPage = await jobs.list({ type, limit: 2, after: jobPage.at(-1) });
      }
      expect([seenJobs.length, new Set(seenJobs).size]).toEqual([4, 4]);

      const txKeys = createApiKeys({
        db: tx,
        table: apiKeys,
        secret: TEST_SECRET,
        namespace: "rnd",
        scopes: { "a:read": "Read" },
        defaultRateLimit: null,
      });
      const seenKeys: string[] = [];
      let keyPage = await txKeys.list({ ownerId: owner, limit: 2 });
      for (let pages = 0; keyPage.length > 0 && pages < 6; pages++) {
        seenKeys.push(...keyPage.map((record) => record.id));
        keyPage = await txKeys.list({ ownerId: owner, limit: 2, after: keyPage.at(-1) });
      }
      expect([seenKeys.length, new Set(seenKeys).size]).toEqual([4, 4]);
      expect(seenKeys.length > 0 && jobPage.length).toBe(0);
    });
  });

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
