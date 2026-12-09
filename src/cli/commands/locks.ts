// `groundwork locks`: who holds which lock, and a way to free one whose holder is stuck.
import { createLocks } from "../../locks/locks.ts";
import type { LockInfo, Locks } from "../../locks/types.ts";
import { type Command, int } from "../args.ts";
import type { Context } from "../context.ts";
import { existingTables, qualifiedName } from "../database.ts";
import { CliError } from "../errors.ts";
import { confirm } from "../prompts.ts";
import { c, relativeTime, symbols, table } from "../terminal.ts";

async function loadLocks(context: Context): Promise<Locks> {
  const connection = await context.connect();
  const { locks } = connection.tables;
  if (!(await existingTables(connection, [locks])).has(locks)) {
    throw new CliError(
      `There's no ${qualifiedName(locks)} table in the database.`,
      "Locks were added in groundwork 1.5: generate and run a migration, then see groundwork doctor.",
    );
  }
  return createLocks({ db: connection.db, table: locks, owner: "groundwork CLI" });
}

function lockTable(rows: readonly LockInfo[]): string[] {
  return table(rows, [
    { header: "NAME", value: (lock) => lock.name, color: (text) => c.lavender(text), max: 40 },
    {
      header: "STATE",
      value: (lock) => (lock.held ? "held" : "free"),
      color: (text, lock) => (lock.held ? c.green(text) : c.dim(text)),
    },
    { header: "OWNER", value: (lock) => lock.owner, max: 36 },
    {
      header: "TOKEN",
      value: (lock) => String(lock.token),
      align: "right",
      color: (text) => c.dim(text),
    },
    { header: "SINCE", value: (lock) => relativeTime(lock.acquiredAt) },
    {
      header: "EXPIRES",
      value: (lock) => (lock.held ? relativeTime(lock.expiresAt) : "—"),
    },
  ]);
}

const locksList: Command = {
  name: "list",
  aliases: ["ls"],
  summary: "List the locks someone holds",
  options: {
    all: { type: "boolean", short: "a", description: "Also locks nobody holds any more" },
    limit: { type: "string", short: "l", value: "n", description: "How many (default 100)" },
  },
  examples: ["groundwork locks", "groundwork locks --all --json"],
  async run(context, args) {
    const locks = await loadLocks(context);
    const all = args.values.all === true;
    const rows = await locks.list({
      ...(all ? {} : { held: true }),
      limit: int(args.values, "limit", 100, 1000),
    });
    context.out(rows, () =>
      rows.length === 0
        ? [c.dim(all ? "No locks yet." : "Nobody holds a lock right now.")]
        : lockTable(rows),
    );
    return undefined;
  },
};

const locksShow: Command = {
  name: "show",
  aliases: ["get"],
  summary: "Show who holds a lock, or held it last",
  usage: "<name>",
  async run(context, args) {
    const name = args.positionals[0];
    if (!name) throw new CliError("Which lock?", "groundwork locks show <name>");
    const lock = await (await loadLocks(context)).get(name);
    if (!lock) throw new CliError(`Nobody has taken the lock ${name} (or it was cleaned up).`);
    context.out(lock, () => lockTable([lock]));
    return undefined;
  },
};

const locksRelease: Command = {
  name: "release",
  aliases: ["free"],
  summary: "Free a lock, whoever holds it",
  description: [
    "For a holder that is stuck but still renewing. A holder that crashed frees the lock by itself",
    "when its lease runs out. The holder only finds out at its next renewal, so it may still be",
    "writing for a moment: fencing tokens guard against that.",
  ].join("\n"),
  usage: "<name>",
  examples: ["groundwork locks release reports.rebuild"],
  async run(context, args) {
    const name = args.positionals[0];
    if (!name) throw new CliError("Which lock?", "groundwork locks release <name>");
    const locks = await loadLocks(context);
    const holder = await locks.get(name);
    if (!holder?.held) {
      throw new CliError(`Nobody holds the lock ${name}.`, "See groundwork locks.");
    }
    if (
      context.canAsk &&
      !(await confirm({
        message: `Free ${name}? ${holder.owner} holds it, and may still be working.`,
        default: false,
      }))
    ) {
      return 1;
    }
    const released = await locks.forceRelease(name);
    if (!released) {
      throw new CliError(`Nobody holds the lock ${name} any more.`, "See groundwork locks.");
    }
    context.out({ name, released, owner: holder.owner, token: holder.token }, () => [
      `${c.green(symbols.ok)} Freed ${c.bold(name)} ${c.dim(`(held by ${holder.owner})`)}`,
    ]);
    return undefined;
  },
};

export const locks: Command = {
  name: "locks",
  group: "Operate",
  summary: "See who holds which lock, and free a stuck one",
  // `groundwork locks --all` lists, as `groundwork locks list --all` does
  options: locksList.options,
  examples: ["groundwork locks", "groundwork locks release reports.rebuild"],
  subcommands: [locksList, locksShow, locksRelease],
  run: (context, args) => (locksList.run as NonNullable<Command["run"]>)(context, args),
};
