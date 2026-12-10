import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import {
  applyYjsTableCellEdit,
  isBlockHumanTouched,
  isTableCellHumanTouched,
  PageAuthorityServer,
  PageAuthorityStore,
  repairWrappedTableCellValue,
} from "../src/pages/index.js";
import type {
  PageActor,
  PageBackupBundle,
  PageBlock,
  PageBlockInput,
  ParagraphBlock,
  TableBlock,
} from "../src/pages/types.js";

const ADA: PageActor = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const BEN: PageActor = { actorId: "human:ben", kind: "human", handle: "ben", displayName: "Ben" };
const WRITER: PageActor = {
  actorId: "agent:writer",
  kind: "agent",
  handle: "writer",
  harness: "codex",
  teamId: "team-talk",
  audienceScope: "team",
};
const REVIEWER: PageActor = {
  actorId: "agent:reviewer",
  kind: "agent",
  handle: "reviewer",
  harness: "claude",
  teamId: "team-talk",
  audienceScope: "team",
};

const cleanupDirs: string[] = [];
const cleanupClosers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupClosers.length > 0) {
    const fn = cleanupClosers.pop()!;
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface WsRecorder {
  ws: WebSocket;
  ydoc: Y.Doc;
  messages: Array<Record<string, unknown>>;
  waitForMessage: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}

async function connectWsClient(server: PageAuthorityServer, actor: PageActor, pageId: string): Promise<WsRecorder> {
  const wsBase = server.getWsBaseUrl()!;
  const token = server.issueSessionToken(actor);
  const ws = new WebSocket(`${wsBase}/ws/pages/${encodeURIComponent(pageId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const ydoc = new Y.Doc();
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as Record<string, unknown>;
    if (msg.type === "sync_init" && typeof msg.yjsUpdateBase64 === "string" && msg.yjsUpdateBase64) {
      Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(msg.yjsUpdateBase64, "base64")), "remote");
    } else if (msg.type === "yjs_broadcast" && typeof msg.updateBase64 === "string" && msg.updateBase64) {
      Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(msg.updateBase64, "base64")), "remote");
    }
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.pred(msg)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(msg);
      }
    }
  });

  cleanupClosers.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });

  const waitForMessage = (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message (received ${messages.length} messages)`));
      }, timeoutMs);
      waiters.push({ pred: predicate, resolve, reject, timer });
    });
  };

  await waitForMessage((m) => m.type === "sync_init");
  return { ws, ydoc, messages, waitForMessage };
}

function setupTeamStore(dataDir: string): PageAuthorityStore {
  const store = new PageAuthorityStore({ dataDir });
  store.setStandingTeamAdmission({
    teamId: "team-talk",
    workspaceId: "default",
    designatedHumanOwner: { actorId: ADA.actorId, handle: ADA.handle },
    humanMembers: [
      { actorId: ADA.actorId, handle: ADA.handle, role: "editor" },
      { actorId: BEN.actorId, handle: BEN.handle, role: "editor" },
    ],
    agents: [
      { actorId: WRITER.actorId, handle: WRITER.handle, harness: "codex", supportsIsolation: true },
      { actorId: REVIEWER.actorId, handle: REVIEWER.handle, harness: "claude", supportsIsolation: true },
    ],
    grantedBy: ADA.actorId,
    grantedAt: new Date().toISOString(),
  });
  return store;
}

describe("Living Pages: Direct-to-Canvas Drafting, Durable Stewardship & Table Repair (A87@2)", () => {
  it("1. First agent draft lands immediately live for two open WS clients with attribution, undo/revert, second-agent live edit, and forceProposal Keep keeping humanTouched=false", async () => {
    const dir = makeTempDir("hq2-direct-canvas-1-");
    const store = setupTeamStore(dir);
    const server = new PageAuthorityServer({ store });
    await server.start();
    cleanupClosers.push(() => server.close());

    const binding = {
      workspaceId: "default",
      source: "board",
      teamId: "team-talk",
      threadId: "thr-direct-1",
      threadTitle: "Keynote Run Sheet",
    };
    const materialized = await store.materializeThreadPage(ADA, binding);
    const pageId = materialized.pageId;
    expect(materialized.page?.blocks ?? []).toHaveLength(0);

    // Two live browser/WS tabs open the empty page simultaneously
    const adaWs = await connectWsClient(server, ADA, pageId);
    const benWs = await connectWsClient(server, BEN, pageId);

    // First agent draft uses existing `propose_block` verb with `{ value }` table cells (no forceProposal)
    const tableInput = {
      type: "table",
      blockId: "talk-block",
      table: {
        tableId: "talk-table",
        title: "Keynote Script",
        columns: [
          { colId: "when", name: "Time", type: "text" },
          { colId: "show", name: "What to show", type: "text" },
          { colId: "say", name: "What to say", type: "text" },
        ],
        rowOrder: ["opening"],
        rows: {
          opening: {
            cells: {
              when: { value: "0:00–0:45" },
              show: { value: "Show live document and slides side by side." },
              say: { value: "Welcome everyone. Today we demo direct-to-canvas Living Pages." },
            },
          },
        },
      },
    } as unknown as PageBlockInput;

    const draftReceipt = await store.pageApply(WRITER, {
      pageId,
      opId: "first-draft-live",
      ops: [
        {
          key: "draft",
          op: "propose_block",
          draftBlocks: [
            { type: "paragraph", blockId: "opening", text: "Opening remarks from writer." },
            tableInput,
          ],
          rationale: "Initial talk draft",
        },
      ],
    });
    expect(draftReceipt.ok).toBe(true);
    expect(draftReceipt.results[0]?.appliedLive).toBe(true);
    expect(draftReceipt.results[0]?.proposalId).toBeUndefined();
    expect(draftReceipt.results[0]?.revisionId).toBeTruthy();

    // Both connected WS tabs immediately receive live yjs_broadcast + room_event without clicking Accept!
    const [adaBcast, benBcast] = await Promise.all([
      adaWs.waitForMessage((m) => m.type === "yjs_broadcast" && m.seq === draftReceipt.seq),
      benWs.waitForMessage((m) => m.type === "yjs_broadcast" && m.seq === draftReceipt.seq),
    ]);
    expect(adaBcast.type).toBe("yjs_broadcast");
    expect(benBcast.type).toBe("yjs_broadcast");

    // Verify both clients' Y.Docs received XmlFragment("default") AND unwrapped tableCells!
    for (const client of [adaWs, benWs]) {
      const frag = client.ydoc.getXmlFragment("default");
      expect(frag.length).toBe(2);
      const cellJson = client.ydoc.getMap<string>("tableCells").get("talk-table:opening:when");
      expect(cellJson).toBeTruthy();
      expect(JSON.parse(cellJson!).value).toBe("0:00–0:45");
    }

    // Verify live read, markdown export, attribution, and humanTouched=false
    const snap1 = store.pageRead(ADA, { pageId, includeBlocks: true, includeProposals: true });
    expect(snap1.blocks).toHaveLength(2);
    expect(snap1.proposals).toHaveLength(0);
    expect(snap1.blocks[0]!.humanTouched).toBe(false);
    const tbl1 = snap1.blocks[1] as TableBlock;
    expect(tbl1.table.rows.opening!.cells.when!.value).toBe("0:00–0:45");
    expect(tbl1.table.rows.opening!.cells.when!.humanTouched).toBe(false);
    const md1 = store.exportMarkdown(ADA, pageId).markdown;
    expect(md1).not.toContain("[object Object]");
    expect(md1).toContain("0:00–0:45");

    const revs1 = store.listRevisions(ADA, pageId);
    expect(revs1.some((r) => r.kind === "agent_draft" && r.authors.includes("writer"))).toBe(true);

    // Second agent revises that agent-only draft directly live (both paragraph and table cell)!
    const editReceipt = await store.pageApply(REVIEWER, {
      pageId,
      opId: "second-agent-live-edit",
      ops: [
        {
          key: "p",
          op: "propose_edit",
          blockId: "opening",
          expectedVersion: 1,
          expectedText: "Opening remarks from writer.",
          proposedText: "Opening remarks refined by reviewer.",
          rationale: "Tighten opening",
        },
        {
          key: "t",
          op: "propose_edit",
          tableId: "talk-table",
          cells: [
            {
              rowId: "opening",
              colId: "when",
              expectedValue: "0:00–0:45",
              expectedType: "text",
              expectedVersion: 1,
              proposedValue: "0:00–0:30",
            },
          ],
          rationale: "Trim intro timing",
        },
      ],
    });
    expect(editReceipt.ok).toBe(true);
    expect(editReceipt.results[0]?.appliedLive).toBe(true);
    expect(editReceipt.results[1]?.appliedLive).toBe(true);
    expect(editReceipt.results[1]?.cellOutcomes?.[0]?.disposition).toBe("applied_live");

    await Promise.all([
      adaWs.waitForMessage((m) => m.type === "yjs_broadcast" && m.seq === editReceipt.seq),
      benWs.waitForMessage((m) => m.type === "yjs_broadcast" && m.seq === editReceipt.seq),
    ]);

    const snap2 = store.pageRead(ADA, { pageId, includeBlocks: true, includeProposals: true });
    expect((snap2.blocks[0] as ParagraphBlock).text).toBe("Opening remarks refined by reviewer.");
    expect((snap2.blocks[1] as TableBlock).table.rows.opening!.cells.when!.value).toBe("0:00–0:30");
    expect(snap2.proposals).toHaveLength(0);

    // Human can Undo/Revert the agent's live edit back to the first agent draft revision!
    const draftRevId = draftReceipt.results[0]!.revisionId!;
    const restoreRes = await store.restoreRevision(ADA, pageId, {
      targetRevisionId: draftRevId,
      expectedHeadSeq: snap2.seq,
      opId: "undo-agent-edit",
    });
    expect(restoreRes.ok).toBe(true);
    const snapAfterUndo = store.pageRead(ADA, { pageId });
    expect((snapAfterUndo.blocks[0] as ParagraphBlock).text).toBe("Opening remarks from writer.");
    expect((snapAfterUndo.blocks[1] as TableBlock).table.rows.opening!.cells.when!.value).toBe("0:00–0:45");

    // Explicit forceProposal: true stages a draft_section; clicking Keep does NOT flip humanTouched = true!
    const stagedReceipt = await store.pageApply(WRITER, {
      pageId,
      opId: "staged-draft-force",
      ops: [
        {
          key: "staged",
          op: "propose_block",
          forceProposal: true,
          draftBlocks: [{ type: "paragraph", blockId: "closing", text: "Closing Q&A." }],
        },
      ],
    });
    expect(stagedReceipt.ok).toBe(true);
    expect(stagedReceipt.results[0]?.appliedLive).toBeUndefined();
    const propId = stagedReceipt.results[0]!.proposalId!;
    expect(propId).toBeTruthy();

    const keepRes = await store.decideProposal(ADA, pageId, {
      proposalId: propId,
      decision: "keep",
      decisionOpId: "keep-agent-closing",
    });
    expect(keepRes.ok).toBe(true);

    const afterKeep = store.pageRead(ADA, { pageId });
    const closingBlk = afterKeep.blocks.find((b) => b.blockId === "closing") as ParagraphBlock;
    expect(closingBlk.humanTouched).toBe(false);

    // Next agent edit to `closing` still lands directly live because Keep did NOT flip humanTouched=true!
    const editClosing = await store.pageApply(REVIEWER, {
      pageId,
      opId: "edit-kept-agent-block",
      ops: [
        {
          key: "c",
          op: "propose_edit",
          blockId: "closing",
          expectedVersion: closingBlk.version,
          expectedText: "Closing Q&A.",
          proposedText: "Closing Q&A and next steps.",
        },
      ],
    });
    expect(editClosing.ok).toBe(true);
    expect(editClosing.results[0]?.appliedLive).toBe(true);
    expect(editClosing.results[0]?.proposalId).toBeUndefined();
    expect(
      (store.pageRead(ADA, { pageId }).blocks.find((b) => b.blockId === "closing") as ParagraphBlock).text,
    ).toBe("Closing Q&A and next steps.");
  });

  it("2. Human edits one paragraph & one table cell -> untouched agent scope updates live, human-touched scope stages for review, and humanTouched survives decideProposal", async () => {
    const dir = makeTempDir("hq2-direct-canvas-2-");
    const store = setupTeamStore(dir);
    const binding = {
      workspaceId: "default",
      source: "board",
      teamId: "team-talk",
      threadId: "thr-stewardship-2",
      threadTitle: "Stewardship Test",
    };

    const init = await store.pageApply(WRITER, {
      threadBinding: binding,
      opId: "seed-agent-blocks",
      ops: [
        {
          key: "seed",
          op: "propose_block",
          draftBlocks: [
            { type: "paragraph", blockId: "p-human", text: "Agent draft paragraph one." },
            { type: "paragraph", blockId: "p-agent", text: "Agent draft paragraph two." },
            {
              type: "table",
              blockId: "talk-block",
              table: {
                tableId: "talk-table",
                columns: [
                  { colId: "when", name: "Time", type: "text" },
                  { colId: "say", name: "What to say", type: "text" },
                ],
                rowOrder: ["r1"],
                rows: {
                  r1: {
                    cells: {
                      when: { value: "0:00–0:45" },
                      say: { value: "Agent initial speaking cue." },
                    },
                  },
                },
              },
            } as unknown as PageBlockInput,
          ],
        },
      ],
    });
    const pageId = init.pageId;

    // Ada edits ONLY p-human via Yjs XmlFragment("default") -> p-agent must stay humanTouched=false!
    const yjsInit = store.getYjsState(ADA, pageId);
    const clientDoc = new Y.Doc();
    Y.applyUpdate(clientDoc, yjsInit.update);
    clientDoc.transact(() => {
      const frag = clientDoc.getXmlFragment("default");
      for (let i = 0; i < frag.length; i++) {
        const el = frag.get(i);
        if (el instanceof Y.XmlElement && el.getAttribute("blockId") === "p-human") {
          el.delete(0, el.length);
          const t = new Y.XmlText();
          t.insert(0, "Ada rewrote paragraph one.");
          el.insert(0, [t]);
        }
      }
    });
    const yjsDelta = Y.encodeStateAsUpdate(clientDoc, yjsInit.stateVector);
    await store.applyHumanYjsUpdate(ADA, {
      pageId,
      baseDocGeneration: yjsInit.docGeneration,
      update: yjsDelta,
    });

    // Ada edits ONLY `say` cell via Yjs cell edit -> `when` must stay humanTouched=false!
    const yjsInit2 = store.getYjsState(ADA, pageId);
    const cellDoc = new Y.Doc();
    Y.applyUpdate(cellDoc, yjsInit2.update);
    applyYjsTableCellEdit(cellDoc, {
      tableId: "talk-table",
      rowId: "r1",
      colId: "say",
      value: "Ada rewrote the speaking cue.",
      authorId: ADA.actorId,
    });
    await store.applyHumanYjsUpdate(ADA, {
      pageId,
      baseDocGeneration: yjsInit2.docGeneration,
      update: Y.encodeStateAsUpdate(cellDoc, yjsInit2.stateVector),
    });

    const afterAda = store.pageRead(ADA, { pageId });
    const pHuman = afterAda.blocks.find((b) => b.blockId === "p-human") as ParagraphBlock;
    const pAgent = afterAda.blocks.find((b) => b.blockId === "p-agent") as ParagraphBlock;
    const tbl = afterAda.blocks.find((b) => b.type === "table") as TableBlock;
    expect(pHuman.humanTouched).toBe(true);
    expect(pAgent.humanTouched).toBe(false);
    expect(tbl.table.rows.r1!.cells.say!.humanTouched).toBe(true);
    expect(tbl.table.rows.r1!.cells.when!.humanTouched).toBe(false);

    // Next agent pass hits BOTH agent-only and human-touched paragraphs + mixed table cells in one batch!
    const mixedReq = {
      pageId,
      opId: "mixed-pass-1",
      ops: [
        {
          key: "edit-p-agent",
          op: "propose_edit" as const,
          blockId: "p-agent",
          expectedVersion: pAgent.version,
          expectedText: "Agent draft paragraph two.",
          proposedText: "Agent refined paragraph two live.",
        },
        {
          key: "edit-p-human",
          op: "propose_edit" as const,
          blockId: "p-human",
          expectedVersion: pHuman.version,
          expectedText: "Ada rewrote paragraph one.",
          proposedText: "Agent suggested tightening Ada's paragraph one.",
        },
        {
          key: "edit-mixed-table",
          op: "propose_edit" as const,
          tableId: "talk-table",
          cells: [
            {
              rowId: "r1",
              colId: "when",
              expectedValue: "0:00–0:45",
              expectedType: "text" as const,
              expectedVersion: tbl.table.rows.r1!.cells.when!.version,
              proposedValue: "00:45",
            },
            {
              rowId: "r1",
              colId: "say",
              expectedValue: "Ada rewrote the speaking cue.",
              expectedType: "text" as const,
              expectedVersion: tbl.table.rows.r1!.cells.say!.version,
              proposedValue: "Ada's cue, condensed by writer.",
            },
          ],
        },
      ],
    };

    const res1 = await store.pageApply(WRITER, mixedReq);
    const res1Replay = await store.pageApply(WRITER, mixedReq);
    expect(res1.ok).toBe(true);
    expect(res1Replay.deduplicated).toBe(true);

    // Reopen fresh store from disk to prove durability!
    const reopened = new PageAuthorityStore({ dataDir: dir });
    const snap = reopened.pageRead(ADA, { pageId, includeBlocks: true, includeProposals: true });

    // Agent-only paragraph & agent-only cell updated LIVE immediately
    expect((snap.blocks.find((b) => b.blockId === "p-agent") as ParagraphBlock).text).toBe(
      "Agent refined paragraph two live.",
    );
    const tblAfter = snap.blocks.find((b) => b.type === "table") as TableBlock;
    expect(tblAfter.table.rows.r1!.cells.when!.value).toBe("00:45");
    expect(tblAfter.table.rows.r1!.cells.when!.humanTouched).toBe(false);

    // Human-touched paragraph & cell stayed unchanged on canvas and were staged for review
    expect((snap.blocks.find((b) => b.blockId === "p-human") as ParagraphBlock).text).toBe(
      "Ada rewrote paragraph one.",
    );
    expect(tblAfter.table.rows.r1!.cells.say!.value).toBe("Ada rewrote the speaking cue.");

    const pendingProps = (snap.proposals ?? []).filter((p) => p.status === "pending");
    expect(pendingProps).toHaveLength(2);
    const paraProp = pendingProps.find((p) => p.kind === "wording_suggestion")!;
    const cellProp = pendingProps.find((p) => p.kind === "table_cells")!;
    expect(paraProp.blockId).toBe("p-human");
    expect(cellProp.tableCellItems!.map((c) => c.colId)).toEqual(["say"]);

    // Ada accepts BOTH review proposals -> humanTouched MUST SURVIVE decideProposal!
    await reopened.decideProposal(ADA, pageId, {
      proposalId: paraProp.proposalId,
      decision: "keep",
      decisionOpId: "keep-p-human",
    });
    await reopened.decideProposal(ADA, pageId, {
      proposalId: cellProp.proposalId,
      decision: "keep",
      decisionOpId: "keep-say-cell",
    });

    const afterAccept = reopened.pageRead(ADA, { pageId });
    const pHumanAccepted = afterAccept.blocks.find((b) => b.blockId === "p-human") as ParagraphBlock;
    const sayAccepted = (afterAccept.blocks.find((b) => b.type === "table") as TableBlock).table.rows.r1!.cells.say!;
    expect(pHumanAccepted.updatedBy).toBe(WRITER.actorId);
    expect(pHumanAccepted.humanTouched).toBe(true);
    expect(sayAccepted.updatedBy).toBe(WRITER.actorId);
    expect(sayAccepted.humanTouched).toBe(true);

    // The NEXT agent edit to `p-human` and `say` STILL requires review!
    const followUp = await reopened.pageApply(REVIEWER, {
      pageId,
      opId: "follow-up-after-accept",
      ops: [
        {
          key: "p",
          op: "propose_edit",
          blockId: "p-human",
          expectedVersion: pHumanAccepted.version,
          expectedText: pHumanAccepted.text,
          proposedText: "Second agent attempt on Ada's paragraph.",
        },
        {
          key: "c",
          op: "propose_edit",
          tableId: "talk-table",
          cells: [
            {
              rowId: "r1",
              colId: "say",
              expectedValue: sayAccepted.value,
              expectedType: "text",
              expectedVersion: sayAccepted.version,
              proposedValue: "Second agent attempt on Ada's cue.",
            },
          ],
        },
      ],
    });
    expect(followUp.ok).toBe(true);
    expect(followUp.results[0]?.proposalId).toBeTruthy();
    expect(followUp.results[0]?.appliedLive).toBeUndefined();
    expect(followUp.results[1]?.proposalId).toBeTruthy();
    expect(followUp.results[1]?.appliedLive).toBeUndefined();

    const finalSnap = reopened.pageRead(ADA, { pageId, includeProposals: true });
    expect((finalSnap.blocks.find((b) => b.blockId === "p-human") as ParagraphBlock).text).toBe(
      pHumanAccepted.text,
    );
    expect(
      (finalSnap.blocks.find((b) => b.type === "table") as TableBlock).table.rows.r1!.cells.say!.value,
    ).toBe(sayAccepted.value);
    expect(finalSnap.proposals!.filter((p) => p.status === "pending")).toHaveLength(2);
  });

  it("3. Table cell wrapper repair preserves falsy scalars, arrays, rowId/version & repairs legacy backups with zero [object Object]", async () => {
    // Direct unit checks for repairWrappedTableCellValue
    expect(repairWrappedTableCellValue({ value: "0:00–0:45" })).toEqual({ value: "0:00–0:45", repaired: true });
    expect(repairWrappedTableCellValue({ value: { value: "nested" } })).toEqual({ value: "nested", repaired: true });
    expect(repairWrappedTableCellValue({ value: false })).toEqual({ value: false, repaired: true });
    expect(repairWrappedTableCellValue({ value: 0 })).toEqual({ value: 0, repaired: true });
    expect(repairWrappedTableCellValue({ value: "" })).toEqual({ value: "", repaired: true });
    expect(repairWrappedTableCellValue({ value: null })).toEqual({ value: null, repaired: true });
    expect(repairWrappedTableCellValue({ value: ["tag-a", "tag-b"] })).toEqual({
      value: ["tag-a", "tag-b"],
      repaired: true,
    });
    expect(repairWrappedTableCellValue(["tag-a", "tag-b"])).toEqual({
      value: ["tag-a", "tag-b"],
      repaired: false,
    });
    expect(repairWrappedTableCellValue(false)).toEqual({ value: false, repaired: false });
    expect(repairWrappedTableCellValue(0)).toEqual({ value: 0, repaired: false });
    expect(repairWrappedTableCellValue("")).toEqual({ value: "", repaired: false });
    expect(repairWrappedTableCellValue(null)).toEqual({ value: null, repaired: false });

    // Create a synthetic legacy backup with wrapped cells across falsy values, arrays, live blocks & pending proposals
    const dir = makeTempDir("hq2-repair-legacy-");
    const store = setupTeamStore(dir);
    const created = await store.createPrivatePage(ADA, {
      workspaceId: "default",
      title: "Wrapped Cells Repair",
      initialBlocks: [
        {
          type: "table",
          blockId: "tbl-blk",
          table: {
            tableId: "tbl-1",
            columns: [
              { colId: "time", name: "Time", type: "text" },
              { colId: "count", name: "Count", type: "number" },
              { colId: "done", name: "Done", type: "checkbox" },
              { colId: "note", name: "Note", type: "text" },
            ],
            rowOrder: ["row-a"],
            rows: {
              "row-a": {
                rowId: "row-a",
                cells: {
                  time: { value: { value: "0:00–0:45" }, version: 4, updatedAt: "2026-12-10T00:00:00Z", updatedBy: WRITER.actorId },
                  count: { value: { value: 0 }, version: 2, updatedAt: "2026-12-10T00:00:00Z", updatedBy: WRITER.actorId },
                  done: { value: { value: false }, version: 3, updatedAt: "2026-12-10T00:00:00Z", updatedBy: WRITER.actorId },
                  note: { value: { value: "" }, version: 5, updatedAt: "2026-12-10T00:00:00Z", updatedBy: WRITER.actorId },
                },
                createdAt: "2026-12-10T00:00:00Z",
                createdBy: WRITER.actorId,
                updatedAt: "2026-12-10T00:00:00Z",
                updatedBy: WRITER.actorId,
              },
            },
          },
        } as unknown as PageBlockInput,
      ],
    });

    // Inject double-wrapped values into backup bundle to simulate pre-upgrade persisted corruption
    const backup = store.createBackup();
    const pageEntry = backup.pages[created.pageId]!;
    const rawTbl = pageEntry.state.blocks[0] as TableBlock;
    rawTbl.table.rows["row-a"]!.cells.time!.value = { value: { value: "0:00–0:45" } };
    rawTbl.table.rows["row-a"]!.cells.count!.value = { value: 0 };
    rawTbl.table.rows["row-a"]!.cells.done!.value = { value: false };
    rawTbl.table.rows["row-a"]!.cells.note!.value = { value: "" };

    const restoredDir = makeTempDir("hq2-repair-restored-");
    const restoredStore = new PageAuthorityStore({ dataDir: restoredDir });
    restoredStore.restoreBackup(backup);

    const checkStore = (s: PageAuthorityStore) => {
      const snap = s.pageRead(ADA, { pageId: created.pageId });
      const tbl = snap.blocks[0] as TableBlock;
      const row = tbl.table.rows["row-a"]!;
      expect(row.rowId).toBe("row-a");
      expect(row.cells.time!.value).toBe("0:00–0:45");
      expect(row.cells.time!.version).toBe(4);
      expect(row.cells.count!.value).toBe(0);
      expect(row.cells.count!.version).toBe(2);
      expect(row.cells.done!.value).toBe(false);
      expect(row.cells.done!.version).toBe(3);
      expect(row.cells.note!.value).toBe("");
      expect(row.cells.note!.version).toBe(5);

      const md = s.exportMarkdown(ADA, created.pageId).markdown;
      expect(md).not.toContain("[object Object]");
      expect(md).toContain("0:00–0:45");

      // Verify Yjs tableCells map was synced with repaired scalar values too!
      const yjs = s.getYjsState(ADA, created.pageId);
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, yjs.update);
      const yTime = JSON.parse(ydoc.getMap<string>("tableCells").get("tbl-1:row-a:time")!);
      const yCount = JSON.parse(ydoc.getMap<string>("tableCells").get("tbl-1:row-a:count")!);
      const yDone = JSON.parse(ydoc.getMap<string>("tableCells").get("tbl-1:row-a:done")!);
      expect(yTime.value).toBe("0:00–0:45");
      expect(yCount.value).toBe(0);
      expect(yDone.value).toBe(false);
    };

    checkStore(restoredStore);
    // Survives disk reopen cleanly
    checkStore(new PageAuthorityStore({ dataDir: restoredDir }));
  });

  it("4. Fail-safe A87@2 legacy history inference: handles unambiguous column edits, ambiguous table edits, and ignores proposal_kept", async () => {
    const dir = makeTempDir("hq2-legacy-infer-");
    const store = setupTeamStore(dir);
    const binding = {
      workspaceId: "default",
      source: "board",
      teamId: "team-talk",
      threadId: "thr-legacy-infer",
      threadTitle: "Legacy Inference",
    };
    const init = await store.pageApply(WRITER, {
      threadBinding: binding,
      opId: "seed",
      ops: [
        {
          key: "s",
          op: "propose_block",
          draftBlocks: [
            { type: "paragraph", blockId: "p1", text: "Intro" },
            {
              type: "table",
              blockId: "talk-block",
              table: {
                tableId: "talk-table",
                columns: [
                  { colId: "when", name: "Time", type: "text" },
                  { colId: "say", name: "What to say", type: "text" },
                ],
                rowOrder: ["opening"],
                rows: {
                  opening: {
                    cells: {
                      when: { value: "0:00–0:45" },
                      say: { value: "Ada's revised cue, condensed." },
                    },
                  },
                },
              },
            } as unknown as PageBlockInput,
          ],
        },
      ],
    });
    const pageId = init.pageId;
    const backup = store.createBackup();
    const state = backup.pages[pageId]!.state;

    // Strip explicit humanTouched flags to simulate pre-upgrade backup
    for (const blk of state.blocks) {
      delete blk.humanTouched;
      if (blk.type === "table") {
        for (const row of Object.values(blk.table.rows)) {
          for (const cell of Object.values(row.cells)) {
            delete cell.humanTouched;
          }
        }
      }
    }

    // Case A: Only proposal_kept + specific human_edit on "What to say"
    state.changes = [
      {
        seq: 1,
        pageId,
        kind: "page_created",
        actorId: WRITER.actorId,
        actorHandle: WRITER.handle,
        summary: 'Started page "Legacy Inference"',
        createdAt: "2026-12-10T09:00:00Z",
      },
      {
        seq: 2,
        pageId,
        kind: "proposal_kept",
        actorId: ADA.actorId,
        actorHandle: ADA.handle,
        summary: "ada kept writer's draft_section",
        createdAt: "2026-12-10T09:00:01Z",
      },
      {
        seq: 3,
        pageId,
        kind: "human_edit",
        actorId: ADA.actorId,
        actorHandle: ADA.handle,
        blockId: "talk-block",
        summary: "ada updated table cell What to say",
        createdAt: "2026-12-10T09:00:02Z",
      },
    ];
    const tblBlk = state.blocks[1] as TableBlock;
    expect(isBlockHumanTouched(state, state.blocks[0] as PageBlock)).toBe(false);
    expect(isTableCellHumanTouched(state, tblBlk, "opening", "when")).toBe(false);
    expect(isTableCellHumanTouched(state, tblBlk, "opening", "say")).toBe(true);

    // Case B: Ambiguous human_edit on talk-block (e.g. batch paste or unknown column) -> fails safe to true for ALL cells!
    const ambiguousState = structuredClone(state);
    ambiguousState.changes.push({
      seq: 4,
      pageId,
      kind: "human_edit",
      actorId: ADA.actorId,
      actorHandle: ADA.handle,
      blockId: "talk-block",
      summary: "ada updated table talk-table",
      createdAt: "2026-12-10T09:00:03Z",
    });
    expect(isTableCellHumanTouched(ambiguousState, ambiguousState.blocks[1] as TableBlock, "opening", "when")).toBe(true);
    expect(isTableCellHumanTouched(ambiguousState, ambiguousState.blocks[1] as TableBlock, "opening", "say")).toBe(true);
    // Still does not taint unrelated paragraph `p1` because blockId is "talk-block"
    expect(isBlockHumanTouched(ambiguousState, ambiguousState.blocks[0]!)).toBe(false);

    // Case C: human_edit without blockId -> fails safe to true for both paragraph and table cells!
    const noBlockIdState = structuredClone(state);
    noBlockIdState.changes = [
      {
        seq: 2,
        pageId,
        kind: "human_edit",
        actorId: ADA.actorId,
        actorHandle: ADA.handle,
        summary: "ada edited the page",
        createdAt: "2026-12-10T09:00:04Z",
      },
    ];
    expect(isBlockHumanTouched(noBlockIdState, noBlockIdState.blocks[0]!)).toBe(true);
    expect(isTableCellHumanTouched(noBlockIdState, noBlockIdState.blocks[1] as TableBlock, "opening", "when")).toBe(true);

    // Case D: End-to-end mixed edit on restored legacy backup with retry + disk reopen
    const legacyDir = makeTempDir("hq2-legacy-e2e-");
    const legacyStore = new PageAuthorityStore({ dataDir: legacyDir });
    legacyStore.restoreBackup(backup);
    const req = {
      pageId,
      opId: "mixed-legacy-e2e",
      ops: [
        {
          op: "propose_edit" as const,
          key: "mixed",
          tableId: "talk-table",
          cells: [
            {
              rowId: "opening",
              colId: "when",
              expectedValue: "0:00–0:45",
              expectedType: "text" as const,
              expectedVersion: 1,
              proposedValue: "00:45",
            },
            {
              rowId: "opening",
              colId: "say",
              expectedValue: "Ada's revised cue, condensed.",
              expectedType: "text" as const,
              expectedVersion: 1,
              proposedValue: "Agent replacement for Ada's cue.",
            },
          ],
        },
      ],
    };
    const r1 = await legacyStore.pageApply(WRITER, req);
    const r2 = await legacyStore.pageApply(WRITER, req);
    expect(r1.ok).toBe(true);
    expect(r2.deduplicated).toBe(true);

    const reopened = new PageAuthorityStore({ dataDir: legacyDir });
    const after = reopened.pageRead(WRITER, { pageId, includeBlocks: true, includeProposals: true });
    const afterCells = (after.blocks.find((b) => b.type === "table") as TableBlock).table.rows.opening!.cells;
    expect(afterCells.when!.value).toBe("00:45");
    expect(afterCells.say!.value).toBe("Ada's revised cue, condensed.");
    const pendingCells = (after.proposals ?? [])
      .filter((p) => p.status === "pending")
      .flatMap((p) => p.tableCellItems ?? [])
      .filter((c) => c.status === "pending");
    expect(pendingCells.map((c) => c.colId)).toEqual(["say"]);
  });

  it("5. Reopens & repairs Astra A87@2 backup fixtures if present on host", async () => {
    const a87Dir = "/Users/meir/.hq2/artifacts/A87/v2/files";
    const keptPath = join(a87Dir, "astra-first-agent-draft-kept.json");
    const pendingPath = join(a87Dir, "astra-first-agent-draft-pending.json");
    const legacyPath = join(a87Dir, "astra-page-authorship-legacy.json");
    if (!existsSync(keptPath) || !existsSync(pendingPath) || !existsSync(legacyPath)) {
      return;
    }

    // 5a. Kept fixture: zero [object Object] in pageRead, exportMarkdown, and Yjs!
    const keptBackup = JSON.parse(readFileSync(keptPath, "utf8")) as PageBackupBundle;
    const [keptPageId] = Object.keys(keptBackup.pages);
    const keptStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a87-kept-") });
    keptStore.restoreBackup(keptBackup);
    const keptRead = keptStore.pageRead(ADA, { pageId: keptPageId!, includeBlocks: true });
    const keptTbl = keptRead.blocks.find((b) => b.type === "table") as TableBlock;
    expect(keptTbl.table.rows.opening!.cells.when!.value).toBe("0:00–0:45");
    expect(keptStore.exportMarkdown(ADA, keptPageId!).markdown).not.toContain("[object Object]");

    // 5b. Pending fixture: repaired in pending proposal AND after Keep!
    const pendingBackup = JSON.parse(readFileSync(pendingPath, "utf8")) as PageBackupBundle;
    const [pendingPageId] = Object.keys(pendingBackup.pages);
    const pendingStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a87-pending-") });
    pendingStore.restoreBackup(pendingBackup);
    const pendingRead = pendingStore.pageRead(ADA, { pageId: pendingPageId!, includeProposals: true });
    const pendingProp = pendingRead.proposals!.find((p) => p.status === "pending")!;
    const propTbl = pendingProp.draftBlocks!.find((b) => b.type === "table") as TableBlock;
    expect(propTbl.table.rows.opening!.cells.when!.value).toBe("0:00–0:45");
    await pendingStore.decideProposal(ADA, pendingPageId!, {
      proposalId: pendingProp.proposalId,
      decision: "keep",
      decisionOpId: "keep-repaired-pending",
    });
    expect(pendingStore.exportMarkdown(ADA, pendingPageId!).markdown).not.toContain("[object Object]");

    // 5c. Legacy mixed-authorship fixture
    const legacyBackup = JSON.parse(readFileSync(legacyPath, "utf8")) as PageBackupBundle;
    const [legacyPageId] = Object.keys(legacyBackup.pages);
    const legacyDir = makeTempDir("hq2-a87-legacy-");
    const legacyStore = new PageAuthorityStore({ dataDir: legacyDir });
    legacyStore.restoreBackup(legacyBackup);
    const legacyActor: PageActor = {
      kind: "agent",
      actorId: "agent:writer",
      handle: "writer",
      harness: "codex",
      teamId: "example",
      audienceScope: "team",
    };
    const beforeCells = (
      legacyStore.pageRead(legacyActor, { pageId: legacyPageId!, includeBlocks: true }).blocks.find(
        (b) => b.type === "table",
      ) as TableBlock
    ).table.rows.opening!.cells;
    const mixReq = {
      pageId: legacyPageId!,
      opId: "verify-historical-authorship",
      ops: [
        {
          op: "propose_edit" as const,
          key: "mixed",
          tableId: "talk-table",
          cells: [
            {
              rowId: "opening",
              colId: "when",
              expectedValue: beforeCells.when!.value,
              expectedType: "text" as const,
              expectedVersion: beforeCells.when!.version,
              proposedValue: "00:45",
            },
            {
              rowId: "opening",
              colId: "say",
              expectedValue: beforeCells.say!.value,
              expectedType: "text" as const,
              expectedVersion: beforeCells.say!.version,
              proposedValue: "Replacement for the human-edited cue.",
            },
          ],
        },
      ],
    };
    await legacyStore.pageApply(legacyActor, mixReq);
    await legacyStore.pageApply(legacyActor, mixReq);
    const reopenedLegacy = new PageAuthorityStore({ dataDir: legacyDir });
    const afterLegacy = reopenedLegacy.pageRead(legacyActor, {
      pageId: legacyPageId!,
      includeBlocks: true,
      includeProposals: true,
    });
    const afterCells = (afterLegacy.blocks.find((b) => b.type === "table") as TableBlock).table.rows.opening!.cells;
    expect(afterCells.when!.value).toBe("00:45");
    expect(afterCells.say!.value).toBe("Ada's revised cue, condensed.");
    const pendingColIds = (afterLegacy.proposals ?? [])
      .filter((p) => p.status === "pending")
      .flatMap((p) => p.tableCellItems ?? [])
      .filter((c) => c.status === "pending")
      .map((c) => c.colId);
    expect(pendingColIds).toEqual(["say"]);
  });
});
