// The templates that come with groundwork. A project can copy one into its own templates folder
// (`groundwork templates eject <name>`) and change it there, or add templates of its own.
import { posix } from "node:path";
import type { Template } from "./engine.ts";
import type { Vars } from "./render.ts";

const job: Template = {
  name: "job",
  description: "A typed background job, enqueued in your transaction",
  source: "built-in",
  nameHint: "the job's type, such as email.receipt",
  prompts: [
    {
      name: "maxAttempts",
      message: "Attempts before it counts as failed",
      type: "text",
      default: "5",
      pattern: "^[1-9][0-9]*$",
    },
  ],
  files: [
    {
      path: "{{paths.jobs}}/{{kebab}}.ts",
      content: `{{#if deps.zod}}
import { z } from "zod";
{{/if}}
import { gw } from "{{imports.groundwork}}";

/**
 * {{title}}.
 *
 * Enqueue it in the transaction that makes the change, so it only runs if that commits:
 * \`await {{camel}}.enqueue({ id }, { tx })\`. A worker runs it once it has imported this file.
 */
export const {{camel}} = gw.jobs.define("{{type}}", {
{{#if deps.zod}}
  schema: z.object({ id: z.string() }),
{{/if}}
  maxAttempts: {{maxAttempts}},
  async run({ id }{{#unless deps.zod}}: { id: string }{{/unless}}, { signal, attempt }) {
    signal.throwIfAborted();
    // The work goes here. Pass \`signal\` to anything that takes one (fetch, queries) so a stopping
    // worker or a timeout cancels it. A thrown error is retried with backoff.
    console.info(\`{{type}} \${id}, attempt \${attempt}\`);
  },
});
`,
    },
  ],
  next: [
    "Import {{paths.jobs}}/{{kebab}}.ts where your worker starts, so it can run {{type}}.",
    "Enqueue it in your transaction: await {{camel}}.enqueue({ id }, { tx })",
  ],
};

const schedule: Template = {
  name: "schedule",
  description: "A schedule: every few minutes, or cron slots in a time zone",
  source: "built-in",
  nameHint: "the schedule's name, such as reports.nightly",
  prompts: [
    {
      name: "kind",
      message: "How often",
      type: "select",
      choices: [
        { value: "every", label: "Every so often", hint: "every 15m, 1h, 1d" },
        { value: "cron", label: "Cron slots", hint: "0 9 * * 1-5 in a time zone" },
      ],
      default: "every",
    },
    {
      name: "every",
      message: "Every",
      type: "text",
      default: "1h",
      when: 'kind == "every"',
      pattern: "^[0-9]+(ms|s|m|h|d|w)$",
    },
    {
      name: "cron",
      message: "Cron expression",
      type: "text",
      default: "0 9 * * *",
      when: 'kind == "cron"',
    },
    {
      name: "timezone",
      message: "Time zone",
      type: "text",
      default: "{{env.timezone}}",
      when: 'kind == "cron"',
    },
  ],
  files: [
    {
      path: "{{paths.jobs}}/{{kebab}}.ts",
      content: `import { gw } from "{{imports.groundwork}}";

/**
 * {{title}}: one run per tick, however many workers run. A worker runs it once it has imported
 * this file. To run it now: \`groundwork schedules trigger {{type}}\`.
 */
gw.jobs.schedule(
  "{{type}}",
{{#if kind == "cron"}}
  { cron: "{{cron}}", timezone: "{{timezone}}" },
{{else}}
  { every: "{{every}}" },
{{/if}}
  async ({ scheduledAt }) => {
    // The work for the tick at \`scheduledAt\`. What you return is stored as the run's result.
    return { at: scheduledAt.toISOString() };
  },
);
`,
    },
  ],
  next: ["Import {{paths.jobs}}/{{kebab}}.ts where your worker starts."],
};

const settings: Template = {
  name: "settings",
  description: "Settings per guild, user or team over defaults, checked and audited",
  source: "built-in",
  nameHint: "what they're for, such as guild or notifications",
  files: [
    {
      path: "{{paths.settings}}/{{kebab}}.ts",
      content: `{{#if deps.zod}}
import { z } from "zod";
{{/if}}
import { gw } from "{{imports.groundwork}}";

{{#if deps.zod}}
export const {{camel}}Schema = z.object({
  enabled: z.boolean(),
});

export type {{pascal}}Settings = z.infer<typeof {{camel}}Schema>;
{{else}}
export interface {{pascal}}Settings {
  readonly enabled: boolean;
}
{{/if}}

/**
 * {{title}} settings for each scope, such as a guild, user or team id:
 * \`await {{camel}}Settings.get(id)\`. Only what a scope changes is stored; the rest comes from
 * \`defaults\`. Change them with \`{{camel}}Settings.patch(id, { enabled: true }, { actor })\`.
 */
export const {{camel}}Settings = gw.settings.define{{#unless deps.zod}}<{{pascal}}Settings>{{/unless}}("{{kebab}}", {
{{#if deps.zod}}
  schema: {{camel}}Schema,
{{/if}}
  defaults: { enabled: false },
  cache: "30s",
});
`,
    },
  ],
  next: ["Your groundwork instance needs the settings table: export it from groundworkTables()."],
};

const table: Template = {
  name: "table",
  description: "A Drizzle table in your schema, exported from its index",
  source: "built-in",
  nameHint: "the table, plural, such as invoices",
  files: [
    {
      path: "{{paths.schema}}/{{kebab}}.ts",
      content: `import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** {{title}}. After a change here, generate a migration with drizzle-kit. */
export const {{camel}} = pgTable(
  "{{snake}}",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("{{snake}}_created_at_idx").on(t.createdAt)],
);

export type {{singularPascal}} = typeof {{camel}}.$inferSelect;
export type New{{singularPascal}} = typeof {{camel}}.$inferInsert;
`,
    },
  ],
  inject: [{ path: "{{paths.schemaIndex}}", content: 'export * from "{{schemaImport}}";' }],
  next: ["Generate the migration: npx drizzle-kit generate"],
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** A call with one argument per line, indented `depth` levels. */
function call(name: string, args: readonly string[], depth: number): string {
  const indent = "  ".repeat(depth + 1);
  const lines = args.map((arg) => `${indent}${arg},`);
  return [`${name}(`, ...lines, `${"  ".repeat(depth)})`].join("\n");
}

function routeContent(vars: Vars): string {
  const methods = (Array.isArray(vars.methods) ? vars.methods : ["GET"]).map(String);
  const auth = vars.auth === true;
  const rate = vars.rateLimit === true;
  const idempotent = auth && vars.idempotency === true;
  const scope = String(vars.scope ?? "");
  const imports = vars.imports as Vars;
  const helpers = [
    auth && "withApiKey",
    rate && "withRateLimit",
    idempotent && "withIdempotency",
    rate && !auth && "clientIp",
  ].filter(Boolean);
  const lines: string[] = [];
  if (helpers.length > 0)
    lines.push('import { createRouteHelpers } from "@vantedev/groundwork/next";');
  if (rate && !auth) lines.push('import { ipSubject } from "@vantedev/groundwork/rate-limit";');
  if (helpers.length > 0) lines.push(`import { gw } from "${String(imports.groundwork)}";`, "");
  if (helpers.length > 0) {
    lines.push(
      `const { ${helpers.join(", ")} } = createRouteHelpers(gw, {`,
      "  // Where the client's IP comes from: set it to your host, or IP allowlists can't work.",
      '  trustProxy: process.env.VERCEL ? "vercel" : "none",',
      "});",
      "",
    );
  }
  if (rate) {
    lines.push(
      `/** ${auth ? "Per API key" : "Per client IP"}: 60 requests a minute. */`,
      `const limit = gw.rateLimit.rule({ name: "api:${String(vars.kebab)}", limit: 60, window: "1m" });`,
      "",
    );
  }
  for (const method of methods) {
    const writes = method === "POST" || method === "PUT" || method === "PATCH";
    const usesKey = auth && method === "GET";
    const body = writes
      ? [
          "const body: unknown = await request.json().catch(() => null);",
          `return Response.json({ received: body }, { status: ${method === "POST" ? 201 : 200} });`,
        ]
      : method === "DELETE"
        ? ["return new Response(null, { status: 204 });"]
        : [`return Response.json({ ${usesKey ? "key: apiKey.id" : "ok: true"} });`];
    // with no wrapper around it, nothing types the handler's parameters
    const typed = helpers.length === 0 ? ": Request" : "";
    const params = `${writes ? "request" : "_request"}${typed}${usesKey ? ", { apiKey }" : ""}`;
    // wrappers from the outside in, each with the arguments before its handler
    const wrappers: [string, string[]][] = [];
    if (auth) {
      const needed = method === "GET" ? scope.replace(/:write$/, ":read") : scope;
      wrappers.push(["withApiKey", [`["${needed}"]`]]);
    }
    if (rate) {
      wrappers.push([
        "withRateLimit",
        [
          "limit",
          auth
            ? "(_request, { apiKey }) => apiKey.id"
            : "(request) => ipSubject(clientIp(request))",
        ],
      ]);
    }
    if (idempotent && method !== "GET") {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: generated code, with its own template literal
      const perKey = "{ scope: (_request, { apiKey }) => `apikey:${apiKey.id}` }";
      wrappers.push(["withIdempotency", [perKey]]);
    }
    const handler = (depth: number) => {
      const indent = "  ".repeat(depth + 1);
      const lines = body.map((line) => `${indent}${line}`);
      return [`async (${params}) => {`, ...lines, `${"  ".repeat(depth)}}`].join("\n");
    };
    const build = (index: number, depth: number): string => {
      const wrapper = wrappers[index];
      if (!wrapper) return handler(depth);
      return call(wrapper[0], [...wrapper[1], build(index + 1, depth + 1)], depth);
    };
    lines.push(`export const ${method} = ${build(0, 0)};`, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const route: Template = {
  name: "route",
  description: "A Next.js route with an API key, rate limit and idempotency",
  source: "built-in",
  presets: ["next"],
  nameHint: "the route's path under the API folder, such as posts or posts/[id]",
  prompts: [
    {
      name: "methods",
      message: "Methods",
      type: "multiselect",
      choices: [...METHODS],
      default: ["GET", "POST"],
    },
    { name: "auth", message: "Require an API key?", type: "confirm", default: true },
    {
      name: "scope",
      message: "API key scope (GET asks for :read in its place)",
      type: "text",
      default: "{{base}}:write",
      when: "auth",
    },
    { name: "rateLimit", message: "Rate limit it?", type: "confirm", default: true },
    {
      name: "idempotency",
      message: "Make writes safe to retry with Idempotency-Key?",
      type: "confirm",
      default: true,
      when: "auth",
    },
  ],
  files: [{ path: "{{paths.routes}}/{{path}}/route.ts", content: routeContent }],
  next: [
    "{{#if auth}}Declare its scopes in apiKeys.scopes of your groundwork instance, or withApiKey won't compile.{{/if}}",
  ],
};

const feature: Template = {
  name: "feature",
  description: "A feature folder: input schema, service in a transaction, server action",
  source: "built-in",
  presets: ["next"],
  nameHint: "the feature, plural, such as invoices",
  prompts: [
    { name: "audit", message: "Record changes in the audit log?", type: "confirm", default: true },
    { name: "job", message: "Enqueue a job when one is created?", type: "confirm", default: false },
  ],
  files: [
    {
      path: "{{paths.features}}/{{kebab}}/schema.ts",
      content: `import { z } from "zod";

/** What it takes to create a {{singular}}, checked on the server. */
export const {{singularCamel}}Input = z.object({
  name: z.string().trim().min(1).max(200),
});

export type {{singularPascal}}Input = z.infer<typeof {{singularCamel}}Input>;
`,
    },
    {
      path: "{{paths.features}}/{{kebab}}/service.ts",
      content: `{{#if imports.db == imports.groundwork}}
import { db{{#if audit}}, gw{{/if}} } from "{{imports.groundwork}}";
{{else}}
import { db } from "{{imports.db}}";
{{#if audit}}
import { gw } from "{{imports.groundwork}}";
{{/if}}
{{/if}}
{{#if job}}
import { {{singularCamel}}Created } from "./jobs{{ext}}";
{{/if}}
import type { {{singularPascal}}Input } from "./schema{{ext}}";

/** Who makes a change{{#if audit}}, for the audit log{{/if}}. */
export interface Actor {
  readonly type: "user";
  readonly id: string;
}

/** Creates a {{singular}}. Everything in the transaction commits together, or not at all. */
export async function create{{singularPascal}}(input: {{singularPascal}}Input, actor: Actor) {
  return db.transaction(async (tx) => {
    // Insert your rows with \`tx\`: await tx.insert({{camel}}).values({ ...input, createdBy: actor.id })
{{#if audit}}
    await gw.audit.record(
      { actor, action: "{{kebab}}.create", metadata: { name: input.name } },
      { tx },
    );
{{/if}}
{{#if job}}
    await {{singularCamel}}Created.enqueue({ name: input.name }, { tx });
{{/if}}
{{#unless audit}}
{{#unless job}}
    void tx;
{{/unless}}
{{/unless}}
    return { ...input, createdBy: actor.id };
  });
}
`,
    },
    {
      path: "{{paths.features}}/{{kebab}}/actions.ts",
      content: `"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { {{singularCamel}}Input } from "./schema{{ext}}";
import { type Actor, create{{singularPascal}} } from "./service{{ext}}";

/** Who's signed in. Wire this to your auth before using the action. */
async function currentActor(): Promise<Actor> {
  throw new Error("Connect currentActor() in {{paths.features}}/{{kebab}}/actions.ts to your auth.");
}

/** For \`useActionState\` and forms: checks the input, then creates the {{singular}}. */
export async function create{{singularPascal}}Action(_state: unknown, form: FormData) {
  const parsed = {{singularCamel}}Input.safeParse(Object.fromEntries(form));
  if (!parsed.success) {
    return { ok: false as const, errors: z.flattenError(parsed.error).fieldErrors };
  }
  await create{{singularPascal}}(parsed.data, await currentActor());
  revalidatePath("/");
  return { ok: true as const };
}
`,
    },
    {
      path: "{{paths.features}}/{{kebab}}/jobs.ts",
      when: "job",
      content: `import { gw } from "{{imports.groundwork}}";

/** Runs after a {{singular}} is created, once its transaction commits. */
export const {{singularCamel}}Created = gw.jobs.define("{{kebab}}.created", {
  async run({ name }: { name: string }, { signal }) {
    signal.throwIfAborted();
    console.info(\`{{singular}} created: \${name}\`);
  },
});
`,
    },
  ],
  next: [
    '{{#if audit}}Add "{{kebab}}.create" to audit.actions in your groundwork instance.{{/if}}',
    "Connect currentActor() in actions.ts to your auth.",
  ],
};

function workerContent(vars: Vars): string {
  const file = String((vars.file as Vars).path);
  const ext = String(vars.ext);
  const jobFiles = (Array.isArray(vars.jobFiles) ? vars.jobFiles : []).map(String);
  const imports = jobFiles.map((target) => {
    let specifier = posix.relative(posix.dirname(file), target);
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    return `import "${ext ? specifier : specifier.replace(/\.tsx?$/, "")}";`;
  });
  return `import { gw } from "${String((vars.imports as Vars).groundwork)}";
// The files that define jobs and schedules: a worker runs only the types it has imported.
${imports.length > 0 ? imports.join("\n") : '// import "../src/jobs/email-receipt.ts";'}

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => controller.abort());
}

console.info("Worker started. Ctrl+C stops it once the running jobs finish.");
const summary = await gw.jobs.work({ concurrency: 4, signal: controller.signal });
console.info(\`Worker stopped: \${summary.completed} jobs done, \${summary.failed} failed.\`);
`;
}

const worker: Template = {
  name: "worker",
  description: "A worker process that runs your jobs and stops cleanly",
  source: "built-in",
  nameHint: "the script's name",
  defaultName: "worker",
  files: [{ path: "{{paths.scripts}}/{{kebab}}.ts", content: workerContent }],
  next: ["Run it: bun {{paths.scripts}}/{{kebab}}.ts (or node, with Node 22.18+)"],
};

const jobsRoute: Template = {
  name: "jobs-route",
  description: "A cron route that runs due jobs, for serverless hosts",
  source: "built-in",
  presets: ["next"],
  nameHint: "the route's path under the API folder",
  defaultName: "jobs",
  files: [
    {
      path: "{{paths.routes}}/{{path}}/route.ts",
      content: `import { jobsRoute } from "@vantedev/groundwork/next";
import { gw } from "{{imports.groundwork}}";
// Import the files that define jobs and schedules, so this route runs them.

/** Runs due jobs and schedules for a while. Vercel Cron calls it with CRON_SECRET. */
export const GET = jobsRoute(gw, { secret: () => process.env.CRON_SECRET ?? "" });
export const POST = GET;
`,
    },
  ],
  next: [
    'Call it from cron: in vercel.json, "crons": [{ "path": "/api/{{path}}", "schedule": "* * * * *" }]',
    "Set CRON_SECRET (openssl rand -base64 32).",
  ],
};

export const BUILTIN_TEMPLATES: readonly Template[] = [
  job,
  schedule,
  settings,
  table,
  route,
  feature,
  worker,
  jobsRoute,
];
