import { findSessionTarget } from "../shared/session-target.js";
import type { TextareaRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Hq2Client } from "../daemon/client.js";
import type {
  AgentSession,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
} from "../shared/protocol.js";
import { buildConversationRenderLines } from "../tui/ConversationView.js";
import { RequestReviewDialog, type FrozenPermissionRequest } from "../tui/redesign/RequestReviewDialog.js";
import { ComposerTextarea, syncTextareaValue } from "../tui/TextInputBox.js";
import { useWindowSize } from "../tui/session.js";
import { statusGlyph, T } from "../tui/tokens.js";
import { truncateToWidth } from "../tui/text-wrap.js";
import { ModalOverlay } from "../tui/ui/ModalOverlay.js";
import { KeyHints } from "../tui/ui/KeyHints.js";

export interface WatchAgentViewProps {
  client: Hq2Client;
  target: string;
  onTakeControl?: (session: AgentSession, options?: { allowInterrupt?: boolean }) => void;
}

/**
 * Compact standalone watching view invoked by `hq2 watch <agent>` inside each tmux
 * pane of `Panes` (spec §3.9–3.10).
 * - Never attaches to the agent's own PTY; works identically for local and remote SSH agents.
 * - Sends text-only private session input (never mirrors to Board; never settles permissions).
 * - Never closes the pane on `Ctrl+C` (preserves saved tmux arrangement).
 * - Preserves top-anchored scroll reading position while streaming appends arrive.
 * - Supports inline `Review` permission dialog and 3-choice `Take control` handoff guard.
 */
export function WatchAgentView({ client, target, onTakeControl }: WatchAgentViewProps) {
  const { columns, rows } = useWindowSize();
  const [snapshot, setSnapshot] = useState<DaemonSnapshot | null>(null);
  const [transcript, setTranscript] = useState<SessionTranscriptSnapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  // Top-anchored scroll line index when scrolled up (`null` = pinned to live bottom; review 452)
  const [pinnedTopLine, setPinnedTopLine] = useState<number | null>(null);
  const [reviewReq, setReviewReq] = useState<FrozenPermissionRequest | null>(null);
  const [guardOpen, setGuardOpen] = useState(false);
  const [guardIdx, setGuardIdx] = useState(0);
  const textareaRef = useRef<TextareaRenderable | null>(null);

  const { session, targetError } = useMemo(() => {
    if (!snapshot) return {};
    try {
      return { session: findSessionTarget(snapshot.sessions, snapshot.teams, target) };
    } catch (error) {
      return { targetError: error instanceof Error ? error.message : String(error) };
    }
  }, [snapshot, target]);

  const fetchTranscript = useCallback(
    async (sessionId: string) => {
      try {
        const next = await client.call<SessionTranscriptSnapshot>("session.getTranscript", {
          target: sessionId,
          maxItems: 120,
        });
        setTranscript(next);
      } catch {
        // ignore transient poll error
      }
    },
    [client],
  );

  // Event-driven snapshot subscription (zero 4s full-snapshot polling storm; review 454)
  useEffect(() => {
    let alive = true;
    void client
      .snapshot()
      .then((snap) => {
        if (alive) setSnapshot(snap);
      })
      .catch(() => {});

    const unsub = client.onEvent((evt) => {
      if (!alive) return;
      if (evt.type === "snapshot") {
        setSnapshot(evt.snapshot);
      } else if (evt.type === "session.updated") {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const idx = prev.sessions.findIndex((s) => s.id === evt.session.id);
          if (idx < 0) return { ...prev, sessions: [...prev.sessions, evt.session] };
          const next = [...prev.sessions];
          next[idx] = evt.session;
          return { ...prev, sessions: next };
        });
        if (evt.session.id === session?.id) {
          void fetchTranscript(evt.session.id);
        }
      }
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [client, session?.id, fetchTranscript]);

  // Calm transcript refresh (faster while working, quiet when idle)
  useEffect(() => {
    if (!session) return;
    let alive = true;
    void fetchTranscript(session.id);
    const intervalMs = session.status === "working" ? 1_200 : 4_000;
    const timer = setInterval(() => {
      if (alive) void fetchTranscript(session.id);
    }, intervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [session?.id, session?.status, fetchTranscript]);

  const openReview = useCallback(() => {
    const pending = transcript?.pendingInteraction ?? session?.pendingInteraction;
    if (!session || !pending) {
      setStatusMsg("No pending permission to review.");
      return;
    }
    setReviewReq({
      sessionId: session.id,
      host: session.host,
      agentName: session.name,
      cwd: session.cwd,
      interaction: pending,
    });
  }, [session, transcript?.pendingInteraction]);

  const initiateTakeControl = useCallback(() => {
    if (!session) return;
    const hasPending = Boolean(transcript?.pendingInteraction ?? session.pendingInteraction);
    if (
      session.runtimeMode === "protocol" &&
      (session.status === "working" || session.status === "waiting_for_input" || hasPending)
    ) {
      setGuardIdx(0);
      setGuardOpen(true);
      return;
    }
    // Never pass allowInterrupt: true unless the operator explicitly chose "Interrupt & attach" (reviews 479 #2, 480 #2)!
    onTakeControl?.(session, { allowInterrupt: false });
  }, [session, transcript?.pendingInteraction, onTakeControl]);

  const sendDraft = async () => {
    if (!session) return;
    const text = draft.trim();
    if (!text) return;
    if (text === "/interrupt") {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      try {
        const res = await client.call<{ interrupted?: boolean }>("session.interrupt", {
          target: session.id,
        });
        setStatusMsg(
          res?.interrupted ? "Interrupt sent." : `${session.name} is idle — nothing to interrupt.`,
        );
      } catch (err) {
        setStatusMsg(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (text === "/review") {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      openReview();
      return;
    }
    if (text === "/control" || text === "/take-control") {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      initiateTakeControl();
      return;
    }
    try {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      await client.call("session.sendInput", {
        target: session.id,
        input: text,
        options: {
          literal: true,
          enter: true,
          textOnly: true,
          source: { kind: "human", label: "session" },
        },
      });
      setStatusMsg(
        session.status === "working" || session.status === "waiting_for_input"
          ? `Queued for ${session.name} (session only)`
          : null,
      );
    } catch (err) {
      setDraft(text);
      syncTextareaValue(textareaRef.current, text);
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const innerW = Math.max(24, columns - 2);
  const bodyRows = Math.max(4, rows - 6);
  const renderLines = useMemo(() => {
    if (!transcript) return [];
    return buildConversationRenderLines(transcript, innerW, { verbose: false });
  }, [transcript, innerW]);

  const maxStart = Math.max(0, renderLines.length - bodyRows);
  const startIdx =
    pinnedTopLine === null ? maxStart : Math.max(0, Math.min(maxStart, pinnedTopLine));
  const visibleLines = renderLines.slice(startIdx, startIdx + bodyRows);
  const linesBelow = Math.max(0, maxStart - startIdx);

  useKeyboard((key) => {
    if (reviewReq) return;

    if (guardOpen && session) {
      if (key.name === "escape") {
        key.preventDefault();
        setGuardOpen(false);
        return;
      }
      if (
        key.name === "left" ||
        key.name === "up" ||
        key.name === "right" ||
        key.name === "down" ||
        key.name === "tab"
      ) {
        key.preventDefault();
        setGuardIdx((i) => (key.name === "left" || key.name === "up" ? (i + 2) % 3 : (i + 1) % 3));
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        setGuardOpen(false);
        if (guardIdx === 0) onTakeControl?.(session, { allowInterrupt: false });
        else if (guardIdx === 1) onTakeControl?.(session, { allowInterrupt: true });
      }
      return;
    }

    // NEVER exit/close the tmux pane on Ctrl+C (review 454)!
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (draft.trim()) {
        setDraft("");
        syncTextareaValue(textareaRef.current, "");
        setStatusMsg("Cleared draft. Press Ctrl+\\ to leave Panes.");
      } else {
        setStatusMsg("Press Ctrl+\\ to leave Panes (pane kept open).");
      }
      return;
    }

    if (key.name === "pageup") {
      const step = Math.max(4, Math.floor(bodyRows / 2));
      setPinnedTopLine((prev) => Math.max(0, (prev ?? maxStart) - step));
      key.preventDefault();
      return;
    }
    if (key.name === "pagedown") {
      const step = Math.max(4, Math.floor(bodyRows / 2));
      setPinnedTopLine((prev) => {
        if (prev === null) return null;
        const next = prev + step;
        return next >= maxStart ? null : next;
      });
      key.preventDefault();
      return;
    }
    if (key.name === "end" && pinnedTopLine !== null) {
      setPinnedTopLine(null);
      key.preventDefault();
      return;
    }
    if ((key.name === "return" || key.name === "kpenter") && !key.shift && !key.meta) {
      key.preventDefault();
      void sendDraft();
    }
  });

  const isWorking = session?.status === "working";
  const isWaiting = session?.status === "waiting_for_input";
  const pendingInteraction = transcript?.pendingInteraction ?? session?.pendingInteraction ?? null;
  const dotColor = isWaiting ? T.warn : isWorking ? T.working : T.muted;
  const headerName = session ? session.name : target;
  const headerMeta = session
    ? `${session.status === "waiting_for_input" ? "awaiting input" : session.status} · ${session.harness} · ${session.host}`
    : "connecting…";
  const placeholder = session
    ? isWorking || isWaiting
      ? `Message ${session.name} (queues until turn ends · session only)`
      : `Message ${session.name} (session only)`
    : "Connecting…";

  return (
    <box flexDirection="column" width={columns} height={rows} backgroundColor={T.paper}>
      {/* Slim 1-line header */}
      <box
        height={1}
        flexShrink={0}
        width={columns}
        backgroundColor={T.pane}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text>
          <span fg={dotColor}>{session ? statusGlyph(session.status).glyph : "○"} </span>
          <span fg={T.ink}>
            <b>{truncateToWidth(headerName, Math.max(10, Math.floor(innerW * 0.35)))}</b>
          </span>
          <span fg={T.muted}>  {truncateToWidth(headerMeta, Math.max(10, Math.floor(innerW * 0.45)))}</span>
        </text>
        <text fg={T.focus} onMouseDown={initiateTakeControl}>
          Take control
        </text>
      </box>

      {/* Hairline */}
      <box height={1} flexShrink={0} width={columns} backgroundColor={T.paper}>
        <text fg={T.border}>{"─".repeat(columns)}</text>
      </box>

      {/* Stream body (top-anchored when scrolled up so streaming appends never shift reading position) */}
      <box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        paddingLeft={1}
        paddingRight={1}
        backgroundColor={T.paper}
      >
        {visibleLines.length === 0 ? (
          <text fg={T.muted}>
            {session ? "No transcript items yet. Send a direct message below." : targetError ?? `Waiting for ${target}…`}
          </text>
        ) : (
          visibleLines.map((line, idx) => (
            <text key={line.key || `${startIdx + idx}`} bg={line.bg}>
              {line.spans.map((sp, sIdx) => (
                <span key={sIdx} fg={sp.fg ?? T.dim} bg={sp.bg}>
                  {sp.bold ? <b>{sp.text}</b> : sp.text}
                </span>
              ))}
            </text>
          ))
        )}
      </box>

      {/* Optional scrolled-up pill */}
      {linesBelow > 0 ? (
        <box
          height={1}
          flexShrink={0}
          paddingLeft={1}
          backgroundColor={T.pane}
          onMouseDown={() => setPinnedTopLine(null)}
        >
          <text fg={T.focus}>↓ {linesBelow} more lines · End for live</text>
        </box>
      ) : null}

      {/* Optional permission review bar or status line */}
      {pendingInteraction ? (
        <box
          height={1}
          flexShrink={0}
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={openReview}
        >
          <text fg={T.warn}>
            {truncateToWidth(`▲ awaiting permission: ${pendingInteraction.title}`, Math.max(14, innerW - 14))}
          </text>
          <text fg={T.focus}>
            <b>/review · Review</b>
          </text>
        </box>
      ) : statusMsg ? (
        <box height={1} flexShrink={0} paddingLeft={1} paddingRight={1} backgroundColor={T.paper}>
          <text fg={T.muted}>{truncateToWidth(statusMsg, innerW)}</text>
        </box>
      ) : null}

      {/* Direct private session composer (never mirrors to Board; text-only) */}
      <box
        height={3}
        flexShrink={0}
        width={columns}
        backgroundColor={T.elevated}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
      >
        <text fg={T.dim}>{truncateToWidth(placeholder, innerW)}</text>
        <ComposerTextarea
          value={draft}
          onChange={setDraft}
          focused={!reviewReq && !guardOpen}
          height={2}
          placeholder=""
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.elevated}
          textareaRef={textareaRef}
        />
      </box>

      {/* Footer hints (advertises /control Take control + /interrupt + /review + Ctrl+\ back) */}
      <box height={1} flexShrink={0} width={columns} backgroundColor={T.pane} paddingLeft={1}>
        <text fg={T.muted}>
          {truncateToWidth(
            `Enter send  /control take control  /interrupt stop${pendingInteraction ? "  /review permission" : ""}  PgUp/Dn scroll  Ctrl+\\ back`,
            innerW,
          )}
        </text>
      </box>

      {/* Inline Review permission dialog (spec §3.7; review 454) */}
      {reviewReq ? (
        <RequestReviewDialog
          request={reviewReq}
          stillPending={pendingInteraction?.id === reviewReq.interaction.id}
          liveSession={session}
          columns={columns}
          rows={rows}
          onRespond={async (choice) => {
            const res = await client.call<{ ok?: boolean }>("session.respondInteraction", {
              sessionId: reviewReq.sessionId,
              interactionId: reviewReq.interaction.id,
              optionId: choice.optionId,
              decision: choice.decision,
              comment: choice.comment,
              answers: choice.answers,
            });
            setReviewReq(null);
            if (!res?.ok) {
              setStatusMsg("Already answered or expired elsewhere.");
              return;
            }
            setStatusMsg(
              reviewReq.interaction.kind === "question"
                ? "Answer sent."
                : choice.decision === "deny"
                  ? "Denied command."
                  : "Authorized command.",
            );
          }}
          onLeavePending={() => setReviewReq(null)}
        />
      ) : null}

      {/* 3-choice Take control guard when agent is mid-turn in protocol mode (review 454) */}
      {guardOpen && session ? (
        <ModalOverlay
          title={`Take control of ${session.name}`}
          width={Math.min(62, Math.max(44, columns - 4))}
          tone="warn"
        >
          <box flexDirection="column" gap={1}>
            <text fg={T.ink}>
              <b>{session.name}</b> is mid-turn. Hand your keyboard to its native CLI?
            </text>
            <box flexDirection="row" gap={1}>
              {["Wait then attach", "Interrupt & attach", "Stay watching"].map((lbl, idx) => (
                <box
                  key={lbl}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={guardIdx === idx ? T.focus : T.selection}
                  onMouseDown={() => {
                    setGuardOpen(false);
                    if (idx === 0) onTakeControl?.(session, { allowInterrupt: false });
                    else if (idx === 1) onTakeControl?.(session, { allowInterrupt: true });
                  }}
                >
                  <text fg={guardIdx === idx ? T.paper : T.ink}>{lbl}</text>
                </box>
              ))}
            </box>
            <KeyHints
              width={Math.min(58, Math.max(40, columns - 8))}
              hints={[
                { key: "←/→", label: "choose" },
                { key: "Enter", label: "confirm" },
                { key: "Esc", label: "cancel" },
              ]}
            />
          </box>
        </ModalOverlay>
      ) : null}
    </box>
  );
}
