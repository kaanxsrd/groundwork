import { hostname } from "node:os";
import { type SQL, sql } from "drizzle-orm";
import { rowsOf, toNumber } from "../internal/db.ts";
import { type Duration, MAX_TIMER_MS, parseDuration } from "../internal/duration.ts";
import { errorText, GroundworkError } from "../internal/errors.ts";
import { renewEveryMs } from "../internal/lease.ts";
import { consoleLogger } from "../internal/logger.ts";
import { assertTableColumns } from "../internal/table.ts";
import { createTelemetry, traced } from "../internal/telemetry.ts";
import { storableId } from "../internal/text.ts";
import { LOCK_COLUMNS } from "../schema/locks.ts";
import type {
  AcquireOptions,
  ListLocksOptions,
  Lock,
  LockContext,
  LockInfo,
  LockOutcome,
  Locks,
  LocksOptions,
} from "./types.ts";

const DEFAULT_TTL: Duration = "30s";
const DEFAULT_CLEANUP_AGE: Duration = "1d";
const NAME_MAX = 256;
const OWNER_MAX = 200;
const CLEANUP_BATCH = 5_000;
/** The first retry while waiting for a lock, doubling up to `MAX_RETRY_MS`. */
const FIRST_RETRY_MS = 25;
const MAX_RETRY_MS = 1_000;

const ms = (column: string) => sql.raw(`(extract(epoch from ${column}) * 1000)::float8`);

function validText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value === "" || value.length > max) {
    throw new GroundworkError(
      "invalid_argument",
      `${label} must be a non-empty string of at most ${max} characters.`,
    );
  }
  return storableId(value, label);
}

const validName = (name: unknown) => validText(name, "Lock name", NAME_MAX);

/** Waits `delayMs`, or less if `signal` aborts. */
function pause(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    signal?.addEventListener("abort", done, { once: true });
  });
}

interface Held {
  readonly token: number;
  readonly expiresMs: number;
  /** `performance.now()` when the statement that got it was sent: the lease runs from no earlier. */
  readonly sentAt: number;
}

interface Parsed {
  readonly ttlMs: number;
  readonly waitMs: number;
  readonly owner: string;
  readonly signal: AbortSignal | undefined;
}

/**
 * Distributed locks in Postgres. At most one holder per name across every process, a lease that
 * frees the lock when its holder crashes, and a fencing token that goes up with each acquisition.
 *
 * ```ts
 * const locks = createLocks({ db, table: locksTable });
 * const outcome = await locks.run("reports.rebuild", async ({ signal }) => rebuild({ signal }));
 * if (!outcome.acquired) console.log("already running on", outcome.holder?.owner);
 * ```
 */
export function createLocks(options: LocksOptions): Locks {
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_config", "createLocks needs { db, table }.");
  }
  const { db, table, clock } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  assertTableColumns(table, LOCK_COLUMNS, "locks table from groundworkTables()");
  const logger = options.logger ?? consoleLogger;
  const telemetry = createTelemetry(options.opentelemetry);
  const defaultOwner =
    options.owner === undefined
      ? `${hostname()}:${process.pid}`
      : validText(options.owner, "owner", OWNER_MAX);

  const now = (): SQL => (clock ? sql`${clock.now().toISOString()}::timestamptz` : sql`now()`);
  const interval = (msValue: number) => sql`make_interval(secs => ${msValue / 1000}::float8)`;

  function parse(acquireOptions: AcquireOptions | undefined): Parsed {
    const given = acquireOptions ?? {};
    if (typeof given !== "object" || given === null) {
      throw new GroundworkError("invalid_argument", "Lock options must be an object.");
    }
    return {
      ttlMs: parseDuration(given.ttl ?? DEFAULT_TTL, {
        label: "ttl",
        minMs: 1_000,
        maxMs: MAX_TIMER_MS,
      }),
      waitMs:
        given.wait === undefined
          ? 0
          : parseDuration(given.wait, { label: "wait", maxMs: MAX_TIMER_MS }),
      owner: given.owner === undefined ? defaultOwner : validText(given.owner, "owner", OWNER_MAX),
      signal: given.signal,
    };
  }

  /**
   * One attempt: takes the lock if nobody holds it, in one statement. The token is one more than
   * the last, or the time in milliseconds if that's higher, so it keeps going up even after
   * cleanup() deletes a lock: a holder that stalled for longer than that can't fence anyone out.
   */
  async function tryAcquire(name: string, owner: string, ttlMs: number): Promise<Held | null> {
    const sentAt = performance.now();
    const [row] = rowsOf<{ token: unknown; expires_ms: unknown }>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        insert into ${table} as l (name, owner, token, acquired_at, expires_at)
        select ${name}::text, ${owner}::text, floor(extract(epoch from input.now) * 1000)::bigint,
          input.now, input.now + ${interval(ttlMs)}
        from input
        on conflict (name) do update
          set owner = excluded.owner, token = greatest(l.token + 1, excluded.token),
            acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
          where l.expires_at <= excluded.acquired_at
        returning l.token, ${ms("l.expires_at")} as expires_ms`),
    );
    return row ? { token: toNumber(row.token), expiresMs: toNumber(row.expires_ms), sentAt } : null;
  }

  /** Tries, then retries with growing pauses until `waitMs` has passed or `signal` aborts. */
  async function acquireHeld(name: string, parsed: Parsed): Promise<Held | null> {
    const deadline = performance.now() + parsed.waitMs;
    let retryMs = FIRST_RETRY_MS;
    for (;;) {
      if (parsed.signal?.aborted) return null;
      const held = await tryAcquire(name, parsed.owner, parsed.ttlMs);
      if (held) return held;
      const left = deadline - performance.now();
      if (left <= 0) return null;
      // jitter, so waiters that started together don't retry together
      await pause(Math.min(left, retryMs * (0.5 + Math.random() / 2)), parsed.signal);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    }
  }

  /**
   * Renews a lease that's still running and still this holder's. Returns the new expiry. Whether
   * it still runs is judged by `clock_timestamp()`, which Postgres reads again when it rechecks a
   * row another statement changed: a renewal that waited for a release then sees it released,
   * instead of extending it from the time it started.
   */
  async function renew(
    name: string,
    owner: string,
    token: number,
    ttlMs: number,
  ): Promise<number | null> {
    const [row] = rowsOf<{ expires_ms: unknown }>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        update ${table} as l set expires_at = input.now + ${interval(ttlMs)}
        from input
        where l.name = ${name}::text and l.token = ${token}::bigint and l.owner = ${owner}::text
          and l.expires_at > ${clock ? sql`input.now` : sql`clock_timestamp()`}
        returning ${ms("l.expires_at")} as expires_ms`),
    );
    return row ? toNumber(row.expires_ms) : null;
  }

  async function release(name: string, owner: string, token: number): Promise<boolean> {
    const rows = rowsOf(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        update ${table} as l set expires_at = input.now
        from input
        where l.name = ${name}::text and l.token = ${token}::bigint and l.owner = ${owner}::text
          and l.expires_at > input.now
        returning 1`),
    );
    return rows.length > 0;
  }

  const INFO = sql.raw(`l.name, l.owner, l.token,
    (extract(epoch from l.acquired_at) * 1000)::float8 as acquired_ms,
    (extract(epoch from l.expires_at) * 1000)::float8 as expires_ms`);

  function infoOf(row: Record<string, unknown>): LockInfo {
    return {
      name: String(row.name),
      owner: String(row.owner),
      token: toNumber(row.token),
      acquiredAt: new Date(toNumber(row.acquired_ms)),
      expiresAt: new Date(toNumber(row.expires_ms)),
      held: row.held === true || row.held === "t",
    };
  }

  async function get(name: string): Promise<LockInfo | null> {
    const checked = validName(name);
    const [row] = rowsOf<Record<string, unknown>>(
      await db.execute(sql`
        with input as materialized (select ${now()} as now)
        select ${INFO}, l.expires_at > input.now as held
        from ${table} as l, input
        where l.name = ${checked}::text`),
    );
    return row ? infoOf(row) : null;
  }

  const locks: Locks = {
    async acquire(name, acquireOptions): Promise<Lock | null> {
      const checked = validName(name);
      const parsed = parse(acquireOptions);
      const held = await acquireHeld(checked, parsed);
      if (!held) return null;
      let expiresAt = new Date(held.expiresMs);
      let released = false;
      return {
        name: checked,
        owner: parsed.owner,
        token: held.token,
        get expiresAt() {
          return expiresAt;
        },
        async extend(ttl) {
          const ttlMs =
            ttl === undefined
              ? parsed.ttlMs
              : parseDuration(ttl, { label: "ttl", minMs: 1_000, maxMs: MAX_TIMER_MS });
          if (released) return false;
          const renewed = await renew(checked, parsed.owner, held.token, ttlMs);
          if (renewed === null) return false;
          expiresAt = new Date(renewed);
          return true;
        },
        async release() {
          if (released) return false;
          released = true;
          return release(checked, parsed.owner, held.token);
        },
      };
    },

    async run<T>(
      name: string,
      fn: (lock: LockContext) => T | Promise<T>,
      acquireOptions?: AcquireOptions,
    ): Promise<LockOutcome<Awaited<T>>> {
      const checked = validName(name);
      if (typeof fn !== "function") {
        throw new GroundworkError("invalid_argument", "run() needs a function to run.");
      }
      const parsed = parse(acquireOptions);
      const held = await acquireHeld(checked, parsed);
      if (!held) {
        const holder = await get(checked);
        return { acquired: false, holder: holder?.held ? holder : null };
      }

      const lost = new AbortController();
      let finished = false;
      let beating: Promise<void> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const lose = (why: string) => {
        if (finished || lost.signal.aborted) return;
        logger.warn(`Lost the lock ${checked}: ${why}.`, { lock: checked, token: held.token });
        lost.abort(new GroundworkError("conflict", `Lost the lock ${checked}: ${why}.`));
      };
      // When the lease ends unless renewed, on this machine's clock from when the statement that
      // got or renewed it was sent: never later than the database's own expiry. It goes off even
      // while a renewal hangs.
      const watch = (sentAt: number) => {
        clearTimeout(deadline);
        deadline = setTimeout(
          () => lose("its lease ran out before a renewal got through"),
          Math.max(0, sentAt + parsed.ttlMs - performance.now()),
        );
      };
      const beat = async () => {
        const sentAt = performance.now();
        try {
          const renewed = await renew(checked, parsed.owner, held.token, parsed.ttlMs);
          if (renewed === null) return lose("it was released or taken by someone else");
          if (!lost.signal.aborted) watch(sentAt);
        } catch (error) {
          logger.warn(`Couldn't renew the lock ${checked}; trying again.`, {
            lock: checked,
            error: errorText(error),
          });
        }
        if (!finished && !lost.signal.aborted) schedule();
      };
      const schedule = () => {
        timer = setTimeout(() => {
          beating = beat();
        }, renewEveryMs(parsed.ttlMs));
      };
      watch(held.sentAt);
      schedule();

      try {
        const value = await fn({ name: checked, token: held.token, signal: lost.signal });
        return { acquired: true, value };
      } finally {
        finished = true;
        clearTimeout(timer);
        clearTimeout(deadline);
        await beating;
        try {
          await release(checked, parsed.owner, held.token);
        } catch (error) {
          // The lease runs out by itself; the function's own outcome matters more.
          logger.warn(
            `Couldn't release the lock ${checked}; it frees itself when its lease ends.`,
            { lock: checked, error: errorText(error) },
          );
        }
      }
    },

    get,

    async list(listOptions: ListLocksOptions = {}): Promise<LockInfo[]> {
      const { held, limit = 100 } = listOptions;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
        throw new GroundworkError("invalid_argument", "limit must be an integer from 1 to 1,000.");
      }
      if (held !== undefined && typeof held !== "boolean") {
        throw new GroundworkError("invalid_argument", "held must be true, false or left out.");
      }
      const filter =
        held === undefined
          ? sql``
          : held
            ? sql`where l.expires_at > input.now`
            : sql`where l.expires_at <= input.now`;
      const rows = rowsOf<Record<string, unknown>>(
        await db.execute(sql`
          with input as materialized (select ${now()} as now)
          select ${INFO}, l.expires_at > input.now as held
          from ${table} as l cross join input
          ${filter}
          order by l.name
          limit ${limit}`),
      );
      return rows.map(infoOf);
    },

    async forceRelease(name) {
      const checked = validName(name);
      const rows = rowsOf(
        await db.execute(sql`
          with input as materialized (select ${now()} as now)
          update ${table} as l set expires_at = input.now
          from input
          where l.name = ${checked}::text and l.expires_at > input.now
          returning 1`),
      );
      return rows.length > 0;
    },

    async cleanup(cleanupOptions = {}) {
      const ageMs = parseDuration(cleanupOptions.olderThan ?? DEFAULT_CLEANUP_AGE, {
        label: "olderThan",
      });
      let total = 0;
      for (;;) {
        // Skip rows an acquisition is updating; re-check expiry on the row we delete.
        const [row] = rowsOf<{ deleted: unknown }>(
          await db.execute(sql`
            with input as materialized (select ${now()} - ${interval(ageMs)} as before),
            doomed as (
              select candidate.name from ${table} candidate, input
              where candidate.expires_at <= input.before
              limit ${CLEANUP_BATCH}
              for update of candidate skip locked
            ),
            deleted as (
              delete from ${table} l using doomed, input
              where l.name = doomed.name and l.expires_at <= input.before
              returning 1
            )
            select count(*)::int as deleted from deleted`),
        );
        const deleted = row ? toNumber(row.deleted) : 0;
        total += deleted;
        if (deleted < CLEANUP_BATCH) return total;
      }
    },
  };
  if (!telemetry.enabled) return locks;
  const named = (name: unknown) =>
    typeof name === "string" ? { "groundwork.lock.name": name } : {};
  return {
    ...locks,
    acquire: traced(telemetry, "groundwork.lock.acquire", locks.acquire, {
      start: named,
      result: (lock) =>
        lock === null
          ? { "groundwork.lock.acquired": false }
          : { "groundwork.lock.acquired": true, "groundwork.lock.token": lock.token },
    }),
    run: (name, fn, runOptions) =>
      telemetry.span("groundwork.lock.run", { attributes: named(name) }, async (span) => {
        const outcome = await locks.run(
          name,
          (lock) => {
            span.set({ "groundwork.lock.token": lock.token });
            return fn(lock);
          },
          runOptions,
        );
        span.set({ "groundwork.lock.acquired": outcome.acquired });
        return outcome;
      }),
  };
}
