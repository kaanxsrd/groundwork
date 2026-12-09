import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GLOBAL_OPTIONS, parse, resolve } from "../../src/cli/args.ts";
import { ROOT } from "../../src/cli/cli.ts";
import { loadConfig, parseEnv } from "../../src/cli/config.ts";
import { CliError } from "../../src/cli/errors.ts";
import { importsFor, parseSetValue, plan, type Template } from "../../src/cli/make/engine.ts";
import { allTemplates } from "../../src/cli/make/project.ts";
import { cases, nameVars, render, singular } from "../../src/cli/make/render.ts";
import { relativeTime, shortDuration } from "../../src/cli/terminal.ts";

const scratch = join(import.meta.dir, "..", "..", "tmp", `cli-unit-${process.pid}`);

function project(name: string, files: Record<string, string>): string {
  const root = join(scratch, name);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("render", () => {
  test("variables, filters and dotted paths", () => {
    expect(
      render("{{a}} {{b | pascal}} {{c.d | constant}}", { a: 1, b: "send-email", c: { d: "x y" } }),
    ).toBe("1 SendEmail X_Y");
    expect(render("description: {{d | json}}", { d: `Who's "online"` })).toBe(
      `description: "Who's \\"online\\""`,
    );
  });

  test("if, unless, else and comparisons", () => {
    const template =
      '{{#if on}}yes{{else}}no{{/if}} {{#unless on}}off{{/unless}} {{#if kind == "cron"}}cron{{/if}}';
    expect(render(template, { on: true, kind: "cron" })).toBe("yes  cron");
    expect(render(template, { on: false, kind: "every" })).toBe("no off ");
  });

  test("each, with @index, @first and @last", () => {
    expect(
      render(
        "{{#each items}}{{#unless @first}}, {{/unless}}{{@index}}:{{this}}{{#if @last}}.{{/if}}{{/each}}",
        {
          items: ["a", "b", "c"],
        },
      ),
    ).toBe("0:a, 1:b, 2:c.");
  });

  test("a block tag alone on its line takes the line with it", () => {
    expect(render("a\n{{#if on}}\nb\n{{/if}}\nc\n", { on: true })).toBe("a\nb\nc\n");
    expect(render("a\n  {{#if on}}\nb\n  {{/if}}\nc\n", { on: false })).toBe("a\nc\n");
  });

  test("a missing dependency is false; any other unknown variable is an error", () => {
    expect(render("{{#if deps.zod}}zod{{else}}plain{{/if}}", { deps: {} })).toBe("plain");
    expect(() => render("{{nmae}}", { name: "x" }, "job.ts")).toThrow(
      "job.ts:1: unknown variable {{nmae}}",
    );
    expect(() => render("{{name | shout}}", { name: "x" })).toThrow('unknown filter "shout"');
  });

  test("unbalanced blocks name the line", () => {
    expect(() => render("a\n{{#if on}}\nb", { on: true }, "t")).toThrow(
      "t:2: {{#if}} is never closed",
    );
    expect(() => render("{{/each}}", {}, "t")).toThrow("doesn't close");
    expect(() => render("{{else}}", {}, "t")).toThrow("{{else}} outside");
  });
});

describe("names", () => {
  test("cases split words from any style", () => {
    expect(cases.kebab("sendWelcomeEmail")).toBe("send-welcome-email");
    expect(cases.camel("email.receipt")).toBe("emailReceipt");
    expect(cases.pascal("api_key-rotation")).toBe("ApiKeyRotation");
    expect(cases.snake("HTMLParser")).toBe("html_parser");
    expect(cases.title("invoices")).toBe("Invoices");
  });

  test("singular", () => {
    expect(
      ["invoices", "companies", "boxes", "status", "users", "addresses"].map(singular),
    ).toEqual(["invoice", "company", "box", "status", "user", "address"]);
  });

  test("a route path keeps its parameters, and its base skips them", () => {
    const vars = nameVars("posts/[id]/comments/[commentId]");
    expect(vars.path).toBe("posts/[id]/comments/[commentId]");
    expect(vars.base).toBe("comments");
    expect(vars.type).toBe("posts-id-comments-comment-id");
    expect(nameVars("email.receipt").type).toBe("email.receipt");
  });
});

describe("config", () => {
  test("detects a Next.js app: preset, alias imports and the schema folder", () => {
    const root = project("next", {
      "package.json": JSON.stringify({ dependencies: { next: "16", zod: "4" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
      "src/server/gw.ts":
        'export const gw = createGroundwork({ apiKeys: { namespace: "acme" } });\n',
      "src/server/db.ts": "export const db = drizzle(process.env.DATABASE_URL);\n",
      "src/server/db/schema/index.ts": 'export * from "./users";\n',
      "src/server/tables.ts": 'export const t = groundworkTables({ prefix: "app_" });\n',
    });
    const config = loadConfig(join(root, "src", "server"));
    expect(config.root).toBe(root);
    expect(config.preset).toBe("next");
    expect(config.imports).toEqual({ groundwork: "@/server/gw", db: "@/server/db" });
    expect(config.paths.schema).toBe("src/server/db/schema");
    expect(config.paths.schemaIndex).toBe("src/server/db/schema/index.ts");
    expect(config.tables.prefix).toBe("app_");
    expect(config.apiKeys.namespace).toBe("acme");
    expect(config.importExtensions).toBe(false);
    expect(config.deps.zod).toBe(true);
  });

  test("a workspace package is imported by name, and drizzle.config names the schema", () => {
    const root = project("monorepo", {
      "package.json": JSON.stringify({ name: "bot", workspaces: { catalog: { zod: "4" } } }),
      "drizzle.config.ts": 'export default { schema: "./packages/db/src/schema.ts" };\n',
      "packages/db/package.json": JSON.stringify({ name: "@repo/db" }),
      "packages/db/src/index.ts":
        "export const db = drizzle(url);\nexport const gw = createGroundwork({});\n",
    });
    const config = loadConfig(root);
    expect(config.preset).toBe("backend");
    expect(config.imports.groundwork).toBe("@repo/db");
    expect(config.paths.schema).toBe("packages/db/src/schema");
    expect(config.paths.schemaIndex).toBe("packages/db/src/schema.ts");
    expect(config.importExtensions).toBe(true);
    expect(config.deps.zod).toBe(true);
  });

  test("groundwork.config.json wins, and is found from a subfolder", () => {
    const root = project("configured", {
      "groundwork.config.json": JSON.stringify({
        preset: "next",
        paths: { jobs: "app/jobs" },
        imports: { groundwork: "~/gw", db: "~/db" },
      }),
      "package.json": "{}",
      "app/deep/x.ts": "",
    });
    const config = loadConfig(join(root, "app", "deep"));
    expect(config.file).toBe(join(root, "groundwork.config.json"));
    expect(config.paths.jobs).toBe("app/jobs");
    expect(config.imports.groundwork).toBe("~/gw");
  });

  test("extra paths are kept for templates, and builtins picks the built-in templates", () => {
    const root = project("bot-like", {
      "groundwork.config.json": JSON.stringify({
        paths: { bot: "apps/bot" },
        imports: { groundwork: "@repo/db", db: "@repo/db" },
        builtins: ["table"],
      }),
      "package.json": "{}",
    });
    const config = loadConfig(root);
    expect(config.paths.bot).toBe("apps/bot");
    expect(config.paths.jobs).toBe("jobs");
    expect(allTemplates(config).map((template) => template.name)).toEqual(["table"]);
    expect(allTemplates({ ...config, builtins: false })).toEqual([]);
    expect(allTemplates({ ...config, builtins: true }).length).toBeGreaterThan(1);
  });

  test("an --config that isn't there is an error", () => {
    expect(() => loadConfig(scratch, "nope.json")).toThrow(CliError);
  });

  test("parseEnv: quotes, export, comments and CRLF", () => {
    const text = [
      "# a comment",
      "export A=1",
      'B="two words" # trailing',
      "C='single # not a comment'",
      'D="line\\nbreak"',
      "E=",
      "  F = spaced  ",
    ].join("\r\n");
    expect(parseEnv(text)).toEqual({
      A: "1",
      B: "two words",
      C: "single # not a comment",
      D: "line\nbreak",
      E: "",
      F: "spaced",
    });
  });
});

describe("engine", () => {
  const template: Template = {
    name: "thing",
    description: "",
    source: "built-in",
    files: [
      {
        path: "src/things/{{kebab}}.ts",
        content: 'import { gw } from "{{imports.groundwork}}";\n',
      },
      { path: "src/things/{{kebab}}.test.ts", content: "test\n", when: "tests" },
    ],
    inject: [
      { path: "src/things/index.ts", content: 'export * from "./{{kebab}}";', after: "// things" },
    ],
  };

  test("plans creates and an injection after a marker, and a second injection is a no-op", () => {
    const root = project("engine", {
      "package.json": "{}",
      "src/gw.ts": "export const gw = createGroundwork({});\n",
      "src/things/index.ts": '// things\nexport * from "./old";\n',
    });
    const config = loadConfig(root);
    const vars = { ...nameVars("Big Thing"), imports: config.imports, tests: false };
    const changes = plan(template, vars, config);
    expect(changes.map((change) => [change.kind, change.path])).toEqual([
      ["create", "src/things/big-thing.ts"],
      ["update", "src/things/index.ts"],
    ]);
    expect(changes[0]?.content).toBe('import { gw } from "../gw.ts";\n');
    expect(changes[1]?.content).toBe(
      '// things\nexport * from "./big-thing";\nexport * from "./old";\n',
    );
    writeFileSync(join(root, "src/things/index.ts"), changes[1]?.content ?? "");
    expect(
      plan(template, vars, config).find((change) => change.path === "src/things/index.ts")?.kind,
    ).toBe("unchanged");
  });

  test("two injections into one file are one change, counting both", () => {
    const root = project("two-injections", {
      "package.json": "{}",
      "src/gw.ts": "export const gw = createGroundwork({});\n",
      "src/things/index.ts": "import './a';\n\nexport const all = [\n  a,\n  // things\n];\n",
    });
    const config = loadConfig(root);
    const twice: Template = {
      ...template,
      files: [],
      inject: [
        { path: "src/things/index.ts", content: "import './{{kebab}}';", before: "/^import /" },
        { path: "src/things/index.ts", content: "  {{camel}},", before: "// things" },
      ],
    };
    const vars = { ...nameVars("Big Thing"), imports: config.imports };
    const changes = plan(twice, vars, config);
    expect(changes.map((change) => [change.kind, change.path, change.added])).toEqual([
      ["update", "src/things/index.ts", 2],
    ]);
    writeFileSync(join(root, "src/things/index.ts"), changes[0]?.content ?? "");
    expect(plan(twice, vars, config).map((change) => change.kind)).toEqual(["unchanged"]);
  });

  test("a template can't write outside the project", () => {
    const root = project("escape", { "package.json": "{}" });
    const config = loadConfig(root);
    const evil: Template = {
      ...template,
      files: [{ path: "../{{kebab}}.ts", content: "" }],
      inject: [],
    };
    expect(() => plan(evil, nameVars("x"), config)).toThrow("outside the project");
  });

  test("--set values: confirms, lists and multiselects", () => {
    const prompt = (type: "confirm" | "list" | "multiselect" | "text") => ({
      name: "x",
      message: "x",
      type,
    });
    expect(parseSetValue("yes", prompt("confirm"))).toBe(true);
    expect(parseSetValue("no", prompt("confirm"))).toBe(false);
    expect(parseSetValue(" id, page,,", prompt("list"))).toEqual(["id", "page"]);
    expect(parseSetValue("", prompt("multiselect"))).toEqual([]);
    expect(parseSetValue("a, b", prompt("text"))).toBe("a, b");
  });

  test("importsFor: ./ paths become relative to each file; packages stay", () => {
    const root = project("imports", { "package.json": "{}", "src/lib/gw.ts": "" });
    const config = { ...loadConfig(root), imports: { groundwork: "./src/lib/gw", db: "@repo/db" } };
    expect(importsFor(config, "src/jobs/a.ts")).toEqual({
      groundwork: "../lib/gw.ts",
      db: "@repo/db",
    });
    expect(importsFor({ ...config, importExtensions: false }, "scripts/w.ts")).toEqual({
      groundwork: "../src/lib/gw",
      db: "@repo/db",
    });
  });
});

describe("args", () => {
  test("finds the command after global flags, and parses its options", () => {
    const { command, path, rest } = resolve(ROOT, [
      "--cwd",
      "apps/web",
      "jobs",
      "list",
      "-s",
      "failed",
      "--json",
    ]);
    expect(path.map((entry) => entry.name)).toEqual(["groundwork", "jobs", "list"]);
    const parsed = parse(command, path, rest);
    expect(parsed.values.cwd).toBe("apps/web");
    expect(parsed.values.status).toEqual(["failed"]);
    expect(parsed.values.json).toBe(true);
  });

  test("aliases work, and an unknown flag is an error with a hint", () => {
    const { command, path, rest } = resolve(ROOT, ["g", "job", "x", "--nope"]);
    expect(command.name).toBe("make");
    expect(() => parse(command, path, rest)).toThrow(CliError);
  });

  test("every command's options leave the global ones alone", () => {
    const visit = (command: typeof ROOT): void => {
      for (const name of Object.keys(command.options ?? {})) {
        expect([command.name, name in GLOBAL_OPTIONS]).toEqual([command.name, false]);
      }
      for (const sub of command.subcommands ?? []) visit(sub);
    };
    visit(ROOT);
  });
});

describe("terminal", () => {
  test("shortDuration rounds up into the next unit", () => {
    expect(
      [999, 1_000, 59_400, 59_600, 3_599_000, 86_000_000, 90_000_000].map(shortDuration),
    ).toEqual(["999ms", "1s", "59s", "1m", "1h", "1d", "1d"]);
  });

  test("relativeTime", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(relativeTime(new Date(now - 90_000), now)).toBe("2m ago");
    expect(relativeTime(new Date(now + 3_600_000), now)).toBe("in 1h");
    expect(relativeTime(null, now)).toBe("—");
  });
});

test("the package's bin points at the CLI", () => {
  const pkg = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"),
  ) as {
    bin?: Record<string, string>;
  };
  expect(pkg.bin).toEqual({ groundwork: "dist/cli/main.js" });
});
