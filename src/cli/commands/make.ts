// `groundwork make`: generates files from a template, asking for what it needs.
// `groundwork templates`: lists, shows, ejects and starts templates.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { type Command, list, type Parsed, str } from "../args.ts";
import type { CliConfig } from "../config.ts";
import type { Context } from "../context.ts";
import { CliError } from "../errors.ts";
import {
  type Change,
  check,
  format,
  type Prompt,
  parseSetValue,
  plan,
  splitList,
  type Template,
  write,
} from "../make/engine.ts";
import { allTemplates, eject, scaffold } from "../make/project.ts";
import { nameVars, render, type Value, type Vars } from "../make/render.ts";
import { confirm, multiselect, select, text } from "../prompts.ts";
import { c, print, symbols, table } from "../terminal.ts";

const NAME = /^[A-Za-z0-9[(][A-Za-z0-9._\-/[\]()]*$/;

/** Files under the jobs folder and feature folders that define jobs or schedules. */
function jobFiles(config: CliConfig): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        if (entry !== "node_modules" && !entry.startsWith(".")) walk(path, depth + 1);
      } else if (/\.(ts|mts)$/.test(entry) && !/\.(test|spec|d)\.ts$/.test(entry)) {
        if (/\.jobs\.(define|schedule)\s*[(<]/.test(readFileSync(path, "utf8"))) {
          found.push(relative(config.root, path).split(sep).join("/"));
        }
      }
    }
  };
  walk(join(config.root, config.paths.jobs), 0);
  walk(join(config.root, config.paths.features), 0);
  return [...new Set(found)].sort();
}

/** The variables a template starts with, before its prompts. */
export function baseVars(config: CliConfig, name: string): Vars {
  const vars = nameVars(name);
  const ext = config.importExtensions ? ".ts" : "";
  // the schema index's import of a new table file
  let schemaImport = posix.relative(
    posix.dirname(config.paths.schemaIndex),
    `${config.paths.schema}/${String(vars.kebab)}`,
  );
  if (!schemaImport.startsWith(".")) schemaImport = `./${schemaImport}`;
  return {
    ...vars,
    schemaImport: `${schemaImport}${ext}`,
    preset: config.preset,
    paths: config.paths,
    imports: config.imports,
    deps: config.deps,
    ext,
    tables: { prefix: config.tables.prefix, schema: config.tables.schema },
    env: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
    jobFiles: jobFiles(config),
  };
}

function parseSets(raw: readonly string[]): Map<string, string> {
  const sets = new Map<string, string>();
  for (const item of raw) {
    const at = item.indexOf("=");
    if (at <= 0) throw new CliError(`--set takes key=value, not "${item}".`);
    sets.set(item.slice(0, at).trim(), item.slice(at + 1));
  }
  return sets;
}

function choicesOf(prompt: Prompt) {
  return (prompt.choices ?? []).map((choice) =>
    typeof choice === "string"
      ? { value: choice }
      : { value: choice.value, label: choice.label, hint: choice.hint },
  );
}

function defaultOf(prompt: Prompt, vars: Vars, source: string): Value {
  const fallback = prompt.default;
  if (typeof fallback === "string") {
    const rendered = render(fallback, vars, `${source} (default)`);
    return prompt.type === "list" ? splitList(rendered) : rendered;
  }
  if (Array.isArray(fallback)) return fallback.map(String);
  if (typeof fallback === "boolean") return fallback;
  if (prompt.type === "confirm") return false;
  if (prompt.type === "multiselect" || prompt.type === "list") return [];
  if (prompt.type === "select") return choicesOf(prompt)[0]?.value ?? "";
  return "";
}

function validate(prompt: Prompt, value: Value, source: string): void {
  if (prompt.type === "select") {
    const values = choicesOf(prompt).map((choice) => choice.value);
    if (!values.includes(String(value))) {
      throw new CliError(
        `${source}: ${prompt.name} is one of ${values.join(", ")}, not "${String(value)}".`,
      );
    }
  }
  if (prompt.type === "multiselect" && Array.isArray(value)) {
    const values = choicesOf(prompt).map((choice) => choice.value);
    const unknown = value.map(String).filter((item) => !values.includes(item));
    if (unknown.length > 0) {
      throw new CliError(
        `${source}: ${prompt.name} takes ${values.join(", ")}; not ${unknown.join(", ")}.`,
      );
    }
  }
  if (prompt.pattern && (prompt.type === "text" || prompt.type === "list")) {
    const pattern = new RegExp(prompt.pattern);
    const items = Array.isArray(value) ? value.map(String) : [String(value)];
    const wrong = items.find((item) => !pattern.test(item));
    if (wrong !== undefined) {
      throw new CliError(`${source}: ${prompt.name} "${wrong}" doesn't match ${prompt.pattern}.`);
    }
  }
}

/** Answers the template's prompts from --set, then the person, then the defaults. */
async function answer(
  context: Context,
  template: Template,
  start: Vars,
  sets: Map<string, string>,
): Promise<Vars> {
  let vars: Vars = start;
  const known = new Set((template.prompts ?? []).map((prompt) => prompt.name));
  for (const key of sets.keys()) {
    if (!known.has(key)) {
      const names = [...known].join(", ") || "none";
      throw new CliError(
        `The ${template.name} template has no "${key}" to set. It takes: ${names}.`,
      );
    }
  }
  for (const prompt of template.prompts ?? []) {
    const source = `${template.name}: ${prompt.name}`;
    if (!check(prompt.when, vars, source)) continue;
    const fallback = defaultOf(prompt, vars, source);
    let value: Value;
    const set = sets.get(prompt.name);
    if (set !== undefined) value = parseSetValue(set, prompt);
    else if (!context.canAsk) value = fallback;
    else if (prompt.type === "confirm") {
      value = await confirm({ message: prompt.message, default: fallback === true });
    } else if (prompt.type === "select") {
      value = await select({
        message: prompt.message,
        choices: choicesOf(prompt),
        default: String(fallback),
      });
    } else if (prompt.type === "multiselect") {
      value = await multiselect({
        message: prompt.message,
        choices: choicesOf(prompt),
        default: Array.isArray(fallback) ? fallback.map(String) : [],
      });
    } else if (prompt.type === "list") {
      const pattern = prompt.pattern ? new RegExp(prompt.pattern) : null;
      const answer = await text({
        message: `${prompt.message} ${c.dim("(separate with commas)")}`,
        default: Array.isArray(fallback) ? fallback.join(", ") : String(fallback ?? ""),
        validate: (input) => {
          const wrong = splitList(input).find((item) => pattern && !pattern.test(item));
          return wrong === undefined ? null : `"${wrong}" has to match ${prompt.pattern}`;
        },
      });
      value = splitList(answer);
    } else {
      const pattern = prompt.pattern ? new RegExp(prompt.pattern) : null;
      value = await text({
        message: prompt.message,
        default: String(fallback ?? ""),
        validate: (input) =>
          pattern && !pattern.test(input) ? `It has to match ${prompt.pattern}` : null,
      });
    }
    validate(prompt, value, source);
    vars = { ...vars, [prompt.name]: value };
  }
  return vars;
}

const LABEL: Record<Change["kind"], string> = {
  create: "create",
  overwrite: "overwrite",
  update: "update",
  unchanged: "same",
  skip: "skip",
};

function changeLine(change: Change, done: boolean): string {
  const verb = done
    ? {
        create: "Created",
        overwrite: "Overwrote",
        update: "Updated",
        unchanged: "Unchanged",
        skip: "Skipped",
      }[change.kind]
    : LABEL[change.kind];
  const mark =
    change.kind === "skip" || change.kind === "unchanged"
      ? c.dim(symbols.pending)
      : change.kind === "overwrite"
        ? c.yellow(symbols.warn)
        : c.green(done ? symbols.ok : "+");
  const extra =
    change.kind === "update" && change.added
      ? c.dim(` (+${change.added} line${change.added === 1 ? "" : "s"})`)
      : change.reason
        ? c.dim(` (${change.reason})`)
        : "";
  return `${mark} ${c.dim(verb.padEnd(done ? 9 : 9))} ${change.path}${extra}`;
}

async function pickTemplate(
  context: Context,
  templates: readonly Template[],
  wanted?: string,
): Promise<Template> {
  if (wanted !== undefined) {
    const found = templates.find((template) => template.name === wanted);
    if (found) return found;
    throw new CliError(
      `There's no template called ${wanted}.`,
      `For this project: ${templates.map((template) => template.name).join(", ")}. See groundwork templates.`,
    );
  }
  if (!context.canAsk) {
    throw new CliError(
      "Which template?",
      `groundwork make <template> <name>, with one of: ${templates.map((t) => t.name).join(", ")}.`,
    );
  }
  const name = await select({
    message: "What do you want to make?",
    choices: templates.map((template) => ({
      value: template.name,
      label: template.name,
      hint: `${template.description}${template.source === "built-in" ? "" : "  (project)"}`,
    })),
  });
  return templates.find((template) => template.name === name) as Template;
}

async function pickName(context: Context, template: Template, given?: string): Promise<string> {
  let name = given ?? (context.canAsk ? undefined : template.defaultName);
  if (name === undefined) {
    if (!context.canAsk) {
      throw new CliError(
        `The ${template.name} template needs a name${template.nameHint ? `: ${template.nameHint}` : ""}.`,
        `groundwork make ${template.name} <name>`,
      );
    }
    name = await text({
      message: `Name ${c.dim(`(${template.nameHint ?? "kebab-case"})`)}`,
      default: template.defaultName,
      validate: (input) =>
        NAME.test(input)
          ? null
          : "Letters, digits and . _ - / [ ] ( ), starting with a letter or digit.",
    });
  }
  if (!NAME.test(name)) {
    throw new CliError(
      `"${name}" isn't a usable name.`,
      "Use letters, digits and . _ - / [ ] ( ), such as send-welcome or posts/[id].",
    );
  }
  return name;
}

async function runMake(context: Context, args: Parsed): Promise<number | undefined> {
  const config = context.config();
  const templates = allTemplates(config);
  const template = await pickTemplate(context, templates, args.positionals[0]);
  const name = await pickName(context, template, args.positionals[1]);
  const sets = parseSets(list(args.values, "set"));
  const vars = await answer(context, template, baseVars(config, name), sets);
  const force = args.values.force === true;
  const changes = plan(template, vars, config, { force });
  const dryRun = args.values["dry-run"] === true;
  const writes = changes.filter((change) => change.kind !== "unchanged" && change.kind !== "skip");

  if (dryRun) {
    context.out({ template: template.name, name, dryRun: true, changes }, () => [
      c.bold(`${template.name} ${c.lavender(name)} ${c.dim("(dry run, nothing written)")}`),
      ...changes.map((change) => `  ${changeLine(change, false)}`),
      ...(args.values.print === true
        ? changes
            .filter((change) => change.kind !== "skip")
            .flatMap((change) => [
              "",
              c.dim(`── ${change.path} ${"─".repeat(Math.max(0, 60 - change.path.length))}`),
              change.content,
            ])
        : []),
    ]);
    return undefined;
  }
  if (context.canAsk && writes.length > 0 && args.positionals.length < 2) {
    print("", ...changes.map((change) => `  ${changeLine(change, false)}`), "");
    if (!(await confirm({ message: "Write these files?", default: true }))) return 1;
  }
  const written = write(changes, config);
  const formatter = args.values["no-format"] === true ? null : format(written, config);
  const next = (template.next ?? [])
    .map((line) => render(line, vars, `${template.name}: next`).trim())
    .filter((line) => line !== "");
  context.out({ template: template.name, name, written, formatter, next }, () => [
    ...changes.map((change) => changeLine(change, true)),
    ...(formatter ? [c.dim(`${symbols.info} Formatted with ${formatter}`)] : []),
    ...(next.length > 0
      ? ["", c.bold("Next"), ...next.map((line) => `  ${c.indigo(symbols.arrow)} ${line}`)]
      : []),
  ]);
  return undefined;
}

export const make: Command = {
  name: "make",
  aliases: ["g", "generate", "new"],
  group: "Generate",
  summary: "Generate files from a template",
  usage: "[template] [name]",
  description: [
    "Generates files from a built-in template or one of the project's own (.groundwork/templates),",
    "asking for what it needs. With no arguments it asks for everything.",
  ].join("\n"),
  options: {
    set: {
      type: "string",
      multiple: true,
      value: "key=value",
      description: "Answer a prompt, such as --set auth=false",
    },
    force: { type: "boolean", short: "f", description: "Overwrite files that exist" },
    "dry-run": {
      type: "boolean",
      short: "n",
      description: "Show what would change, writing nothing",
    },
    print: { type: "boolean", description: "With --dry-run: print the files' contents" },
    "no-format": { type: "boolean", description: "Don't run Biome or Prettier on the files" },
  },
  examples: [
    "groundwork make",
    "groundwork make job email.receipt",
    'groundwork make schedule reports.nightly --set kind=cron --set cron="0 2 * * *"',
    "groundwork make route posts/[id] --set methods=GET,PATCH,DELETE",
    "groundwork make feature invoices --set job=true --dry-run --print",
    "groundwork make table invoices",
  ],
  run: runMake,
};

function templateRows(config: CliConfig) {
  return allTemplates(config).map((template) => ({
    name: template.name,
    source:
      template.source === "built-in"
        ? "built-in"
        : relative(config.root, template.source).split(sep).join("/"),
    description: template.description,
    prompts: (template.prompts ?? []).map((prompt) => prompt.name),
  }));
}

const templatesList: Command = {
  name: "list",
  aliases: ["ls"],
  summary: "List the templates for this project",
  async run(context) {
    const config = context.config();
    const rows = templateRows(config);
    context.out(rows, () => [
      ...table(rows, [
        { header: "TEMPLATE", value: (row) => row.name, color: (text) => c.lavender(text) },
        { header: "DESCRIPTION", value: (row) => row.description, max: 64 },
        {
          header: "FROM",
          value: (row) => row.source,
          color: (text, row) => (row.source === "built-in" ? c.dim(text) : c.green(text)),
        },
      ]),
      "",
      c.dim(
        `${config.preset} project at ${config.root}. Make one: groundwork make <template> <name>`,
      ),
    ]);
    return undefined;
  },
};

const templatesShow: Command = {
  name: "show",
  summary: "Show a template's prompts and files",
  usage: "<template>",
  async run(context, args) {
    const config = context.config();
    const name = args.positionals[0];
    const template = allTemplates(config).find((candidate) => candidate.name === name);
    if (!template)
      throw new CliError(
        `There's no template called ${name ?? "(none)"}.`,
        "See groundwork templates list.",
      );
    const data = {
      name: template.name,
      description: template.description,
      source: template.source,
      prompts: template.prompts ?? [],
      files: template.files.map((file) => ({ path: file.path, when: file.when ?? null })),
      inject: (template.inject ?? []).map((injection) => injection.path),
    };
    context.out(data, () => [
      `${c.bold(template.name)}  ${template.description}`,
      c.dim(template.source),
      "",
      c.bold("Prompts"),
      ...(template.prompts ?? []).map(
        (prompt) =>
          `  ${c.lavender(prompt.name.padEnd(14))} ${prompt.message} ${c.dim(`(${prompt.type}${prompt.default !== undefined ? `, default ${JSON.stringify(prompt.default)}` : ""}${prompt.when ? `, when ${prompt.when}` : ""})`)}`,
      ),
      ...((template.prompts ?? []).length === 0 ? [c.dim("  none")] : []),
      "",
      c.bold("Files"),
      ...template.files.map(
        (file) => `  ${c.green("+")} ${file.path}${file.when ? c.dim(` (when ${file.when})`) : ""}`,
      ),
      ...(template.inject ?? []).map((injection) => `  ${c.yellow("~")} ${injection.path}`),
    ]);
    return undefined;
  },
};

const templatesEject: Command = {
  name: "eject",
  summary: "Copy a built-in template into the project to change it",
  usage: "<template>",
  options: { force: { type: "boolean", short: "f", description: "Replace a copy that's there" } },
  async run(context, args) {
    const config = context.config();
    const name = str({ name: args.positionals[0] }, "name");
    if (!name) throw new CliError("Which template?", "groundwork templates eject <template>");
    const dir = eject(config, name, args.values.force === true);
    const rel = relative(config.root, dir).split(sep).join("/");
    context.out({ ejected: name, path: rel }, () => [
      `${c.green(symbols.ok)} Copied ${c.lavender(name)} to ${rel}`,
      c.dim("  groundwork make uses your copy from now on. Change files/ and template.json there."),
    ]);
    return undefined;
  },
};

const templatesNew: Command = {
  name: "new",
  summary: "Start a template of your own",
  usage: "<name>",
  async run(context, args) {
    const config = context.config();
    const name = args.positionals[0];
    if (!name)
      throw new CliError(
        "What's it called?",
        "groundwork templates new <name>, such as api-client",
      );
    const dir = scaffold(config, name);
    const rel = relative(config.root, dir).split(sep).join("/");
    context.out({ created: name, path: rel }, () => [
      `${c.green(symbols.ok)} Started ${c.lavender(name)} in ${rel}`,
      c.dim(
        "  template.json holds its prompts; files/ mirrors where files go, with {{variables}} in",
      ),
      c.dim(`  names and contents. Try it: groundwork make ${name} example --dry-run --print`),
    ]);
    return undefined;
  },
};

export const templates: Command = {
  name: "templates",
  aliases: ["t"],
  group: "Generate",
  summary: "List, show, eject and start templates",
  subcommands: [templatesList, templatesShow, templatesEject, templatesNew],
  run: (context, args) => (templatesList.run as NonNullable<Command["run"]>)(context, args),
};
