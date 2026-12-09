# Distributed locks

A lock makes sure only one process at a time does something: rebuilding a report, syncing one guild's roles, refreshing a shared OAuth token, running a cron route that two schedulers might call at once. `gw.locks` keeps them in your Postgres, with a lease that frees a lock when its holder crashes and a fencing token for writes that must never come from a holder that lost it.

```ts
const outcome = await gw.locks.run("reports.rebuild", async ({ signal }) => {
  return rebuildReports({ signal });
});
if (!outcome.acquired) {
  return Response.json({ running: true, since: outcome.holder?.acquiredAt }, { status: 409 });
}
return Response.json(outcome.value);
```

Export the `locks` table from your schema (`const { locks } = groundworkTables()`) and generate its migration. On its own: `createLocks({ db, table: locks })` from `@vantedev/groundwork/locks`.

Which tool fits:

- **Work that already runs as a job:** give the job a [`concurrencyKey`](jobs.md#one-at-a-time-per-key) instead. Jobs with the same key run one at a time, and wait their turn without a lock.
- **Something that must not run twice at once,** started by a request, a command or a timer: a lock.
- **The same request sent twice,** such as a retried payment: [idempotency keys](idempotency.md), which also give the second caller the first one's response.

## run()

`run(name, fn, options)` takes the lock, runs `fn`, and releases the lock when `fn` returns or throws (the error is rethrown). While `fn` runs, it renews the lease every third of `ttl`, so `fn` can run as long as it needs.

It returns `{ acquired: true, value }` with what `fn` returned, or `{ acquired: false, holder }` when someone else held the lock: `holder` is the lock's [`LockInfo`](#reading-locks), or `null` if it was released in the meantime.

| Option | Default | |
| --- | --- | --- |
| `ttl` | `"30s"` | The lease, at least `"1s"`. If the holder crashes, the lock frees itself this long after its last renewal. |
| `wait` | none | How long to keep trying while someone else holds it, such as `"10s"`. Tries again after 25 ms, doubling up to 1 s, with jitter. Without it, `run` tries once. |
| `owner` | `hostname:pid` | Stored with the lock and shown by `get` and `list`. `createLocks({ owner })` sets another default. |
| `signal` | none | Stops waiting. |

`fn` gets `{ name, token, signal }`. `signal` aborts if the lock is lost while `fn` runs: a renewal found it released (by `forceRelease`) or taken, or the lease ran out before a renewal got through, because the database was unreachable or the process was paused. The abort's reason is a `GroundworkError` with code `conflict`, and a warning is logged. Pass `signal` to `fetch` and to your database calls, so that work stops instead of carrying on without the lock.

Names are up to 256 characters without `\u0000` or a lone surrogate, such as `reports.rebuild` or `` `sync:guild:${guildId}` ``.

## acquire()

For a lock held across calls, or released somewhere else, `acquire(name, options)` takes the same options and returns a `Lock`, or `null` when someone else holds it:

```ts
const lock = await gw.locks.acquire(`import:${userId}`, { ttl: "5m" });
if (!lock) return "An import is already running.";
try {
  for (const batch of batches) {
    await importBatch(batch);
    if (!(await lock.extend())) throw new Error("Lost the import lock");
  }
} finally {
  await lock.release();
}
```

| Member | |
| --- | --- |
| `token` | The [fencing token](#fencing-tokens). |
| `expiresAt` | When the lease runs out unless it's renewed. |
| `extend(ttl?)` | Renews the lease for `ttl` from now (the acquisition's, by default). `false` when the lock was released, ran out or was taken. |
| `release()` | `true` when it released the lock, `false` when this holder no longer had it. |

Nothing renews a lock from `acquire` by itself: call `extend` before `expiresAt`, or use `run`.

## Fencing tokens

A lease can run out while its holder is paused: a long garbage collection, a laptop going to sleep, a container being frozen. Another process then takes the lock, and the first one wakes up still believing it holds it. `run` aborts its `signal` as soon as it notices, but a write already on its way still lands.

Where that matters, use the token. Each acquisition of a name gets a token higher than any before it. Store the token with what you write, and refuse a write that carries a lower one:

```ts
await gw.locks.run(`feed:${feedId}`, async ({ token }) => {
  const items = await fetchFeed(feedId);
  await db
    .update(feeds)
    .set({ items, writtenBy: token })
    .where(and(eq(feeds.id, feedId), lt(feeds.writtenBy, token)));
});
```

A token is one more than the last one, or the database's time in milliseconds if that's higher, so it keeps going up after `cleanup()` has deleted a lock that nobody used for a day. It fits in a JavaScript number and a Postgres `bigint`.

## Reading locks

`get(name)` returns a `LockInfo`, or `null` for a name that was never locked (or was cleaned up). `list({ held, limit })` returns locks by name: only held ones with `held: true`, only free ones with `held: false`, up to `limit` (100 by default, at most 1,000).

| Field | |
| --- | --- |
| `name`, `owner`, `token` | The lock, and its current or last holder and token. |
| `acquiredAt` | When that holder took it. |
| `expiresAt` | When its lease runs out, or ran out. A release sets it to the moment of the release. |
| `held` | Whether it's held now. |

`forceRelease(name)` frees a lock whoever holds it, for an operator who knows its holder is gone. The holder isn't told until its next renewal, so it may still be writing for up to a third of its `ttl`; fencing tokens cover that.

`cleanup({ olderThan })` deletes locks nobody has held for `olderThan` (default `"1d"`), so names made per guild or per user don't pile up. With the jobs module set up, `createGroundwork` runs it hourly as `groundwork.locks-cleanup` (turn it off with `jobs: { locksCleanup: false }`).

## How it works

Each lock is one row. Taking it is one `INSERT … ON CONFLICT DO UPDATE` that only updates a row whose lease has run out, so of any number of processes trying at once, exactly one gets it, and the others get nothing back. Renewing and releasing are one `UPDATE` each, matched on the name, the owner and the token, so a holder that lost its lock can't renew or release the next holder's.

A lock is not a Postgres advisory lock: it isn't tied to a connection, so it works through a transaction pooler such as PgBouncer or Supavisor, survives a reconnect, can be held for hours, and shows up in `list` with who holds it. In tests, `createTestClock` drives its leases like everything else.
