import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import type {
  AgentSession,
  ConversationItem,
  SessionTranscriptSnapshot,
  ToolCategory,
  ToolDiffLine,
  ToolDiffPreview,
} from "../shared/protocol.js";

import { readClaudeTranscriptModel } from "./harnesses/claude.js";

const MAX_TAIL_BYTES = 512 * 1024;
const MAX_OUTPUT_PREVIEW_LINES = 24;
const MAX_DIFF_PREVIEW_LINES = 24;

export function classifyToolCategory(rawName: string): { displayName: string; category: ToolCategory } {
  const clean = rawName.trim();
  const lower = clean.toLowerCase();

  if (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "read_notebook" ||
    lower === "hashline_read" ||
    lower === "notebookread"
  ) {
    return { displayName: "Read", category: "read" };
  }
  if (
    lower === "edit" ||
    lower === "edit_file" ||
    lower === "multiedit" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "search_replace" ||
    lower === "hashline_edit" ||
    lower === "apply_patch" ||
    lower === "file_change" ||
    lower === "notebookedit"
  ) {
    return { displayName: "Edit", category: "edit" };
  }
  if (lower === "write" || lower === "write_file" || lower === "write_to_file") {
    return { displayName: "Write", category: "write" };
  }
  if (
    lower === "bash" ||
    lower === "run_command" ||
    lower === "run_terminal_command" ||
    lower === "exec_command" ||
    lower === "command_execution" ||
    lower === "shell" ||
    lower === "shell_command"
  ) {
    return { displayName: "Bash", category: "bash" };
  }
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "grep_search" ||
    lower === "hashline_grep" ||
    lower === "find_by_name" ||
    lower === "list_dir" ||
    lower === "ls" ||
    lower === "search"
  ) {
    const nice =
      lower === "glob" || lower === "find_by_name"
        ? "Glob"
        : lower === "list_dir" || lower === "ls"
          ? "List"
          : "Grep";
    return { displayName: nice, category: "search" };
  }
  if (
    lower === "agent" ||
    lower === "task" ||
    lower === "invoke_subagent" ||
    lower === "spawn_agent" ||
    lower === "spawn_subagent" ||
    lower === "send_message"
  ) {
    return { displayName: lower === "send_message" ? "Message" : "Agent", category: "agent" };
  }
  if (
    lower === "websearch" ||
    lower === "webfetch" ||
    lower === "search_web" ||
    lower === "web_search" ||
    lower === "web_fetch" ||
    lower === "read_url_content"
  ) {
    return { displayName: lower.includes("search") ? "WebSearch" : "WebFetch", category: "web" };
  }
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) {
    const parts = clean.split(/__+/);
    const short = parts.length >= 2 ? parts.slice(-1)[0]! : clean;
    return { displayName: short, category: "mcp" };
  }
  // Convert snake_case tool names to crisp TitleCase
  const displayName = clean.includes("_")
    ? clean
        .split("_")
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join("")
    : clean.charAt(0).toUpperCase() + clean.slice(1);
  return { displayName: displayName || "Tool", category: "other" };
}

export function shortenPath(filePath: string, cwd?: string): string {
  const clean = filePath.trim();
  if (!clean) return "";
  if (cwd && clean.startsWith(cwd)) {
    const rel = relative(cwd, clean);
    if (rel && !rel.startsWith("..")) return rel;
  }
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join("/")}`;
}

export function extractToolTarget(
  name: string,
  input: unknown,
  cwd?: string,
): string | undefined {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    // Codex apply_patch input often starts with `*** Update File: path`
    const patchFile = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)/i.exec(trimmed);
    if (patchFile?.[1]) return shortenPath(patchFile[1].trim(), cwd);
    return truncateSingleLine(trimmed, 88);
  }
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;

  for (const key of ["file_path", "path", "Path", "TargetFile", "AbsolutePath"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      const short = shortenPath(v, cwd);
      const start = obj.StartLine ?? obj.offset;
      const end = obj.EndLine;
      if (typeof start === "number" && typeof end === "number") {
        return `${short}:${start}-${end}`;
      }
      return short;
    }
  }
  for (const key of ["command", "CommandLine", "cmd"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      return truncateSingleLine(v, 96);
    }
  }
  for (const key of ["pattern", "Query", "query", "SearchPath", "url", "Url", "Role", "description", "Prompt"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      return truncateSingleLine(v, 88);
    }
  }
  // Claude Task/Agent subagent
  if (name.toLowerCase() === "agent" || name.toLowerCase() === "task") {
    const desc = obj.description ?? obj.prompt;
    if (typeof desc === "string" && desc.trim()) {
      return truncateSingleLine(desc, 80);
    }
  }
  return undefined;
}

export function buildDiffPreviewFromInput(input: unknown): ToolDiffPreview | undefined {
  if (typeof input === "string") {
    // Parse unified / apply_patch style diff string
    const rawLines = input.replace(/\r\n/g, "\n").split("\n");
    const diffLines: ToolDiffLine[] = [];
    let added = 0;
    let removed = 0;
    for (const line of rawLines) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("***") || line.startsWith("@@")) {
        continue;
      }
      if (line.startsWith("+")) {
        added += 1;
        if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
          diffLines.push({ kind: "add", text: line.slice(1) });
        }
      } else if (line.startsWith("-")) {
        removed += 1;
        if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
          diffLines.push({ kind: "del", text: line.slice(1) });
        }
      }
    }
    if (added > 0 || removed > 0) {
      return { added, removed, lines: diffLines };
    }
    return undefined;
  }
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;

  const oldStr =
    typeof obj.old_string === "string"
      ? obj.old_string
      : typeof obj.Target === "string"
        ? obj.Target
        : typeof obj.TargetContent === "string"
          ? obj.TargetContent
          : undefined;
  const newStr =
    typeof obj.new_string === "string"
      ? obj.new_string
      : typeof obj.Replacement === "string"
        ? obj.Replacement
        : typeof obj.ReplacementContent === "string"
          ? obj.ReplacementContent
          : undefined;

  if (oldStr !== undefined && newStr !== undefined) {
    const oldLines = oldStr ? oldStr.replace(/\r\n/g, "\n").split("\n") : [];
    const newLines = newStr ? newStr.replace(/\r\n/g, "\n").split("\n") : [];
    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    const lines: ToolDiffLine[] = [];
    let removed = 0;
    let added = 0;
    for (const l of oldLines) {
      if (!newSet.has(l)) {
        removed += 1;
        if (lines.length < MAX_DIFF_PREVIEW_LINES) {
          lines.push({ kind: "del", text: l });
        }
      }
    }
    for (const l of newLines) {
      if (!oldSet.has(l)) {
        added += 1;
        if (lines.length < MAX_DIFF_PREVIEW_LINES) {
          lines.push({ kind: "add", text: l });
        }
      }
    }
    if (added === 0 && removed === 0) {
      removed = oldLines.length;
      added = newLines.length;
    }
    return { added, removed, lines };
  }

  // Write tool (`content` / `Content` / `CodeContent`)
  const writeContent =
    typeof obj.content === "string"
      ? obj.content
      : typeof obj.Content === "string"
        ? obj.Content
        : typeof obj.CodeContent === "string"
          ? obj.CodeContent
          : undefined;
  if (writeContent !== undefined) {
    const wLines = writeContent.replace(/\r\n/g, "\n").split("\n");
    return {
      added: wLines.length,
      removed: 0,
      lines: wLines.slice(0, 6).map((l) => ({ kind: "add" as const, text: l })),
    };
  }
  return undefined;
}

export function extractOutputLines(
  raw: unknown,
  options?: { category?: ToolCategory },
): { outputLines: string[]; totalOutputLines: number; exitCode?: number } {
  let text = "";
  let exitCode: number | undefined;

  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const b of raw) {
      if (typeof b === "string") parts.push(b);
      else if (b && typeof b === "object") {
        const rec = b as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
      }
    }
    text = parts.join("\n");
  } else if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.exit_code === "number") exitCode = rec.exit_code;
    if (typeof rec.exitCode === "number") exitCode = rec.exitCode;
    if (typeof rec.output === "string") text = rec.output;
    else if (typeof rec.stdout === "string") text = rec.stdout;
    else if (typeof rec.content === "string") text = rec.content;
    else if (typeof rec.text === "string") text = rec.text;
    else if (typeof rec.error === "string") text = rec.error;
  }

  // Strip ANSI escape sequences and Claude system reminder wrappers
  const cleaned = text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

  if (!cleaned) {
    return { outputLines: [], totalOutputLines: 0, exitCode };
  }

  // Parse Codex / Bash exit code prefix if present (`Process exited with code 1`)
  if (exitCode === undefined) {
    const exitMatch = /(?:exited with code|Exit code:?)\s+(\d+)/i.exec(cleaned);
    if (exitMatch?.[1]) {
      exitCode = Number.parseInt(exitMatch[1], 10);
    }
  }

  const allLines = cleaned
    .split("\n")
    .map((l) => l.replace(/\t/g, "  ").trimEnd())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1));

  const totalOutputLines = allLines.length;
  // For Read tool, summarize line count cleanly like Claude Code (`Read N lines`)
  if (options?.category === "read" && totalOutputLines > 4) {
    return {
      outputLines: [`Read ${totalOutputLines} lines`],
      totalOutputLines,
      exitCode,
    };
  }

  return {
    outputLines: allLines.slice(0, MAX_OUTPUT_PREVIEW_LINES),
    totalOutputLines,
    exitCode,
  };
}

export function truncateSingleLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

function readTailLines(filePath: string, maxBytes = MAX_TAIL_BYTES): string[] {
  const stat = statSync(filePath);
  if (stat.size <= maxBytes) {
    return readFileSync(filePath, "utf8").split(/\r?\n/);
  }
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    // Drop potentially truncated first line
    lines.shift();
    return lines;
  } finally {
    closeSync(fd);
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function findClaudeTranscriptFile(sessionId: string, cwd: string | undefined, homeDir: string): string | null {
  const projectsDir = join(homeDir, ".claude", "projects");
  if (!existsSync(projectsDir)) return null;
  const targetFile = `${sessionId}.jsonl`;

  if (cwd) {
    const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
    const direct = join(projectsDir, encoded, targetFile);
    if (existsSync(direct)) return direct;
  }

  for (const proj of safeReaddir(projectsDir)) {
    const candidate = join(projectsDir, proj, targetFile);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findCodexTranscriptFile(sessionId: string, homeDir: string): string | null {
  const sessionsRoot = join(homeDir, ".codex", "sessions");
  if (!existsSync(sessionsRoot)) return null;
  const needle = `${sessionId}.jsonl`;

  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of safeReaddir(dir)) {
      const full = join(dir, entry);
      if (entry.endsWith(needle)) return full;
      try {
        if (statSync(full).isDirectory()) {
          stack.push(full);
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function findAgyTranscriptFile(sessionId: string, homeDir: string): string | null {
  const candidate = join(
    homeDir,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  return existsSync(candidate) ? candidate : null;
}

function isSyntheticUserPrompt(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    /^<(?:local-command-caveat|command-name|command-message|local-command-stdout|system-reminder|environment_context|permissions|collaboration_mode|AGENTS|INSTRUCTIONS|turn_aborted|user_instructions|system)/i.test(
      t,
    ) || t.startsWith("# AGENTS.md")
  );
}

function stripAgyUserWrappers(content: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(content);
  if (match?.[1]) return match[1].trim();
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .trim();
}

export function parseClaudeDiskTranscript(
  lines: string[],
  cwd?: string,
  maxItems = 120,
): { items: ConversationItem[]; model?: string } {
  const items: ConversationItem[] = [];
  const toolsByCallId = new Map<string, Extract<ConversationItem, { kind: "tool" }>>();
  let model: string | undefined;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  let previousRow: Record<string, unknown> | undefined;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    model = readClaudeTranscriptModel(obj, previousRow)?.model ?? model;
    previousRow = obj;
    const type = typeof obj.type === "string" ? obj.type : "";
    const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;

    if (type === "user" && obj.isMeta !== true) {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = msg?.content;

      if (typeof content === "string") {
        const text = content.trim();
        if (text && !isSyntheticUserPrompt(text)) {
          items.push({ id: nextId("u"), kind: "user", text, timestamp });
        }
      } else if (Array.isArray(content)) {
        const userTextParts: string[] = [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string") {
            const t = b.text.trim();
            if (t && !isSyntheticUserPrompt(t)) userTextParts.push(t);
          } else if (b.type === "tool_result") {
            const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
            const isError = b.is_error === true;
            const existing = callId ? toolsByCallId.get(callId) : undefined;
            if (existing) {
              const out = extractOutputLines(b.content, { category: existing.category });
              existing.status = isError || (out.exitCode !== undefined && out.exitCode !== 0) ? "error" : "ok";
              existing.outputLines = out.outputLines;
              existing.totalOutputLines = out.totalOutputLines;
              if (out.exitCode !== undefined) existing.exitCode = out.exitCode;
            }
          }
        }
        if (userTextParts.length > 0) {
          items.push({
            id: nextId("u"),
            kind: "user",
            text: userTextParts.join("\n"),
            timestamp,
          });
        }
      }
      continue;
    }

    if (type === "assistant") {
      const msg = obj.message as {
        model?: string;
        content?: Array<Record<string, unknown>>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      } | undefined;
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          items.push({
            id: nextId("th"),
            kind: "thinking",
            text: b.thinking.trim(),
            timestamp,
          });
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          const prev = items[items.length - 1];
          if (prev?.kind === "assistant") {
            prev.text = `${prev.text}\n${b.text.trim()}`;
          } else {
            items.push({
              id: nextId("a"),
              kind: "assistant",
              text: b.text.trim(),
              timestamp,
            });
          }
        } else if (b.type === "tool_use" && typeof b.name === "string") {
          const callId = typeof b.id === "string" ? b.id : undefined;
          const { displayName, category } = classifyToolCategory(b.name);
          const target = extractToolTarget(b.name, b.input, cwd);
          const diff =
            category === "edit" || category === "write"
              ? buildDiffPreviewFromInput(b.input)
              : undefined;
          const toolItem: Extract<ConversationItem, { kind: "tool" }> = {
            id: nextId("t"),
            kind: "tool",
            callId,
            name: displayName,
            category,
            target,
            status: "ok", // updated to running if still open at end, or error on tool_result
            outputLines: [],
            totalOutputLines: 0,
            diff,
            timestamp,
          };
          items.push(toolItem);
          if (callId) toolsByCallId.set(callId, toolItem);
        }
      }
    }
  }

  return {
    items: items.slice(-maxItems),
    model,
  };
}

export function parseCodexDiskTranscript(
  lines: string[],
  cwd?: string,
  maxItems = 120,
): { items: ConversationItem[]; model?: string } {
  const items: ConversationItem[] = [];
  const toolsByCallId = new Map<string, Extract<ConversationItem, { kind: "tool" }>>();
  let model: string | undefined;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    const payload =
      obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : undefined;

    if (type === "turn_context" && payload && typeof payload.model === "string" && payload.model.trim()) {
      model = payload.model.trim();
      continue;
    }

    if (type === "event_msg" && payload) {
      const pType = typeof payload.type === "string" ? payload.type : "";
      if (pType === "user_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text && !isSyntheticUserPrompt(text)) {
          items.push({ id: nextId("u"), kind: "user", text, timestamp });
        }
      } else if (pType === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
        const prev = items[items.length - 1];
        if (prev?.kind === "assistant" && prev.text === payload.message.trim()) continue;
        items.push({ id: nextId("a"), kind: "assistant", text: payload.message.trim(), timestamp });
      } else if (pType === "agent_reasoning" && typeof payload.text === "string" && payload.text.trim()) {
        items.push({ id: nextId("th"), kind: "thinking", text: payload.text.trim(), timestamp });
      }
      continue;
    }

    if (type === "response_item" && payload) {
      const pType = typeof payload.type === "string" ? payload.type : "";

      if (pType === "reasoning") {
        const summary = Array.isArray(payload.summary)
          ? (payload.summary as Array<{ text?: string }>)
              .map((s) => s.text)
              .filter(Boolean)
              .join("\n")
          : typeof payload.text === "string"
            ? payload.text
            : "";
        if (summary.trim()) {
          items.push({ id: nextId("th"), kind: "thinking", text: summary.trim(), timestamp });
        }
      } else if (pType === "message" && payload.role === "assistant" && Array.isArray(payload.content)) {
        const parts = (payload.content as Array<Record<string, unknown>>)
          .filter((c) => typeof c.text === "string")
          .map((c) => (c.text as string).trim())
          .filter(Boolean);
        if (parts.length > 0) {
          const text = parts.join("\n");
          const prev = items[items.length - 1];
          if (!(prev?.kind === "assistant" && prev.text === text)) {
            items.push({ id: nextId("a"), kind: "assistant", text, timestamp });
          }
        }
      } else if (pType === "function_call" || pType === "custom_tool_call") {
        const rawName = typeof payload.name === "string" ? payload.name : "tool";
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
        let parsedInput: unknown = payload.input ?? payload.arguments;
        if (typeof parsedInput === "string" && parsedInput.trim().startsWith("{")) {
          try {
            parsedInput = JSON.parse(parsedInput);
          } catch {
            // keep string
          }
        }
        const { displayName, category } = classifyToolCategory(rawName);
        const target = extractToolTarget(rawName, parsedInput, cwd);
        const diff =
          category === "edit" || category === "write"
            ? buildDiffPreviewFromInput(parsedInput)
            : undefined;
        const toolItem: Extract<ConversationItem, { kind: "tool" }> = {
          id: nextId("t"),
          kind: "tool",
          callId,
          name: displayName,
          category,
          target,
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
          diff,
          timestamp,
        };
        items.push(toolItem);
        if (callId) toolsByCallId.set(callId, toolItem);
      } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : "";
        const existing = callId ? toolsByCallId.get(callId) : undefined;
        if (existing) {
          let rawOutput: unknown = payload.output;
          if (typeof rawOutput === "string" && rawOutput.trim().startsWith("{")) {
            try {
              rawOutput = JSON.parse(rawOutput);
            } catch {
              // keep string
            }
          }
          const out = extractOutputLines(rawOutput, { category: existing.category });
          existing.outputLines = out.outputLines;
          existing.totalOutputLines = out.totalOutputLines;
          if (out.exitCode !== undefined) {
            existing.exitCode = out.exitCode;
            if (out.exitCode !== 0) existing.status = "error";
          }
        }
      }
    }
  }

  return {
    items: items.slice(-maxItems),
    model,
  };
}

export function parseAgyDiskTranscript(
  lines: string[],
  cwd?: string,
  maxItems = 120,
): { items: ConversationItem[]; model?: string } {
  const items: ConversationItem[] = [];
  const pendingTools: Array<Extract<ConversationItem, { kind: "tool" }>> = [];
  let model: string | undefined;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const source = typeof obj.source === "string" ? obj.source : "";
    const timestamp = typeof obj.created_at === "string" ? obj.created_at : undefined;

    if (typeof obj.model === "string" && obj.model.trim()) {
      model = obj.model.trim();
    }

    if (type === "USER_INPUT" || source === "USER_EXPLICIT") {
      const content = typeof obj.content === "string" ? stripAgyUserWrappers(obj.content) : "";
      if (content) {
        items.push({ id: nextId("u"), kind: "user", text: content, timestamp });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      pendingTools.length = 0;
      if (typeof obj.thinking === "string" && obj.thinking.trim()) {
        items.push({ id: nextId("th"), kind: "thinking", text: obj.thinking.trim(), timestamp });
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const call = tc as Record<string, unknown>;
          const rawName = typeof call.name === "string" ? call.name : "tool";
          const args = call.args ?? call.arguments;
          const { displayName, category } = classifyToolCategory(rawName);
          const target = extractToolTarget(rawName, args, cwd);
          const diff =
            category === "edit" || category === "write"
              ? buildDiffPreviewFromInput(args)
              : undefined;
          const toolItem: Extract<ConversationItem, { kind: "tool" }> = {
            id: nextId("t"),
            kind: "tool",
            name: displayName,
            category,
            target,
            status: "ok",
            outputLines: [],
            totalOutputLines: 0,
            diff,
            timestamp,
          };
          items.push(toolItem);
          pendingTools.push(toolItem);
        }
      }
      const replyText =
        typeof obj.content === "string"
          ? obj.content.trim()
          : typeof obj.response === "string"
            ? obj.response.trim()
            : "";
      if (replyText) {
        items.push({ id: nextId("a"), kind: "assistant", text: replyText, timestamp });
      }
      const inTok = typeof obj.input_tokens === "number" ? obj.input_tokens : undefined;
      const outTok = typeof obj.output_tokens === "number" ? obj.output_tokens : undefined;
      if (replyText && (inTok !== undefined || outTok !== undefined)) {
        items.push({
          id: nextId("m"),
          kind: "turn_meta",
          inputTokens: inTok,
          outputTokens: outTok,
          model,
          timestamp,
        });
      }
      continue;
    }

    if (type === "GENERIC" && pendingTools.length > 0) {
      const targetTool = pendingTools.shift()!;
      const statusStr = typeof obj.status === "string" ? obj.status.toUpperCase() : "";
      const out = extractOutputLines(obj.content, { category: targetTool.category });
      targetTool.outputLines = out.outputLines;
      targetTool.totalOutputLines = out.totalOutputLines;
      if (out.exitCode !== undefined) targetTool.exitCode = out.exitCode;
      if (statusStr === "ERROR" || (out.exitCode !== undefined && out.exitCode !== 0)) {
        targetTool.status = "error";
      }
    }
  }

  return {
    items: items.slice(-maxItems),
    model,
  };
}

interface DiskTranscriptCacheEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  items: ConversationItem[];
  model?: string;
}

/**
 * Cached, zero-PTY disk transcript reader across Claude Code, Codex CLI, and Antigravity.
 * Powers the unified Protocol/Conversation View even when a session is running in tmux (`interactive`),
 * was imported from disk, or was restored after a daemon restart.
 */
export class DiskTranscriptReader {
  private readonly cache = new Map<string, DiskTranscriptCacheEntry>();

  constructor(private readonly homeDir = homedir()) {}

  readForSession(
    session: Pick<AgentSession, "id" | "harness" | "harnessSessionId" | "cwd">,
    maxItems = 120,
  ): { items: ConversationItem[]; model?: string } | null {
    if (!session.harnessSessionId) return null;

    let filePath: string | null = null;
    if (session.harness === "claude") {
      filePath = findClaudeTranscriptFile(session.harnessSessionId, session.cwd, this.homeDir);
    } else if (session.harness === "codex") {
      filePath = findCodexTranscriptFile(session.harnessSessionId, this.homeDir);
    } else if (session.harness === "agy") {
      filePath = findAgyTranscriptFile(session.harnessSessionId, this.homeDir);
    }
    if (!filePath) return null;

    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      return null;
    }

    const cacheKey = `${session.id}:${filePath}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return {
        items: cached.items.slice(-maxItems),
        model: cached.model,
      };
    }

    let lines: string[];
    try {
      lines = readTailLines(filePath);
    } catch {
      return null;
    }

    const parsed =
      session.harness === "claude"
        ? parseClaudeDiskTranscript(lines, session.cwd, Math.max(maxItems, 160))
        : session.harness === "codex"
          ? parseCodexDiskTranscript(lines, session.cwd, Math.max(maxItems, 160))
          : parseAgyDiskTranscript(lines, session.cwd, Math.max(maxItems, 160));

    this.cache.set(cacheKey, {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      items: parsed.items,
      model: parsed.model,
    });

    return {
      items: parsed.items.slice(-maxItems),
      model: parsed.model,
    };
  }
}

/**
 * Formats structured `ConversationItem[]` into clean, readable plain text for `hq2 peek`
 * (zero raw PTY escape sequences or tmux chrome).
 */
export function formatTranscriptForPeek(
  snapshot: SessionTranscriptSnapshot,
  maxLines = 80,
): string {
  const out: string[] = [];
  for (const item of snapshot.items) {
    switch (item.kind) {
      case "user":
        out.push(`❯ ${item.text.replace(/\n/g, "\n  ")}`);
        break;
      case "thinking": {
        const firstLine = item.text.split("\n")[0] ?? "";
        out.push(`  ◇ Thought: ${truncateSingleLine(firstLine, 96)}`);
        break;
      }
      case "tool": {
        const glyph =
          item.status === "error"
            ? "✗"
            : item.status === "running"
              ? "◐"
              : item.status === "waiting_permission"
                ? "⚠"
                : "●";
        const arg = item.target ? `(${item.target})` : "";
        out.push(`${glyph} ${item.name}${arg}`);
        if (item.diff) {
          out.push(`  ⎿  +${item.diff.added} -${item.diff.removed} lines`);
        } else if (item.outputLines.length > 0) {
          for (const l of item.outputLines.slice(0, 3)) {
            out.push(`  ⎿  ${truncateSingleLine(l, 100)}`);
          }
          if (item.totalOutputLines > 3) {
            out.push(`     … +${item.totalOutputLines - 3} lines`);
          }
        }
        break;
      }
      case "assistant":
        for (const l of item.text.split("\n")) {
          out.push(l);
        }
        break;
      case "permission":
        out.push(
          `⚠ Permission (${item.status}): ${item.toolName}${item.summary ? ` · ${item.summary}` : ""}`,
        );
        break;
      case "error":
        out.push(`✗ ${item.text}`);
        break;
      case "notice":
        out.push(`· ${item.text}`);
        break;
      case "turn_meta": {
        const parts: string[] = [];
        if (item.durationMs !== undefined) parts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
        if (item.inputTokens !== undefined || item.outputTokens !== undefined) {
          parts.push(`${item.inputTokens ?? 0} in / ${item.outputTokens ?? 0} out`);
        }
        if (parts.length > 0) out.push(`✓ ${parts.join(" · ")}`);
        break;
      }
    }
  }
  if (snapshot.activeAction) {
    out.push(`⠋ ${snapshot.activeAction}…`);
  }
  return out.slice(-maxLines).join("\n");
}
