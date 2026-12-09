// `groundwork init`: writes groundwork.config.json from what it finds in the project.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../args.ts";
import { CONFIG_FILE, type ConfigFile, loadConfig, type Preset } from "../config.ts";
import { CliError } from "../errors.ts";
import { confirm, select, text } from "../prompts.ts";
import { c, print, symbols } from "../terminal.ts";

export const init: Command = {
  name: "init",
  group: "Project",
  summary: "Write groundwork.config.json for this project",
  description: [
    "Finds your groundwork instance, schema and database in the source, then writes what it found",
    "to groundwork.config.json, asking you to check each value. Without a config the CLI detects",
    "the same things every run; with one, it's fast and you can change what it guessed.",
  ].join("\n"),
  options: { force: { type: "boolean", short: "f", description: "Replace a config that's there" } },
  examples: ["groundwork init", "groundwork init --yes", "groundwork --cwd apps/web init"],
  async run(context, args) {
    const detected = loadConfig(context.cwd);
    const target = join(detected.root, CONFIG_FILE);
    if (existsSync(target) && args.values.force !== true) {
      throw new CliError(
        `${CONFIG_FILE} already exists in ${detected.root}.`,
        "Pass --force to write it again.",
      );
    }
    if (detected.file !== null && detected.root !== context.cwd && !context.json) {
      print(c.dim(`${symbols.info} Using the project at ${detected.root}`));
    }
    let preset: Preset = detected.preset;
    let groundwork = detected.imports.groundwork;
    let db = detected.imports.db;
    const paths = { ...detected.paths };
    if (context.canAsk) {
      print(c.bold(`Setting up the groundwork CLI in ${c.lavender(detected.root)}`), "");
      preset = await select<Preset>({
        message: "What kind of project is it?",
        choices: [
          { value: "next", label: "Next.js", hint: "routes, features with server actions, jobs" },
          {
            value: "backend",
            label: "Backend or bot",
            hint: "Bun or Node: jobs, workers, schedules",
          },
        ],
        default: detected.preset,
      });
      groundwork = await text({
        message: "Where's your groundwork instance (gw) imported from?",
        default: groundwork,
      });
      db = await text({ message: "And your Drizzle database (db)?", default: db });
      paths.jobs = await text({ message: "Jobs and schedules go in", default: paths.jobs });
      paths.schema = await text({ message: "Your Drizzle schema is in", default: paths.schema });
      if (preset === "next") {
        paths.routes = await text({ message: "API routes go in", default: paths.routes });
        paths.features = await text({ message: "Features go in", default: paths.features });
      }
    }
    const file: ConfigFile & { $schema?: string } = {
      preset,
      paths,
      imports: { groundwork, db },
      importExtensions: detected.importExtensions,
      database: { url: detected.database.url, envFiles: [...detected.database.envFiles] },
      tables: {
        prefix: detected.tables.prefix,
        ...(detected.tables.schema ? { schema: detected.tables.schema } : {}),
      },
      secret: detected.secret,
      ...(detected.apiKeys.namespace ? { apiKeys: { namespace: detected.apiKeys.namespace } } : {}),
      templates: detected.templates,
    };
    if (context.canAsk) {
      print("", c.dim(JSON.stringify(file, null, 2)), "");
      if (!(await confirm({ message: `Write ${CONFIG_FILE}?`, default: true }))) return 1;
    }
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`);
    context.out({ written: target, config: file }, () => [
      `${c.green(symbols.ok)} Wrote ${CONFIG_FILE}`,
      "",
      c.bold("Next"),
      `  ${c.indigo(symbols.arrow)} groundwork doctor      ${c.dim("checks the database, tables and jobs")}`,
      `  ${c.indigo(symbols.arrow)} groundwork make        ${c.dim("generates a job, route, feature, table…")}`,
      `  ${c.indigo(symbols.arrow)} groundwork ui          ${c.dim("opens the dashboard")}`,
    ]);
    return undefined;
  },
};
