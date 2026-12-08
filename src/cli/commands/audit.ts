// `groundwork audit`: reads the audit log, and follows it as entries come in.
import { sql } from "drizzle-orm";
import type { AuditEntry, AuditQuery } from "../../audit/types.ts";
import { isDuration, parseDuration } from "../../internal/duration.ts";
import { type Command, int, list, str, type Values } from "../args.ts";
import { CliError } from "../errors.ts";
import { c, print, symbols, table } from "../terminal.ts";

const time = (date: Date) => {
  const today = new Date().toDateString() === date.toDateString();
  return today ? date.toLocaleTimeString() : date.toLocaleString();
};

export const actorOf = (entry: AuditEntry) =>
  entry.actor.label ??
  (entry.actor.id === null ? entry.actor.type : `${entry.actor.type}:${entry.actor.id}`);

export const entityOf = (entry: AuditEntry) =>
  entry.entity
    ? `${entry.entity.type}${entry.entity.id === null ? "" : `:${entry.entity.id}`}`
    : "";

export function auditTable(entries: readonly AuditEntry[]): string[] {
  return table(entries, [
    {
      header: "ID",
      value: (entry) => String(entry.id),
      align: "right",
      color: (text) => c.dim(text),
    },
    { header: "WHEN", value: (entry) => time(entry.occurredAt), color: (text) => c.dim(text) },
    { header: "ACTOR", value: actorOf, max: 28 },
    {
      header: "ACTION",
      value: (entry) => entry.action,
      color: (text) => c.lavender(text),
      max: 32,
    },
    { header: "ENTITY", value: entityOf, max: 28 },
    { header: "SUMMARY", value: (entry) => entry.summary ?? "", max: 60 },
  ]);
}

/** One entry on one line, for --follow. */
function entryLine(entry: AuditEntry): string {
  return [
    c.dim(time(entry.occurredAt)),
    actorOf(entry),
    c.lavender(entry.action),
    entityOf(entry),
    entry.summary ? c.dim(entry.summary) : "",
  ]
    .filter(Boolean)
    .join("  ");
}

/** "type:id" into its parts. */
function pair(raw: string | undefined, flag: string): { type: string; id?: string } | undefined {
  if (raw === undefined) return undefined;
  const at = raw.indexOf(":");
  if (at === 0) throw new CliError(`--${flag} takes type or type:id, such as user:42.`);
  return at === -1 ? { type: raw } : { type: raw.slice(0, at), id: raw.slice(at + 1) };
}

function filters(values: Values): AuditQuery {
  const since = str(values, "since");
  if (since !== undefined && !isDuration(since)) {
    throw new CliError(`--since takes a duration such as 30m or 7d, not "${since}".`);
  }
  const actor = pair(str(values, "actor"), "actor");
  const entity = pair(str(values, "entity"), "entity");
  const actions = list(values, "action").flatMap((item) => item.split(","));
  const search = str(values, "search");
  const requestId = str(values, "request");
  return {
    ...(actions.length > 0 ? { action: actions } : {}),
    ...(actor
      ? { actorType: actor.type, ...(actor.id !== undefined ? { actorId: actor.id } : {}) }
      : {}),
    ...(entity
      ? { entity: { type: entity.type, ...(entity.id !== undefined ? { id: entity.id } : {}) } }
      : {}),
    ...(search ? { search } : {}),
    ...(requestId ? { requestId } : {}),
    ...(since ? { from: new Date(Date.now() - parseDuration(since)) } : {}),
  };
}

export const audit: Command = {
  name: "audit",
  aliases: ["log"],
  group: "Operate",
  summary: "Read the audit log, or follow it live",
  options: {
    action: {
      type: "string",
      short: "a",
      multiple: true,
      value: "action",
      description: "Only these actions (repeat, or comma-separate)",
    },
    actor: {
      type: "string",
      value: "type[:id]",
      description: "Only this actor, such as user:42 or system",
    },
    entity: {
      type: "string",
      short: "e",
      value: "type[:id]",
      description: "Only this entity, such as invoice:inv_1",
    },
    search: {
      type: "string",
      short: "q",
      value: "text",
      description: "Search summaries, entity ids and actor labels",
    },
    request: { type: "string", value: "id", description: "Only this request id" },
    since: { type: "string", value: "duration", description: "In the last 1h, 7d…" },
    limit: { type: "string", short: "l", value: "n", description: "How many (default 30)" },
    follow: { type: "boolean", short: "f", description: "Keep printing new entries until Ctrl+C" },
  },
  examples: [
    "groundwork audit",
    "groundwork audit --follow",
    "groundwork audit --actor user:42 --since 7d",
    "groundwork audit -a api_key.create,api_key.revoke --json",
  ],
  async run(context, args) {
    const log = await context.audit();
    const query = filters(args.values);
    const limit = int(args.values, "limit", 30, 1000);
    const page = await log.query({ ...query, limit });
    const entries = [...page.entries].reverse();
    if (args.values.follow !== true) {
      context.out(page.entries, () =>
        entries.length === 0 ? [c.dim("No entries match.")] : auditTable(entries),
      );
      return undefined;
    }
    const connection = await context.connect();
    const idColumn = connection.tables.auditLog.id;
    let last = entries.at(-1)?.id ?? 0;
    if (!context.json) {
      for (const entry of entries) print(entryLine(entry));
      print(c.dim(`${symbols.info} Following new entries. Ctrl+C stops.`));
    } else for (const entry of entries) print(JSON.stringify(entry));
    const stop = new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
    let stopped = false;
    void stop.then(() => {
      stopped = true;
    });
    while (!stopped) {
      await Promise.race([stop, new Promise((resolve) => setTimeout(resolve, 1_500))]);
      if (stopped) break;
      const next = await log.query({
        ...query,
        order: "asc",
        limit: 200,
        where: sql`${idColumn} > ${last}`,
      });
      for (const entry of next.entries) {
        print(context.json ? JSON.stringify(entry) : entryLine(entry));
        last = Math.max(last, entry.id);
      }
    }
    return undefined;
  },
};
