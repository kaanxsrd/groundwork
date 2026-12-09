// Turns a template and its answers into a plan of file changes, then writes it. Nothing is written
// until the whole plan is known, so a conflict stops the run before any file changes.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { CliConfig, Preset } from "../config.ts";
import { CliError } from "../errors.ts";
import { render, type Value, type Vars } from "./render.ts";

export interface Choice {
  readonly value: string;
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
}

export interface Prompt {
  /** The variable the answer goes in. */
  readonly name: string;
  readonly message: string;
  /** `list` is text read as a comma-separated list: `id, page` → `["id", "page"]`. */
  readonly type: "text" | "confirm" | "select" | "multiselect" | "list";
  readonly choices?: readonly (string | Choice)[] | undefined;
  /** A default, which can use other variables: `"{{kebab}}:write"`. */
  readonly default?: string | boolean | readonly string[] | undefined;
  /** Only asked when this variable (or `a == "b"`) is true. */
  readonly when?: string | undefined;
  /** For text, and each item of a list: a regular expression it has to match. */
  readonly pattern?: string | undefined;
}

export interface TemplateFile {
  /** Where the file goes, relative to the project's root. A template itself. */
  readonly path: string;
  readonly content: string | ((vars: Vars) => string);
  /** Only written when this variable (or `a == "b"`) is true. */
  readonly when?: string | undefined;
}

/** Lines added to a file that exists, such as an `export *` in an index. */
export interface Injection {
  readonly path: string;
  readonly content: string;
  /** Insert after the first line containing this text (or matching `/regex/`). Default: at the end. */
  readonly after?: string | undefined;
  readonly before?: string | undefined;
  /** Create the file when it's missing. Otherwise a missing file is skipped. */
  readonly create?: boolean | undefined;
  readonly when?: string | undefined;
}

export interface Template {
  readonly name: string;
  readonly description: string;
  /** `built-in`, or the folder the template came from. */
  readonly source: string;
  /** The project types it's for. Every type when left out. */
  readonly presets?: readonly Preset[] | undefined;
  /** What the name is, for the prompt: "the job type, such as email.receipt". */
  readonly nameHint?: string | undefined;
  /** The name to use when none is given. */
  readonly defaultName?: string | undefined;
  readonly prompts?: readonly Prompt[] | undefined;
  readonly files: readonly TemplateFile[];
  readonly inject?: readonly Injection[] | undefined;
  /** What to do after, shown when the files are written. Templates themselves. */
  readonly next?: readonly string[] | undefined;
}

export interface Change {
  readonly kind: "create" | "overwrite" | "update" | "unchanged" | "skip";
  /** Relative to the project's root, with forward slashes. */
  readonly path: string;
  readonly content: string;
  readonly reason?: string | undefined;
  /** For an update: the lines added. */
  readonly added?: number | undefined;
}

const posix = (path: string) => path.split(sep).join("/");

/** Evaluates a `when`: a variable, or `variable == "value"`. */
export function check(when: string | undefined, vars: Vars, source: string): boolean {
  if (when === undefined || when.trim() === "") return true;
  return render(`{{#if ${when}}}1{{/if}}`, vars, source) === "1";
}

/**
 * The config's imports as seen from `file`: a path starting with `./` becomes relative to the
 * file's folder; a package or alias stays as it is.
 */
export function importsFor(config: CliConfig, file: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.imports)) {
    if (!value.startsWith("./") && !value.startsWith("../")) {
      result[key] = value;
      continue;
    }
    const target = resolve(config.root, value);
    let specifier = posix(relative(dirname(resolve(config.root, file)), target));
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    const hasExtension = /\.[cm]?[jt]sx?$/.test(specifier);
    if (config.importExtensions && !hasExtension) {
      const withTs = ["ts", "tsx", "mts"].find((ext) => existsSync(`${target}.${ext}`));
      const index = existsSync(join(target, "index.ts")) ? "/index.ts" : null;
      specifier += withTs ? `.${withTs}` : (index ?? ".ts");
    }
    if (!config.importExtensions) specifier = specifier.replace(/\.(ts|tsx|mts)$/, "");
    result[key] = specifier;
  }
  return result;
}

/** A path from a template, checked to stay inside the project. */
function inside(config: CliConfig, path: string): string {
  const clean = normalize(path.replaceAll("\\", "/"));
  const absolute = resolve(config.root, clean);
  const rel = relative(config.root, absolute);
  if (isAbsolute(clean) || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliError(`The template writes to ${path}, outside the project.`);
  }
  return posix(rel);
}

function insertLines(
  text: string,
  addition: string,
  injection: Injection,
  vars: Vars,
  source: string,
): string {
  const lines = text.split("\n");
  const marker = (spec: string | undefined) => {
    if (spec === undefined) return null;
    const pattern = render(spec, vars, source);
    const regex = /^\/(.+)\/([a-z]*)$/.exec(pattern);
    const test = regex
      ? (line: string) => new RegExp(regex[1] ?? "", regex[2]).test(line)
      : (line: string) => line.includes(pattern);
    const index = lines.findIndex(test);
    return index === -1 ? null : index;
  };
  const after = marker(injection.after);
  const before = after === null ? marker(injection.before) : null;
  const added = addition.replace(/\n$/, "").split("\n");
  if (after !== null) lines.splice(after + 1, 0, ...added);
  else if (before !== null) lines.splice(before, 0, ...added);
  else {
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    lines.push(...added, "");
  }
  return lines.join("\n");
}

/** Everything the template would do, without doing it. */
export function plan(
  template: Template,
  vars: Vars,
  config: CliConfig,
  options: { readonly force?: boolean | undefined } = {},
): Change[] {
  const changes: Change[] = [];
  const planned = new Map<string, string>();
  for (const file of template.files) {
    const source = `${template.name}: ${file.path}`;
    if (!check(file.when, vars, source)) continue;
    const path = inside(config, render(file.path, vars, `${source} (path)`));
    const fileVars: Vars = { ...vars, imports: importsFor(config, path), file: { path } };
    const content =
      typeof file.content === "function"
        ? file.content(fileVars)
        : render(file.content, fileVars, source);
    const absolute = join(config.root, path);
    if (existsSync(absolute)) {
      const current = readFileSync(absolute, "utf8");
      if (current === content) {
        changes.push({ kind: "unchanged", path, content });
      } else if (options.force) {
        changes.push({ kind: "overwrite", path, content });
      } else {
        throw new CliError(
          `${path} already exists.`,
          "Pass --force to overwrite it, or pick another name.",
        );
      }
    } else {
      changes.push({ kind: "create", path, content });
    }
    planned.set(path, content);
  }
  for (const injection of template.inject ?? []) {
    const source = `${template.name}: inject ${injection.path}`;
    if (!check(injection.when, vars, source)) continue;
    const path = inside(config, render(injection.path, vars, `${source} (path)`));
    const fileVars: Vars = { ...vars, imports: importsFor(config, path), file: { path } };
    const addition = render(injection.content, fileVars, source);
    const absolute = join(config.root, path);
    const current =
      planned.get(path) ?? (existsSync(absolute) ? readFileSync(absolute, "utf8") : null);
    if (current === null) {
      if (injection.create) {
        changes.push({ kind: "create", path, content: `${addition.replace(/\n$/, "")}\n` });
        planned.set(path, addition);
      } else {
        changes.push({ kind: "skip", path, content: "", reason: "the file doesn't exist" });
      }
      continue;
    }
    // one entry per file, however many injections go into it
    const existing = changes.findIndex((change) => change.path === path && change.kind !== "skip");
    const previous = existing === -1 ? undefined : changes[existing];
    if (current.includes(addition.trim())) {
      if (!previous) {
        changes.push({ kind: "unchanged", path, content: current, reason: "already there" });
      }
      continue;
    }
    const next = insertLines(current, addition, injection, fileVars, source);
    const added = addition.replace(/\n$/, "").split("\n").length;
    const change: Change =
      previous && previous.kind !== "unchanged"
        ? { ...previous, content: next, added: (previous.added ?? 0) + added }
        : { kind: "update", path, content: next, added };
    if (previous) changes[existing] = change;
    else changes.push(change);
    planned.set(path, next);
  }
  return changes;
}

/** Writes the plan's creates, overwrites and updates. Returns the files written. */
export function write(changes: readonly Change[], config: CliConfig): string[] {
  const written: string[] = [];
  for (const change of changes) {
    if (change.kind !== "create" && change.kind !== "overwrite" && change.kind !== "update")
      continue;
    const absolute = join(config.root, change.path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, change.content);
    written.push(change.path);
  }
  return written;
}

/** Formats files with the project's Biome or Prettier, if it has one. Returns which ran. */
export function format(files: readonly string[], config: CliConfig): string | null {
  if (files.length === 0 || config.format === "none") return null;
  const code = files.filter((file) => /\.(ts|tsx|mts|js|jsx|mjs|json|css)$/.test(file));
  if (code.length === 0) return null;
  const require = createRequire(join(config.root, "package.json"));
  const tryResolve = (id: string) => {
    try {
      return require.resolve(id);
    } catch {
      return null;
    }
  };
  // Biome's `check` without the linter formats and sorts imports, as `biome ci` wants them;
  // an older Biome, or a file it can't fix, gets `format` alone
  const formatters: [string, string | null, string[][]][] = [
    [
      "biome",
      tryResolve("@biomejs/biome/bin/biome"),
      [
        ["check", "--write", "--linter-enabled=false", ...code],
        ["format", "--write", ...code],
      ],
    ],
    ["prettier", tryResolve("prettier/bin/prettier.cjs"), [["--write", ...code]]],
  ];
  for (const [name, bin, attempts] of formatters) {
    if (config.format !== "auto" && config.format !== name) continue;
    if (bin === null) continue;
    for (const args of attempts) {
      const result = spawnSync(process.execPath, [bin, ...args], {
        cwd: config.root,
        stdio: "ignore",
        timeout: 30_000,
      });
      if (result.status === 0) return name;
    }
    return `${name} (failed)`;
  }
  return null;
}

/** Splits `a, b,,c` into `["a", "b", "c"]`. */
export const splitList = (raw: string): string[] =>
  raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** The value of a `--set key=value`: `true`, `false`, a comma list for lists and multiselects, or text. */
export function parseSetValue(raw: string, prompt: Prompt | undefined): Value {
  if (prompt?.type === "confirm") return raw === "true" || raw === "yes" || raw === "1";
  if (prompt?.type === "multiselect" || prompt?.type === "list") return splitList(raw);
  return raw;
}
