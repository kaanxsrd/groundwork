---
"@vantedev/groundwork": minor
---

**Schedules can run on cron slots in a time zone.**

```ts
gw.jobs.schedule("staff.report", { cron: "0 0 * * 1", timezone: "Europe/Istanbul" }, ({ scheduledAt }) => postWeeklyReport(scheduledAt));
```

Five fields with ranges, lists, steps and names, or `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly`. `timezone` is an IANA name and defaults to `"UTC"`. Like `{ every }` schedules, a slot is claimed once across all instances and runs as a job with retries. A slot never runs before its time, and the first run is the next slot, not the moment the schedule is defined. A slot missed while nothing was running runs once when a worker is back, with `scheduledAt` the missed slot. Daylight saving is handled: a skipped local time is skipped, and a repeated one runs once. No dependency was added, and no migration is needed.

`health()`'s schedules have `cron` and `timezone` (`null` for `every` schedules), and for a cron schedule `every` is the longest gap between two runs.
