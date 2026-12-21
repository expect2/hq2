import { describe, expect, it } from "vitest";
import type { AgentSession, SessionTranscriptSnapshot } from "../src/shared/protocol.js";
import { AgentSessionPane } from "../src/tui/redesign/AgentSessionPane.js";
import {
  classifySessionSends,
  userItemKey,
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
  baselineUserIds: new Set([userItemKey({ id: "u-old", text: "use staging" })]),
  sentAt: Date.now(),
  ...over,
});

describe("a direct message to an agent is visible right away", () => {
  it("tracks each message as sending, queued or ran, never confusing it with an older copy", () => {
    expect(classifySessionSends([send()], tr([{ id: "u-old", kind: "user", text: "use staging" }])).get("p1")).toBe("sending");
    expect(classifySessionSends([send()], tr([], ["use staging"])).get("p1")).toBe("queued");
    expect(classifySessionSends([send()], tr([{ id: "u-new", kind: "user", text: "use staging" }])).get("p1")).toBe("ran");
  });

  it("recognises a message that ran even when an older daemon reused an id the transcript already had", () => {
    const old = { id: "u-241", kind: "user" as const, text: "use staging", timestamp: "2026-12-14T08:00:00.000Z" };
    const baseline = send({ baselineUserIds: new Set([userItemKey(old)]) });
    expect(classifySessionSends([baseline], tr([old])).get("p1")).toBe("sending");
    const echo = { id: "u-241", kind: "user" as const, text: "use staging", timestamp: "2026-12-21T08:45:00.000Z" };
    expect(classifySessionSends([baseline], tr([old, echo])).get("p1")).toBe("ran");
    expect(withWaitingMessages(tr([old, echo]), "fable", [baseline])?.items).toHaveLength(2);
    // Imported transcripts can lack timestamps: the text still tells a new message from an older one.
    const bare = { id: "u-241", kind: "user" as const, text: "status please" };
    const bareSend = send({ baselineUserIds: new Set([userItemKey(bare)]) });
    expect(classifySessionSends([bareSend], tr([bare])).get("p1")).toBe("sending");
    expect(classifySessionSends([bareSend], tr([bare, { id: "u-241", kind: "user", text: "use staging" }])).get("p1")).toBe("ran");
  });

  it("keeps the same text sent twice as two messages", () => {
    const states = classifySessionSends(
      [send({ id: "a" }), send({ id: "b" })],
      tr([{ id: "u-new", kind: "user", text: "use staging" }], ["use staging"]),
    );
    expect([states.get("a"), states.get("b")]).toEqual(["ran", "queued"]);
  });

  it("shows 'sending…', then 'waits until fable is done', and never shows other agents' queued input as the human's", () => {
    expect(withWaitingMessages(tr([]), "fable", [send()])?.items.at(-1)).toMatchObject({ text: "use staging", note: "sending…" });
    const queued = withWaitingMessages(tr([], ["New activity on Vercel Board…", "use staging"]), "fable", [send()]);
    const userRows = queued?.items.filter((i) => i.kind === "user") ?? [];
    expect(userRows.map((i) => [i.text, (i as { note?: string }).note])).toEqual([["use staging", "waits until fable is done"]]);
    const plain = tr([{ id: "u1", kind: "user", text: "hi" }], ["a peer wakeup"]);
    expect(withWaitingMessages(plain, "fable", [])).toBe(plain);
  });

  it("renders the note beside the message in the agent's view", async () => {
    const t = await renderTui(
      <AgentSessionPane
        width={100}
        height={20}
        session={fable}
        returnLabel="#core"
        transcript={withWaitingMessages(tr([], ["use staging"]), "fable", [send()])}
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

describe("agent view interrupt hint", () => {
  it("names a command that exists instead of Ctrl+K, which opens the palette", async () => {
    const t = await renderTui(
      <AgentSessionPane
        width={110}
        height={12}
        session={fable}
        returnLabel="#core"
        transcript={null}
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
      { columns: 110, rows: 12 },
    );
    try {
      await t.settle();
      expect(t.lastFrame()).toContain("/interrupt");
      expect(t.lastFrame()).not.toContain("^K interrupt");
    } finally {
      await t.unmount();
    }
  });
});
