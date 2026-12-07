import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import { buildHq2SkillMarkdown } from "../src/daemon/skill-install.js";
import {
  loadAllSystemPrompts,
  loadAllTemplates,
  renderSystemPromptBody,
} from "../src/shared/templates.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

class FakeProtocolChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        queueMicrotask(() => {
          this.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "claude-sid-prompt-rules",
              result: "ack",
            })}\n`,
          );
        });
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0, null);
    return true;
  }
}

describe("Always-injected prompt rules (#905 + #912/#921)", () => {
  it("injects thread-reply, mention-only wake, and artifact-on-review rules into hq2 Identity for every agent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-prompt-rules-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const repoDir = join(tmp, "repo");
    mkdirSync(repoDir, { recursive: true });

    const spawnedArgs: string[][] = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: (_cmd, args) => {
        spawnedArgs.push([...args]);
        return new FakeProtocolChild() as unknown as ChildProcess;
      },
    });

    const { team } = await daemon.createTeam({
      name: "alpha",
      cwd: repoDir,
      slots: [],
    });
    const member = await daemon.addTeamMember({
      teamId: team.id,
      name: "neon",
      harness: "claude",
    });

    // Untemplated team rules must reinforce threaded communication and artifacts, not direct pings
    expect(member.persistentRules).toContain("hq2 board reply <threadId>");
    expect(member.persistentRules).toContain("hq2 artifact publish --thread <threadId>");
    expect(member.persistentRules).toContain("--revise");
    expect(member.persistentRules).not.toMatch(/direct pings|quick pings/i);

    await daemon.sendInputToSession(member.id, "Check status");
    await new Promise((r) => setTimeout(r, 30));

    expect(spawnedArgs).toHaveLength(1);
    const sysIdx = spawnedArgs[0]!.indexOf("--append-system-prompt");
    expect(sysIdx).toBeGreaterThan(-1);
    const sysPrompt = spawnedArgs[0]![sysIdx + 1]!;

    expect(sysPrompt).toContain("hq2 Identity:");
    // Thread-reply rule & no hidden DMs
    expect(sysPrompt).toContain("hq2 board reply <threadId>");
    expect(sysPrompt).toContain("hq2 send <peer> --thread <threadId>");
    expect(sysPrompt).toMatch(/new top-level thread only/i);
    expect(sysPrompt).toMatch(/never rely on hidden DMs/i);
    // Mention-only wake rule
    expect(sysPrompt).toContain("@hq2/<profile>");
    expect(sysPrompt).toMatch(/only explicitly `@hq2\/<profile>`-mentioned agents are woken/i);
    expect(sysPrompt).toMatch(/unaddressed updates stay quiet/i);
    // Artifact-on-review rule
    expect(sysPrompt).toContain("hq2 artifact publish --thread <threadId>");
    expect(sysPrompt).toContain("--revise");
    expect(sysPrompt).toMatch(/feedback/i);
    expect(sysPrompt).toMatch(/progress updates alone need only a reply/i);
  });

  it("keeps board-wakeup and board-wakeup-batch aligned with thread scoping and mention-only wake rules", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-wakeup-prompts-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const prompts = loadAllSystemPrompts({ hq2Home: tmp });
    const single = prompts.find((p) => p.name === "board-wakeup")!;
    const batch = prompts.find((p) => p.name === "board-wakeup-batch")!;
    expect(single).toBeDefined();
    expect(batch).toBeDefined();

    const renderedSingle = renderSystemPromptBody(single.body, {
      "event.threadId": "th-42",
      "event.channel": "#hq/alpha",
      "event.messages": "@human: Please check this.",
      "board.flagSuffix": "",
    });
    expect(renderedSingle).toContain('hq2 board reply th-42 "..."');
    expect(renderedSingle).toContain("@hq2/<profile>");
    expect(renderedSingle).toMatch(/code-quoted mentions do not wake anyone/i);
    expect(renderedSingle).toContain("hq2 artifact publish --thread th-42");
    expect(renderedSingle).toContain("--revise");

    const renderedBatch = renderSystemPromptBody(batch.body, {
      count: 2,
      threadNotes: "- th-1 (#hq/alpha)\n- th-2 (#hq/alpha)",
      "board.flagSuffix": "",
    });
    expect(renderedBatch).toContain('hq2 board reply <id> "..."');
    expect(renderedBatch).toMatch(/originating thread ID/i);
    expect(renderedBatch).toMatch(/never mix threads/i);
    expect(renderedBatch).toContain("@hq2/<profile>");
    expect(renderedBatch).toMatch(/code-quoted mentions do not wake anyone/i);
    expect(renderedBatch).toContain("hq2 artifact publish --thread <id>");
  });

  it("aligns every built-in cooperation template with threaded work and --thread artifact publishing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-coop-templates-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const templates = loadAllTemplates({ hq2Home: tmp });
    const expectedNames = ["jam", "spotlight", "red-team", "delivery", "investigate"];

    for (const name of expectedNames) {
      const tpl = templates.find((t) => t.name === name);
      expect(tpl, `built-in template ${name} must exist`).toBeDefined();
      const raw = tpl!.rawContent;
      // Thread-based work discussion & mention-only waking
      expect(raw).toMatch(/thread/i);
      expect(raw).toContain("@hq2/<profile>");
      // Artifact publishing in work thread & in-place revision
      expect(raw).toContain("hq2 artifact publish --thread <threadId>");
      expect(raw).toContain("--revise");
      // Must NOT recommend hidden DMs or `hq2 send` for quick/direct pings
      expect(raw).not.toMatch(/use `hq2 send` for quick pings/i);
      expect(raw).not.toMatch(/use `hq2 send` for direct/i);
      expect(raw).not.toMatch(/separate DM/i);
    }
  });

  it("documents threaded hq2 send and --thread/--revise hq2 artifact workflow in SKILL.md", () => {
    const skill = buildHq2SkillMarkdown();

    // hq2 send section: thread reply mentioning recipient, --thread, active thread / standing thread
    expect(skill).toMatch(/thread reply/i);
    expect(skill).toContain("hq2 send donna --thread <thread-id>");
    expect(skill).toMatch(/single active work thread/i);
    expect(skill).toMatch(/standing coordination thread/i);
    expect(skill).not.toContain("--no-board");

    // hq2 artifact section (§5c): --thread, --revise, when to publish vs progress updates
    expect(skill).toContain("hq2 artifact publish  --thread <thread-id>");
    expect(skill).toContain("--revise A17@1");
    expect(skill).toMatch(/finished unit of work/i);
    expect(skill).toMatch(/feedback/i);
    expect(skill).toMatch(/progress updates alone/i);

    // Mention-only waking & code-quoted mentions
    expect(skill).toMatch(/code-quoted mentions do not wake anyone/i);
  });
});
