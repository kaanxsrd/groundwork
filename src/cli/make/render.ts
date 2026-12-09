// A small template language for generated files:
//
//   {{camel}}                  a variable (dotted paths work: {{paths.jobs}})
//   {{name | pascal}}          a filter: kebab, camel, pascal, snake, constant, title, lower, upper
//   {{#if zod}}…{{else}}…{{/if}}   also {{#unless …}} and {{#if method == "GET"}}
//   {{#each methods}}{{this}}{{/each}}   {{@index}}, {{@first}} and {{@last}} inside
//
// A block tag alone on its line takes the line with it, so blocks leave no blank lines behind.
// An unknown variable is an error: a typo in a template should fail, not write "undefined".
import { CliError } from "../errors.ts";

export type Value = string | number | boolean | null | undefined | readonly Value[] | Vars;
export interface Vars {
  readonly [key: string]: Value;
}

/** The words in a name: `sendWelcome-email.v2` → `send`, `welcome`, `email`, `v2`. */
export function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

const capital = (word: string) => (word ? word[0]?.toUpperCase() + word.slice(1) : word);

export const cases = {
  kebab: (text: string) => words(text).join("-"),
  snake: (text: string) => words(text).join("_"),
  constant: (text: string) => words(text).join("_").toUpperCase(),
  camel: (text: string) =>
    words(text)
      .map((word, index) => (index === 0 ? word : capital(word)))
      .join(""),
  pascal: (text: string) => words(text).map(capital).join(""),
  title: (text: string) => capital(words(text).join(" ")),
  lower: (text: string) => text.toLowerCase(),
  upper: (text: string) => text.toUpperCase(),
} as const;

/** What `{{x | filter}}` can use: the cases, and `json` for a quoted, escaped string literal. */
const FILTERS = { ...cases, json: (text: string) => JSON.stringify(text) } as const;
type Filter = keyof typeof FILTERS;

/** A singular of an English plural, good enough for table names: `invoices` → `invoice`. */
export function singular(text: string): string {
  if (/ies$/i.test(text)) return text.replace(/ies$/i, "y");
  if (/(ss|us|is)$/i.test(text)) return text;
  if (/(sses|uses|xes|ches|shes|zzes)$/i.test(text)) return text.replace(/es$/i, "");
  return text.replace(/s$/i, "");
}

/** The variables every template gets from the name it's given. */
export function nameVars(name: string): Vars {
  const segments = name.split("/").filter(Boolean);
  // the last segment that isn't a route parameter or group: `posts/[id]` → `posts`
  const base =
    segments.filter((segment) => !/^[[(]/.test(segment)).at(-1) ?? segments.at(-1) ?? name;
  return {
    name,
    kebab: cases.kebab(name),
    camel: cases.camel(name),
    pascal: cases.pascal(name),
    snake: cases.snake(name),
    constant: cases.constant(name),
    title: cases.title(name),
    // a path keeps its folders: `remind/add-note` → `remind/add-note`
    path: segments
      .map((segment) => (/^[[(]/.test(segment) ? segment : cases.kebab(segment)))
      .join("/"),
    base: cases.kebab(base),
    // a job type keeps its dots: `email.receipt` stays as it is
    type: name.includes(".") ? name.toLowerCase() : cases.kebab(name),
    singular: singular(cases.kebab(base)),
    singularPascal: cases.pascal(singular(cases.kebab(base))),
    singularCamel: cases.camel(singular(cases.kebab(base))),
  };
}

type Node =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "value"; readonly expression: string; readonly at: number }
  | {
      readonly kind: "if" | "unless";
      readonly condition: string;
      readonly whenTrue: Node[];
      readonly whenFalse: Node[];
      readonly at: number;
    }
  | {
      readonly kind: "each";
      readonly expression: string;
      readonly body: Node[];
      readonly at: number;
    };

const TAG = /\{\{\s*([#/]?)([^}]*?)\s*\}\}/g;
const BLOCK_LINE =
  /^[ \t]*\{\{\s*(?:#(?:if|unless|each)\b[^}]*|\/(?:if|unless|each)|else)\s*\}\}[ \t]*(?:\r?\n|$)/;

/** Removes the lines that hold only a block tag, keeping the tag itself. */
function standalone(template: string): string {
  const lines = template.split(/(?<=\n)/);
  return lines
    .map((line) => (BLOCK_LINE.test(line) ? line.trim().replace(/\s+$/, "") : line))
    .join("");
}

function parse(template: string, source: string): Node[] {
  const root: Node[] = [];
  const stack: { node: Extract<Node, { kind: "if" | "unless" | "each" }>; inElse: boolean }[] = [];
  const target = (): Node[] => {
    const top = stack.at(-1);
    if (!top) return root;
    if (top.node.kind === "each") return top.node.body;
    return top.inElse ? top.node.whenFalse : top.node.whenTrue;
  };
  const text = standalone(template);
  let last = 0;
  for (const match of text.matchAll(TAG)) {
    const at = match.index ?? 0;
    if (at > last) target().push({ kind: "text", text: text.slice(last, at) });
    last = at + match[0].length;
    const sigil = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const line = text.slice(0, at).split("\n").length;
    if (sigil === "#") {
      const [keyword, ...rest] = body.split(/\s+/);
      const expression = rest.join(" ");
      if (keyword !== "if" && keyword !== "unless" && keyword !== "each") {
        throw new CliError(`${source}:${line}: unknown block {{#${keyword}}}.`);
      }
      if (!expression) throw new CliError(`${source}:${line}: {{#${keyword}}} needs a variable.`);
      const node: Extract<Node, { kind: "if" | "unless" | "each" }> =
        keyword === "each"
          ? { kind: "each", expression, body: [], at: line }
          : {
              kind: keyword as "if" | "unless",
              condition: expression,
              whenTrue: [],
              whenFalse: [],
              at: line,
            };
      target().push(node);
      stack.push({ node, inElse: false });
    } else if (sigil === "/") {
      const top = stack.pop();
      if (!top || top.node.kind !== body) {
        throw new CliError(`${source}:${line}: {{/${body}}} doesn't close an open {{#${body}}}.`);
      }
    } else if (body === "else") {
      const top = stack.at(-1);
      if (!top || top.node.kind === "each" || top.inElse) {
        throw new CliError(`${source}:${line}: {{else}} outside an {{#if}} or {{#unless}}.`);
      }
      top.inElse = true;
    } else {
      target().push({ kind: "value", expression: body, at: line });
    }
  }
  if (last < text.length) target().push({ kind: "text", text: text.slice(last) });
  const open = stack.at(-1);
  if (open)
    throw new CliError(`${source}:${open.node.at}: {{#${open.node.kind}}} is never closed.`);
  return root;
}

function lookup(vars: Vars, path: string, source: string, line: number): Value {
  if (/^"[^"]*"$|^'[^']*'$/.test(path)) return path.slice(1, -1);
  let value: Value = vars;
  for (const key of path.split(".")) {
    // a dependency the project doesn't have is false, so templates can test {{#if deps.zod}}
    if (
      path.startsWith("deps.") &&
      value !== null &&
      typeof value === "object" &&
      !(key in value)
    ) {
      return false;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value) || !(key in value)) {
      throw new CliError(`${source}:${line}: unknown variable {{${path}}}.`);
    }
    value = (value as Vars)[key];
  }
  return value;
}

function truthy(value: Value): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function evaluate(expression: string, vars: Vars, source: string, line: number): Value {
  const comparison = /^(.+?)\s*(==|!=)\s*(.+)$/.exec(expression);
  if (comparison) {
    const left = lookup(vars, (comparison[1] ?? "").trim(), source, line);
    const right = lookup(vars, (comparison[3] ?? "").trim(), source, line);
    const equal = String(left) === String(right);
    return comparison[2] === "==" ? equal : !equal;
  }
  const [path, ...filters] = expression.split("|").map((part) => part.trim());
  let value = lookup(vars, path ?? "", source, line);
  for (const filter of filters) {
    if (!(filter in FILTERS)) {
      throw new CliError(
        `${source}:${line}: unknown filter "${filter}". Use one of ${Object.keys(FILTERS).join(", ")}.`,
      );
    }
    value = FILTERS[filter as Filter](String(value ?? ""));
  }
  return value;
}

function run(nodes: readonly Node[], vars: Vars, source: string): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") out += node.text;
    else if (node.kind === "value") {
      const value = evaluate(node.expression, vars, source, node.at);
      if (value !== null && typeof value === "object") {
        throw new CliError(`${source}:${node.at}: {{${node.expression}}} is a list or an object.`);
      }
      out += value ?? "";
    } else if (node.kind === "each") {
      const list = evaluate(node.expression, vars, source, node.at);
      if (!Array.isArray(list)) {
        throw new CliError(`${source}:${node.at}: {{#each ${node.expression}}} needs a list.`);
      }
      list.forEach((item, index) => {
        out += run(
          node.body,
          {
            ...vars,
            this: item,
            "@index": index,
            "@first": index === 0,
            "@last": index === list.length - 1,
          },
          source,
        );
      });
    } else {
      const pass = truthy(evaluate(node.condition, vars, source, node.at));
      const branch = (node.kind === "if" ? pass : !pass) ? node.whenTrue : node.whenFalse;
      out += run(branch, vars, source);
    }
  }
  return out;
}

/** Renders a template with `vars`. `source` names it in errors. */
export function render(template: string, vars: Vars, source = "template"): string {
  return run(parse(template, source), vars, source);
}
