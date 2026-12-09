import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SLACK_OAUTH_CALLBACK_PATH = "/slack/oauth/callback";

export interface OAuthFlowMetadata {
  expectedAppId?: string;
  expectedWorkspaceTeamId?: string;
  agentKey?: string;
}

export interface OAuthFlowHandle {
  state: string;
  redirectUri: string;
  readonly metadata: OAuthFlowMetadata;
  waitForCode(timeoutMs?: number): Promise<{ code: string; state: string; metadata: OAuthFlowMetadata }>;
  cancel(reason?: string): void;
}

export interface LocalSlackOAuthServer {
  readonly port: number;
  readonly redirectUri: string;
  createFlow(metadata?: OAuthFlowMetadata): OAuthFlowHandle;
  /** Runs the exact HTTP callback handler for a callback URL/path (also used by the live HTTP server). */
  dispatchCallback(rawUrl: string): { status: number; contentType: string; body: string };
  close(): Promise<void>;
}

interface PendingFlow {
  metadata: OAuthFlowMetadata;
  resolve: (value: { code: string; state: string; metadata: OAuthFlowMetadata }) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function renderHtmlPage(title: string, heading: string, detail: string, ok: boolean): string {
  const accent = ok ? "#6dffa6" : "#ff5d4d";
  const safeTitle = escapeHtml(title);
  const safeHeading = escapeHtml(heading);
  const safeDetail = escapeHtml(detail);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0a0a0c; color: #ededf0; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: #101014; border: 1px solid #2e2e38; border-radius: 12px; padding: 28px 32px; max-width: 440px; text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${accent}; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: #a4a4b0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeHeading}</h1>
    <p>${safeDetail}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Starts a single ephemeral localhost OAuth callback server bound strictly to `127.0.0.1`.
 * Enforces CSRF `state` validation and supports sequential OAuth flows (Hub app + Identity apps)
 * on the exact same `http://localhost:<port>/slack/oauth/callback` redirect URL.
 */
export async function startLocalSlackOAuthServer(options?: {
  port?: number;
  host?: string;
}): Promise<LocalSlackOAuthServer> {
  const host = options?.host ?? "127.0.0.1";
  const requestedPort = options?.port ?? 0;
  const pendingByState = new Map<string, PendingFlow>();

  const dispatchCallback = (
    rawUrl: string,
  ): { status: number; contentType: string; body: string } => {
    const contentType = "text/html; charset=utf-8";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, "http://localhost");
    } catch {
      return {
        status: 400,
        contentType,
        body: renderHtmlPage("hq2 Slack OAuth", "Invalid Request", "Malformed callback URL.", false),
      };
    }

    if (parsed.pathname !== SLACK_OAUTH_CALLBACK_PATH) {
      return {
        status: 404,
        contentType,
        body: renderHtmlPage("hq2 Slack OAuth", "Not Found", "Return to your terminal.", false),
      };
    }

    const state = parsed.searchParams.get("state")?.trim() ?? "";
    const code = parsed.searchParams.get("code")?.trim() ?? "";
    const error = parsed.searchParams.get("error")?.trim() ?? "";

    if (!state || !pendingByState.has(state)) {
      return {
        status: 400,
        contentType,
        body: renderHtmlPage(
          "hq2 Slack OAuth",
          "Invalid OAuth State",
          "The OAuth state token is missing, expired, or did not match this setup session. Please retry from your terminal.",
          false,
        ),
      };
    }

    const pending = pendingByState.get(state)!;
    pendingByState.delete(state);
    if (pending.timer) clearTimeout(pending.timer);

    if (error) {
      pending.reject(new Error(`Slack OAuth authorization failed: ${error}`));
      return {
        status: 400,
        contentType,
        body: renderHtmlPage(
          "hq2 Slack OAuth",
          "Authorization Cancelled",
          `Slack returned error "${error}". Return to your terminal to retry or use manual token setup.`,
          false,
        ),
      };
    }

    if (!code) {
      pending.reject(new Error("Slack OAuth callback did not include an authorization code."));
      return {
        status: 400,
        contentType,
        body: renderHtmlPage(
          "hq2 Slack OAuth",
          "Missing Authorization Code",
          "Slack did not provide an authorization code. Please retry from your terminal.",
          false,
        ),
      };
    }

    pending.resolve({ code, state, metadata: pending.metadata });
    return {
      status: 200,
      contentType,
      body: renderHtmlPage(
        "hq2 Slack Connected",
        "Connected to hq2",
        "Authorization succeeded! You can close this tab and return to your terminal.",
        true,
      ),
    };
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const result = dispatchCallback(req.url ?? "/");
    res.writeHead(result.status, { "Content-Type": result.contentType });
    res.end(result.body);
  };

  const server: Server = createServer(handleRequest);
  let ipv6Server: Server | null = null;

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== "number") {
    server.close();
    throw new Error("Failed to determine localhost OAuth callback port.");
  }

  const port = addr.port;
  // Best-effort dual-stack loopback bind on `::1` when binding `127.0.0.1`, so browsers and
  // HTTP clients that resolve `localhost` to IPv6 `::1` on macOS also reach the callback cleanly.
  if (host === "127.0.0.1") {
    try {
      const v6 = createServer(handleRequest);
      await new Promise<void>((resolveV6, rejectV6) => {
        v6.once("error", rejectV6);
        v6.once("listening", () => {
          v6.off("error", rejectV6);
          resolveV6();
        });
        v6.listen({ port, host: "::1", ipv6Only: true });
      });
      ipv6Server = v6;
    } catch {
      // IPv6 loopback unavailable or port busy on ::1; IPv4 127.0.0.1 remains active.
    }
  }
  const redirectUri = `http://localhost:${port}${SLACK_OAUTH_CALLBACK_PATH}`;

  return {
    port,
    redirectUri,
    dispatchCallback,
    createFlow(metadata: OAuthFlowMetadata = {}): OAuthFlowHandle {
      const state = randomBytes(16).toString("hex");
      const frozenMeta: OAuthFlowMetadata = {
        ...(metadata.expectedAppId ? { expectedAppId: metadata.expectedAppId } : {}),
        ...(metadata.expectedWorkspaceTeamId
          ? { expectedWorkspaceTeamId: metadata.expectedWorkspaceTeamId }
          : {}),
        ...(metadata.agentKey ? { agentKey: metadata.agentKey } : {}),
      };
      let settled = false;
      let resolveFn!: (val: { code: string; state: string; metadata: OAuthFlowMetadata }) => void;
      let rejectFn!: (err: Error) => void;
      const flowPromise = new Promise<{ code: string; state: string; metadata: OAuthFlowMetadata }>(
        (resolveCode, rejectCode) => {
          resolveFn = resolveCode;
          rejectFn = rejectCode;
        },
      );
      // Prevent unhandled rejection if flow is cancelled/closed before waitForCode() is awaited
      flowPromise.catch(() => {});

      const pendingEntry: PendingFlow = {
        metadata: frozenMeta,
        resolve: (val) => {
          if (settled) return;
          settled = true;
          resolveFn(val);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          rejectFn(err);
        },
      };
      // Register state synchronously in createFlow() BEFORE openUrl() can trigger a fast redirect!
      pendingByState.set(state, pendingEntry);

      return {
        state,
        redirectUri,
        metadata: frozenMeta,
        waitForCode(
          timeoutMs = 180_000,
        ): Promise<{ code: string; state: string; metadata: OAuthFlowMetadata }> {
          if (!settled && !pendingEntry.timer) {
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              pendingByState.delete(state);
              rejectFn(
                new Error(
                  `Timed out waiting for Slack OAuth callback after ${Math.round(timeoutMs / 1000)}s.`,
                ),
              );
            }, timeoutMs);
            if (typeof (timer as { unref?: () => void }).unref === "function") {
              (timer as { unref: () => void }).unref();
            }
            pendingEntry.timer = timer;
          }
          return flowPromise;
        },
        cancel(reason = "Slack OAuth flow cancelled."): void {
          if (settled) return;
          settled = true;
          const pending = pendingByState.get(state);
          if (pending?.timer) clearTimeout(pending.timer);
          pendingByState.delete(state);
          rejectFn(new Error(reason));
        },
      };
    },
    async close(): Promise<void> {
      for (const [state, pending] of pendingByState.entries()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(new Error("Local Slack OAuth server closed."));
        pendingByState.delete(state);
      }
      await Promise.all([
        new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        }),
        ipv6Server
          ? new Promise<void>((resolveClose) => {
              ipv6Server!.close(() => resolveClose());
            })
          : Promise.resolve(),
      ]);
    },
  };
}
