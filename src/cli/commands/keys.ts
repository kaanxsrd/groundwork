// `groundwork keys`: lists, creates, revokes, suspends and reinstates API keys. Changes are
// recorded in the audit log, as the app records them, when the project has one.

import { createApiKeys } from "../../api-keys/api-keys.ts";
import { API_KEY_AUDIT_ACTIONS, apiKeyAuditEvent } from "../../api-keys/audit.ts";
import type { ApiKeyRecord, ApiKeyStatus, ApiKeys } from "../../api-keys/types.ts";
import { createAuditLog } from "../../audit/audit-log.ts";
import { type Duration, isDuration } from "../../internal/duration.ts";
import { createRateLimiter } from "../../rate-limit/limiter.ts";
import { type Command, int, list, str, type Values } from "../args.ts";
import type { Context } from "../context.ts";
import { existingTables } from "../database.ts";
import { CliError } from "../errors.ts";
import { confirm, text } from "../prompts.ts";
import { c, print, relativeTime, symbols, table } from "../terminal.ts";

const STATUS_COLOR: Record<ApiKeyStatus, (text: string) => string> = {
  active: c.green,
  suspended: c.yellow,
  expired: c.dim,
  revoked: c.red,
};

const ACTOR = { type: "system", label: "groundwork CLI" } as const;

/** An ApiKeys module for the CLI, which accepts any scope it's asked for. */
export async function loadApiKeys(
  context: Context,
  scopes: readonly string[] = [],
): Promise<ApiKeys<string>> {
  const config = context.config();
  const connection = await context.connect();
  const secret = process.env[config.secret];
  if (secret === undefined || secret === "") {
    throw new CliError(
      `${config.secret} isn't set.`,
      'API keys are hashed with your app\'s secret, so the CLI needs the same one: set it, or point "secret" in groundwork.config.json at its variable.',
    );
  }
  const namespace = config.apiKeys.namespace;
  if (namespace === null) {
    throw new CliError(
      "The CLI doesn't know your keys' namespace.",
      'Set it in groundwork.config.json: "apiKeys": { "namespace": "vnt" }, as in createGroundwork.',
    );
  }
  const { tables } = connection;
  const present = await existingTables(connection, [tables.auditLog, tables.rateLimits]);
  const audit = present.has(tables.auditLog)
    ? createAuditLog({
        db: connection.db,
        table: tables.auditLog,
        actions: [...API_KEY_AUDIT_ACTIONS],
      })
    : null;
  const rateLimiter = present.has(tables.rateLimits)
    ? createRateLimiter({ db: connection.db, table: tables.rateLimits, secret })
    : undefined;
  return createApiKeys({
    db: connection.db,
    table: tables.apiKeys,
    secret,
    namespace,
    // `posts:*` is only allowed when granting, so it declares its resource with a stand-in
    scopes: Object.fromEntries(
      scopes
        .map((scope) => (scope.endsWith(":*") ? `${scope.slice(0, -2)}:cli` : scope))
        .map((scope) => [scope, scope]),
    ),
    ...(rateLimiter ? { rateLimiter } : { defaultRateLimit: null }),
    onEvent: async (event) => {
      if (audit) await audit.record(apiKeyAuditEvent(event), { tx: event.tx });
    },
  });
}

function keyTable(keys: readonly ApiKeyRecord[]): string[] {
  return table(keys, [
    { header: "ID", value: (key) => key.id, color: (text) => c.dim(text) },
    { header: "NAME", value: (key) => key.name, max: 28 },
    { header: "PREFIX", value: (key) => key.prefix, color: (text) => c.lavender(text) },
    {
      header: "STATUS",
      value: (key) => key.status,
      color: (text, key) => STATUS_COLOR[key.status](text),
    },
    { header: "SCOPES", value: (key) => key.scopes.join(", "), max: 40 },
    { header: "OWNER", value: (key) => key.ownerId ?? "—", max: 20 },
    { header: "LAST USED", value: (key) => relativeTime(key.lastUsedAt) },
    { header: "EXPIRES", value: (key) => (key.expiresAt ? relativeTime(key.expiresAt) : "never") },
  ]);
}

const STATUSES: readonly ApiKeyStatus[] = ["active", "suspended", "expired", "revoked"];

const keysList: Command = {
  name: "list",
  aliases: ["ls"],
  summary: "List API keys (never the keys themselves)",
  options: {
    status: {
      type: "string",
      short: "s",
      multiple: true,
      value: "status",
      description: STATUSES.join(", "),
    },
    owner: { type: "string", short: "o", value: "id", description: "Only this owner's keys" },
    limit: { type: "string", short: "l", value: "n", description: "How many (default 50)" },
  },
  async run(context, args) {
    const keys = await loadApiKeys(context);
    const status = list(args.values, "status").flatMap((item) => item.split(","));
    for (const value of status) {
      if (!(STATUSES as readonly string[]).includes(value)) {
        throw new CliError(`--status is one of ${STATUSES.join(", ")}, not "${value}".`);
      }
    }
    const owner = str(args.values, "owner");
    const records = await keys.list({
      ...(status.length > 0 ? { status: status as ApiKeyStatus[] } : {}),
      ...(owner ? { ownerId: owner } : {}),
      limit: int(args.values, "limit", 50, 1000),
    });
    context.out(records, () =>
      records.length === 0 ? [c.dim("No keys match.")] : keyTable(records),
    );
    return undefined;
  },
};

function rateLimitOf(values: Values): { limit: number; window: Duration } | null | undefined {
  const raw = str(values, "rate-limit");
  if (raw === undefined) return undefined;
  if (raw === "none") return null;
  const [limit, window] = raw.split("/");
  if (!limit || !window || !/^\d+$/.test(limit) || !isDuration(window)) {
    throw new CliError(`--rate-limit takes requests/window, such as 60/1m, or none; not "${raw}".`);
  }
  return { limit: Number(limit), window };
}

const keysCreate: Command = {
  name: "create",
  aliases: ["new"],
  summary: "Create a key and print it once",
  usage: "[name]",
  options: {
    scope: {
      type: "string",
      multiple: true,
      value: "scope",
      description: "A scope it grants (repeat, or comma-separate)",
    },
    owner: {
      type: "string",
      short: "o",
      value: "id",
      description: "Who it belongs to, in your app",
    },
    expires: { type: "string", value: "duration", description: "Expires after 30d, 1y…" },
    "rate-limit": {
      type: "string",
      value: "n/window",
      description: "Per-key limit such as 600/1m, or none (default: 60/1m)",
    },
    description: { type: "string", value: "text", description: "What it's for" },
  },
  examples: [
    'groundwork keys create "CI deploys" --scope posts:read,posts:write --expires 90d',
    "groundwork keys create zapier --owner org_42 --rate-limit 600/1m --json",
  ],
  async run(context, args) {
    let name = args.positionals[0];
    let scopes = list(args.values, "scope")
      .flatMap((item) => item.split(","))
      .map((item) => item.trim())
      .filter(Boolean);
    if (name === undefined && context.canAsk) {
      name = await text({
        message: "Name it",
        validate: (input) => (input.trim() ? null : "It needs a name."),
      });
    }
    if (scopes.length === 0 && context.canAsk) {
      scopes = (
        await text({ message: "Scopes, comma-separated", placeholder: "posts:read, posts:write" })
      )
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    }
    if (!name)
      throw new CliError(
        "What's the key called?",
        'groundwork keys create "<name>" --scope <scope>',
      );
    if (scopes.length === 0)
      throw new CliError(
        "A key needs at least one scope.",
        "Pass --scope posts:read (repeat for more).",
      );
    const expires = str(args.values, "expires");
    if (expires !== undefined && !isDuration(expires))
      throw new CliError(`--expires takes a duration such as 90d, not "${expires}".`);
    const rateLimit = rateLimitOf(args.values);
    const owner = str(args.values, "owner");
    const description = str(args.values, "description");
    const keys = await loadApiKeys(context, scopes);
    const { key, record } = await keys.create(
      {
        name,
        scopes,
        ...(owner ? { ownerId: owner } : {}),
        ...(description ? { description } : {}),
        ...(expires ? { expiresIn: expires } : {}),
        ...(rateLimit !== undefined ? { rateLimit } : {}),
      },
      { actor: ACTOR },
    );
    context.out({ key, record }, () => [
      `${c.green(symbols.ok)} Created ${c.bold(record.name)} ${c.dim(record.id)}`,
      "",
      `  ${c.bold(c.lavender(key))}`,
      "",
      c.yellow(`${symbols.warn} Copy it now: it's stored hashed, so it can't be shown again.`),
    ]);
    return undefined;
  },
};

async function change(
  context: Context,
  id: string | undefined,
  verb: string,
  action: (keys: ApiKeys<string>, id: string) => Promise<ApiKeyRecord | null>,
): Promise<undefined> {
  if (!id) throw new CliError("Which key?", `groundwork keys ${verb} <id>`);
  const keys = await loadApiKeys(context);
  const record = await action(keys, id);
  if (!record) throw new CliError(`There's no key ${id}.`, "See groundwork keys list.");
  context.out(record, () => [
    `${c.green(symbols.ok)} ${record.name} ${c.dim(record.prefix)} is ${STATUS_COLOR[record.status](record.status)}`,
  ]);
  return undefined;
}

const keysRevoke: Command = {
  name: "revoke",
  summary: "Revoke a key for good",
  usage: "<id>",
  options: { reason: { type: "string", value: "text", description: "Why, for the audit log" } },
  async run(context, args) {
    const id = args.positionals[0];
    if (
      id &&
      context.canAsk &&
      !(await confirm({
        message: `Revoke ${id}? It stops working at once, for good.`,
        default: false,
      }))
    ) {
      return 1;
    }
    const reason = str(args.values, "reason");
    return change(context, id, "revoke", (keys, keyId) =>
      keys.revoke(keyId, { actor: ACTOR, ...(reason ? { reason } : {}) }),
    );
  },
};

const keysSuspend: Command = {
  name: "suspend",
  summary: "Block a key for a while",
  usage: "<id>",
  options: {
    for: { type: "string", value: "duration", description: "How long (default 1h)" },
    reason: { type: "string", value: "text", description: "Why, for the audit log" },
  },
  async run(context, args) {
    const length = str(args.values, "for") ?? "1h";
    if (!isDuration(length))
      throw new CliError(`--for takes a duration such as 1h, not "${length}".`);
    const reason = str(args.values, "reason");
    return change(context, args.positionals[0], "suspend", (keys, id) =>
      keys.suspend(id, { for: length, actor: ACTOR, ...(reason ? { reason } : {}) }),
    );
  },
};

const keysReinstate: Command = {
  name: "reinstate",
  summary: "Lift a suspension early",
  usage: "<id>",
  async run(context, args) {
    return change(context, args.positionals[0], "reinstate", (keys, id) =>
      keys.reinstate(id, { actor: ACTOR }),
    );
  },
};

export const keys: Command = {
  name: "keys",
  aliases: ["k"],
  group: "Operate",
  summary: "List, create, revoke and suspend API keys",
  description: [
    "Needs your app's secret and the keys' namespace, as createGroundwork has them: the secret from",
    'the variable "secret" names (GROUNDWORK_SECRET), the namespace from apiKeys.namespace.',
  ].join("\n"),
  subcommands: [keysList, keysCreate, keysRevoke, keysSuspend, keysReinstate],
  run: (context, args) => (keysList.run as NonNullable<Command["run"]>)(context, args),
};

/** `groundwork secret`: a new random secret for GROUNDWORK_SECRET or CRON_SECRET. */
export const secret: Command = {
  name: "secret",
  group: "Project",
  summary: "Print a new random secret",
  options: {
    bytes: { type: "string", value: "n", description: "How many random bytes (default 32)" },
  },
  async run(context, args) {
    const { randomBytes } = await import("node:crypto");
    const value = randomBytes(int(args.values, "bytes", 32, 1024)).toString("base64");
    if (context.json) print(JSON.stringify({ secret: value }));
    else print(value);
    return undefined;
  },
};
