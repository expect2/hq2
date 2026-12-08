#!/usr/bin/env bun
// Fake hq2 viewer for tests: speaks the same JSON-lines protocol as
// native/macos/hq2-viewer/main.swift without opening any window.
//
// Flags:
//   --log <path>    append one JSON line per received command ({ pid, cmd, url })
//   --mode <mode>   ok (default) | error-open | crash-on-open | silent
// Unknown flags (e.g. --ax-prompt-marker <path>) are ignored, like the real viewer.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
};
const logPath = flag("--log");
const mode = flag("--mode") ?? "ok";

const reply = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const isLocal = (raw) => {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  } catch {
    return false;
  }
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    reply({ error: "invalid JSON command" });
    return;
  }
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, cmd: cmd.cmd, url: cmd.url })}\n`);
  const id = cmd.id;
  const withId = (obj) => (id === undefined ? obj : { ...obj, id });
  if (mode === "silent") return;
  switch (cmd.cmd) {
    case "open":
      if (mode === "crash-on-open") process.exit(3);
      if (mode === "error-open") return reply(withId({ error: "fake viewer refused" }));
      if (typeof cmd.url !== "string" || !isLocal(cmd.url)) {
        return reply(withId({ error: "only http://127.0.0.1 and http://localhost URLs are allowed" }));
      }
      return reply(withId({ ok: true }));
    case "hide":
      return reply(withId({ ok: true }));
    case "quit":
      reply(withId({ ok: true }));
      process.exit(0);
      return;
    default:
      return reply(withId({ error: `unknown command: ${cmd.cmd ?? "(missing)"}` }));
  }
});
rl.on("close", () => process.exit(0));
