import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { pgSchema, pgTable, text } from "drizzle-orm/pg-core";
import {
  type ListenEvents,
  notifyChannel,
  startListening,
  subscriberFor,
} from "../../src/jobs/listen.ts";
import { groundworkTables } from "../../src/schema/index.ts";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function recorder() {
  const seen: string[] = [];
  const events: ListenEvents = {
    notify: (payload) => seen.push(`notify:${payload}`),
    listening: () => seen.push("listening"),
    lost: () => seen.push("lost"),
    failed: (error) => seen.push(`failed:${(error as Error).message}`),
  };
  return { seen, events };
}

describe("notifyChannel", () => {
  test("a plain table name is the channel", () => {
    expect(notifyChannel(groundworkTables().jobs)).toBe("gw_jobs");
    expect(notifyChannel(groundworkTables({ prefix: "app_" }).jobs)).toBe("app_jobs");
  });

  test("any other name is hashed into a plain identifier, the same every time", () => {
    const inSchema = groundworkTables({ prefix: "alt_", schema: "groundwork_alt" }).jobs;
    const capitals = pgTable("Jobs", { id: text("id") });
    const long = pgTable("j".repeat(64), { id: text("id") });
    const channels = [inSchema, capitals, long].map(notifyChannel);
    for (const channel of channels) expect(channel).toMatch(/^groundwork_jobs_[0-9a-f]{16}$/);
    expect(new Set(channels).size).toBe(3);
    expect(notifyChannel(pgSchema("groundwork_alt").table("alt_jobs", { id: text("id") }))).toBe(
      channels[0] as string,
    );
  });
});

describe("subscriberFor", () => {
  const listen = async () => ({ unlisten: async () => {} });
  test("postgres-js and Bun SQL: a client with listen()", () => {
    expect(subscriberFor({ $client: Object.assign(() => {}, { listen }) })).not.toBeNull();
    expect(subscriberFor({ $client: { listen } })).not.toBeNull();
  });

  test("node-postgres: a Pool, not a single Client", () => {
    expect(subscriberFor({ $client: { connect() {}, query() {}, totalCount: 0 } })).not.toBeNull();
    expect(subscriberFor({ $client: { connect() {}, query() {} } })).toBeNull();
  });

  test("nothing else: PGlite, Neon's HTTP driver, no client at all", () => {
    expect(subscriberFor({ $client: { listen, unlisten() {}, query() {} } })).toBeNull();
    expect(subscriberFor({ $client: Object.assign(() => {}, { query() {} }) })).toBeNull();
    expect(subscriberFor({ execute() {} })).toBeNull();
    expect(subscriberFor({ $client: "$client is not available on drizzle.mock()" })).toBeNull();
    expect(subscriberFor(null)).toBeNull();
  });
});

describe("startListening with listen()", () => {
  test("retries until it listens, passes notifications on, and unlistens on stop", async () => {
    let calls = 0;
    let unlistened = 0;
    let deliver: ((payload: string) => void) | undefined;
    const client = {
      async listen(_channel: string, onnotify: (payload: string) => void, onlisten?: () => void) {
        calls += 1;
        if (calls <= 2) throw new Error(`down ${calls}`);
        deliver = onnotify;
        onlisten?.();
        return {
          unlisten: async () => {
            unlistened += 1;
          },
        };
      },
    };
    const { seen, events } = recorder();
    const delays: number[] = [];
    const listener = startListening({ $client: client }, "gw_jobs", events, (attempt) => {
      delays.push(attempt);
      return 1;
    });
    await tick(50);
    expect(seen).toEqual(["failed:down 1", "failed:down 2", "listening"]);
    expect(delays).toEqual([1, 2]);
    deliver?.("email.send");
    await listener?.stop();
    deliver?.("after.stop");
    expect(seen.at(-1)).toBe("notify:email.send");
    expect(unlistened).toBe(1);
  });

  test("stop() doesn't wait long for a subscription that hangs, which unlistens once it's up", async () => {
    let resolve: ((value: { unlisten(): Promise<void> }) => void) | undefined;
    let unlistened = false;
    const client = {
      listen: () =>
        new Promise<{ unlisten(): Promise<void> }>((done) => {
          resolve = done;
        }),
    };
    const { events } = recorder();
    const listener = startListening({ $client: client }, "gw_jobs", events, () => 1);
    const started = Date.now();
    await listener?.stop();
    expect(Date.now() - started).toBeLessThan(3_000);
    resolve?.({
      unlisten: async () => {
        unlistened = true;
      },
    });
    await tick();
    expect(unlistened).toBe(true);
  });
});

describe("startListening with a node-postgres Pool", () => {
  class FakeClient extends EventEmitter {
    queries: string[] = [];
    released: (boolean | Error | undefined)[] = [];
    async query(text: string) {
      this.queries.push(text);
    }
    release(destroy?: boolean | Error) {
      this.released.push(destroy);
    }
  }

  test("lends a connection, listens again when it's lost, and gives it back on stop", async () => {
    const clients: FakeClient[] = [];
    const pool = {
      totalCount: 0,
      async connect() {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
    };
    const { seen, events } = recorder();
    const listener = startListening({ $client: pool }, "gw_jobs", events, () => 1);
    await tick();
    const [first] = clients;
    expect(first?.queries).toEqual(['listen "gw_jobs"']);
    first?.emit("notification", { channel: "other", payload: "x" });
    first?.emit("notification", { channel: "gw_jobs", payload: "email.send" });
    expect(seen).toEqual(["listening", "notify:email.send"]);

    // The connection dies: it's destroyed, not given back, and a new one listens.
    first?.emit("error", new Error("terminating connection due to administrator command"));
    first?.emit("end");
    await tick(20);
    expect(first?.released).toEqual([true]);
    expect(seen.slice(2)).toEqual(["lost", "listening"]);
    // An error after it was destroyed doesn't crash the process.
    expect(() => first?.emit("error", new Error("again"))).not.toThrow();

    const second = clients[1];
    await listener?.stop();
    expect(second?.queries).toEqual(['listen "gw_jobs"', 'unlisten "gw_jobs"']);
    expect(second?.released).toEqual([false]);
    expect(second?.listenerCount("notification")).toBe(0);
    expect(second?.listenerCount("error")).toBe(0);
  });
});
