---
"@vantedev/groundwork": minor
---

**Distributed locks: `gw.locks`.** One holder per name across every process, kept in a new `locks` table:

```ts
const outcome = await gw.locks.run("reports.rebuild", ({ signal }) => rebuildReports({ signal }));
if (!outcome.acquired) return Response.json({ running: true }, { status: 409 });
```

- `run()` renews the lease every third of its `ttl` (default `"30s"`) while the function runs, releases the lock afterwards, and aborts its `signal` if the lock is lost. `wait: "10s"` queues up instead of giving up at once.
- A crashed holder's lock frees itself when its lease ends. `acquire()` returns a `Lock` to `extend()` and `release()` yourself.
- Each acquisition gets a higher fencing token, also after `cleanup()` deleted the lock, for writes that must never come from a holder that lost it.
- `get`, `list` and `forceRelease` for operators; `createGroundwork` cleans up locks unused for a day, hourly, as `groundwork.locks-cleanup`.
- Unlike advisory locks, they aren't tied to a connection, so they work through PgBouncer and Supavisor and show who holds them.

Export `locks` from your schema (`const { locks } = groundworkTables()`) and generate its migration. On its own: `createLocks` from `@vantedev/groundwork/locks`. See [the locks guide](https://groundwork.vante.app/docs/locks).
