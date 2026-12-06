import type { TextareaRenderable } from "@opentui/core";
import { useMemo, type MutableRefObject } from "react";
import type {
  AgentSession,
  PendingInteraction,
  SessionTranscriptSnapshot,
} from "../../shared/protocol.js";
import { buildConversationRenderLines } from "../ConversationView.js";
import { statusGlyph, T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { formatHumanStatus, type ComposerAudiencePreview } from "./model.js";
import { PromptBox } from "./PromptBox.js";

export interface AgentSessionPaneProps {
  width: number;
  height: number;
  session: AgentSession;
  returnLabel: string;
  previewBadge?: boolean;
  transcript: SessionTranscriptSnapshot | null;
  focusedRegion: "main" | "composer" | "other";
  draft: string;
  audience: ComposerAudiencePreview;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  onDraftChange: (next: string) => void;
  onFocusComposer: () => void;
  onBack: () => void;
  onInterrupt: () => void;
  onTakeControl: () => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
}

/**
 * Tier 2 Agent Session in `Watching` state (spec §3.10):
 * - Quiet tool one-liners + streaming output (reuses ConversationView line builder).
 * - Message box sends strictly to session input (NEVER quoted or mirrored to Board).
 * - Explicit `Interrupt` and `Take control` actions in the 1-line header.
 */
export function AgentSessionPane(props: AgentSessionPaneProps) {
  const { width, height, session, returnLabel, previewBadge, transcript, focusedRegion } = props;
  const innerW = Math.max(24, width - 4);
  const g = statusGlyph(session.status);

  const lines = useMemo(() => {
    if (!transcript) return [];
    return buildConversationRenderLines(transcript, Math.max(20, innerW), { verbose: false });
  }, [transcript, innerW]);

  const meta = `${formatHumanStatus(session.status)} · ${session.model ?? session.harness} · ${session.host}`;
  const livePending = session.pendingInteraction ?? transcript?.pendingInteraction ?? null;

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      {/* Slim 1-line header */}
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text onMouseDown={props.onBack}>
          <span fg={T.muted}>Esc ‹ {returnLabel}  ·  </span>
          <span fg={g.color}>{g.glyph} </span>
          <span fg={T.ink}>
            <b>{session.name}</b>
          </span>
          {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
          <span fg={T.muted}>  {truncateToWidth(meta, Math.max(12, Math.floor(innerW * 0.42)))}</span>
        </text>
        <box flexDirection="row" gap={2}>
          {session.status === "working" ? (
            <text fg={T.muted} onMouseDown={props.onInterrupt}>
              ^K interrupt
            </text>
          ) : null}
          <text fg={T.dim} onMouseDown={props.onTakeControl}>
            <span fg={T.muted}>/control</span> Take control
          </text>
        </box>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Pending permission/question banner inside Watching view */}
      {livePending ? (
        <box
          height={1}
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={() => props.onReviewPermission(session.id, livePending)}
        >
          <text fg={T.warn}>
            {livePending.kind === "question" ? "▲ awaiting your answer: " : "▲ awaiting permission: "}
            {truncateToWidth(livePending.title, Math.max(16, innerW - 28))}
          </text>
          <text fg={props.focusedRegion === "main" ? T.focus : T.dim}>
            <b>
              {livePending.kind === "question"
                ? props.focusedRegion === "main"
                  ? "↵ Answer"
                  : "/review · Shift+Tab → ↵ Answer"
                : props.focusedRegion === "main"
                  ? "↵ Review"
                  : "/review · Shift+Tab → ↵ Review"}
            </b>
          </text>
        </box>
      ) : null}

      {/* Streaming transcript body */}
      <scrollbox flexGrow={1} flexShrink={1} flexBasis={0} width={width} backgroundColor={T.paper} paddingTop={1} paddingLeft={2} paddingRight={2}>
        {lines.length === 0 ? (
          <text fg={T.muted}>
            Watching {session.name}. Send a direct private instruction below, or press Take control for the native CLI.
          </text>
        ) : (
          <box flexDirection="column" paddingBottom={1}>
            {lines.map((line) => (
              <text key={line.key} bg={line.bg ?? T.paper}>
                {line.spans.map((sp, sIdx) => (
                  <span key={sIdx} fg={sp.fg ?? T.dim} bg={sp.bg}>
                    {sp.bold ? <b>{sp.text}</b> : sp.text}
                  </span>
                ))}
              </text>
            ))}
          </box>
        )}
      </scrollbox>

      {/* Direct private session composer */}
      <PromptBox
        width={width}
        value={props.draft}
        onChange={props.onDraftChange}
        focused={focusedRegion === "composer"}
        audience={props.audience}
        sending={props.sending}
        textareaRef={props.textareaRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
}
