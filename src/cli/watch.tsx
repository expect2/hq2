import type { TextareaRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Hq2Client } from "../daemon/client.js";
import type {
  AgentSession,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
} from "../shared/protocol.js";
import { buildConversationRenderLines } from "../tui/ConversationView.js";
import { ComposerTextarea, syncTextareaValue } from "../tui/TextInputBox.js";
import { useApp, useWindowSize } from "../tui/session.js";
import { statusGlyph, T } from "../tui/tokens.js";
import { truncateToWidth } from "../tui/text-wrap.js";

export interface WatchAgentViewProps {
  client: Hq2Client;
  target: string;
  onTakeControl?: (session: AgentSession) => void;
}

/**
 * Compact standalone watching view invoked by `hq2 watch <agent>` inside each tmux
 * pane of `Panes` (spec §3.9–3.10). Never attaches to the agent's own PTY, works
 * identically for local and remote SSH agents, and sends typed input directly to
 * session input (never mirroring to Vercel Board).
 */
export function WatchAgentView({ client, target, onTakeControl }: WatchAgentViewProps) {
  const { columns, rows } = useWindowSize();
  const app = useApp();
  const [snapshot, setSnapshot] = useState<DaemonSnapshot | null>(null);
  const [transcript, setTranscript] = useState<SessionTranscriptSnapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const textareaRef = useRef<TextareaRenderable | null>(null);

  const session = useMemo(() => {
    const list = snapshot?.sessions ?? [];
    const lower = target.toLowerCase();
    return list.find(
      (s) =>
        s.id === target ||
        s.name.toLowerCase() === lower ||
        s.boardProfile?.toLowerCase() === lower,
    );
  }, [snapshot, target]);

  useEffect(() => {
    let alive = true;
    const refreshSnapshot = async () => {
      try {
        const snap = await client.snapshot();
        if (alive) setSnapshot(snap);
      } catch {
        // ignore transient poll error
      }
    };
    void refreshSnapshot();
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
      }
    });
    const timer = setInterval(() => void refreshSnapshot(), 4_000);
    return () => {
      alive = false;
      unsub();
      clearInterval(timer);
    };
  }, [client]);

  useEffect(() => {
    if (!session) return;
    let alive = true;
    const pollTranscript = async () => {
      try {
        const next = await client.call<SessionTranscriptSnapshot>("session.getTranscript", {
          target: session.id,
          maxItems: 120,
        });
        if (alive) setTranscript(next);
      } catch {
        // ignore transient poll error
      }
    };
    void pollTranscript();
    const timer = setInterval(() => void pollTranscript(), 600);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [client, session?.id]);

  const sendDraft = async () => {
    if (!session) return;
    const text = draft.trim();
    if (!text) return;
    if (text === "/interrupt") {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      try {
        await client.call("session.interrupt", { target: session.id });
        setStatusMsg("Interrupt sent.");
      } catch (err) {
        setStatusMsg(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (text === "/control" || text === "/take-control") {
      setDraft("");
      syncTextareaValue(textareaRef.current, "");
      onTakeControl?.(session);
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
          source: { kind: "human", label: "session" },
        },
      });
      setStatusMsg(
        session.status === "working" ? `Queued for ${session.name} (session only)` : null,
      );
    } catch (err) {
      setDraft(text);
      syncTextareaValue(textareaRef.current, text);
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      if (!draft.trim()) {
        app.exit();
      } else {
        setStatusMsg("Clear draft or use Ctrl+\\ to leave panes.");
      }
      key.preventDefault();
      return;
    }
    if (key.name === "pageup") {
      setScrollOffset((o) => o + Math.max(4, Math.floor((rows - 6) / 2)));
      key.preventDefault();
      return;
    }
    if (key.name === "pagedown") {
      setScrollOffset((o) => Math.max(0, o - Math.max(4, Math.floor((rows - 6) / 2))));
      key.preventDefault();
      return;
    }
    if ((key.name === "return" || key.name === "kpenter") && !key.shift && !key.meta) {
      key.preventDefault();
      void sendDraft();
    }
  });

  const innerW = Math.max(24, columns - 2);
  const bodyRows = Math.max(4, rows - 6);
  const renderLines = useMemo(() => {
    if (!transcript) return [];
    return buildConversationRenderLines(transcript, innerW, { verbose: false });
  }, [transcript, innerW]);

  const maxScroll = Math.max(0, renderLines.length - bodyRows);
  const clampedScroll = Math.min(maxScroll, scrollOffset);
  const startIdx = Math.max(0, renderLines.length - bodyRows - clampedScroll);
  const visibleLines = renderLines.slice(startIdx, startIdx + bodyRows);

  const isWorking = session?.status === "working";
  const isWaiting = session?.status === "waiting_for_input";
  const dotColor = isWaiting ? T.warn : isWorking ? T.working : T.muted;
  const headerName = session ? session.name : target;
  const headerMeta = session
    ? `${session.status === "waiting_for_input" ? "awaiting input" : session.status} · ${session.harness} · ${session.host}`
    : "connecting…";
  const placeholder = session
    ? isWorking
      ? `Message ${session.name} (queues until turn ends)`
      : `Message ${session.name} (session only)`
    : "Connecting…";

  return (
    <box flexDirection="column" width={columns} height={rows} backgroundColor={T.paper}>
      {/* Slim 1-line header */}
      <box
        height={1}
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
            <b>{truncateToWidth(headerName, Math.max(10, Math.floor(innerW * 0.4)))}</b>
          </span>
          <span fg={T.muted}>  {truncateToWidth(headerMeta, Math.max(10, Math.floor(innerW * 0.5)))}</span>
        </text>
      </box>

      {/* Hairline */}
      <box height={1} width={columns} backgroundColor={T.paper}>
        <text fg={T.border}>{"─".repeat(columns)}</text>
      </box>

      {/* Stream body */}
      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1} backgroundColor={T.paper}>
        {visibleLines.length === 0 ? (
          <text fg={T.muted}>
            {session ? "No transcript items yet. Send a direct message below." : `Waiting for ${target}…`}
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

      {/* Optional status line */}
      {statusMsg || transcript?.pendingInteraction ? (
        <box height={1} paddingLeft={1} paddingRight={1} backgroundColor={T.paper}>
          <text fg={transcript?.pendingInteraction ? T.warn : T.muted}>
            {truncateToWidth(
              transcript?.pendingInteraction
                ? `▲ awaiting permission: ${transcript.pendingInteraction.title} (Review in hq2)`
                : (statusMsg ?? ""),
              innerW,
            )}
          </text>
        </box>
      ) : null}

      {/* Direct private session composer (never mirrors to Board) */}
      <box
        height={3}
        width={columns}
        backgroundColor={T.elevated}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
      >
        <text fg={T.muted}>{truncateToWidth(placeholder, innerW)}</text>
        <ComposerTextarea
          value={draft}
          onChange={setDraft}
          focused={true}
          height={1}
          placeholder=""
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.elevated}
          textareaRef={textareaRef}
        />
      </box>

      {/* 1-line footer */}
      <box height={1} width={columns} backgroundColor={T.pane} paddingLeft={1}>
        <text>
          <span fg={T.ink}>Enter</span>
          <span fg={T.muted}> send  </span>
          <span fg={T.ink}>PgUp/Dn</span>
          <span fg={T.muted}> scroll  </span>
          <span fg={T.ink}>/interrupt</span>
          <span fg={T.muted}>  </span>
          <span fg={T.ink}>Ctrl+\</span>
          <span fg={T.muted}> back</span>
        </text>
      </box>
    </box>
  );
}
