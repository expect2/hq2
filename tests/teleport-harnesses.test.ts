import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessAdapter } from "../src/daemon/harnesses/types.js";
import {
  buildContextHandoffPrompt,
  createTarGz,
  encodeClaudeProjectKey,
  exportHarnessTeleportState,
  extractTarGzEntries,
  hasLoneSurrogate,
  importHarnessTeleportState,
  probeHarnessTeleportCollision,
  rewriteFileUriString,
  rewritePathString,
  stringifyJsonPreservingSurrogates,
  TeleportArchiveError,
  TeleportCollisionError,
  toAsciiEscapedJson,
} from "../src/daemon/teleport-harnesses.js";
import type { AgentSession, ConversationItem } from "../src/shared/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hq2-teleport-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    title: "Refactor auth flow",
    role: "driver",
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-4-6",
    cwd: "/Users/alice/git/app",
    branch: "feat/teleport",
    tmuxSession: "hq2-miles",
    harnessSessionId: "11111111-2222-3333-4444-555555555555",
    desiredState: "running",
    status: "waiting_for_input",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-05-01T10:00:00.000Z",
    lastActivityAt: "2026-05-01T10:05:00.000Z",
    ...overrides,
  };
}

/** Crafts a raw USTAR tar.gz archive with arbitrary name/typeflag/linkname for security tests. */
function buildCraftedTarGz(
  entries: Array<{
    name: string;
    content?: Buffer;
    typeflag?: string;
    linkname?: string;
    paxPayload?: Buffer;
    gnuLongName?: string;
  }>,
): Buffer {
  const blocks: Buffer[] = [];

  const buildHeader = (opts: {
    name: string;
    size: number;
    typeflag: string;
    linkname?: string;
  }): Buffer => {
    const h = Buffer.alloc(512, 0);
    h.write(opts.name.slice(0, 100), 0, Math.min(opts.name.length, 100), "utf8");
    h.write("0000644\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write(`${opts.size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    h.write("00000000000\0", 136, 12, "ascii");
    h.fill(0x20, 148, 156);
    h[156] = opts.typeflag.charCodeAt(0);
    if (opts.linkname) {
      h.write(opts.linkname.slice(0, 100), 157, Math.min(opts.linkname.length, 100), "utf8");
    }
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i]!;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return h;
  };

  const pushPadded = (data: Buffer) => {
    if (data.byteLength === 0) return;
    blocks.push(data);
    const rem = data.byteLength % 512;
    if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
  };

  for (const e of entries) {
    if (e.paxPayload) {
      blocks.push(buildHeader({ name: "PaxHeaders/x", size: e.paxPayload.byteLength, typeflag: "x" }));
      pushPadded(e.paxPayload);
    }
    if (e.gnuLongName !== undefined) {
      const longBuf = Buffer.from(`${e.gnuLongName}\0`, "utf8");
      blocks.push(buildHeader({ name: "././@LongLink", size: longBuf.byteLength, typeflag: "L" }));
      pushPadded(longBuf);
    }
    const content = e.content ?? Buffer.alloc(0);
    blocks.push(
      buildHeader({
        name: e.name,
        size: content.byteLength,
        typeflag: e.typeflag ?? "0",
        linkname: e.linkname,
      }),
    );
    pushPadded(content);
  }

  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

describe("Path rewriting & lone UTF-16 surrogate preservation", () => {
  const map = {
    sourceCwd: "/Users/alice/git/app",
    targetCwd: "/srv/work/app",
    sourceHome: "/Users/alice",
    targetHome: "/home/bob",
  };

  it("rewrites sourceCwd exact & subpath before sourceHome without prefix traps", () => {
    expect(rewritePathString("/Users/alice/git/app", map)).toBe("/srv/work/app");
    expect(rewritePathString("/Users/alice/git/app/packages/web", map)).toBe(
      "/srv/work/app/packages/web",
    );
    expect(rewritePathString("/Users/alice/.config/tool", map)).toBe("/home/bob/.config/tool");
    expect(rewritePathString("/Users/alice", map)).toBe("/home/bob");
    // Prefix boundary safety: must not rewrite sibling user or sibling repo
    expect(rewritePathString("/Users/alice2/git/app", map)).toBe("/Users/alice2/git/app");
    expect(rewritePathString("/Users/alice/git/app-2", map)).toBe("/home/bob/git/app-2");
    expect(rewritePathString("/opt/shared/tool", map)).toBe("/opt/shared/tool");
  });

  it("rewrites file:// URIs including percent-encoded spaces", () => {
    const spaceMap = {
      sourceCwd: "/Users/alice/my app",
      targetCwd: "/home/bob/work space",
      sourceHome: "/Users/alice",
      targetHome: "/home/bob",
    };
    expect(rewriteFileUriString("file:///Users/alice/my%20app", spaceMap)).toBe(
      "file:///home/bob/work%20space",
    );
    expect(rewriteFileUriString("file:///Users/alice/my%20app/src/", spaceMap)).toBe(
      "file:///home/bob/work%20space/src/",
    );
    expect(rewriteFileUriString("file:///Users/alice/other", spaceMap)).toBe(
      "file:///home/bob/other",
    );
  });

  it("detects lone UTF-16 surrogates and safely serializes them without U+FFFD corruption", () => {
    expect(hasLoneSurrogate("hello \ud800 world")).toBe(true);
    expect(hasLoneSurrogate("hello \udc00 world")).toBe(true);
    expect(hasLoneSurrogate("valid emoji 🚀 ok")).toBe(false);

    const payload = { cwd: "/srv/work/app", text: "high \ud800 low \udc00 rocket 🚀" };
    const serialized = stringifyJsonPreservingSurrogates(payload);
    expect(hasLoneSurrogate(serialized)).toBe(false);
    expect(serialized).toContain("\\ud800");
    expect(serialized).toContain("\\udc00");
    expect(serialized).not.toContain("\ufffd");

    const parsed = JSON.parse(serialized) as { cwd: string; text: string };
    expect(parsed.cwd).toBe("/srv/work/app");
    expect(parsed.text.charCodeAt(5)).toBe(0xd800);
    expect(parsed.text.charCodeAt(11)).toBe(0xdc00);
    expect(parsed.text).toContain("🚀");

    // Verify ASCII-escaped fallback helper directly on raw JSON containing a lone surrogate
    const rawWithLone = '{"x":"\ud800🚀"}';
    const asciiEscaped = toAsciiEscapedJson(rawWithLone);
    expect(asciiEscaped).toBe('{"x":"\\ud800\\ud83d\\ude80"}');
    expect(JSON.parse(asciiEscaped)).toEqual({ x: "\ud800🚀" });
  });
});

describe("Claude Code teleport state bundler & importer", () => {
  it("exports & imports main jsonl, nested sidecar subagent jsonl, file-history, lone surrogates, and memory", async () => {
    const srcHome = makeTempDir("hq2-claude-src-");
    const dstHome = makeTempDir("hq2-claude-dst-");
    const srcCwd = join(srcHome, "git", "core-sync");
    const dstCwd = "/srv/work/core-sync";
    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    const srcKey = encodeClaudeProjectKey(srcCwd);
    const dstKey = encodeClaudeProjectKey(dstCwd);
    expect(dstKey).toBe("-srv-work-core-sync");

    const srcProjDir = join(srcHome, ".claude", "projects", srcKey);
    const srcSidecarSub = join(srcProjDir, sid, "subagents");
    const srcFileHistory = join(srcHome, ".claude", "file-history", sid);
    const srcMemory = join(srcProjDir, "memory");

    mkdirSync(srcSidecarSub, { recursive: true });
    mkdirSync(srcFileHistory, { recursive: true });
    mkdirSync(srcMemory, { recursive: true });

    // Main transcript including exact cwd, subpath cwd, home cwd, prefix-trap cwd, and lone surrogates
    const mainLines = [
      JSON.stringify({ type: "user", cwd: srcCwd, message: { content: "hi \ud800 and \udc00 🚀" } }),
      JSON.stringify({ type: "assistant", cwd: `${srcCwd}/packages/api`, message: { content: "working" } }),
      JSON.stringify({ type: "system", cwd: join(srcHome, "notes"), content: "note" }),
      JSON.stringify({ type: "system", cwd: `${srcHome}2/other`, content: "untouched" }),
    ];
    writeFileSync(join(srcProjDir, `${sid}.jsonl`), `${mainLines.join("\n")}\n`, "utf8");

    // Nested sidecar subagent jsonl + non-jsonl binary file + very long filename (>100 chars for PAX)
    writeFileSync(
      join(srcSidecarSub, "agent-sub-1.jsonl"),
      `${JSON.stringify({ type: "user", cwd: srcCwd, isSidechain: true, message: { content: "subagent" } })}\n`,
      "utf8",
    );
    const deepLongDir = join(
      srcProjDir,
      sid,
      "nested-very-long-directory-segment-for-pax-header-coverage-0123456789",
      "another-long-segment-abcdefghij",
    );
    mkdirSync(deepLongDir, { recursive: true });
    writeFileSync(join(deepLongDir, "artifact.bin"), Buffer.from([0x00, 0x01, 0xfe, 0xff]));

    // Symlink inside sidecar pointing outside should be skipped during export
    const secretFile = join(srcHome, "outside-secret.txt");
    writeFileSync(secretFile, "TOP_SECRET", "utf8");
    symlinkSync(secretFile, join(srcProjDir, sid, "evil-link.txt"));

    // File history & memory
    writeFileSync(join(srcFileHistory, "v1-snapshot.txt"), "file-history-bytes", "utf8");
    writeFileSync(join(srcMemory, "MEMORY.md"), "# Project Memory\nKeep zero hardcoding.\n", "utf8");

    // Pre-existing unrelated memory on target must be preserved when importing memory
    const dstMemoryDir = join(dstHome, ".claude", "projects", dstKey, "memory");
    mkdirSync(dstMemoryDir, { recursive: true });
    writeFileSync(join(dstMemoryDir, "TARGET_ONLY.md"), "stay intact\n", "utf8");

    const session = makeSession({ harness: "claude", cwd: srcCwd, harnessSessionId: sid });

    // Export with memory enabled (default)
    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    // No collision before import
    expect(
      probeHarnessTeleportCollision({
        harness: "claude",
        harnessSessionId: sid,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).toEqual({ collides: false });

    // Import onto target
    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstProjDir = join(dstHome, ".claude", "projects", dstKey);
    const dstMainPath = join(dstProjDir, `${sid}.jsonl`);
    expect(existsSync(dstMainPath)).toBe(true);

    // Verify main JSONL rewriting + lone surrogate preservation
    const importedMainRaw = readFileSync(dstMainPath, "utf8");
    expect(importedMainRaw).not.toContain("\ufffd");
    const importedMain = importedMainRaw
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(importedMain[0]?.cwd).toBe(dstCwd);
    const msgContent = (importedMain[0]?.message as { content: string }).content;
    expect(msgContent.charCodeAt(3)).toBe(0xd800);
    expect(msgContent.charCodeAt(9)).toBe(0xdc00);
    expect(msgContent).toContain("🚀");
    expect(importedMain[1]?.cwd).toBe(`${dstCwd}/packages/api`);
    expect(importedMain[2]?.cwd).toBe(join(dstHome, "notes"));
    expect(importedMain[3]?.cwd).toBe(`${srcHome}2/other`);

    // Verify nested sidecar subagent jsonl had cwd rewritten too
    const importedSub = JSON.parse(
      readFileSync(join(dstProjDir, sid, "subagents", "agent-sub-1.jsonl"), "utf8").trim(),
    ) as Record<string, unknown>;
    expect(importedSub.cwd).toBe(dstCwd);

    // Verify long-path binary file & skipped symlink
    const importedBin = readFileSync(
      join(
        dstProjDir,
        sid,
        "nested-very-long-directory-segment-for-pax-header-coverage-0123456789",
        "another-long-segment-abcdefghij",
        "artifact.bin",
      ),
    );
    expect(importedBin).toEqual(Buffer.from([0x00, 0x01, 0xfe, 0xff]));
    expect(existsSync(join(dstProjDir, sid, "evil-link.txt"))).toBe(false);

    // Verify file-history & memory (including target-only memory preservation)
    expect(readFileSync(join(dstHome, ".claude", "file-history", sid, "v1-snapshot.txt"), "utf8")).toBe(
      "file-history-bytes",
    );
    expect(readFileSync(join(dstMemoryDir, "MEMORY.md"), "utf8")).toContain("Keep zero hardcoding.");
    expect(readFileSync(join(dstMemoryDir, "TARGET_ONLY.md"), "utf8")).toBe("stay intact\n");

    // Collision probe now reports collides: true
    const probe = probeHarnessTeleportCollision({
      harness: "claude",
      harnessSessionId: sid,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });
    expect(probe.collides).toBe(true);
    expect(probe.existingPath).toBe(dstMainPath);

    // Re-importing without forceOverwrite or allowKnownRoundTrip must refuse
    writeFileSync(dstMainPath, '{"sentinel":"do-not-clobber"}\n', "utf8");
    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).rejects.toBeInstanceOf(TeleportCollisionError);
    expect(readFileSync(dstMainPath, "utf8")).toContain("do-not-clobber");

    // Round-trip re-import with allowKnownRoundTrip succeeds and updates the transcript
    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
      allowKnownRoundTrip: true,
    });
    expect(readFileSync(dstMainPath, "utf8")).not.toContain("do-not-clobber");
    expect(readFileSync(dstMainPath, "utf8")).toContain(dstCwd);
  });

  it("omits memory/ when syncMemory is false and falls back when transcript is missing", async () => {
    const srcHome = makeTempDir("hq2-claude-nomem-src-");
    const dstHome = makeTempDir("hq2-claude-nomem-dst-");
    const srcCwd = "/Users/alice/app";
    const dstCwd = "/home/bob/app";
    const sid = "22222222-3333-4444-5555-666666666666";

    const srcProj = join(srcHome, ".claude", "projects", encodeClaudeProjectKey(srcCwd));
    mkdirSync(join(srcProj, "memory"), { recursive: true });
    writeFileSync(join(srcProj, `${sid}.jsonl`), `${JSON.stringify({ type: "user", cwd: srcCwd })}\n`);
    writeFileSync(join(srcProj, "memory", "SECRET_NOTES.md"), "should not sync");

    const session = makeSession({ harness: "claude", cwd: srcCwd, harnessSessionId: sid });
    const exported = await exportHarnessTeleportState({
      session,
      homeDir: srcHome,
      syncMemory: false,
    });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstProj = join(dstHome, ".claude", "projects", encodeClaudeProjectKey(dstCwd));
    expect(existsSync(join(dstProj, `${sid}.jsonl`))).toBe(true);
    expect(existsSync(join(dstProj, "memory", "SECRET_NOTES.md"))).toBe(false);

    // Missing transcript -> fallback-only
    const missing = await exportHarnessTeleportState({
      session: makeSession({ harness: "claude", cwd: srcCwd, harnessSessionId: "nonexistent-id" }),
      homeDir: srcHome,
    });
    expect(missing.kind).toBe("fallback-only");
  });
});

describe("Codex CLI teleport state bundler & importer", () => {
  it("exports rollout + session_index, rewrites cwd, upserts index preserving other sessions, and refuses collisions", async () => {
    const srcHome = makeTempDir("hq2-codex-src-");
    const dstHome = makeTempDir("hq2-codex-dst-");
    const srcCwd = join(srcHome, "repos", "billing");
    const dstCwd = "/srv/repos/billing";
    const sid = "33333333-4444-5555-6666-777777777777";

    const srcRolloutDir = join(srcHome, ".codex", "sessions", "2026", "05", "01");
    mkdirSync(srcRolloutDir, { recursive: true });
    const rolloutName = `rollout-2026-05-01T10-00-00-${sid}.jsonl`;

    const rolloutLines = [
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: sid,
          cwd: srcCwd,
          git: { branch: "main" },
        },
      }),
      JSON.stringify({
        type: "turn_context",
        payload: {
          cwd: `${srcCwd}/services/meter`,
          model: "gpt-5.4",
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Implement usage aggregation",
        },
      }),
    ];
    writeFileSync(join(srcRolloutDir, rolloutName), `${rolloutLines.join("\n")}\n`, "utf8");

    // Source session_index.jsonl has both our session and an unrelated session
    writeFileSync(
      join(srcHome, ".codex", "session_index.jsonl"),
      [
        JSON.stringify({ id: "other-src-session", thread_name: "Unrelated on src", updated_at: "2026-05-01T09:00:00Z" }),
        JSON.stringify({ id: sid, thread_name: "Billing meter", updated_at: "2026-05-01T10:05:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Target already has unrelated sessions in session_index.jsonl
    mkdirSync(join(dstHome, ".codex"), { recursive: true });
    writeFileSync(
      join(dstHome, ".codex", "session_index.jsonl"),
      [
        JSON.stringify({ id: "keep-me-1", thread_name: "Existing target session 1", updated_at: "2026-04-30T10:00:00Z" }),
        JSON.stringify({ id: "keep-me-2", thread_name: "Existing target session 2", updated_at: "2026-05-01T08:00:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const session = makeSession({ harness: "codex", cwd: srcCwd, harnessSessionId: sid });
    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstRolloutPath = join(dstHome, ".codex", "sessions", "2026", "05", "01", rolloutName);
    expect(existsSync(dstRolloutPath)).toBe(true);
    const parsedRollout = readFileSync(dstRolloutPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    expect(parsedRollout[0]?.payload.cwd).toBe(dstCwd);
    expect(parsedRollout[1]?.payload.cwd).toBe(`${dstCwd}/services/meter`);

    // Verify session_index.jsonl preserved target sessions AND upserted only our session
    const dstIndexEntries = readFileSync(join(dstHome, ".codex", "session_index.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string; thread_name: string });
    expect(dstIndexEntries.map((e) => e.id)).toEqual(["keep-me-1", "keep-me-2", sid]);
    expect(dstIndexEntries.find((e) => e.id === sid)?.thread_name).toBe("Billing meter");
    expect(dstIndexEntries.find((e) => e.id === "other-src-session")).toBeUndefined();

    // Collision probe & refusal
    expect(
      probeHarnessTeleportCollision({
        harness: "codex",
        harnessSessionId: sid,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }).collides,
    ).toBe(true);

    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).rejects.toBeInstanceOf(TeleportCollisionError);

    // Round-trip update does not duplicate session_index.jsonl entry
    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
      allowKnownRoundTrip: true,
    });
    const afterRoundTrip = readFileSync(join(dstHome, ".codex", "session_index.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string });
    expect(afterRoundTrip.filter((e) => e.id === sid)).toHaveLength(1);
    expect(afterRoundTrip.map((e) => e.id)).toEqual(["keep-me-1", "keep-me-2", sid]);
  });
});

describe("Antigravity (agy) teleport state bundler & importer", () => {
  it("exports brain directory, rewrites cwd/workspace/workspaceUris, and refuses collisions", async () => {
    const srcHome = makeTempDir("hq2-agy-src-");
    const dstHome = makeTempDir("hq2-agy-dst-");
    const srcCwd = join(srcHome, "projects", "my app");
    const dstCwd = "/srv/work/my app";
    const sid = "44444444-5555-6666-7777-888888888888";

    const srcBrain = join(srcHome, ".gemini", "antigravity-cli", "brain", sid);
    const srcLogs = join(srcBrain, ".system_generated", "logs");
    mkdirSync(srcLogs, { recursive: true });

    const encodedSrcUri = `file://${srcCwd.replace(/ /g, "%20")}`;
    const encodedSrcHomeUri = `file://${join(srcHome, "shared-lib").replace(/ /g, "%20")}`;

    writeFileSync(
      join(srcBrain, "metadata.json"),
      JSON.stringify(
        {
          id: sid,
          title: "Design sync engine",
          cwd: srcCwd,
          workspace: srcCwd,
          workspaceUris: [encodedSrcUri, encodedSrcHomeUri],
          workspaceFolders: [{ name: "root", uri: encodedSrcUri, path: srcCwd }],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(srcBrain, "conversation.json"),
      JSON.stringify({
        workspace: `${srcCwd}/packages/cli`,
        workspaceUri: `${encodedSrcUri}/packages/cli`,
      }),
      "utf8",
    );
    writeFileSync(
      join(srcLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", cwd: srcCwd, content: "Hello" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Ready" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(join(srcBrain, "plan.md"), "# Plan\nKeep artifact markdown untouched.\n", "utf8");

    const session = makeSession({ harness: "agy", cwd: srcCwd, harnessSessionId: sid });
    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstBrain = join(dstHome, ".gemini", "antigravity-cli", "brain", sid);
    const dstMeta = JSON.parse(readFileSync(join(dstBrain, "metadata.json"), "utf8")) as {
      cwd: string;
      workspace: string;
      workspaceUris: string[];
      workspaceFolders: Array<{ uri: string; path: string }>;
    };
    expect(dstMeta.cwd).toBe(dstCwd);
    expect(dstMeta.workspace).toBe(dstCwd);
    expect(dstMeta.workspaceUris).toEqual([
      "file:///srv/work/my%20app",
      `file://${join(dstHome, "shared-lib").replace(/ /g, "%20")}`,
    ]);
    expect(dstMeta.workspaceFolders[0]).toEqual({
      name: "root",
      uri: "file:///srv/work/my%20app",
      path: dstCwd,
    });

    const dstConv = JSON.parse(readFileSync(join(dstBrain, "conversation.json"), "utf8")) as {
      workspace: string;
      workspaceUri: string;
    };
    expect(dstConv.workspace).toBe(`${dstCwd}/packages/cli`);
    expect(dstConv.workspaceUri).toBe("file:///srv/work/my%20app/packages/cli");

    const dstTranscript = readFileSync(
      join(dstBrain, ".system_generated", "logs", "transcript.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(dstTranscript[0]?.cwd).toBe(dstCwd);
    expect(readFileSync(join(dstBrain, "plan.md"), "utf8")).toContain("Keep artifact markdown untouched.");

    // Collision probe & refusal
    expect(
      probeHarnessTeleportCollision({
        harness: "agy",
        harnessSessionId: sid,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }).collides,
    ).toBe(true);

    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).rejects.toBeInstanceOf(TeleportCollisionError);

    // Round-trip overwrite succeeds
    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
      allowKnownRoundTrip: true,
    });
    expect(existsSync(join(dstBrain, "metadata.json"))).toBe(true);
  });

  it("exports & imports conversations/<sid>.db (+ wal/shm/pb) and annotations/<sid>.pbtxt, cleans stale wal/shm, and detects db-only collisions", async () => {
    const srcHome = makeTempDir("hq2-agy-db-src-");
    const dstHome = makeTempDir("hq2-agy-db-dst-");
    const srcCwd = join(srcHome, "git", "hq");
    const dstCwd = "/srv/work/hq";
    const sid = "44444444-5555-6666-7777-999999999999";

    const srcAgy = join(srcHome, ".gemini", "antigravity-cli");
    mkdirSync(join(srcAgy, "conversations"), { recursive: true });
    mkdirSync(join(srcAgy, "annotations"), { recursive: true });
    mkdirSync(join(srcAgy, "brain", sid), { recursive: true });

    const dbBytes = Buffer.from("SQLite format 3\0mock-db-v1");
    const walBytes = Buffer.from("wal-bytes-v1");
    const shmBytes = Buffer.from("shm-bytes-v1");
    const pbBytes = Buffer.from("pb-bytes-v1");
    const annotationText = 'title: "Teleported Agy"\narchived: false\n';

    writeFileSync(join(srcAgy, "conversations", `${sid}.db`), dbBytes);
    writeFileSync(join(srcAgy, "conversations", `${sid}.db-wal`), walBytes);
    writeFileSync(join(srcAgy, "conversations", `${sid}.db-shm`), shmBytes);
    writeFileSync(join(srcAgy, "conversations", `${sid}.pb`), pbBytes);
    writeFileSync(join(srcAgy, "annotations", `${sid}.pbtxt`), annotationText, "utf8");
    writeFileSync(
      join(srcAgy, "brain", sid, "metadata.json"),
      JSON.stringify({ cwd: srcCwd, workspace: srcCwd }),
      "utf8",
    );

    const session = makeSession({ harness: "agy", cwd: srcCwd, harnessSessionId: sid });
    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstAgy = join(dstHome, ".gemini", "antigravity-cli");
    expect(readFileSync(join(dstAgy, "conversations", `${sid}.db`))).toEqual(dbBytes);
    expect(readFileSync(join(dstAgy, "conversations", `${sid}.db-wal`))).toEqual(walBytes);
    expect(readFileSync(join(dstAgy, "conversations", `${sid}.db-shm`))).toEqual(shmBytes);
    expect(readFileSync(join(dstAgy, "conversations", `${sid}.pb`))).toEqual(pbBytes);
    expect(readFileSync(join(dstAgy, "annotations", `${sid}.pbtxt`), "utf8")).toBe(annotationText);
    expect(
      (JSON.parse(readFileSync(join(dstAgy, "brain", sid, "metadata.json"), "utf8")) as { cwd: string })
        .cwd,
    ).toBe(dstCwd);

    // DB-only collision detection: even if brain/ is removed on target, existing conversations/<sid>.db triggers collision
    rmSync(join(dstAgy, "brain", sid), { recursive: true, force: true });
    const dbProbe = probeHarnessTeleportCollision({
      harness: "agy",
      harnessSessionId: sid,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });
    expect(dbProbe.collides).toBe(true);
    expect(dbProbe.existingPath).toBe(join(dstAgy, "conversations", `${sid}.db`));

    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).rejects.toBeInstanceOf(TeleportCollisionError);

    // Export succeeds with ONLY conversations/<sid>.db (no brain/, no wal/shm), and round-trip removes stale target wal/shm
    rmSync(join(srcAgy, "brain", sid), { recursive: true, force: true });
    rmSync(join(srcAgy, "conversations", `${sid}.db-wal`), { force: true });
    rmSync(join(srcAgy, "conversations", `${sid}.db-shm`), { force: true });
    const dbV2Bytes = Buffer.from("SQLite format 3\0mock-db-v2-checkpointed");
    writeFileSync(join(srcAgy, "conversations", `${sid}.db`), dbV2Bytes);

    const exportedDbOnly = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exportedDbOnly.kind).toBe("archive");
    if (exportedDbOnly.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exportedDbOnly.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
      allowKnownRoundTrip: true,
    });

    expect(readFileSync(join(dstAgy, "conversations", `${sid}.db`))).toEqual(dbV2Bytes);
    expect(existsSync(join(dstAgy, "conversations", `${sid}.db-wal`))).toBe(false);
    expect(existsSync(join(dstAgy, "conversations", `${sid}.db-shm`))).toBe(false);
  });
});

describe("Grok, unknown/plugin harnesses, and context handoff prompt fallback", () => {
  it("bundles Grok %2F... session dir, rewrites summary.json/prompt_context.json/jsonl, skips .lock files, and enforces collisions + round-trip", async () => {
    const srcHome = makeTempDir("hq2-grok-src-");
    const dstHome = makeTempDir("hq2-grok-dst-");
    const srcCwd = join(srcHome, "git", "hq");
    const dstCwd = "/srv/work/hq";
    const sid = "55555555-6666-7777-8888-999999999999";

    const session = makeSession({ harness: "grok", cwd: srcCwd, harnessSessionId: sid });

    // Without local disk state -> fallback-only
    const emptyExport = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(emptyExport.kind).toBe("fallback-only");

    // Realistic Grok CLI layout under ~/.grok/sessions/<encodeURIComponent(cwd)>/<sid>/
    const encodedSrcCwd = encodeURIComponent(srcCwd);
    expect(encodedSrcCwd.startsWith("%2F")).toBe(true);
    const srcSessionDir = join(srcHome, ".grok", "sessions", encodedSrcCwd, sid);
    mkdirSync(srcSessionDir, { recursive: true });

    writeFileSync(
      join(srcSessionDir, "summary.json"),
      JSON.stringify(
        {
          id: sid,
          generated_title: "Grok refactor",
          grok_home: join(srcHome, ".grok"),
          info: { cwd: srcCwd },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(srcSessionDir, "prompt_context.json"),
      JSON.stringify(
        {
          working_directory: srcCwd,
          agents_md_files: [
            { file_path: join(srcCwd, "AGENTS.md"), content: "# Repo Rules" },
            { file_path: join(srcHome, ".grok", "AGENTS.md"), content: "# Global Rules" },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(srcSessionDir, "chat_history.jsonl"),
      [
        JSON.stringify({ role: "user", cwd: srcCwd, content: "Fix parser" }),
        JSON.stringify({ role: "assistant", cwd: `${srcCwd}/src`, content: "Done" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(srcSessionDir, "events.jsonl"),
      `${JSON.stringify({ type: "session_start", cwd: srcCwd })}\n`,
      "utf8",
    );
    writeFileSync(join(srcSessionDir, "system_prompt.txt"), "You are Grok.\n", "utf8");
    writeFileSync(join(srcSessionDir, "title_refresh_idx"), "3", "utf8");
    // Transient lock files must be excluded from teleport archives
    writeFileSync(join(srcSessionDir, "session.lock"), "pid=12345", "utf8");
    writeFileSync(join(srcSessionDir, ".write.lock"), "locked", "utf8");

    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    // Verify no .lock entries made it into the archive
    const archiveNames = extractTarGzEntries(exported.archiveTarGz).map((e) => e.name);
    expect(archiveNames.some((n) => n.endsWith(".lock"))).toBe(false);

    await importHarnessTeleportState({
      session,
      archiveTarGz: exported.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });

    const dstSessionDir = join(dstHome, ".grok", "sessions", encodeURIComponent(dstCwd), sid);
    expect(existsSync(join(dstSessionDir, "session.lock"))).toBe(false);
    expect(existsSync(join(dstSessionDir, ".write.lock"))).toBe(false);
    expect(readFileSync(join(dstSessionDir, "system_prompt.txt"), "utf8")).toBe("You are Grok.\n");
    expect(readFileSync(join(dstSessionDir, "title_refresh_idx"), "utf8")).toBe("3");

    const dstSummary = JSON.parse(readFileSync(join(dstSessionDir, "summary.json"), "utf8")) as {
      grok_home: string;
      info: { cwd: string };
    };
    expect(dstSummary.info.cwd).toBe(dstCwd);
    expect(dstSummary.grok_home).toBe(join(dstHome, ".grok"));

    const dstPromptCtx = JSON.parse(
      readFileSync(join(dstSessionDir, "prompt_context.json"), "utf8"),
    ) as {
      working_directory: string;
      agents_md_files: Array<{ file_path: string }>;
    };
    expect(dstPromptCtx.working_directory).toBe(dstCwd);
    expect(dstPromptCtx.agents_md_files[0]?.file_path).toBe(join(dstCwd, "AGENTS.md"));
    expect(dstPromptCtx.agents_md_files[1]?.file_path).toBe(join(dstHome, ".grok", "AGENTS.md"));

    const dstHistory = readFileSync(join(dstSessionDir, "chat_history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { cwd: string });
    expect(dstHistory[0]?.cwd).toBe(dstCwd);
    expect(dstHistory[1]?.cwd).toBe(`${dstCwd}/src`);

    // Collision probe & refusal
    const probe = probeHarnessTeleportCollision({
      harness: "grok",
      harnessSessionId: sid,
      targetHome: dstHome,
      targetCwd: dstCwd,
    });
    expect(probe.collides).toBe(true);
    expect(probe.existingPath).toBe(dstSessionDir);

    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: dstCwd,
      }),
    ).rejects.toBeInstanceOf(TeleportCollisionError);

    // Round-trip overwrite succeeds (and fallback scan finds session when session.cwd differs via symlink)
    const symlinkedSession = makeSession({
      harness: "grok",
      cwd: "/private/symlink-alias/hq",
      harnessSessionId: sid,
    });
    const exportedViaScan = await exportHarnessTeleportState({
      session: symlinkedSession,
      homeDir: srcHome,
    });
    expect(exportedViaScan.kind).toBe("archive");
    if (exportedViaScan.kind !== "archive") throw new Error("expected archive");

    await importHarnessTeleportState({
      session,
      archiveTarGz: exportedViaScan.archiveTarGz,
      sourceHome: srcHome,
      sourceCwd: srcCwd,
      targetHome: dstHome,
      targetCwd: dstCwd,
      allowKnownRoundTrip: true,
    });
    expect(existsSync(join(dstSessionDir, "summary.json"))).toBe(true);
  });

  it("returns fallback-only for unknown/plugin harnesses and dispatches custom plugin adapters", async () => {
    const session = makeSession({ harness: "custom-pi", harnessSessionId: "pi-1" });
    const unknownRes = await exportHarnessTeleportState({ session, homeDir: "/tmp" });
    expect(unknownRes.kind).toBe("fallback-only");

    const nullAdapter: Pick<HarnessAdapter, "id" | "exportTeleportState"> = {
      id: "custom-pi",
      exportTeleportState: async () => null,
    };
    const nullRes = await exportHarnessTeleportState({ session, homeDir: "/tmp" }, nullAdapter);
    expect(nullRes.kind).toBe("fallback-only");

    let importedCalled = false;
    const customArchive = createTarGz([{ name: "state.json", content: Buffer.from("{}") }]);
    const customAdapter: Pick<HarnessAdapter, "id" | "exportTeleportState" | "importTeleportState"> = {
      id: "custom-pi",
      exportTeleportState: async () => ({
        kind: "archive",
        archiveTarGz: customArchive,
        formatVersion: 1,
      }),
      importTeleportState: async () => {
        importedCalled = true;
      },
    };
    const customExport = await exportHarnessTeleportState({ session, homeDir: "/tmp" }, customAdapter);
    expect(customExport.kind).toBe("archive");
    await importHarnessTeleportState(
      {
        session,
        archiveTarGz: customArchive,
        sourceHome: "/a",
        sourceCwd: "/a/p",
        targetHome: "/b",
        targetCwd: "/b/p",
      },
      customAdapter,
    );
    expect(importedCalled).toBe(true);
  });

  it("builds a concise, structured context handoff prompt from hq2 stream items", () => {
    const items: ConversationItem[] = [
      { id: "1", kind: "user", text: "Please fix the retry backoff in sync.ts" },
      { id: "2", kind: "thinking", text: "Internal chain of thought that should be omitted" },
      {
        id: "3",
        kind: "tool",
        name: "Edit",
        category: "edit",
        target: "src/sync.ts",
        status: "ok",
        outputLines: [],
        totalOutputLines: 0,
        diff: { added: 12, removed: 4, lines: [] },
      },
      {
        id: "4",
        kind: "tool",
        name: "Bash",
        category: "bash",
        target: "bun run test",
        status: "error",
        exitCode: 1,
        outputLines: ["FAIL tests/sync.test.ts: expected 500 to be 400"],
        totalOutputLines: 1,
      },
      {
        id: "5",
        kind: "assistant",
        text: "Updated jitter cap in src/sync.ts; one unit test still expects the old 400ms value.",
      },
      { id: "6", kind: "turn_meta", inputTokens: 1200, outputTokens: 300 },
    ];
    const jsonl = `${items.map((i) => JSON.stringify(i)).join("\n")}\n{not valid json\n`;
    const session = makeSession({ harness: "grok", name: "coltrane", role: "driver" });

    const prompt = buildContextHandoffPrompt(jsonl, session, {
      sourceHost: "local",
      targetHost: "mini",
      sourceCwd: "/Users/alice/app",
      targetCwd: "/home/bob/app",
      branch: "feat/retry",
      reason: "Grok session had no local disk state",
    });

    expect(prompt).toContain("# Teleported Session Context Handoff");
    expect(prompt).toContain("coltrane");
    expect(prompt).toContain("local → mini");
    expect(prompt).toContain("/Users/alice/app → /home/bob/app");
    expect(prompt).toContain("feat/retry");
    expect(prompt).toContain("## Files Modified");
    expect(prompt).toContain("src/sync.ts (+12/-4)");
    expect(prompt).toContain("## Recent Errors / Failures");
    expect(prompt).toContain("FAIL tests/sync.test.ts");
    expect(prompt).toContain("Updated jitter cap in src/sync.ts");
    expect(prompt).not.toContain("Internal chain of thought that should be omitted");

    // Enforces maxChars and maxItems bounds gracefully
    const tiny = buildContextHandoffPrompt(jsonl, session, { maxChars: 1100, maxItems: 2 });
    expect(tiny.length).toBeLessThanOrEqual(1100);
    expect(tiny).toContain("omitted");

    // Empty stream handled cleanly
    const emptyPrompt = buildContextHandoffPrompt("", session);
    expect(emptyPrompt).toContain("No prior conversation items were recorded");
  });
});

describe("Tar archive security validation & size cap enforcement", () => {
  it("rejects path-traversal (..), leading /, backslashes, symlinks, hardlinks, and PAX linkpath", () => {
    const cases: Array<{ label: string; archive: Buffer; expectedCode: string }> = [
      {
        label: "parent traversal ..",
        archive: buildCraftedTarGz([{ name: "../escape.txt", content: Buffer.from("pwn") }]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "nested parent traversal",
        archive: buildCraftedTarGz([{ name: "sidecar/../../escape.txt", content: Buffer.from("pwn") }]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "leading slash absolute path",
        archive: buildCraftedTarGz([{ name: "/etc/passwd", content: Buffer.from("pwn") }]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "backslash traversal",
        archive: buildCraftedTarGz([{ name: "sidecar\\..\\evil.txt", content: Buffer.from("pwn") }]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "GNU longname traversal",
        archive: buildCraftedTarGz([
          { name: "safe.txt", gnuLongName: "sidecar/../../../evil.txt", content: Buffer.from("pwn") },
        ]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "PAX path traversal",
        archive: buildCraftedTarGz([
          {
            name: "safe.txt",
            paxPayload: Buffer.from("22 path=../pax-evil.txt\n", "utf8"),
            content: Buffer.from("pwn"),
          },
        ]),
        expectedCode: "ARCHIVE_INVALID_PATH",
      },
      {
        label: "symlink entry (type 2)",
        archive: buildCraftedTarGz([
          { name: "sidecar/link", typeflag: "2", linkname: "/etc/passwd" },
        ]),
        expectedCode: "ARCHIVE_UNSAFE_ENTRY",
      },
      {
        label: "hardlink entry (type 1)",
        archive: buildCraftedTarGz([
          { name: "sidecar/hlink", typeflag: "1", linkname: "/etc/passwd" },
        ]),
        expectedCode: "ARCHIVE_UNSAFE_ENTRY",
      },
      {
        label: "PAX linkpath attribute",
        archive: buildCraftedTarGz([
          {
            name: "sidecar/f",
            paxPayload: Buffer.from("24 linkpath=/etc/passwd\n", "utf8"),
            content: Buffer.from("x"),
          },
        ]),
        expectedCode: "ARCHIVE_UNSAFE_ENTRY",
      },
    ];

    for (const tc of cases) {
      let caught: unknown;
      try {
        extractTarGzEntries(tc.archive, { targetRootForValidation: "/tmp/safe-root" });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(TeleportArchiveError);
      expect((caught as TeleportArchiveError).code, tc.label).toBe(tc.expectedCode);
    }
  });

  it("enforces configurable archive size cap on both export and import (including gzip bombs)", async () => {
    // Export size cap rejection
    const srcHome = makeTempDir("hq2-cap-src-");
    const dstHome = makeTempDir("hq2-cap-dst-");
    const srcCwd = "/Users/alice/big";
    const sid = "66666666-7777-8888-9999-000000000000";
    const srcProj = join(srcHome, ".claude", "projects", encodeClaudeProjectKey(srcCwd));
    mkdirSync(srcProj, { recursive: true });
    writeFileSync(
      join(srcProj, `${sid}.jsonl`),
      JSON.stringify({ type: "user", cwd: srcCwd, text: "A".repeat(4096) }) + "\n",
      "utf8",
    );

    const session = makeSession({ harness: "claude", cwd: srcCwd, harnessSessionId: sid });
    await expect(
      exportHarnessTeleportState({ session, homeDir: srcHome, maxArchiveBytes: 1024 }),
    ).rejects.toMatchObject({ code: "ARCHIVE_SIZE_LIMIT" });

    // Export with generous cap, then reject on import with tight cap (catches highly compressible payloads / gzip bombs)
    const exported = await exportHarnessTeleportState({ session, homeDir: srcHome });
    expect(exported.kind).toBe("archive");
    if (exported.kind !== "archive") throw new Error("expected archive");

    await expect(
      importHarnessTeleportState({
        session,
        archiveTarGz: exported.archiveTarGz,
        sourceHome: srcHome,
        sourceCwd: srcCwd,
        targetHome: dstHome,
        targetCwd: "/srv/big",
        maxArchiveBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_SIZE_LIMIT" });

    // Massive compressible gzip-bomb rejected during gunzip without unbounded allocation
    const bombArchive = createTarGz(
      [{ name: "bomb.bin", content: Buffer.alloc(512 * 1024, 0) }],
      { maxBytes: 1024 * 1024 },
    );
    expect(bombArchive.byteLength).toBeLessThan(4096); // compresses tiny!
    expect(() => extractTarGzEntries(bombArchive, { maxBytes: 8 * 1024 })).toThrow(
      TeleportArchiveError,
    );
  });
});
