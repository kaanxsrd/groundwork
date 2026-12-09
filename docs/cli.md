# The groundwork CLI

The package comes with a `groundwork` command. It generates the files you'd otherwise copy from these docs (jobs, schedules, routes, feature folders, tables), runs your project's own templates, checks the setup from the env to the tables, and lets you work the queue, the audit log, API keys and locks from a terminal, and watch most of it in a live dashboard.

```sh
npx @vantedev/groundwork            # a menu of the common things to do
npx @vantedev/groundwork make       # asks what to generate
npx @vantedev/groundwork ui         # the live dashboard
npx @vantedev/groundwork doctor     # checks the env, database, tables and jobs
```

Give it a script to make it shorter. A script finds the command your project installed, so `npm run gw -- make job email.receipt`, `pnpm gw make job email.receipt` and `bun gw make job email.receipt` all run it:

```json filename="package.json"
{ "scripts": { "gw": "groundwork" } }
```

Spell out `@vantedev/groundwork` with `npx` and `bunx`: an unrelated npm package is called `groundwork`, and `npx groundwork` offers to install it wherever this one's command isn't linked, such as the root of a workspace whose packages each have their own dependencies.

With Bun, `bunx @vantedev/groundwork` works too, and `bunx --bun @vantedev/groundwork` connects through Bun's built-in Postgres client. Under Node it uses the `postgres` or `pg` package your project already has. It needs no other dependencies.

## Setup

The CLI works without setup. It finds the project from the folder you're in (the nearest `groundwork.config.json`, or else the nearest `package.json`), then reads the source to find:

- the file that calls `createGroundwork` and the one that creates your Drizzle `db`, and how the rest of the code imports them (an `@/` alias from `tsconfig.json`, a workspace package such as `@repo/db`, or a relative path);
- your schema folder, from `drizzle.config` or a `schema/index.ts`, and the table prefix you gave `groundworkTables()`;
- the API key namespace from `createGroundwork`, and whether it's a Next.js app or a backend.

`groundwork init` writes what it found to `groundwork.config.json` and asks you to check each value. With the file, each run starts faster, and you can change anything it guessed:

```json
{
  "preset": "next",
  "paths": {
    "jobs": "src/jobs",
    "features": "src/features",
    "routes": "src/app/api",
    "schema": "src/db/schema",
    "schemaIndex": "src/db/schema/index.ts",
    "settings": "src/settings",
    "scripts": "scripts"
  },
  "imports": { "groundwork": "@/lib/groundwork", "db": "@/lib/db" },
  "importExtensions": false,
  "database": { "url": "DATABASE_URL", "envFiles": [".env.local", ".env"] },
  "tables": { "prefix": "gw_" },
  "secret": "GROUNDWORK_SECRET",
  "apiKeys": { "namespace": "acme" },
  "format": "auto",
  "templates": ".groundwork/templates"
}
```

| Field | What it's for |
| --- | --- |
| `preset` | `next` or `backend`. `next` adds the route, feature and jobs-route templates. |
| `paths` | Where generated files go, relative to the config's folder. `schemaIndex` is the file a new table's export is added to. |
| `imports` | How generated files import your groundwork instance and database. A package or alias is used as it is; a path starting with `./` is relative to the config's folder and becomes relative to each generated file. |
| `importExtensions` | Relative imports end in `.ts`, for Bun and `allowImportingTsExtensions`. Defaults to `true` for `backend`. |
| `database` | The environment variable with the connection URL, and the env files to read it from. A variable already set in the environment wins. |
| `tables` | The prefix and Postgres schema you gave `groundworkTables()`. |
| `secret` | The environment variable with your app's secret. `keys` needs the same secret as the app: keys are stored as HMACs of it. |
| `apiKeys.namespace` | The start of every key, as in `createGroundwork`. |
| `format` | Formats generated files with your project's Biome or Prettier (`auto`), one of them, or `none`. Biome also sorts their imports, as `biome ci` wants them. |
| `templates` | The folder with your own templates. |
| `builtins` | The built-in templates `make` offers: `true` (the default) for all of them, `false` for none, or a list such as `["table"]`. |

`paths` can hold any other folder your templates need: `"paths": { "bot": "apps/bot" }` is `{{paths.bot}}` in a template.

Every command takes `--cwd <dir>` (or `-C`) to run in another folder, `--config <file>`, `--json` for scripts, `--no-color`, and `--yes` (`-y`) to take the defaults instead of asking. Without a terminal (CI, a pipe) it never asks: it takes the defaults, or tells you which flag answers the question.

## Generating files

```sh
groundwork make                        # pick a template, then answer its questions
groundwork make job email.receipt
groundwork make route posts/[id] --set methods=GET,PATCH,DELETE
groundwork make feature invoices --set job=true --dry-run --print
```

`make` (also `g`, `generate` or `new`) takes a template and a name, asks for the rest, shows what it will write, and writes it. It never overwrites a file without `--force`, and nothing is written when any file would conflict. `--set key=value` answers a question in advance (`true`/`false` for yes-or-no questions, commas for lists and several choices); `--dry-run` shows what would change, and `--print` adds the contents. Afterwards it formats the files with your Biome or Prettier and says what's left to do, such as declaring a new audit action.

The built-in templates:

| Template | What you get |
| --- | --- |
| `job` | A typed job with `gw.jobs.define`, with a zod schema when the project has zod. Asks for the attempts. |
| `schedule` | A schedule that runs every few minutes, hours or days, or at cron slots in a time zone (your machine's by default). |
| `settings` | `gw.settings.define` with defaults and a schema, for settings per guild, user or team. |
| `table` | A Drizzle table with an id and timestamps, its row types, and its export added to your schema's index. |
| `route` (Next.js) | A route handler for the methods you pick, with an API key (GET asks for the `:read` scope, writes for `:write`), a rate limit per key or per IP, and idempotent writes. |
| `feature` (Next.js) | A feature folder: a zod input schema, a service that changes things in one transaction and records them in the audit log, and a server action for forms. Optionally a job enqueued in the same transaction. |
| `jobs-route` (Next.js) | The cron route that runs due jobs on serverless hosts, and the `vercel.json` line that calls it. |
| `worker` | A worker script that imports every file defining jobs or schedules, and stops cleanly on Ctrl+C or SIGTERM. |

Names can be in any style. `send-welcome`, `sendWelcome` and `send_welcome` all give `send-welcome.ts` exporting `sendWelcome`. A job or schedule keeps its dots (`email.receipt`), and a route keeps its folders and parameters (`posts/[id]`, `(admin)/users`).

The generated code is the code these docs recommend, and the CLI's own tests generate every template into a Next.js app and a Bun backend and typecheck them under `strict`, `exactOptionalPropertyTypes` and `noUnusedLocals`.

## Your own templates

Anything you make more than twice can be a template: a Discord command, a tRPC router, a React component. Each template is a folder in `.groundwork/templates`:

```text
.groundwork/templates/command/
  template.json
  files/
    src/commands/{{group}}/{{kebab}}.ts.tpl
```

`groundwork templates new <name>` starts one. `files/` mirrors the project: each file lands at the same path, with `{{variables}}` in its name and contents and a `.tpl` ending dropped. `template.json` holds the rest, all optional but `description`:

```json
{
  "description": "A slash command",
  "nameHint": "the command, such as remind",
  "prompts": [
    { "name": "group", "message": "Group", "type": "select", "choices": ["general", "moderation", "fun"] },
    { "name": "guildOnly", "message": "Only in servers?", "type": "confirm", "default": true },
    { "name": "summary", "message": "Description", "type": "text", "default": "{{title}}" },
    { "name": "aliases", "message": "Aliases", "type": "list", "pattern": "^[a-z-]+$" }
  ],
  "inject": [
    {
      "path": "src/commands/index.ts",
      "content": "export * from \"./{{group}}/{{kebab}}{{ext}}\";",
      "after": "// commands"
    }
  ],
  "next": ["Deploy the commands: bun run deploy-commands"]
}
```

- **Prompts** are `text`, `confirm`, `select`, `multiselect` or `list`, which is text separated by commas (`aliases`, `params`, form fields) and gives a list to loop over. A default can use the variables before it (`"{{kebab}}:write"`), `when` asks only when a variable (or `kind == "cron"`) is true, and `pattern` checks text, or each item of a list, against a regular expression.
- **`inject`** adds lines to a file that exists, after or before the first line containing some text (or matching `/a regex/`), or at the end. It's skipped when the lines are already there, so running a template twice is safe. `create: true` makes the file when it's missing.
- **`files`** in `template.json` lists files by hand, `{ "path": "{{paths.bot}}/src/{{kebab}}.ts", "from": "command.ts.tpl", "when": "tests" }`: for a path that comes from the config, or a file that's only written sometimes. Keep their sources outside `files/`, which is written whole.
- **`next`** lines are shown after writing.

A template of yours with the same name as a built-in one replaces it, and `groundwork templates eject job` copies a built-in template into your folder to change it there. `groundwork templates` lists what `make` can use in this project, and `groundwork templates show <name>` shows a template's questions and files.

### Template syntax

| Syntax | Gives |
| --- | --- |
| `{{camel}}` | A variable. Dotted paths work: `{{paths.jobs}}`, `{{imports.groundwork}}`. |
| `{{group \| pascal}}` | A filter: `kebab`, `camel`, `pascal`, `snake`, `constant`, `title`, `lower`, `upper`. Filters chain: `{{this \| title \| json}}`. |
| `{{description \| json}}` | An answer as a quoted string literal, so quotes in it can't break the code. Biome or Prettier then gives it your quote style. |
| `{{#if guildOnly}}…{{else}}…{{/if}}` | A condition, also `{{#unless …}}` and `{{#if kind == "cron"}}` (or `!=`). |
| `{{#each methods}}{{this}}{{/each}}` | A loop, with `{{@index}}`, `{{@first}}` and `{{@last}}`. |

A block tag alone on its line takes the line with it, so conditions leave no blank lines. A variable that doesn't exist is an error that names the file and line, except under `deps`, where a missing dependency is just false.

Every template gets these variables:

| Variable | For `make job sendWelcome-email` |
| --- | --- |
| `name` | `sendWelcome-email`, as given |
| `kebab`, `camel`, `pascal`, `snake`, `constant`, `title` | `send-welcome-email`, `sendWelcomeEmail`, `SendWelcomeEmail`, `send_welcome_email`, `SEND_WELCOME_EMAIL`, `Send welcome email` |
| `path`, `base` | The name with its folders (`posts/[id]`), and its last folder that isn't a parameter (`posts`) |
| `type` | A job type: the name in kebab case, or as given when it has dots |
| `singular`, `singularCamel`, `singularPascal` | For a plural name such as `invoices`: `invoice`, `invoice`, `Invoice` |
| `imports.groundwork`, `imports.db` | How this file imports your instance and database |
| `ext` | `.ts` when relative imports take an extension, otherwise empty |
| `paths.*`, `preset`, `tables.prefix` | From the config |
| `deps.<package>` | `true` when the project depends on the package: `{{#if deps.zod}}` |
| `env.timezone` | Your machine's time zone |
| `file.path` | The file being written |

## Checking the setup

```sh
groundwork doctor
groundwork doctor --notify    # also checks that LISTEN/NOTIFY gets through
```

`doctor` checks, in order:

- the database URL and the secret are set, and the secret is long enough (it never prints either: the URL shows as `user@host:port/database`);
- the database answers, how fast, and that it's PostgreSQL 16 or newer;
- every groundwork table, column by column against what this version expects, which catches a migration you didn't generate after an upgrade;
- jobs waiting for more than 5 minutes (is a worker running?), jobs running past their lease, failures in the last 24 hours, and schedules that are behind or failing;
- with `--notify`, a `NOTIFY` sent and received on a `LISTEN`, which fails behind a transaction pooler.

It exits 1 when a check fails, so it can run before a deploy, and `--json` gives the checks as data.

## Jobs and schedules

```sh
groundwork jobs                                   # pending, running and failed per type
groundwork jobs list --status failed --since 1d
groundwork jobs show 0193a2b4                     # the first characters of the id are enough
groundwork jobs retry --failed --type email.receipt
groundwork jobs cancel 0193a2b4 7f3e9c01
groundwork jobs enqueue email.receipt --payload '{"orderId":"o_123"}' --delay 5m
groundwork jobs prune --completed 7d --failed 30d

groundwork schedules                              # when each runs next, and how it's doing
groundwork schedules trigger reports.nightly      # due now: the next worker to poll runs it
```

`retry` runs a failed or cancelled job again from attempt 1, and `--failed` retries every failed job (of `--type`, if given). `enqueue` is for trying a job out: the payload isn't checked against the job's schema, and the type's `concurrencyKey` isn't applied, since the CLI doesn't have your code; pass `--concurrency-key` to give the job one. `prune` deletes finished jobs, the only way groundwork removes them. `trigger` moves a schedule's next run to now, so any running worker runs it once and it carries on as before.

## Audit log

```sh
groundwork audit                                  # the latest 30 entries
groundwork audit --follow                         # and new ones as they come
groundwork audit --actor user:42 --since 7d
groundwork audit --entity invoice:inv_1 --json
groundwork audit -a member.ban,member.unban -q spam
```

Filters combine: `--action` (repeat it, or separate with commas), `--actor type[:id]`, `--entity type[:id]`, `--search` in summaries, entity ids and actor labels, `--request <id>`, and `--since`.

## API keys

```sh
groundwork keys                                   # every key, never the keys themselves
groundwork keys create "CI deploys" --scope posts:read,posts:write --expires 90d
groundwork keys create zapier --owner org_42 --rate-limit 600/1m
groundwork keys suspend <id> --for 1h --reason "abuse report"
groundwork keys reinstate <id>
groundwork keys revoke <id> --reason "leaked in a log"
```

`create` prints the key once: it's stored as an HMAC and can't be shown again. Keys made here work in your app as long as the CLI has the same secret and namespace, and each change is recorded in the audit log as the app records it, with the CLI as the actor. Without the rate limits table, a new key gets no per-key limit.

## Locks

```sh
groundwork locks                                  # who holds which lock, and until when
groundwork locks --all                            # with the ones nobody holds any more
groundwork locks show reports.rebuild
groundwork locks release reports.rebuild          # free it, whoever holds it
```

`release` is for a holder that's stuck but still renewing its lease. One that crashed frees its locks by itself when the lease runs out. The holder only finds out at its next renewal, so it may go on writing for a moment: [fencing tokens](locks.md#fencing-tokens) cover that. It asks first, unless `--yes` or `--json` is given.

## The dashboard

```sh
groundwork ui
```

A full-screen view with five tabs: an overview (counts, a 30-minute throughput chart, the busiest job types, schedules and recent activity), jobs, schedules, the audit log and API keys. It refreshes every 2 seconds, and at once when a job is enqueued if your driver can `LISTEN`.

| Keys | |
| --- | --- |
| `1`–`5`, `tab`, `←` `→` | Switch tabs |
| `↑` `↓`, `j` `k`, `pgup` `pgdn`, `g` `G` | Move |
| `enter` | Details of a job or audit entry; `esc` closes them |
| `/` | Search jobs by type or id, or the audit log; `esc` clears |
| `f` | Jobs: cycle the status filter |
| `R`, `c` | Jobs: retry a failed or cancelled job, cancel a pending one |
| `t` | Schedules: make it due now |
| `x`, `s`, `u` | Keys: revoke, suspend for an hour, reinstate |
| `r`, `?`, `q` | Refresh, help, quit |

Anything that changes data asks first. `groundwork ui --once --tab jobs` prints one frame and exits, for CI logs or a quick look without a terminal.

## Shell completion

```sh
eval "$(groundwork completion bash)"       # in ~/.bashrc
eval "$(groundwork completion zsh)"        # in ~/.zshrc
groundwork completion fish | source        # in ~/.config/fish/config.fish
groundwork completion powershell | Out-String | Invoke-Expression   # in $PROFILE
```

It completes commands, flags and, after `make`, the templates of the project you're in.

## Exit codes and scripting

Commands exit 0 when they succeed and 1 when they fail: a failed `doctor` check, a job that couldn't be retried or cancelled, an unknown id, a bad flag. A cancelled prompt exits 130. Errors go to stderr as one line and a hint; set `GROUNDWORK_DEBUG=1` for the stack trace. With `--json`, the result goes to stdout as JSON (one entry per line for `audit --follow`), so it can be piped to `jq`:

```sh
groundwork jobs list --status failed --json | jq -r '.[].id' | xargs groundwork jobs retry
groundwork doctor --json | jq '.checks[] | select(.status != "ok")'
```
