import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHq2Home } from "../../shared/paths.js";
import { emptyReadState, parseReadState, type ReadState } from "./nav-model.js";

/**
 * Where the human's read marks live. They are client-local (like `tui.json`): which replies this person has seen
 * on this machine is not the daemon's business, and keeping it here means reading never needs a daemon restart.
 */
export interface ReadStateStore {
  load(): ReadState;
  save(state: ReadState): void;
}

export function getReadStatePath(home: string = getHq2Home()): string {
  return join(home, "tui-read-state.json");
}

/** In-memory store: the default, and what tests use. Nothing outlives the screen. */
export function createMemoryReadStateStore(initial?: ReadState): ReadStateStore {
  let current = initial ?? null;
  return {
    load: () => current ?? (current = emptyReadState(new Date().toISOString())),
    save: (state) => {
      current = state;
    },
  };
}

/**
 * File-backed store. A missing or damaged file yields a fresh state whose baseline is now, so nothing that already
 * exists is shown as new. Writes go through a temporary file so a crash cannot leave half a file.
 */
export function createFileReadStateStore(path: string = getReadStatePath()): ReadStateStore {
  return {
    load: () => {
      const nowIso = new Date().toISOString();
      try {
        if (!existsSync(path)) return emptyReadState(nowIso);
        return parseReadState(JSON.parse(readFileSync(path, "utf8")), nowIso);
      } catch {
        return emptyReadState(nowIso);
      }
    },
    save: (state) => {
      try {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
        renameSync(tmp, path);
      } catch {
        // Losing a read mark is harmless; never let it break the screen.
      }
    },
  };
}
