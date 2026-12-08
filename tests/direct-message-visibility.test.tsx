import { describe, expect, it } from "vitest";
import type { AgentSession, SessionTranscriptSnapshot } from "../src/shared/protocol.js";
import { AgentSessionPane } from "../src/tui/redesign/AgentSessionPane.js";
import {
  sessionSendArrived,
  withWaitingMessages,
  type PendingSessionSend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const now = new Date().toISOString();
const fable = {
  id: "s-fable",
  name: "fable",
  harness: "claude",
  host: "local",
  cwd: "/repo",
  status: "working",
  desiredState: "running",
  createdAt: now,
  updatedAt: now,
  tmuxSession: "t",
} as unknown as AgentSession;

const tr = (items: SessionTranscriptSnapshot["items"], queuedMessages: string[] = []) =>
  ({ sessionId: fable.id, items, queuedMessages }) as unknown as SessionTranscriptSnapshot;

const send = (over: Partial<PendingSessionSend> = {}): PendingSessionSend => ({
  id: "p1",
  sessionId: fable.id,
  text: "use staging",
  baselineUserIds: new Set(["u-old"]),
  baselineQueued: 0,
  ...over,
});

describe("a direct message to an agent is visible right away", () => {
  it("counts as arrived only when it runs or waits in the agent's queue, never because of an older copy", () => {
    const older = tr([{ id: "u-old", kind: "user", text: "use staging" }]);
    expect(sessionSendArrived(send(), older)).toBe(false);
    expect(sessionSendArrived(send(), tr([{ id: "u-new", kind: "user", text: "use staging" }]))).toBe(true);
    expect(sessionSendArrived(send(), tr([], ["use staging"]))).toBe(true);
    expect(sessionSendArrived(send({ baselineQueued: 1 }), tr([], ["use staging"]))).toBe(false);
  });

  it("shows 'sending…' before the daemon confirms, then 'waits until fable is done' while queued", () => {
    const sending = withWaitingMessages(tr([]), "fable", [send()]);
    expect(sending?.items.at(-1)).toMatchObject({ kind: "user", text: "use staging", note: "sending…" });
    const queued = withWaitingMessages(tr([], ["use staging"]), "fable", [send()]);
    const notes = queued?.items.filter((i) => i.kind === "user").map((i) => (i as { note?: string }).note);
    expect(notes).toEqual(["waits until fable is done"]);
    // Nothing waiting: the transcript is passed through unchanged (no re-render churn).
    const plain = tr([{ id: "u1", kind: "user", text: "hi" }]);
    expect(withWaitingMessages(plain, "fable", [])).toBe(plain);
  });

  it("renders the note beside the message in the agent's view", async () => {
    const t = await renderTui(
      <AgentSessionPane
        width={100}
        height={20}
        session={fable}
        returnLabel="#core"
        transcript={withWaitingMessages(tr([], ["use staging"]), "fable", [])}
        focusedRegion="main"
        draftKey="sess:fable"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message fable", compactLabel: "fable", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 100, rows: 20 },
    );
    try {
      await t.settle();
      expect(t.lastFrame()).toContain("use staging  waits until fable is done");
    } finally {
      await t.unmount();
    }
  });
});
