import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { createGroundwork } from "../../src/index.ts";
import type { GroundworkDatabase } from "../../src/internal/db.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createLocks } from "../../src/locks/index.ts";
import type { LocksOptions } from "../../src/locks/types.ts";
import { createTestClock } from "../../src/testing/index.ts";
import { altLocks, jobSchedules, jobs, locks as locksTable } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

function locksWith(options: Partial<LocksOptions> = {}) {
  return createLocks({ db: database.current.db, table: locksTable, ...options });
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("locks", () => {
  test("one holder at a time; a release frees it, and each acquisition gets a higher token", async () => {
    const locks = locksWith();
    const name = unique("report");
    const first = await locks.acquire(name, { owner: "worker-a" });
    const token = first?.token ?? 0;
    expect(Number.isSafeInteger(token) && token > 0).toBe(true);
    expect(first?.owner).toBe("worker-a");
    expect(await locks.acquire(name, { owner: "worker-b" })).toBeNull();

    const info = await locks.get(name);
    expect(info).toMatchObject({ name, owner: "worker-a", token, held: true });
    expect(info?.expiresAt.getTime()).toBeGreaterThan(Date.now());

    expect(await first?.release()).toBe(true);
    expect(await first?.release()).toBe(false);
    expect((await locks.get(name))?.held).toBe(false);

    const second = await locks.acquire(name, { owner: "worker-b" });
    expect(second?.owner).toBe("worker-b");
    expect(second?.token).toBeGreaterThan(token);
    // the first holder can't renew or release what's now someone else's
    expect(await first?.extend()).toBe(false);
    await second?.release();
  });

  test("of many callers racing on two connection pools, exactly one gets the lock", async () => {
    const other = database.current.connect({ max: 5 });
    const name = unique("race");
    const a = locksWith({ owner: "a" });
    const b = createLocks({ db: other.db, table: locksTable, owner: "b" });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b).acquire(name)),
    );
    const winners = results.filter((lock) => lock !== null);
    expect(winners).toHaveLength(1);
    expect((await a.get(name))?.token).toBe(winners[0]?.token ?? -1);
  });

  test("run() returns the value, releases afterwards, and doesn't run while someone holds it", async () => {
    const locks = locksWith({ owner: "runner" });
    const name = unique("rebuild");
    let release: () => void = () => {};
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    let token = 0;
    const first = locks.run(name, async (lock) => {
      token = lock.token;
      await blocker;
      return `done with token ${lock.token}`;
    });
    await sleep(50);

    let ranSecond = false;
    const second = await locks.run(name, () => {
      ranSecond = true;
    });
    expect(ranSecond).toBe(false);
    expect(second.acquired).toBe(false);
    if (!second.acquired) expect(second.holder).toMatchObject({ owner: "runner", held: true });

    release();
    expect(await first).toEqual({ acquired: true, value: `done with token ${token}` });
    expect((await locks.get(name))?.held).toBe(false);
  });

  test("run() releases when the function throws, and rethrows", async () => {
    const locks = locksWith();
    const name = unique("throws");
    const boom = new Error("boom");
    await expect(
      locks.run(name, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect((await locks.get(name))?.held).toBe(false);
    expect((await locks.run(name, () => 42)).acquired).toBe(true);
  });

  test("with wait, callers queue up and each runs alone", async () => {
    const locks = locksWith();
    const name = unique("queue");
    let inside = 0;
    let most = 0;
    const order: number[] = [];
    const tokens: number[] = [];
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        locks.run(
          name,
          async ({ token }) => {
            inside += 1;
            most = Math.max(most, inside);
            tokens.push(token);
            await sleep(20);
            order.push(i);
            inside -= 1;
          },
          { wait: "10s" },
        ),
      ),
    );
    expect(outcomes.every((outcome) => outcome.acquired)).toBe(true);
    expect(most).toBe(1);
    expect(order).toHaveLength(6);
    // each holder's token is higher than the one before it
    expect(tokens).toEqual([...tokens].sort((a, b) => a - b));
    expect(new Set(tokens).size).toBe(6);
  });

  test("a wait gives up after its time, and an aborted wait acquires nothing", async () => {
    const locks = locksWith();
    const name = unique("busy");
    const held = await locks.acquire(name);
    const started = performance.now();
    expect(await locks.acquire(name, { wait: "300ms" })).toBeNull();
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const aborted = performance.now();
    expect(await locks.acquire(name, { wait: "10s", signal: controller.signal })).toBeNull();
    expect(performance.now() - aborted).toBeLessThan(2_000);
    await held?.release();
  });

  test("a lease that runs out frees the lock; the old holder can't renew or release it", async () => {
    const clock = createTestClock("2026-12-09T10:00:00Z");
    const locks = locksWith({ clock });
    const name = unique("lease");
    const crashed = await locks.acquire(name, { ttl: "10s", owner: "crashed" });
    expect(crashed?.expiresAt).toEqual(new Date("2026-12-09T10:00:10Z"));
    // the time in milliseconds, for a name that's new
    expect(crashed?.token).toBe(Date.parse("2026-12-09T10:00:00Z"));
    clock.advance("9s");
    expect(await locks.acquire(name, { owner: "next" })).toBeNull();
    expect(await crashed?.extend("10s")).toBe(true);
    expect(crashed?.expiresAt).toEqual(new Date("2026-12-09T10:00:19Z"));

    clock.advance("11s");
    expect((await locks.get(name))?.held).toBe(false);
    // a lease that ran out is gone, even before anyone else takes it
    expect(await crashed?.extend()).toBe(false);
    const next = await locks.acquire(name, { owner: "next" });
    expect([next?.token, next?.owner]).toEqual([Date.parse("2026-12-09T10:00:20Z"), "next"]);
    expect(await crashed?.release()).toBe(false);
    expect((await locks.get(name))?.owner).toBe("next");
  });

  test("run() renews the lease while the function runs past its ttl", async () => {
    const locks = locksWith();
    const name = unique("long");
    const outcome = await locks.run(
      name,
      async ({ signal }) => {
        await sleep(2_300);
        // past the 1s ttl, it's still ours
        expect(await locks.acquire(name)).toBeNull();
        return signal.aborted;
      },
      { ttl: "1s" },
    );
    expect(outcome).toEqual({ acquired: true, value: false });
  });

  test("run() aborts its signal when the lock is taken from it", async () => {
    const logger = recordingLogger();
    const locks = locksWith({ logger });
    const name = unique("stolen");
    const outcome = await locks.run(
      name,
      async ({ signal, token }) => {
        expect(await locks.forceRelease(name)).toBe(true);
        expect(await locks.forceRelease(name)).toBe(false);
        const thief = await locks.acquire(name, { owner: "thief", ttl: "1m" });
        expect(thief?.token).toBeGreaterThan(token);
        // the next renewal, a third of the ttl later, finds it gone
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return signal.reason;
      },
      { ttl: "1s" },
    );
    expect(outcome.acquired).toBe(true);
    if (outcome.acquired) {
      expect(isGroundworkError(outcome.value) && outcome.value.code).toBe("conflict");
    }
    expect(logger.lines.some((line) => line.level === "warn" && line.message.includes(name))).toBe(
      true,
    );
    // its release afterwards didn't free the thief's lock
    expect(await locks.get(name)).toMatchObject({ owner: "thief", held: true });
  });

  test("run() aborts its signal when the lease runs out while a renewal hangs", async () => {
    const logger = recordingLogger();
    let calls = 0;
    // The second statement, the first renewal, stalls past the lease.
    const stalling = {
      async execute(query: SQL) {
        calls += 1;
        if (calls === 2) await sleep(2_500);
        return database.current.db.execute(query);
      },
    } as unknown as GroundworkDatabase;
    const locks = createLocks({ db: stalling, table: locksTable, logger });
    const started = performance.now();
    const outcome = await locks.run(
      unique("stalled"),
      async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { after: performance.now() - started, reason: signal.reason };
      },
      { ttl: "1s" },
    );
    expect(outcome.acquired).toBe(true);
    if (outcome.acquired) {
      // at the end of the 1s lease, not when the stalled renewal finally got through
      expect(outcome.value.after).toBeLessThan(2_000);
      expect(String(outcome.value.reason)).toContain("lease ran out");
    }
  });

  test("a renewal that waited for a release doesn't bring the lock back", async () => {
    const locks = locksWith();
    const name = unique("renew-race");
    for (let i = 0; i < 20; i++) {
      const lock = await locks.acquire(name, { ttl: "1m" });
      const [extended, released] = await Promise.all([lock?.extend(), lock?.release()]);
      expect(released).toBe(true);
      expect(typeof extended).toBe("boolean");
      expect((await locks.get(name))?.held).toBe(false);
    }
  });

  test("list() filters by held, and cleanup() deletes long-free locks without tokens going back", async () => {
    const clock = createTestClock("2026-12-09T12:00:00Z");
    const locks = locksWith({ clock });
    const prefix = unique("listed");
    const free = await locks.acquire(`${prefix}-free`);
    // a fast name: its tokens get ahead of the clock's milliseconds
    for (let i = 0; i < 3; i++)
      await (await locks.acquire(`${prefix}-free`, { wait: "1s" }))?.release();
    await free?.release();
    const before = (await locks.get(`${prefix}-free`))?.token ?? 0;
    const held = await locks.acquire(`${prefix}-held`, { ttl: "1h" });

    const mine = (infos: { name: string }[]) =>
      infos.map((info) => info.name).filter((name) => name.startsWith(prefix));
    expect(mine(await locks.list({ limit: 1_000 }))).toEqual([`${prefix}-free`, `${prefix}-held`]);
    expect(mine(await locks.list({ held: true, limit: 1_000 }))).toEqual([`${prefix}-held`]);
    expect(mine(await locks.list({ held: false, limit: 1_000 }))).toEqual([`${prefix}-free`]);

    clock.advance("2d");
    expect(await locks.cleanup()).toBeGreaterThanOrEqual(2);
    expect(await locks.get(`${prefix}-free`)).toBeNull();
    expect(await held?.extend()).toBe(false);
    // a holder that stalled through all that still has a lower token than the next one
    expect((await locks.acquire(`${prefix}-free`))?.token).toBeGreaterThan(before);
  });

  test("names, ttls and limits are checked", async () => {
    const locks = locksWith();
    expect(await codeOf(() => locks.acquire(""))).toBe("invalid_argument");
    expect(await codeOf(() => locks.acquire("x".repeat(257)))).toBe("invalid_argument");
    expect(await codeOf(() => locks.acquire("bad\u0000name"))).toBe("invalid_argument");
    expect(await codeOf(() => locks.acquire(unique("ttl"), { ttl: "500ms" }))).toBe(
      "invalid_argument",
    );
    expect(await codeOf(() => locks.acquire(unique("owner"), { owner: "" }))).toBe(
      "invalid_argument",
    );
    expect(await codeOf(() => locks.list({ limit: 0 }))).toBe("invalid_argument");
    expect(await codeOf(() => locks.run(unique("fn"), "nope" as never))).toBe("invalid_argument");
    expect(() => createLocks({ db: database.current.db, table: jobs as never })).toThrow(
      "locks table",
    );
  });

  test("a prefixed table in its own schema works the same", async () => {
    const locks = createLocks({ db: database.current.db, table: altLocks });
    const name = unique("alt");
    const lock = await locks.acquire(name);
    expect(lock?.token).toBeGreaterThan(0);
    expect(await locks.acquire(name)).toBeNull();
    expect(await lock?.release()).toBe(true);
  });

  test("gw.locks from createGroundwork, with its table checked like the other 1.2+ tables", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { locks: locksTable, jobs, jobSchedules },
      secret: TEST_SECRET,
    });
    const outcome = await gw.locks.run(unique("gw"), ({ name }) => name.startsWith("gw-"));
    expect(outcome).toEqual({ acquired: true, value: true });

    const without = createGroundwork({ db: database.current.db, tables: {}, secret: TEST_SECRET });
    expect(await codeOf(() => without.locks)).toBe("invalid_config");
    // an app's own export called `locks` doesn't break anything until gw.locks is used
    const mixed = createGroundwork({
      db: database.current.db,
      tables: { locks: { theirs: true }, jobs, jobSchedules },
      secret: TEST_SECRET,
    });
    expect(mixed.jobs).toBeDefined();
    expect(await codeOf(() => mixed.locks)).toBe("invalid_config");
  });
});
