// The /http wrappers under Bun.serve, which passes its server as the second argument.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHttpHelpers, jobsRoute } from "../../src/http/index.ts";
import { createGroundwork } from "../../src/index.ts";
import {
  apiKeys,
  auditLog,
  idempotencyKeys,
  jobSchedules,
  jobs,
  rateLimits,
} from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
const CRON_SECRET = "cron-secret-for-tests-0123456789";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let created = 0;
let writeKey = "";
let readKey = "";
let seenExtras: string[] = [];
let gwRef: ReturnType<typeof makeGroundwork>;

function makeGroundwork() {
  return createGroundwork({
    db: database.current.db,
    tables: { apiKeys, auditLog, idempotencyKeys, jobs, jobSchedules, rateLimits },
    secret: TEST_SECRET,
    logger: recordingLogger(),
    apiKeys: { namespace: "tst", scopes: { "notes:write": "Write", "notes:read": "Read" } },
    jobs: { rateLimitCleanup: false, idempotencyCleanup: false },
  });
}

beforeAll(async () => {
  const gw = makeGroundwork();
  gwRef = gw;
  const { withApiKey, withRateLimit, withIdempotency } = createHttpHelpers(gw);
  const writes = gw.rateLimit.rule({ name: unique("notes:write"), limit: 2, window: "1m" });
  ({ key: writeKey } = await gw.apiKeys.create({
    name: "writer",
    scopes: ["notes:write"],
    rateLimit: null,
  }));
  ({ key: readKey } = await gw.apiKeys.create({ name: "reader", scopes: ["notes:read"] }));

  server = Bun.serve({
    port: 0,
    routes: {
      "/notes": {
        POST: withApiKey(
          ["notes:write"],
          withRateLimit(
            writes,
            (_request, { apiKey }) => apiKey.id,
            withIdempotency(
              { scope: (_request, { apiKey }) => `apikey:${apiKey.id}` },
              async (request, extras) => {
                seenExtras = Object.keys(extras).sort();
                created++;
                const { text } = (await request.json()) as { text: string };
                return Response.json({ id: created, text }, { status: 201 });
              },
            ),
          ),
        ),
      },
      "/jobs": jobsRoute(gw, { secret: () => CRON_SECRET, budget: "2s" }),
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server?.stop(true);
});

const post = (key: string | null, body: unknown, idempotencyKey?: string) =>
  fetch(`${base}/notes`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });

describe("@vantedev/groundwork/http under Bun.serve", () => {
  test("API key, rate limit and idempotency, nested, with only apiKey in extras", async () => {
    expect((await post(null, { text: "x" })).status).toBe(401);
    expect((await post(readKey, { text: "x" })).status).toBe(403);

    const first = await post(writeKey, { text: "hello" }, "note-key-00001");
    const replay = await post(writeKey, { text: "hello" }, "note-key-00001");
    expect([first.status, replay.status]).toEqual([201, 201]);
    expect(await replay.json()).toEqual(await first.json());
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(first.headers.get("ratelimit")).toContain("r=1");
    expect(created).toBe(1);
    // Bun.serve's server, the second argument, didn't leak into extras.
    expect(seenExtras).toEqual(["apiKey"]);

    const limited = await post(writeKey, { text: "again" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("jobsRoute answers with the run's summary", async () => {
    expect((await fetch(`${base}/jobs`)).status).toBe(401);
    const run = await fetch(`${base}/jobs`, {
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(run.status).toBe(200);
    expect(await run.json()).toMatchObject({ failed: 0 });
  });

  test("missingScopes checks a verified key's scopes, wildcards included, without a query", async () => {
    const { record } = await gwRef.apiKeys.create({ name: "all notes", scopes: ["notes:*"] });
    const { record: reader } = await gwRef.apiKeys.create({ name: "r", scopes: ["notes:read"] });
    expect(gwRef.apiKeys.missingScopes(record, ["notes:write", "notes:read"])).toEqual([]);
    expect(gwRef.apiKeys.missingScopes(reader, ["notes:write", "notes:read"])).toEqual([
      "notes:write",
    ]);
    expect(() => gwRef.apiKeys.missingScopes(null as never, ["notes:read"])).toThrow();
  });
});
