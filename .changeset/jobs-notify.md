---
"@vantedev/groundwork": minor
---

**Workers wake at once for new jobs, with `notify`.** Enqueueing sends a Postgres `NOTIFY` in the same statement (inside a transaction, when it commits), and `work()` listens for it on a connection of its own, so a new job starts within milliseconds instead of at the next poll:

```ts
const gw = createGroundwork({ db, tables, secret, jobs: { notify: true } });
await gw.jobs.work({ signal });
```

While it listens, an idle worker also sleeps until the next delayed job, retry or schedule is due, so its poll is only a safety net and defaults to `"30s"` instead of `"1s"`. It listens with postgres-js, Bun SQL or a node-postgres `Pool`; with anything else, or while it reconnects, it polls as before. It's off by default, needs no migration, and `createJobs` takes it as `notify` too. Use a direct connection for the worker: a transaction pooler can't hold a `LISTEN`.
