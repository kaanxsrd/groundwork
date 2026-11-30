---
"@vantedev/groundwork": minor
---

A job handle can cancel a pending job by its dedupe key, so code that enqueued it doesn't have to keep its id. With `tx`, the cancel only takes effect if your transaction commits:

```ts
await unban.enqueue({ guildId, userId }, { dedupeKey: `unban:${guildId}:${userId}`, delay: "7d" });
// The ban is lifted early:
await unban.cancel({ dedupeKey: `unban:${guildId}:${userId}` });
```

It returns whether there was such a job. A job that's already running isn't cancelled.
