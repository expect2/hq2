import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform, arch, release } from "node:os";
import { join } from "node:path";
import { sanitizeSlug } from "../shared/callsigns.js";
import { getDaemonLogPath, getTuiLogPath, readRecentLogLines } from "../shared/logger.js";
import { getHq2Paths } from "../shared/paths.js";
import type { HarnessProbeResult } from "../shared/protocol.js";

export const DEFAULT_BUG_REPORT_REPO = "expect2/hq2";

/**
 * Resolves the target GitHub `owner/repo` slug for bug reports:
 * 1. Explicit `configuredRepo` in `~/.hq2/config.json`
 * 2. `bugs.url` / `repository.url` in `hq2`'s `package.json`
 * 3. Fallback `expect2/hq2`
 */
export function resolveBugReportRepo(
  configuredRepo?: string,
  sourceRepoPath?: string,
): string {
  const cleanConfigured = parseGitHubRepoSlug(configuredRepo);
  if (cleanConfigured) return cleanConfigured;

  if (sourceRepoPath) {
    const pkgPath = join(sourceRepoPath, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
          bugs?: string | { url?: string };
          repository?: string | { url?: string };
        };
        const bugsUrl = typeof pkg.bugs === "string" ? pkg.bugs : pkg.bugs?.url;
        const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
        const fromPkg = parseGitHubRepoSlug(bugsUrl) ?? parseGitHubRepoSlug(repoUrl);
        if (fromPkg) return fromPkg;
      } catch {
        // ignore
      }
    }
  }

  return DEFAULT_BUG_REPORT_REPO;
}

export function parseGitHubRepoSlug(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  // Direct `owner/repo`
  if (/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return trimmed.replace(/\.git$/, "");
  }
  const urlMatch = /github\.com[:/]([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+?)(?:\.git|\/issues|\/|$)/i.exec(
    trimmed,
  );
  if (urlMatch?.[1]) {
    return urlMatch[1].replace(/\.git$/, "");
  }
  return undefined;
}

export interface RedactOptions {
  homeDir?: string;
  /** Additional sensitive strings to scrub (e.g. Board scopes/names, SSH targets, private repo names). */
  sensitiveValues?: Array<{ value: string; replacement: string }>;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Bearer / Basic auth headers
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 <redacted-token>"],
  // Well-known API key prefixes (Anthropic, OpenAI, GitHub, Slack, Google, Vercel)
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, "<redacted-api-key>"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "<redacted-gh-token>"],
  [/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, "<redacted-token>"],
  [/\bAIza[0-9A-Za-z_-]{24,}\b/g, "<redacted-api-key>"],
  [/\bvercel:user:[A-Za-z0-9_-]+\b/g, "vercel:user:<redacted>"],
  // Generic ENV_KEY=secret patterns
  [
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|AUTH_KEY))\s*=\s*["']?[^\s"']{6,}["']?/g,
    "$1=<redacted>",
  ],
  // Emails
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted-email>"],
  // SSH user@host targets (non-email hostnames like alice@mini.tailnet or me@10.0.0.5)
  [/\b[a-zA-Z0-9._-]+@(?:[a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+\b/g, "<redacted-ssh-target>"],
  // Absolute home directories on macOS, Linux, Windows
  [/\/Users\/[^/\s"'`]+/g, "~"],
  [/\/home\/[^/\s"'`]+/g, "~"],
  [/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~"],
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Aggressively redacts secrets, personal paths, emails, SSH targets, and configured private
 * identifiers so bug reports are safe to post on a public GitHub repository.
 */
export function redactBugReportText(input: string, options?: RedactOptions): string {
  let out = input;

  const home = options?.homeDir ?? homedir();
  if (home && home.length > 1) {
    out = out.replace(new RegExp(escapeRegExp(home), "g"), "~");
  }

  for (const item of options?.sensitiveValues ?? []) {
    const val = item.value.trim();
    if (val.length >= 3) {
      out = out.replace(new RegExp(escapeRegExp(val), "g"), item.replacement);
    }
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  return out;
}

export interface BugReportDraftInput {
  title: string;
  summary: string;
  stepsToReproduce?: string;
  expectedBehavior?: string;
  actualBehavior?: string;
  codePointer?: string;
  logExcerpt?: string;
  includeRecentErrors?: boolean;
  labels?: string[];
  hq2Home?: string;
  hq2Version?: string;
  harnesses?: HarnessProbeResult[];
  repo?: string;
  sourceRepoPath?: string;
  sensitiveValues?: Array<{ value: string; replacement: string }>;
}

export interface BugReportDraftResult {
  repo: string;
  title: string;
  body: string;
  labels: string[];
  filePath: string;
}

export function buildAndSaveBugReportDraft(input: BugReportDraftInput): BugReportDraftResult {
  const paths = getHq2Paths(input.hq2Home);
  const repo = resolveBugReportRepo(input.repo, input.sourceRepoPath);
  const redactOpts: RedactOptions = {
    sensitiveValues: input.sensitiveValues,
  };

  const title = redactBugReportText(input.title.trim(), redactOpts).slice(0, 140);
  const labels = Array.from(
    new Set(
      (input.labels && input.labels.length > 0 ? input.labels : ["bug"]).map((l) => l.trim()).filter(Boolean),
    ),
  );

  const sections: string[] = [];
  sections.push(`## Summary\n\n${input.summary.trim()}`);

  if (input.stepsToReproduce?.trim()) {
    sections.push(`## Steps to Reproduce\n\n${input.stepsToReproduce.trim()}`);
  }
  if (input.expectedBehavior?.trim() || input.actualBehavior?.trim()) {
    const lines: string[] = [];
    if (input.expectedBehavior?.trim()) lines.push(`- **Expected:** ${input.expectedBehavior.trim()}`);
    if (input.actualBehavior?.trim()) lines.push(`- **Actual:** ${input.actualBehavior.trim()}`);
    sections.push(`## Expected vs. Actual\n\n${lines.join("\n")}`);
  }
  if (input.codePointer?.trim()) {
    sections.push(`## Suspected Code / Root Cause\n\n${input.codePointer.trim()}`);
  }

  const bunVersion = typeof Bun !== "undefined" ? Bun.version : process.versions.node;
  const harnessSummary = (input.harnesses ?? [])
    .filter((h) => h.available)
    .map((h) => `${h.id}${h.version ? ` (${h.version})` : ""}`)
    .join(", ");
  sections.push(
    [
      "## Environment",
      `- **hq2:** ${input.hq2Version ?? "0.1.0"}`,
      `- **OS:** ${platform()} ${release()} (${arch()})`,
      `- **Runtime:** ${typeof Bun !== "undefined" ? `Bun ${bunVersion}` : `Node ${bunVersion}`}`,
      ...(harnessSummary ? [`- **Installed harnesses:** ${harnessSummary}`] : []),
    ].join("\n"),
  );

  let logBlock = input.logExcerpt?.trim() ?? "";
  if (!logBlock && input.includeRecentErrors !== false) {
    const daemonErrs = readRecentLogLines(getDaemonLogPath(input.hq2Home), 60)
      .filter((l) => /\[(ERROR|WARN)\]/i.test(l))
      .slice(-20);
    const tuiErrs = readRecentLogLines(getTuiLogPath(input.hq2Home), 40)
      .filter((l) => /\[(ERROR|WARN)\]/i.test(l))
      .slice(-10);
    const combined = [
      ...(daemonErrs.length > 0 ? ["# hq2d.log (recent warnings/errors)", ...daemonErrs] : []),
      ...(tuiErrs.length > 0 ? ["# tui.log (recent warnings/errors)", ...tuiErrs] : []),
    ];
    logBlock = combined.join("\n");
  }
  if (logBlock) {
    const capped = logBlock.split(/\r?\n/).slice(-60).join("\n");
    sections.push(`## Relevant Logs (Redacted)\n\n\`\`\`text\n${capped}\n\`\`\``);
  }

  sections.push("_Drafted via hq2 Assistant · automatically redacted for public GitHub Issues._");

  const body = redactBugReportText(sections.join("\n\n"), redactOpts);

  const reportsDir = join(paths.home, "bug-reports");
  mkdirSync(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const slug = sanitizeSlug(title).slice(0, 40) || "bug";
  const filePath = join(reportsDir, `${stamp}-${slug}.md`);

  const fileContent = `# ${title}\n\n<!-- target: ${repo} | labels: ${labels.join(", ")} -->\n\n${body}\n`;
  writeFileSync(filePath, fileContent, "utf8");

  return { repo, title, body, labels, filePath };
}

export function buildGitHubNewIssueUrl(params: {
  repo: string;
  title: string;
  body: string;
  labels?: string[];
  filePath?: string;
}): string {
  const maxBodyLen = 5_000;
  let safeBody = params.body;
  if (safeBody.length > maxBodyLen) {
    safeBody = `${safeBody.slice(0, maxBodyLen - 120)}\n\n...(truncated for URL length — full draft saved at \`${params.filePath ?? "~/.hq2/bug-reports/"}\`)`;
  }
  const qs = new URLSearchParams();
  qs.set("title", params.title);
  qs.set("body", safeBody);
  if (params.labels && params.labels.length > 0) {
    qs.set("labels", params.labels.join(","));
  }
  return `https://github.com/${params.repo}/issues/new?${qs.toString()}`;
}

export type ExecGhFn = (args: string[]) => { ok: boolean; stdout: string; stderr: string };

function defaultExecGh(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr
          : e.stderr?.toString("utf8") ?? e.message ?? "gh failed",
    };
  }
}

export function openUrlInBrowser(url: string): boolean {
  try {
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    if (process.platform === "linux") {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export interface SubmitBugReportResult {
  ok: boolean;
  method: "gh" | "browser" | "url-only";
  url: string;
  message: string;
}

/**
 * Submits an approved, redacted bug report to GitHub Issues via `gh issue create`,
 * falling back cleanly to a pre-filled browser URL if `gh` is unavailable or unauthenticated.
 */
export function submitBugReportToGitHub(params: {
  repo: string;
  title: string;
  body: string;
  labels?: string[];
  filePath?: string;
  execGh?: ExecGhFn;
  openBrowser?: (url: string) => boolean;
}): SubmitBugReportResult {
  const execGh = params.execGh ?? defaultExecGh;
  const labels = params.labels && params.labels.length > 0 ? params.labels : ["bug"];

  // Write body to a clean body-only file if a draft file includes the `# title` header
  const ghArgs = [
    "issue",
    "create",
    "--repo",
    params.repo,
    "--title",
    params.title,
    "--body",
    params.body,
  ];
  for (const label of labels) {
    ghArgs.push("--label", label);
  }

  const res = execGh(ghArgs);
  if (res.ok) {
    const issueUrl = res.stdout.trim().split(/\r?\n/).find((l) => l.startsWith("http")) ?? res.stdout.trim();
    return {
      ok: true,
      method: "gh",
      url: issueUrl || `https://github.com/${params.repo}/issues`,
      message: `Created GitHub issue: ${issueUrl || `https://github.com/${params.repo}/issues`}`,
    };
  }

  // Fallback: pre-filled GitHub New Issue URL
  const url = buildGitHubNewIssueUrl({
    repo: params.repo,
    title: params.title,
    body: params.body,
    labels,
    filePath: params.filePath,
  });
  const opener = params.openBrowser ?? openUrlInBrowser;
  const opened = opener(url);
  return {
    ok: true,
    method: opened ? "browser" : "url-only",
    url,
    message: opened
      ? `gh CLI unavailable — opened pre-filled GitHub issue form in browser (${params.repo}).`
      : `gh CLI unavailable — open this URL to submit: ${url}`,
  };
}
