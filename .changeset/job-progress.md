---
"@vantedev/groundwork": minor
---

**A job can report its progress.** `context.progress(value)` stores any JSON value, such as `{ done: 40, total: 120 }`, and `jobs.get(id)` and `jobs.list()` return it as `progress`, so a dashboard can show how far a job it started has got. Each call replaces the last, and a retry starts from `null` again.

```ts
gw.jobs.define("roles.rebuild", {
  async run({ guildId }: { guildId: string }, { progress }) {
    await progress({ done: 0, total: 120 });
  },
});
```

**The jobs table has a new nullable column, `progress`.** Run `npx drizzle-kit generate` (or `push`) and apply it. groundwork itself keeps working before you do, so you can deploy first: `get()` and `list()` report `progress: null`, and only `progress()` throws an `invalid_config` error that says to migrate. Your own Drizzle queries on the jobs table, such as `db.select().from(jobs)`, name every column, so they fail until it's applied.
