# Bots and long-running backends

groundwork isn't only for Next.js. Everything except `@vantedev/groundwork/next` works in any Node or Bun process: a Discord bot, a worker, an API on `Bun.serve`. This page shows the patterns a bot usually builds by hand, and what each becomes.

## Setup on Bun

```ts
// db.ts
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import * as schema from "./schema"; // exports groundwork's tables next to yours

export const db = drizzle({ client: new SQL({ url: process.env.DATABASE_URL, max: 10 }), schema });

// groundwork.ts
import { createGroundwork } from "@vantedev/groundwork";
import * as tables from "./schema";

export const gw = createGroundwork({
  db,
  tables,
  secret: () => process.env.GROUNDWORK_SECRET ?? "",
  audit: { actions: ["member.ban", "member.unban", "settings.update", "settings.reset"], entityTypes: ["member", "guild", "settings"] },
  apiKeys: { namespace: "bot", scopes: { "giveaways:write": "Start giveaways", "settings:write": "Change settings" } },
});
```

- `Bun.SQL` (`drizzle-orm/bun-sql`), postgres-js and pg are all tested in CI. groundwork needs `drizzle-orm` 0.45.
- `drizzle-kit push` works as well as migrations: push again after upgrading groundwork.
- With Redis already running, counters can live there: [Bun's `RedisClient` takes a one-line adapter](rate-limiting.md#stores).
- Every process that uses groundwork shares the same tables, so state survives restarts and is the same for every bot.

## Command cooldowns

An in-memory `Map` of cooldowns is lost on restart and isn't shared between processes. A rule per command is neither:

```ts
async function onCooldown(command: Command, userId: string): Promise<Date | null> {
  // Defining a rule does no I/O, so one per command per call is fine.
  const rule = gw.rateLimit.rule({ name: `command:${command.name}`, limit: 1, window: `${command.cooldown}s` });
  const result = await rule.check(userId);
  return result.allowed ? null : result.resetAt;
}

const until = await onCooldown(command, interaction.user.id);
if (until) return interaction.reply(`Try again <t:${Math.ceil(until.getTime() / 1000)}:R>.`);
```

`limit` above 1 allows bursts: `{ limit: 3, window: "1m" }` is three uses a minute. `check(subject, { cost: 0 })` reads the state without using anything.

## Strikes, escalation and caps

"A second strike within 30 minutes mutes":

```ts
const strikes = gw.rateLimit.rule({ name: "chat:strikes", limit: 2, window: "30m" });

const strike = await strikes.check(`${guildId}:${userId}`);
if (strike.remaining === 0 || !strike.allowed) await mute(member, "Repeated spam");
```

"At most 3 channel deletions a day per moderator, and say when it resets":

```ts
const deletions = gw.rateLimit.rule({ name: "antinuke:channel-delete", limit: 3, window: "24h" });

const result = await deletions.check(`${guildId}:${executorId}`);
if (!result.allowed) await quarantine(executorId, `Limit reached; resets <t:${Math.floor(result.resetAt.getTime() / 1000)}:R>`);
```

Each check is one atomic statement, so two events at once can't both slip under the limit. Unlike `INCR` followed by `EXPIRE`, a crash between them can't leave a counter that never expires.

## Once per period

A rule with `limit: 1` is a claim that only one process wins, and `reset` gives it back if the work fails:

```ts
const daily = gw.rateLimit.rule({ name: "staff:daily", limit: 1, window: "2d" });

const slot = `${guildId}:${dayKey}`;
if (!(await daily.check(slot)).allowed) return; // already done today
try {
  await postDailySummary(guildId);
} catch (error) {
  await daily.reset(slot); // let the next run try again
  throw error;
}
```

For something that should happen at a set local time, a [cron schedule](#scheduled-tasks-in-your-time-zone) is simpler: it's claimed once, retried, and caught up after downtime.

## Scheduled tasks in your time zone

```ts
gw.jobs.schedule("staff.report", { cron: "0 0 * * 1", timezone: "Europe/Istanbul" }, async ({ scheduledAt }) => {
  await postWeeklyReport(weekEnding(scheduledAt));
});
gw.jobs.schedule("punishments.expire", { every: "1m" }, () => expirePunishments());
```

Unlike `Bun.cron` or `setInterval`:

- **It runs once across every process,** even if several define it.
- **A slot missed while the bot was down still runs** when it's back, once, with `scheduledAt` the slot it missed.
- **A failed run is retried,** 3 times by default, and `gw.jobs.health()` shows its last success, failure and error.

`timezone` defaults to UTC, not the server's zone. A process only runs the job types it defines, so define each schedule in the app that holds the client it needs. Run a worker in that process:

```ts
const stop = new AbortController();
client.once("ready", () => void gw.jobs.work({ concurrency: 4, signal: stop.signal }));
process.on("SIGTERM", () => stop.abort()); // running jobs finish first
```

## Temp bans, mutes, reminders and giveaways

A delayed job is stored in Postgres, survives restarts, and is retried if it fails. A `setTimeout` or a minute poll over your own table gives you none of that.

```ts
export const unban = gw.jobs.define("moderation.unban", {
  async run({ guildId, userId }: { guildId: string; userId: string }) {
    await guild(guildId).bans.remove(userId, "Temporary ban ended");
  },
});

const key = `unban:${guildId}:${userId}`;
await db.transaction(async (tx) => {
  await tx.insert(punishments).values(punishment);
  await unban.enqueue({ guildId, userId }, { delay: "7d", dedupeKey: key, tx });
});

await unban.cancel({ dedupeKey: key }); // lifted early
await unban.enqueue({ guildId, userId }, { delay: "14d", dedupeKey: key, replace: true }); // extended
```

The job exists only if the transaction commits. A `dedupeKey` keeps one pending unban per member, and `replace: true` moves it.

A reminder is the same, with `runAt: remindAt`. A delivery that fails (a DM blocked for a moment) is tried again, rather than lost.

## Debouncing

"Wait until role changes stop for 10 seconds, then sync once":

```ts
await staffSync.enqueue({ guildId }, { dedupeKey: `staff-sync:${guildId}`, delay: "10s", replace: true });
```

Each call pushes the pending job back and takes the latest payload. It works across processes and restarts.

## Duplicate events and interactions

Discord can deliver a gateway event twice, and a user can double-click a button. Run the handler through idempotency with the event's id:

```ts
const result = await gw.idempotency.run({ scope: "audit-log-entry", key: entry.id }, () => handleAuditEntry(entry));
if (!result.ok) return; // the same entry is being handled right now
```

The second delivery gets the first one's stored result instead of running again. Keys are kept for 24 hours by default.

## Moderation cases and dashboard changes

Record who did what in the same transaction as the change:

```ts
await db.transaction(async (tx) => {
  const ban = await createBan(tx, { guildId, userId, reason, moderatorId });
  await gw.audit.record(
    {
      actor: { type: "user", id: moderatorId },
      action: "member.ban",
      entity: { type: "member", id: userId },
      metadata: { guildId, reason, until: ban.until },
    },
    { tx },
  );
});

const cases = await gw.audit.query({ entity: { type: "member", id: userId }, limit: 50 });
```

Changes made through [`gw.settings`](#guild-settings) are recorded for you, with the fields that changed, since the setup above declares `settings.update` and `settings.reset`. Pass `{ actor, tx }` to `patch`, and read a guild's history with `gw.audit.query({ entity: { type: "settings", id: `guild:${guildId}` } })`.

Secrets in `changes` and `metadata` are redacted before they're stored.

## Guild settings

A settings table per feature, or one JSON column patched by hand, ends up with defaults copied into every row, no validation and no record of who changed what. [Settings](settings.md) keep only what a guild changed, merge patches, check the result against a schema, and record each change in the audit log:

```ts
export const guildSettings = gw.settings.define("guild", {
  schema: GuildSettings, // zod, valibot, arktype…
  defaults: { prefix: "!", modRoles: [], welcome: { enabled: false, channel: null } },
  cache: "30s",
});

const { prefix } = await guildSettings.get(message.guildId); // cached: no query per message
await guildSettings.patch(guildId, { welcome: { enabled: true, channel } }, { actor: { type: "user", id: userId } });
```

With several processes, have `settings.onChange` publish the scope over Redis, and call `guildSettings.invalidate(scope)` when it arrives.

## Activity, economy and leaderboards

Redis sorted sets per day, or a `messages_today` column reset at midnight, lose history and reset at UTC midnight. A [counter](counters.md) keeps a bucket per local day (or hour, week, month) and answers charts and leaderboards from it:

```ts
const messages = gw.counters.counter({ name: "activity.messages", period: "day", timezone: "Europe/Istanbul", keep: "100d" });

await messages.add(`${guildId}:${userId}`);
const week = await messages.top({ prefix: `${guildId}:`, from: weekStart, limit: 10 });
const chart = await messages.series(`${guildId}:${userId}`, { from: thirtyDaysAgo }); // zeros included
```

`add()` returns the bucket's new total, so a daily cap is one call: `if ((await lost.add(userId, stake)) > LIMIT)`.

## Raids

A per-user rate limit can't see a raid: every account joins once. A [burst detector](bursts.md) counts different members per guild, and tells exactly one event handler that it tripped:

```ts
const joins = gw.bursts.detector({ name: "raid.joins", threshold: 10, window: "10s", hold: "5m" });

const raid = await joins.hit(member.guild.id, member.id);
if (raid.trippedNow) await alertModerators(member.guild, raid.members); // once, even with shards
if (raid.tripped) await member.timeout(10 * 60_000, "Raid protection");
```

## Webhooks to your users' servers

For "tell my server when a giveaway ends", [webhooks](webhooks.md) are queued with the change that causes them, signed the Standard Webhooks way, and retried for a day. Add `webhooks` to `createGroundwork`, with a `resolve` that reads the endpoint from your table:

```ts
export const gw = createGroundwork({
  // …as above
  webhooks: { resolve: (id) => findWebhookEndpoint(id), onFailure: disableEndpointIfGone },
});

await gw.webhooks.send(guild.webhookEndpointId, { type: "giveaway.ended", data: { giveawayId, winners } }, { tx });
```

If guild owners enter these URLs themselves, read [Endpoints your users enter](webhooks.md#endpoints-your-users-enter) first: a URL can point into your own network, and the check that stops it on Node doesn't work on Bun.

## API keys for the bot's API

One shared token can't be scoped, rotated or rate-limited per client. [API keys](api-keys.md) can: create a key per dashboard or integration with only the scopes it needs, rotate with a grace period, and give each its own rate limit. The [HTTP helpers](http.md) wrap `Bun.serve` routes, and their page has a [tRPC middleware](http.md#trpc).

## Jobs the dashboard starts and watches

```ts
export const autocreateRoles = gw.jobs.define("roles.autocreate", {
  async run({ guildId }: { guildId: string }, { progress }) {
    const roles = plannedRoles(guildId);
    for (const [index, role] of roles.entries()) {
      await createRole(guildId, role);
      await progress({ done: index + 1, total: roles.length });
    }
    return { created: roles.length };
  },
});

// In the API: start it, then poll.
const { id } = await autocreateRoles.enqueue({ guildId });
const job = await gw.jobs.get(id); // { status, progress: { done, total }, result, lastError }
```

The job is stored, so a request isn't lost if the bot is restarting. It's retried if it fails, and its status, progress and result stay readable after it finishes.
