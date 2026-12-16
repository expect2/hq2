import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { runPageCli } from "../src/cli/page.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { ProtocolSessionManager } from "../src/daemon/protocol-runner.js";
import { buildHq2SkillMarkdown } from "../src/daemon/skill-install.js";
import {
  acquireExclusiveAuthorityClaim,
  applyYjsTableCellEdit,
  PageAuthorityError,
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
  type PageApplyReceipt,
  type PageReadResult,
  type TableBlock,
  type ThreadBinding,
} from "../src/pages/index.js";
import type { HarnessProbeResult } from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const MEIR: PageActor = { actorId: "human:meir", kind: "human", handle: "Meir" };
const DANA: PageActor = { actorId: "human:dana", kind: "human", handle: "Dana" };
const ALEX: PageActor = { actorId: "human:alex", kind: "human", handle: "Alex" };
const VIEWER: PageActor = { actorId: "human:viewer", kind: "human", handle: "Sam" };
const NEON: PageActor = {
  actorId: "agent:neon",
  kind: "agent",
  handle: "neon",
  harness: "claude",
  teamId: "team-core",
  audienceScope: "team",
};
const ASTRA: PageActor = {
  actorId: "agent:astra",
  kind: "agent",
  handle: "astra",
  harness: "codex",
  teamId: "team-core",
  audienceScope: "team",
};

function setupStandingTeam(store: PageAuthorityStore): void {
  store.setStandingTeamAdmission({
    teamId: "team-core",
    workspaceId: "ws-1",
    designatedHumanOwner: { actorId: MEIR.actorId, handle: MEIR.handle },
    humanMembers: [
      { actorId: MEIR.actorId, handle: MEIR.handle, role: "editor" },
      { actorId: DANA.actorId, handle: DANA.handle, role: "editor" },
      { actorId: VIEWER.actorId, handle: VIEWER.handle, role: "viewer" },
    ],
    agents: [
      { actorId: NEON.actorId, handle: NEON.handle, harness: "claude", supportsIsolation: true },
      { actorId: ASTRA.actorId, handle: ASTRA.handle, harness: "codex", supportsIsolation: true },
    ],
    grantedBy: MEIR.actorId,
    grantedAt: new Date().toISOString(),
  });
}

function makeFakeRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  const probes: HarnessProbeResult[] = [
    { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
    { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    { id: "agy", name: "Antigravity", available: true, binary: "agy", source: "builtin" },
    { id: "grok", name: "Grok Build", available: true, binary: "grok", source: "builtin" },
  ];
  reg.probeAll = async () => probes;
  return reg;
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  pid = 42424;

  kill(): boolean {
    if (this.killed) return false;
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => this.emit("close", 0, "SIGTERM"));
    return true;
  }

  emitStdoutJson(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
}

async function postMcp(url: string, body: unknown, token?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return { status: resp.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("Living Pages Slice 1 (A57@10)", () => {
  it("exposes routable comment mentions for current thread members only", async () => {
    const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-page-mention-roster-") });
    setupStandingTeam(store);
    const admission = store.getStandingTeamAdmission("team-core")!;
    admission.agents = [
      { actorId: "profile-one", handle: "profile-one", harness: "codex" },
      { actorId: "profile-two", handle: "reviewer", boardProfile: "profile-two", harness: "claude" },
      { actorId: "local-seat", handle: "local-seat", boardProfile: null, harness: "codex" },
    ];
    admission.humanMembers.push({ actorId: "vercel:user:1234", handle: "project-reader", role: "editor" });
    store.setStandingTeamAdmission(admission);
    const { pageId } = await store.materializeThreadPage(MEIR, {
      workspaceId: "ws-1", teamId: "team-core", source: "#example", threadId: "msg-mentions",
    });
    const mentions = () => store.pageRead(MEIR, { pageId }).members?.flatMap((m) => m.boardMention ?? []).sort();
    expect(mentions()).toEqual(["@hq2/profile-one", "@hq2/profile-two", "@project-reader"]);
    admission.agents.shift();
    store.setStandingTeamAdmission(admission);
    expect(mentions()).toEqual(["@hq2/profile-two", "@project-reader"]);
    const groupPage = await store.materializeThreadPage(MEIR, {
      workspaceId: "ws-1", source: "hq-group/review", threadId: "msg-group",
    });
    await store.admitAgent(MEIR, groupPage.pageId, { actorId: "profile-two", handle: "reviewer", harness: "claude" });
    expect(store.pageRead(MEIR, { pageId: groupPage.pageId }).members?.flatMap((m) => m.boardMention ?? []))
      .toEqual(["@hq2/profile-two"]);
    const personal = await store.createPrivatePage(MEIR, { workspaceId: "ws-1", title: "Personal draft" });
    expect(store.pageRead(MEIR, { pageId: personal.pageId }).members?.every((m) => !m.boardMention)).toBe(true);
  });

  it("Gate 1: lazy 1:1 thread binding creates zero entries on open and converges concurrent edits/proposals onto one page with deterministic single human owner", async () => {
    const dir = makeTempDir("hq2-pages-g1-");
    const store = new PageAuthorityStore({ dataDir: dir });
    setupStandingTeam(store);

    const binding: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-handoff-1",
      teamId: "team-core",
      threadTitle: "When the point person runs out of quota",
    };

    // Opening untouched tab returns unmaterialized preview without Pages list entry, unread, or owner
    const preview1 = store.resolveThreadPage(MEIR, binding);
    const preview2 = store.resolveThreadPage(DANA, binding);
    expect(preview1.materialized).toBe(false);
    expect(preview1.pageId).toBe(preview2.pageId);
    expect(store.listPages(MEIR)).toEqual([]);
    expect(store.listPages(DANA)).toEqual([]);

    // Concurrent first edits (two humans, one simulating offline batch) + retried agent proposal converge onto ONE page
    const [human1, human2, agent1, agentRetry] = await Promise.all([
      store.humanMutateBlocks(MEIR, {
        threadBinding: binding,
        opId: "meir-init-1",
        addBlocks: [{ block: { type: "paragraph", text: "Current rule: hand off after 15m." } }],
      }),
      store.humanMutateBlocks(DANA, {
        threadBinding: binding,
        opId: "dana-offline-1",
        addBlocks: [{ block: { type: "paragraph", text: "Example: quota exhausted mid-PR." } }],
      }),
      store.pageApply(NEON, {
        threadBinding: binding,
        opId: "neon-first-draft-1",
        requesterId: MEIR.actorId,
        ops: [
          {
            key: "diag",
            op: "propose_block",
            block: {
              type: "diagram",
              format: "mermaid",
              source: "flowchart LR\nA-->B",
              textEquivalent: "Agent A hands off to Agent B",
            },
          },
        ],
      }),
      store.pageApply(NEON, {
        threadBinding: binding,
        opId: "neon-first-draft-1",
        requesterId: MEIR.actorId,
        ops: [
          {
            key: "diag",
            op: "propose_block",
            block: {
              type: "diagram",
              format: "mermaid",
              source: "flowchart LR\nA-->B",
              textEquivalent: "Agent A hands off to Agent B",
            },
          },
        ],
      }),
    ]);

    expect(human1.pageId).toBe(preview1.pageId);
    expect(human2.pageId).toBe(preview1.pageId);
    expect(agent1.pageId).toBe(preview1.pageId);
    expect(agentRetry.deduplicated || agent1.deduplicated).toBe(true);

    const pages = store.listPages(MEIR);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.pageId).toBe(preview1.pageId);

    const full = store.pageRead(MEIR, { pageId: preview1.pageId });
    expect(full.blocks).toHaveLength(3);
    expect(full.blocks.some((b) => b.type === "diagram")).toBe(true);
    expect(full.proposals).toHaveLength(0);
    expect([MEIR.actorId, DANA.actorId]).toContain(full.ownerId);

    // Ownership Case 2: human-requested agent-first -> requesting human editor owns it
    const binding2: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-req-owner",
      teamId: "team-core",
      threadTitle: "Dana asked Neon first",
    };
    const r2 = await store.pageApply(NEON, {
      threadBinding: binding2,
      opId: "neon-for-dana",
      requesterId: DANA.actorId,
      ops: [{ key: "d", op: "propose_block", draftBlocks: [{ type: "paragraph", text: "Draft for Dana" }] }],
    });
    expect(store.pageRead(DANA, { pageId: r2.pageId }).ownerId).toBe(DANA.actorId);

    // Ownership Case 3: offline agent-first -> team's designatedHumanOwner (Meir) owns it
    const binding3: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-agent-first-offline",
      teamId: "team-core",
      threadTitle: "Restart scenarios",
    };
    const r3 = await store.pageApply(NEON, {
      threadBinding: binding3,
      opId: "neon-offline-start",
      ops: [{ key: "d", op: "propose_block", draftBlocks: [{ type: "paragraph", text: "Autonomous table draft" }] }],
    });
    expect(store.pageRead(MEIR, { pageId: r3.pageId }).ownerId).toBe(MEIR.actorId);
  });

  it("Gate 2: standalone private page isolation, expiring single-use invites, forwarded invite rejection, viewer refusal, private agent audience isolation, live WS revoke disconnect, and log privacy", async () => {
    const dir = makeTempDir("hq2-pages-g2-");
    let nowMs = Date.parse("2026-12-09T12:00:00Z");
    const opLogs: Array<Record<string, unknown>> = [];
    const store = new PageAuthorityStore({
      dataDir: dir,
      now: () => nowMs,
      log: (entry) => opLogs.push(entry),
    });

    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanups.push(() => server.close());

    const meirToken = server.issueSessionToken(MEIR);
    const danaToken = server.issueSessionToken(DANA);
    const alexToken = server.issueSessionToken(ALEX);
    const viewerToken = server.issueSessionToken(VIEWER);

    // Origin isolation: /a/ artifacts and /rpc are strictly 404 on the Page server
    const artifactProbe = await fetch(`${bound.url}/a/A1/1`, {
      headers: { Authorization: `Bearer ${meirToken}` },
    });
    expect(artifactProbe.status).toBe(404);
    const rpcProbe = await fetch(`${bound.url}/rpc`, {
      headers: { Authorization: `Bearer ${meirToken}` },
    });
    expect(rpcProbe.status).toBe(404);

    // Create standalone private page visible only to Meir
    const secretSentence = "TOP_SECRET_PRIVATE_STRATEGY_9921";
    const created = await store.createPrivatePage(MEIR, {
      workspaceId: "ws-1",
      title: "Private Strategy",
      initialBlocks: [{ type: "paragraph", text: secretSentence }],
    });
    expect(() => store.pageRead(DANA, { pageId: created.pageId })).toThrow(/access/i);
    expect(store.listPages(DANA)).toHaveLength(0);

    // Expiring single-use invite bound to Dana
    const invite = await store.createInvite(MEIR, created.pageId, {
      invitedUserId: DANA.actorId,
      invitedHandle: DANA.handle,
      role: "editor",
      ttlMs: 60_000,
    });

    // Forwarded invite: Alex tries to redeem Dana's invite -> 403 request_access_required
    const fwdResp = await fetch(`${bound.url}/api/invites/${invite.token}/redeem`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alexToken}` },
    });
    expect(fwdResp.status).toBe(403);
    const fwdJson = (await fwdResp.json()) as { error: { code: string } };
    expect(fwdJson.error.code).toBe("request_access_required");

    // Dana redeems successfully once; second redemption fails (single-use)
    const redeemOk = await fetch(`${bound.url}/api/invites/${invite.token}/redeem`, {
      method: "POST",
      headers: { Authorization: `Bearer ${danaToken}` },
    });
    expect(redeemOk.status).toBe(200);
    const redeemAgain = await fetch(`${bound.url}/api/invites/${invite.token}/redeem`, {
      method: "POST",
      headers: { Authorization: `Bearer ${danaToken}` },
    });
    expect(redeemAgain.status).toBe(409);

    // Expired invite check
    const expInvite = await store.createInvite(MEIR, created.pageId, {
      invitedUserId: ALEX.actorId,
      invitedHandle: ALEX.handle,
      role: "viewer",
      ttlMs: 1_000,
    });
    nowMs += 5_000;
    await expect(store.redeemInvite(ALEX, expInvite.token)).rejects.toMatchObject({
      code: "invite_expired",
    });

    // Viewer write refusal
    await store.addHumanMember(MEIR, created.pageId, {
      actorId: VIEWER.actorId,
      handle: VIEWER.handle,
      role: "viewer",
    });
    const viewerWrite = await fetch(`${bound.url}/api/pages/${created.pageId}/mutate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ addBlocks: [{ block: { type: "paragraph", text: "Nope" } }] }),
    });
    expect(viewerWrite.status).toBe(403);

    // Private-page agent audience isolation check
    await expect(
      store.admitAgent(MEIR, created.pageId, {
        actorId: NEON.actorId,
        handle: NEON.handle,
        harness: "claude",
        supportsIsolation: false,
      }),
    ).rejects.toMatchObject({ code: "isolation_unavailable" });

    await expect(
      store.admitAgent(MEIR, created.pageId, {
        actorId: NEON.actorId,
        handle: NEON.handle,
        harness: "claude",
        supportsIsolation: true,
        hasBroaderAudience: true,
      }),
    ).rejects.toMatchObject({ code: "isolated_session_required" });

    // Admit Neon with isolated page session; non-isolated Neon is refused, isolated Neon succeeds
    await store.admitAgent(MEIR, created.pageId, {
      actorId: NEON.actorId,
      handle: NEON.handle,
      harness: "claude",
      supportsIsolation: true,
      hasBroaderAudience: true,
      isolatedSessionId: "iso-sess-1",
    });
    expect(() => store.pageRead(NEON, { pageId: created.pageId })).toThrow(/isolated/i);
    const isolatedNeon: PageActor = {
      ...NEON,
      audienceScope: "page_isolated",
      isolatedPageId: created.pageId,
    };
    expect(store.pageRead(isolatedNeon, { pageId: created.pageId }).title).toBe("Private Strategy");

    // Live WS connection for Dana -> revoking Dana immediately closes WS with 4403 and rejects future reads
    const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${created.pageId}`, {
      headers: { Authorization: `Bearer ${danaToken}` },
    });
    const wsMessages: Array<Record<string, unknown>> = [];
    const wsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
        wsMessages.push(parsed);
        if (parsed.type === "sync_init") resolve();
      });
    });

    await store.removeMember(MEIR, created.pageId, DANA.actorId);
    const closedInfo = await wsClosed;
    expect(closedInfo.code).toBe(4403);
    expect(wsMessages.some((m) => m.type === "access_revoked")).toBe(true);
    expect(() => store.pageRead(DANA, { pageId: created.pageId })).toThrow(/access/i);

    // Privacy check: operational logs NEVER contain page text or invite tokens
    const serializedLogs = JSON.stringify(opLogs);
    expect(serializedLogs).not.toContain(secretSentence);
    expect(serializedLogs).not.toContain(invite.token);
    expect(serializedLogs).not.toContain(expInvite.token);
  });

  it("Gate 3 & Gate 4: first-class Tables (typed cols, reorder/delete resilience, offline single-value conflicts) and per-item page_apply batch recovery with dependsOn & exact opId idempotency", async () => {
    const dir = makeTempDir("hq2-pages-g34-");
    const store = new PageAuthorityStore({ dataDir: dir });
    setupStandingTeam(store);

    const binding: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-table-batch",
      teamId: "team-core",
      threadTitle: "Restart scenarios",
    };

    const created = await store.humanMutateBlocks(MEIR, {
      threadBinding: binding,
      addBlocks: [
        {
          block: {
            type: "table",
            table: {
              tableId: "tbl-scenarios",
              title: "Handoff Scenarios",
              columns: [
                { colId: "c_scen", name: "Scenario", type: "text" },
                { colId: "c_status", name: "Status", type: "status", options: ["open", "verified", "blocked"] },
                { colId: "c_evid", name: "Evidence", type: "text" },
                { colId: "c_done", name: "Done", type: "checkbox" },
              ],
              rows: {
                r1: {
                  rowId: "r1",
                  cells: {
                    c_scen: { value: "Quota hit", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_status: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_evid: { value: "", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_done: { value: false, version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                  },
                  createdAt: "",
                  createdBy: MEIR.actorId,
                  updatedAt: "",
                  updatedBy: MEIR.actorId,
                },
                r2: {
                  rowId: "r2",
                  cells: {
                    c_scen: { value: "Rolling upgrade", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_status: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_evid: { value: "", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_done: { value: false, version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                  },
                  createdAt: "",
                  createdBy: MEIR.actorId,
                  updatedAt: "",
                  updatedBy: MEIR.actorId,
                },
                r3: {
                  rowId: "r3",
                  cells: {
                    c_scen: { value: "Host sleep", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_status: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_evid: { value: "", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    c_done: { value: false, version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                  },
                  createdAt: "",
                  createdBy: MEIR.actorId,
                  updatedAt: "",
                  updatedBy: MEIR.actorId,
                },
              },
              rowOrder: ["r1", "r2", "r3"],
            },
          },
        },
      ],
    });
    const pageId = created.pageId;

    // Column type change dry-run previews incompatible values
    const dryRun = await store.humanChangeTableColumnType(MEIR, pageId, "tbl-scenarios", "c_scen", "number", {
      dryRun: true,
    });
    expect(dryRun.applied).toBe(false);
    expect(dryRun.incompatibleRows).toHaveLength(3);

    // Simultaneous incompatible offline edits to a single-value `status` cell preserve BOTH values & authors
    await store.humanEditTableCell(MEIR, pageId, {
      tableId: "tbl-scenarios",
      rowId: "r3",
      colId: "c_status",
      value: "verified",
      expectedVersion: 1,
    });
    const offlineConflict = await store.humanEditTableCell(DANA, pageId, {
      tableId: "tbl-scenarios",
      rowId: "r3",
      colId: "c_status",
      value: "blocked",
      expectedVersion: 1, // stale offline base version
    });
    expect(offlineConflict.conflictRecorded).toBe(true);
    expect(offlineConflict.cell.conflicts).toHaveLength(2);
    expect(offlineConflict.cell.conflicts!.map((c) => `${c.authorHandle}:${c.value}`)).toEqual([
      "Meir:verified",
      "Dana:blocked",
    ]);

    // Human edits row 2 AND reorders rows after Neon read the table
    await store.humanEditTableCell(DANA, pageId, {
      tableId: "tbl-scenarios",
      rowId: "r2",
      colId: "c_evid",
      value: "Dana added live note on rolling upgrade",
    });
    await store.humanReorderTableRows(MEIR, pageId, "tbl-scenarios", ["r3", "r1", "r2"]);

    // Neon submits batch updating rows 1, 2, 3 + peer Ask depending on row 2 + independent peer Ask on row 1
    const batchReq = {
      pageId,
      opId: "neon-batch-rows-1",
      ops: [
        {
          key: "edit-r1",
          op: "propose_edit" as const,
          tableId: "tbl-scenarios",
          cells: [
            {
              rowId: "r1",
              colId: "c_evid",
              expectedValue: "",
              expectedType: "text" as const,
              proposedValue: "Verified in test #11",
              rationale: "Observed clean handoff",
            },
          ],
        },
        {
          key: "edit-r2",
          op: "propose_edit" as const,
          tableId: "tbl-scenarios",
          cells: [
            {
              rowId: "r2",
              colId: "c_evid",
              expectedValue: "",
              expectedType: "text" as const,
              proposedValue: "Stale evidence for r2",
            },
          ],
        },
        {
          key: "edit-r3",
          op: "propose_edit" as const,
          tableId: "tbl-scenarios",
          cells: [
            {
              rowId: "r3",
              colId: "c_evid",
              expectedValue: "",
              expectedType: "text" as const,
              proposedValue: "Verified host wake",
            },
          ],
        },
        {
          key: "ask-r2-dep",
          op: "ask_peer" as const,
          dependsOn: ["edit-r2"],
          recipientIds: [ASTRA.actorId],
          instruction: "Double-check row 2 evidence",
          tableId: "tbl-scenarios",
          targetRowIds: ["r2"],
        },
        {
          key: "ask-r1-indep",
          op: "ask_peer" as const,
          dependsOn: ["edit-r1"],
          refOpKey: "edit-r1",
          recipientIds: [ASTRA.actorId],
          instruction: "Verify row 1 test link",
          tableId: "tbl-scenarios",
          targetRowIds: ["r1"],
        },
      ],
    };

    const receipt1 = await store.pageApply(NEON, batchReq);
    expect(receipt1.ok).toBe(false); // partial because edit-r2 was stale
    expect(receipt1.deduplicated).toBe(false);
    const byKey = new Map(receipt1.results.map((r) => [r.key, r]));
    expect(byKey.get("edit-r1")!.status).toBe("delivered");
    expect(byKey.get("edit-r2")!.status).toBe("stale_target");
    expect(byKey.get("edit-r3")!.status).toBe("delivered");
    expect(byKey.get("ask-r2-dep")!.status).toBe("skipped_dependency");
    expect(byKey.get("ask-r1-indep")!.status).toBe("delivered");
    expect(receipt1.dispatchIntents).toHaveLength(1);
    expect(receipt1.dispatchIntents[0]!.recipientId).toBe(ASTRA.actorId);

    // Human text on r2 is strictly preserved
    const afterBatch = store.pageRead(MEIR, { pageId });
    const tbl = afterBatch.blocks[0] as TableBlock;
    expect(tbl.table.rows.r2!.cells.c_evid!.value).toBe("Dana added live note on rolling upgrade");
    expect(afterBatch.tasks).toHaveLength(1);

    // Lost-receipt retry with exact same opId returns exact saved receipt and creates ZERO duplicate tasks
    const receiptRetry = await store.pageApply(NEON, batchReq);
    expect(receiptRetry.deduplicated).toBe(true);
    expect(receiptRetry.results).toEqual(receipt1.results);
    expect(receiptRetry.dispatchIntents).toEqual(receipt1.dispatchIntents);
    expect(store.pageRead(MEIR, { pageId }).tasks).toHaveLength(1);

    // Reusing same opId with DIFFERENT payload returns 409 idempotency_payload_mismatch
    await expect(
      store.pageApply(NEON, {
        ...batchReq,
        ops: [{ key: "changed", op: "comment", text: "Different payload!" }],
      }),
    ).rejects.toMatchObject({ code: "idempotency_payload_mismatch", statusCode: 409 });

    // Row deletion resilience: delete r3, then try to Keep proposal for r3 -> missing_target (never crashes)
    await store.humanDeleteTableRow(MEIR, pageId, "tbl-scenarios", "r3");
    const r3PropId = byKey.get("edit-r3")!.proposalId!;
    const r3Keep = await store.decideProposal(MEIR, pageId, {
      proposalId: r3PropId,
      decision: "keep",
      decisionOpId: "keep-r3-deleted",
    });
    expect(r3Keep.ok).toBe(false);
    expect(r3Keep.cellOutcomes?.[0]?.status).toBe("missing_target");

    // Keeping row 1 lands accurately on row r1 despite row reordering!
    const r1PropId = byKey.get("edit-r1")!.proposalId!;
    const r1Keep = await store.decideProposal(MEIR, pageId, {
      proposalId: r1PropId,
      decision: "keep",
      decisionOpId: "keep-r1-ok",
    });
    expect(r1Keep.ok).toBe(true);
    const finalTbl = store.pageRead(MEIR, { pageId }).blocks[0] as TableBlock;
    expect(finalTbl.table.rows.r1!.cells.c_evid!.value).toBe("Verified in test #11");
  });

  it("Gate 5: agent transport parity (MCP -> lost reply -> CLI --json-stdin retry with same opId, revocation, work helper exclusion, and Claude/Codex persistent MCP start/resume/revocation)", async () => {
    const hq2Home = makeTempDir("hq2-pages-g5-home-");
    const cwd = makeTempDir("hq2-pages-g5-cwd-");
    const spawnedCalls: Array<{ bin: string; args: string[]; proc: FakeChildProcess }> = [];

    const daemon = new Hq2Daemon({
      hq2Home,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: (bin, args) => {
        const proc = new FakeChildProcess();
        spawnedCalls.push({ bin, args, proc });
        // Auto-respond to Codex app-server handshake if spawned as codex
        if (bin === "codex") {
          let buf = "";
          proc.stdin.on("data", (chunk: Buffer | string) => {
            buf += String(chunk);
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) {
                try {
                  const msg = JSON.parse(line) as { id?: number; method?: string };
                  if (msg.method === "initialize") {
                    proc.emitStdoutJson({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
                  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
                    proc.emitStdoutJson({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-thr-1" } } });
                  } else if (msg.method === "turn/start") {
                    proc.emitStdoutJson({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
                  }
                } catch {
                  // ignore
                }
              }
              nl = buf.indexOf("\n");
            }
          });
        }
        return proc as unknown as ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));

    // Create team with Claude + Codex persistent sessions
    const { team, sessions } = await daemon.createTeam({
      name: "pages-team",
      cwd,
      slots: [
        { name: "claude-lead", role: "lead", harness: "claude" },
        { name: "codex-peer", role: "reviewer", harness: "codex" },
      ],
    });
    const claudeSess = sessions.find((s) => s.harness === "claude")!;
    const codexSess = sessions.find((s) => s.harness === "codex")!;

    // Standing team admission grants both agents access to team thread pages before any human opens the tab
    daemon.pageStore.setStandingTeamAdmission({
      teamId: team.id,
      workspaceId: "ws-daemon",
      designatedHumanOwner: { actorId: MEIR.actorId, handle: MEIR.handle },
      humanMembers: [{ actorId: MEIR.actorId, handle: MEIR.handle, role: "editor" }],
      agents: [
        {
          actorId: claudeSess.boardProfile!,
          handle: claudeSess.boardProfile!,
          harness: "claude",
          supportsIsolation: true,
        },
        {
          actorId: codexSess.boardProfile!,
          handle: codexSess.boardProfile!,
          harness: "codex",
          supportsIsolation: true,
        },
      ],
      grantedBy: MEIR.actorId,
      grantedAt: new Date().toISOString(),
    });

    // 1. Verify Claude persistent session gets session-scoped --mcp-config on start, rotates on resume, and revokes on stop
    await daemon.startSession(claudeSess.id, "Check Living Pages");
    await vi.waitFor(() => expect(spawnedCalls.some((c) => c.bin === "claude")).toBe(true));
    const claudeCall1 = spawnedCalls.find((c) => c.bin === "claude")!;
    const mcpIdx = claudeCall1.args.indexOf("--mcp-config");
    expect(mcpIdx).toBeGreaterThan(-1);
    const claudeMcpJson = JSON.parse(claudeCall1.args[mcpIdx + 1]!) as {
      mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
    };
    const claudeServerName = Object.keys(claudeMcpJson.mcpServers)[0]!;
    const claudeEntry = claudeMcpJson.mcpServers[claudeServerName]!;
    const claudeToken1 = claudeEntry.headers.Authorization.replace(/^Bearer /, "");
    expect(claudeEntry.type).toBe("http");
    expect(daemon.mcpServer.hasActiveTokenForSession(claudeSess.id)).toBe(true);

    // tools/list on Claude's MCP grant includes page_read, page_apply, page_run
    const listResp = await postMcp(claudeEntry.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, claudeToken1);
    expect(listResp.status).toBe(200);
    const toolNames = (
      (listResp.json.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["page_read", "page_apply", "page_run"]));

    // 2. Submit multiline draft via MCP `page_apply` -> simulate lost reply -> retry via `hq2 page apply --json-stdin` with same opId
    const threadBinding: ThreadBinding = {
      workspaceId: "ws-daemon",
      source: "board",
      threadId: "thr-parity-1",
      teamId: team.id,
      threadTitle: "Transport parity thread",
    };
    const multilineDraft = "Line 1: Architecture summary\nLine 2: Atomic batching\nLine 3: Zero duplicates";
    const applyArgs = {
      threadBinding,
      opId: "op-parity-multiline-1",
      ops: [
        {
          key: "draft1",
          op: "propose_block",
          draftBlocks: [{ type: "paragraph", text: multilineDraft }],
          rationale: "Initial architecture draft",
        },
      ],
    };

    const mcpCall = await postMcp(
      claudeEntry.url,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "page_apply", arguments: applyArgs } },
      claudeToken1,
    );
    expect(mcpCall.status).toBe(200);
    const mcpText = (
      (mcpCall.json.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    const mcpReceipt = JSON.parse(mcpText) as PageApplyReceipt;
    expect(mcpReceipt.ok).toBe(true);
    expect(mcpReceipt.deduplicated).toBe(false);

    // Retry exact same opId through `hq2 page apply --json-stdin` CLI bound to Claude's session!
    const cliLines: string[] = [];
    const daemonRpcClient = {
      call: async <T,>(method: string, params?: Record<string, unknown>) =>
        (await daemon.handleRpcRequest(method, params ?? {})) as T,
    };
    await runPageCli(["apply", "--json-stdin"], {
      env: { HQ2_SESSION_ID: claudeSess.id },
      stdinText: async () => JSON.stringify(applyArgs),
      stdout: (line) => cliLines.push(line),
      client: daemonRpcClient,
    });
    const cliReceipt = JSON.parse(cliLines.join("\n")) as PageApplyReceipt;
    expect(cliReceipt.deduplicated).toBe(true);
    expect(cliReceipt.pageId).toBe(mcpReceipt.pageId);
    expect(cliReceipt.results).toEqual(mcpReceipt.results);

    // Page has exactly ONE live-landed draft block with the original author (deduplicated across MCP -> CLI retry)
    const pageAfterParity = daemon.pageStore.pageRead(MEIR, { pageId: mcpReceipt.pageId });
    expect(pageAfterParity.blocks).toHaveLength(1);
    expect(pageAfterParity.blocks[0]!.updatedBy).toBe(claudeSess.boardProfile);
    expect(pageAfterParity.blocks[0]!.type).toBe("paragraph");
    expect((pageAfterParity.blocks[0] as { text: string }).text).toBe(multilineDraft);
    expect(pageAfterParity.proposals).toHaveLength(0);

    // 3. Revoke Claude's admission -> BOTH MCP and CLI refuse the next operation
    await daemon.pageStore.removeMember(MEIR, mcpReceipt.pageId, claudeSess.boardProfile!);
    const mcpAfterRevoke = await postMcp(
      claudeEntry.url,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "page_apply",
          arguments: {
            pageId: mcpReceipt.pageId,
            opId: "op-after-revoke",
            ops: [{ key: "c", op: "comment", text: "Should fail" }],
          },
        },
      },
      claudeToken1,
    );
    expect((mcpAfterRevoke.json.result as { isError?: boolean }).isError).toBe(true);

    await expect(
      runPageCli(["apply", "--json-stdin"], {
        env: { HQ2_SESSION_ID: claudeSess.id },
        stdinText: async () =>
          JSON.stringify({
            pageId: mcpReceipt.pageId,
            opId: "op-after-revoke-cli",
            ops: [{ key: "c", op: "comment", text: "Should fail via CLI too" }],
          }),
        stdout: () => {},
        client: daemonRpcClient,
      }),
    ).rejects.toThrow(/access/i);

    // 4. Stopping Claude revokes its MCP token (401); restarting rotates to a fresh token
    await daemon.stopSession(claudeSess.id);
    const afterStopMcp = await postMcp(
      claudeEntry.url,
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      claudeToken1,
    );
    expect(afterStopMcp.status).toBe(401);

    await daemon.startSession(claudeSess.id, "Resume turn");
    await vi.waitFor(() => expect(spawnedCalls.filter((c) => c.bin === "claude").length).toBe(2));
    const claudeCall2 = spawnedCalls.filter((c) => c.bin === "claude")[1]!;
    const mcpIdx2 = claudeCall2.args.indexOf("--mcp-config");
    const claudeMcpJson2 = JSON.parse(claudeCall2.args[mcpIdx2 + 1]!) as {
      mcpServers: Record<string, { headers: { Authorization: string } }>;
    };
    const claudeToken2 = Object.values(claudeMcpJson2.mcpServers)[0]!.headers.Authorization.replace(/^Bearer /, "");
    expect(claudeToken2).not.toBe(claudeToken1);
    expect((await postMcp(claudeEntry.url, { jsonrpc: "2.0", id: 5, method: "tools/list" }, claudeToken2)).status).toBe(200);

    // 5. Verify Codex persistent session gets session-scoped mcp_servers config on start, and revokes on stop
    await daemon.startSession(codexSess.id, "Verify codex MCP");
    await vi.waitFor(() => expect(daemon.mcpServer.hasActiveTokenForSession(codexSess.id)).toBe(true));
    await daemon.stopSession(codexSess.id);
    await vi.waitFor(() => expect(daemon.mcpServer.hasActiveTokenForSession(codexSess.id)).toBe(false));

    // 6. Ephemeral work helper (`kind === "work"`) NEVER gets MCP token or CLI Page access
    const workSession = await daemon.createSession({
      name: "ephemeral-worker",
      harness: "claude",
      cwd,
    });
    const rawWork = (
      daemon as unknown as { state: { sessions: Array<{ id: string; kind?: string }> } }
    ).state.sessions.find((s) => s.id === workSession.id)!;
    rawWork.kind = "work";
    expect(() => daemon.mcpServer.issueTokenForSession(workSession.id)).toThrow(/ephemeral work/i);
    await expect(
      runPageCli(["read", mcpReceipt.pageId], {
        env: { HQ2_SESSION_ID: workSession.id, HQ2_SESSION_KIND: "work" },
        stdout: () => {},
        client: daemonRpcClient,
      }),
    ).rejects.toThrow(/ephemeral work/i);

    // Skill markdown includes Living Pages + page_run workflow example
    const skillMd = buildHq2SkillMarkdown();
    expect(skillMd).toContain("page_read");
    expect(skillMd).toContain("page_apply");
    expect(skillMd).toContain("page_run");
  });

  it("Gate 6: Ask status, clarifying comments leave Ask open, committed answer + lost-ACK retry, retry attempt fencing, and 3-turn agent-to-agent limit", async () => {
    const dir = makeTempDir("hq2-pages-g6-");
    let nowMs = Date.parse("2026-12-09T13:00:00Z");
    const store = new PageAuthorityStore({ dataDir: dir, now: () => nowMs });
    setupStandingTeam(store);

    const binding: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-asks-1",
      teamId: "team-core",
      threadTitle: "Ask lifecycle test",
    };
    const p = await store.humanMutateBlocks(MEIR, {
      threadBinding: binding,
      addBlocks: [
        { block: { blockId: "b1", type: "paragraph", text: "Rule A: fail fast." } },
        { block: { blockId: "b2", type: "paragraph", text: "Rule B: retry safely." } },
      ],
    });
    const pageId = p.pageId;

    // Give Astra TWO open Asks
    const askBatch = await store.pageApply(MEIR, {
      pageId,
      opId: "meir-two-asks",
      ops: [
        { key: "ask1", op: "ask_peer", recipientIds: [ASTRA.actorId], blockId: "b1", instruction: "Critique Rule A" },
        { key: "ask2", op: "ask_peer", recipientIds: [ASTRA.actorId], blockId: "b2", instruction: "Improve Rule B" },
      ],
    });
    const ask1Id = askBatch.results[0]!.askId!;
    const task1Id = askBatch.results[0]!.taskIds![0]!;
    const ask2Id = askBatch.results[1]!.askId!;
    const task2Id = askBatch.results[1]!.taskIds![0]!;
    const attempt1 = askBatch.dispatchIntents[0]!.attemptId;
    const attempt2 = askBatch.dispatchIntents[1]!.attemptId;

    // Claim task1 and advance clock > 30s without heartbeat -> waiting_for_update
    await store.claimTask(pageId, task1Id, attempt1);
    nowMs += 35_000;
    const task1State = store.pageRead(MEIR, { pageId }).tasks!.find((t) => t.taskId === task1Id)!;
    expect(store.getAskTaskDisplayState(task1State)).toBe("waiting_for_update");

    // Unrelated thread run ends -> BOTH Asks remain open
    store.notifyUnrelatedRunEnded(ASTRA.actorId, "unrelated-thread-999");

    // Clarifying comment on Ask 1 -> leaves Ask 1 OPEN (not answered!)
    await store.pageApply(ASTRA, {
      pageId,
      opId: "astra-clarify-1",
      ops: [
        {
          key: "clarify",
          op: "comment",
          blockId: "b1",
          askId: ask1Id,
          isClarification: true,
          answerFor: { askId: ask1Id, taskId: task1Id, attemptId: attempt1 },
          text: "Do you mean fail fast on startup or per-request?",
        },
      ],
    });
    let tasks = store.pageRead(MEIR, { pageId }).tasks!;
    expect(tasks.find((t) => t.taskId === task1Id)!.status).toBe("claimed");
    expect(tasks.find((t) => t.taskId === task2Id)!.status).toBe("waiting_to_deliver");

    // Commit answer on Ask 2 + lost-ACK retry -> ONLY Ask 2 answered, single contribution
    const ans2Req = {
      pageId,
      opId: "astra-answer-2",
      ops: [
        {
          key: "edit-b2",
          op: "propose_edit" as const,
          blockId: "b2",
          expectedText: "Rule B: retry safely.",
          proposedText: "Rule B: retry safely with bounded backoff and idempotency keys.",
          answerFor: { askId: ask2Id, taskId: task2Id, attemptId: attempt2 },
        },
      ],
    };
    const ans2First = await store.pageApply(ASTRA, ans2Req);
    const ans2Retry = await store.pageApply(ASTRA, ans2Req);
    expect(ans2First.results[0]!.status).toBe("delivered");
    expect(ans2Retry.deduplicated).toBe(true);
    tasks = store.pageRead(MEIR, { pageId }).tasks!;
    expect(tasks.find((t) => t.taskId === task2Id)!.status).toBe("answered");
    expect(tasks.find((t) => t.taskId === task1Id)!.status).toBe("claimed");
    expect(store.pageRead(MEIR, { pageId }).proposals).toHaveLength(1);

    // Retry task 1 -> fences attempt1 so late result from attempt1 is rejected with `attempt_fenced`
    const retried = await store.retryTask(MEIR, pageId, task1Id);
    expect(retried.task.attemptId).not.toBe(attempt1);
    const lateOldAttempt = await store.pageApply(ASTRA, {
      pageId,
      opId: "astra-late-old-attempt",
      ops: [
        {
          key: "late",
          op: "comment",
          blockId: "b1",
          text: "Late result from old fenced attempt",
          answerFor: { askId: ask1Id, taskId: task1Id, attemptId: attempt1 },
        },
      ],
    });
    expect(lateOldAttempt.results[0]!.status).toBe("attempt_fenced");

    // Fresh attempt succeeds
    const freshAttempt = await store.pageApply(ASTRA, {
      pageId,
      opId: "astra-fresh-attempt",
      ops: [
        {
          key: "fresh",
          op: "comment",
          blockId: "b1",
          text: "Answer on fresh attempt",
          answerFor: { askId: ask1Id, taskId: task1Id, attemptId: retried.task.attemptId },
        },
      ],
    });
    expect(freshAttempt.results[0]!.status).toBe("delivered");
    expect(store.pageRead(MEIR, { pageId }).tasks!.find((t) => t.taskId === task1Id)!.status).toBe("answered");

    // 3-turn agent-to-agent follow-up limit until a human continues
    const a2a1 = await store.pageApply(NEON, {
      pageId,
      opId: "a2a-turn-1",
      ops: [{ key: "k", op: "ask_peer", recipientIds: [ASTRA.actorId], instruction: "Turn 1" }],
    });
    const rootAskId = a2a1.results[0]!.askId!;
    expect(a2a1.results[0]!.status).toBe("delivered"); // turn 1

    const a2a2 = await store.pageApply(ASTRA, {
      pageId,
      opId: "a2a-turn-2",
      ops: [{ key: "k", op: "ask_peer", parentAskId: rootAskId, recipientIds: [NEON.actorId], instruction: "Turn 2" }],
    });
    expect(a2a2.results[0]!.status).toBe("delivered"); // turn 2

    const a2a3 = await store.pageApply(NEON, {
      pageId,
      opId: "a2a-turn-3",
      ops: [{ key: "k", op: "ask_peer", parentAskId: rootAskId, recipientIds: [ASTRA.actorId], instruction: "Turn 3" }],
    });
    expect(a2a3.results[0]!.status).toBe("delivered"); // turn 3

    const a2a4 = await store.pageApply(ASTRA, {
      pageId,
      opId: "a2a-turn-4-blocked",
      ops: [{ key: "k", op: "ask_peer", parentAskId: rootAskId, recipientIds: [NEON.actorId], instruction: "Turn 4 should block" }],
    });
    expect(a2a4.results[0]!.status).toBe("rejected");
    expect(a2a4.results[0]!.reason).toMatch(/3 turns/i);

    // Human comments on that Ask -> resets turn counter so agent follow-up can continue!
    await store.pageApply(MEIR, {
      pageId,
      opId: "meir-continues-a2a",
      ops: [{ key: "c", op: "comment", askId: rootAskId, text: "Keep going, check edge case 4." }],
    });
    const a2aAfterHuman = await store.pageApply(ASTRA, {
      pageId,
      opId: "a2a-after-human",
      ops: [{ key: "k", op: "ask_peer", parentAskId: rootAskId, recipientIds: [NEON.actorId], instruction: "Checking edge case 4" }],
    });
    expect(a2aAfterHuman.results[0]!.status).toBe("delivered");
  });

  it("Gate 7: atomic Keep race, competing wording suggestions, safe Restore with docGeneration Yjs fencing, personal Changes markSeen, assets & backup/restore", async () => {
    const dir = makeTempDir("hq2-pages-g7-");
    const store = new PageAuthorityStore({ dataDir: dir });

    const created = await store.createPrivatePage(MEIR, {
      workspaceId: "ws-1",
      title: "Handoff Spec",
      initialBlocks: [
        { blockId: "blk-rule", type: "paragraph", text: "The point person yields after timeout." },
        { blockId: "blk-other", type: "paragraph", text: "The point person yields after timeout." },
      ],
    });
    const pageId = created.pageId;
    await store.addHumanMember(MEIR, pageId, { actorId: DANA.actorId, handle: DANA.handle, role: "editor" });
    await store.admitAgent(MEIR, pageId, {
      actorId: NEON.actorId,
      handle: NEON.handle,
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "iso-1",
    });
    await store.admitAgent(MEIR, pageId, {
      actorId: ASTRA.actorId,
      handle: ASTRA.handle,
      harness: "codex",
      supportsIsolation: true,
      isolatedSessionId: "iso-2",
    });
    const isoNeon: PageActor = { ...NEON, audienceScope: "page_isolated", isolatedPageId: pageId };
    const isoAstra: PageActor = { ...ASTRA, audienceScope: "page_isolated", isolatedPageId: pageId };

    // Save milestone revision before edits
    const milestone = await store.saveMilestone(MEIR, pageId, { name: "Agreed v1" });

    // Capture a stale Yjs client snapshot at docGeneration 1
    const yjsInit = store.getYjsState(DANA, pageId);
    const offlineClientDoc = new Y.Doc();
    Y.applyUpdate(offlineClientDoc, yjsInit.update);

    // Two competing wording suggestions on `blk-rule`
    const s1 = await store.pageApply(isoNeon, {
      pageId,
      opId: "neon-sugg-1",
      ops: [
        {
          key: "w1",
          op: "propose_edit",
          blockId: "blk-rule",
          expectedText: "The point person yields after timeout.",
          proposedText: "The point person hands off cleanly after 15 minutes.",
        },
      ],
    });
    const s2 = await store.pageApply(isoAstra, {
      pageId,
      opId: "astra-sugg-2",
      ops: [
        {
          key: "w2",
          op: "propose_edit",
          blockId: "blk-rule",
          expectedText: "The point person yields after timeout.",
          proposedText: "The point person pauses until quota resets.",
        },
      ],
    });
    const prop1Id = s1.results[0]!.proposalId!;
    const prop2Id = s2.results[0]!.proposalId!;

    // Also add a comment on blk-other, then delete blk-other -> comment stays open/replyable/resolvable with preserved quote
    const cRes = await store.pageApply(MEIR, {
      pageId,
      opId: "meir-cmt-other",
      ops: [{ key: "c", op: "comment", blockId: "blk-other", text: "Is this duplicate needed?" }],
    });
    const cThreadId = cRes.results[0]!.commentThreadId!;

    // Concurrent Keep race between Dana and Meir -> first valid decision wins; loser sees "Dana kept this a moment ago"
    const [danaRes, meirRes] = await Promise.all([
      store.decideProposal(DANA, pageId, {
        proposalId: prop1Id,
        decision: "keep",
        decisionOpId: "dana-keep-1",
      }),
      store.decideProposal(MEIR, pageId, {
        proposalId: prop1Id,
        decision: "keep",
        decisionOpId: "meir-keep-1",
      }),
    ]);
    const winner = danaRes.ok ? danaRes : meirRes;
    const loser = danaRes.ok ? meirRes : danaRes;
    expect(winner.ok).toBe(true);
    expect(winner.status).toBe("kept");
    expect(loser.ok).toBe(false);
    expect(loser.status).toBe("already_decided");
    expect(loser.message).toMatch(/kept this a moment ago/i);

    // Duplicate click with winner's decisionOpId returns original outcome deduplicated
    const winnerActor = danaRes.ok ? DANA : MEIR;
    const dupRes = await store.decideProposal(winnerActor, pageId, {
      proposalId: prop1Id,
      decision: "keep",
      decisionOpId: winner.decisionOpId,
    });
    expect(dupRes.deduplicated).toBe(true);
    expect(dupRes.status).toBe("kept");

    // Competing suggestion s2 was automatically marked stale with originalQuote & currentText preserved
    const prop2 = store.pageRead(MEIR, { pageId }).proposals!.find((p) => p.proposalId === prop2Id)!;
    expect(prop2.status).toBe("stale");
    expect(prop2.staleInfo?.originalQuote).toBe("The point person yields after timeout.");
    expect(prop2.staleInfo?.currentText).toBe("The point person hands off cleanly after 15 minutes.");

    // Delete blk-other: comment stays open with preserved quote and can be resolved;
    // suggestion targeting deleted blk-other NEVER matches identical text in another block
    await store.humanMutateBlocks(MEIR, { pageId, deleteBlockIds: ["blk-other"] });
    const commentAfterDelete = store.pageRead(MEIR, { pageId }).commentThreads!.find(
      (t) => t.commentThreadId === cThreadId,
    )!;
    expect(commentAfterDelete.blockDeleted).toBe(true);
    expect(commentAfterDelete.quotedText).toContain("yields after timeout");
    const resolvedCmt = await store.resolveCommentThread(DANA, pageId, cThreadId);
    expect(resolvedCmt.status).toBe("resolved");

    const delTargetSugg = await store.pageApply(isoNeon, {
      pageId,
      opId: "neon-deleted-blk",
      ops: [
        {
          key: "x",
          op: "propose_edit",
          blockId: "blk-other",
          expectedText: "The point person yields after timeout.",
          proposedText: "Should not match elsewhere",
        },
      ],
    });
    expect(delTargetSugg.results[0]!.status).toBe("missing_target");

    // Personal Changes & markSeen(upToSeq) only advances to upToSeq, leaving newer arrivals unread
    const beforeSeen = store.getChanges(MEIR, pageId);
    const seenTarget = beforeSeen.headSeq;
    await store.markSeen(MEIR, pageId, seenTarget);
    // Dana makes a newer edit after Meir's seenTarget
    await store.humanMutateBlocks(DANA, {
      pageId,
      addBlocks: [{ block: { blockId: "blk-extra", type: "paragraph", text: "Newer note by Dana" } }],
    });
    const afterNewer = store.getChanges(MEIR, pageId);
    expect(afterNewer.lastSeenSeq).toBe(seenTarget);
    expect(afterNewer.sinceVisit.length).toBeGreaterThan(0);
    expect(afterNewer.sinceVisit.every((c) => c.seq > seenTarget)).toBe(true);

    // Safe Restore: stale expectedHeadSeq returns head_moved without mutating
    const staleRestore = await store.restoreRevision(MEIR, pageId, {
      targetRevisionId: milestone.revisionId,
      expectedHeadSeq: seenTarget, // outdated!
      opId: "restore-stale-1",
    });
    expect(staleRestore.ok).toBe(false);
    expect(staleRestore.status).toBe("head_moved");
    expect(staleRestore.blockDiff.length).toBeGreaterThan(0);

    // Confirm against exact headSeq -> restores blocks, increments docGeneration, preserves comments/history
    const exactHead = store.pageRead(MEIR, { pageId }).seq;
    const restored = await store.restoreRevision(MEIR, pageId, {
      targetRevisionId: milestone.revisionId,
      expectedHeadSeq: exactHead,
      opId: "restore-exact-1",
    });
    expect(restored.ok).toBe(true);
    expect(restored.status).toBe("restored");
    expect(restored.docGeneration).toBe(2);
    expect(store.pageRead(MEIR, { pageId }).commentThreads!.some((c) => c.commentThreadId === cThreadId)).toBe(true);

    // Offline Yjs edit from docGeneration 1 is FENCED (`stale_generation`) and cannot silently undo Restore!
    offlineClientDoc.getText("text:blk-rule").insert(0, "STALE OFFLINE ");
    const staleUpdate = Y.encodeStateAsUpdate(offlineClientDoc, yjsInit.stateVector);
    await expect(
      store.applyHumanYjsUpdate(DANA, {
        pageId,
        update: staleUpdate,
        baseDocGeneration: 1,
      }),
    ).rejects.toMatchObject({ code: "stale_generation", statusCode: 409 });

    // Content-addressed assets: MIME & size validation + access check
    await expect(
      store.storeAsset(MEIR, pageId, { bytes: Buffer.from("<script>alert(1)</script>"), mimeType: "text/html" }),
    ).rejects.toMatchObject({ code: "unsupported_media_type", statusCode: 415 });
    const smallStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-pages-tiny-"), maxAssetBytes: 16 });
    const tinyPage = await smallStore.createPrivatePage(MEIR, { workspaceId: "ws-1", title: "Tiny" });
    await expect(
      smallStore.storeAsset(MEIR, tinyPage.pageId, { bytes: Buffer.alloc(32, 1), mimeType: "image/png" }),
    ).rejects.toMatchObject({ code: "asset_too_large", statusCode: 413 });

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
    const assetMeta = await store.storeAsset(MEIR, pageId, { bytes: pngBytes, mimeType: "image/png" });
    expect(store.readAsset(DANA, pageId, assetMeta.hash).bytes.equals(pngBytes)).toBe(true);
    expect(() => store.readAsset(ALEX, pageId, assetMeta.hash)).toThrow(/access/i);

    // Markdown export includes accepted content
    const md = store.exportMarkdown(MEIR, pageId);
    expect(md.markdown).toContain("# Handoff Spec");
    expect(md.markdown).toContain("The point person yields after timeout.");

    // Full backup / restore into a brand-new server/store
    const backup = store.createBackup();
    const restoredDir = makeTempDir("hq2-pages-restored-");
    const freshStore = new PageAuthorityStore({ dataDir: restoredDir });
    const restoreCounts = freshStore.restoreBackup(backup);
    expect(restoreCounts.pageCount).toBe(1);
    expect(restoreCounts.assetCount).toBe(1);
    expect(freshStore.pageRead(MEIR, { pageId }).docGeneration).toBe(2);
    expect(freshStore.readAsset(MEIR, pageId, assetMeta.hash).bytes.equals(pngBytes)).toBe(true);
    expect(freshStore.listRevisions(MEIR, pageId).some((r) => r.name === "Agreed v1")).toBe(true);
  });

  it("A66@1 regressions: single-writer lockfile + daemon-to-room routing + fresh-home operator auth & team sync", async () => {
    const hq2Home = makeTempDir("hq2-a66-fresh-");
    const cwd = makeTempDir("hq2-a66-cwd-");
    const dataDir = join(hq2Home, "pages");

    // 1. Fresh empty home: create team through supported Hq2Daemon entry point (auto-syncs standing team admission!)
    const daemon = new Hq2Daemon({
      hq2Home,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));

    const { team, sessions } = await daemon.createTeam({
      name: "alpha",
      cwd,
      slots: [{ name: "writer", role: "driver", harness: "claude" }],
    });
    const writer = sessions[0]!;

    // 2. Start single-writer PageAuthorityServer on dataDir; a 2nd server on the same dataDir MUST be rejected!
    const room = new PageAuthorityServer({ store: new PageAuthorityStore({ dataDir }) });
    const bound = await room.start();
    cleanups.push(() => room.close());

    const duplicateRoom = new PageAuthorityServer({ store: new PageAuthorityStore({ dataDir }) });
    await expect(duplicateRoom.start()).rejects.toMatchObject({
      code: "authority_already_running",
      statusCode: 409,
    });

    // 3. Operator signs in through supported `hq2 page auth` CLI entry point (no test-only issueSessionToken!)
    const authLines: string[] = [];
    await runPageCli(["auth", "--data-dir", dataDir], {
      env: { HQ2_HOME: hq2Home },
      stdout: (line) => authLines.push(line),
    });
    const authOut = JSON.parse(authLines.join("\n")) as { ok: boolean; url: string; token: string };
    expect(authOut.ok).toBe(true);
    expect(authOut.url).toBe(bound.url);

    // 4. Daemon submits agent proposal on a fresh team thread -> routes through live single-writer room!
    const threadBinding: ThreadBinding = {
      workspaceId: "default",
      source: "board",
      threadId: "thr-fresh-e2e",
      teamId: team.id,
      threadTitle: "Fresh home design",
    };
    const receipt = (await daemon.handleRpcRequest("page.apply", {
      callerSessionId: writer.id,
      threadBinding,
      opId: "from-daemon-fresh-1",
      ops: [{ key: "p1", op: "propose_block", block: { type: "paragraph", text: "Daemon proposal text" } }],
    })) as PageApplyReceipt;
    expect(receipt.ok).toBe(true);

    // 5. Authenticated operator IMMEDIATELY sees the daemon proposal from the HTTP room, renames title,
    //    and after restart BOTH the proposal and the new title survive!
    const headers = { Authorization: `Bearer ${authOut.token}`, "Content-Type": "application/json" };
    const roomHead = (await fetch(`${bound.url}/api/pages/${receipt.pageId}`, { headers }).then((r) =>
      r.json(),
    )) as PageReadResult;
    expect(roomHead.blocks).toHaveLength(1);
    expect(roomHead.blocks[0]!.updatedBy).toBe(writer.boardProfile);

    const renameResp = await fetch(`${bound.url}/api/pages/${receipt.pageId}/mutate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Renamed by operator" }),
    });
    expect(renameResp.status).toBe(200);

    const reloaded = new PageAuthorityStore({ dataDir }).pageRead(
      { actorId: "human:operator", kind: "human", handle: "operator" },
      { pageId: receipt.pageId },
    );
    expect(reloaded.title).toBe("Renamed by operator");
    expect(reloaded.blocks).toHaveLength(1);
  });

  it("A66@1 regressions: cell-level Yjs offline table edits survive either delivery order, single-value cell conflicts surface, failed disk writes stay uncommitted, and refused first contribution never materializes thread", async () => {
    const dir = makeTempDir("hq2-a66-store-");
    const store = new PageAuthorityStore({ dataDir: dir });
    setupStandingTeam(store);

    const binding: ThreadBinding = {
      workspaceId: "ws-1",
      source: "board",
      threadId: "thr-offline-yjs",
      teamId: "team-core",
      threadTitle: "Offline Yjs Table",
    };

    // 1. FIRST_CONTRIBUTION: refused ask_peer on unmaterialized thread leaves materialized: false
    const badThread: ThreadBinding = { ...binding, threadId: "thr-refused-first" };
    expect(store.resolveThreadPage(MEIR, badThread).materialized).toBe(false);
    await expect(
      store.pageApply(NEON, {
        threadBinding: badThread,
        opId: "bad-first-op",
        ops: [{ key: "ask", op: "ask_peer", recipientIds: ["former-reviewer"], instruction: "Review" }],
      }),
    ).rejects.toMatchObject({ code: "recipient_not_admitted" });
    expect(store.resolveThreadPage(MEIR, badThread).materialized).toBe(false);
    expect(store.listPages(MEIR)).toHaveLength(0);

    // 2. OFFLINE_ROWS: both cell-level applyYjsTableCellEdit AND whole-block Yjs updates preserve different rows in EITHER order
    //    AND incompatible edits to the same single-value status cell record conflicts!
    const created = await store.humanMutateBlocks(MEIR, {
      threadBinding: binding,
      addBlocks: [
        {
          block: {
            blockId: "ledger",
            type: "table",
            table: {
              tableId: "cases",
              title: "Cases",
              columns: [
                { colId: "decision", name: "Decision", type: "text" },
                { colId: "status", name: "Status", type: "status", options: ["open", "approved", "blocked"] },
              ],
              rows: {
                "case-032": {
                  rowId: "case-032",
                  cells: {
                    decision: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    status: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                  },
                  createdAt: "",
                  createdBy: MEIR.actorId,
                  updatedAt: "",
                  updatedBy: MEIR.actorId,
                },
                "case-072": {
                  rowId: "case-072",
                  cells: {
                    decision: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                    status: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
                  },
                  createdAt: "",
                  createdBy: MEIR.actorId,
                  updatedAt: "",
                  updatedBy: MEIR.actorId,
                },
              },
              rowOrder: ["case-032", "case-072"],
            },
          },
        },
      ],
    });
    const pageId = created.pageId;
    const base = store.getYjsState(MEIR, pageId);

    // Build two offline edits using applyYjsTableCellEdit (delivered in reverse order [second, first]!)
    const makeCellUpdate = (rowId: string, colId: string, value: string, authorId: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, base.update);
      applyYjsTableCellEdit(doc, { tableId: "cases", rowId, colId, value, authorId });
      return Y.encodeStateAsUpdate(doc, base.stateVector);
    };
    const u1 = makeCellUpdate("case-032", "decision", "first editor", MEIR.actorId);
    const u2 = makeCellUpdate("case-072", "decision", "second editor", DANA.actorId);
    await store.applyHumanYjsUpdate(DANA, { pageId, baseDocGeneration: base.docGeneration, update: u2 });
    await store.applyHumanYjsUpdate(MEIR, { pageId, baseDocGeneration: base.docGeneration, update: u1 });
    const rowsAfter = (store.pageRead(MEIR, { pageId }).blocks[0] as TableBlock).table.rows;
    expect(rowsAfter["case-032"]!.cells.decision!.value).toBe("first editor");
    expect(rowsAfter["case-072"]!.cells.decision!.value).toBe("second editor");

    // Simultaneous incompatible offline edits to the SAME single-value `status` cell surface in `cell.conflicts`!
    const base2 = store.getYjsState(MEIR, pageId);
    const s1 = (() => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, base2.update);
      applyYjsTableCellEdit(doc, { tableId: "cases", rowId: "case-032", colId: "status", value: "approved", authorId: MEIR.actorId });
      return Y.encodeStateAsUpdate(doc, base2.stateVector);
    })();
    const s2 = (() => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, base2.update);
      applyYjsTableCellEdit(doc, { tableId: "cases", rowId: "case-032", colId: "status", value: "blocked", authorId: DANA.actorId });
      return Y.encodeStateAsUpdate(doc, base2.stateVector);
    })();
    await store.applyHumanYjsUpdate(MEIR, { pageId, baseDocGeneration: base2.docGeneration, update: s1 });
    await store.applyHumanYjsUpdate(DANA, { pageId, baseDocGeneration: base2.docGeneration, update: s2 });
    const conflictCell = (store.pageRead(MEIR, { pageId }).blocks[0] as TableBlock).table.rows["case-032"]!.cells.status!;
    expect(conflictCell.conflicts).toHaveLength(2);
    expect(conflictCell.conflicts!.map((c) => `${c.authorHandle}:${c.value}`)).toEqual([
      "Meir:approved",
      "Dana:blocked",
    ]);

    // 3. STORAGE_RETRY: failed disk write leaves zero uncommitted receipts; retry after recovery commits durably
    const diskReq = {
      pageId,
      opId: "disk-fail-retry-1",
      ops: [{ key: "d", op: "propose_block" as const, block: { type: "paragraph" as const, text: "Durable note" } }],
    };
    const storagePath = join(dir, "pages");
    const preservedPath = join(dir, "pages-preserved");
    renameSync(storagePath, preservedPath);
    try {
      writeFileSync(storagePath, "blocked");
      await expect(store.pageApply(NEON, diskReq)).rejects.toThrow();
    } finally {
      if (existsSync(storagePath)) unlinkSync(storagePath);
      renameSync(preservedPath, storagePath);
    }
    expect(store.pageRead(MEIR, { pageId }).blocks).toHaveLength(1);
    const retry = await store.pageApply(NEON, diskReq);
    expect(retry.ok).toBe(true);
    expect(retry.deduplicated).toBe(false);
    expect(new PageAuthorityStore({ dataDir: dir }).pageRead(MEIR, { pageId }).blocks).toHaveLength(2);
  });

  it("Security hardening (A66@1 + Hydrogen _126): Claude MCP never grants blanket wildcard or artifact_publish auto-allow, narrows Bash(hq2 page *), and CLI blocks operator subcommands inside agent sessions", async () => {
    const claude = new ClaudeHarnessAdapter(makeTempDir("hq2-claude-sec-"));
    const session = {
      id: "s-claude-sec",
      name: "neon",
      harness: "claude" as const,
      host: "local",
      cwd: "/tmp",
      tmuxSession: "hq2-s-claude-sec",
      desiredState: "running" as const,
      status: "completed" as const,
      attachedClients: 0,
      restartCount: 0,
      restartCountWindow: [],
      queuedWakeups: [],
      settings: { permissions: "accept-edits" as const },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };

    // A66@4 + Hydrogen _143: NEVER pass static `--allowedTools mcp__<srv>__*` flags at launch so ALL
    // hq2 MCP tool calls flow through native `can_use_tool` where live policy is evaluated per call!
    const builtAuto = claude.buildProtocolCommand({
      session,
      prompt: "hi",
      socketPath: "/tmp/hq2.sock",
      hq2Mcp: { serverName: "hq2_abcd1234", url: "http://127.0.0.1:9999/mcp", token: "tok", autoApprove: true },
    });
    expect(builtAuto.argv).toContain("--mcp-config");
    expect(builtAuto.argv.some((a) => a.startsWith("mcp__hq2_abcd1234__"))).toBe(false);
    expect(builtAuto.argv).not.toContain("Bash(hq2 page *)");
    expect(builtAuto.argv).toContain("Bash(hq2 page read *)");
    expect(builtAuto.argv).toContain("Bash(hq2 page apply *)");

    // With autoApprove: false OR plan mode -> ZERO MCP --allowedTools entries
    const builtNoAuto = claude.buildProtocolCommand({
      session,
      prompt: "hi",
      socketPath: "/tmp/hq2.sock",
      hq2Mcp: { serverName: "hq2_abcd1234", url: "http://127.0.0.1:9999/mcp", token: "tok", autoApprove: false },
    });
    expect(builtNoAuto.argv.some((a) => a.startsWith("mcp__hq2_abcd1234__"))).toBe(false);

    const builtPlan = claude.buildProtocolCommand({
      session: { ...session, settings: { permissions: "plan" } },
      prompt: "hi",
      socketPath: "/tmp/hq2.sock",
      hq2Mcp: { serverName: "hq2_abcd1234", url: "http://127.0.0.1:9999/mcp", token: "tok", autoApprove: true },
    });
    expect(builtPlan.argv.some((a) => a.startsWith("mcp__hq2_abcd1234__"))).toBe(false);
    // A66@3 + Hydrogen _137: plan mode omits mutating Page shell rules while keeping read-only ones
    expect(builtPlan.argv).not.toContain("Bash(hq2 page apply *)");
    expect(builtPlan.argv).not.toContain("Bash(hq2 page run *)");
    expect(builtPlan.argv).toContain("Bash(hq2 page read *)");
    expect(builtPlan.argv).toContain("Bash(hq2 page list *)");

    // CLI operator-only subcommands rejected inside ANY managed agent session (even with --data-dir)
    const dir = makeTempDir("hq2-cli-sec-");
    for (const args of [
      ["serve", "--data-dir", dir],
      ["backup", join(dir, "b.json"), "--data-dir", dir],
      ["restore-backup", join(dir, "b.json"), "--data-dir", dir],
      ["auth", "--data-dir", dir],
      ["share", "pg_1", "--agent", "a1"],
      ["invite", "pg_1", "--user", "u1"],
      ["team-admit", "t1"],
    ]) {
      await expect(
        runPageCli(args, {
          env: { HQ2_SESSION_ID: "sess-agent-1" },
          stdout: () => {},
        }),
      ).rejects.toThrow(/reserved for the human operator/i);
    }
  });

  it("A66@2 regressions: atomic single-writer claim, offline restore lock, and ROOM_DISCONNECT fail-closed retry", async () => {
    const hq2Home = makeTempDir("hq2-a66v2-home-");
    const cwd = makeTempDir("hq2-a66v2-cwd-");
    const dataDir = join(hq2Home, "pages");

    // 1. Concurrent PageAuthorityServer.start() races on same dataDir -> strictly 1 winner!
    const racerPairs = Array.from({ length: 5 }, () => {
      const store = new PageAuthorityStore({ dataDir });
      return { store, server: new PageAuthorityServer({ store }) };
    });
    const settled = await Promise.allSettled(racerPairs.map((p) => p.server.start()));
    const winnerIdx = settled.findIndex((r) => r.status === "fulfilled");
    const winners = settled.filter((r) => r.status === "fulfilled");
    const losers = settled.filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(4);
    for (const r of losers) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        code: "authority_already_running",
        statusCode: 409,
      });
    }
    const winnerPair = racerPairs[winnerIdx]!;
    cleanups.push(() => winnerPair.server.close());

    // Offline restore-backup MUST refuse while a live room owns the dataDir
    const backupFile = join(hq2Home, "backup.json");
    writeFileSync(backupFile, JSON.stringify(winnerPair.store.createBackup()));
    await expect(
      runPageCli(["restore-backup", backupFile, "--data-dir", dataDir], {
        env: { HQ2_HOME: hq2Home },
        stdout: () => {},
      }),
    ).rejects.toMatchObject({ code: "authority_already_running", statusCode: 409 });

    // 2. ROOM_DISCONNECT: daemon MUST fail closed (503 authority_unreachable) instead of falling back to local store
    const daemon = new Hq2Daemon({
      hq2Home,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));

    const { team, sessions } = await daemon.createTeam({
      name: "alpha",
      cwd,
      slots: [{ name: "writer", role: "driver", harness: "claude" }],
    });
    const writer = sessions[0]!;
    const roomEvents: string[] = [];
    winnerPair.store.onPageEvent((_pageId, ev) => {
      if (ev.type === "page.applied") {
        const opId = (ev.payload as { opId?: string } | undefined)?.opId;
        if (opId) roomEvents.push(opId);
      }
    });

    const threadBinding: ThreadBinding = {
      workspaceId: "default",
      source: "board",
      threadId: "thr-disconnect-a66v2",
      teamId: team.id,
      threadTitle: "Room Disconnect Test",
    };
    const req = {
      callerSessionId: writer.id,
      threadBinding,
      opId: "disconnect-op-1",
      ops: [{ key: "p1", op: "propose_block", block: { type: "paragraph", text: "Must route through live room" } }],
    };

    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String((input as { url?: string })?.url ?? "");
      if (url.includes("/api/service/rpc")) {
        throw new Error("ECONNREFUSED simulated transient disconnect");
      }
      return originalFetch(input as Parameters<typeof fetch>[0], init);
    });
    try {
      await expect(daemon.handleRpcRequest("page.apply", req)).rejects.toMatchObject({
        code: "authority_unreachable",
        statusCode: 503,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(roomEvents).toHaveLength(0);

    // Once connectivity recovers, retrying the exact same opId routes cleanly through the live room once
    const retryReceipt = (await daemon.handleRpcRequest("page.apply", req)) as PageApplyReceipt;
    expect(retryReceipt.ok).toBe(true);
    expect(retryReceipt.deduplicated).toBe(false);
    expect(roomEvents).toEqual(["disconnect-op-1"]);
  });

  it("A66@2 regressions: PARTIAL_SAVE atomic Yjs+JSON recovery, THREE_EDITORS N-way cell conflicts, and LIVE_CONFLICT WebSocket convergence", async () => {
    // 1. PARTIAL_SAVE: EISDIR on <pageId>.yjs aborts before writing <pageId>.json or receipt; retry aligns record + Y.Doc titles
    const partialDir = makeTempDir("hq2-a66v2-partial-");
    const partialStore = new PageAuthorityStore({ dataDir: partialDir });
    const created = await partialStore.createPrivatePage(MEIR, { workspaceId: "ws-1", title: "Draft agenda" });
    const yjsPath = join(partialDir, "pages", `${created.pageId}.yjs`);
    const savedYjs = join(partialDir, "saved.yjs");
    renameSync(yjsPath, savedYjs);
    mkdirSync(yjsPath);
    try {
      await expect(
        partialStore.humanMutateBlocks(MEIR, {
          pageId: created.pageId,
          title: "Approved agenda",
          opId: "rename-agenda-1",
        }),
      ).rejects.toThrow();
    } finally {
      rmSync(yjsPath, { recursive: true, force: true });
      renameSync(savedYjs, yjsPath);
    }

    const reopened = new PageAuthorityStore({ dataDir: partialDir });
    expect(reopened.pageRead(MEIR, { pageId: created.pageId }).title).toBe("Draft agenda");
    const retryRename = await reopened.humanMutateBlocks(MEIR, {
      pageId: created.pageId,
      title: "Approved agenda",
      opId: "rename-agenda-1",
    });
    expect(Boolean(retryRename.deduplicated)).toBe(false);

    const afterRestart = new PageAuthorityStore({ dataDir: partialDir });
    const readAfter = afterRestart.pageRead(MEIR, { pageId: created.pageId });
    const yjsAfter = afterRestart.getYjsState(MEIR, created.pageId);
    const yDoc = new Y.Doc();
    Y.applyUpdate(yDoc, yjsAfter.update);
    expect(readAfter.title).toBe("Approved agenda");
    expect(yDoc.getText("title").toString()).toBe("Approved agenda");

    // 2. THREE_EDITORS: Ada/green, Ben/yellow, Cam/red all survive restart in cell.conflicts
    const threeDir = makeTempDir("hq2-a66v2-three-");
    const threeStore = new PageAuthorityStore({ dataDir: threeDir });
    const ADA: PageActor = { actorId: "human:ada", kind: "human", handle: "Ada" };
    const BEN: PageActor = { actorId: "human:ben", kind: "human", handle: "Ben" };
    const CAM: PageActor = { actorId: "human:cam", kind: "human", handle: "Cam" };
    const p3 = await threeStore.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Release Go/No-Go",
      initialBlocks: [
        {
          blockId: "blk-tbl",
          type: "table",
          table: {
            tableId: "tbl-status",
            title: "Status",
            columns: [{ colId: "status", name: "Status", type: "status", options: ["pending", "green", "yellow", "red"] }],
            rows: {
              "row-1": {
                rowId: "row-1",
                cells: { status: { value: "pending", version: 1, updatedAt: "", updatedBy: ADA.actorId } },
                createdAt: "",
                createdBy: ADA.actorId,
                updatedAt: "",
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["row-1"],
          },
        },
      ],
    });
    const invBen = await threeStore.createInvite(ADA, p3.pageId, { invitedUserId: BEN.actorId, invitedHandle: BEN.handle, role: "editor" });
    await threeStore.redeemInvite(BEN, invBen.token);
    const invCam = await threeStore.createInvite(ADA, p3.pageId, { invitedUserId: CAM.actorId, invitedHandle: CAM.handle, role: "editor" });
    await threeStore.redeemInvite(CAM, invCam.token);
    const base3 = threeStore.getYjsState(ADA, p3.pageId);
    const makeStatusUpdate = (actor: PageActor, value: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, base3.update);
      applyYjsTableCellEdit(doc, { tableId: "tbl-status", rowId: "row-1", colId: "status", value, authorId: actor.actorId });
      return Y.encodeStateAsUpdate(doc, base3.stateVector);
    };
    const uAda = makeStatusUpdate(ADA, "green");
    const uBen = makeStatusUpdate(BEN, "yellow");
    const uCam = makeStatusUpdate(CAM, "red");
    await threeStore.applyHumanYjsUpdate(ADA, { pageId: p3.pageId, baseDocGeneration: base3.docGeneration, update: uAda });
    await threeStore.applyHumanYjsUpdate(BEN, { pageId: p3.pageId, baseDocGeneration: base3.docGeneration, update: uBen });
    await threeStore.applyHumanYjsUpdate(CAM, { pageId: p3.pageId, baseDocGeneration: base3.docGeneration, update: uCam });

    const threeReloaded = new PageAuthorityStore({ dataDir: threeDir });
    const statusCell = (threeReloaded.pageRead(ADA, { pageId: p3.pageId }).blocks[0] as TableBlock).table.rows["row-1"]!.cells.status!;
    expect(statusCell.conflicts).toHaveLength(3);
    expect(statusCell.conflicts!.map((c) => `${c.authorId}:${c.value}`).sort()).toEqual([
      "human:ada:green",
      "human:ben:yellow",
      "human:cam:red",
    ]);

    // 3. LIVE_CONFLICT: two connected WebSocket clients converge immediately with conflicts.length === 2 without reload
    const liveDir = makeTempDir("hq2-a66v2-live-");
    const liveStore = new PageAuthorityStore({ dataDir: liveDir });
    const livePage = await liveStore.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Live Conflict",
      initialBlocks: [
        {
          blockId: "blk-live",
          type: "table",
          table: {
            tableId: "tbl-live",
            title: "Live",
            columns: [{ colId: "status", name: "Status", type: "status", options: ["pending", "green", "red"] }],
            rows: {
              "row-1": {
                rowId: "row-1",
                cells: { status: { value: "pending", version: 1, updatedAt: "", updatedBy: ADA.actorId } },
                createdAt: "",
                createdBy: ADA.actorId,
                updatedAt: "",
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["row-1"],
          },
        },
      ],
    });
    const invLiveBen = await liveStore.createInvite(ADA, livePage.pageId, { invitedUserId: BEN.actorId, invitedHandle: BEN.handle, role: "editor" });
    await liveStore.redeemInvite(BEN, invLiveBen.token);
    const liveServer = new PageAuthorityServer({ store: liveStore });
    const liveBound = await liveServer.start();
    cleanups.push(() => liveServer.close());

    const tokAda = liveServer.issueSessionToken(ADA);
    const tokBen = liveServer.issueSessionToken(BEN);
    const openWs = (token: string) =>
      new Promise<{ ws: WebSocket; doc: Y.Doc; initSv: Uint8Array; docGeneration: number }>((resolve, reject) => {
        const ws = new WebSocket(`${liveBound.wsUrl}/ws/pages/${livePage.pageId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const doc = new Y.Doc();
        let resolved = false;
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as {
            type: string;
            yjsUpdateBase64?: string;
            updateBase64?: string;
            docGeneration?: number;
          };
          if (msg.type === "sync_init" && msg.yjsUpdateBase64) {
            Y.applyUpdate(doc, Buffer.from(msg.yjsUpdateBase64, "base64"));
            if (!resolved) {
              resolved = true;
              resolve({ ws, doc, initSv: Y.encodeStateVector(doc), docGeneration: msg.docGeneration ?? 1 });
            }
          } else if ((msg.type === "yjs_ack" || msg.type === "yjs_broadcast") && msg.updateBase64) {
            Y.applyUpdate(doc, Buffer.from(msg.updateBase64, "base64"));
          }
        });
        ws.on("error", reject);
      });

    const clientAda = await openWs(tokAda);
    const clientBen = await openWs(tokBen);
    cleanups.push(() => {
      clientAda.ws.close();
      clientBen.ws.close();
    });

    // Both clients make concurrent edits to the same status cell from their initial open doc
    applyYjsTableCellEdit(clientAda.doc, { tableId: "tbl-live", rowId: "row-1", colId: "status", value: "green", authorId: ADA.actorId });
    const adaDelta = Y.encodeStateAsUpdate(clientAda.doc, clientAda.initSv);
    applyYjsTableCellEdit(clientBen.doc, { tableId: "tbl-live", rowId: "row-1", colId: "status", value: "red", authorId: BEN.actorId });
    const benDelta = Y.encodeStateAsUpdate(clientBen.doc, clientBen.initSv);

    clientAda.ws.send(
      JSON.stringify({
        type: "yjs_update",
        updateBase64: Buffer.from(adaDelta).toString("base64"),
        baseDocGeneration: clientAda.docGeneration,
      }),
    );
    clientBen.ws.send(
      JSON.stringify({
        type: "yjs_update",
        updateBase64: Buffer.from(benDelta).toString("base64"),
        baseDocGeneration: clientBen.docGeneration,
      }),
    );

    // Wait briefly for both yjs_ack and yjs_broadcast frames to settle on both clients
    await new Promise((r) => setTimeout(r, 250));
    const readClientConflicts = (doc: Y.Doc) => {
      const raw = doc.getMap<string>("tableCells").get("tbl-live:row-1:status");
      if (!raw) return [];
      const cell = JSON.parse(raw) as { conflicts?: Array<{ authorId: string; value: string }> };
      return cell.conflicts ?? [];
    };
    expect(readClientConflicts(clientAda.doc)).toHaveLength(2);
    expect(readClientConflicts(clientBen.doc)).toHaveLength(2);
  });

  it("A66@3 regressions: dynamic inherited team roster (OWNER_ROSTERS + WS revocation), createSession/removeSession auto-sync, and Claude runtime file-backed artifact_publish & live toggle guards", async () => {
    // 1. OWNER_ROSTERS + open WS revocation/downgrade enforcement on standing team changes
    const rosterDir = makeTempDir("hq2-a66v3-roster-");
    const rosterStore = new PageAuthorityStore({ dataDir: rosterDir });
    const ADA: PageActor = { actorId: "Ada", kind: "human", handle: "Ada" };
    const BEN: PageActor = { actorId: "Ben", kind: "human", handle: "Ben" };
    const CAM: PageActor = { actorId: "Cam", kind: "human", handle: "Cam" };
    const DEE: PageActor = { actorId: "Dee", kind: "human", handle: "Dee" };
    const ELI: PageActor = { actorId: "Eli", kind: "human", handle: "Eli" };

    rosterStore.setStandingTeamAdmission({
      workspaceId: "ws-roster",
      teamId: "team-roster",
      designatedHumanOwner: ADA,
      humanMembers: [
        { ...ADA, role: "editor" },
        { ...BEN, role: "editor" },
        { ...CAM, role: "editor" },
      ],
      agents: [],
      grantedBy: ADA.actorId,
      grantedAt: new Date(0).toISOString(),
    });
    const created = await rosterStore.humanMutateBlocks(ADA, {
      threadBinding: {
        workspaceId: "ws-roster",
        teamId: "team-roster",
        source: "board",
        threadId: "thr-existing",
        threadTitle: "Existing Agenda",
      },
      addBlocks: [{ block: { blockId: "blk-1", type: "paragraph", text: "Initial note" } }],
    });
    await rosterStore.addHumanMember(ADA, created.pageId, { actorId: ELI.actorId, handle: ELI.handle, role: "viewer" });

    // Open live WebSockets for Cam (about to be removed) and Ben (about to be downgraded to viewer)
    const room = new PageAuthorityServer({ store: rosterStore });
    const bound = await room.start();
    cleanups.push(() => room.close());

    const openSocket = (actor: PageActor) =>
      new Promise<{ ws: WebSocket; doc: Y.Doc; initSv: Uint8Array; docGen: number; closedCode?: number; frames: Array<Record<string, unknown>> }>((resolve, reject) => {
        const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${created.pageId}`, {
          headers: { Authorization: `Bearer ${room.issueSessionToken(actor)}` },
        });
        const doc = new Y.Doc();
        const frames: Array<Record<string, unknown>> = [];
        const handle: { ws: WebSocket; doc: Y.Doc; initSv: Uint8Array; docGen: number; closedCode?: number; frames: Array<Record<string, unknown>> } = {
          ws,
          doc,
          initSv: new Uint8Array(),
          docGen: 1,
          frames,
        };
        let resolved = false;
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          frames.push(msg);
          if (msg.type === "sync_init" && typeof msg.yjsUpdateBase64 === "string") {
            Y.applyUpdate(doc, Buffer.from(msg.yjsUpdateBase64, "base64"));
            handle.initSv = Y.encodeStateVector(doc);
            handle.docGen = typeof msg.docGeneration === "number" ? msg.docGeneration : 1;
            if (!resolved) {
              resolved = true;
              resolve(handle);
            }
          }
        });
        ws.on("close", (code) => {
          handle.closedCode = code;
        });
        ws.on("error", reject);
      });

    const camSock = await openSocket(CAM);
    const benSock = await openSocket(BEN);
    cleanups.push(() => {
      camSock.ws.terminate();
      benSock.ws.terminate();
    });

    // Update team standing admission: remove Cam, downgrade Ben -> viewer, add Dee -> editor
    const curAdm = rosterStore.getStandingTeamAdmission("team-roster")!;
    rosterStore.setStandingTeamAdmission({
      ...curAdm,
      humanMembers: [
        { ...ADA, role: "editor" },
        { ...BEN, role: "viewer" },
        { ...DEE, role: "editor" },
      ],
    });

    await new Promise((r) => setTimeout(r, 100));
    // Cam's open WS MUST be closed with 4403 access_revoked!
    expect(camSock.frames.some((f) => f.type === "access_revoked")).toBe(true);
    expect(camSock.closedCode).toBe(4403);

    // Ben (downgraded to viewer) MUST be rejected on a subsequent edit over his already-open WS
    benSock.doc.getText("title").insert(0, "Viewer should not edit ");
    const benUpdate = Y.encodeStateAsUpdate(benSock.doc, benSock.initSv);
    benSock.ws.send(
      JSON.stringify({
        type: "yjs_update",
        baseDocGeneration: benSock.docGen,
        updateBase64: Buffer.from(benUpdate).toString("base64"),
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(benSock.frames.some((f) => f.type === "yjs_rejected" && f.code === "forbidden")).toBe(true);

    // Reopen store and verify existing page roster vs fresh thread preview
    const reopened = new PageAuthorityStore({ dataDir: rosterDir });
    const existingRead = reopened.pageRead(ADA, { pageId: created.pageId });
    const freshPreview = reopened.pageRead(ADA, {
      threadBinding: {
        workspaceId: "ws-roster",
        teamId: "team-roster",
        source: "board",
        threadId: "thr-fresh",
        threadTitle: "Fresh Agenda",
      },
    });
    const fmt = (ms: typeof existingRead.members) => (ms ?? []).map((m) => `${m.actorId} ${m.role}`).sort();
    expect(existingRead.ownerId).toBe("Ada");
    expect(fmt(freshPreview.members)).toEqual(["Ada editor", "Ben viewer", "Dee editor"]);
    expect(fmt(existingRead.members)).toEqual(["Ada owner", "Ben viewer", "Dee editor", "Eli viewer"]);

    // Page-level revocation of Dee survives even though Dee remains in StandingTeamAdmission
    await reopened.removeMember(ADA, created.pageId, "Dee");
    expect(fmt(reopened.pageRead(ADA, { pageId: created.pageId }).members)).toEqual([
      "Ada owner",
      "Ben viewer",
      "Eli viewer",
    ]);
    expect(() => reopened.pageRead(DEE, { pageId: created.pageId })).toThrow(/access/i);

    // 2. Daemon createSession({ teamId }) and removeSession auto-sync StandingTeamAdmission
    const daemonHome = makeTempDir("hq2-a66v3-daemon-");
    const daemonCwd = makeTempDir("hq2-a66v3-cwd-");
    const daemon = new Hq2Daemon({
      hq2Home: daemonHome,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));

    const { team } = await daemon.createTeam({
      name: "sync-team",
      cwd: daemonCwd,
      slots: [{ name: "alpha", role: "driver", harness: "claude" }],
    });
    const added = await daemon.createSession({
      name: "beta",
      teamId: team.id,
      cwd: daemonCwd,
      harness: "claude",
    });
    const afterAdd = new PageAuthorityStore({ dataDir: join(daemonHome, "pages") }).getStandingTeamAdmission(team.id);
    expect(afterAdd?.agents.map((a) => a.actorId)).toContain(added.boardProfile);

    await daemon.removeSession(added.id);
    const afterRemove = new PageAuthorityStore({ dataDir: join(daemonHome, "pages") }).getStandingTeamAdmission(team.id);
    expect(afterRemove?.agents.map((a) => a.actorId)).not.toContain(added.boardProfile);

    // 3. Claude runtime can_use_tool: file-backed artifact_publish NEVER gets session-wide grant on allow_session,
    //    and live hq2 auto-approval toggle is honored mid-session without caching addRules!
    const claudeHome = makeTempDir("hq2-a66v3-proto-");
    const sentResponses: Array<Record<string, unknown>> = [];
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    childStdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          sentResponses.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
    });
    const fakeChildObj = Object.assign(new EventEmitter(), {
      stdin: childStdin,
      stdout: childStdout,
      stderr: childStderr,
      pid: 99999,
      killed: false,
      kill: () => {
        fakeChildObj.killed = true;
        return true;
      },
    });
    const fakeChild = fakeChildObj as unknown as ChildProcess;

    let liveToggle = false;
    const surfacedIds: string[] = [];
    const runner = new ProtocolSessionManager(
      {
        buildCommand: async (s) => ({
          built: {
            transport: "persistent-claude-stream-json",
            argv: ["claude", "-p"],
            env: {},
            preassignedSessionId: s.harnessSessionId,
          },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        onInteractionAppeared: (_sid, interaction) => {
          surfacedIds.push(interaction.id);
        },
        shouldAutoApprovePermission: (_sid, interaction, toolInput) => {
          if (!liveToggle) return false;
          if (interaction.toolName === "mcp__hq2_deadbeef__page_apply") return true;
          if (interaction.toolName === "mcp__hq2_deadbeef__artifact_publish") {
            const files = toolInput?.files;
            return files === undefined || (Array.isArray(files) && files.length === 0);
          }
          return false;
        },
      },
      {
        hq2Home: claudeHome,
        spawnProcess: () => fakeChild,
      },
    );
    const claudeSession = {
      id: "sess-claude-live",
      name: "neon",
      harness: "claude" as const,
      host: "local",
      cwd: claudeHome,
      tmuxSession: "hq2-sess-claude-live",
      desiredState: "running" as const,
      status: "completed" as const,
      attachedClients: 0,
      restartCount: 0,
      restartCountWindow: [],
      queuedWakeups: [],
      settings: { permissions: "accept-edits" as const },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
    cleanups.push(() => runner.stopSession(claudeSession.id));

    await runner.sendMessage(claudeSession, "start");
    const emitCanUseTool = (requestId: string, toolName: string, input: Record<string, unknown>) => {
      childStdout.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "can_use_tool", tool_name: toolName, input },
        })}\n`,
      );
    };

    // (a) File-backed artifact_publish with allow_session MUST NOT cache allowedTools or emit updatedPermissions addRules
    emitCanUseTool("req-file-1", "mcp__hq2_deadbeef__artifact_publish", { title: "Spec", files: ["spec.md"] });
    await new Promise((r) => setTimeout(r, 30));
    expect(surfacedIds).toContain("req-file-1");
    expect(runner.respondInteraction(claudeSession.id, { interactionId: "req-file-1", decision: "allow_session" })).toBe(true);
    const resp1 = sentResponses.find((r) => (r.response as { request_id?: string } | undefined)?.request_id === "req-file-1") as {
      response?: { response?: { behavior?: string; updatedPermissions?: unknown } };
    };
    expect(resp1?.response?.response?.behavior).toBe("allow");
    expect(resp1?.response?.response?.updatedPermissions).toBeUndefined();

    // 2nd file-backed artifact_publish MUST STILL prompt!
    emitCanUseTool("req-file-2", "mcp__hq2_deadbeef__artifact_publish", { title: "Secrets", files: [".env"] });
    await new Promise((r) => setTimeout(r, 30));
    expect(surfacedIds).toContain("req-file-2");
    expect(runner.respondInteraction(claudeSession.id, { interactionId: "req-file-2", decision: "deny" })).toBe(true);

    // (b) Toggle live hq2 auto-approval ON mid-session -> page_apply & inline artifact_publish auto-approve ONE-SHOT,
    //     while file-backed artifact_publish STILL prompts!
    liveToggle = true;
    emitCanUseTool("req-page-on", "mcp__hq2_deadbeef__page_apply", { pageId: "pg_1", ops: [] });
    emitCanUseTool("req-inline-on", "mcp__hq2_deadbeef__artifact_publish", { title: "Inline", markdown: "# ok" });
    emitCanUseTool("req-file-on", "mcp__hq2_deadbeef__artifact_publish", { title: "Files", files: ["a.md"] });
    await new Promise((r) => setTimeout(r, 30));
    expect(surfacedIds).not.toContain("req-page-on");
    expect(surfacedIds).not.toContain("req-inline-on");
    expect(surfacedIds).toContain("req-file-on");
    const respPageOn = sentResponses.find((r) => (r.response as { request_id?: string } | undefined)?.request_id === "req-page-on") as {
      response?: { response?: { behavior?: string; updatedPermissions?: unknown } };
    };
    expect(respPageOn?.response?.response?.behavior).toBe("allow");
    expect(respPageOn?.response?.response?.updatedPermissions).toBeUndefined();
    runner.respondInteraction(claudeSession.id, { interactionId: "req-file-on", decision: "deny" });

    // (c) Toggle live hq2 auto-approval back OFF mid-session -> next page_apply MUST prompt again!
    liveToggle = false;
    emitCanUseTool("req-page-off", "mcp__hq2_deadbeef__page_apply", { pageId: "pg_1", ops: [] });
    await new Promise((r) => setTimeout(r, 30));
    expect(surfacedIds).toContain("req-page-off");
  });

  it("A66@4 regressions: OFFLINE_REVISIONS (both orders), RESTORE_OWNER active claim refusal, FAILED_RESTORE staged index rollback, MOVED_TEAM dual-team sync, and native Claude ON -> OFF live toggle", async () => {
    const ADA: PageActor = { actorId: "Ada", kind: "human", handle: "Ada" };
    const BEN: PageActor = { actorId: "Ben", kind: "human", handle: "Ben" };

    // 1. OFFLINE_REVISIONS: Ada chooses green; Ben revises yellow -> red offline -> BOTH arrival orders preserve [["Ada","green"],["Ben","red"]]
    for (const order of ["Ada first", "Ben first"] as const) {
      const revDir = makeTempDir(`hq2-a66v4-rev-${order === "Ada first" ? "ab" : "ba"}-`);
      const revStore = new PageAuthorityStore({ dataDir: revDir });
      revStore.setStandingTeamAdmission({
        workspaceId: "ws-rev",
        teamId: "team-rev",
        designatedHumanOwner: ADA,
        humanMembers: [
          { ...ADA, role: "editor" },
          { ...BEN, role: "editor" },
        ],
        agents: [],
        grantedBy: ADA.actorId,
        grantedAt: new Date(0).toISOString(),
      });
      const created = await revStore.humanMutateBlocks(ADA, {
        threadBinding: { workspaceId: "ws-rev", teamId: "team-rev", source: "board", threadId: "thr-rev", threadTitle: "Rev" },
        addBlocks: [
          {
            block: {
              blockId: "agenda",
              type: "table",
              table: {
                tableId: "t",
                columns: [{ colId: "status", name: "Status", type: "status", options: ["open", "green", "yellow", "red"] }],
                rowOrder: ["r"],
                rows: {
                  r: {
                    rowId: "r",
                    createdAt: "",
                    updatedAt: "",
                    createdBy: "Ada",
                    updatedBy: "Ada",
                    cells: { status: { value: "open", version: 1, updatedAt: "", updatedBy: "Ada" } },
                  },
                },
              },
            },
          },
        ],
      });
      const base = revStore.getYjsState(ADA, created.pageId);
      const steps =
        order === "Ada first"
          ? [
              { actor: ADA, values: ["green"] },
              { actor: BEN, values: ["yellow", "red"] },
            ]
          : [
              { actor: BEN, values: ["yellow", "red"] },
              { actor: ADA, values: ["green"] },
            ];
      for (const step of steps) {
        const replica = new Y.Doc();
        Y.applyUpdate(replica, base.update);
        for (const v of step.values) {
          applyYjsTableCellEdit(replica, { tableId: "t", rowId: "r", colId: "status", value: v, authorId: step.actor.actorId });
        }
        await revStore.applyHumanYjsUpdate(step.actor, {
          pageId: created.pageId,
          baseDocGeneration: base.docGeneration,
          opId: "offline-rev",
          update: Y.encodeStateAsUpdate(replica, base.stateVector),
        });
      }
      const reopened = new PageAuthorityStore({ dataDir: revDir });
      const cell = (reopened.pageRead(ADA, { pageId: created.pageId }).blocks[0] as TableBlock).table.rows.r!.cells.status!;
      expect((cell.conflicts ?? []).map((c) => [c.authorId, c.value]).sort()).toEqual([
        ["Ada", "green"],
        ["Ben", "red"],
      ]);
    }

    // 2. RESTORE_OWNER: daemon rejects with 503 authority_busy while an active authority.claim.json exists without a live room
    const roDir = makeTempDir("hq2-a66v4-ro-");
    const roStore = new PageAuthorityStore({ dataDir: roDir });
    const roPage = await roStore.createPrivatePage(ADA, { workspaceId: "ws-ro", title: "Original" });
    const backup = roStore.createBackup();
    const roDaemonHome = makeTempDir("hq2-a66v4-ro-daemon-");
    const roDaemon = new Hq2Daemon({
      hq2Home: roDaemonHome,
      pageStore: new PageAuthorityStore({ dataDir: roDir }),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => roDaemon.shutdown({ stopSessions: true }));

    const claim = acquireExclusiveAuthorityClaim(roDir);
    try {
      await expect(
        roDaemon.handleRpcRequest("page.apply", {
          operatorId: ADA.actorId,
          operatorHandle: ADA.handle,
          pageId: roPage.pageId,
          opId: "during-restore-1",
          ops: [{ key: "n", op: "propose_block", block: { type: "paragraph", text: "Wait for restore" } }],
        }),
      ).rejects.toMatchObject({ code: "authority_busy", statusCode: 503 });
      roStore.restoreBackup(backup);
    } finally {
      claim.release();
    }
    // Retry once claim is released succeeds cleanly!
    const postRestoreAck = (await roDaemon.handleRpcRequest("page.apply", {
      operatorId: ADA.actorId,
      operatorHandle: ADA.handle,
      pageId: roPage.pageId,
      opId: "during-restore-1",
      ops: [{ key: "n", op: "propose_block", block: { type: "paragraph", text: "Wait for restore" } }],
    })) as PageApplyReceipt;
    expect(postRestoreAck.ok).toBe(true);
    expect(new PageAuthorityStore({ dataDir: roDir }).pageRead(ADA, { pageId: roPage.pageId }).blocks).toHaveLength(1);

    // 3. FAILED_RESTORE: EISDIR at index.json leaves original pages & assets 100% intact and readable
    const incomingDir = makeTempDir("hq2-a66v4-incoming-");
    const incomingStore = new PageAuthorityStore({ dataDir: incomingDir });
    await incomingStore.createPrivatePage(ADA, { workspaceId: "ws-in", title: "Incoming" });
    const incomingBundle = incomingStore.createBackup();
    const idxPath = join(roDir, "index.json");
    const savedIdx = join(roDir, "index.json.saved");
    renameSync(idxPath, savedIdx);
    mkdirSync(idxPath);
    try {
      expect(() => roStore.restoreBackup(incomingBundle)).toThrow();
    } finally {
      rmSync(idxPath, { recursive: true, force: true });
      renameSync(savedIdx, idxPath);
    }
    const afterFailedRestore = new PageAuthorityStore({ dataDir: roDir });
    expect(afterFailedRestore.listPages(ADA).map((p) => p.pageId)).toContain(roPage.pageId);
    expect(afterFailedRestore.pageRead(ADA, { pageId: roPage.pageId }).title).toBe("Original");

    // 4. MOVED_TEAM: moveSession reconciles BOTH source and destination teams' StandingTeamAdmission
    const mvHome = makeTempDir("hq2-a66v4-move-");
    const mvCwd = makeTempDir("hq2-a66v4-move-cwd-");
    const mvDataDir = join(mvHome, "pages");
    const mvStore = new PageAuthorityStore({ dataDir: mvDataDir });
    const mvDaemon = new Hq2Daemon({
      hq2Home: mvHome,
      pageStore: mvStore,
      registry: makeFakeRegistry(),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => mvDaemon.shutdown({ stopSessions: true }));

    const { team: alphaTeam, sessions: alphaSessions } = await mvDaemon.createTeam({
      name: "alpha",
      cwd: mvCwd,
      slots: [{ name: "scribe", role: "driver", harness: "claude" }],
    });
    const { team: betaTeam } = await mvDaemon.createTeam({
      name: "beta",
      cwd: mvCwd,
      slots: [],
    });
    const opActor: PageActor = { actorId: "human:operator", kind: "human", handle: "operator" };
    const alphaPage = await mvStore.humanMutateBlocks(opActor, {
      threadBinding: { workspaceId: "default", teamId: alphaTeam.id, source: "board", threadId: "t-a", threadTitle: "Alpha" },
      title: "Alpha Meeting",
    });
    const betaPage = await mvStore.humanMutateBlocks(opActor, {
      threadBinding: { workspaceId: "default", teamId: betaTeam.id, source: "board", threadId: "t-b", threadTitle: "Beta" },
      title: "Beta Meeting",
    });
    const moved = await mvDaemon.moveSession({
      target: alphaSessions[0]!.id,
      intoTeamId: betaTeam.id,
      restart: false,
    });
    expect(moved.teamId).toBe(betaTeam.id);
    const mvReloaded = new PageAuthorityStore({ dataDir: mvDataDir });
    const alphaAgents = mvReloaded.pageRead(opActor, { pageId: alphaPage.pageId }).members?.filter((m) => m.kind === "agent").map((m) => m.handle) ?? [];
    const betaAgents = mvReloaded.pageRead(opActor, { pageId: betaPage.pageId }).members?.filter((m) => m.kind === "agent").map((m) => m.handle) ?? [];
    expect(alphaAgents).toEqual([]);
    expect(betaAgents).toEqual(["beta-scribe"]);

    // 5. Native Claude live ON -> OFF auto-approval switch through REAL Hq2Daemon + real ClaudeHarnessAdapter.buildProtocolCommand
    const clHome = makeTempDir("hq2-a66v4-claude-live-");
    const clCwd = makeTempDir("hq2-a66v4-claude-cwd-");
    let capturedArgv: string[] = [];
    const clStdin = new PassThrough();
    const clStdout = new PassThrough();
    const clStderr = new PassThrough();
    const clSent: Array<Record<string, unknown>> = [];
    clStdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
          clSent.push(JSON.parse(t) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
    });
    const clChildObj = Object.assign(new EventEmitter(), {
      stdin: clStdin,
      stdout: clStdout,
      stderr: clStderr,
      pid: 99998,
      killed: false,
      kill: () => {
        clChildObj.killed = true;
        return true;
      },
    });
    const clDaemon = new Hq2Daemon({
      hq2Home: clHome,
      registry: makeFakeRegistry(),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
      spawnProtocolProcess: (_cmd, args) => {
        capturedArgv = [...args];
        return clChildObj as unknown as ChildProcess;
      },
    });
    cleanups.push(() => clDaemon.shutdown({ stopSessions: true }));

    // Launch with agyAutoApproveHq2Tools: true (default ON)
    await clDaemon.handleRpcRequest("config.update", { agyAutoApproveHq2Tools: true });
    const clSession = await clDaemon.createSession({
      name: "liveclaude",
      cwd: clCwd,
      harness: "claude",
      prompt: "hello",
    });
    await new Promise((r) => setTimeout(r, 80));

    // Verify real Claude launch argv has --mcp-config and ZERO static mcp__<srv>__* --allowedTools!
    const mcpIdx = capturedArgv.indexOf("--mcp-config");
    expect(mcpIdx).toBeGreaterThan(-1);
    const mcpCfg = JSON.parse(capturedArgv[mcpIdx + 1]!) as {
      mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    };
    const [srvName, srvDef] = Object.entries(mcpCfg.mcpServers)[0]!;
    expect(capturedArgv.some((a) => a.startsWith(`mcp__${srvName}__`))).toBe(false);

    // Complete real MCP HTTP initialize handshake against Hq2Daemon's live Hq2McpServer
    const initResp = await fetch(srvDef.url, {
      method: "POST",
      headers: {
        Authorization: srvDef.headers.Authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude", version: "1.0" } } }),
    });
    expect(initResp.status).toBe(200);

    const sendCanUseTool = (requestId: string, toolName: string, input: Record<string, unknown>) => {
      clStdout.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "can_use_tool", tool_name: toolName, input },
        })}\n`,
      );
    };

    // While switch is ON at launch -> page_apply auto-approves ONE-SHOT (no updatedPermissions, no pending interaction)
    sendCanUseTool("live-req-1", `mcp__${srvName}__page_apply`, { pageId: "pg_1", ops: [] });
    await new Promise((r) => setTimeout(r, 50));
    const r1 = clSent.find((x) => (x.response as { request_id?: string } | undefined)?.request_id === "live-req-1") as {
      response?: { response?: { behavior?: string; updatedPermissions?: unknown } };
    };
    expect(r1?.response?.response?.behavior).toBe("allow");
    expect(r1?.response?.response?.updatedPermissions).toBeUndefined();
    expect(clDaemon.getSnapshot().sessions.find((s) => s.id === clSession.id)?.pendingInteraction).toBeUndefined();

    // Switch agyAutoApproveHq2Tools OFF mid-session on the ALREADY-RUNNING Claude session!
    await clDaemon.handleRpcRequest("config.update", { agyAutoApproveHq2Tools: false });
    sendCanUseTool("live-req-2", `mcp__${srvName}__page_apply`, { pageId: "pg_1", ops: [] });
    await new Promise((r) => setTimeout(r, 50));
    const r2 = clSent.find((x) => (x.response as { request_id?: string } | undefined)?.request_id === "live-req-2");
    expect(r2).toBeUndefined();
    expect(clDaemon.getSnapshot().sessions.find((s) => s.id === clSession.id)?.pendingInteraction?.id).toBe("live-req-2");
  });

  it("A66@5 regressions: crash-atomic single-generation backup restore (normal, abrupt child exit before/after index rename, and staging/index EIO faults)", async () => {
    const OWNER: PageActor = { actorId: "human:owner", kind: "human", handle: "owner" };
    const pngFor = (tag: string) => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(tag)]);

    const seedCollection = async (dir: string, title: string) => {
      const s = new PageAuthorityStore({ dataDir: dir });
      const page = await s.createPrivatePage(OWNER, { workspaceId: "ws-restore", title });
      const asset = await s.storeAsset(OWNER, page.pageId, { bytes: pngFor(title), mimeType: "image/png" });
      return { store: s, pageId: page.pageId, assetHash: asset.hash, backup: s.createBackup() };
    };

    const readCollection = (dir: string) => {
      const s = new PageAuthorityStore({ dataDir: dir });
      return s.listPages(OWNER).map((p) => {
        const read = s.pageRead(OWNER, { pageId: p.pageId });
        const b = s.createBackup();
        const hash = Object.keys(b.pages[p.pageId]!.state.assets)[0]!;
        let image: string | null = null;
        try {
          image = s.readAsset(OWNER, p.pageId, hash).bytes.subarray(8).toString();
        } catch {
          image = null;
        }
        return { title: read.title, image };
      });
    };

    // Build an isolated disposable copy of dist/cli.mjs with a renameSync hook for crash & EIO fault injection
    const builtCli = resolve("dist/cli.mjs");
    expect(existsSync(builtCli)).toBe(true);
    const hookDir = makeTempDir("hq2-a66v5-hook-");
    const fsShimPath = join(hookDir, "fs-shim.mjs");
    const wrappedCliPath = join(hookDir, "cli-wrapped.mjs");
    writeFileSync(
      fsShimPath,
      [
        'export * from "node:fs";',
        'export { default } from "node:fs";',
        'import { renameSync as realRenameSync } from "node:fs";',
        'import { join } from "node:path";',
        'const mode = process.env.HQ2_RESTORE_FAULT_MODE || "normal";',
        'const liveDir = process.env.HQ2_RESTORE_LIVE_DIR || "";',
        "export function renameSync(src, dst) {",
        '  const inGenPages = dst.includes("/generations/") && dst.includes("/pages/");',
        '  const inGenAssets = dst.includes("/generations/") && dst.includes("/assets/");',
        '  const isIndex = dst === join(liveDir, "index.json");',
        '  if (mode === "stage-assets-eio" && inGenAssets) throw Object.assign(new Error("simulated assets EIO"), { code: "EIO" });',
        '  if (mode === "stage-pages-eio" && inGenPages) throw Object.assign(new Error("simulated pages EIO"), { code: "EIO" });',
        '  if (mode === "index-eio" && isIndex) throw Object.assign(new Error("simulated index EIO"), { code: "EIO" });',
        '  if (mode === "exit-before-index" && isIndex) process.exit(73);',
        "  const res = realRenameSync(src, dst);",
        '  if (mode === "exit-after-index" && isIndex) process.exit(73);',
        "  return res;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      wrappedCliPath,
      readFileSync(builtCli, "utf8").replaceAll('from "node:fs"', `from "${pathToFileURL(fsShimPath).href}"`),
    );

    const runScenario = async (mode: string) => {
      const work = makeTempDir(`hq2-a66v5-${mode}-`);
      const liveDir = join(work, "live");
      const incomingDir = join(work, "incoming");
      const backupFile = join(work, "incoming-backup.json");
      await seedCollection(liveDir, "Original");
      const inc = await seedCollection(incomingDir, "Restored");
      writeFileSync(backupFile, JSON.stringify(inc.backup));

      const proc = spawnSync(
        process.execPath,
        [
          "-e",
          `const { runCli } = await import(${JSON.stringify(pathToFileURL(wrappedCliPath).href)});
           try { await runCli(["page", "restore-backup", ${JSON.stringify(backupFile)}, "--data-dir", ${JSON.stringify(liveDir)}]); }
           catch (e) { console.error(String(e)); process.exitCode = 1; }`,
        ],
        {
          env: {
            ...process.env,
            HQ2_HOME: work,
            HQ2_RESTORE_FAULT_MODE: mode,
            HQ2_RESTORE_LIVE_DIR: liveDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      return { status: proc.status, liveDir, collection: readCollection(liveDir) };
    };

    // 1. Normal completion -> complete Restored page + Restored image, AND subsequent edits persist inside active generation
    const normal = await runScenario("normal");
    expect(normal.status).toBe(0);
    expect(normal.collection).toEqual([{ title: "Restored", image: "Restored" }]);
    const restoredStore = new PageAuthorityStore({ dataDir: normal.liveDir });
    const restoredPageId = restoredStore.listPages(OWNER)[0]!.pageId;
    await restoredStore.humanMutateBlocks(OWNER, { pageId: restoredPageId, title: "Restored & Edited" });
    expect(readCollection(normal.liveDir)).toEqual([{ title: "Restored & Edited", image: "Restored" }]);

    // 2. Abrupt exit immediately BEFORE index.json rename -> intact Original page + Original image
    const beforeExit = await runScenario("exit-before-index");
    expect(beforeExit.status).toBe(73);
    expect(beforeExit.collection).toEqual([{ title: "Original", image: "Original" }]);

    // 3. Abrupt exit immediately AFTER index.json rename -> complete Restored page + Restored image!
    const afterExit = await runScenario("exit-after-index");
    expect(afterExit.status).toBe(73);
    expect(afterExit.collection).toEqual([{ title: "Restored", image: "Restored" }]);

    // 4. EIO while staging assets, staging pages, or renaming index.json -> fails closed (exit 1), intact Original page + image!
    for (const errMode of ["stage-assets-eio", "stage-pages-eio", "index-eio"] as const) {
      const failed = await runScenario(errMode);
      expect(failed.status).toBe(1);
      expect(failed.collection).toEqual([{ title: "Original", image: "Original" }]);
    }
  }, 60_000);

  it("A66@6 regressions: createBackup and restoreBackup enforce complete referenced assets under cross-process locking", async () => {
    const dir = makeTempDir("pages-a66-v6-");
    const owner: PageActor = { kind: "human", actorId: "owner-v6", handle: "owner-v6" };
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(owner, { workspaceId: "ws-b", title: "With Asset" });
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("With Asset")]);
    const asset = await store.storeAsset(owner, page.pageId, { bytes: imgBytes, mimeType: "image/png" });

    // 1. Valid backup includes referenced asset and restores cleanly
    const valid = store.createBackup();
    expect(valid.assets[asset.hash]).toBeTruthy();

    // 2. restoreBackup rejects a bundle missing referenced asset bytes AND preserves existing page + asset
    const incomplete = structuredClone(valid);
    delete incomplete.assets[asset.hash];
    const targetDir = makeTempDir("pages-a66-v6-target-");
    const targetStore = new PageAuthorityStore({ dataDir: targetDir });
    const existing = await targetStore.createPrivatePage(owner, { workspaceId: "ws-b", title: "Existing Intact" });
    const existingImgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("Existing Intact")]);
    const existingAsset = await targetStore.storeAsset(owner, existing.pageId, {
      bytes: existingImgBytes,
      mimeType: "image/png",
    });
    expect(() => targetStore.restoreBackup(incomplete)).toThrow(/without asset bytes/i);
    const reloadedTarget = new PageAuthorityStore({ dataDir: targetDir });
    expect(reloadedTarget.listPages(owner).map((p) => p.title)).toEqual(["Existing Intact"]);
    expect(reloadedTarget.readAsset(owner, existing.pageId, existingAsset.hash).bytes.equals(existingImgBytes)).toBe(true);

    // 3. withCrossProcessLock never steals an old lock owned by a live PID, and reclaims a dead-PID lock
    const lockPath = join(targetDir, ".commit.lock");
    const oldTime = new Date(Date.now() - 20_000);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: oldTime.getTime() }), { mode: 0o600 });
    utimesSync(lockPath, oldTime, oldTime);
    expect(() => reloadedTarget.createBackup()).toThrow(/lock_timeout|Timed out acquiring page store commit lock/i);
    expect(existsSync(lockPath)).toBe(true);

    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, acquiredAt: oldTime.getTime() }), { mode: 0o600 });
    utimesSync(lockPath, oldTime, oldTime);
    const afterDeadReclaim = reloadedTarget.createBackup();
    expect(afterDeadReclaim.assets[existingAsset.hash]).toBeTruthy();

    // 4. createBackup refuses to return a partial backup if a referenced asset file is missing on disk
    rmSync(join(dir, "assets", asset.hash), { force: true });
    expect(() => store.createBackup()).toThrow(/missing from storage/i);
  }, 15_000);
});
