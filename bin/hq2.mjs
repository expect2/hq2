#!/usr/bin/env bun
process.title = "hq2";
import { runCli } from "../src/cli/index.ts";

runCli(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
