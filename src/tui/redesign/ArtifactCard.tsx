import { memo, useMemo } from "react";
import {
  deriveArtifactCardActions,
  type ArtifactCardAction,
  type ArtifactSummary,
} from "../../shared/artifacts.js";
import { T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { formatSpecTimestamp } from "./model.js";

export interface ArtifactCardProps {
  artifact: ArtifactSummary;
  /** Display name of who published it. */
  author: string;
  innerW: number;
  /** Index of the lit action, or -1 when none is lit. The card's own actions come first, then `trailing`. */
  activeIndex: number;
  /** One more thing to open after the card's own actions (a conversation uses it for "Thread (N)"). */
  trailing?: { label: string; onOpen: () => void } | null;
  /** Keys shown under the actions while one is lit, e.g. "←/→ choose  ↵ open". */
  chooseHint: string;
  openHint: string;
  ground?: string;
  /** Stable node id for the card; its actions row gets `${id}-actions`, so either can be found and scrolled to. */
  id?: string;
  onOpenAction: (action: ArtifactCardAction) => void;
}

/**
 * An artifact as it appears in a conversation or on a thread's first post: what it is, who published it, its
 * parts, and one word per way of opening it (Walkthrough, Diff, Read, Preview). The lit action sits on the neutral
 * selection surface behind a focus-coloured ▸ marker and is named in words underneath; every action can also be
 * clicked.
 */
export const ArtifactCard = memo(function ArtifactCard(props: ArtifactCardProps) {
  const { artifact, author, innerW, activeIndex, trailing, chooseHint, openHint } = props;
  const ground = props.ground ?? T.elevated;
  const cardActions = useMemo(() => deriveArtifactCardActions(artifact), [artifact]);
  const compactActions = innerW < 92;
  const totalActions = cardActions.length + (trailing ? 1 : 0);
  const activeActionIdx = activeIndex >= 0 && totalActions > 0 ? Math.min(activeIndex, totalActions - 1) : -1;
  const selectedAction =
    activeActionIdx >= 0 && activeActionIdx < cardActions.length ? cardActions[activeActionIdx] : undefined;

  return (
    <box
      id={props.id}
      flexDirection="column"
      width={Math.max(20, innerW - 2)}
      marginTop={1}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={ground}
    >
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none">
          <span fg={T.focus}>▎ </span>
          <span fg={T.focus}>
            <b>{artifact.latestRevisionRef}</b>
          </span>
          <span fg={T.ink}>
            <b>  {truncateToWidth(artifact.title, Math.max(12, innerW - 30))}</b>
          </span>
        </text>
        <text fg={T.muted} wrapMode="none">
          {author} · {formatSpecTimestamp(artifact.updatedAt)}
        </text>
      </box>
      <box paddingLeft={2}>
        <text fg={T.dim}>{truncateToWidth(artifact.summary, Math.max(16, innerW - 6))}</text>
      </box>
      <box height={1} paddingLeft={2} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted} wrapMode="none">
          {truncateToWidth(artifact.parts.map((p) => p.name).join(" · "), Math.max(12, innerW - 24))}
        </text>
        <text fg={T.muted} wrapMode="none">
          {artifact.annotationCount} {artifact.annotationCount === 1 ? "annotation" : "annotations"}
        </text>
      </box>
      <box
        id={props.id ? `${props.id}-actions` : undefined}
        height={1}
        paddingLeft={2}
        flexDirection="row"
        gap={compactActions ? 1 : 2}
      >
        {cardActions.map((act, aIdx) => {
          const focused = activeActionIdx === aIdx;
          const labelText = !compactActions && act.detail ? `${act.label} · ${act.detail}` : act.label;
          return (
            <text
              key={act.id}
              wrapMode="none"
              fg={focused ? T.ink : T.focus}
              bg={focused ? T.selection : ground}
              onMouseDown={() => props.onOpenAction(act)}
            >
              {focused ? <span fg={T.focus}>{" ▸ "}</span> : null}
              <b>{focused ? `${labelText} ` : labelText}</b>
            </text>
          );
        })}
        {trailing ? (
          <text
            wrapMode="none"
            fg={activeActionIdx === cardActions.length ? T.ink : T.dim}
            bg={activeActionIdx === cardActions.length ? T.selection : ground}
            onMouseDown={trailing.onOpen}
          >
            {activeActionIdx === cardActions.length ? <span fg={T.focus}>{" ▸ "}</span> : null}
            <b>{activeActionIdx === cardActions.length ? `${trailing.label} ` : trailing.label}</b>
          </text>
        ) : null}
      </box>
      {activeActionIdx >= 0 ? (
        <box height={1} paddingLeft={2}>
          <text fg={T.muted} wrapMode="none">
            {truncateToWidth(
              `${compactActions && selectedAction?.detail ? `${selectedAction.label}: ${selectedAction.detail}  ` : ""}${totalActions > 1 ? chooseHint : openHint}`,
              Math.max(16, innerW - 6),
            )}
          </text>
        </box>
      ) : null}
    </box>
  );
});
