// The CLI's settings: groundwork.config.json where there is one, and what can be detected from the
// project where there isn't. Paths are relative to the project's root (the config's folder).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CliError } from "./errors.ts";

export const CONFIG_FILE = "groundwork.config.json";

export type Preset = "next" | "backend";

export interface CliConfig {
  /** The project's root: the config's folder, or the nearest folder with a package.json. */
  readonly root: string;
  /** The config file, or `null` when everything was detected. */
  readonly file: string | null;
  readonly preset: Preset;
  /** Where generated files go, relative to `root`. */
  readonly paths: {
    readonly jobs: string;
    readonly features: string;
    readonly routes: string;
    readonly schema: string;
    /** The file that exports every table, where a new table's export goes. */
    readonly schemaIndex: string;
    readonly settings: string;
    readonly scripts: string;
    /** Any other folder your templates need, as `{{paths.<name>}}`. */
    readonly [name: string]: string;
  };
  /**
   * How generated files import your code. A package or alias (`@/lib/groundwork`, `@repo/db`) is
   * used as is; a path starting with `./` is relative to `root` and becomes relative to each file.
   */
  readonly imports: { readonly groundwork: string; readonly db: string };
  /** Relative imports end in `.ts`, as Bun and `allowImportingTsExtensions` allow. */
  readonly importExtensions: boolean;
  readonly database: { readonly url: string; readonly envFiles: readonly string[] };
  readonly tables: { readonly prefix: string; readonly schema: string | null };
  /** The environment variable with groundwork's secret. */
  readonly secret: string;
  readonly apiKeys: { readonly namespace: string | null };
  /** Formats generated files with the project's formatter: `auto` finds Biome or Prettier. */
  readonly format: "auto" | "biome" | "prettier" | "none";
  /** The project's own templates, one folder each. */
  readonly templates: string;
  /** The built-in templates `make` offers: all of them for the preset, none, or these. */
  readonly builtins: boolean | readonly string[];
  /** Dependencies the project has, for templates that adapt (`deps.zod`). */
  readonly deps: Readonly<Record<string, boolean>>;
}

/** What groundwork.config.json may hold: every field is optional. */
export interface ConfigFile {
  readonly preset?: Preset;
  readonly paths?: Partial<CliConfig["paths"]>;
  readonly imports?: Partial<CliConfig["imports"]>;
  readonly importExtensions?: boolean;
  readonly database?: Partial<CliConfig["database"]>;
  readonly tables?: Partial<CliConfig["tables"]>;
  readonly secret?: string;
  readonly apiKeys?: Partial<CliConfig["apiKeys"]>;
  readonly format?: CliConfig["format"];
  readonly templates?: string;
  readonly builtins?: CliConfig["builtins"];
}

interface PackageJson {
  readonly name?: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly workspaces?: unknown;
  readonly catalog?: Record<string, string>;
}

const readJson = <T>(file: string): T => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    throw new CliError(`Couldn't read ${file}: ${(error as Error).message}`);
  }
};

/** The nearest folder from `start` upwards that has `name` in it. */
function findUp(start: string, name: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, name))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Every dependency name in package.json, workspace catalogs included. */
function dependencies(pkg: PackageJson): Record<string, boolean> {
  const names: Record<string, boolean> = {};
  const workspaces = pkg.workspaces;
  const catalog =
    typeof workspaces === "object" && workspaces !== null && "catalog" in workspaces
      ? (workspaces as { catalog?: Record<string, string> }).catalog
      : undefined;
  for (const group of [
    pkg.dependencies,
    pkg.devDependencies,
    pkg.peerDependencies,
    pkg.catalog,
    catalog,
  ]) {
    for (const name of Object.keys(group ?? {})) names[name] = true;
  }
  return names;
}

const SKIP = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  ".turbo",
  "coverage",
]);

/** TypeScript files under `root`, a few levels deep, skipping dependencies and build output. */
function sourceFiles(root: string, depth = 7): string[] {
  const found: string[] = [];
  const walk = (dir: string, level: number) => {
    if (level > depth || found.length > 5_000) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP.has(entry) || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(path, level + 1);
      else if (/\.(ts|tsx|mts)$/.test(entry) && !/\.(test|spec|d)\.tsx?$/.test(entry)) {
        if (stat.size < 300_000) found.push(path);
      }
    }
  };
  walk(root, 0);
  return found;
}

export interface Detected {
  /** The file that calls `createGroundwork`. */
  readonly instance: string | null;
  /** The file that calls `groundworkTables`. */
  readonly schema: string | null;
  /** The shallowest `schema/index.ts`. */
  readonly schemaIndex: string | null;
  /** The file that creates the Drizzle database. */
  readonly db: string | null;
  readonly prefix: string | null;
  readonly namespace: string | null;
}

/** Finds groundwork's instance, schema and database in the project's source. */
export function detect(root: string): Detected {
  let instance: string | null = null;
  let schema: string | null = null;
  let schemaIndex: string | null = null;
  let db: string | null = null;
  let prefix: string | null = null;
  let namespace: string | null = null;
  for (const file of sourceFiles(root)) {
    const isSchemaIndex = /[\\/]schema[\\/]index\.ts$/.test(file);
    if (isSchemaIndex && (schemaIndex === null || file.length < schemaIndex.length)) {
      schemaIndex = file;
    }
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (instance === null && /\bcreateGroundwork\s*\(/.test(text)) {
      instance = file;
      namespace = /namespace:\s*["'`]([a-z0-9_]+)["'`]/i.exec(text)?.[1] ?? namespace;
    }
    if (schema === null && /\bgroundworkTables\s*\(/.test(text)) {
      schema = file;
      prefix = /prefix:\s*["'`]([a-z0-9_]*)["'`]/.exec(text)?.[1] ?? null;
    }
    if (db === null && /=\s*drizzle\s*\(/.test(text)) db = file;
  }
  return { instance, schema, schemaIndex, db, prefix, namespace };
}

/** The schema in drizzle.config: a folder, or the one file drizzle-kit reads. */
function drizzleSchema(root: string): { dir: string; index: string } | null {
  for (const name of [
    "drizzle.config.ts",
    "drizzle.config.mts",
    "drizzle.config.js",
    "drizzle.config.mjs",
  ]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const match = /schema:\s*["'`]([^"'`*]+)["'`]/.exec(readFileSync(file, "utf8"));
    if (!match) continue;
    const path = (match[1] ?? "").replace(/^\.\//, "").replace(/\/$/, "");
    if (/\/index\.[mc]?[jt]s$/.test(path))
      return { dir: path.replace(/\/index\.[mc]?[jt]s$/, ""), index: path };
    // one file, such as src/db/schema.ts: new tables go in a folder next to it
    if (/\.[mc]?[jt]s$/.test(path)) return { dir: path.replace(/\.[mc]?[jt]s$/, ""), index: path };
    return { dir: path, index: `${path}/index.ts` };
  }
  return null;
}

const posix = (path: string) => path.split(sep).join("/");

/** How code in the project imports `file`: a workspace package, an `@/` alias, or `./path`. */
export function importSpecifier(root: string, file: string): string {
  const packageDir = findUp(dirname(file), "package.json");
  if (packageDir !== null && resolve(packageDir) !== resolve(root)) {
    const name = readJson<PackageJson>(join(packageDir, "package.json")).name;
    if (name) return name;
  }
  const path = posix(relative(root, file)).replace(/\.(ts|tsx|mts)$/, "");
  const tsconfig = join(root, "tsconfig.json");
  if (existsSync(tsconfig)) {
    // `@/*` mapped to `./src/*` or `./*`, as create-next-app sets it up
    const text = readFileSync(tsconfig, "utf8");
    const match = /"@\/\*"\s*:\s*\[\s*"\.?\/?([^"*]*)\*"/.exec(text);
    if (match) {
      const base = match[1] ?? "";
      if (path.startsWith(base)) return `@/${path.slice(base.length).replace(/\/index$/, "")}`;
    }
  }
  return `./${path.replace(/\/index$/, "")}`;
}

/** Reads the config, or detects one from the project. */
export function loadConfig(cwd: string, explicit?: string): CliConfig {
  const file = explicit
    ? resolve(cwd, explicit)
    : ((dir) => (dir === null ? null : join(dir, CONFIG_FILE)))(findUp(cwd, CONFIG_FILE));
  if (explicit && file !== null && !existsSync(file)) throw new CliError(`There's no ${file}.`);
  const root = file !== null ? dirname(file) : (findUp(cwd, "package.json") ?? resolve(cwd));
  const user: ConfigFile = file !== null ? readJson<ConfigFile>(file) : {};
  const pkg = existsSync(join(root, "package.json"))
    ? readJson<PackageJson>(join(root, "package.json"))
    : {};
  const deps = dependencies(pkg);
  const preset: Preset = user.preset ?? (deps.next ? "next" : "backend");
  const src = existsSync(join(root, "src")) ? "src" : ".";
  const under = (path: string) => (src === "." ? path : `${src}/${path}`);

  // detection reads the source, so only when the config leaves something out
  const needsDetection =
    user.imports?.groundwork === undefined ||
    user.imports?.db === undefined ||
    user.paths?.schema === undefined;
  const found = needsDetection
    ? detect(root)
    : { instance: null, schema: null, schemaIndex: null, db: null, prefix: null, namespace: null };
  const fromDrizzle = user.paths?.schema === undefined ? drizzleSchema(root) : null;
  const schemaDir =
    user.paths?.schema ??
    fromDrizzle?.dir ??
    (found.schemaIndex ? posix(relative(root, dirname(found.schemaIndex))) : null) ??
    (found.schema ? posix(relative(root, dirname(found.schema))) : under("db/schema"));

  const groundworkImport =
    user.imports?.groundwork ??
    (found.instance ? importSpecifier(root, found.instance) : `@/${under("lib/groundwork")}`);
  return {
    root,
    file,
    preset,
    paths: {
      ...user.paths,
      jobs: user.paths?.jobs ?? under("jobs"),
      features: user.paths?.features ?? under("features"),
      routes: user.paths?.routes ?? under("app/api"),
      schema: schemaDir,
      schemaIndex:
        user.paths?.schemaIndex ??
        (fromDrizzle && fromDrizzle.dir === schemaDir
          ? fromDrizzle.index
          : `${schemaDir}/index.ts`),
      settings: user.paths?.settings ?? under("settings"),
      scripts: user.paths?.scripts ?? "scripts",
    },
    imports: {
      groundwork: groundworkImport,
      db: user.imports?.db ?? (found.db ? importSpecifier(root, found.db) : groundworkImport),
    },
    importExtensions: user.importExtensions ?? preset === "backend",
    database: {
      url: user.database?.url ?? "DATABASE_URL",
      envFiles: user.database?.envFiles ?? [".env.local", ".env"],
    },
    tables: {
      prefix: user.tables?.prefix ?? found.prefix ?? "gw_",
      schema: user.tables?.schema ?? null,
    },
    secret: user.secret ?? "GROUNDWORK_SECRET",
    apiKeys: { namespace: user.apiKeys?.namespace ?? found.namespace ?? null },
    format: user.format ?? "auto",
    templates: user.templates ?? ".groundwork/templates",
    builtins: user.builtins ?? true,
    deps,
  };
}

/** Parses a .env file: `KEY=value`, quotes, `export`, and `#` comments. */
export function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const pattern =
    /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.]*)[ \t]*=[ \t]*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[^\n#]*)/gm;
  for (const match of text.replaceAll("\r\n", "\n").matchAll(pattern)) {
    const key = match[1];
    let value = (match[2] ?? "").trim();
    if (key === undefined) continue;
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replaceAll("\\n", "\n").replaceAll('\\"', '"');
    }
    values[key] = value;
  }
  return values;
}

/** Loads the config's env files into `process.env`, never overriding what's already set. */
export function loadEnv(config: CliConfig): string[] {
  const loaded: string[] = [];
  for (const name of config.database.envFiles) {
    const file = join(config.root, name);
    if (!existsSync(file)) continue;
    const values = parseEnv(readFileSync(file, "utf8"));
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
    loaded.push(name);
  }
  return loaded;
}
