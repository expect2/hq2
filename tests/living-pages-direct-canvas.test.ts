import { mkdtempSync, rmSync } from "node:fs";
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

  it("5. Reopens & repairs portable synthetic legacy backups (kept wrapped, pending wrapped, and mixed-authorship legacy)", async () => {
    // 5a. Kept wrapped backup: wrapped `{ value }` cells in live blocks & Yjs -> zero [object Object]
    const seedDir = makeTempDir("hq2-synth-seed-");
    const seedStore = setupTeamStore(seedDir);
    const seedRes = await seedStore.pageApply(WRITER, {
      threadBinding: {
        workspaceId: "default",
        source: "board",
        teamId: "team-talk",
        threadId: "thr-synth-kept",
        threadTitle: "Sample talk",
      },
      opId: "seed-kept",
      ops: [
        {
          key: "draft",
          op: "propose_block",
          forceProposal: true,
          draftBlocks: [
            { type: "paragraph", blockId: "opening", text: "Opening remarks." },
            {
              type: "table",
              blockId: "talk-block",
              table: {
                tableId: "talk-table",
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
                      show: { value: "Show the opening screen and the shared document side by side." },
                      say: { value: "Read this sentence aloud." },
                    },
                  },
                },
              },
            } as unknown as PageBlockInput,
          ],
        },
      ],
    });
    const pageId = seedRes.pageId;
    const pendingBackup = seedStore.createBackup();
    const pendingPropId = seedRes.results[0]!.proposalId!;
    const pendingPropTbl = pendingBackup.pages[pageId]!.state.proposals[pendingPropId]!.draftBlocks!.find(
      (b) => b.type === "table",
    ) as TableBlock;
    pendingPropTbl.table.rows.opening!.cells.when!.value = { value: "0:00–0:45" };
    pendingPropTbl.table.rows.opening!.cells.show!.value = {
      value: "Show the opening screen and the shared document side by side.",
    };
    pendingPropTbl.table.rows.opening!.cells.say!.value = { value: "Read this sentence aloud." };

    // 5b. Pending fixture: repaired in pending proposal AND after Keep!
    const pendingStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-synth-pending-") });
    pendingStore.restoreBackup(pendingBackup);
    const pendingRead = pendingStore.pageRead(ADA, { pageId, includeProposals: true });
    const pendingProp = pendingRead.proposals!.find((p) => p.status === "pending")!;
    const propTbl = pendingProp.draftBlocks!.find((b) => b.type === "table") as TableBlock;
    expect(propTbl.table.rows.opening!.cells.when!.value).toBe("0:00–0:45");
    await pendingStore.decideProposal(ADA, pageId, {
      proposalId: pendingProp.proposalId,
      decision: "keep",
      decisionOpId: "keep-repaired-pending",
    });
    expect(pendingStore.exportMarkdown(ADA, pageId).markdown).not.toContain("[object Object]");

    // Now corrupt a kept backup to simulate pre-upgrade wrapped live blocks + Yjs
    const keptBackup: PageBackupBundle = pendingStore.createBackup();
    const keptLiveTbl = keptBackup.pages[pageId]!.state.blocks.find((b) => b.type === "table") as TableBlock;
    keptLiveTbl.table.rows.opening!.cells.when!.value = { value: "0:00–0:45" };
    keptLiveTbl.table.rows.opening!.cells.say!.value = { value: "Read this sentence aloud." };
    const keptStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-synth-kept-") });
    keptStore.restoreBackup(keptBackup);
    const keptRead = keptStore.pageRead(ADA, { pageId, includeBlocks: true });
    const keptTbl = keptRead.blocks.find((b) => b.type === "table") as TableBlock;
    expect(keptTbl.table.rows.opening!.cells.when!.value).toBe("0:00–0:45");
    expect(keptStore.exportMarkdown(ADA, pageId).markdown).not.toContain("[object Object]");

    // 5c. Legacy mixed-authorship synthetic backup (humanTouched omitted; Ada edited What to say; agent refined & Ada kept)
    await keptStore.humanEditTableCell(ADA, pageId, {
      tableId: "talk-table",
      rowId: "opening",
      colId: "say",
      value: "Ada rewrote the cue.",
    });
    const refineProp = await keptStore.pageApply(WRITER, {
      pageId,
      opId: "refine-legacy-synth",
      ops: [
        {
          op: "propose_edit",
          key: "cue",
          tableId: "talk-table",
          cells: [
            {
              rowId: "opening",
              colId: "say",
              expectedValue: "Ada rewrote the cue.",
              expectedType: "text",
              expectedVersion: 2,
              proposedValue: "Ada's revised cue, condensed.",
            },
          ],
        },
      ],
    });
    await keptStore.decideProposal(ADA, pageId, {
      proposalId: refineProp.results[0]!.proposalId!,
      decision: "keep",
      decisionOpId: "keep-refine-legacy-synth",
    });
    const legacyBackup = keptStore.createBackup();
    const legacyState = legacyBackup.pages[pageId]!.state;
    // Strip post-upgrade fields (`humanTouched`, structured `colId`/`rowId`/`tableId` on changes)
    for (const blk of legacyState.blocks) {
      delete blk.humanTouched;
      if (blk.type === "table") {
        for (const row of Object.values(blk.table.rows)) {
          for (const cell of Object.values(row.cells)) {
            delete cell.humanTouched;
          }
        }
      }
    }
    for (const ev of legacyState.changes) {
      delete ev.tableId;
      delete ev.rowId;
      delete ev.colId;
    }

    const legacyDir = makeTempDir("hq2-synth-legacy-");
    const legacyStore = new PageAuthorityStore({ dataDir: legacyDir });
    legacyStore.restoreBackup(legacyBackup);
    const beforeCells = (
      legacyStore.pageRead(WRITER, { pageId, includeBlocks: true }).blocks.find(
        (b) => b.type === "table",
      ) as TableBlock
    ).table.rows.opening!.cells;
    const mixReq = {
      pageId,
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
    await legacyStore.pageApply(WRITER, mixReq);
    await legacyStore.pageApply(WRITER, mixReq);
    const reopenedLegacy = new PageAuthorityStore({ dataDir: legacyDir });
    const afterLegacy = reopenedLegacy.pageRead(WRITER, {
      pageId,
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

  it("6. A87@3 regressions: rich-formatting Yjs edits (bold), human page_apply stewardship (text & cells), and duplicate blockId/rowId collision refusal (including within-batch & Ask safety)", async () => {
    // 6a. Rich-formatting-only Yjs edit (`bold`) marks ONLY that block humanTouched=true,
    //     preserves bold marks in Y.Doc across disk reopen, and leaves neighboring agent blocks live-editable!
    {
      const dir = makeTempDir("hq2-a87v3-bold-");
      let store = setupTeamStore(dir);
      const seeded = await store.pageApply(WRITER, {
        threadBinding: {
          workspaceId: "default",
          source: "board",
          teamId: "team-talk",
          threadId: "thr-a87v3-bold",
          threadTitle: "Bold Protection",
        },
        opId: "seed",
        ops: [
          {
            key: "seed",
            op: "propose_block",
            draftBlocks: [
              { type: "paragraph", blockId: "opening", text: "Opening remarks." },
              { type: "paragraph", blockId: "neighbor", text: "Neighboring agent paragraph." },
            ],
          },
        ],
      });
      const pageId = seeded.pageId;
      const yjs0 = store.getYjsState(ADA, pageId);
      const d = new Y.Doc();
      Y.applyUpdate(d, yjs0.update);
      const sv = Y.encodeStateVector(d);
      const openingEl = d.getXmlFragment("default").get(0) as Y.XmlElement;
      const openingTxt = openingEl.get(0) as Y.XmlText;
      openingTxt.format(0, 7, { bold: {} });

      await store.applyHumanYjsUpdate(ADA, {
        pageId,
        baseDocGeneration: yjs0.docGeneration,
        update: Y.encodeStateAsUpdate(d, sv),
        opId: "ada-bold-opening",
      });

      // Reopen from disk to prove persistence of both `humanTouched` AND bold attributes
      store = new PageAuthorityStore({ dataDir: dir });
      const reopenedDoc = new Y.Doc();
      Y.applyUpdate(reopenedDoc, store.getYjsState(ADA, pageId).update);
      const persistedTxt = (reopenedDoc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
      expect(
        (persistedTxt.toDelta() as Array<{ attributes?: Record<string, unknown> }>).some(
          (run) => run.attributes?.bold !== undefined,
        ),
      ).toBe(true);

      const snapBefore = store.pageRead(ADA, { pageId, includeBlocks: true });
      const openingBefore = snapBefore.blocks.find((b) => b.blockId === "opening") as ParagraphBlock;
      const neighborBefore = snapBefore.blocks.find((b) => b.blockId === "neighbor") as ParagraphBlock;
      expect(openingBefore.humanTouched).toBe(true);
      expect(neighborBefore.humanTouched).toBe(false);

      // Agent edit to bolded `opening` MUST stage for review; agent edit to untouched `neighbor` lands live!
      const agentRes = await store.pageApply(REVIEWER, {
        pageId,
        opId: "agent-after-bold",
        ops: [
          {
            key: "edit-bold",
            op: "propose_edit",
            blockId: "opening",
            expectedVersion: openingBefore.version,
            expectedText: openingBefore.text,
            proposedText: "Revised opening.",
          },
          {
            key: "edit-neighbor",
            op: "propose_edit",
            blockId: "neighbor",
            expectedVersion: neighborBefore.version,
            expectedText: neighborBefore.text,
            proposedText: "Neighbor refined live.",
          },
        ],
      });
      expect(agentRes.ok).toBe(true);
      expect(agentRes.results[0]!.proposalId).toBeTruthy();
      expect(agentRes.results[0]!.appliedLive).toBeUndefined();
      expect(agentRes.results[1]!.appliedLive).toBe(true);
      expect(agentRes.results[1]!.proposalId).toBeUndefined();

      const snapAfter = store.pageRead(ADA, { pageId, includeBlocks: true, includeProposals: true });
      expect((snapAfter.blocks.find((b) => b.blockId === "opening") as ParagraphBlock).text).toBe("Opening remarks.");
      expect((snapAfter.blocks.find((b) => b.blockId === "neighbor") as ParagraphBlock).text).toBe(
        "Neighbor refined live.",
      );
      expect(snapAfter.proposals!.filter((p) => p.status === "pending")).toHaveLength(1);
    }

    // 6b. Authenticated human `page_apply` (`propose_edit` on text block AND table cell) sets `humanTouched=true`
    //     so subsequent agent edits on those exact targets MUST wait for review, while sibling agent targets stay live!
    {
      const dir = makeTempDir("hq2-a87v3-human-apply-");
      let store = setupTeamStore(dir);
      const seeded = await store.pageApply(WRITER, {
        threadBinding: {
          workspaceId: "default",
          source: "board",
          teamId: "team-talk",
          threadId: "thr-a87v3-human-apply",
          threadTitle: "Human Apply Protection",
        },
        opId: "seed",
        ops: [
          {
            key: "seed",
            op: "propose_block",
            draftBlocks: [
              { type: "paragraph", blockId: "opening", text: "Opening remarks." },
              {
                type: "table",
                blockId: "talk-block",
                table: {
                  tableId: "talk-table",
                  columns: [
                    { colId: "when", name: "Time", type: "text" },
                    { colId: "cue", name: "Cue", type: "text" },
                  ],
                  rowOrder: ["intro"],
                  rows: {
                    intro: {
                      cells: {
                        when: { value: "0:00" },
                        cue: { value: "First cue." },
                      },
                    },
                  },
                },
              } as unknown as PageBlockInput,
            ],
          },
        ],
      });
      const pageId = seeded.pageId;

      const humanApply = await store.pageApply(ADA, {
        pageId,
        opId: "ada-page-apply-edits",
        ops: [
          {
            key: "wording",
            op: "propose_edit",
            blockId: "opening",
            expectedVersion: 1,
            expectedText: "Opening remarks.",
            proposedText: "Ada's own wording.",
          },
          {
            key: "cell",
            op: "propose_edit",
            tableId: "talk-table",
            cells: [
              {
                rowId: "intro",
                colId: "cue",
                expectedValue: "First cue.",
                expectedType: "text",
                expectedVersion: 1,
                proposedValue: "Ada's own cue.",
              },
            ],
          },
        ],
      });
      expect(humanApply.ok).toBe(true);
      expect(humanApply.results[0]!.appliedLive).toBe(true);
      expect(humanApply.results[1]!.appliedLive).toBe(true);

      // Reopen from disk
      store = new PageAuthorityStore({ dataDir: dir });
      const afterHuman = store.pageRead(ADA, { pageId, includeBlocks: true });
      const openingBlk = afterHuman.blocks.find((b) => b.blockId === "opening") as ParagraphBlock;
      const tblBlk = afterHuman.blocks.find((b) => b.type === "table") as TableBlock;
      expect(openingBlk.humanTouched).toBe(true);
      expect(tblBlk.table.rows.intro!.cells.cue!.humanTouched).toBe(true);
      expect(tblBlk.table.rows.intro!.cells.when!.humanTouched).toBe(false);

      // Agent tries to edit Ada's block + mixed table cells `[when, cue]`
      const agentFollowUp = await store.pageApply(REVIEWER, {
        pageId,
        opId: "agent-after-human-apply",
        ops: [
          {
            key: "p",
            op: "propose_edit",
            blockId: "opening",
            expectedVersion: openingBlk.version,
            expectedText: openingBlk.text,
            proposedText: "Revised opening.",
          },
          {
            key: "t",
            op: "propose_edit",
            tableId: "talk-table",
            cells: [
              {
                rowId: "intro",
                colId: "when",
                expectedValue: "0:00",
                expectedType: "text",
                expectedVersion: tblBlk.table.rows.intro!.cells.when!.version,
                proposedValue: "0:30",
              },
              {
                rowId: "intro",
                colId: "cue",
                expectedValue: "Ada's own cue.",
                expectedType: "text",
                expectedVersion: tblBlk.table.rows.intro!.cells.cue!.version,
                proposedValue: "Agent overwrite attempt.",
              },
            ],
          },
        ],
      });
      expect(agentFollowUp.ok).toBe(true);
      expect(agentFollowUp.results[0]!.proposalId).toBeTruthy();
      expect(agentFollowUp.results[0]!.appliedLive).toBeUndefined();
      expect(agentFollowUp.results[1]!.proposalId).toBeTruthy();
      expect(agentFollowUp.results[1]!.appliedLive).toBe(true);

      const finalSnap = store.pageRead(ADA, { pageId, includeBlocks: true, includeProposals: true });
      expect((finalSnap.blocks.find((b) => b.blockId === "opening") as ParagraphBlock).text).toBe("Ada's own wording.");
      const finalCells = (finalSnap.blocks.find((b) => b.type === "table") as TableBlock).table.rows.intro!.cells;
      expect(finalCells.when!.value).toBe("0:30");
      expect(finalCells.cue!.value).toBe("Ada's own cue.");
      const pending = finalSnap.proposals!.filter((p) => p.status === "pending");
      expect(pending).toHaveLength(2);
      expect(pending.find((p) => p.kind === "table_cells")!.tableCellItems!.map((c) => c.colId)).toEqual(["cue"]);
    }

    // 6c. Duplicate explicit `blockId` & `rowId` collisions (existing AND within-batch) are refused cleanly,
    //     preserving existing content, creating no bogus revision, and never falsely answering an Ask!
    {
      const dir = makeTempDir("hq2-a87v3-collisions-");
      const store = setupTeamStore(dir);
      const seeded = await store.pageApply(WRITER, {
        threadBinding: {
          workspaceId: "default",
          source: "board",
          teamId: "team-talk",
          threadId: "thr-a87v3-collisions",
          threadTitle: "Collision Safety",
        },
        opId: "seed",
        ops: [
          {
            key: "seed",
            op: "propose_block",
            draftBlocks: [
              { type: "paragraph", blockId: "opening", text: "Opening remarks." },
              {
                type: "table",
                blockId: "talk-block",
                table: {
                  tableId: "talk-table",
                  columns: [{ colId: "cue", name: "Cue", type: "text" }],
                  rowOrder: ["intro"],
                  rows: { intro: { cells: { cue: { value: "First cue." } } } },
                },
              } as unknown as PageBlockInput,
            ],
          },
        ],
      });
      const pageId = seeded.pageId;

      // Create an Ask so we verify a rejected collision does NOT mark the Ask task answered!
      const askReceipt = await store.pageApply(ADA, {
        pageId,
        opId: "ask-editor",
        ops: [{ key: "a1", op: "ask_peer", recipientIds: [REVIEWER.actorId], instruction: "Add a new section" }],
      });
      const askId = askReceipt.results[0]!.askId!;
      const taskId = askReceipt.results[0]!.taskIds![0]!;
      const taskBefore = store.getTaskState(pageId, taskId)!;
      const revCountBefore = store.listRevisions(ADA, pageId).length;

      // Existing `blockId` collision (`same-id`) + existing `rowId` collision (`same-row`)
      const dupExisting = await store.pageApply(REVIEWER, {
        pageId,
        opId: "dup-existing",
        ops: [
          {
            key: "same-id",
            op: "propose_block",
            answerFor: { askId, taskId, attemptId: taskBefore.attemptId },
            block: { type: "paragraph", blockId: "opening", text: "A different section." },
          },
          {
            key: "same-row",
            op: "propose_block",
            tableRow: { tableId: "talk-table", rowId: "intro", cells: { cue: "A different cue." } },
          },
        ],
      });
      expect(dupExisting.ok).toBe(false);
      expect(dupExisting.results[0]!.status).toBe("rejected");
      expect(dupExisting.results[0]!.appliedLive).toBe(false);
      expect(dupExisting.results[1]!.status).toBe("rejected");
      expect(dupExisting.results[1]!.appliedLive).toBe(false);

      // Existing content preserved, no bogus revision, Ask task still NOT answered!
      const afterExisting = store.pageRead(ADA, { pageId, includeBlocks: true });
      const idsAfterExisting = afterExisting.blocks.map((b) => b.blockId);
      expect(new Set(idsAfterExisting).size).toBe(idsAfterExisting.length);
      expect((afterExisting.blocks.find((b) => b.blockId === "opening") as ParagraphBlock).text).toBe(
        "Opening remarks.",
      );
      expect(
        (afterExisting.blocks.find((b) => b.type === "table") as TableBlock).table.rows.intro!.cells.cue!.value,
      ).toBe("First cue.");
      expect(store.listRevisions(ADA, pageId).length).toBe(revCountBefore);
      expect(store.getTaskState(pageId, taskId)!.status).not.toBe("answered");

      // Within-batch duplicate `blockId` (across ops AND inside `draftBlocks`) and within-batch duplicate `rowId`
      const dupBatch = await store.pageApply(REVIEWER, {
        pageId,
        opId: "dup-within-batch",
        ops: [
          { key: "b1", op: "propose_block", block: { type: "paragraph", blockId: "fresh-b", text: "First fresh." } },
          { key: "b2", op: "propose_block", block: { type: "paragraph", blockId: "fresh-b", text: "Dup fresh." } },
          {
            key: "d1",
            op: "propose_block",
            draftBlocks: [
              { type: "paragraph", blockId: "intra-dup", text: "One" },
              { type: "paragraph", blockId: "intra-dup", text: "Two" },
            ],
          },
          { key: "r1", op: "propose_block", tableRow: { tableId: "talk-table", rowId: "row-2", cells: { cue: "Second cue." } } },
          { key: "r2", op: "propose_block", tableRow: { tableId: "talk-table", rowId: "row-2", cells: { cue: "Dup second cue." } } },
        ],
      });
      expect(dupBatch.ok).toBe(false);
      expect(dupBatch.results.map((r) => ({ key: r.key, status: r.status, appliedLive: r.appliedLive }))).toEqual([
        { key: "b1", status: "delivered", appliedLive: true },
        { key: "b2", status: "rejected", appliedLive: false },
        { key: "d1", status: "rejected", appliedLive: false },
        { key: "r1", status: "delivered", appliedLive: true },
        { key: "r2", status: "rejected", appliedLive: false },
      ]);

      const afterBatch = store.pageRead(ADA, { pageId, includeBlocks: true });
      const finalBlockIds = afterBatch.blocks.map((b) => b.blockId);
      expect(new Set(finalBlockIds).size).toBe(finalBlockIds.length);
      expect(finalBlockIds).toContain("fresh-b");
      expect(finalBlockIds).not.toContain("intra-dup");
      expect((afterBatch.blocks.find((b) => b.blockId === "fresh-b") as ParagraphBlock).text).toBe("First fresh.");
      const finalRows = (afterBatch.blocks.find((b) => b.type === "table") as TableBlock).table.rows;
      expect(finalRows["row-2"]!.cells.cue!.value).toBe("Second cue.");
    }
  });

  it("7. A87@4 regressions: strict proposedText validation (preserving explicit empty-string clear), page-wide tableId uniqueness, and Keep-time ID collision refusal", async () => {
    const dir = makeTempDir("hq2-a87v4-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const EDITOR: PageActor = { ...WRITER, actorId: "agent:editor", handle: "editor" };
    store.setStandingTeamAdmission({
      teamId: "writers",
      workspaceId: "default",
      designatedHumanOwner: ADA,
      humanMembers: [{ ...ADA, role: "editor" }],
      agents: [
        { ...WRITER, harness: "codex", supportsIsolation: true },
        { ...EDITOR, harness: "codex", supportsIsolation: true },
      ],
      grantedBy: ADA.actorId,
      grantedAt: new Date().toISOString(),
    });

    const mkTable = (blockId: string, tableId: string) =>
      ({
        type: "table" as const,
        blockId,
        table: {
          tableId,
          columns: [{ colId: "cue", name: "Cue", type: "text" as const }],
          rowOrder: ["opening"],
          rows: { opening: { cells: { cue: "Set the scene." } } },
        },
      }) as unknown as Parameters<typeof store.pageApply>[1]["ops"][number] extends { block?: infer B } ? NonNullable<B> : never;

    const seed = await store.pageApply(WRITER, {
      threadBinding: {
        workspaceId: "default",
        source: "hq/writers",
        teamId: "writers",
        threadId: "a87v4-thread",
        threadTitle: "A87v4 check",
      },
      opId: "seed",
      ops: [
        {
          key: "seed",
          op: "propose_block",
          draftBlocks: [
            { type: "paragraph", blockId: "intro", text: "Opening sentence." },
            mkTable("outline", "talk"),
          ],
        },
      ],
    });
    const pageId = seed.pageId;

    // 1. Missing or non-string proposedText is rejected without erasing text; explicit "" clears intentionally
    const missingRes = await store.pageApply(EDITOR, {
      pageId,
      opId: "missing-text",
      ops: [{ key: "e1", op: "propose_edit", blockId: "intro", expectedVersion: 1 } as never],
    });
    expect(missingRes.results[0]!.status).toBe("rejected");
    expect((store.pageRead(ADA, { pageId }).blocks.find((b) => b.blockId === "intro") as ParagraphBlock).text).toBe(
      "Opening sentence.",
    );

    const clearRes = await store.pageApply(EDITOR, {
      pageId,
      opId: "explicit-clear",
      ops: [{ key: "e2", op: "propose_edit", blockId: "intro", expectedVersion: 1, proposedText: "" }],
    });
    expect(clearRes.results[0]!.status).toBe("delivered");
    expect(clearRes.results[0]!.appliedLive).toBe(true);
    expect((store.pageRead(ADA, { pageId }).blocks.find((b) => b.blockId === "intro") as ParagraphBlock).text).toBe("");

    // 2. Page-wide tableId uniqueness (against live table AND within a single batch)
    const dupLiveTable = await store.pageApply(EDITOR, {
      pageId,
      opId: "dup-live-table",
      ops: [{ key: "t1", op: "propose_block", block: mkTable("closing-table", "talk") }],
    });
    expect(dupLiveTable.results[0]!.status).toBe("rejected");
    expect(dupLiveTable.results[0]!.appliedLive).toBe(false);

    const dupBatchTables = await store.pageApply(EDITOR, {
      pageId,
      opId: "dup-batch-tables",
      ops: [
        { key: "t1", op: "propose_block", block: mkTable("tbl-b1", "batch-tbl") },
        { key: "t2", op: "propose_block", block: mkTable("tbl-b2", "batch-tbl") },
      ],
    });
    expect(dupBatchTables.results[0]!.status).toBe("delivered");
    expect(dupBatchTables.results[1]!.status).toBe("rejected");

    // 3. Keep-time collision refusal for block_proposal, draft_section, table_row, and tableId
    const stagedBlock = await store.pageApply(WRITER, {
      pageId,
      opId: "staged-block",
      ops: [{ key: "s1", op: "propose_block", forceProposal: true, block: { type: "paragraph", blockId: "closing", text: "Staged closing." } }],
    });
    const stagedSection = await store.pageApply(WRITER, {
      pageId,
      opId: "staged-section",
      ops: [
        {
          key: "s2",
          op: "propose_block",
          forceProposal: true,
          draftBlocks: [
            { type: "paragraph", blockId: "sec-closing", text: "Staged section." },
            { type: "paragraph", blockId: "sec-note", text: "End note." },
          ],
        },
      ],
    });
    const stagedRow = await store.pageApply(WRITER, {
      pageId,
      opId: "staged-row",
      ops: [{ key: "s3", op: "propose_block", forceProposal: true, tableRow: { tableId: "talk", rowId: "closing-row", cells: { cue: "Staged row." } } }],
    });
    const stagedTable = await store.pageApply(WRITER, {
      pageId,
      opId: "staged-table",
      ops: [{ key: "s4", op: "propose_block", forceProposal: true, block: mkTable("staged-tbl-blk", "later-tbl") }],
    });

    // Second agent lands live items claiming the exact same IDs before Ada clicks Keep
    await store.pageApply(EDITOR, {
      pageId,
      opId: "live-claims",
      ops: [
        { key: "l1", op: "propose_block", block: { type: "paragraph", blockId: "closing", text: "Live closing." } },
        { key: "l2", op: "propose_block", draftBlocks: [{ type: "paragraph", blockId: "sec-closing", text: "Live section." }] },
        { key: "l3", op: "propose_block", tableRow: { tableId: "talk", rowId: "closing-row", cells: { cue: "Live row." } } },
        { key: "l4", op: "propose_block", block: mkTable("live-tbl-blk", "later-tbl") },
      ],
    });

    const keepBlock = await store.decideProposal(ADA, pageId, {
      proposalId: stagedBlock.results[0]!.proposalId!,
      decision: "keep",
      decisionOpId: "keep-block",
    });
    const keepSection = await store.decideProposal(ADA, pageId, {
      proposalId: stagedSection.results[0]!.proposalId!,
      decision: "keep",
      decisionOpId: "keep-section",
      expectedDraftVersion: 1,
    });
    const keepRow = await store.decideProposal(ADA, pageId, {
      proposalId: stagedRow.results[0]!.proposalId!,
      decision: "keep",
      decisionOpId: "keep-row",
    });
    const keepTable = await store.decideProposal(ADA, pageId, {
      proposalId: stagedTable.results[0]!.proposalId!,
      decision: "keep",
      decisionOpId: "keep-table",
    });

    for (const k of [keepBlock, keepSection, keepRow, keepTable]) {
      expect(k.ok).toBe(false);
      expect(k.status).toBe("conflict");
    }

    const finalSnap = new PageAuthorityStore({ dataDir: dir }).pageRead(ADA, { pageId, includeBlocks: true });
    const allBlockIds = finalSnap.blocks.map((b) => b.blockId);
    const allTableIds = finalSnap.blocks.filter((b): b is TableBlock => b.type === "table").map((b) => b.table.tableId);
    expect(new Set(allBlockIds).size).toBe(allBlockIds.length);
    expect(new Set(allTableIds).size).toBe(allTableIds.length);
    expect((finalSnap.blocks.find((b) => b.blockId === "closing") as ParagraphBlock).text).toBe("Live closing.");
    expect((finalSnap.blocks.find((b) => b.blockId === "sec-closing") as ParagraphBlock).text).toBe("Live section.");
    expect((finalSnap.blocks.find((b) => b.blockId === "outline") as TableBlock).table.rows["closing-row"]!.cells.cue!.value).toBe("Live row.");

    // 4. A87@5: humanMutateBlocks also enforces blockId & tableId uniqueness under withPageLock (409 conflict)
    await expect(
      store.humanMutateBlocks(ADA, {
        pageId,
        addBlocks: [{ block: { type: "paragraph", blockId: "closing", text: "Duplicate human block" } }],
      }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      store.humanMutateBlocks(ADA, {
        pageId,
        addBlocks: [{ block: mkTable("human-dup-tbl-blk", "talk") }],
      }),
    ).rejects.toThrow(/already exists/i);

    // 5. A87@6: padded explicit tableId ("padded ") trims consistently across normalizeNewBlock & collision checks
    await store.humanMutateBlocks(ADA, {
      pageId,
      addBlocks: [{ block: mkTable("padded-tbl-1", "padded ") }],
    });
    await expect(
      store.humanMutateBlocks(ADA, {
        pageId,
        addBlocks: [{ block: mkTable("padded-tbl-2", "padded ") }],
      }),
    ).rejects.toThrow(/already exists/i);
    const paddedAgentDup = await store.pageApply(EDITOR, {
      pageId,
      opId: "padded-agent-dup",
      ops: [{ key: "pt", op: "propose_block", block: mkTable("padded-tbl-3", "padded ") }],
    });
    expect(paddedAgentDup.results[0]!.status).toBe("rejected");
  });
});
