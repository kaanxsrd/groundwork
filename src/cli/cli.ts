// The CLI: finds the command, runs it, and turns errors into a line and an exit code.
import { isGroundworkError } from "../internal/errors.ts";
import {
  type Command,
  GLOBAL_OPTIONS,
  help,
  int,
  type Parsed,
  parse,
  resolve,
  str,
} from "./args.ts";
import { audit } from "./commands/audit.ts";
import { doctor } from "./commands/doctor.ts";
import { init } from "./commands/init.ts";
import { jobs, schedules } from "./commands/jobs.ts";
import { keys, secret } from "./commands/keys.ts";
import { locks } from "./commands/locks.ts";
import { make, templates } from "./commands/make.ts";
import { loadConfig } from "./config.ts";
import { type Context, createContext, packageVersion } from "./context.ts";
import { DASHBOARD_TABS, dashboard, type Tab } from "./dashboard.ts";
import { Cancelled, CliError } from "./errors.ts";
import { allTemplates } from "./make/project.ts";
import { select } from "./prompts.ts";
import { c, print, printError, setColors, symbols } from "./terminal.ts";

const ui: Command = {
  name: "ui",
  aliases: ["dashboard", "dash"],
  group: "Operate",
  summary: "Open the live dashboard",
  description:
    "A full-screen view of jobs, schedules, the audit log and API keys, updated live. Press ? in it for keys.",
  options: {
    once: { type: "boolean", description: "Print one frame and exit, without a terminal" },
    tab: { type: "string", value: "tab", description: `With --once: ${DASHBOARD_TABS.join(", ")}` },
    width: {
      type: "string",
      value: "n",
      description: "With --once: columns (default: the terminal's, or 120)",
    },
    height: { type: "string", value: "n", description: "With --once: rows (default 32)" },
  },
  examples: ["groundwork ui", "groundwork ui --once --tab jobs --width 140"],
  async run(context, args) {
    const tab = str(args.values, "tab");
    if (tab !== undefined && !DASHBOARD_TABS.includes(tab as Tab)) {
      throw new CliError(`--tab is one of ${DASHBOARD_TABS.join(", ")}, not "${tab}".`);
    }
    const once = args.values.once === true;
    await dashboard(context, {
      once,
      tab: tab as Tab | undefined,
      width:
        str(args.values, "width") === undefined ? undefined : int(args.values, "width", 120, 1000),
      height:
        str(args.values, "height") === undefined ? undefined : int(args.values, "height", 32, 1000),
    });
    return undefined;
  },
};

const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;

const completion: Command = {
  name: "completion",
  group: "Project",
  summary: "Print shell completion (commands, flags, template names)",
  usage: "<bash|zsh|fish|powershell>",
  examples: [
    'eval "$(groundwork completion bash)"        # in ~/.bashrc',
    'eval "$(groundwork completion zsh)"         # in ~/.zshrc',
    "groundwork completion fish | source          # in config.fish",
    "groundwork completion powershell | Out-String | Invoke-Expression   # in $PROFILE",
  ],
  async run(_context, args) {
    const shell = args.positionals[0];
    const bash = `_groundwork() {
  local IFS=$'\\n'
  COMPREPLY=($(compgen -W "$(groundwork __complete "\${COMP_WORDS[@]:1:COMP_CWORD-1}" 2>/dev/null)" -- "\${COMP_WORDS[COMP_CWORD]}"))
}
complete -o default -F _groundwork groundwork`;
    const scripts: Record<(typeof SHELLS)[number], string> = {
      bash,
      zsh: `autoload -U +X bashcompinit && bashcompinit\n${bash}`,
      fish: "complete -c groundwork -f -a '(groundwork __complete (commandline -opc)[2..-1] 2>/dev/null)'",
      powershell: `Register-ArgumentCompleter -Native -CommandName groundwork -ScriptBlock {
  param($word, $ast, $cursor)
  $words = @($ast.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
  if ($word) { $words = @($words | Select-Object -SkipLast 1) }
  groundwork __complete @words 2>$null | Where-Object { $_ -like "$word*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}`,
    };
    if (!SHELLS.includes(shell as (typeof SHELLS)[number])) {
      throw new CliError(`Which shell? One of ${SHELLS.join(", ")}.`, "groundwork completion bash");
    }
    print(scripts[shell as (typeof SHELLS)[number]]);
    return undefined;
  },
};

export const ROOT: Command = {
  name: "groundwork",
  summary: "Generators, ops and a dashboard for groundwork projects",
  subcommands: [
    make,
    templates,
    jobs,
    schedules,
    audit,
    keys,
    locks,
    ui,
    init,
    doctor,
    secret,
    completion,
  ],
};

/** The words that can come next, for shell completion. */
function complete(words: readonly string[], cwd: string): string[] {
  const { command, rest } = resolve(ROOT, words);
  const positionals = rest.filter((word) => !word.startsWith("-"));
  const out: string[] = [];
  if (command.subcommands && positionals.length === 0) {
    for (const sub of command.subcommands) out.push(sub.name);
  }
  if (command === make && positionals.length === 0) {
    try {
      out.push(...allTemplates(loadConfig(cwd)).map((template) => template.name));
    } catch {
      // no project here: no template names
    }
  }
  for (const name of Object.keys({ ...(command.options ?? {}), ...GLOBAL_OPTIONS }))
    out.push(`--${name}`);
  return out;
}

/** The closest of `options` to `word`, when it's close enough to be a typo. */
function closest(word: string, options: readonly string[]): string | null {
  const distance = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
      let previous = row[0] ?? 0;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const current = row[j] ?? 0;
        row[j] = Math.min(
          (row[j] ?? 0) + 1,
          (row[j - 1] ?? 0) + 1,
          previous + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
        previous = current;
      }
    }
    return row[b.length] ?? Number.POSITIVE_INFINITY;
  };
  let best: string | null = null;
  let bestDistance = 3;
  for (const option of options) {
    const d = distance(word, option);
    if (d < bestDistance) {
      best = option;
      bestDistance = d;
    }
  }
  return best;
}

/** With no command in a terminal: a menu of the common things to do. */
async function menu(context: Context): Promise<number | undefined> {
  print(`${c.bold(c.indigo("◆ groundwork"))} ${c.dim(context.version)}`, "");
  const choice = await select({
    message: "What do you want to do?",
    choices: [
      { value: "make", label: "Generate files", hint: "a job, schedule, route, feature, table…" },
      {
        value: "ui",
        label: "Open the dashboard",
        hint: "jobs, schedules, audit log and keys, live",
      },
      { value: "doctor", label: "Check the setup", hint: "env, database, tables, jobs" },
      { value: "jobs", label: "Job stats", hint: "pending, running and failed per type" },
      { value: "schedules", label: "Schedules", hint: "when each runs next" },
      { value: "audit", label: "Audit log", hint: "the latest entries" },
      { value: "templates", label: "Templates", hint: "what make can generate here" },
      { value: "init", label: "Set up groundwork.config.json" },
      { value: "help", label: "Show every command" },
    ],
  });
  if (choice === "help") {
    print("", ...help([ROOT], context.version));
    return undefined;
  }
  const command = ROOT.subcommands?.find((sub) => sub.name === choice);
  return command?.run?.(context, { positionals: [], values: {} });
}

function report(error: unknown): number {
  if (error instanceof Cancelled) return 130;
  if (error instanceof CliError) {
    printError(`${c.red(symbols.fail)} ${error.message}`);
    if (error.hint) printError(c.dim(`  ${error.hint}`));
    return error.exitCode;
  }
  if (isGroundworkError(error)) {
    printError(`${c.red(symbols.fail)} ${error.message} ${c.dim(`(${error.code})`)}`);
    return 1;
  }
  const message = error instanceof Error ? error.message : String(error);
  printError(`${c.red(symbols.fail)} ${message}`);
  if (error instanceof Error && error.stack && process.env.GROUNDWORK_DEBUG)
    printError(c.dim(error.stack));
  else printError(c.dim("  Set GROUNDWORK_DEBUG=1 for the stack trace."));
  return 1;
}

/** Runs the CLI with `argv` (without the node and script paths). Resolves with the exit code. */
export async function runCli(argv: readonly string[]): Promise<number> {
  if (argv[0] === "__complete") {
    print(...complete(argv.slice(1), process.cwd()));
    return 0;
  }
  let context: Context | undefined;
  try {
    const { command, path, rest } = resolve(ROOT, argv);
    const args: Parsed = parse(command, path, rest);
    if (args.values["no-color"] === true) setColors(false);
    const version = packageVersion();
    if (args.values.version === true) {
      print(version);
      return 0;
    }
    if (args.values.help === true) {
      print(...help(path, version));
      return 0;
    }
    if (command.subcommands && args.positionals.length > 0) {
      const word = args.positionals[0] ?? "";
      const names = command.subcommands.flatMap((sub) => [sub.name, ...(sub.aliases ?? [])]);
      const guess = closest(word, names);
      throw new CliError(
        `Unknown command: ${
          path.length > 1
            ? `${path
                .slice(1)
                .map((p) => p.name)
                .join(" ")} `
            : ""
        }${word}`,
        guess ? `Did you mean ${guess}?` : `See: ${path.map((p) => p.name).join(" ")} --help`,
      );
    }
    context = createContext({
      cwd: str(args.values, "cwd"),
      config: str(args.values, "config"),
      json: args.values.json === true,
      yes: args.values.yes === true,
    });
    if (command === ROOT) {
      if (context.canAsk) return (await menu(context)) ?? 0;
      print(...help(path, version));
      return 0;
    }
    if (!command.run) {
      print(...help(path, version));
      return 0;
    }
    return (await command.run(context, args)) ?? 0;
  } catch (error) {
    return report(error);
  } finally {
    await context?.close();
  }
}
