import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { Ide2RepoCandidate } from "../../shared/protocol.js";
import { T, truncate } from "../tokens.js";

export interface Ide2RepoPickerModalProps {
  label: string;
  repos: Ide2RepoCandidate[];
  height?: number;
  onOpen(repo: Ide2RepoCandidate, options?: { diff?: boolean }): Promise<void>;
  onOpenMany(repos: Ide2RepoCandidate[]): Promise<void>;
  onClose(): void;
}

export function Ide2RepoPickerModal(props: Ide2RepoPickerModalProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clampedIdx = Math.min(selectedIdx, Math.max(0, props.repos.length - 1));
  const selected = props.repos[clampedIdx];
  const dirtyRepos = props.repos.filter((r) => r.dirtyCount > 0);

  const viewport = Math.max(5, Math.min(14, (props.height ?? 24) - 8));
  const scrollOffset =
    props.repos.length <= viewport
      ? 0
      : clampedIdx < viewport - 1
        ? 0
        : Math.min(props.repos.length - viewport, clampedIdx - viewport + 1);
  const visibleRepos = props.repos.slice(scrollOffset, scrollOffset + viewport);

  useKeyboard((key) => {
    if (busy) return;
    if (key.name === "escape" || key.sequence === "q") {
      props.onClose();
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down" || key.sequence === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, props.repos.length - 1), i + 1));
      return;
    }
    if ((key.name === "return" || key.sequence === "d") && selected) {
      const diff = key.sequence === "d";
      setBusy(true);
      setError(null);
      void props
        .onOpen(selected, { diff })
        .then(() => {
          props.onClose();
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        });
      return;
    }
    if (key.sequence === "a" && props.repos.length > 0) {
      const targets = dirtyRepos.length > 0 ? dirtyRepos : props.repos;
      setBusy(true);
      setError(null);
      void props
        .onOpenMany(targets)
        .then(() => {
          props.onClose();
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        });
    }
  });

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="82%"
    >
      <box flexDirection="row" justifyContent="space-between" height={1} marginBottom={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <b>Open in ide2</b> <span fg={T.dim}>· {truncate(props.label, 34)}</span>
        </text>
        <text fg={T.dim} wrapMode="none" height={1}>
          [Enter] open · [d] diff · [a] {dirtyRepos.length > 0 ? `all dirty (${dirtyRepos.length})` : "all"} · [Esc] cancel
        </text>
      </box>

      <box
        flexDirection="column"
        backgroundColor={T.pane}
        border
        borderColor={T.border}
        paddingLeft={1}
        paddingRight={1}
      >
        {visibleRepos.map((repo, i) => {
          const absIdx = scrollOffset + i;
          const active = absIdx === clampedIdx;
          const hostBadge = repo.host !== "local" ? ` @${repo.host}` : "";
          const branchBadge = repo.branch ? ` (${repo.branch})` : "";
          const dirtyLabel =
            repo.dirtyCount > 0 ? `● ${repo.dirtyCount} modified` : "clean";
          return (
            <box
              key={`${repo.host}:${repo.path}`}
              flexDirection="row"
              justifyContent="space-between"
              backgroundColor={active ? T.selection : T.pane}
              height={1}
              gap={1}
            >
              <text fg={active ? T.ink : T.dim} wrapMode="none" height={1}>
                {active ? "▸ " : "  "}
                <b>{truncate(repo.name, 24)}</b>
                <span fg={T.muted}>
                  {truncate(`${branchBadge}${hostBadge}`, 24)}
                </span>
              </text>
              <text
                fg={repo.dirtyCount > 0 ? T.warn : T.muted}
                wrapMode="none"
                height={1}
              >
                {dirtyLabel} <span fg={T.muted}>· {truncate(repo.path, 34)}</span>
              </text>
            </box>
          );
        })}
      </box>

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between" height={1}>
        <text fg={T.muted} wrapMode="none" height={1}>
          {props.repos.length} git repositories found · sorted by uncommitted changes
        </text>
        {busy ? <text fg={T.warn}>Launching ide2...</text> : null}
      </box>
    </box>
  );
}
