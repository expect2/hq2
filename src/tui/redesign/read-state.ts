import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getHq2Home } from "../../shared/paths.js";
import { emptyReadState, mergeReadStates, parseReadState, type ReadState } from "./nav-model.js";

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
 * exists is shown as new.
 *
 * Several hq2 screens may share the file. Each save therefore runs as one step under a lock file: read what is on
 * disk, merge this screen's changes into it (the later mark per thread; "where was I" only for conversations this
 * screen moved in since its last save), write a temporary file and rename it. A crash cannot leave half a file, and
 * two screens saving at the same moment cannot drop each other's marks.
 */
export function createFileReadStateStore(path: string = getReadStatePath()): ReadStateStore {
  const lockPath = `${path}.lock`;
  /** This screen's "where was I" entries as of its last load or save: what differs from them is its own change. */
  let navAtLastSync: Record<string, string> = {};

  const readDisk = (): ReadState | null => {
    try {
      if (!existsSync(path)) return null;
      return parseReadState(JSON.parse(readFileSync(path, "utf8")), new Date().toISOString());
    } catch {
      return null;
    }
  };

  /** Takes the lock, waiting briefly for another screen; a lock left behind by a dead process is taken over. */
  const withLock = (run: () => void) => {
    let fd: number | null = null;
    const deadline = Date.now() + 400;
    for (;;) {
      try {
        fd = openSync(lockPath, "wx", 0o600);
        break;
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 2_000) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue; // the other screen just released it
        }
        if (Date.now() >= deadline) break; // save without the lock rather than lose the marks
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    try {
      run();
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
      }
    }
  };

  return {
    load: () => {
      const state = readDisk() ?? emptyReadState(new Date().toISOString());
      navAtLastSync = { ...state.lastThreadByConv };
      return state;
    },
    save: (state) => {
      try {
        mkdirSync(dirname(path), { recursive: true });
        const changed = new Set<string>();
        for (const [conv, id] of Object.entries(state.lastThreadByConv)) {
          if (navAtLastSync[conv] !== id) changed.add(conv);
        }
        withLock(() => {
          const onDisk = readDisk();
          const merged = onDisk ? mergeReadStates(onDisk, state, changed) : state;
          const tmp = `${path}.${process.pid}.tmp`;
          writeFileSync(tmp, `${JSON.stringify(merged)}\n`, { mode: 0o600 });
          renameSync(tmp, path);
        });
        navAtLastSync = { ...state.lastThreadByConv };
      } catch {
        // Losing a read mark is harmless; never let it break the screen.
      }
    },
  };
}
