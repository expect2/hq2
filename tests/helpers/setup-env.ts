import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Daemons created by tests resolve a default BoardRouter that shells out to `vercel`.
// Put a stub first on PATH so no test can post to a real Board or leave CLI processes
// running after the suite exits.
const stubBin = join(dirname(fileURLToPath(import.meta.url)), "stub-bin");
if (!process.env.PATH?.split(":").includes(stubBin)) {
  process.env.PATH = `${stubBin}:${process.env.PATH ?? ""}`;
}

// Keep test runs strictly out of the live ~/.hq2 directory and live hq2d socket (never append test traces to ~/.hq2/tui.log; fable 840 #3).
if (!process.env.HQ2_HOME) {
  process.env.HQ2_HOME = join(tmpdir(), `hq2-vitest-home-${process.pid}`);
  delete process.env.HQ2_SOCKET;
}
