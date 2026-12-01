# Burst detection

A burst detector trips when enough different members hit a scope within a window: ten accounts joining a guild within ten seconds, twenty users pinging one role within a minute, fifty sign-ups from one network within an hour. It tells exactly one caller that it tripped, even across processes, so one alert goes out, and it stays tripped while the burst goes on.

```ts
export const joins = gw.bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });

client.on("guildMemberAdd", async (member) => {
  const raid = await joins.hit(member.guild.id, member.id);
  if (raid.trippedNow) await alertModerators(member.guild, raid.members);
  if (raid.tripped) await member.timeout(10 * 60_000, "Raid protection");
});
```

Export the `bursts` table from your schema (`const { bursts } = groundworkTables()`) and generate its migration. On its own: `createBursts({ db, table: bursts })` from `@vantedev/groundwork/bursts`.

Rate limiting and burst detection answer different questions. A rate limit asks whether one subject is doing too much (one user sending 30 messages). A burst detector asks whether too many different members are doing something at once (30 users joining), which no per-user limit sees.

## Defining a detector

| Option | Default | |
| --- | --- | --- |
| `name` | required | Letters, digits and `_ . : / -`, up to 128 characters. Detectors with the same name share their state. |
| `threshold` | required | How many different members within `window` trip it. 2 to 100,000. |
| `window` | required | How recent a member's last hit must be to count, such as `"10s"`. |
| `hold` | `window` | How long it stays tripped after the last hit that kept the count at the threshold, such as `"5m"`. |
| `maxMembers` | 100 | How many members a tripped detector returns, newest first. Up to 1,000. |

Defining a detector does no I/O, so define them at module scope.

## Methods

`hit(scope, member)` records that `member` hit `scope` now and returns the scope's state after it:

| Field | |
| --- | --- |
| `count` | Different members whose last hit is within the window. The same member hitting again doesn't add to it. |
| `tripped` | Whether the detector is tripped for the scope. |
| `trippedNow` | Whether this hit tripped it. Exactly one hit per trip gets `true`. |
| `until` | When the tripped state ends unless the burst goes on, or `null`. |
| `members` | While tripped, the window's members, newest first, up to `maxMembers`: the accounts to look at. Empty otherwise. |

`status(scope)` returns the same state without a hit. `reset(scope)` forgets the scope's hits and ends its tripped state, for a moderator's "the raid is over" button. `gw.bursts.cleanup()` deletes hits past their window and trips past their hold; with the jobs module set up, `createGroundwork` schedules it hourly as `groundwork.bursts-cleanup` (turn it off with `jobs: { burstsCleanup: false }`).

Scopes and members are up to 500 characters each, stored as you give them since a tripped detector returns its members. One containing `\u0000` or a lone surrogate is refused.

## How it counts

Each hit is two statements, sometimes three: one records the member's hit and commits, one counts the window, and, at the threshold, one trips the detector or extends its hold while holding the trip's row lock. Since every hit is committed before it counts, of hits made at the same moment the last to commit counts all the others, so a burst can't slip under the threshold because its hits raced. The row lock makes `trippedNow` true for exactly one of them.

`hit` takes no `tx`: its first statement must commit before it counts for the detector to see concurrent hits.

## Recipes

**Raid mode** that locks a guild down while it lasts:

```ts
const endRaid = gw.jobs.define("raid.end", {
  async run({ guildId }: { guildId: string }) {
    const raid = await joins.status(guildId);
    // A raid that went on has a later `until`: check again then.
    if (raid.tripped) return endRaid.enqueue({ guildId }, { runAt: raid.until ?? undefined });
    await restoreVerificationLevel(guildId);
  },
});

const raid = await joins.hit(guild.id, member.id);
if (raid.trippedNow) {
  await guild.setVerificationLevel(GuildVerificationLevel.VeryHigh);
  await log(guild, `Raid: ${raid.count} joins. Raid mode until ${raid.until?.toISOString()}.`);
  await endRaid.enqueue({ guildId: guild.id }, { runAt: raid.until ?? undefined });
}
```

**Mass mentions** across users:

```ts
const pings = gw.bursts.detector({ name: "spam.role-pings", threshold: 5, window: "30s", hold: "10m" });
if (message.mentions.roles.size > 0) {
  const burst = await pings.hit(`${message.guildId}:${message.channelId}`, message.author.id);
  if (burst.tripped) await message.delete();
}
```

**Sign-ups from one network** in a web app:

```ts
const signups = gw.bursts.detector({ name: "auth.signups", threshold: 20, window: "1h", hold: "6h" });
const burst = await signups.hit(ipPrefix(getClientIp(request)), email);
if (burst.tripped) requireCaptcha();
```
