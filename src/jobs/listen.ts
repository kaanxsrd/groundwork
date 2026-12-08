import { createHash } from "node:crypto";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

const PLAIN_CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;
/** How long `stop()` waits for a subscription that is still connecting. */
const STOP_WAIT_MS = 2_000;

/**
 * The channel a jobs table's notifications use: the table's name, such as `gw_jobs`. Any other
 * name (in a schema, with capitals, or too long for an identifier) is hashed into a plain one,
 * so every driver quotes it the same way.
 */
export function notifyChannel(table: PgTable): string {
  const { name, schema } = getTableConfig(table);
  const qualified = schema === undefined ? name : `${schema}.${name}`;
  if (PLAIN_CHANNEL.test(qualified)) return qualified;
  return `groundwork_jobs_${createHash("sha256").update(qualified).digest("hex").slice(0, 16)}`;
}

export interface ListenEvents {
  /** A notification's payload. */
  notify(payload: string): void;
  /**
   * Listening: the first time, and again after a reconnect. Notifications sent while it wasn't
   * listening are lost, so this is the moment to look for work.
   */
  listening(): void;
  /** No longer listening, until the next `listening()`. */
  lost(): void;
  /** Listening failed. It's tried again after `retryMs`. */
  failed(error: unknown): void;
}

export interface Listener {
  /** Stops listening. Resolves once the subscription is gone. */
  stop(): Promise<void>;
}

/** Subscribes once, and resolves with the function that unsubscribes. */
type Subscribe = (channel: string, events: ListenEvents) => Promise<() => Promise<void>>;

interface ListenClient {
  listen(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten?: () => void,
  ): Promise<{ unlisten(): Promise<void> }>;
}

interface PoolClient {
  query(text: string): Promise<unknown>;
  on(event: string, listener: (...args: never[]) => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
  release(error?: Error | boolean): void;
}

interface Pool {
  connect(): Promise<PoolClient>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null;

/**
 * How to listen with the client behind a Drizzle database, or `null` if groundwork can't:
 *
 * - postgres-js and Bun SQL have `listen()`, on a connection of its own that they reconnect.
 * - A node-postgres `Pool` lends one of its connections for as long as the worker runs, and
 *   groundwork reconnects it.
 * - Anything else can't: a single node-postgres `Client`, Neon's HTTP driver, PGlite (whose
 *   `listen()` takes different arguments) and drizzle mocks.
 */
export function subscriberFor(db: unknown): Subscribe | null {
  const client = isObject(db) ? db.$client : undefined;
  if (!isObject(client)) return null;
  if (typeof client.listen === "function" && typeof client.unlisten !== "function") {
    const listener = client as unknown as ListenClient;
    return async (channel, events) => {
      // Both drivers call onlisten when the LISTEN is acknowledged, and again after reconnecting.
      const subscription = await listener.listen(channel, events.notify, events.listening);
      return () => subscription.unlisten();
    };
  }
  if (typeof client.connect === "function" && "totalCount" in client) {
    return subscribePool(client as unknown as Pool);
  }
  return null;
}

function subscribePool(pool: Pool): Subscribe {
  return async (channel, events) => {
    const connection = await pool.connect();
    let released = false;
    const onNotification = (message: { channel: string; payload?: string }) => {
      if (message.channel === channel) events.notify(message.payload ?? "");
    };
    const onError = () => {
      // The connection is gone: destroy it rather than give it back, and listen again.
      if (released) return;
      release(true);
      events.lost();
    };
    function release(destroy: boolean) {
      released = true;
      connection.removeListener("notification", onNotification);
      connection.removeListener("end", onError);
      // A destroyed client keeps the error listener, so an error after this can't crash the
      // process. One given back to the pool gets the pool's own.
      if (!destroy) connection.removeListener("error", onError);
      connection.release(destroy);
    }
    connection.on("error", onError);
    connection.on("end", onError);
    connection.on("notification", onNotification);
    try {
      await connection.query(`listen "${channel}"`);
    } catch (error) {
      if (!released) release(true);
      throw error;
    }
    events.listening();
    return async () => {
      if (released) return;
      try {
        await connection.query(`unlisten "${channel}"`);
        release(false);
      } catch {
        if (!released) release(true);
      }
    };
  };
}

/**
 * Listens on `channel` until `stop()`, subscribing again whenever listening fails or the
 * connection is lost, after `retryMs(attempt)`. `null` if the client can't listen.
 */
export function startListening(
  db: unknown,
  channel: string,
  events: ListenEvents,
  retryMs: (attempt: number) => number,
): Listener | null {
  const found = subscriberFor(db);
  if (found === null) return null;
  const subscribe: Subscribe = found;
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;
  let pending: Promise<void> = Promise.resolve();

  const retry = () => {
    if (stopped) return;
    attempt += 1;
    timer = setTimeout(connect, retryMs(attempt));
  };
  function connect() {
    timer = undefined;
    pending = subscribe(channel, {
      notify: (payload) => {
        if (!stopped) events.notify(payload);
      },
      listening: () => {
        if (!stopped) events.listening();
      },
      lost: () => {
        unsubscribe = undefined;
        if (stopped) return;
        events.lost();
        retry();
      },
      failed: events.failed,
    }).then(
      async (off) => {
        attempt = 0;
        if (stopped) await off().catch(() => {});
        else unsubscribe = off;
      },
      (error: unknown) => {
        if (stopped) return;
        events.failed(error);
        retry();
      },
    );
  }
  connect();

  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      // A subscription still connecting unsubscribes itself once it's done, so a database that
      // doesn't answer can't hold up the worker's exit for longer than this.
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          giveUp = setTimeout(resolve, STOP_WAIT_MS);
        }),
      ]);
      clearTimeout(giveUp);
      const off = unsubscribe;
      unsubscribe = undefined;
      await off?.().catch(() => {});
    },
  };
}
