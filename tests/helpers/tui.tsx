import { TextAttributes, type CliRenderer, type OptimizedBuffer, type RGBA } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import type { ReactNode } from "react";
import { afterEach } from "vitest";
import { mount, type Mounted } from "../../src/tui/session.js";
import { T, type Token } from "../../src/tui/tokens.js";

const textOf = (frame: string) =>
  frame
    .split("\n")
    .map((row) => row.trimEnd())
    .join("\n")
    .replace(/\n+$/, "");

const TOKENS = new Map<string, Token>(
  Object.entries(T).map(([token, hex]) => [hex.toLowerCase(), token as Token]),
);

const tokenOf = (colour: RGBA): Token | undefined => {
  const [r, g, b, a] = colour.toInts();
  if (a === 0) return undefined;
  return TOKENS.get(`#${[r, g, b].map((v) => v!.toString(16).padStart(2, "0")).join("")}`);
};

const live = new Set<Mounted>();
const terminals = new Set<CliRenderer>();

afterEach(async () => {
  for (const app of live) {
    app.unmount();
    await app.waitUntilExit();
  }
  live.clear();
  for (const renderer of terminals) {
    if (!renderer.isDestroyed) renderer.destroy();
    await renderer.closed;
  }
  terminals.clear();
});

const decoder = new TextDecoder();

type Parser = { deadlineNs: bigint | null; flushTimeout(nowMs: number): void };
type WithParser = { stdinParser: Parser | null; drainStdinParser(): void };

function flushPending(renderer: unknown): void {
  const r = renderer as WithParser;
  const parser = r.stdinParser;
  if (!parser || typeof parser.flushTimeout !== "function") return;
  if (parser.deadlineNs === null) return;
  parser.flushTimeout(Number(parser.deadlineNs) / 1e6);
  r.drainStdinParser();
}

export interface RenderedTui {
  lastFrame(): string;
  frames: string[];
  stdin: { write(bytes: string): void };
  paste(text: string): void;
  spans(): { text: string; fg?: Token; bg?: Token; bold: boolean }[][];
  settle(): Promise<void>;
  suspended(): boolean;
  unmount(): Promise<void>;
}

export async function renderTui(
  node: ReactNode,
  size: {
    columns?: number;
    rows?: number;
    clipboard?: { write?: (text: string) => boolean; read?: () => string | null };
  } = { columns: 110, rows: 32 },
): Promise<RenderedTui> {
  const setup = await createTestRenderer({
    width: size.columns ?? 110,
    height: size.rows ?? 32,
    exitOnCtrlC: false,
  });
  terminals.add(setup.renderer);
  const frames: string[] = [];
  setup.renderer.addPostProcessFn((buffer: OptimizedBuffer) => {
    const frame = textOf(decoder.decode(buffer.getRealCharBytes(true)));
    if (frames.at(-1) !== frame) frames.push(frame);
  });

  let suspended = false;
  setup.renderer.suspend = async () => void (suspended = true);
  setup.renderer.resume = async () => void (suspended = false);

  const settle = async () => {
    await new Promise((r) => setTimeout(r, 15));
    if (!setup.renderer.isDestroyed) await setup.flush();
    await new Promise((r) => setTimeout(r, 15));
    if (!setup.renderer.isDestroyed) await setup.flush();
  };

  const mounted = await mount(node, {
    renderer: async () => setup.renderer,
    clipboard: size.clipboard,
  });
  live.add(mounted);
  await settle();

  return {
    lastFrame: () => {
      if (setup.renderer.isDestroyed) return frames.at(-1) ?? "";
      return textOf(setup.captureCharFrame());
    },
    frames,
    stdin: {
      write(bytes: string) {
        if (setup.renderer.isDestroyed) return;
        setup.renderer.stdin.emit("data", Buffer.from(bytes));
        flushPending(setup.renderer);
      },
    },
    paste(text: string) {
      if (setup.renderer.isDestroyed) return;
      setup.renderer.stdin.emit("data", Buffer.from(`\x1b[200~${text}\x1b[201~`));
      flushPending(setup.renderer);
    },
    spans: () =>
      setup.captureSpans().lines.map((line) =>
        line.spans.map((span) => ({
          text: span.text,
          fg: tokenOf(span.fg),
          bg: tokenOf(span.bg),
          bold: (span.attributes & TextAttributes.BOLD) !== 0,
        })),
      ),
    settle,
    suspended: () => suspended,
    async unmount() {
      live.delete(mounted);
      mounted.unmount();
      await mounted.waitUntilExit();
    },
  };
}
