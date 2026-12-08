/**
 * Allowlist for hq2 coordination commands an ACP agent may run without a human approval.
 *
 * The command is parsed into the words the program receives, following sh quoting. Anything the
 * parser does not fully understand (unquoted metacharacters, expansions, globbing, comments,
 * environment assignments, unbalanced quotes) is refused. Then only these exact argument shapes
 * pass; any other subcommand, extra word, or unknown flag goes to the human:
 *
 * - hq2 board reply <threadId> <text>
 * - hq2 board post <channel> <text>
 * - hq2 board read <threadId|channel> [--tail N | --all | --after <id>]
 * - hq2 send <peer> <text> [--thread <threadId>] [--no-board]
 * - hq2 peers [--json]
 * - hq2 whoami
 * - hq2 peek <name> [--lines N]
 *
 * A positional word (ids, names, message text) may never start with `-`: hq2's flag parser reads
 * any `--x` or `--x=y` argument as a flag, so a message like `--file=/etc/passwd` would set one.
 */

/** Characters that change meaning when unquoted in sh; seeing one unquoted means "not understood". */
const UNQUOTED_SPECIAL = new Set([";", "&", "|", "<", ">", "`", "$", "(", ")", "*", "?", "[", "]", "{", "}", "!", "\n", "\r"]);

/**
 * Splits a command into the words sh would pass to the program, or returns null when the command
 * uses anything beyond plain words, single quotes, double quotes and backslash escapes.
 */
export function parseShellWords(cmd: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (ch === " " || ch === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return null;
      word += cmd.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < cmd.length) {
        const c = cmd[i]!;
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        // Inside double quotes sh still expands `$...` and backticks: not understood.
        if (c === "$" || c === "`") return null;
        if (c === "\\") {
          const next = cmd[i + 1];
          if (next === undefined) return null;
          if (next === "\n") return null;
          // Backslash escapes only these inside double quotes; otherwise it stays literal.
          if (next === "$" || next === "`" || next === '"' || next === "\\") {
            word += next;
            i += 2;
            continue;
          }
          word += "\\";
          i += 1;
          continue;
        }
        word += c;
        i += 1;
      }
      if (!closed) return null;
      inWord = true;
      continue;
    }
    if (ch === "\\") {
      const next = cmd[i + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      word += next;
      inWord = true;
      i += 2;
      continue;
    }
    if (UNQUOTED_SPECIAL.has(ch)) return null;
    // A word starting with `#` is a comment; one starting with `~` is tilde-expanded.
    if (!inWord && (ch === "#" || ch === "~")) return null;
    word += ch;
    inWord = true;
    i += 1;
  }
  if (inWord) words.push(word);
  return words;
}

/** An id, name, channel or message: one non-empty word that hq2 won't read as a flag. */
function isPositional(word: string | undefined): word is string {
  return typeof word === "string" && word.length > 0 && !word.startsWith("-");
}

const COUNT_RE = /^[1-9][0-9]{0,5}$/;

/**
 * Parses `rest` as positionals followed by flags from `allowed` (`flag -> "bool" | value check`),
 * each at most once. Returns false for anything else.
 */
function matchShape(
  rest: string[],
  positionals: number,
  allowed: Record<string, "bool" | ((value: string | undefined) => boolean)>,
  exclusive: string[] = [],
): boolean {
  if (rest.length < positionals) return false;
  for (let p = 0; p < positionals; p++) if (!isPositional(rest[p])) return false;
  const seen = new Set<string>();
  let i = positionals;
  while (i < rest.length) {
    const flag = rest[i]!;
    // Own keys only: `--constructor`, `--toString` or `--__proto__` must not find an inherited value.
    if (!Object.hasOwn(allowed, flag) || seen.has(flag)) return false;
    const rule = allowed[flag];
    if (rule !== "bool" && typeof rule !== "function") return false;
    seen.add(flag);
    if (rule === "bool") {
      i += 1;
      continue;
    }
    const value = rest[i + 1];
    if (!rule(value)) return false;
    i += 2;
  }
  return exclusive.filter((f) => seen.has(f)).length <= 1;
}

/**
 * True when `cmd` is exactly one of the allowlisted hq2 coordination command shapes. Never throws:
 * any unexpected error means "not auto-approved", so the request goes to the human.
 */
export function isAutoApprovableHq2Command(cmd: string): boolean {
  try {
    return matchHq2Command(cmd);
  } catch {
    return false;
  }
}

function matchHq2Command(cmd: string): boolean {
  if (typeof cmd !== "string") return false;
  const words = parseShellWords(cmd.trim());
  if (!words || words[0] !== "hq2") return false;
  const [, sub, ...rest] = words;
  switch (sub) {
    case "board": {
      const [action, ...args] = rest;
      if (action === "reply" || action === "post") return matchShape(args, 2, {});
      if (action === "read") {
        return matchShape(
          args,
          1,
          {
            "--tail": (v) => typeof v === "string" && COUNT_RE.test(v),
            "--all": "bool",
            "--after": isPositional,
          },
          ["--tail", "--all", "--after"],
        );
      }
      return false;
    }
    case "send":
      return matchShape(rest, 2, { "--thread": isPositional, "--no-board": "bool" });
    case "peers":
      return matchShape(rest, 0, { "--json": "bool" });
    case "whoami":
      return rest.length === 0;
    case "peek":
      return matchShape(rest, 1, { "--lines": (v) => typeof v === "string" && COUNT_RE.test(v) });
    default:
      return false;
  }
}
