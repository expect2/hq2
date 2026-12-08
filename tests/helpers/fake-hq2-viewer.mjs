#!/usr/bin/env bun
// Fake hq2 viewer for tests: speaks the same JSON-lines protocol as
// native/macos/hq2-viewer/main.swift without opening any window.
//
// Flags:
//   --log <path>    append one JSON line per received command ({ pid, cmd, url })
//   --mode <mode>   ok (default) | error-open | crash-on-open | silent
//                   | swap   (holds the first reply until the second command, then answers
//                             second-then-first; opens of URLs containing "/refuse" fail)
//                   | silent-first (the first process started with this --marker is silent,
//                             later ones behave like ok)
//                   | stray  (before each reply, writes a reply with an unknown id and one
//                             without an id)
// Unknown flags (e.g. --ax-prompt-marker <path>) are ignored, like the real viewer.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
};
const logPath = flag("--log");
let mode = flag("--mode") ?? "ok";
if (mode === "silent-first") {
  const marker = flag("--marker");
  if (marker && !existsSync(marker)) {
    writeFileSync(marker, String(process.pid));
    mode = "silent";
  } else {
    mode = "ok";
  }
}

const reply = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const isLocal = (raw) => {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  } catch {
    return false;
  }
};

let held;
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
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, cmd: cmd.cmd, url: cmd.url, id: cmd.id })}\n`);
  }
  if (mode === "silent") return;
  const id = cmd.id;
  const withId = (obj) => (id === undefined ? obj : { ...obj, id });
  if (mode === "stray") {
    process.stdout.write(`${JSON.stringify({ error: "stray reply", id: 987654 })}\n`);
    process.stdout.write(`${JSON.stringify({ error: "reply without id" })}\n`);
  }
  if (mode === "swap") {
    const answer = cmd.cmd === "open" && String(cmd.url).includes("/refuse") ? { error: "refused" } : { ok: true };
    if (!held) {
      held = withId(answer);
      return;
    }
    reply(withId(answer));
    reply(held);
    held = undefined;
    return;
  }
  switch (cmd.cmd) {
    case "open":
      if (mode === "crash-on-open") process.exit(3);
      if (mode === "error-open") return reply(withId({ error: "fake viewer refused" }));
      if (typeof cmd.url !== "string" || !isLocal(cmd.url)) {
        return reply(withId({ error: "only http://127.0.0.1 and http://localhost URLs are allowed" }));
      }
      return reply(withId({ ok: true }));
    case "hide":
    case "show":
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
