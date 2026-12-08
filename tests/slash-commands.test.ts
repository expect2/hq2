import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifySlashInput, SLASH_COMMAND_NAMES } from "../src/tui/redesign/WorkspaceApp.js";

describe("slash command recognition (shared by the main and thread composers)", () => {
  it("knows every command runSlashCommand handles, so none is ever posted to the Board", () => {
    const src = readFileSync(join(__dirname, "../src/tui/redesign/WorkspaceApp.tsx"), "utf8");
    const start = src.indexOf("const runSlashCommand = useCallback(");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("\n  );\n", start));
    const handled = [...new Set([...body.matchAll(/cmd === "(\/[a-z-]+)"/g)].map((m) => m[1]!))];
    expect(handled.length).toBeGreaterThan(15);
    for (const name of handled) expect(SLASH_COMMAND_NAMES.has(name), name).toBe(true);
  });

  it("classifies commands, typos and ordinary text", () => {
    for (const t of ["/artifacts", "/settings", "/participants", "/take-control", "/new-group", "/queue ship it", "/teleport garcia"]) {
      expect(classifySlashInput(t), t).toBe("command");
    }
    expect(classifySlashInput("/TELEPORT garcia")).toBe("command");
    expect(classifySlashInput("/artifact")).toBe("unknown");
    expect(classifySlashInput("/tmp/build.log has the trace")).toBe("text");
    expect(classifySlashInput("/etc is read-only")).toBe("text");
    expect(classifySlashInput("hello")).toBe("text");
  });
});
