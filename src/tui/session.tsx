import { createCliRenderer, type CliRenderer, type PasteEvent } from "@opentui/core";
import { createRoot, usePaste, useTerminalDimensions } from "@opentui/react";
import { Component, createContext, useContext, useMemo, type ReactNode } from "react";
import { appendLog, getTuiLogPath } from "../shared/logger.js";
import {
  decodePasteEventText,
  readSystemClipboard,
  writeSystemClipboard,
} from "./clipboard.js";
import { setReducedMotion } from "./animations.js";
import { loadTuiPrefs, type ResolvedTuiPrefs } from "./prefs.js";
import { applyTheme, T } from "./tokens.js";

export type Mounted = {
  waitUntilExit(): Promise<void>;
  unmount(): void;
};

export type AppSession = {
  exit(): void;
  suspendTerminal(run: () => void | Promise<void>): Promise<void>;
  interrupted(): boolean;
  copyText(text: string): boolean;
  pasteText(): string | null;
  /** Mouse tracking is enabled (client-local `mouse` pref, default on; disable via Settings or `HQ2_MOUSE=0`). */
  readonly mouse: boolean;
};

const ENDING: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

type Crash = { write(text: string): void; exit(code: number): void };

/**
 * Formats console arguments for the TUI log file. Never throws: circular objects (e.g. React's
 * `{ errorBoundary: <instance> }` error info) are serialised with `[Circular]` markers, and anything
 * `JSON.stringify` still rejects (BigInt, throwing getters…) falls back to `String(arg)`.
 */
export function formatLogArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (a instanceof Error) return a.stack ?? a.message;
      if (typeof a === "string") return a;
      try {
        const seen = new WeakSet<object>();
        const out = JSON.stringify(a, (_key, value: unknown) => {
          if (typeof value === "object" && value !== null) {
            if (seen.has(value)) return "[Circular]";
            seen.add(value);
          }
          return value;
        });
        return out ?? String(a);
      } catch {
        try {
          return String(a);
        } catch {
          return "[unprintable]";
        }
      }
    })
    .join(" ");
}

const SessionContext = createContext<AppSession | undefined>(undefined);

class Fault extends Component<{ caught(error: unknown): void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(error: unknown): void {
    this.props.caught(error);
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

const caughtByFault = (info: unknown): boolean =>
  typeof info === "object" &&
  info !== null &&
  (info as { errorBoundary?: unknown }).errorBoundary instanceof Fault;

export async function mount(
  node: ReactNode,
  o: {
    exitOnCtrlC?: boolean;
    renderer?: () => Promise<CliRenderer>;
    crash?: Crash;
    clipboard?: {
      write?: (text: string) => boolean;
      read?: () => string | null;
    };
    /**
     * Client-local TUI prefs. Defaults to `loadTuiPrefs()` (`<hq2 home>/tui.json` + env) for a real
     * terminal; with an injected renderer (tests) nothing is read from disk and the global
     * theme / motion state is left untouched unless prefs are passed explicitly.
     */
    prefs?: Partial<ResolvedTuiPrefs>;
  } = {},
): Promise<Mounted> {
  if (o.renderer === undefined && process.stdout.isTTY !== true) {
    throw new Error("hq2 TUI requires a terminal on stdout");
  }
  const prefs: Partial<ResolvedTuiPrefs> = o.prefs ?? (o.renderer === undefined ? loadTuiPrefs() : {});
  if (prefs.theme !== undefined) applyTheme(prefs.theme);
  if (prefs.reducedMotion !== undefined) setReducedMotion(prefs.reducedMotion);
  const useMouse = prefs.mouse === true;
  const renderer =
    o.renderer === undefined
      ? await createCliRenderer({
          backgroundColor: T.paper,
          useMouse,
          openConsoleOnError: false,
          consoleMode: "disabled",
          exitOnCtrlC: o.exitOnCtrlC ?? false,
          exitSignals: [],
        })
      : await o.renderer();

  const own = renderer as unknown as {
    handleError?: (error: unknown) => void;
    removeExitListeners?: () => void;
    exitSignals?: NodeJS.Signals[];
  };
  own.removeExitListeners?.();
  if (own.exitSignals !== undefined) own.exitSignals = [];
  renderer.setBackgroundColor(T.paper);
  renderer.consoleMode = "disabled";

  const isRealTty = o.renderer === undefined && process.stdout.isTTY === true;
  const setTabTitle = (title: string) => {
    if (!isRealTty) return;
    process.stdout.write(`\x1b]0;${title}\x07\x1b]1;${title}\x07`);
  };
  setTabTitle("hq2");

  const root = createRoot(renderer);
  const crash = o.crash ?? {
    write: (text: string) => void process.stderr.write(text),
    exit: (code: number) => process.exit(code),
  };

  let unmounted = false;
  const takeDown = () => {
    if (!unmounted) {
      unmounted = true;
      root.unmount();
    }
    if (!renderer.isDestroyed) renderer.destroy();
  };

  const exit = () => queueMicrotask(() => void renderer.idle().then(takeDown));

  let interrupted = false;
  let crashed = false;
  const tuiLog = getTuiLogPath();
  const origError = console.error;
  const origWarn = console.warn;
  const formatArgs = formatLogArgs;

  console.error = (...args: unknown[]) => {
    if (!caughtByFault(args[1])) {
      appendLog(tuiLog, "error", "tui", formatArgs(args));
    }
  };
  console.warn = (...args: unknown[]) => {
    appendLog(tuiLog, "warn", "tui", formatArgs(args));
  };

  const restoreConsole = () => {
    console.error = origError;
    console.warn = origWarn;
  };

  const onCrash = (error: unknown) => {
    if (crashed) return;
    crashed = true;
    interrupted = true;
    appendLog(
      tuiLog,
      "error",
      "tui-crash",
      error instanceof Error ? error.stack ?? error.message : String(error),
    );
    try {
      takeDown();
    } catch {
      // ignore
    }
    void renderer.closed.finally(() => {
      restoreConsole();
      crash.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      crash.exit(1);
    });
  };

  if (own.handleError !== undefined) {
    process.off("uncaughtException", own.handleError);
    process.off("unhandledRejection", own.handleError);
  }
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);

  let signalled: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (signalled !== undefined) return;
    signalled = signal;
    interrupted = true;
    try {
      takeDown();
    } catch {
      // ignore
    }
  };
  for (const signal of ENDING) process.on(signal, onSignal);

  const ended = renderer.closed.then(() => {
    if (!unmounted) {
      unmounted = true;
      root.unmount();
    }
    setTabTitle("");
    restoreConsole();
    process.off("uncaughtException", onCrash);
    process.off("unhandledRejection", onCrash);
    for (const signal of ENDING) process.off(signal, onSignal);
    if (signalled !== undefined) {
      process.kill(process.pid, signalled);
      return new Promise<void>(() => {});
    }
  });

  const app: AppSession = {
    exit,
    mouse: useMouse,
    interrupted: () => interrupted,
    copyText(text: string) {
      if (o.clipboard?.write) return o.clipboard.write(text);
      return writeSystemClipboard(text, (val) => renderer.copyToClipboardOSC52(val));
    },
    pasteText() {
      if (o.clipboard?.read) return o.clipboard.read();
      return readSystemClipboard();
    },
    async suspendTerminal(run) {
      await renderer.suspend();
      try {
        await run();
      } finally {
        await renderer.resume();
        setTabTitle("hq2");
      }
    },
  };

  const caught = (error: unknown) => {
    interrupted = true;
    queueMicrotask(() => onCrash(error));
  };

  root.render(
    <SessionContext.Provider value={app}>
      <Fault caught={caught}>{node}</Fault>
    </SessionContext.Provider>,
  );

  return { waitUntilExit: () => ended, unmount: takeDown };
}

export function useApp(): AppSession {
  const app = useContext(SessionContext);
  if (app === undefined) throw new Error("useApp is used outside mount()");
  return app;
}

export function useWindowSize(): { columns: number; rows: number } {
  const { width, height } = useTerminalDimensions();
  return useMemo(() => ({ columns: width, rows: height }), [width, height]);
}

/**
 * Subscribes to terminal bracketed paste (`Cmd+V` / `Ctrl+Shift+V`) via OpenTUI's `usePaste`
 * and delivers clean decoded UTF-8 text (preserving newlines unless `singleLine: true`).
 */
export function useTextPaste(
  handler: (text: string, event: PasteEvent) => void,
  options?: { singleLine?: boolean; stripChannelChars?: boolean },
): void {
  usePaste((event) => {
    const text = decodePasteEventText(event, options);
    if (!text) return;
    handler(text, event);
  });
}
