---
"@vantedev/groundwork": minor
---

**A `groundwork` command: generators, a setup check, ops from the terminal and a live dashboard.** It comes with the package and needs no other dependencies; under Node it connects with the `postgres` or `pg` your project has, under Bun with Bun's own client.

```sh
npx @vantedev/groundwork make job email.receipt   # also schedule, settings, table, worker
npx @vantedev/groundwork make route posts/[id]    # Next.js: also feature, jobs-route
npx @vantedev/groundwork doctor                   # env, database, every column, jobs, LISTEN/NOTIFY
npx @vantedev/groundwork jobs retry --failed
npx @vantedev/groundwork ui                       # jobs, schedules, audit log and keys, live
```

- `make` writes the code the docs recommend, with your project's import style, formats it with your Biome or Prettier, and never overwrites without `--force`. It finds your groundwork instance, database and schema by itself; `groundwork init` writes them to `groundwork.config.json` to change.
- Your own templates go in `.groundwork/templates/<name>/`: a `files/` folder that mirrors the project, with `{{variables}}`, filters, conditions and loops, plus questions and lines to add to existing files in `template.json`. `builtins` in the config hides the built-in templates a project doesn't use.
- `doctor` compares every groundwork table with the columns this version expects, so a missed migration shows up before a deploy. It exits 1 when a check fails.
- `jobs`, `schedules`, `audit` and `keys` list, show, retry, cancel, enqueue, prune, trigger, follow, create, suspend and revoke, with `--json` for scripts. Keys made by the CLI are recorded in the audit log as the app records them.
- `completion` prints shell completion for bash, zsh, fish and PowerShell, including your templates' names.

See [the CLI guide](https://groundwork.vante.app/docs/cli).
