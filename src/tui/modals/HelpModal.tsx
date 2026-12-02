import { useKeyboard } from "@opentui/react";
import { T } from "../tokens.js";

export interface HelpModalProps {
  onClose(): void;
}

const SECTIONS: Array<{ title: string; rows: Array<[string, string]> }> = [
  {
    title: "Typing & Global Hotkeys",
    rows: [
      ["→ / ← (Tab)", "Switch Agent List ↔ Conversation (auto-focuses composer)"],
      ["Esc / r / Space", "Enter less Reader (Esc) · Focus message box (r, Space, →)"],
      ["←/→ · Opt+←/→", "Move cursor · Jump word (Alt+b/f) · Opt+Bksp / ^W del word"],
      ["^A/^E · ^U/^K · ^J", "Line start/end (^E at EOL → $EDITOR) · Kill · Newline"],
      ["Cmd+V / ^V · ^Y", "Paste at cursor (multi-line) · Copy latest reply (c/Y = full)"],
      ["a / b / s", "Switch Agents, Board, and hq2 Assistant (in Hotkey mode)"],
      ["n / m / S", "New Team/Agent / Import session / Unified Settings (B/T/P/H)"],
      ["Ctrl+] / ? / q", "Jump to next waiting / Help / Close client (hq2d keeps running)"],
    ],
  },
  {
    title: "Agents View",
    rows: [
      ["↑/↓ (j/k)", "Select team or agent (left pane) / scroll conversation (right)"],
      ["→ / Enter", "Focus Conversation Preview (→) / Full-screen view (Enter)"],
      ["t / Ctrl+\\", "Open native CLI in tmux (guards busy stream) / Detach"],
      ["v / o", "Toggle compact / verbose · Zoom Preview Reader to full-screen"],
      ["/ · @ (in composer)", "Slash commands (/steer, /auto-approve, …) · @file path picker"],
      ["^G · ^C (while busy)", "Steer active turn immediately · Interrupt active turn"],
      ["^P · ^X (queued)", "Pop last queued msg to edit · Clear queued messages"],
      ["1..N / y / a / n", "Answer permission/question card (or type note + Enter)"],
      ["/", "Filter teams and agents (on Agent List)"],
    ],
  },
  {
    title: "Board Navigation (Slack-style)",
    rows: [
      ["Type + Enter", "Post directly to #channel (or reply when Thread is open)"],
      ["↑/↓ (j/k)", "Browse messages (newest at bottom) or channels"],
      ["Enter / → / r", "Open Thread drawer for selected message (auto-collapses sidebar)"],
      ["← / Tab", "Focus Channels sidebar (or close Thread drawer)"],
      ["@ (↑/↓ · Tab)", "Autocomplete @team, @agent, or @all in composer"],
      ["^K / Tab / ^E", "Custom #channel / cycle # (in All) / open $EDITOR · [R] refresh"],
    ],
  },
  {
    title: "Conversation & Thread Reader (less keybindings)",
    rows: [
      ["j / ↓ / Enter / e", "Scroll down 1 line (prefix N: e.g. 10j)"],
      ["k / ↑ / y / ^P", "Scroll up 1 line (prefix N: e.g. 10k)"],
      ["d / u (^D / ^U)", "Scroll down / up half a screen"],
      ["Space / f / b / w", "Scroll down / up a full screen (PgDn / PgUp)"],
      ["g / <  ·  G / >", "Jump to top (or line N) / bottom of view"],
      ["N%", "Jump to N% into conversation or thread (e.g. 50%)"],
      ["/pat · ?pat", "Search forward / backward (!pat negates)"],
      ["n / N · Alt+u", "Next / previous match · Clear search highlight"],
      ["&pat (& Enter)", "Filter to matching lines (!pat negates; clear)"],
      ["F", "Follow mode (tail bottom & auto-scroll new output)"],
      ["r / → · h · q / ←", "Focus composer · Open Help · Exit Reader to List / Feed"],
    ],
  },
];

export function HelpModal(props: HelpModalProps) {
  useKeyboard((key) => {
    if (
      key.name === "escape" ||
      key.name === "return" ||
      key.sequence === "q" ||
      key.sequence === "Q" ||
      key.sequence === "?" ||
      key.sequence === "h"
    ) {
      props.onClose();
    }
  });

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="86%"
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>hq2 Help — Keybindings Summary</b>
        </text>
        <text fg={T.dim}>[Esc / q / ?] close</text>
      </box>

      <box flexDirection="row" gap={2}>
        {/* Left Column: Global + Agents + Board */}
        <box flexDirection="column" width="48%" gap={1}>
          {SECTIONS.slice(0, 3).map((sec) => (
            <box key={sec.title} flexDirection="column">
              <text fg={T.working}>
                <b>{sec.title}</b>
              </text>
              {sec.rows.map(([k, desc]) => (
                <text key={k} fg={T.dim} wrapMode="none" height={1}>
                  <span fg={T.ink}>
                    <b>{k.padEnd(20)}</b>
                  </span>
                  {desc}
                </text>
              ))}
            </box>
          ))}
        </box>

        {/* Right Column: Thread Reader (less) */}
        <box flexDirection="column" flexGrow={1}>
          {SECTIONS.slice(3).map((sec) => (
            <box key={sec.title} flexDirection="column">
              <text fg={T.working}>
                <b>{sec.title}</b>
              </text>
              {sec.rows.map(([k, desc]) => (
                <text key={k} fg={T.dim} wrapMode="none" height={1}>
                  <span fg={T.ink}>
                    <b>{k.padEnd(18)}</b>
                  </span>
                  {desc}
                </text>
              ))}
            </box>
          ))}
        </box>
      </box>
    </box>
  );
}
