// A project's own templates: one folder each in the templates folder (.groundwork/templates):
//
//   .groundwork/templates/command/
//     template.json          description, prompts, inject, next (all optional but description)
//     files/                 mirrored into the project: names and contents are templates,
//       apps/bot/src/app/commands/({{group}})/{{path}}.ts.tpl      and a .tpl ending is dropped
//
// A project template with the same name as a built-in one replaces it.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { CliConfig, Preset } from "../config.ts";
import { CliError } from "../errors.ts";
import { BUILTIN_TEMPLATES } from "./builtin.ts";
import type { Injection, Prompt, Template, TemplateFile } from "./engine.ts";

interface TemplateJson {
  readonly description?: string;
  readonly presets?: readonly Preset[];
  readonly nameHint?: string;
  readonly defaultName?: string;
  readonly prompts?: readonly Prompt[];
  /** Files listed by hand: `{ "path": "…", "from": "files/x.tpl" }` or `{ "path": "…", "content": "…" }`. */
  readonly files?: readonly { path: string; from?: string; content?: string; when?: string }[];
  readonly inject?: readonly Injection[];
  readonly next?: readonly string[];
}

function filesIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const path = join(current, entry);
      if (statSync(path).isDirectory()) walk(path);
      else found.push(path);
    }
  };
  walk(dir);
  return found.sort();
}

function loadOne(dir: string, name: string): Template {
  const manifest = join(dir, "template.json");
  let json: TemplateJson;
  try {
    json = JSON.parse(readFileSync(manifest, "utf8")) as TemplateJson;
  } catch (error) {
    throw new CliError(`Couldn't read ${manifest}: ${(error as Error).message}`);
  }
  const files: TemplateFile[] = [];
  for (const file of json.files ?? []) {
    if (file.content !== undefined) {
      files.push({ path: file.path, content: file.content, when: file.when });
    } else if (file.from !== undefined) {
      files.push({
        path: file.path,
        content: readFileSync(join(dir, file.from), "utf8"),
        when: file.when,
      });
    } else {
      throw new CliError(`${manifest}: the file ${file.path} needs "from" or "content".`);
    }
  }
  const mirrored = join(dir, "files");
  if (existsSync(mirrored)) {
    for (const file of filesIn(mirrored)) {
      const path = relative(mirrored, file)
        .split(sep)
        .join("/")
        .replace(/\.tpl$/, "");
      files.push({ path, content: readFileSync(file, "utf8") });
    }
  }
  if (files.length === 0 && (json.inject ?? []).length === 0) {
    throw new CliError(
      `The template in ${dir} has no files: add a files/ folder or a "files" list.`,
    );
  }
  return {
    name,
    description: json.description ?? "",
    source: dir,
    presets: json.presets,
    nameHint: json.nameHint,
    defaultName: json.defaultName,
    prompts: json.prompts,
    files,
    inject: json.inject,
    next: json.next,
  };
}

/** The project's templates. */
export function projectTemplates(config: CliConfig): Template[] {
  const dir = join(config.root, config.templates);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => existsSync(join(dir, entry, "template.json")))
    .sort()
    .map((entry) => loadOne(join(dir, entry), entry));
}

/** Every template for this project: its own, then the built-in ones it doesn't replace. */
export function allTemplates(config: CliConfig): Template[] {
  const own = projectTemplates(config);
  const names = new Set(own.map((template) => template.name));
  const offered = (name: string) =>
    typeof config.builtins === "boolean" ? config.builtins : config.builtins.includes(name);
  const builtin = BUILTIN_TEMPLATES.filter(
    (template) =>
      !names.has(template.name) &&
      offered(template.name) &&
      (template.presets === undefined || template.presets.includes(config.preset)),
  );
  return [...own, ...builtin];
}

/** Copies a built-in template into the project's templates folder, to change it there. */
export function eject(config: CliConfig, name: string, force = false): string {
  const template = BUILTIN_TEMPLATES.find((candidate) => candidate.name === name);
  if (!template) {
    throw new CliError(
      `There's no built-in template called ${name}.`,
      `The built-in ones: ${BUILTIN_TEMPLATES.map((t) => t.name).join(", ")}.`,
    );
  }
  if (template.files.some((file) => typeof file.content === "function")) {
    throw new CliError(
      `The ${name} template builds its code from your answers, so it can't be copied as text.`,
      "Generate one, then turn the result into a template of your own with `groundwork templates new`.",
    );
  }
  const dir = join(config.root, config.templates, name);
  if (existsSync(dir) && !force) {
    throw new CliError(
      `${relative(config.root, dir)} already exists.`,
      "Pass --force to replace it.",
    );
  }
  mkdirSync(join(dir, "files"), { recursive: true });
  const manifest: TemplateJson = {
    description: template.description,
    ...(template.presets ? { presets: template.presets } : {}),
    ...(template.nameHint ? { nameHint: template.nameHint } : {}),
    ...(template.defaultName ? { defaultName: template.defaultName } : {}),
    ...(template.prompts ? { prompts: template.prompts } : {}),
    ...(template.inject ? { inject: template.inject } : {}),
    ...(template.next ? { next: template.next } : {}),
  };
  writeFileSync(join(dir, "template.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of template.files) {
    if (typeof file.content !== "string") continue;
    if (file.when !== undefined) {
      throw new CliError(
        `The ${name} template has conditional files, which a files/ folder can't hold.`,
      );
    }
    const target = join(dir, "files", `${file.path}.tpl`);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, file.content);
  }
  return dir;
}

/** A new, empty project template to fill in. */
export function scaffold(config: CliConfig, name: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new CliError(
      "A template's name is lower-case letters, digits and dashes, such as api-client.",
    );
  }
  const dir = join(config.root, config.templates, name);
  if (existsSync(dir)) throw new CliError(`${relative(config.root, dir)} already exists.`);
  const target = join(dir, "files", "src", "{{path}}.ts.tpl");
  mkdirSync(join(target, ".."), { recursive: true });
  const manifest: TemplateJson = {
    description: `A ${name}`,
    nameHint: `the ${name}'s name`,
    prompts: [
      { name: "summary", message: "One line about it", type: "text", default: "{{title}}" },
    ],
  };
  writeFileSync(join(dir, "template.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    target,
    `/** {{summary}}. */
export function {{camel}}() {
  return "{{kebab}}";
}
`,
  );
  return dir;
}
