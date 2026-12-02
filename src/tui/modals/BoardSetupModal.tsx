import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { basename } from "node:path";
import { useEffect, useMemo, useRef, useState } from "react";
import { sanitizeSlug } from "../../shared/callsigns.js";
import type { BoardAuthStatus, ConfigureBoardParams } from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";

export interface BoardSetupModalProps {
  cwd: string;
  initialStatus?: BoardAuthStatus;
  embedded?: boolean;
  active?: boolean;
  loadStatus(): Promise<BoardAuthStatus>;
  onRunVercelLogin(): Promise<void>;
  onConfigure(params: ConfigureBoardParams): Promise<BoardAuthStatus>;
  onClose(): void;
}

export function BoardSetupModal(props: BoardSetupModalProps) {
  const app = useApp();
  const suggestedBoardName = useMemo(() => {
    const slug = sanitizeSlug(basename(props.cwd));
    return slug && slug !== "users" && slug !== "home" ? slug : "hq2";
  }, [props.cwd]);

  const [status, setStatus] = useState<BoardAuthStatus | undefined>(props.initialStatus);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState(props.initialStatus?.scope ?? "");
  const [boardName, setBoardName] = useState(props.initialStatus?.boardName ?? "");
  const [boardUrl, setBoardUrl] = useState(props.initialStatus?.boardUrl ?? "");
  const [createNewBoard, setCreateNewBoard] = useState(false);
  const [saveTarget, setSaveTarget] = useState<"global" | "repo">("global");
  const [focused, setFocused] = useState(0); // 0: scope, 1: boardName, 2: boardUrl, 3: action, 4: saveTarget
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scopeInputRef = useRef<InputRenderable | null>(null);
  const boardNameInputRef = useRef<InputRenderable | null>(null);
  const boardUrlInputRef = useRef<InputRenderable | null>(null);

  const getLiveScope = () =>
    scopeInputRef.current && !scopeInputRef.current.isDestroyed && scopeInputRef.current.focused
      ? scopeInputRef.current.value
      : scope;
  const getLiveBoardName = () =>
    boardNameInputRef.current && !boardNameInputRef.current.isDestroyed && boardNameInputRef.current.focused
      ? boardNameInputRef.current.value
      : boardName;
  const getLiveBoardUrl = () =>
    boardUrlInputRef.current && !boardUrlInputRef.current.isDestroyed && boardUrlInputRef.current.focused
      ? boardUrlInputRef.current.value
      : boardUrl;

  const refresh = () => {
    setLoading(true);
    void props
      .loadStatus()
      .then((next) => {
        setStatus(next);
        if (!scope && next.scope) setScope(next.scope);
        else if (!scope && next.availableTeams[0]) setScope(next.availableTeams[0].slug);
        if (next.boardName) setBoardName(next.boardName);
        if (next.boardUrl) setBoardUrl(next.boardUrl);
        setLoading(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
  };

  useEffect(() => {
    refresh();
  }, []);

  const teams = status?.availableTeams ?? [];

  const submit = async (overrides?: { name?: string; ensure?: boolean }) => {
    if (busy) return;
    const effectiveScope = getLiveScope().trim() || teams[0]?.slug || undefined;
    const effectiveEnsure = overrides?.ensure ?? createNewBoard;
    const effectiveName = (overrides?.name ?? getLiveBoardName()).trim() || (effectiveEnsure ? suggestedBoardName : undefined);
    const effectiveUrl = getLiveBoardUrl().trim() || undefined;

    if (!effectiveUrl && !effectiveName && !effectiveScope) {
      setError("Enter a Vercel team scope, a board name, or a custom Board URL.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await props.onConfigure({
        scope: effectiveScope,
        name: effectiveName,
        url: effectiveUrl,
        ensure: effectiveEnsure,
        saveTarget,
        repoRoot: props.cwd,
      });
      props.onClose();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (!effectiveEnsure && effectiveName && /no board|not found/i.test(rawMsg)) {
        setError(`${rawMsg} — press [Ctrl+N] to create "${effectiveName}" automatically.`);
      } else {
        setError(rawMsg);
      }
      setBusy(false);
    }
  };

  const applyPaste = (raw: string) => {
    if (props.active === false) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (focused === 0) {
      if (!insertTextAtCursor(scopeInputRef.current, clean)) setScope((s) => `${s}${clean}`);
    } else if (focused === 1) {
      if (!insertTextAtCursor(boardNameInputRef.current, clean)) setBoardName((s) => `${s}${clean}`);
    } else if (focused === 2) {
      if (!insertTextAtCursor(boardUrlInputRef.current, clean)) setBoardUrl((s) => `${s}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (
      scopeInputRef.current?.focused ||
      boardNameInputRef.current?.focused ||
      boardUrlInputRef.current?.focused
    ) {
      return;
    }
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (props.active === false) return;
    if (key.ctrl && key.name === "v") {
      key.preventDefault();
      const clip = app.pasteText();
      if (clip) applyPaste(clip);
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.sequence === "L" && !busy && focused >= 3) {
      key.preventDefault();
      setError(null);
      void app
        .suspendTerminal(() => props.onRunVercelLogin())
        .then(() => refresh())
        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      return;
    }
    if (key.ctrl && key.name === "n" && !busy) {
      key.preventDefault();
      const targetName = getLiveBoardName().trim() || suggestedBoardName;
      setBoardName(targetName);
      setCreateNewBoard(true);
      void submit({ name: targetName, ensure: true });
      return;
    }
    if (key.name === "up") {
      key.preventDefault();
      setFocused((f) => (f + 4) % 5);
      return;
    }
    if (key.name === "down" || key.name === "tab") {
      key.preventDefault();
      setFocused((f) => (f + 1) % 5);
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      if (focused === 4 || key.ctrl) {
        void submit();
      } else {
        setFocused((f) => (f + 1) % 5);
      }
      return;
    }

    if (focused === 0) {
      if ((key.name === "left" || key.name === "right") && !key.meta && !key.ctrl && !key.super && teams.length > 0) {
        key.preventDefault();
        const curIdx = teams.findIndex((t) => t.slug === getLiveScope());
        const delta = key.name === "right" ? 1 : -1;
        const nextIdx = (curIdx + delta + teams.length) % teams.length;
        setScope(teams[nextIdx]!.slug);
      } else if (!scopeInputRef.current?.focused) {
        if (key.name === "backspace") setScope((s) => s.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setScope((s) => `${s}${key.sequence}`);
        }
      }
    } else if (focused === 1) {
      if (!boardNameInputRef.current?.focused) {
        if (key.name === "backspace") setBoardName((s) => s.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setBoardName((s) => `${s}${key.sequence}`);
        }
      }
    } else if (focused === 2) {
      if (!boardUrlInputRef.current?.focused) {
        if (key.name === "backspace") setBoardUrl((s) => s.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setBoardUrl((s) => `${s}${key.sequence}`);
        }
      }
    } else if (focused === 3) {
      if (key.name === "left" || key.name === "right" || key.name === "space") {
        setCreateNewBoard((v) => {
          const next = !v;
          if (next && !boardName.trim()) {
            setBoardName(suggestedBoardName);
          }
          return next;
        });
      }
    } else if (focused === 4) {
      if (key.name === "left" || key.name === "right" || key.name === "space") {
        setSaveTarget((t) => (t === "global" ? "repo" : "global"));
      }
    }
  });

  const authTone =
    status?.state === "ready"
      ? T.working
      : status?.state === "missing_cli" || status?.state === "error"
        ? T.danger
        : T.warn;

  const authSummary = loading
    ? "Checking Vercel authentication..."
    : status?.state === "missing_cli"
      ? "✗ Vercel CLI not found — install with: npm i -g vercel"
      : status?.state === "unauthenticated"
        ? "⚠ Not logged in to Vercel — press [L] to run vercel login"
        : status?.state === "ready"
          ? `● Connected${status.vercelUser ? ` as ${status.vercelUser}` : ""}${status.boardName ? ` → ${status.scope ? `${status.scope}/` : ""}${status.boardName}` : ""}`
          : `◐ Logged in${status?.vercelUser ? ` as ${status.vercelUser}` : ""} — no board configured yet`;

  const showAutoCreateSuggestion = status?.state === "unconfigured";

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      {...(props.embedded
        ? { flexGrow: 1 }
        : { border: true, borderColor: T.border, padding: 1, width: "82%" })}
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>Connect Vercel Board</b>
        </text>
        <text fg={T.dim}>[Ctrl+N] create new · [L] login · [Esc] close</text>
      </box>

      <box marginBottom={1}>
        <text fg={T.muted}>
          Agents coordinate on Vercel Board. Connect an existing board below, or create a new one automatically.
        </text>
      </box>

      <box marginBottom={1}>
        <text fg={authTone}>{authSummary}</text>
      </box>

      {showAutoCreateSuggestion ? (
        <box
          marginBottom={1}
          paddingLeft={1}
          paddingRight={1}
          border
          borderColor={T.working}
        >
          <text fg={T.working}>
            <b>Quick start:</b> [Ctrl+N] creates & connects{" "}
            {scope ? `"${scope}/${boardName.trim() || suggestedBoardName}"` : `"${boardName.trim() || suggestedBoardName}"`}{" "}
            automatically.
          </text>
        </box>
      ) : null}

      <box flexDirection="row" backgroundColor={focused === 0 ? T.selection : T.elevated} paddingLeft={1} height={1}>
        <text fg={focused === 0 ? T.ink : T.dim} width={25} height={1} wrapMode="none">
          {focused === 0 ? "▸ " : "  "}Vercel Team (--scope):
        </text>
        <SingleLineInput
          value={scope}
          onChange={setScope}
          focused={props.active !== false && focused === 0}
          placeholder={teams.length > 0 ? "(type or ←/→)" : "(optional team slug)"}
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.selection}
          inputRef={scopeInputRef}
        />
      </box>
      <box flexDirection="row" backgroundColor={focused === 1 ? T.selection : T.elevated} paddingLeft={1} height={1}>
        <text fg={focused === 1 ? T.ink : T.dim} width={25} height={1} wrapMode="none">
          {focused === 1 ? "▸ " : "  "}Board Name (--name):
        </text>
        <SingleLineInput
          value={boardName}
          onChange={setBoardName}
          focused={props.active !== false && focused === 1}
          placeholder={
            createNewBoard
              ? `(will create "${suggestedBoardName}")`
              : "(blank = team default, or existing board name)"
          }
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.selection}
          inputRef={boardNameInputRef}
        />
      </box>
      <box flexDirection="row" backgroundColor={focused === 2 ? T.selection : T.elevated} paddingLeft={1} height={1}>
        <text fg={focused === 2 ? T.ink : T.dim} width={25} height={1} wrapMode="none">
          {focused === 2 ? "▸ " : "  "}Board URL (optional):
        </text>
        <SingleLineInput
          value={boardUrl}
          onChange={setBoardUrl}
          focused={props.active !== false && focused === 2}
          placeholder="(leave blank for hosted Vercel Board)"
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.selection}
          inputRef={boardUrlInputRef}
        />
      </box>
      <box backgroundColor={focused === 3 ? T.selection : T.elevated} paddingLeft={1}>
        <text fg={focused === 3 ? T.ink : T.dim}>
          {focused === 3 ? "▸ " : "  "}Action:               ◀{" "}
          {createNewBoard ? "Create new board automatically (--ensure)" : "Connect to existing board"} ▶
        </text>
      </box>
      <box backgroundColor={focused === 4 ? T.selection : T.elevated} paddingLeft={1}>
        <text fg={focused === 4 ? T.ink : T.dim}>
          {focused === 4 ? "▸ " : "  "}Save Config To:       ◀{" "}
          {saveTarget === "global" ? "Global (~/.hq2/config.json)" : "Repo (.hq2/config.json)"} ▶
        </text>
      </box>

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted}>↑/↓ move · ←/→ toggle · Ctrl+N create new · [L] login · Enter save</text>
        <text fg={busy ? T.warn : T.working}>
          {busy ? "Verifying..." : createNewBoard ? "[Enter] Create & Connect" : "[Enter] Connect Board"}
        </text>
      </box>
    </box>
  );
}
