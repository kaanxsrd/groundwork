---
"@vantedev/groundwork": minor
---

**Settings per scope, in `@vantedev/groundwork/settings` and as `gw.settings`.** Define a namespace with defaults and a Standard Schema, then read and patch the settings of a guild, a user or a team:

```ts
const guildSettings = gw.settings.define("guild", { schema: GuildSettings, defaults: { prefix: "!", modRoles: [] }, cache: "30s" });
await guildSettings.patch(guildId, { prefix: "?" }, { actor: { type: "user", id: userId } });
const { prefix } = await guildSettings.get(guildId);
```

Patches deep-merge (arrays are replaced, `null` brings back the default), the result is checked against the schema before it's stored, and concurrent changes to one scope are retried rather than lost. `version` rejects a stale form save with `conflict`. `onChange` sees every change with its before and after, and `createGroundwork` records them in the audit log once `audit.actions` includes `"settings.update"`. It needs the new `settings` table: export it from your schema and generate its migration.
