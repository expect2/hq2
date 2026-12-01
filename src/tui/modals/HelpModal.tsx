import { useKeyboard } from "@opentui/react";
import { T } from "../tokens.js";

export interface HelpModalProps {
  onClose(): void;
}

const SECTIONS: Array<{ title: string; rows: Array<[string, string]> }> = [
  {
    title: "Typing & Global Hotkeys",
    rows: [
      ["Type + Enter", "Message box is always open & focused (empty Enter drills in)"],
      ["Esc / Space", "Toggle Hotkey mode (Esc) / return to Typing (Space, r, p)"],
      ["↑/↓ · ^E · ^J", "Navigate list or scroll · Open $EDITOR · Insert newline"],
      ["Cmd+V / ^V · ^Y", "Paste anywhere (multi-line) · Copy latest reply (Y = full)"],
      ["a / b / s", "Switch Agents, Board, and hq2 Assistant (in Hotkey mode)"],
      ["n / m / S", "New Team/Agent / Import session / Unified Settings (B/T/P/H)"],
      ["Ctrl+] / ? / q", "Jump to next waiting / Help / Close client (hq2d keeps running)"],
    ],
  },
  {
    title: "Agents View",
    rows: [
      ["↑/↓ (j/k)", "Select team or agent"],
      ["Enter", "Open full-screen Conversation view (all sessions)"],
      ["t / Ctrl+\\", "Open native CLI in tmux (guards busy stream) / Detach"],
      ["v", "Toggle compact / verbose tool outputs & thinking"],
      ["Space / p (Team)", "Message agent (or post to Team channel) · Ctrl+E editor"],
      ["+", "Add teammate to selected team (with optional role)"],
      ["c / e (Team)", "Switch team cooperation model / Edit shared context"],
      ["M (then ↑/↓/←/→)", "Move agent between teams or to Standalone"],
      ["x / d / r / i", "Stop / Delete (stopped) / Resume / Open in ide2"],
      ["1 / y / a / n / Esc", "Direct passthrough on permission prompt"],
      ["/", "Filter teams and agents"],
    ],
  },
  {
    title: "Board Navigation (Slack-style)",
    rows: [
      ["Tab / ← / →", "Move focus: Channels ↔ Conversations ↔ Thread"],
      ["↑/↓ (j/k)", "Browse channels or conversations"],
      ["Enter", "Open channel conversations or focus Thread reader"],
      ["r / p / R", "Reply in thread / New channel post / Refresh"],
      ["@ (↑/↓ · Tab)", "Autocomplete @team, @agent, or @all in composer"],
      ["Tab / Ctrl+K / ^E", "In post composer: cycle # / custom # / open $EDITOR"],
    ],
  },
  {
    title: "Thread Reader (less keybindings)",
    rows: [
      ["j / ↓ / Enter / e", "Scroll down 1 line (prefix N: e.g. 10j)"],
      ["k / ↑ / y / ^P", "Scroll up 1 line (prefix N: e.g. 10k)"],
      ["d / u (^D / ^U)", "Scroll down / up half a screen"],
      ["Space / f / b / w", "Scroll down / up a full screen (PgDn / PgUp)"],
      ["g / <  ·  G / >", "Jump to top (or line N) / bottom of thread"],
      ["N%", "Jump to N% into thread (e.g. 50%)"],
      ["/pat · ?pat", "Search forward / backward (!pat negates)"],
      ["n / N · Alt+u", "Next / previous match · Clear search highlight"],
      ["&pat (& Enter)", "Filter to matching lines (!pat negates; clear)"],
      ["F", "Follow mode (tail bottom & auto-scroll new replies)"],
      ["h · q / Esc / ←", "Open Help · Exit Thread reader to Conversations"],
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
