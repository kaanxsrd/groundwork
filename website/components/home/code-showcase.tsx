import { ServerCodeBlock } from "fumadocs-ui/components/codeblock.rsc";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";

/** The README's own examples, so they stay true to the API. */
const SAMPLES = [
  {
    name: "route.ts",
    code: `import { db, gw, noteCreated, withApiKey, withIdempotency } from "@/lib/groundwork";

export const POST = withApiKey(
  ["notes:write"],
  withIdempotency(
    { scope: (_request, { apiKey }) => \`apikey:\${apiKey.id}\` },
    async (request, { apiKey }) => {
      const { text } = await request.json();
      const id = crypto.randomUUID();
      await db.transaction(async (tx) => {
        // the audit entry and the job commit with your write, or not at all
        await gw.audit.record(
          { actor: { type: "api_key", id: apiKey.id }, action: "note.create", metadata: { id, text } },
          { tx },
        );
        await noteCreated.enqueue({ id }, { tx });
      });
      return Response.json({ id }, { status: 201 });
    },
  ),
);`,
  },
  {
    name: "groundwork.ts",
    code: `import { drizzle } from "drizzle-orm/postgres-js";
import { createGroundwork } from "@vantedev/groundwork";
import { createRouteHelpers } from "@vantedev/groundwork/next";
import postgres from "postgres";
import * as tables from "@/db/schema";

export const db = drizzle(postgres(process.env.DATABASE_URL ?? ""));

export const gw = createGroundwork({
  db,
  tables,
  secret: process.env.GROUNDWORK_SECRET ?? "",
  audit: { actions: ["note.create"] },
  apiKeys: { namespace: "demo", scopes: { "notes:write": "Create notes" } },
  jobs: { notify: true },
});

export const { withApiKey, withIdempotency } = createRouteHelpers(gw);`,
  },
  {
    name: "jobs.ts",
    code: `export const sendReceipt = gw.jobs.define("email.receipt", {
  schema: z.object({ orderId: z.string() }), // or any Standard Schema
  async run({ orderId }, { signal }) {
    await mailer.sendReceipt(orderId, { signal });
  },
});

await sendReceipt.enqueue({ orderId }, { tx, dedupeKey: \`receipt:\${orderId}\` });
gw.jobs.schedule("reports.nightly", { every: "1d" }, () => buildReports());
await gw.jobs.work({ concurrency: 4, signal }); // or runOnce() from a cron route`,
  },
  {
    name: "rate-limit.ts",
    code: `const login = gw.rateLimit.rule({ name: "login:ip", limit: 5, window: "15m" });
const api = gw.rateLimit.rule({ name: "api", algorithm: "token-bucket", rate: 10, per: "1s", burst: 120 });

const result = await login.check(ipSubject(ip));
if (!result.allowed) {
  return new Response("Too many attempts", { status: 429, headers: result.headers });
}`,
  },
  {
    name: "schema.ts",
    code: `import { groundworkTables } from "@vantedev/groundwork/schema";

// plain Drizzle tables: your drizzle-kit migrates them, groundwork never runs DDL
export const { rateLimits, auditLog, apiKeys, jobs, jobSchedules, idempotencyKeys } =
  groundworkTables();`,
  },
];

export function CodeShowcase() {
  return (
    <div className="relative">
      <div
        aria-hidden="true"
        className="-z-10 absolute -inset-4 rounded-[2rem] bg-gradient-to-br from-indigo-500/20 via-transparent to-sky-500/10 blur-2xl"
      />
      <Tabs
        items={SAMPLES.map((sample) => sample.name)}
        className="my-0 rounded-2xl bg-fd-card/90 font-mono shadow-2xl shadow-indigo-950/20 backdrop-blur"
      >
        {SAMPLES.map((sample) => (
          <Tab key={sample.name} value={sample.name} className="p-0">
            <ServerCodeBlock
              code={sample.code}
              lang="ts"
              themes={{ light: "github-light", dark: "github-dark" }}
              codeblock={{
                className: "rounded-none border-0 bg-transparent shadow-none [&_.line]:px-5!",
                viewportProps: { className: "py-5" },
              }}
            />
          </Tab>
        ))}
      </Tabs>
    </div>
  );
}
