---
"@vantedev/groundwork": minor
---

**Burst detection, in `@vantedev/groundwork/bursts` and as `gw.bursts`.** A detector trips when enough different members hit a scope within a window, such as a raid of joins, and stays tripped for `hold` while the burst goes on:

```ts
const joins = gw.bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });
const raid = await joins.hit(guildId, memberId);
if (raid.trippedNow) await alertModerators(guildId, raid.members);
if (raid.tripped) await quarantine(memberId);
```

Exactly one hit per trip gets `trippedNow`, even across processes, and hits made at the same moment can't slip under the threshold. `status()`, `reset()` and `cleanup()` complete it, and `createGroundwork` schedules the cleanup hourly as `groundwork.bursts-cleanup`. It needs the new `bursts` table: export it from your schema and generate its migration.
