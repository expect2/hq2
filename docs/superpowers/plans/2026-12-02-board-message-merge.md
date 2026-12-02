# Board Message Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver all pending board traffic for a busy agent as one turn, keep operator follow-ups one per turn, and make queued messages survive a daemon restart.

**Architecture:** A new pure module (`src/daemon/board-merge.ts`) owns coalescing, classification and message formatting. The protocol runner's drain step uses it to pull board-traffic entries out of its queue and asks the daemon, through one new hook, for the pending per-thread notes. The daemon persists the runner queue in its state file and imports a one-time carry-over file on start.

**Tech Stack:** TypeScript, Bun, Vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-board-message-merge-design.md`

## Global Constraints

- Invariant 4 is untouched: no wakeup keystrokes while `needs_permission`, `working`, or `attachedClients > 0`.
- No hardcoded user handles, team scopes or board names (invariant 3).
- Operator entries (source kind `human`, `system`, or no source) are never merged.
- Board traffic is source kind `peer` or `board`.
- `queuedWakeups` holds at most one entry per `threadId`.
- Do not restart the live daemon as part of any task; Task 6 stops before that step.
- Verification for every task: `bun run typecheck` and `bun run test` pass.

## Review Focus

1. Operator pops the last queued message (`session.queueManage` pop) between turn end and drain: the popped entry must not also be delivered.
2. Daemon restarts with a persisted queue for a session that no longer exists or is `stopped`: entries are dropped, no crash.
3. Carry-over file is malformed or partially written: daemon starts normally, logs a warning, leaves the file in place.
4. A merged turn is dispatched and the session is then attached interactively: thread notes already taken are not delivered a second time through `flushQueuedWakeups`.
5. A thread note's template render returns an empty string (repo override with empty body): agent messages are still delivered, notes stay pending.

Tests for these are in Task 3 (1, 4, 5) and Task 5 (2, 3).

---

### Task 1: Pure merge helpers

**Files:**
- Create: `src/daemon/board-merge.ts`
- Modify: `src/shared/protocol.ts` (`WakeupEvent`)
- Test: `tests/board-merge.test.ts`

**Interfaces:**
- Produces:
  - `WakeupEvent` gains `count?: number` and `authors?: string[]`.
  - `coalesceWakeup(list: WakeupEvent[], event: WakeupEvent): void` — mutates `list`.
  - `collapseWakeups(list: WakeupEvent[]): WakeupEvent[]`
  - `formatThreadNotes(list: WakeupEvent[]): string`
  - `interface QueuedPrompt { text: string; source?: UserMessageSource; queuedAt?: string }` (exported from here; the runner imports it)
  - `isBoardTraffic(q: QueuedPrompt): boolean`
  - `splitQueueForDrain(queue: QueuedPrompt[]): { turn: QueuedPrompt[]; rest: QueuedPrompt[]; merged: boolean }`
  - `buildMergedTurnText(messages: QueuedPrompt[], notesText: string | null): string`
  - `classifyCarriedOver(text: string): UserMessageSource | undefined`

- [ ] **Step 1: Write failing tests** in `tests/board-merge.test.ts`:

```ts
const ev = (id: string, threadId: string, at: string, author = "miles"): WakeupEvent => ({
  id, threadId, channel: "hq/demo", reason: "mention", summary: "s", author, receivedAt: at,
});

it("coalesces events per thread, keeping earliest time and distinct authors", () => {
  const list: WakeupEvent[] = [];
  coalesceWakeup(list, ev("a", "th-1", "2026-12-02T05:00:00.000Z", "miles"));
  coalesceWakeup(list, ev("b", "th-2", "2026-12-02T05:01:00.000Z", "keith"));
  coalesceWakeup(list, ev("c", "th-1", "2026-12-02T05:02:00.000Z", "keith"));
  coalesceWakeup(list, ev("d", "th-1", "2026-12-02T05:03:00.000Z", "miles"));
  expect(list.map((w) => w.threadId)).toEqual(["th-1", "th-2"]);
  expect(list[0]).toMatchObject({ count: 3, receivedAt: "2026-12-02T05:00:00.000Z", authors: ["miles", "keith"] });
  expect(list[1]!.count ?? 1).toBe(1);
});

it("collapses a legacy multi-event list", () => {
  const legacy = [ev("a", "th-1", "2026-12-02T05:00:00.000Z"), ev("b", "th-1", "2026-12-02T06:00:00.000Z")];
  expect(collapseWakeups(legacy)).toHaveLength(1);
  expect(collapseWakeups(legacy)[0]!.count).toBe(2);
});

it("formats one line per thread", () => {
  const list: WakeupEvent[] = [];
  coalesceWakeup(list, ev("a", "th-1", "2026-12-02T05:00:00.000Z", "miles"));
  coalesceWakeup(list, ev("b", "th-1", "2026-12-02T05:02:00.000Z", "keith"));
  expect(formatThreadNotes(list)).toBe("- th-1 (#hq/demo): 2 new since 2026-12-02T05:00:00.000Z, from miles, keith");
});

const q = (text: string, kind?: UserMessageSource["kind"]): QueuedPrompt => ({ text, source: kind ? { kind } : undefined });

it("runs an operator entry at the head alone", () => {
  const r = splitQueueForDrain([q("op1", "human"), q("p1", "peer"), q("op2"), q("p2", "peer")]);
  expect(r.merged).toBe(false);
  expect(r.turn.map((x) => x.text)).toEqual(["op1"]);
  expect(r.rest.map((x) => x.text)).toEqual(["p1", "op2", "p2"]);
});

it("pulls all board traffic when the head is board traffic", () => {
  const r = splitQueueForDrain([q("p1", "peer"), q("op2"), q("b1", "board"), q("p2", "peer")]);
  expect(r.merged).toBe(true);
  expect(r.turn.map((x) => x.text)).toEqual(["p1", "b1", "p2"]);
  expect(r.rest.map((x) => x.text)).toEqual(["op2"]);
});

it("returns a single message unchanged and wraps several", () => {
  expect(buildMergedTurnText([q("only", "peer")], null)).toBe("only");
  const out = buildMergedTurnText([q("first", "peer"), q("second", "peer")], "- th-1 ...");
  expect(out.startsWith("2 messages arrived while you were busy, oldest first.")).toBe(true);
  expect(out.indexOf("first")).toBeLessThan(out.indexOf("second"));
  expect(out.indexOf("second")).toBeLessThan(out.indexOf("- th-1 ..."));
});

it("classifies carried-over texts", () => {
  expect(classifyCarriedOver("Message from dogfooding/miles (@dogfooding-miles):\nhi")).toEqual({ kind: "peer" });
  expect(classifyCarriedOver("Message from operator:\nhi")).toBeUndefined();
  expect(classifyCarriedOver("please also run the tests")).toBeUndefined();
});
```

- [ ] **Step 2: Run** `bun --bun vitest run tests/board-merge.test.ts` — expect FAIL (module not found).
- [ ] **Step 3: Implement the helpers.** Details the tests do not pin:
  - `coalesceWakeup`: `reason` becomes `"mention"` if either event is a mention; `summary` and `id` take the newest event's values; `authors` is capped at 5.
  - `splitQueueForDrain` on an empty queue returns `{ turn: [], rest: [], merged: false }`.
  - `buildMergedTurnText` separates messages with a blank line, `---`, blank line. With zero messages and non-null notes it returns the notes text alone. The notes text is passed in already rendered; this function adds no instructions of its own.
  - `classifyCarriedOver` matches `/^Message from [^\n]*\(@[^)\s]+\):/`.
- [ ] **Step 4: Run** the test file — expect PASS; run `bun run typecheck`.
- [ ] **Step 5: Commit** `feat(daemon): add board-merge helpers for coalescing and merged turns`.

### Task 2: Coalesce wakeups per thread and update the batch prompt

**Files:**
- Modify: `src/daemon/index.ts` (`sendWakeupToSession` ~2909, direct-message hold ~3411, `flushQueuedWakeups` ~4133, `loadStateFromDisk` ~4979)
- Modify: `templates/system/board-wakeup-batch.md`
- Modify: `docs/board.md`, `docs/spec.md` (the `queuedWakeups` lines)
- Test: `tests/tmux-and-lifecycle.test.ts`

**Interfaces:**
- Consumes: `coalesceWakeup`, `collapseWakeups`, `formatThreadNotes` from Task 1.
- Produces: `private async renderThreadNotes(session: AgentSession, wakeups: WakeupEvent[]): Promise<string>` on `Hq2Daemon`, returning the rendered `board-wakeup-batch` prompt (empty string if the template renders empty).

- [ ] **Step 1: Write failing tests** next to the existing held-wakeup test (~line 138): (a) three wakeups for two threads sent while `waiting_for_input` leave `queuedWakeups.length === 2`; (b) after the session returns to `completed`, exactly one `sendText` call is made and it contains both thread ids and the text `2 new since`; (c) a state file written with five events for one thread loads with one entry of `count: 5`.
- [ ] **Step 2: Run** `bun --bun vitest run tests/tmux-and-lifecycle.test.ts` — expect the new tests to FAIL.
- [ ] **Step 3: Implement.**
  - Both `queuedWakeups.push(...)` sites call `coalesceWakeup` instead.
  - `loadStateFromDisk` runs `collapseWakeups` on every session's list.
  - `flushQueuedWakeups`: the single-template branch applies only when one entry has `(count ?? 1) === 1`; every other case calls `renderThreadNotes`.
  - `board-wakeup-batch.md` gains a `threadNotes` variable and its body becomes:

    ```
    New activity on Vercel Board in {{count}} threads:
    {{threadNotes}}
    Read each with `vercel board read <id>{{board.flagSuffix}}`, starting from the "since" time, and act if needed. When mentioning hq2 agents in `vercel board post` / `reply`, always write `@hq2/<profile>` (never `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
    ```

    The inline fallback string in `index.ts` matches this body. `threadIds` and `channels` stay as declared variables so existing repo overrides keep rendering.
- [ ] **Step 4: Run** `bun run typecheck && bun run test` — expect PASS. Update `tests/templates-and-callsigns.test.ts` if it asserts the old batch body.
- [ ] **Step 5: Commit** `feat(daemon): keep one pending board wakeup per thread`.

### Task 3: Merged drain in the protocol runner

**Files:**
- Modify: `src/daemon/protocol-runner.ts` (`ProtocolRunnerHooks`, `QueuedPrompt`, `sendMessage` ~436, `steer` ~497, `drainNextQueued` ~1246)
- Modify: `src/daemon/index.ts` (hook wiring ~365, `onTurnCompleted` ~371)
- Test: `tests/protocol-runner.test.ts`

**Interfaces:**
- Consumes: `QueuedPrompt`, `splitQueueForDrain`, `buildMergedTurnText` (Task 1); `renderThreadNotes` (Task 2).
- Produces:
  - Hook `takePendingThreadNotes?(sessionId: string): Promise<{ text: string; commit(): void } | null>` on `ProtocolRunnerHooks`.
  - `ProtocolSessionManager.drainQueue(sessionId: string): Promise<void>` (public; Task 5 calls it).
  - The local `QueuedPrompt` interface is removed in favour of the Task 1 export; `sendMessage` and `steer` stamp `queuedAt`.

- [ ] **Step 1: Write failing tests** using the existing `FakeChildProcess` pattern, with a spawn function that records stdin prompts and only completes a turn when the test emits a `result` line:
  - `merges queued peer messages into one turn`: start a turn, send three messages with `source: { kind: "peer" }`, finish the turn. Expect exactly one further prompt, containing all three texts in order and the header `3 messages arrived while you were busy, oldest first.`
  - `keeps operator messages one per turn`: queue `op1` (no source), `p1` (peer), `op2`, `p2` (peer). Finishing turns one at a time yields prompts `op1`, then one containing `p1` and `p2`, then `op2`.
  - `appends thread notes and commits them`: hook returns `{ text: "NOTES", commit }`; with one queued peer message, the next prompt contains the message then `NOTES`, and `commit` was called once.
  - `delivers thread notes alone when the queue is empty`: daemon session mid-turn, two wakeups for different threads and nothing queued; after the turn ends, one prompt contains both thread ids and `queuedWakeups` is empty.
  - `delivers held wakeups with the merged turn` (starvation case at daemon level): daemon session mid-turn, two wakeups for different threads plus two `sendDirectMessage`-style peer inputs; after the turn ends, one prompt contains both peer texts and both thread ids, and `queuedWakeups` is empty.
  - Review Focus 1: pop the last queued entry before finishing the turn; the popped text is absent from the next prompt.
  - Review Focus 4: after the merged turn above, `flushQueuedWakeups` returns `false`.
  - Review Focus 5: hook returns `null`; the peer message is still delivered and `commit` is never called.
- [ ] **Step 2: Run** `bun --bun vitest run tests/protocol-runner.test.ts` — expect the new tests to FAIL.
- [ ] **Step 3: Implement `drainNextQueued` as async.** Order of operations, which the tests do not fully pin:
  1. Return if `busy`, `closingForAttach` or `closingForStop`.
  2. `splitQueueForDrain(entry.queue)`. If the turn is a lone operator entry, dispatch it as today.
  3. Otherwise set `entry.busy = true` before awaiting the hook, so a `sendMessage` arriving during the await queues instead of dispatching. Take notes only when the head is not an operator entry.
  4. If there are no messages and no notes, clear `busy` and return.
  5. Dispatch with source `{ kind: "board", label: "merged" }` when more than one item was merged; a single message keeps its own source. Call `commit()` after dispatch starts.
  The daemon's hook implementation returns `null` unless the session is in protocol mode with a non-empty `queuedWakeups`; `commit` empties the list, saves state and broadcasts `session.updated`. `onTurnCompleted` no longer schedules a wakeup flush for protocol-mode sessions; the runner's drain covers it.
- [ ] **Step 4: Run** `bun run typecheck && bun run test` — expect PASS.
- [ ] **Step 5: Commit** `feat(daemon): merge queued board traffic into a single turn`.

### Task 4: Persist the runner queue

**Files:**
- Modify: `src/daemon/protocol-runner.ts`
- Modify: `src/daemon/index.ts` (`Hq2DaemonState`, `loadStateFromDisk`, `saveState`, `onQueueChanged` wiring, startup)
- Test: `tests/protocol-runner.test.ts`

**Interfaces:**
- Consumes: `QueuedPrompt` (Task 1), `drainQueue` (Task 3).
- Produces:
  - `ProtocolSessionManager.getQueueSnapshot(sessionId: string): QueuedPrompt[]`
  - `ProtocolSessionManager.restoreQueue(session: AgentSession, items: QueuedPrompt[]): void` — appends without dispatching, fires `onQueueChanged`.
  - `Hq2DaemonState.protocolQueues?: Record<string, QueuedPrompt[]>`

- [ ] **Step 1: Write failing test** `restores queued messages after a daemon restart`: daemon A with a session mid-turn queues two peer messages and one operator message, then `shutdown({ stopSessions: false })`. Daemon B on the same `hq2Home` reports `queuedMessagesCount === 3` and `getSessionTranscript(id).queuedMessages` in the original order.
- [ ] **Step 2: Run** it — expect FAIL.
- [ ] **Step 3: Implement.** `onQueueChanged` writes the snapshot into `state.protocolQueues[sessionId]` (deleting the key when empty) and saves state. On start, after sessions load, restore each queue for sessions that exist with `desiredState === "running"`, drop the rest, then call `drainQueue` for restored sessions that are not busy.
- [ ] **Step 4: Run** `bun run typecheck && bun run test` — expect PASS.
- [ ] **Step 5: Commit** `feat(daemon): persist protocol message queues across restarts`.

### Task 5: One-time carry-over import

**Files:**
- Create: `scripts/export-queues.ts`
- Modify: `src/daemon/index.ts` (startup, after Task 4's restore)
- Test: `tests/protocol-runner.test.ts`

**Interfaces:**
- Consumes: `classifyCarriedOver` (Task 1), `restoreQueue` (Task 4).
- Produces: file `<hq2Home>/queue-carryover.json` with shape `{ version: 1, exportedAt: string, queues: Record<sessionId, string[]> }`.

- [ ] **Step 1: Write failing tests:**
  - `imports a carry-over file once`: write a file with two texts for an existing session (one with the `Message from x/y (@x-y):` header, one plain). After start, the queue has both, the first with source kind `peer` and the second with no source, and the file has been renamed to `queue-carryover.imported.json`.
  - Review Focus 2: a queue for an unknown session id is skipped without throwing.
  - Review Focus 3: a file containing `{not json` leaves the daemon running, logs a warning, and the file is still present under its original name.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement the import** in daemon startup, and `scripts/export-queues.ts`, which connects to the daemon socket with the existing RPC client used by `src/cli/index.ts`, lists sessions from the snapshot, calls `session.getTranscript` for each session with `queuedMessagesCount > 0`, and writes the file. It prints one line per session with the number of entries exported and exits non-zero if any call fails. It makes no changes to the daemon.
- [ ] **Step 4: Run** `bun run typecheck && bun run test` — expect PASS.
- [ ] **Step 5: Commit** `feat(daemon): import carried-over queued messages on start`.

### Task 6: Restart safety check and live carry-over runbook

**Files:**
- Modify: `docs/board.md` (short "Queued board traffic" section describing the merged turn and per-thread notes)

- [ ] **Step 1: Read** `reloadDaemonFromAssistant` and `shutdown` in `src/daemon/index.ts` and the persistent-driver teardown in `src/daemon/protocol-runner.ts`. Determine what happens to a protocol session that is mid-turn when the daemon stops and restarts: whether the child process is killed, and how the session's status is recovered on boot.
- [ ] **Step 2: Report the finding** to the operator in plain terms, with the runbook: run `bun run build`, run `scripts/export-queues.ts`, restart the daemon by the method Step 1 identifies as safe, confirm the three sessions show their restored queues.
- [ ] **Step 3: Stop.** Do not run the export against the live daemon or restart it until the operator says to.
- [ ] **Step 4: Commit** the docs change: `docs: describe merged board delivery`.
