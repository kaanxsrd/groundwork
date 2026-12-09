// Generates every built-in template into a small Next.js app and a small Bun backend, then
// typechecks them against groundwork's source: a generator that writes code that doesn't compile
// is worse than none.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { runCli } from "../../src/cli/cli.ts";

const repo = join(import.meta.dir, "..", "..");
const scratch = join(repo, "tmp", `cli-generate-${process.pid}`);

/** groundwork's source as seen from `root`, for tsconfig paths. */
const srcFrom = (root: string, path: string) =>
  `${relative(root, join(repo, "src")).split(sep).join("/")}/${path}`;

function files(root: string, entries: Record<string, string>): void {
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const STRICT = {
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  // as groundwork's own tsconfig: its source is typechecked along with the app
  target: "ES2024",
  lib: ["ES2024"],
  skipLibCheck: true,
  noEmit: true,
  types: ["node"],
};

const GROUNDWORK = `import { createGroundwork } from "@vantedev/groundwork";
import { db, tables } from "./db";

export const gw = createGroundwork({
  db,
  tables,
  secret: "0123456789abcdef0123456789abcdef",
  audit: { actions: ["invoices.create"] },
  apiKeys: { namespace: "demo", scopes: { "posts:read": "Read", "posts:write": "Write" } },
  jobs: {},
  settings: {},
});
`;

async function make(root: string, ...args: string[]): Promise<number> {
  return runCli(["--cwd", root, "--yes", "make", ...args, "--no-format"]);
}

function tsc(project: string): { code: number; output: string } {
  const result = Bun.spawnSync(["bun", "x", "tsc", "-p", project], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode ?? 1, output: `${result.stdout}${result.stderr}` };
}

afterAll(() => {
  if (!process.env.KEEP_CLI_SCRATCH) rmSync(scratch, { recursive: true, force: true });
});

describe("generated code typechecks", () => {
  test(
    "a Next.js app: every template",
    async () => {
      const root = join(scratch, "next");
      const src = (path: string) => srcFrom(root, path);
      files(root, {
        "package.json": JSON.stringify({
          name: "next-app",
          dependencies: { next: "16", zod: "4", "drizzle-orm": "0.45" },
        }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            ...STRICT,
            module: "esnext",
            moduleResolution: "bundler",
            paths: {
              "@/*": ["./src/*"],
              "@vantedev/groundwork": [src("index.ts")],
              "@vantedev/groundwork/*": [src("*/index.ts")],
              "next/cache": ["./stubs/next-cache.ts"],
            },
            allowImportingTsExtensions: true,
          },
          include: ["src", "scripts", "stubs"],
        }),
        "stubs/next-cache.ts": "export function revalidatePath(_path: string): void {}\n",
        "src/lib/db.ts": `import { drizzle } from "drizzle-orm/postgres-js";
import { groundworkTables } from "@vantedev/groundwork/schema";

export const tables = groundworkTables();
export const db = drizzle("postgres://localhost/app");
`,
        "src/lib/groundwork.ts": GROUNDWORK,
        "src/db/schema/index.ts": 'export { tables } from "@/lib/db";\n',
      });
      const runs: string[][] = [
        ["job", "email.receipt"],
        ["schedule", "reports.nightly", "--set", "kind=cron"],
        ["schedule", "cleanup"],
        ["settings", "guild"],
        ["table", "invoices"],
        [
          "route",
          "posts/[id]",
          "--set",
          "methods=GET,POST,PUT,PATCH,DELETE",
          "--set",
          "scope=posts:write",
        ],
        ["route", "health", "--set", "auth=false"],
        ["route", "plain", "--set", "auth=false", "--set", "rateLimit=false"],
        ["feature", "invoices", "--set", "job=true"],
        ["feature", "notes", "--set", "audit=false"],
        ["jobs-route", "jobs"],
        ["worker", "worker"],
      ];
      for (const run of runs)
        expect([run.join(" "), await make(root, ...run)]).toEqual([run.join(" "), 0]);
      expect(readFileSync(join(root, "src/db/schema/index.ts"), "utf8")).toContain(
        'export * from "./invoices";',
      );
      expect(readFileSync(join(root, "scripts/worker.ts"), "utf8")).toContain(
        'import "../src/jobs/email-receipt";',
      );
      // the feature's audit action has to exist in the instance for the code to compile
      const result = tsc(join(root, "tsconfig.json"));
      expect(result.output).toBe("");
      expect(result.code).toBe(0);
    },
    { timeout: 120_000 },
  );

  test(
    "a Bun backend with .ts imports: the backend templates",
    async () => {
      const root = join(scratch, "backend");
      files(root, {
        "package.json": JSON.stringify({
          name: "bot",
          type: "module",
          dependencies: { "drizzle-orm": "0.45" },
        }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            ...STRICT,
            module: "nodenext",
            moduleResolution: "nodenext",
            allowImportingTsExtensions: true,
            paths: {
              "@vantedev/groundwork": [srcFrom(root, "index.ts")],
              "@vantedev/groundwork/*": [srcFrom(root, "*/index.ts")],
            },
          },
          include: ["src", "scripts"],
        }),
        "src/db.ts": `import { drizzle } from "drizzle-orm/postgres-js";
import { groundworkTables } from "@vantedev/groundwork/schema";

export const tables = groundworkTables();
export const db = drizzle("postgres://localhost/bot");
`,
        "src/groundwork.ts": GROUNDWORK.replace('from "./db"', 'from "./db.ts"'),
        "src/schema/index.ts": 'export { tables } from "../db.ts";\n',
      });
      const runs: string[][] = [
        ["job", "reminders.send"],
        ["schedule", "stats.hourly"],
        ["settings", "guild"],
        ["table", "warnings"],
        ["worker", "worker"],
      ];
      for (const run of runs)
        expect([run.join(" "), await make(root, ...run)]).toEqual([run.join(" "), 0]);
      // no zod here: the job and settings fall back to plain types
      expect(readFileSync(join(root, "src/jobs/reminders-send.ts"), "utf8")).not.toContain("zod");
      expect(readFileSync(join(root, "src/schema/index.ts"), "utf8")).toContain(
        'export * from "./warnings.ts";',
      );
      expect(readFileSync(join(root, "src/jobs/stats-hourly.ts"), "utf8")).toContain(
        'from "../groundwork.ts"',
      );
      const result = tsc(join(root, "tsconfig.json"));
      expect(result.output).toBe("");
      expect(result.code).toBe(0);
    },
    { timeout: 120_000 },
  );

  test("a second run refuses to overwrite, and --force does", async () => {
    const root = join(scratch, "force");
    files(root, {
      "package.json": "{}",
      "src/lib/groundwork.ts": "export const gw = createGroundwork({});\n",
    });
    expect(await make(root, "job", "ping")).toBe(0);
    writeFileSync(join(root, "src/jobs/ping.ts"), "// changed\n");
    expect(await make(root, "job", "ping")).toBe(1);
    expect(readFileSync(join(root, "src/jobs/ping.ts"), "utf8")).toBe("// changed\n");
    expect(
      await runCli(["--cwd", root, "--yes", "make", "job", "ping", "--force", "--no-format"]),
    ).toBe(0);
    expect(readFileSync(join(root, "src/jobs/ping.ts"), "utf8")).toContain('gw.jobs.define("ping"');
    expect(existsSync(join(root, "src/jobs/ping.ts"))).toBe(true);
  });

  test(
    "a project template: lists, json, its own paths and injections, then Biome sorts the imports",
    async () => {
      const root = join(scratch, "own-template");
      const template = {
        description: "A widget",
        prompts: [
          { name: "label", message: "Label", type: "text", default: "{{title}}" },
          { name: "tags", message: "Tags", type: "list", default: "a, b", pattern: "^[a-z]+$" },
        ],
        files: [{ path: "{{paths.app}}/{{kebab}}.ts", from: "widget.ts.tpl" }],
        inject: [
          {
            path: "{{paths.app}}/main.ts",
            content: "import { {{camel}} } from './{{kebab}}.ts';",
            before: "/^import /",
          },
          { path: "{{paths.app}}/main.ts", content: "\t{{camel}}(),", before: "// widgets" },
        ],
      };
      files(root, {
        "package.json": "{}",
        // its own root, so the repository's Biome settings and ignore file don't apply
        "biome.json": JSON.stringify({
          formatter: { indentStyle: "tab" },
          javascript: { formatter: { quoteStyle: "single" } },
          assist: { actions: { source: { organizeImports: "on" } } },
        }),
        "groundwork.config.json": JSON.stringify({
          paths: { app: "apps/web" },
          imports: { groundwork: "@repo/db", db: "@repo/db" },
          builtins: false,
        }),
        ".groundwork/templates/widget/template.json": JSON.stringify(template),
        ".groundwork/templates/widget/widget.ts.tpl":
          'export const {{camel}} = () => ({ label: {{label | json}}, tags: [{{#each tags}}"{{this}}"{{#unless @last}}, {{/unless}}{{/each}}] });\n',
        "apps/web/main.ts":
          "import { a } from './a.ts';\nimport { z } from 'zod';\n\nexport const widgets = [\n\ta(),\n\t// widgets\n];\nexport { z };\n",
        "apps/web/a.ts": "export const a = () => 'a';\n",
      });
      const widget = (...sets: string[]) =>
        runCli(["--cwd", root, "--yes", "make", "widget", "big-button", ...sets]);

      // builtins: false leaves only the project's own
      expect(await runCli(["--cwd", root, "--yes", "make", "job", "ping"])).toBe(1);
      expect(await widget("--set", "tags=x, Bad")).toBe(1);
      expect(await widget("--set", `label=It's "big"`, "--set", "tags=x, y")).toBe(0);

      const made = join(root, "apps/web/big-button.ts");
      expect(readFileSync(made, "utf8")).toContain("tags: ['x', 'y']");
      const { bigButton } = (await import(made)) as { bigButton: () => { label: string } };
      expect(bigButton().label).toBe(`It's "big"`);

      const main = readFileSync(join(root, "apps/web/main.ts"), "utf8");
      // the import went in above the others; Biome put it in its place
      expect(main.split("\n").slice(0, 3)).toEqual([
        "import { z } from 'zod';",
        "import { a } from './a.ts';",
        "import { bigButton } from './big-button.ts';",
      ]);
      expect(main).toContain("\ta(),\n\tbigButton(),\n\t// widgets");

      // the lines are there already, so a second run leaves main.ts alone
      expect(await widget("--set", "tags=x, y", "--force")).toBe(0);
      expect(readFileSync(join(root, "apps/web/main.ts"), "utf8")).toBe(main);
    },
    { timeout: 60_000 },
  );
});
