/**
 * One-time helper: saves the follow-up messages a running hq2d holds in memory so they
 * survive an upgrade to a daemon that persists its queues.
 *
 *   bun scripts/export-queues.ts            # writes <hq2 home>/queue-carryover.json
 *
 * Read-only against the daemon. The next hq2d to start imports the file once and renames
 * it to queue-carryover.imported.json.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hq2Client } from "../src/daemon/client.js";
import { getHq2Paths } from "../src/shared/paths.js";
import type { DaemonSnapshot } from "../src/shared/protocol.js";

const client = new Hq2Client({ autoStart: false });
let failed = false;
try {
  const snapshot = await client.call<DaemonSnapshot>("snapshot");
  const queues: Record<string, string[]> = {};
  for (const session of snapshot.sessions) {
    if ((session.queuedMessagesCount ?? 0) === 0) continue;
    try {
      const transcript = await client.call<{ queuedMessages?: string[] }>("session.getTranscript", {
        target: session.id,
        maxItems: 1,
      });
      const texts = transcript.queuedMessages ?? [];
      if (texts.length > 0) queues[session.id] = texts;
      console.log(`${session.name}: exported ${texts.length} queued message(s)`);
    } catch (err) {
      failed = true;
      console.error(`${session.name}: FAILED - ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!failed) {
    const outPath = join(getHq2Paths().home, "queue-carryover.json");
    writeFileSync(
      outPath,
      `${JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), queues }, null, 2)}\n`,
      "utf8",
    );
    console.log(`Wrote ${outPath} (${Object.keys(queues).length} session(s))`);
  } else {
    console.error("Nothing written: at least one session could not be read.");
  }
} finally {
  client.close();
}
process.exit(failed ? 1 : 0);
