import { runDaemonCli } from "./entry-cli.js";

export * from "./entry-cli.js";

if (import.meta.main) {
  runDaemonCli(process.argv.slice(2))
    .then((res) => {
      if (res.exitCode !== 0) {
        process.exit(res.exitCode);
      }
    })
    .catch((err) => {
      process.stderr.write(`[hq2d] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
