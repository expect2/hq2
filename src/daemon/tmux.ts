import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { getHq2Paths, getTmuxSocketName } from "../shared/paths.js";

const execFileAsync = promisify(execFile);

export interface TmuxSessionInfo {
  name: string;
  attachedClients: number;
  panePid?: number;
  paneDead: boolean;
  paneDeadStatus?: number;
}

export interface TmuxControllerOptions {
  socketName?: string;
  tmuxBin?: string;
  hq2Home?: string;
  hq2CliCommand?: string;
}

/**
 * Isolated `tmux -L hq2 -f ~/.hq2/tmux.conf` controller.
 * - Never touches the user's default tmux server or `~/.tmux.conf`.
 * - Disables `Ctrl+B` prefix so every harness receives `Ctrl+B` untouched.
 * - Binds `Ctrl+\` to detach cleanly back to `hq2`, and `Ctrl+]` to jump to the next waiting agent.
 * - Uses `attach-session -d` for multi-terminal hand-over (clean native dimensions).
 */
export class TmuxController {
  readonly socketName: string;
  readonly tmuxBin: string;
  readonly configPath: string;
  readonly hq2CliCommand: string;
  private configWritten = false;

  constructor(options?: TmuxControllerOptions) {
    this.socketName = options?.socketName ?? getTmuxSocketName();
    this.tmuxBin = options?.tmuxBin ?? "tmux";
    this.configPath = getHq2Paths(options?.hq2Home).tmuxConfPath;
    this.hq2CliCommand = options?.hq2CliCommand?.trim() || "hq2";
  }

  ensureConfig(): string {
    if (this.configWritten && existsSync(this.configPath)) {
      return this.configPath;
    }
    mkdirSync(dirname(this.configPath), { recursive: true });
    const conf = [
      "# Managed by hq2 — isolated tmux server configuration",
      'set -g default-terminal "tmux-256color"',
      'set -as terminal-overrides ",*:Tc"',
      "set -g history-limit 50000",
      "set -g mouse on",
      "set -sg escape-time 0",
      "set -g focus-events on",
      "set -g remain-on-exit off",
      "set -g allow-rename off",
      "set -g automatic-rename off",
      "set -g set-titles on",
      'set -g set-titles-string "hq2 · #{@hq2_label}"',
      "",
      "# Never hijack Ctrl+B from coding harnesses",
      "unbind-key C-b",
      "set -g prefix None",
      "",
      "# Step out cleanly back to hq2 with Shift+Left, Ctrl+\\, or Ctrl+/",
      "bind-key -n S-Left detach-client",
      "bind-key -n 'C-\\' detach-client",
      "bind-key -n C-_ detach-client",
      "",
      "# Jump to next agent needing attention with Ctrl+]",
      `bind-key -n C-] run-shell -b "${this.hq2CliCommand.replace(/"/g, '\\"')} internal next-waiting >/dev/null 2>&1 || true"`,
      "",
      "# Minimal pure-black 1-line top status bar (shown only while attached)",
      "set -g status on",
      "set -g status-position top",
      'set -g status-style "bg=#121216,fg=#7e7e8a"',
      "set -g status-left-length 120",
      "set -g status-right-length 80",
      'set -g status-left " #[fg=#4ade80]● #[fg=#ededf0,bold]#{@hq2_label} #[fg=#7e7e8a]· #{@hq2_meta} "',
      'set -g status-right " #[fg=#facc15]#{@hq2_waiting}#[fg=#52525c]Shift+← / Ctrl+\\ back to hq2 · Ctrl+] next waiting "',
      'set -g window-status-format ""',
      'set -g window-status-current-format ""',
      "",
    ].join("\n");
    writeFileSync(this.configPath, conf, "utf8");
    this.configWritten = true;
    return this.configPath;
  }

  async run(args: string[], options?: { ignoreError?: boolean }): Promise<string> {
    const fullArgs = ["-L", this.socketName, ...args];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LANG: process.env.LANG || "en_US.UTF-8",
    };
    try {
      const { stdout } = await execFileAsync(this.tmuxBin, fullArgs, {
        maxBuffer: 16 * 1024 * 1024,
        env,
      });
      return stdout;
    } catch (err) {
      if (options?.ignoreError) return "";
      const e = err as { stderr?: string; message?: string; code?: string | number };
      const rawStderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
      const error = new Error(
        `tmux ${fullArgs.join(" ")} failed: ${(rawStderr || e.message || String(err)).trim()}`,
      ) as Error & { tmuxStderr?: string; tmuxCode?: string | number };
      if (rawStderr) error.tmuxStderr = rawStderr;
      if (e.code !== undefined) error.tmuxCode = e.code;
      throw error;
    }
  }

  async createSession(params: {
    name: string;
    cwd: string;
    command: string;
    env?: Record<string, string>;
    label?: string;
    meta?: string;
    cols?: number;
    rows?: number;
  }): Promise<void> {
    const conf = this.ensureConfig();
    const args: string[] = [
      "-f",
      conf,
      "new-session",
      "-d",
      "-s",
      params.name,
      "-c",
      params.cwd,
      "-x",
      String(params.cols ?? 120),
      "-y",
      String(params.rows ?? 38),
    ];

    if (params.env) {
      for (const [k, v] of Object.entries(params.env)) {
        if (v !== undefined) {
          args.push("-e", `${k}=${v}`);
        }
      }
    }

    args.push(params.command);
    await this.run(args);
    await this.run(["source-file", conf], { ignoreError: true });

    if (params.label) {
      await this.setSessionOption(params.name, "@hq2_label", params.label);
    }
    if (params.meta) {
      await this.setSessionOption(params.name, "@hq2_meta", params.meta);
    }
  }

  async setSessionOption(sessionName: string, option: string, value: string): Promise<void> {
    await this.run(["set-option", "-t", sessionName, option, value], { ignoreError: true });
  }

  async setSessionEnv(sessionName: string, key: string, value: string): Promise<void> {
    await this.run(["set-environment", "-t", sessionName, key, value], { ignoreError: true });
  }

  async setWaitingBanner(waitingCount: number): Promise<void> {
    const text = waitingCount > 0 ? `⚠ ${waitingCount} waiting · ` : "";
    await this.run(["set-option", "-g", "@hq2_waiting", text], { ignoreError: true });
  }

  async listSessions(): Promise<TmuxSessionInfo[]> {
    // Use printable ASCII `|` delimiter: under C locale (e.g. macOS launchd without LANG),
    // tmux sanitizes control characters like `\t` in `-F` into `_`.
    const format =
      "#{session_name}|#{session_attached}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}";
    const out = await this.run(["list-sessions", "-F", format], { ignoreError: true });
    if (!out.trim()) return [];
    const results: TmuxSessionInfo[] = [];
    for (const line of out.trim().split(/\r?\n/)) {
      const [name, attached, pid, dead, deadStatus] = line.split("|");
      if (!name) continue;
      results.push({
        name,
        attachedClients: Number.parseInt(attached ?? "0", 10) || 0,
        panePid: pid ? Number.parseInt(pid, 10) || undefined : undefined,
        paneDead: dead === "1",
        paneDeadStatus:
          deadStatus !== undefined && deadStatus !== ""
            ? Number.parseInt(deadStatus, 10)
            : undefined,
      });
    }
    return results;
  }

  async hasSession(name: string): Promise<boolean> {
    try {
      await this.run(["has-session", "-t", name]);
      return true;
    } catch {
      return false;
    }
  }

  async attachedClientCount(name: string): Promise<number> {
    const out = await this.run(
      ["display-message", "-p", "-t", name, "#{session_attached}"],
      { ignoreError: true },
    );
    return Number.parseInt(out.trim(), 10) || 0;
  }

  async getPaneCurrentPath(name: string): Promise<string | null> {
    const out = await this.run(
      ["display-message", "-p", "-t", name, "#{pane_current_path}"],
      { ignoreError: true },
    );
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Captures the live terminal screen with ANSI color sequences preserved (`-e -p`).
   */
  async capturePane(name: string, options?: { lines?: number; ansi?: boolean }): Promise<string> {
    const args = ["capture-pane", "-p", "-t", name];
    if (options?.ansi !== false) args.push("-e");
    if (options?.lines && options.lines > 0) {
      args.push("-S", `-${options.lines}`);
    }
    return await this.run(args, { ignoreError: true });
  }

  /**
   * Sends literal text into the target pane, optionally followed by Enter.
   * Waits briefly between typing text and pressing Enter so Ink (Claude Code) and
   * Ratatui (Codex CLI) finish their paste-burst window and treat Enter as Submit
   * instead of a pasted newline.
   */
  async sendText(
    name: string,
    text: string,
    pressEnter = true,
    options?: { enterDelayMs?: number },
  ): Promise<void> {
    if (text.length > 0) {
      try {
        await this.run(["send-keys", "-t", name, "-l", text]);
      } catch (err) {
        if (err && typeof err === "object") {
          (err as { tmuxSendStage?: "literal" | "enter" }).tmuxSendStage = "literal";
        }
        throw err;
      }
    }
    if (pressEnter) {
      const delayMs = options?.enterDelayMs ?? (text.length > 1 ? 250 : 0);
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      try {
        await this.run(["send-keys", "-t", name, "Enter"]);
      } catch (err) {
        if (err && typeof err === "object") {
          (err as { tmuxSendStage?: "literal" | "enter" }).tmuxSendStage = "enter";
        }
        throw err;
      }
    }
  }

  /**
   * Sends a single tmux key name (e.g. "Escape", "Enter", "C-c", "y", "1", "a", "n").
   */
  async sendKey(name: string, key: string): Promise<void> {
    await this.run(["send-keys", "-t", name, key]);
  }

  async killSession(name: string): Promise<void> {
    await this.run(["kill-session", "-t", name], { ignoreError: true });
  }

  async killServer(): Promise<void> {
    await this.run(["kill-server"], { ignoreError: true });
  }

  async switchClient(sessionName: string): Promise<void> {
    await this.run(["switch-client", "-t", sessionName], { ignoreError: true });
  }

  /**
   * Builds spawn arguments for attaching to a session with `-d` hand-over
   * (detaching any older client attached to the exact same session cleanly back to hq2).
   */
  buildAttachArgs(sessionName: string): string[] {
    return ["-L", this.socketName, "attach-session", "-d", "-t", sessionName];
  }

  /**
   * Opens a dedicated tmux session for watching a team's agents side by side (spec §3.9).
   * - Each pane runs `hq2 watch <sessionId>` (never attaches to an agent's own PTY).
   * - Enables tmux's `Ctrl+B` prefix + built-in layout menu strictly on this Panes session,
   *   keeping `prefix None` untouched for single-agent harness attach sessions.
   */
  async openPanesSession(options: {
    sessionName: string;
    teamTitle: string;
    panes: Array<{ label: string; command: string; sessionId?: string; host?: string }>;
    savedLayout?: string;
    cols?: number;
    rows?: number;
  }): Promise<void> {
    if (options.panes.length === 0) {
      throw new Error("At least one agent pane is required.");
    }
    const configPath = this.ensureConfig();
    await this.killSession(options.sessionName);

    const first = options.panes[0]!;
    const createArgs = [
      "-f",
      configPath,
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-s",
      options.sessionName,
      "-n",
      "panes",
      "-x",
      String(Math.max(80, options.cols ?? 120)),
      "-y",
      String(Math.max(24, options.rows ?? 32)),
      first.command,
    ];
    try {
      const firstPaneId = (await this.run(createArgs)).trim();
      // Ensure hq2's config (including `Ctrl+\` detach binding) is active even on a fresh tmux server!
      await this.run(["source-file", configPath], { ignoreError: true });
      if (firstPaneId && first.sessionId) {
        await this.run(["set-option", "-p", "-t", firstPaneId, "@hq2_pane_session", first.sessionId], {
          ignoreError: true,
        });
        await this.run(
          ["set-option", "-p", "-t", firstPaneId, "@hq2_pane_host", first.host ?? "local"],
          { ignoreError: true },
        );
      }

      for (let i = 1; i < options.panes.length; i++) {
        const pane = options.panes[i]!;
        const paneId = (
          await this.run([
            "split-window",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            options.sessionName,
            pane.command,
          ])
        ).trim();
        if (paneId && pane.sessionId) {
          await this.run(["set-option", "-p", "-t", paneId, "@hq2_pane_session", pane.sessionId], {
            ignoreError: true,
          });
          await this.run(
            ["set-option", "-p", "-t", paneId, "@hq2_pane_host", pane.host ?? "local"],
            { ignoreError: true },
          );
        }
        // Re-tile after EVERY split so 6+ panes NEVER fail with "no space for new pane" at 80x24 or 120x32!
        await this.run(["select-layout", "-t", options.sessionName, "tiled"], {
          ignoreError: true,
        });
      }
    } catch (err) {
      // Remove any partial panes session on failure so no orphan watchers are left behind
      await this.killSession(options.sessionName).catch(() => {});
      throw err;
    }

    // Session-scoped tmux prefix + built-in layout menu (never re-enables prefix on agent harnesses!)
    await this.run(["set-option", "-t", options.sessionName, "prefix", "C-b"], { ignoreError: true });
    await this.run(
      [
        "set-option",
        "-t",
        options.sessionName,
        "status-left",
        ` #[fg=#6c92ff,bold]‹ ${options.teamTitle} · Panes #[fg=#7e7e8a](${options.panes.length}) `,
      ],
      { ignoreError: true },
    );
    await this.run(
      [
        "set-option",
        "-t",
        options.sessionName,
        "status-right",
        " #[fg=#90909c]Ctrl+B m layout · Ctrl+B z zoom · Ctrl+\\ back to hq2 ",
      ],
      { ignoreError: true },
    );
    await this.run(
      [
        "bind-key",
        "-T",
        "prefix",
        "m",
        "display-menu",
        "-T",
        "Panes layout",
        "Columns",
        "c",
        "select-layout even-horizontal",
        "Rows",
        "r",
        "select-layout even-vertical",
        "Grid",
        "g",
        "select-layout tiled",
        "Main + stack",
        "s",
        "select-layout main-vertical",
        "Zoom pane",
        "z",
        "resize-pane -Z",
        "Swap next",
        "n",
        "swap-pane -D",
      ],
      { ignoreError: true },
    );

    if (options.savedLayout) {
      try {
        await this.run(["select-layout", "-t", options.sessionName, options.savedLayout]);
      } catch {
        const fallback = options.panes.length === 2 ? "even-horizontal" : "tiled";
        await this.run(["select-layout", "-t", options.sessionName, fallback], { ignoreError: true });
      }
    } else {
      const initial = options.panes.length === 2 ? "even-horizontal" : "tiled";
      await this.run(["select-layout", "-t", options.sessionName, initial], { ignoreError: true });
    }
  }

  async capturePanesState(
    sessionName: string,
  ): Promise<{ layout?: string; panes: Array<{ sessionId: string; host: string }> }> {
    const layoutOut = await this.run(
      ["display-message", "-p", "-t", sessionName, "#{window_layout}"],
      { ignoreError: true },
    );
    const panesOut = await this.run(
      [
        "list-panes",
        "-t",
        sessionName,
        "-F",
        "#{pane_index}\t#{@hq2_pane_session}\t#{@hq2_pane_host}",
      ],
      { ignoreError: true },
    );
    const panes: Array<{ sessionId: string; host: string }> = [];
    for (const line of panesOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      const sessionId = parts[1]?.trim();
      const host = parts[2]?.trim() || "local";
      if (sessionId) {
        panes.push({ sessionId, host });
      }
    }
    const layout = layoutOut.trim() || undefined;
    return { layout, panes };
  }

  async capturePanesLayout(sessionName: string): Promise<string | undefined> {
    const state = await this.capturePanesState(sessionName);
    return state.layout;
  }

  async closePanesSession(sessionName: string): Promise<void> {
    await this.killSession(sessionName);
  }
}

export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

export function formatShellCommand(argv: string[]): string {
  return argv.map(shellQuote).join(" ");
}
