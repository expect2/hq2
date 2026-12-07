import { describe, expect, it } from "vitest";
import type { AgentSession } from "../src/shared/protocol.js";
import { readsLaterNote } from "../src/tui/redesign/model.js";

const agent = (over: Partial<AgentSession>): AgentSession =>
  ({ id: "s1", name: "mingus", status: "working", desiredState: "running", attachedClients: 0, ...over }) as AgentSession;

describe("why an agent reads a message later", () => {
  it("says it is busy when it is working", () => {
    expect(readsLaterNote(agent({ status: "working" }))).toBe("mingus is busy and reads it after its current step");
  });

  it("says it waits for the human when it is waiting for a permission or an answer, not that it is busy", () => {
    const waiting = "mingus waits for your answer first and reads it after that";
    expect(readsLaterNote(agent({ status: "waiting_for_input" }))).toBe(waiting);
    expect(
      readsLaterNote(agent({ status: "working", pendingInteraction: { id: "p1" } as AgentSession["pendingInteraction"] })),
    ).toBe(waiting);
  });
});
