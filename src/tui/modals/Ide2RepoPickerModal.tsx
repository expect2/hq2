import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { Ide2RepoCandidate } from "../../shared/protocol.js";
import { useWindowSize } from "../session.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { Scrollbar } from "../ui/Feedback.js";
import {
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  ListRow,
  Note,
} from "./dialog.js";

export interface Ide2RepoPickerModalProps {
  label: string;
  repos: Ide2RepoCandidate[];
  height?: number;
  onOpen(repo: Ide2RepoCandidate, options?: { diff?: boolean }): Promise<void>;
  onOpenMany(repos: Ide2RepoCandidate[]): Promise<void>;
  onClose(): void;
}

export function Ide2RepoPickerModal(props: Ide2RepoPickerModalProps) {
  const { columns, rows } = useWindowSize();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clampedIdx = Math.min(selectedIdx, Math.max(0, props.repos.length - 1));
  const selected = props.repos[clampedIdx];
  const dirtyRepos = props.repos.filter((r) => r.dirtyCount > 0);

  // Frame (2) + summary note (2) + footer (2) + error (2)
  const availRows = Math.min(props.height ?? rows, rows - 2);
  const viewport = Math.max(3, Math.min(14, availRows - DIALOG_CHROME_ROWS - 4 - (error ? 3 : 0)));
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

  const frameW = dialogWidth(columns, 110, 56);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const rowW = Math.max(20, innerW - 2 - 2);

  return (
    <DialogFrame title={`Open in ide2 · ${truncateToWidth(props.label, 34)}`} width={frameW}>
      <Note
        width={innerW}
        wrap={false}
        text={`${props.repos.length} git repositories found · sorted by uncommitted changes`}
      />
      <box flexDirection="row" gap={1} marginTop={1} flexShrink={0}>
        <box flexDirection="column" flexGrow={1}>
          {visibleRepos.map((repo, i) => {
            const absIdx = scrollOffset + i;
            const active = absIdx === clampedIdx;
            const hostBadge = repo.host !== "local" ? ` @${repo.host}` : "";
            const branchBadge = repo.branch ? ` (${repo.branch})` : "";
            const dirtyLabel = repo.dirtyCount > 0 ? `● ${repo.dirtyCount} modified` : "clean";
            const leftW = Math.min(48, Math.floor(rowW * 0.5));
            const name = truncateToWidth(repo.name, Math.min(24, leftW));
            const badges = truncateToWidth(`${branchBadge}${hostBadge}`, Math.max(0, leftW - displayWidth(name)));
            const pathW = Math.max(0, rowW - leftW - displayWidth(dirtyLabel) - 4);
            return (
              <ListRow key={`${repo.host}:${repo.path}`} selected={active}>
                <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
                  <text wrapMode="none" height={1}>
                    <span fg={active ? T.ink : T.dim}>
                      <b>{name}</b>
                    </span>
                    <span fg={T.muted}>{badges}</span>
                  </text>
                  <text wrapMode="none" height={1}>
                    <span fg={repo.dirtyCount > 0 ? T.warn : T.muted}>{dirtyLabel}</span>
                    {pathW > 4 ? <span fg={T.muted}>{` · ${truncateToWidth(repo.path, pathW - 3)}`}</span> : null}
                  </text>
                </box>
              </ListRow>
            );
          })}
        </box>
        <Scrollbar total={props.repos.length} visible={viewport} offset={scrollOffset} height={visibleRepos.length} />
      </box>

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={busy}
        busyLabel="Launching ide2…"
        hints={[
          { key: "↑↓", label: "select", priority: 1 },
          { key: "↵", label: "open", priority: 5 },
          { key: "d", label: "diff", priority: 4 },
          { key: "a", label: dirtyRepos.length > 0 ? `all dirty (${dirtyRepos.length})` : "all", priority: 3 },
          { key: "esc", label: "cancel", priority: 2 },
        ]}
      />
    </DialogFrame>
  );
}
