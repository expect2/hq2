import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hq2Client } from "../daemon/client.js";
import {
  resolveLocalImagePathsInPageApplyOps,
  resolveRelativeImagePathsInPageApplyOps,
} from "../daemon/page-images.js";
import {
  acquireExclusiveAuthorityClaim,
  PageAuthorityServer,
  PageAuthorityStore,
  readLiveAuthorityLock,
  readOrCreateOperatorSecret,
  type PageApplyOp,
  type PageBackupBundle,
} from "../pages/index.js";
import {
  readOperatorViewerSurface,
  type ViewerSurface,
} from "../daemon/viewer-pref.js";
import { formatOsc8Link, supportsOsc8Hyperlinks } from "../shared/osc8.js";
import { getHq2Paths } from "../shared/paths.js";
import { ItermViewer } from "../tui/viewer/iterm-viewer.js";
import {
  createReviewUrlOpener,
  openUrlInDefaultBrowser,
} from "../tui/viewer/mac-viewer.js";
import { assertNotBlockedInAgentSession } from "./operator.js";

const LOOPBACK_URL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_URL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const OPERATOR_ONLY_PAGE_SUBCOMMANDS = new Set([
  "serve",
  "backup",
  "restore-backup",
  "auth",
  "team-admit",
  "share",
  "invite",
  "url",
  "open",
]);

export interface PageCliDeps {
  stdinText?: () => Promise<string>;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  openInBrowser?: (url: string) => boolean;
  readSurface?: () => ViewerSurface;
  itermViewer?: Pick<ItermViewer, "open">;
  client?: {
    call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
    close?: () => void;
  };
}

function readAllStdin(): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", reject);
  });
}

function parseSimpleFlags(args: string[]): { flags: Map<string, string>; positionals: string[] } {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, "true");
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function printPageHelp(out: (line: string) => void): void {
  out(
    [
      "hq2 page — Living Pages authority server and agent/operator CLI",
      "",
      "Usage:",
      "  hq2 page serve [--host 127.0.0.1] [--port 0] [--data-dir <dir>] [--tls-cert <p>] [--tls-key <p>] [--public-url <u>]",
      "  hq2 page auth [--data-dir <dir>] [--url <url>] [--handle <handle>] [--actor-id <id>]",
      "  hq2 page team-admit <teamId> [--workspace <id>] [--operator-id <id>] [--operator-handle <handle>]",
      "  hq2 page read [<pageId>] [--thread <threadId>] [--json-stdin] [--table <id>] [--since-seq <N>]",
      "  hq2 page apply [--thread <threadId>] --json-stdin",
      "  hq2 page run [--thread <threadId>] --json-stdin",
      "  hq2 page list [--workspace <id>]",
      "  hq2 page url <pageId|threadId> [--plain] [--json] [--workspace <id>]",
      "  hq2 page open <pageId|threadId> [--surface browser|iterm] [--plain] [--workspace <id>]",
      "  hq2 page share <pageId> --agent <actorId> --handle <h> --harness <harness> [--isolated-session <id>]",
      "  hq2 page share <pageId> --remove <actorId>",
      "  hq2 page invite <pageId> --user <userId> --handle <handle> [--role editor|viewer] [--ttl-ms <ms>]",
      "  hq2 page backup <outFile> [--data-dir <dir>]",
      "  hq2 page restore-backup <inFile> [--data-dir <dir>]",
    ].join("\n"),
  );
}

async function callRemotePageServer<T>(
  baseUrl: string,
  token: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;
  const resp = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await resp.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { message: text } };
  }
  if (!resp.ok) {
    const errObj = (parsed as { error?: { code?: string; message?: string } })?.error;
    throw new Error(
      errObj?.message
        ? `${errObj.code ?? resp.status}: ${errObj.message}`
        : `Page server HTTP ${resp.status}: ${text}`,
    );
  }
  return parsed as T;
}

function printPageRunHelp(out: (line: string) => void): void {
  out(
    [
      "hq2 page run — execute a Level 2 Code Mode script against a Living Page",
      "",
      "Usage:",
      "  hq2 page run [--thread <threadId>] [--workspace <id>] --json-stdin",
      "",
      "Input (JSON on stdin):",
      '  printf \'%s\' \'{"threadId":"<threadId>","code":"return await page.read();"}\' | hq2 page run --json-stdin',
    ].join("\n"),
  );
}

function printPageApplyHelp(out: (line: string) => void): void {
  out(
    [
      "hq2 page apply — apply an atomic batch of operations to a Living Page",
      "",
      "Usage:",
      "  hq2 page apply [--thread <threadId>] [--workspace <id>] --json-stdin",
      "",
      "Input (JSON on stdin):",
      '  printf \'%s\' \'{"threadId":"<threadId>","opId":"op-1","ops":[...]}\' | hq2 page apply --json-stdin',
    ].join("\n"),
  );
}

export async function runPageCli(rest: string[], deps?: PageCliDeps): Promise<void> {
  const env = deps?.env ?? process.env;
  const out = deps?.stdout ?? ((line: string) => console.log(line));
  const readStdin = deps?.stdinText ?? readAllStdin;
  const isStdinTty = deps?.stdinIsTTY ?? (deps?.stdinText ? false : Boolean(process.stdin.isTTY));

  const [sub, ...subArgs] = rest;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printPageHelp(out);
    return;
  }
  if (subArgs.includes("-h") || subArgs.includes("--help")) {
    if (sub === "run") {
      printPageRunHelp(out);
    } else if (sub === "apply") {
      printPageApplyHelp(out);
    } else {
      printPageHelp(out);
    }
    return;
  }

  // Enforce ephemeral work helper exclusion across CLI transport
  if (env.HQ2_SESSION_KIND === "work") {
    throw new Error("Ephemeral work sessions are not permitted to access Living Pages.");
  }

  // Enforce operator-only session guard on `hq2 page url` / `hq2 page open` (including hq2 Assistant)
  if (sub === "url" || sub === "open") {
    assertNotBlockedInAgentSession(`page ${sub}`, env);
  }

  // Block operator-only subcommands inside ANY managed agent session (even when --data-dir is passed!)
  if (env.HQ2_SESSION_ID?.trim() && OPERATOR_ONLY_PAGE_SUBCOMMANDS.has(sub)) {
    throw new Error(`hq2 page ${sub} is reserved for the human operator and blocked inside agent sessions.`);
  }

  const { flags, positionals } = parseSimpleFlags(subArgs);

  // Supported operator sign-in entry point (reads 0600 operator-auth.json and authenticates to live room)
  if (sub === "auth") {
    const dataDir = flags.get("data-dir") ?? getHq2Paths(env.HQ2_HOME).pagesDir;
    const lock = readLiveAuthorityLock(dataDir);
    const targetUrl = (flags.get("url") ?? env.HQ2_PAGE_URL?.trim() ?? lock?.url ?? "").replace(/\/$/, "");
    if (!targetUrl) {
      throw new Error("No running Page Authority server found (pass --url or start `hq2 page serve`).");
    }
    const operatorSecret = readOrCreateOperatorSecret(dataDir);
    const handle = flags.get("handle") ?? env.HQ2_OPERATOR_HANDLE?.trim() ?? "operator";
    const actorId = flags.get("actor-id") ?? env.HQ2_OPERATOR_ID?.trim() ?? `human:${handle}`;
    const resp = await fetch(`${targetUrl}/api/auth/operator`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operatorSecret, handle, actorId }),
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`Operator sign-in failed (HTTP ${resp.status}): ${text}`);
    }
    const parsed = JSON.parse(text) as { token: string; actor: unknown };
    out(JSON.stringify({ ok: true, url: targetUrl, token: parsed.token, actor: parsed.actor }, null, 2));
    return;
  }

  // Standalone server mode (no hq2d needed)
  if (sub === "serve") {
    const host = flags.get("host") ?? "127.0.0.1";
    const port = flags.has("port") ? Number.parseInt(flags.get("port")!, 10) : 0;
    const dataDir = flags.get("data-dir");
    const tlsCertPath = flags.get("tls-cert");
    const tlsKeyPath = flags.get("tls-key");
    const publicUrl = flags.get("public-url");

    const store = new PageAuthorityStore({ dataDir });
    const server = new PageAuthorityServer({
      store,
      host,
      port: Number.isFinite(port) ? port : 0,
      tlsCertPath,
      tlsKeyPath,
      publicUrl,
    });
    const bound = await server.start();
    out(
      JSON.stringify({
        ok: true,
        url: bound.url,
        wsUrl: bound.wsUrl,
        port: bound.port,
        dataDir: store.dataDir,
      }),
    );

    await new Promise<void>((resolveStop) => {
      const stop = () => {
        void server.close().finally(() => resolveStop());
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return;
  }

  // Offline direct backup/restore when --data-dir is given
  if (sub === "backup" && flags.has("data-dir")) {
    const outFile = positionals[0];
    if (!outFile) throw new Error("Usage: hq2 page backup <outFile> [--data-dir <dir>]");
    const store = new PageAuthorityStore({ dataDir: flags.get("data-dir") });
    const bundle = store.createBackup();
    writeFileSync(resolve(outFile), JSON.stringify(bundle, null, 2), "utf8");
    out(JSON.stringify({ ok: true, file: resolve(outFile), pageCount: Object.keys(bundle.pages).length }));
    return;
  }
  if (sub === "restore-backup" && flags.has("data-dir")) {
    const inFile = positionals[0];
    if (!inFile) throw new Error("Usage: hq2 page restore-backup <inFile> [--data-dir <dir>]");
    const targetDir = flags.get("data-dir")!;
    // Acquire exclusive single-writer ownership before running direct offline restore
    const claim = acquireExclusiveAuthorityClaim(targetDir);
    try {
      const store = new PageAuthorityStore({ dataDir: targetDir });
      const bundle = JSON.parse(readFileSync(resolve(inFile), "utf8")) as PageBackupBundle;
      const res = store.restoreBackup(bundle);
      out(JSON.stringify({ ok: true, ...res }));
    } finally {
      claim.release();
    }
    return;
  }

  const remoteUrl = flags.get("url") ?? env.HQ2_PAGE_URL?.trim();
  const remoteToken = flags.get("token") ?? env.HQ2_PAGE_TOKEN?.trim();
  const callerSessionId = env.HQ2_SESSION_ID?.trim() || undefined;
  const operatorId = flags.get("operator-id") ?? env.HQ2_OPERATOR_ID?.trim() ?? undefined;
  const operatorHandle = flags.get("operator-handle") ?? env.HQ2_OPERATOR_HANDLE?.trim() ?? undefined;

  const callerMeta: Record<string, unknown> = callerSessionId
    ? { callerSessionId }
    : {
        ...(operatorId ? { operatorId } : {}),
        ...(operatorHandle ? { operatorHandle } : {}),
      };

  const withDaemonClient = async <T>(
    fn: (client: NonNullable<PageCliDeps["client"]>) => Promise<T>,
  ): Promise<T> => {
    if (deps?.client) return fn(deps.client);
    const client = new Hq2Client();
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };

  switch (sub) {
    case "read": {
      let payload: Record<string, unknown> = {};
      if (flags.has("json-stdin")) {
        if (isStdinTty) {
          throw new Error(
            "hq2 page read --json-stdin requires piped JSON input on stdin (refusing to block on an interactive TTY).\nUsage: printf '%s' '{\"threadId\":\"<threadId>\"}' | hq2 page read --json-stdin",
          );
        }
        const raw = (await readStdin()).trim();
        payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } else {
        if (positionals[0]) payload.pageId = positionals[0];
        if (flags.has("thread")) payload.threadId = flags.get("thread");
        if (flags.has("table")) payload.tableId = flags.get("table");
        if (flags.has("since-seq")) payload.sinceSeq = Number(flags.get("since-seq"));
      }
      if (!payload.threadId && flags.has("thread")) {
        payload.threadId = flags.get("thread");
      }
      if (!payload.workspaceId && flags.has("workspace")) {
        payload.workspaceId = flags.get("workspace");
      }
      if (remoteUrl && remoteToken) {
        const pageId = typeof payload.pageId === "string" ? payload.pageId : "";
        const res = pageId
          ? await callRemotePageServer(remoteUrl, remoteToken, "POST", `/api/pages/${encodeURIComponent(pageId)}/read`, payload)
          : await callRemotePageServer(remoteUrl, remoteToken, "POST", "/api/pages/read", payload);
        out(JSON.stringify(res, null, 2));
        return;
      }
      const res = await withDaemonClient((c) => c.call("page.read", { ...payload, ...callerMeta }));
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "apply": {
      if (isStdinTty) {
        throw new Error(
          [
            "hq2 page apply requires JSON input on stdin (refusing to block on an interactive TTY).",
            "",
            "Usage:",
            "  hq2 page apply [--thread <threadId>] [--workspace <id>] --json-stdin",
            '  printf \'%s\' \'{"threadId":"<threadId>","opId":"op-1","ops":[...]}\' | hq2 page apply --json-stdin',
          ].join("\n"),
        );
      }
      const raw = (await readStdin()).trim();
      if (!raw) throw new Error("hq2 page apply requires JSON input on stdin (--json-stdin).");
      const payload = JSON.parse(raw) as Record<string, unknown>;
      if (!payload.threadId && flags.has("thread")) {
        payload.threadId = flags.get("thread");
      }
      if (!payload.workspaceId && flags.has("workspace")) {
        payload.workspaceId = flags.get("workspace");
      }
      if (remoteUrl && remoteToken) {
        if (Array.isArray(payload.ops)) {
          payload.ops = resolveLocalImagePathsInPageApplyOps(payload.ops as PageApplyOp[], process.cwd());
        }
        const res = await callRemotePageServer(remoteUrl, remoteToken, "POST", "/api/pages/apply", payload);
        out(JSON.stringify(res, null, 2));
        return;
      }
      if (Array.isArray(payload.ops)) {
        payload.ops = resolveRelativeImagePathsInPageApplyOps(payload.ops as PageApplyOp[], process.cwd());
      }
      const res = await withDaemonClient((c) =>
        c.call("page.apply", { ...payload, cwd: process.cwd(), ...callerMeta }),
      );
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "run": {
      if (positionals.length > 0 && !flags.has("json-stdin")) {
        throw new Error(
          [
            `hq2 page run does not accept positional code (got: ${JSON.stringify(positionals.join(" "))}).`,
            "Pipe a JSON payload with the code on stdin via --json-stdin instead (run `hq2 page run --help` for usage):",
            '  printf \'%s\' \'{"threadId":"<threadId>","code":"return 6 * 7;"}\' | hq2 page run --json-stdin',
          ].join("\n"),
        );
      }
      if (isStdinTty) {
        throw new Error(
          [
            "hq2 page run requires JSON input on stdin (refusing to block on an interactive TTY).",
            "",
            "Usage:",
            "  hq2 page run [--thread <threadId>] [--workspace <id>] --json-stdin",
            '  printf \'%s\' \'{"threadId":"<threadId>","code":"return await page.read();"}\' | hq2 page run --json-stdin',
          ].join("\n"),
        );
      }
      const raw = (await readStdin()).trim();
      if (!raw) throw new Error("hq2 page run requires JSON input on stdin (--json-stdin).");
      const payload = JSON.parse(raw) as Record<string, unknown>;
      if (!payload.threadId && flags.has("thread")) {
        payload.threadId = flags.get("thread");
      }
      if (!payload.workspaceId && flags.has("workspace")) {
        payload.workspaceId = flags.get("workspace");
      }
      if (remoteUrl && remoteToken) {
        const res = await callRemotePageServer(remoteUrl, remoteToken, "POST", "/api/pages/run", payload);
        out(JSON.stringify(res, null, 2));
        return;
      }
      const res = await withDaemonClient((c) => c.call("page.run", { ...payload, ...callerMeta }));
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "list": {
      const workspaceId = flags.get("workspace");
      if (remoteUrl && remoteToken) {
        const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
        const res = await callRemotePageServer(remoteUrl, remoteToken, "GET", `/api/pages${q}`);
        out(JSON.stringify(res, null, 2));
        return;
      }
      const res = await withDaemonClient((c) =>
        c.call("page.list", { ...(workspaceId ? { workspaceId } : {}), ...callerMeta }),
      );
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "url":
    case "open": {
      const target = positionals[0]?.trim() ?? "";
      const threadFlag = flags.get("thread")?.trim();
      const workspaceId = flags.get("workspace")?.trim();
      if (!target && !threadFlag) {
        throw new Error(
          sub === "url"
            ? "Usage: hq2 page url <pageId|threadId> [--plain] [--json]"
            : "Usage: hq2 page open <pageId|threadId> [--surface browser|iterm]",
        );
      }

      if (remoteUrl && !isLoopbackUrl(remoteUrl)) {
        throw new Error(
          `Stable local launch links require a loopback Page Authority URL (got "${remoteUrl}"). Use a single-use browser redeem link for remote Page authorities.`,
        );
      }

      let surfaceOverride: "browser" | "iterm" | undefined;
      if (sub === "open" && flags.has("surface")) {
        const rawSurface = flags.get("surface")?.trim().toLowerCase() ?? "";
        if (rawSurface === "viewer") {
          throw new Error(
            "The docked macOS viewer only runs inside the live hq2 TUI (it closes when the CLI exits). Use --surface iterm or --surface browser, or open the Page from inside hq2.",
          );
        }
        if (rawSurface !== "browser" && rawSurface !== "iterm") {
          throw new Error(
            `Invalid --surface "${flags.get("surface") ?? ""}". Expected one of: browser, iterm.`,
          );
        }
        surfaceOverride = rawSurface;
      }

      type MintLaunchResult = { url: string; pageId: string; title?: string };
      const callMintLaunch = async (payload: Record<string, unknown>): Promise<MintLaunchResult> => {
        if (remoteUrl && remoteToken) {
          return callRemotePageServer<MintLaunchResult>(
            remoteUrl,
            remoteToken,
            "POST",
            "/api/pages/mint-launch-url",
            payload,
          );
        }
        return withDaemonClient((c) =>
          c.call<MintLaunchResult>("page.mintLaunchUrl", { ...payload, ...callerMeta }),
        );
      };

      let minted: MintLaunchResult;
      if (threadFlag) {
        minted = await callMintLaunch({
          threadId: threadFlag,
          ...(workspaceId ? { workspaceId } : {}),
        });
      } else if (target.startsWith("page_")) {
        minted = await callMintLaunch({ pageId: target });
      } else {
        try {
          minted = await callMintLaunch({ pageId: target });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/page_not_found|not found|404/i.test(msg)) {
            minted = await callMintLaunch({
              threadId: target,
              ...(workspaceId ? { workspaceId } : {}),
            });
          } else {
            throw err;
          }
        }
      }

      if (sub === "url" && flags.has("json")) {
        out(
          JSON.stringify(
            {
              ok: true,
              pageId: minted.pageId,
              url: minted.url,
              ...(minted.title ? { title: minted.title } : {}),
            },
            null,
            2,
          ),
        );
        return;
      }

      if (sub === "open") {
        const platform = deps?.platform ?? process.platform;
        const errOut = deps?.stderr ?? ((line: string) => console.error(line));
        let effectiveSurface: "browser" | "iterm";
        if (surfaceOverride !== undefined) {
          effectiveSurface = surfaceOverride;
        } else {
          const savedSurface = deps?.readSurface
            ? deps.readSurface()
            : readOperatorViewerSurface({ hq2Home: env.HQ2_HOME, env, platform }).surface;
          if (savedSurface === "viewer") {
            errOut(
              "Docked viewer is only available inside the hq2 TUI; opening in default browser instead.",
            );
            effectiveSurface = "browser";
          } else {
            effectiveSurface = savedSurface;
          }
        }

        const rawItermViewer =
          deps?.itermViewer ?? (platform === "darwin" ? new ItermViewer({ env, platform }) : undefined);

        let pendingAsync: Promise<unknown> | null = null;
        const trackedItermViewer = rawItermViewer
          ? {
              open: (u: string) => {
                const p = rawItermViewer.open(u);
                pendingAsync = p;
                return p;
              },
            }
          : undefined;
        const opener = createReviewUrlOpener({
          openInBrowser: deps?.openInBrowser ?? openUrlInDefaultBrowser,
          readSurface: () => effectiveSurface,
          itermViewer: trackedItermViewer,
          platform,
          notify: (msg) => errOut(msg),
        });
        opener(minted.url);
        if (pendingAsync) {
          await (pendingAsync as Promise<unknown>).catch(() => {});
          // Allow createReviewUrlOpener's rejection/fallback microtask to settle before returning.
          await Promise.resolve();
        }
      }

      const isStdoutTty = deps?.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
      const osc8Enabled = !flags.has("plain") && supportsOsc8Hyperlinks(env, isStdoutTty);
      const visibleLabel = osc8Enabled ? (minted.title?.trim() || minted.url) : minted.url;
      out(formatOsc8Link(minted.url, visibleLabel, { enabled: osc8Enabled }));
      return;
    }

    case "share": {
      const pageId = positionals[0];
      if (!pageId) throw new Error("Usage: hq2 page share <pageId> --agent <actorId> --handle <h> --harness <harness>");
      if (flags.has("remove")) {
        const targetActorId = flags.get("remove")!;
        if (remoteUrl && remoteToken) {
          const res = await callRemotePageServer(
            remoteUrl,
            remoteToken,
            "DELETE",
            `/api/pages/${encodeURIComponent(pageId)}/members/${encodeURIComponent(targetActorId)}`,
          );
          out(JSON.stringify(res, null, 2));
          return;
        }
        const res = await withDaemonClient((c) =>
          c.call("page.removeMember", { pageId, targetActorId, ...callerMeta }),
        );
        out(JSON.stringify(res, null, 2));
        return;
      }
      const actorId = flags.get("agent");
      const handle = flags.get("handle") ?? actorId;
      const harness = flags.get("harness") ?? "claude";
      const isolatedSessionId = flags.get("isolated-session");
      if (!actorId) throw new Error("--agent <actorId> or --remove <actorId> is required.");
      const body = {
        pageId,
        actorId,
        handle,
        harness,
        ...(isolatedSessionId ? { isolatedSessionId } : {}),
      };
      if (remoteUrl && remoteToken) {
        const res = await callRemotePageServer(
          remoteUrl,
          remoteToken,
          "POST",
          `/api/pages/${encodeURIComponent(pageId)}/members/agent`,
          body,
        );
        out(JSON.stringify(res, null, 2));
        return;
      }
      const res = await withDaemonClient((c) => c.call("page.admitAgent", { ...body, ...callerMeta }));
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "invite": {
      const pageId = positionals[0];
      const invitedUserId = flags.get("user");
      const invitedHandle = flags.get("handle") ?? invitedUserId;
      const role = flags.get("role") === "viewer" ? "viewer" : "editor";
      const ttlMs = flags.has("ttl-ms") ? Number(flags.get("ttl-ms")) : undefined;
      if (!pageId || !invitedUserId) {
        throw new Error("Usage: hq2 page invite <pageId> --user <userId> --handle <handle> [--role editor|viewer]");
      }
      const body = { pageId, invitedUserId, invitedHandle, role, ...(ttlMs ? { ttlMs } : {}) };
      if (remoteUrl && remoteToken) {
        const res = await callRemotePageServer(
          remoteUrl,
          remoteToken,
          "POST",
          `/api/pages/${encodeURIComponent(pageId)}/invites`,
          body,
        );
        out(JSON.stringify(res, null, 2));
        return;
      }
      const res = await withDaemonClient((c) => c.call("page.invite", { ...body, ...callerMeta }));
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "team-admit": {
      const teamId = positionals[0];
      if (!teamId) throw new Error("Usage: hq2 page team-admit <teamId> [--workspace <id>]");
      const workspaceId = flags.get("workspace");
      const opHandle = flags.get("operator-handle") ?? env.HQ2_OPERATOR_HANDLE?.trim() ?? "operator";
      const opId = flags.get("operator-id") ?? env.HQ2_OPERATOR_ID?.trim() ?? `human:${opHandle}`;
      const res = await withDaemonClient((c) =>
        c.call("page.syncTeamAdmission", {
          teamId,
          ...(workspaceId ? { workspaceId } : {}),
          operator: { actorId: opId, handle: opHandle },
        }),
      );
      out(JSON.stringify(res, null, 2));
      return;
    }

    case "backup": {
      const outFile = positionals[0];
      if (!outFile) throw new Error("Usage: hq2 page backup <outFile>");
      const bundle = await withDaemonClient((c) => c.call<PageBackupBundle>("page.backup", callerMeta));
      writeFileSync(resolve(outFile), JSON.stringify(bundle, null, 2), "utf8");
      out(JSON.stringify({ ok: true, file: resolve(outFile), pageCount: Object.keys(bundle.pages).length }));
      return;
    }

    case "restore-backup": {
      const inFile = positionals[0];
      if (!inFile) throw new Error("Usage: hq2 page restore-backup <inFile>");
      const bundle = JSON.parse(readFileSync(resolve(inFile), "utf8")) as PageBackupBundle;
      const res = await withDaemonClient((c) =>
        c.call("page.restoreBackup", { bundle, ...callerMeta }),
      );
      out(JSON.stringify({ ok: true, ...(res as Record<string, unknown>) }));
      return;
    }

    default:
      throw new Error(`Unknown hq2 page subcommand "${sub}". Run "hq2 page --help" for usage.`);
  }
}
