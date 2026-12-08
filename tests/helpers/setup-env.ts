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

// Always isolate test runs from any inherited HQ2_HOME / HQ2_SOCKET (never append test traces to live ~/.hq2/tui.log; fable 840 #3, 873).
process.env.HQ2_HOME = join(tmpdir(), `hq2-vitest-home-${process.pid}`);
delete process.env.HQ2_SOCKET;

// Agents run this suite inside hq2 sessions, which export their own identity and Board target
// (BOARD_URL, BOARD_PROFILE, HQ2_SESSION_ID, …). Tests must see a clean environment, or results
// depend on which agent runs them.
for (const key of ["BOARD_URL", "BOARD_PROFILE", "HQ2_BOARD_PROFILE", "HQ2_SESSION_ID", "HQ2_SESSION_KIND", "HQ2_WORK_ID"]) {
  delete process.env[key];
}
