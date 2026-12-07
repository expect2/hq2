import { describe, expect, it } from "vitest";
import type { AgentSession } from "../src/shared/protocol.js";
import { readsLaterNote } from "../src/tui/redesign/model.js";

const agent = (over: Partial<AgentSession>): AgentSession =>
  ({ id: "s1", name: "mingus", status: "working", desiredState: "running", attachedClients: 0, ...over }) as AgentSession;

describe("why an agent reads a message later", () => {
  it("says after its current step when a steering-capable protocol session is working, and after it finishes when it cannot steer", () => {
    expect(readsLaterNote(agent({ status: "working", runtimeMode: "protocol", harness: "claude" }))).toBe(
      "mingus is busy and reads it after its current step",
    );
    expect(readsLaterNote(agent({ status: "working", runtimeMode: "interactive", harness: "claude" }))).toBe(
      "mingus is busy and reads it after it finishes",
    );
    expect(
      readsLaterNote(
        agent({ status: "working", runtimeMode: "protocol", harness: "claude", activeBoardThreadId: "th-A" }),
        { kind: "thread", threadId: "th-B" },
      ),
    ).toBe("mingus is busy and reads it after it finishes");
  });

  it("says it waits for the human when it is waiting for a permission or an answer, not that it is busy", () => {
    const waiting = "mingus is waiting for you and reads this after you answer";
    expect(readsLaterNote(agent({ status: "waiting_for_input" }))).toBe(waiting);
    expect(
      readsLaterNote(agent({ status: "working", pendingInteraction: { id: "p1" } as AgentSession["pendingInteraction"] })),
    ).toBe(waiting);
  });
});
