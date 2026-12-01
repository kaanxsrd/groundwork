---
"@vantedev/groundwork": minor
---

**Counters and leaderboards, in `@vantedev/groundwork/counters` and as `gw.counters`.** A counter adds numbers per subject in hour, day, week or month buckets in a time zone, or in one all-time total. It answers "how much today", "the last 90 days" and "the top 10 this week" with one query each:

```ts
const earned = gw.counters.counter({ name: "economy.earned", period: "day", timezone: "Europe/Istanbul", keep: "100d" });
await earned.add(`guild:${guildId}:user:${userId}`, 250); // returns the day's new total
const board = await earned.top({ prefix: `guild:${guildId}:`, from: weekStart, limit: 10 });
```

`series()` fills empty buckets with 0, for charts. `add()` returns the bucket's new total in the same statement, for caps. `keep` and `prune()` delete old buckets, and `createGroundwork` schedules the prune hourly as `groundwork.counters-prune`. It needs the new `counters` table: export it from your schema and generate its migration.
