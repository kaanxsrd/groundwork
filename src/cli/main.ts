#!/usr/bin/env node
// The `groundwork` command. Everything is in cli.ts, so tests can run it without a process.
import { runCli } from "./cli.ts";

process.exitCode = await runCli(process.argv.slice(2));
