# Merge queued board traffic into one turn

Date: 2026-12-02. Status: approved.

## Why

A busy agent accumulates board traffic faster than it can drain it. Agent-to-agent
messages (`hq2 send`, broadcasts) sit in the protocol runner queue and drain one per
turn, so the queue grows and early messages are stale by the time they run. Held board
wakeups only flush when the session is fully idle, which never happens while that queue
is non-empty: on the live daemon, wakeups had been held for about four hours.

## Goals

- All pending board traffic for a session is delivered as a single turn.
- Operator follow-ups typed into the composer still run one per turn, in order.
- Held wakeups no longer starve behind the message queue.
- Queued messages survive a daemon restart, including the ones queued right now.

## Non-goals

- Changing invariant 4 (no wakeup keystrokes while `needs_permission`, `working`, or
  attached). Holds stay exactly as they are.
- Inlining board message text into wakeup prompts.

## Approaches considered

1. **Merge everything queued, operator messages included.** Rejected: operator follow-ups
   may be separate tasks meant to run one after the other.
2. **Inline full board text per wakeup event.** Rejected: a wakeup is only a pointer; the
   agent reads the thread and sees its current state, so one note per thread is enough
   and avoids stale content, full-text storage, and a legacy fallback.
3. **Chosen: coalesce wakeups per thread, merge agent messages with content.**

## Design

**Wakeups: one pending note per thread.** `queuedWakeups` holds at most one entry per
`threadId`. A new event for a thread that already has an entry bumps a count, keeps the
earliest `receivedAt` as "since", and records the latest author(s). Existing persisted
lists with many events per thread are collapsed on load.

**Delivery stays a pointer.** The batch prompt lists each thread with its channel, count,
"since" time and authors, and tells the agent to `vercel board read <id>`. A single
wakeup to an idle session keeps using the `board-wakeup` template.

**Agent messages: merged with content.** Queue entries are tagged by source. Entries with
source `peer` or `board` are board traffic; anything else is the operator's.

**Drain rule (when a turn ends):**
- If the head of the queue is an operator entry, it runs alone.
- Otherwise every board-traffic entry in the queue, wherever it sits, is removed and sent
  as one turn in arrival order, with the pending thread notes appended at the end.
  Remaining operator entries keep their relative order.
- If the queue is empty and thread notes are pending, they flush as today.

Consequence: an agent message that arrived after an operator entry can be delivered
before it.

**Merged message format.** A one-line header ("N messages arrived while you were busy,
oldest first"), then each message with its existing "Message from X" block and reply
hint, then the thread-note section, then the `@hq2/<profile>` mention rule once.

**Persistence.** The protocol queue (text, source, queuedAt) is persisted in daemon state
and restored on start.

**One-time carry-over.** The currently running daemon keeps its queue in memory only. A
script reads each session's queued texts over the socket before restart and writes a
file; the new daemon imports it once on start. Carried-over entries have no source tag:
those starting with the `Message from <agent> (@profile):` header are board traffic, the
rest are operator entries. They have no arrival time and keep their queue order.

**Templates.** `board-wakeup-batch.md` is updated for the per-thread note format and
stays overridable per repo.

## Left to the builder

- Where the merge lives (runner vs daemon) and the hook between them.
- Exact persisted shape and the import file format.
- Verifying what a daemon restart does to sessions that are mid-turn before the live
  carry-over is run; the live restart needs the operator's go-ahead.

## Tests

- Mixed queue ordering (operator / agent / operator / agent).
- Agent messages plus thread notes in one turn.
- Per-thread coalescing, including collapse of an old multi-event list.
- Starvation: wakeups held behind a non-empty queue are delivered with the merged turn.
- Queue persistence across restart and the carry-over import.
