# Counters and leaderboards

Counters add up numbers per subject in time buckets: messages per user per day, money earned per week, API calls per key per month. They answer "how much today", "the last 90 days as a chart" and "the top 10 this week" with one query each, from a table in your Postgres.

```ts
import { createGroundwork } from "@vantedev/groundwork";

const gw = createGroundwork({ db, tables, secret });

export const earned = gw.counters.counter({
  name: "economy.earned",
  period: "day",
  timezone: "Europe/Istanbul",
  keep: "100d",
});

await earned.add(`guild:${guildId}:user:${userId}`, 250);
const today = await earned.get(`guild:${guildId}:user:${userId}`);
const chart = await earned.series(`guild:${guildId}:user:${userId}`, { from: ninetyDaysAgo });
const board = await earned.top({ prefix: `guild:${guildId}:`, from: weekStart, limit: 10 });
```

Export the `counters` table from your schema (`const { counters } = groundworkTables()`) and generate its migration. On its own: `createCounters({ db, table: counters })` from `@vantedev/groundwork/counters`.

## Defining a counter

| Option | Default | |
| --- | --- | --- |
| `name` | required | Letters, digits and `_ . : / -`, up to 128 characters. Counters with the same name share their rows. |
| `period` | required | `"hour"`, `"day"`, `"week"` (from Monday), `"month"` or `"all"` (one all-time total). |
| `timezone` | `"UTC"` | The IANA zone buckets start in, such as `"Europe/Istanbul"`. A day is a local day, 23 or 25 hours long when the clocks change, and the hour a change repeats is two buckets. Offsets such as `"+03:00"` and abbreviations such as `"CET"` are refused, since Postgres reads them differently from JavaScript; use `"Etc/GMT-3"` for a fixed UTC+3. |
| `keep` | forever | How long to keep a bucket after it ends. `prune()` deletes it then. |

Defining a counter does no I/O, so define them at module scope.

## Methods

| Method | Returns |
| --- | --- |
| `add(subject, amount = 1, { tx, at })` | The bucket's new total, in the same statement that adds, so `if (await dailyLoss.add(id, lost) > cap)` checks a cap without a race. `amount` may be negative. With `tx`, it only counts if your transaction commits. With `at`, it counts in that time's bucket. |
| `consume(subject, { limit, amount = 1, tx })` | Counts `amount` only if the bucket's total stays within `limit`: a [quota](#quotas). Returns `{ allowed, used, limit, remaining, resetsAt }`. |
| `usage(subject, { limit })` | `{ used, limit, remaining, resetsAt }` for the current bucket, without counting anything. |
| `get(subject, { at })` | The current bucket's total, or the bucket `at` falls in. 0 if nothing was added. |
| `series(subject, { from, to })` | One `{ start, value }` per bucket from the one `from` falls in to the one `to` (default now) falls in, oldest first, with 0 for empty buckets: ready for a chart. At most 1,000 buckets. |
| `total(subject, { from, to })` | The sum over those buckets, or over every bucket kept if you give no range. |
| `top({ from, to, prefix, limit })` | Subjects by their sum over the range, highest first, ties by subject. `prefix` keeps subjects that start with it, matched literally. `limit` defaults to 10, at most 1,000. |
| `reset(subject, { tx })` | Deletes the subject's buckets in this counter. Returns how many. |
| `gw.counters.prune()` | Deletes buckets past their `keep`, in batches. With the jobs module set up, `createGroundwork` schedules it hourly as `groundwork.counters-prune` (turn it off with `jobs: { countersPrune: false }`). |

Subjects are stored as you give them, since leaderboards return them, so don't put secrets in them. Up to 500 characters. One with `\u0000` or a lone surrogate is refused. Structure them so a prefix selects a group: `guild:1:user:2` lets `top({ prefix: "guild:1:" })` rank one guild.

Values are `double precision`: whole numbers are exact up to 2^53.

## Quotas

A quota is a counter with a limit: 100 AI generations a month on the free plan, 5 exports a day, 3 invites per team for good. `consume()` adds to the bucket only if the total stays within the limit, in one statement, so uses at the same moment never get past it. A denied use counts nothing.

```ts
const generations = gw.counters.counter({ name: "ai.generations", period: "month", timezone: org.timezone });

const quota = await generations.consume(org.id, { limit: PLANS[org.plan].generations });
if (!quota.allowed) {
  return Response.json({ error: "quota_exceeded", resetsAt: quota.resetsAt }, { status: 429 });
}
try {
  return await generate();
} catch (error) {
  await generations.add(org.id, -1); // the generation failed: give the use back
  throw error;
}
```

- `limit` comes with each call, so it can follow the subject's plan: an upgrade applies at once, to the same bucket.
- `amount` counts a use as more than one, such as the tokens a request used. A use larger than what's left is denied whole.
- `used` is the bucket's total after the use, or as it stands when the use was denied, and `remaining` is `limit - used`, never below 0.
- `resetsAt` is when the bucket ends, in the counter's time zone: midnight for `day`, the 1st for `month`. It's `null` for `period: "all"`.
- With `tx`, the use only counts if your transaction commits, together with what it paid for.

`usage(subject, { limit })` gives the same numbers without counting, for a "42 of 100 used this month" line in a dashboard.

A quota is a fixed allowance per calendar period, per subject you can show. For a limit on how fast a client may call, such as 10 requests a second, use [rate limiting](rate-limiting.md): its windows start at each subject's first request, and it stores subjects only as hashes.

## Recipes

**Daily cap**, such as a casino's loss limit:

```ts
const lost = gw.counters.counter({ name: "casino.lost", period: "day", timezone: "Europe/Istanbul", keep: "7d" });

if ((await lost.add(userId, stake)) > DAILY_LIMIT) {
  await lost.add(userId, -stake); // give it back
  return reply("You've reached today's limit.");
}
```

**A 90-day chart** of money flowing through a guild:

```ts
const flow = gw.counters.counter({ name: "economy.flow", period: "day", keep: "100d" });
await flow.add(`guild:${guildId}:in`, amount);
const points = await flow.series(`guild:${guildId}:in`, { from: new Date(Date.now() - 90 * 86_400_000) });
```

**All-time wins** with a leaderboard:

```ts
const wins = gw.counters.counter({ name: "chatgame.wins", period: "all" });
await wins.add(`guild:${guildId}:${userId}`);
const best = await wins.top({ prefix: `guild:${guildId}:`, limit: 10 });
```

**Monthly API usage** per key, next to `withApiKey`:

```ts
const usage = gw.counters.counter({ name: "api.calls", period: "month", keep: "400d" });
await usage.add(apiKey.id);
```
