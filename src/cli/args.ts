// Commands, their options and their help. A command is found from the words at the start of the
// arguments (`jobs retry 42`), then its options and the global ones are parsed strictly, so a
// mistyped flag is an error rather than ignored.
import { parseArgs } from "node:util";
import type { Context } from "./context.ts";
import { CliError } from "./errors.ts";
import { c, pad } from "./terminal.ts";

export interface OptionSpec {
  readonly type: "string" | "boolean";
  readonly short?: string | undefined;
  readonly multiple?: boolean | undefined;
  readonly description: string;
  /** Shown in help: `--status <status>`. */
  readonly value?: string | undefined;
}

export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

export interface Parsed {
  readonly positionals: readonly string[];
  readonly values: Values;
}

export interface Command {
  readonly name: string;
  readonly aliases?: readonly string[] | undefined;
  readonly summary: string;
  /** After the command's name: `<id>`, `[template] [name]`. */
  readonly usage?: string | undefined;
  readonly description?: string | undefined;
  readonly options?: Readonly<Record<string, OptionSpec>> | undefined;
  readonly examples?: readonly string[] | undefined;
  readonly subcommands?: readonly Command[] | undefined;
  /** For grouping in the root help. */
  readonly group?: string | undefined;
  /** Runs it. Returns the exit code, or nothing for 0. */
  readonly run?: ((context: Context, args: Parsed) => Promise<number | undefined>) | undefined;
}

export const GLOBAL_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  cwd: { type: "string", short: "C", value: "dir", description: "Run as if started in <dir>" },
  config: { type: "string", value: "file", description: "Use this groundwork.config.json" },
  json: { type: "boolean", description: "Print JSON, for scripts" },
  "no-color": { type: "boolean", description: "Plain text, without colors" },
  yes: { type: "boolean", short: "y", description: "Take the defaults instead of asking" },
  help: { type: "boolean", short: "h", description: "Show help" },
  version: { type: "boolean", short: "v", description: "Show the version" },
};

const TAKES_VALUE = new Set(
  Object.entries(GLOBAL_OPTIONS).flatMap(([name, spec]) =>
    spec.type === "string" ? [`--${name}`, ...(spec.short ? [`-${spec.short}`] : [])] : [],
  ),
);

const matches = (command: Command, word: string) =>
  command.name === word || (command.aliases ?? []).includes(word);

/** The command the arguments name, the path to it, and the arguments left for it. */
export function resolve(
  root: Command,
  argv: readonly string[],
): { command: Command; path: Command[]; rest: string[] } {
  const path: Command[] = [root];
  const rest: string[] = [];
  let current = root;
  let searching = true;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--") {
      rest.push(...argv.slice(index));
      break;
    }
    if (token.startsWith("-")) {
      rest.push(token);
      if (TAKES_VALUE.has(token) && index + 1 < argv.length) rest.push(argv[++index] ?? "");
      continue;
    }
    const next = searching ? current.subcommands?.find((sub) => matches(sub, token)) : undefined;
    if (next) {
      current = next;
      path.push(next);
    } else {
      searching = false;
      rest.push(token);
    }
  }
  return { command: current, path, rest };
}

function toParseArgsOptions(options: Readonly<Record<string, OptionSpec>>) {
  const result: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> =
    {};
  for (const [name, spec] of Object.entries(options)) {
    result[name] = {
      type: spec.type,
      ...(spec.short ? { short: spec.short } : {}),
      ...(spec.multiple ? { multiple: true } : {}),
    };
  }
  return result;
}

/** Parses the arguments for `command`: its options plus the global ones. */
export function parse(command: Command, path: readonly Command[], args: readonly string[]): Parsed {
  const options = { ...GLOBAL_OPTIONS, ...(command.options ?? {}) };
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: toParseArgsOptions(options),
      allowPositionals: true,
      strict: true,
    });
    return { values: values as Values, positionals };
  } catch (error) {
    const message = (error as Error).message.replace(/\. To specify a positional.*$/s, ".");
    throw new CliError(message, `See: ${commandLine(path)} --help`);
  }
}

export function commandLine(path: readonly Command[]): string {
  return path.map((command) => command.name).join(" ");
}

function optionLines(options: Readonly<Record<string, OptionSpec>>): string[] {
  const rows = Object.entries(options).map(([name, spec]) => {
    const flag = `${spec.short ? `-${spec.short}, ` : "    "}--${name}${spec.type === "string" ? ` <${spec.value ?? "value"}>` : ""}`;
    return [flag, spec.description] as const;
  });
  const width = Math.max(...rows.map(([flag]) => flag.length));
  return rows.map(([flag, description]) => `  ${c.lavender(pad(flag, width))}  ${description}`);
}

/** The help for a command, or for the CLI when `command` is the root. */
export function help(path: readonly Command[], version: string): string[] {
  const command = path.at(-1) as Command;
  const isRoot = path.length === 1;
  const lines: string[] = [];
  if (isRoot) {
    lines.push(
      `${c.bold(c.indigo("groundwork"))} ${c.dim(version)}  ${c.dim("Generators, ops and a dashboard for groundwork projects")}`,
      "",
      `${c.bold("Usage")}  groundwork <command> [options]`,
      `        groundwork            ${c.dim("with no command: pick one from a menu")}`,
    );
    const groups = new Map<string, Command[]>();
    for (const sub of command.subcommands ?? []) {
      const group = sub.group ?? "Commands";
      groups.set(group, [...(groups.get(group) ?? []), sub]);
    }
    const width = Math.max(
      ...(command.subcommands ?? []).map((sub) => `${sub.name} ${sub.usage ?? ""}`.length),
    );
    for (const [group, commands] of groups) {
      lines.push("", c.bold(group));
      for (const sub of commands) {
        const usage = `${sub.name} ${sub.usage ?? ""}`;
        const aliases = sub.aliases?.length ? c.dim(` (${sub.aliases.join(", ")})`) : "";
        lines.push(`  ${c.lavender(pad(usage, width))}  ${sub.summary}${aliases}`);
      }
    }
    lines.push("", c.bold("Options"), ...optionLines(GLOBAL_OPTIONS));
    lines.push("", c.dim("Run groundwork <command> --help for a command's options and examples."));
    return lines;
  }
  lines.push(`${c.bold(command.summary)}`, "");
  if (command.description) lines.push(...command.description.split("\n"), "");
  const name = commandLine(path);
  if (command.subcommands?.length) {
    lines.push(`${c.bold("Usage")}  ${name} <command>`, "", c.bold("Commands"));
    const width = Math.max(
      ...command.subcommands.map((sub) => `${sub.name} ${sub.usage ?? ""}`.length),
    );
    for (const sub of command.subcommands) {
      lines.push(`  ${c.lavender(pad(`${sub.name} ${sub.usage ?? ""}`, width))}  ${sub.summary}`);
    }
  } else {
    lines.push(`${c.bold("Usage")}  ${name}${command.usage ? ` ${command.usage}` : ""} [options]`);
  }
  if (command.aliases?.length) lines.push(`${c.dim("Also")}   ${command.aliases.join(", ")}`);
  if (command.options && Object.keys(command.options).length > 0) {
    lines.push("", c.bold("Options"), ...optionLines(command.options));
  }
  if (command.examples?.length) {
    lines.push(
      "",
      c.bold("Examples"),
      ...command.examples.map((example) => `  ${c.dim("$")} ${example}`),
    );
  }
  lines.push(
    "",
    c.dim("Global options: --cwd, --config, --json, --no-color, --yes. See groundwork --help."),
  );
  return lines;
}

/** Reads a string option. */
export function str(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

/** Reads a repeatable string option. */
export function list(values: Values, name: string): string[] {
  const value = values[name];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

/** Reads a positive integer option. */
export function int(
  values: Values,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = str(values, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new CliError(`--${name} must be a whole number from 1 to ${max}.`);
  }
  return value;
}
