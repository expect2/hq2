import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { runCli } from "../src/cli/index.js";
import { runPageCli } from "../src/cli/page.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import {
  parseViewerSurface,
  readOperatorViewerSurface,
  VIEWER_SURFACES,
  writeOperatorViewerSurface,
} from "../src/daemon/viewer-pref.js";
import {
  isLoopbackRemoteAddress,
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
} from "../src/pages/index.js";
import { formatOsc8Link, supportsOsc8Hyperlinks } from "../src/shared/osc8.js";
import {
  buildOsascriptAuthScript,
  decodeVarint,
  encodeVarint,
  ItermViewer,
  parseOsascriptCookieAndKey,
  sanitizeItermSessionId,
} from "../src/tui/viewer/iterm-viewer.js";
import { createReviewUrlOpener } from "../src/tui/viewer/mac-viewer.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ADA: PageActor = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const BEN: PageActor = { actorId: "human:ben", kind: "human", handle: "ben", displayName: "Ben" };
const AGENT_FABLE: PageActor = {
  actorId: "agent:fable",
  kind: "agent",
  handle: "fable",
  harness: "claude",
};

// ── Minimal Protobuf helpers for the mock iTerm2 Unix-socket server ──────────────────────────────

function pbTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType);
}
function pbVarint(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([pbTag(fieldNumber, 0), encodeVarint(value)]);
}
function pbBytes(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([pbTag(fieldNumber, 2), encodeVarint(payload.length), payload]);
}
function pbString(fieldNumber: number, value: string): Buffer {
  return pbBytes(fieldNumber, Buffer.from(value, "utf8"));
}

interface ParsedMockClientMessage {
  id: number;
  kind: "list_sessions" | "create_tab" | "focus" | "unknown";
  createTab?: {
    profileName?: string;
    windowId?: string;
    selectTab?: boolean;
    customProfileProperties: Array<{ key: string; jsonValue: string }>;
  };
}

function parseFields(buf: Buffer): Array<{ field: number; wire: number; val: number | Buffer }> {
  const out: Array<{ field: number; wire: number; val: number | Buffer }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const t = decodeVarint(buf, offset);
    offset = t.nextOffset;
    const field = Math.floor(t.value / 8);
    const wire = t.value & 0x07;
    if (wire === 0) {
      const v = decodeVarint(buf, offset);
      offset = v.nextOffset;
      out.push({ field, wire, val: v.value });
    } else if (wire === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.nextOffset;
      out.push({ field, wire, val: buf.subarray(offset, offset + len.value) });
      offset += len.value;
    } else if (wire === 1) {
      out.push({ field, wire, val: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 5) {
      out.push({ field, wire, val: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`Unexpected wire type ${wire}`);
    }
  }
  return out;
}

function parseMockClientMessage(buf: Buffer): ParsedMockClientMessage {
  let id = 0;
  let kind: ParsedMockClientMessage["kind"] = "unknown";
  let createTab: ParsedMockClientMessage["createTab"];

  for (const f of parseFields(buf)) {
    if (f.field === 1 && typeof f.val === "number") {
      id = f.val;
    } else if (f.field === 106) {
      kind = "list_sessions";
    } else if (f.field === 117) {
      kind = "focus";
    } else if (f.field === 108 && Buffer.isBuffer(f.val)) {
      kind = "create_tab";
      const parsed: NonNullable<ParsedMockClientMessage["createTab"]> = {
        customProfileProperties: [],
      };
      for (const cf of parseFields(f.val)) {
        if (cf.field === 1 && Buffer.isBuffer(cf.val)) parsed.profileName = cf.val.toString("utf8");
        else if (cf.field === 2 && Buffer.isBuffer(cf.val)) parsed.windowId = cf.val.toString("utf8");
        else if (cf.field === 6 && typeof cf.val === "number") parsed.selectTab = cf.val === 1;
        else if (cf.field === 5 && Buffer.isBuffer(cf.val)) {
          let key = "";
          let jsonValue = "";
          for (const pf of parseFields(cf.val)) {
            if (pf.field === 1 && Buffer.isBuffer(pf.val)) key = pf.val.toString("utf8");
            else if (pf.field === 2 && Buffer.isBuffer(pf.val)) jsonValue = pf.val.toString("utf8");
          }
          parsed.customProfileProperties.push({ key, jsonValue });
        }
      }
      createTab = parsed;
    }
  }
  return { id, kind, createTab };
}

function encodeMockListSessionsResponse(
  id: number,
  windows: Array<{ windowId: string; sessionIds: string[] }>,
): Buffer {
  const winBufs = windows.map((w) => {
    const links = w.sessionIds.map((sid) => {
      const sessionSummary = pbString(1, sid);
      return pbBytes(2, pbBytes(1, sessionSummary)); // SplitTreeNode.links -> SplitTreeLink.session
    });
    const splitTreeNode = Buffer.concat(links);
    const tab = pbBytes(1, splitTreeNode); // Tab.root
    return Buffer.concat([pbBytes(1, tab), pbString(2, w.windowId)]);
  });
  const listResp = Buffer.concat(winBufs.map((wb) => pbBytes(1, wb)));
  return Buffer.concat([pbVarint(1, id), pbBytes(106, listResp)]);
}

function encodeMockFocusResponse(
  id: number,
  windows: Array<{ windowStatus: number; windowId: string }>,
): Buffer {
  const notifs = windows.map((w) => {
    const winMsg = Buffer.concat([pbVarint(1, w.windowStatus), pbString(2, w.windowId)]);
    return pbBytes(1, pbBytes(2, winMsg)); // FocusResponse.notifications -> FocusChangedNotification.window
  });
  return Buffer.concat([pbVarint(1, id), pbBytes(117, Buffer.concat(notifs))]);
}

function encodeMockCreateTabResponse(
  id: number,
  resp: { status: number; windowId?: string; tabId?: string; sessionId?: string },
): Buffer {
  const parts: Buffer[] = [pbVarint(1, resp.status)];
  if (resp.windowId) parts.push(pbString(2, resp.windowId));
  if (resp.tabId) parts.push(pbString(3, resp.tabId));
  if (resp.sessionId) parts.push(pbString(4, resp.sessionId));
  return Buffer.concat([pbVarint(1, id), pbBytes(108, Buffer.concat(parts))]);
}

function encodeMockErrorResponse(id: number, error: string): Buffer {
  return Buffer.concat([pbVarint(1, id), pbString(2, error)]);
}

async function startMockItermServer(
  onMessage: (
    msg: ParsedMockClientMessage,
    send: (buf: Buffer) => void,
    reqHeaders: IncomingMessage["headers"],
  ) => void,
  opts?: {
    authorizeUpgrade?: (req: IncomingMessage) => boolean | number;
  },
): Promise<{
  socketPath: string;
  handshakes: Array<IncomingMessage["headers"]>;
  messages: ParsedMockClientMessage[];
}> {
  const dir = makeTempDir("hq2-iterm-");
  const socketPath = join(dir, "api.sock");
  const handshakes: Array<IncomingMessage["headers"]> = [];
  const messages: ParsedMockClientMessage[] = [];

  const httpServer = createHttpServer();
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("api.iterm2.com") ? "api.iterm2.com" : false),
  });

  httpServer.on("upgrade", (req, socket, head) => {
    handshakes.push(req.headers);
    if (opts?.authorizeUpgrade) {
      const verdict = opts.authorizeUpgrade(req);
      if (verdict !== true) {
        const code = typeof verdict === "number" ? verdict : 401;
        socket.write(`HTTP/1.1 ${code} Unauthorized\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws, req) => {
    ws.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const parsed = parseMockClientMessage(buf);
      messages.push(parsed);
      onMessage(parsed, (reply) => ws.send(reply), req.headers);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(socketPath, () => resolveListen());
  });

  cleanups.push(async () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => httpServer.close(() => r()));
  });

  return { socketPath, handshakes, messages };
}

// ── (a) Stable local Page launch URL tests ───────────────────────────────────────────────────────

describe("Living Pages stable local launch URLs", () => {
  it("mints a stable reusable loopback launch URL, sets HttpOnly SameSite=Strict cookies on repeated clicks, and enforces revocation/auth invariants", async () => {
    const dataDir = makeTempDir("hq2-pages-launch-");
    const store = new PageAuthorityStore({ dataDir });
    const server = new PageAuthorityServer({ store, host: "127.0.0.1", port: 0 });
    const started = await server.start();
    cleanups.push(() => server.close());

    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-launch",
      title: "Launch Spec",
    });
    const otherPage = await store.createPrivatePage(ADA, {
      workspaceId: "ws-launch",
      title: "Other Spec",
    });

    // Existing invariants: unauthenticated GET /p/:pageId stays 401 and ?token= stays 401 query_token_forbidden
    const unauthResp = await fetch(`${started.url}/p/${encodeURIComponent(page.pageId)}`, {
      redirect: "manual",
    });
    expect(unauthResp.status).toBe(401);

    const adaToken = server.issueSessionToken(ADA);
    const queryTokResp = await fetch(
      `${started.url}/p/${encodeURIComponent(page.pageId)}?token=${encodeURIComponent(adaToken)}`,
      { redirect: "manual" },
    );
    expect(queryTokResp.status).toBe(401);
    const queryTokBody = (await queryTokResp.json()) as { error?: { code?: string } };
    expect(queryTokBody.error?.code).toBe("query_token_forbidden");

    // Existing one-time /redeem?code= stays single-use
    const redeemUrl = server.mintBrowserRedeemUrl(ADA, page.pageId)!;
    const redeemFirst = await fetch(redeemUrl, { redirect: "manual" });
    expect(redeemFirst.status).toBe(302);
    const redeemSecond = await fetch(redeemUrl, { redirect: "manual" });
    expect(redeemSecond.status).toBe(401);

    // Agent mint is rejected with 403
    expect(() => server.mintLocalLaunchUrl(AGENT_FABLE, page.pageId)).toThrow(/human/i);
    const agentToken = server.issueSessionToken(AGENT_FABLE);
    const agentHttpMint = await fetch(`${started.url}/api/pages/mint-launch-url`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pageId: page.pageId }),
    });
    expect(agentHttpMint.status).toBe(403);

    // Minting twice returns the exact same stable launch URL with lnch_<32 hex>
    const url1 = server.mintLocalLaunchUrl(ADA, page.pageId)!;
    const url2 = server.mintLocalLaunchUrl(ADA, page.pageId)!;
    expect(url1).toBe(url2);
    expect(url1).toMatch(
      new RegExp(`^${started.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/p/${page.pageId}/launch/lnch_[0-9a-f]{32}$`),
    );

    // Authenticated POST /api/pages/mint-launch-url returns the same stable URL for ADA
    const httpMintResp = await fetch(`${started.url}/api/pages/mint-launch-url`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adaToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pageId: page.pageId }),
    });
    expect(httpMintResp.status).toBe(200);
    const httpMintBody = (await httpMintResp.json()) as { url: string; pageId: string; title: string };
    expect(httpMintBody).toEqual({ url: url1, pageId: page.pageId, title: "Launch Spec" });

    // Clicking multiple times succeeds each time, issues a fresh HttpOnly SameSite=Strict cookie,
    // and responds 302 -> /p/:pageId with Cache-Control: no-store and Referrer-Policy: no-referrer
    const click1 = await fetch(url1, { redirect: "manual" });
    expect(click1.status).toBe(302);
    expect(click1.headers.get("location")).toBe(`/p/${encodeURIComponent(page.pageId)}`);
    expect(click1.headers.get("cache-control")).toBe("no-store");
    expect(click1.headers.get("referrer-policy")).toBe("no-referrer");
    const cookie1 = click1.headers.get("set-cookie") ?? "";
    expect(cookie1).toContain("hq2_page_session=");
    expect(cookie1).toContain("HttpOnly");
    expect(cookie1).toContain("SameSite=Strict");

    const click2 = await fetch(url1, { redirect: "manual" });
    expect(click2.status).toBe(302);
    const cookie2 = click2.headers.get("set-cookie") ?? "";
    expect(cookie2).toContain("hq2_page_session=");
    expect(cookie2).not.toBe(cookie1); // fresh session token each click

    // Following redirect with the minted cookie loads GET /p/:pageId (200)
    const cookiePair = cookie2.split(";")[0]!;
    const loadedPage = await fetch(`${started.url}/p/${encodeURIComponent(page.pageId)}`, {
      headers: { Cookie: cookiePair },
    });
    expect(loadedPage.status).toBe(200);
    expect(await loadedPage.text()).toContain("Launch Spec");

    // Invalid launchId or wrong pageId -> 401
    const launchId = url1.split("/launch/")[1]!;
    const badIdResp = await fetch(
      `${started.url}/p/${encodeURIComponent(page.pageId)}/launch/lnch_${"0".repeat(32)}`,
      { redirect: "manual" },
    );
    expect(badIdResp.status).toBe(401);

    const wrongPageResp = await fetch(
      `${started.url}/p/${encodeURIComponent(otherPage.pageId)}/launch/${launchId}`,
      { redirect: "manual" },
    );
    expect(wrongPageResp.status).toBe(401);

    // Non-loopback remoteAddress -> 403 loopback_required
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackRemoteAddress("192.168.1.2")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);

    const rawHttpServer = (server as unknown as { server: HttpServer }).server;
    const nonLoopbackResult = await new Promise<{ statusCode: number; body: string }>((resolveReq) => {
      const fakeReq = Object.assign(new EventEmitter(), {
        method: "GET",
        url: `/p/${encodeURIComponent(page.pageId)}/launch/${launchId}`,
        headers: { host: `127.0.0.1:${started.port}` },
        socket: { remoteAddress: "10.20.30.40" },
      }) as unknown as IncomingMessage;
      let statusCode = 0;
      const chunks: Buffer[] = [];
      const fakeRes = {
        writeHead(code: number) {
          statusCode = code;
          return this;
        },
        end(chunk?: string | Buffer) {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          resolveReq({ statusCode, body: Buffer.concat(chunks).toString("utf8") });
        },
      } as unknown as ServerResponse;
      rawHttpServer.emit("request", fakeReq, fakeRes);
    });
    expect(nonLoopbackResult.statusCode).toBe(403);
    expect(JSON.parse(nonLoopbackResult.body)).toMatchObject({
      error: { code: "loopback_required" },
    });

    // Invited human Ben gets a launch URL, then Ada revokes Ben -> clicking Ben's launch URL returns 403!
    const invite = await store.createInvite(ADA, page.pageId, {
      invitedUserId: BEN.actorId,
      invitedHandle: BEN.handle,
      role: "editor",
    });
    await store.redeemInvite(BEN, invite.token);
    const benUrl = server.mintLocalLaunchUrl(BEN, page.pageId)!;
    const benBeforeRevoke = await fetch(benUrl, { redirect: "manual" });
    expect(benBeforeRevoke.status).toBe(302);

    await store.removeMember(ADA, page.pageId, BEN.actorId);
    const benAfterRevoke = await fetch(benUrl, { redirect: "manual" });
    expect(benAfterRevoke.status).toBe(403);

    // Expired launch URL returns 401
    const shortUrl = server.mintLocalLaunchUrl(ADA, otherPage.pageId, 20)!;
    await new Promise((r) => setTimeout(r, 40));
    const expiredResp = await fetch(shortUrl, { redirect: "manual" });
    expect(expiredResp.status).toBe(401);
  });

  it("daemon page.mintLaunchUrl supports embedded authority, forwards to external authority, and rejects agent callers", async () => {
    const hq2Home = makeTempDir("hq2-daemon-launch-");
    const daemon = new Hq2Daemon({
      hq2Home,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const created = (await daemon.handleRpcRequest("page.createPrivate", {
      workspaceId: "ws-d",
      title: "Daemon Page",
      operatorId: ADA.actorId,
      operatorHandle: ADA.handle,
    })) as { pageId: string; title: string };

    // Agent session caller is blocked
    await expect(
      daemon.handleRpcRequest("page.mintLaunchUrl", {
        pageId: created.pageId,
        callerSessionId: "sess-agent-1",
      }),
    ).rejects.toThrow(/human operator/i);

    // Operator mints stable launch URL twice -> identical URL
    const first = (await daemon.handleRpcRequest("page.mintLaunchUrl", {
      pageId: created.pageId,
      operatorId: ADA.actorId,
      operatorHandle: ADA.handle,
    })) as { url: string; pageId: string; title: string };
    const second = (await daemon.handleRpcRequest("page.mintLaunchUrl", {
      pageId: created.pageId,
      operatorId: ADA.actorId,
      operatorHandle: ADA.handle,
    })) as { url: string; pageId: string; title: string };

    expect(first.url).toBe(second.url);
    expect(first.pageId).toBe(created.pageId);
    expect(first.title).toBe("Daemon Page");
    expect(first.url).toMatch(/\/launch\/lnch_[0-9a-f]{32}$/);

    // External live authority forwarding: spin up standalone PageAuthorityServer on a second home's pagesDir
    const hq2HomeExt = makeTempDir("hq2-daemon-ext-");
    const extPagesDir = join(hq2HomeExt, "pages");
    const extStore = new PageAuthorityStore({ dataDir: extPagesDir });
    const extServer = new PageAuthorityServer({ store: extStore, host: "127.0.0.1", port: 0 });
    const extStarted = await extServer.start();
    cleanups.push(() => extServer.close());

    const extPage = await extStore.createPrivatePage(ADA, {
      workspaceId: "ws-ext",
      title: "External Authority Page",
    });

    const daemon2 = new Hq2Daemon({
      hq2Home: hq2HomeExt,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon2.shutdown({ stopSessions: false }));

    const forwarded = (await daemon2.handleRpcRequest("page.mintLaunchUrl", {
      pageId: extPage.pageId,
      operatorId: ADA.actorId,
      operatorHandle: ADA.handle,
    })) as { url: string; pageId: string; title: string };
    expect(forwarded.url.startsWith(`${extStarted.url}/p/${extPage.pageId}/launch/lnch_`)).toBe(true);
    expect(forwarded.title).toBe("External Authority Page");
  });
});

// ── (b) OSC 8 hyperlink formatter tests ──────────────────────────────────────────────────────────

describe("OSC 8 hyperlink formatter", () => {
  it("emits valid OSC 8 sequence on TTY and plain URL when piped or disabled", () => {
    const url = "http://127.0.0.1:4317/p/page_123/launch/lnch_abcdef";
    expect(supportsOsc8Hyperlinks({}, true)).toBe(true);
    expect(supportsOsc8Hyperlinks({}, false)).toBe(false);
    expect(supportsOsc8Hyperlinks({ TERM: "dumb" }, true)).toBe(false);
    expect(supportsOsc8Hyperlinks({ NO_HYPERLINKS: "1" }, true)).toBe(false);
    expect(supportsOsc8Hyperlinks({ FORCE_HYPERLINK: "0" }, true)).toBe(false);
    expect(supportsOsc8Hyperlinks({ FORCE_HYPERLINK: "1" }, false)).toBe(true);

    expect(formatOsc8Link(url, "Open Page", { isTTY: true, env: {} })).toBe(
      `\x1b]8;;${url}\x07Open Page\x1b]8;;\x07`,
    );
    expect(formatOsc8Link(url, "Open Page", { isTTY: false, env: {} })).toBe(url);
    expect(formatOsc8Link(url, "Open Page", { enabled: false })).toBe(url);
  });

  it("strips ASCII control characters from both url and label to prevent escape injection", () => {
    const dirtyUrl = "http://127.0.0.1:4317/p/page_1\x1b]52;c;evil\x07\r\n\x00\x7f";
    const dirtyLabel = "Spec\x1b[31mRed\x07\nLine\x7f";
    const expectedUrl = "http://127.0.0.1:4317/p/page_1]52;c;evil";
    const expectedLabel = "Spec[31mRedLine";

    expect(formatOsc8Link(dirtyUrl, dirtyLabel, { enabled: true })).toBe(
      `\x1b]8;;${expectedUrl}\x07${expectedLabel}\x1b]8;;\x07`,
    );
    expect(formatOsc8Link(dirtyUrl, dirtyLabel, { enabled: false })).toBe(expectedUrl);
  });
});

// ── (c) viewer-pref & createReviewUrlOpener tests for `iterm` ────────────────────────────────────

describe("iterm viewer-surface preference and opener routing", () => {
  it("parses, saves, and exposes 'iterm' in viewer-pref and hq2 config viewer-surface", async () => {
    expect(VIEWER_SURFACES).toEqual(["viewer", "browser", "iterm"]);
    expect(parseViewerSurface("iterm")).toBe("iterm");
    expect(parseViewerSurface("  ITERM ")).toBe("iterm");
    expect(parseViewerSurface("unknown")).toBeUndefined();

    const dir = makeTempDir("hq2-iterm-pref-");
    const prefPath = join(dir, "viewer.json");
    expect(writeOperatorViewerSurface("iterm", { prefPath })).toEqual({ prefPath, surface: "iterm" });
    expect(
      readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "darwin", env: {} }),
    ).toMatchObject({ surface: "iterm", source: "preference", saved: "iterm" });

    // CLI `hq2 config viewer-surface iterm`
    const savedEnv = {
      HOME: process.env.HOME,
      HQ2_HOME: process.env.HQ2_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      HQ2_PREVIEW: process.env.HQ2_PREVIEW,
      HQ2_VIEWER_PREF_PATH: process.env.HQ2_VIEWER_PREF_PATH,
      HQ2_VIEWER_SURFACE: process.env.HQ2_VIEWER_SURFACE,
    };
    cleanups.push(() => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    process.env.HOME = dir;
    process.env.XDG_CONFIG_HOME = join(dir, "xdg");
    delete process.env.HQ2_HOME;
    delete process.env.HQ2_PREVIEW;
    delete process.env.HQ2_VIEWER_PREF_PATH;
    delete process.env.HQ2_VIEWER_SURFACE;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    await runCli(["config", "viewer-surface", "iterm"]);
    const cliPrefPath = join(dir, "xdg", "hq2", "viewer.json");
    expect(JSON.parse(readFileSync(cliPrefPath, "utf8"))).toEqual({ version: 1, surface: "iterm" });
    logSpy.mockClear();
    await runCli(["config", "viewer-surface"]);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("iterm (preference)");
  });

  it("routes local URLs to itermViewer on darwin and falls back cleanly on failure, non-darwin, or non-local URLs", async () => {
    const localUrl = "http://127.0.0.1:4317/p/page_1/launch/lnch_1234";

    // Happy path: darwin + surface=iterm + local URL
    const itermOk = { open: vi.fn(async () => ({ ok: true as const, windowId: "win-1", tabId: "tab-1" })) };
    const browserOk = vi.fn(() => true);
    const openOk = createReviewUrlOpener({
      openInBrowser: browserOk,
      readSurface: () => "iterm",
      itermViewer: itermOk,
      platform: "darwin",
    });
    expect(openOk(localUrl)).toBe(true);
    await Promise.resolve();
    expect(itermOk.open).toHaveBeenCalledWith(localUrl);
    expect(browserOk).not.toHaveBeenCalled();

    // Failure path: itermViewer returns { ok: false } -> logs, notifies, and falls back to browser
    const logs: string[] = [];
    const notices: string[] = [];
    const itermFail = { open: vi.fn(async () => ({ ok: false as const, error: "socket missing" })) };
    const browserFail = vi.fn(() => true);
    const openFail = createReviewUrlOpener({
      openInBrowser: browserFail,
      readSurface: () => "iterm",
      itermViewer: itermFail,
      platform: "darwin",
      log: (m) => logs.push(m),
      notify: (m) => notices.push(m),
    });
    expect(openFail(localUrl)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(browserFail).toHaveBeenCalledWith(localUrl);
    expect(logs.some((l) => l.includes("socket missing"))).toBe(true);
    expect(notices.some((n) => n.includes("socket missing"))).toBe(true);

    // Non-darwin and non-local URLs bypass itermViewer and go straight to browser
    const itermUnused = { open: vi.fn(async () => ({ ok: true as const })) };
    const browserOther = vi.fn(() => true);
    createReviewUrlOpener({
      openInBrowser: browserOther,
      readSurface: () => "iterm",
      itermViewer: itermUnused,
      platform: "linux",
    })(localUrl);
    createReviewUrlOpener({
      openInBrowser: browserOther,
      readSurface: () => "iterm",
      itermViewer: itermUnused,
      platform: "darwin",
    })("https://example.com/docs");
    expect(itermUnused.open).not.toHaveBeenCalled();
    expect(browserOther).toHaveBeenCalledTimes(2);
  });
});

// ── (d) ItermViewer wire protocol against a real local Unix-socket WebSocket mock server ─────────

describe("ItermViewer wire protocol over Unix-socket WebSocket", () => {
  it("parses AppleScript cookie/key output safely and builds sanitized reusable AppleScript auth requests", () => {
    expect(parseOsascriptCookieAndKey("cookie-abc key-xyz\n")).toEqual({
      cookie: "cookie-abc",
      key: "key-xyz",
    });
    expect(parseOsascriptCookieAndKey("only-one")).toBeNull();
    expect(parseOsascriptCookieAndKey("")).toBeNull();

    expect(sanitizeItermSessionId("w0t0p0:1234-ABCD")).toBe("w0t0p0:1234-ABCD");
    expect(sanitizeItermSessionId('bad"quote')).toBeUndefined();
    expect(sanitizeItermSessionId("bad\nnewline")).toBeUndefined();
    expect(sanitizeItermSessionId("bad\x1bctrl")).toBeUndefined();

    expect(buildOsascriptAuthScript("w0t0p0:1234-ABCD")).toBe(
      'tell application "iTerm2" to request cookie and key for app named "hq2" reusable true session id "w0t0p0:1234-ABCD"',
    );
    expect(buildOsascriptAuthScript(undefined)).toBe(
      'tell application "iTerm2" to request cookie and key for app named "hq2" reusable true',
    );
    expect(buildOsascriptAuthScript('w0t0p0:"inject')).toBe(
      'tell application "iTerm2" to request cookie and key for app named "hq2" reusable true',
    );
  });

  it("verifies handshake headers, targets window via ITERM_SESSION_ID, and sends Browser CreateTabRequest", async () => {
    const targetUrl = "http://127.0.0.1:4555/p/page_42/launch/lnch_1234567890abcdef1234567890abcdef";
    const mock = await startMockItermServer((msg, send) => {
      if (msg.kind === "list_sessions") {
        send(
          encodeMockListSessionsResponse(msg.id, [
            { windowId: "pty-window-other", sessionIds: ["AAAA-1111"] },
            { windowId: "pty-window-mine", sessionIds: ["BBBB-2222"] },
          ]),
        );
      } else if (msg.kind === "create_tab") {
        send(
          encodeMockCreateTabResponse(msg.id, {
            status: 0,
            windowId: msg.createTab?.windowId ?? "pty-window-default",
            tabId: "tab-99",
            sessionId: "sess-browser-99",
          }),
        );
      }
    });

    const authCachePath = join(makeTempDir("hq2-iterm-cache-"), "iterm2-auth.json");
    const viewer = new ItermViewer({
      platform: "darwin",
      socketPath: mock.socketPath,
      authCachePath,
      env: {
        ITERM2_COOKIE: "test-cookie-1",
        ITERM2_KEY: "test-key-1",
        ITERM_SESSION_ID: "w0t1p0:BBBB-2222",
      },
      timeoutMs: 3000,
    });

    const res = await viewer.open(targetUrl);
    expect(res).toEqual({
      ok: true,
      windowId: "pty-window-mine",
      tabId: "tab-99",
      sessionId: "sess-browser-99",
    });

    // Verify exact RFC 6455 handshake headers required by real iTerm2 3.7.7 API
    expect(mock.handshakes).toHaveLength(1);
    const hdrs = mock.handshakes[0]!;
    expect(hdrs["sec-websocket-protocol"]).toBe("api.iterm2.com");
    expect(hdrs["origin"]).toBe("ws://localhost/");
    expect(hdrs["x-iterm2-cookie"]).toBe("test-cookie-1");
    expect(hdrs["x-iterm2-key"]).toBe("test-key-1");
    expect(hdrs["x-iterm2-disable-auth-ui"]).toBe("true");
    expect(hdrs["x-iterm2-library-version"]).toBe("hq2 1.0");
    expect(hdrs["x-iterm2-advisory-name"]).toBe("hq2");

    // Verify Protobuf message sequence: ListSessionsRequest -> CreateTabRequest
    expect(mock.messages.map((m) => m.kind)).toEqual(["list_sessions", "create_tab"]);
    const createTab = mock.messages[1]!.createTab!;
    expect(createTab.windowId).toBe("pty-window-mine");
    expect(createTab.selectTab).toBe(true);
    expect(createTab.customProfileProperties).toEqual([
      { key: "Custom Command", jsonValue: '"Browser"' },
      { key: "Initial URL", jsonValue: JSON.stringify(targetUrl) },
    ]);
  });

  it("persists reusable cookie at 0o600, reuses it across instances, refreshes once on HTTP 401, and never leaks secrets in errors", async () => {
    const targetUrl = "http://127.0.0.1:4555/p/page_cache/launch/lnch_0123456789abcdef0123456789abcdef";
    const cacheDir = makeTempDir("hq2-iterm-authcache-");
    const authCachePath = join(cacheDir, "nested", "iterm2-auth.json");

    let validCookie = "reusable-cookie-v1";
    let validKey = "reusable-key-v1";

    const mock = await startMockItermServer(
      (msg, send) => {
        if (msg.kind === "list_sessions") {
          send(encodeMockListSessionsResponse(msg.id, [{ windowId: "win-1", sessionIds: ["SESSION-1"] }]));
        } else if (msg.kind === "focus") {
          send(encodeMockFocusResponse(msg.id, [{ windowStatus: 0, windowId: "win-1" }]));
        } else if (msg.kind === "create_tab") {
          send(
            encodeMockCreateTabResponse(msg.id, {
              status: 0,
              windowId: "win-1",
              tabId: "tab-cache",
              sessionId: "sess-cache",
            }),
          );
        }
      },
      {
        authorizeUpgrade: (req) => {
          return (
            req.headers["x-iterm2-cookie"] === validCookie &&
            req.headers["x-iterm2-key"] === validKey
          );
        },
      },
    );

    // (a) First instance requests reusable cookie and persists it with 0o600 permissions inside 0o700 dir
    const requestAuth1 = vi.fn(async () => ({ cookie: validCookie, key: validKey }));
    const viewer1 = new ItermViewer({
      platform: "darwin",
      socketPath: mock.socketPath,
      authCachePath,
      env: { ITERM_SESSION_ID: "w0t0p0:SESSION-1" },
      requestAuth: requestAuth1,
      timeoutMs: 3000,
    });
    const res1 = await viewer1.open(targetUrl);
    expect(res1).toEqual({ ok: true, windowId: "win-1", tabId: "tab-cache", sessionId: "sess-cache" });
    expect(requestAuth1).toHaveBeenCalledTimes(1);
    expect(requestAuth1).toHaveBeenCalledWith(30_000, "w0t0p0:SESSION-1");
    expect(statSync(join(cacheDir, "nested")).mode & 0o777).toBe(0o700);
    expect(statSync(authCachePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(authCachePath, "utf8"))).toEqual({
      cookie: "reusable-cookie-v1",
      key: "reusable-key-v1",
    });

    // (b) Second ItermViewer instance (simulating close & reopen) reuses cached cookie with ZERO requestAuth calls
    const requestAuth2 = vi.fn(async () => ({ cookie: "should-not-be-called", key: "nope" }));
    const viewer2 = new ItermViewer({
      platform: "darwin",
      socketPath: mock.socketPath,
      authCachePath,
      env: {},
      requestAuth: requestAuth2,
      timeoutMs: 3000,
    });
    const res2 = await viewer2.open(targetUrl);
    expect(res2).toEqual({ ok: true, windowId: "win-1", tabId: "tab-cache", sessionId: "sess-cache" });
    expect(requestAuth2).not.toHaveBeenCalled();

    // (c) Simulate iTerm2 revoking/expiring v1 cookie -> HTTP 401 invalidates stale cache, refreshes once, persists new 0o600 cookie, and succeeds
    validCookie = "reusable-cookie-v2";
    validKey = "reusable-key-v2";
    const requestAuth3 = vi.fn(async () => ({ cookie: validCookie, key: validKey }));
    const viewer3 = new ItermViewer({
      platform: "darwin",
      socketPath: mock.socketPath,
      authCachePath,
      env: {},
      requestAuth: requestAuth3,
      timeoutMs: 3000,
    });
    const res3 = await viewer3.open(targetUrl);
    expect(res3).toEqual({ ok: true, windowId: "win-1", tabId: "tab-cache", sessionId: "sess-cache" });
    expect(requestAuth3).toHaveBeenCalledTimes(1);
    expect(statSync(authCachePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(authCachePath, "utf8"))).toEqual({
      cookie: "reusable-cookie-v2",
      key: "reusable-key-v2",
    });

    // (d) Cookie and key NEVER appear in error strings even if the server echoes them in an error
    const secretCookie = "super-secret-cookie-999";
    const secretKey = "super-secret-key-888";
    const leakMock = await startMockItermServer((msg, send) => {
      if (msg.kind === "focus") send(encodeMockFocusResponse(msg.id, []));
      else if (msg.kind === "create_tab") {
        send(encodeMockErrorResponse(msg.id, `auth failed for ${secretCookie} / ${secretKey}`));
      }
    });
    const logs: string[] = [];
    const leakRes = await new ItermViewer({
      platform: "darwin",
      socketPath: leakMock.socketPath,
      authCachePath: join(cacheDir, "unused.json"),
      cookie: secretCookie,
      key: secretKey,
      env: {},
      log: (m) => logs.push(m),
    }).open(targetUrl);
    expect(leakRes.ok).toBe(false);
    if (!leakRes.ok) {
      expect(leakRes.error).not.toContain(secretCookie);
      expect(leakRes.error).not.toContain(secretKey);
      expect(leakRes.error).toContain("[redacted]");
    }
    expect(logs.join("\n")).not.toContain(secretCookie);
    expect(logs.join("\n")).not.toContain(secretKey);
  });

  it("falls back to FocusRequest window targeting when ITERM_SESSION_ID is absent and handles error status + retry on INVALID_WINDOW_ID", async () => {
    const targetUrl = "http://localhost:4555/p/page_7/launch/lnch_aaa";
    const cacheDir = makeTempDir("hq2-iterm-focus-");
    let createCalls = 0;
    const mock = await startMockItermServer((msg, send) => {
      if (msg.kind === "focus") {
        send(
          encodeMockFocusResponse(msg.id, [
            { windowStatus: 2, windowId: "win-resigned" },
            { windowStatus: 0, windowId: "win-focused" },
          ]),
        );
      } else if (msg.kind === "create_tab") {
        createCalls += 1;
        if (createCalls === 1) {
          // Simulate stale window -> INVALID_WINDOW_ID (2), client retries without window_id
          send(encodeMockCreateTabResponse(msg.id, { status: 2 }));
        } else {
          send(
            encodeMockCreateTabResponse(msg.id, {
              status: 0,
              windowId: "win-fallback",
              tabId: "tab-2",
              sessionId: "sess-2",
            }),
          );
        }
      }
    });

    const viewer = new ItermViewer({
      platform: "darwin",
      socketPath: mock.socketPath,
      authCachePath: join(cacheDir, "auth.json"),
      env: {},
      requestAuth: async () => ({ cookie: "osa-cookie", key: "osa-key" }),
      timeoutMs: 3000,
    });
    const res = await viewer.open(targetUrl);
    expect(res).toEqual({
      ok: true,
      windowId: "win-fallback",
      tabId: "tab-2",
      sessionId: "sess-2",
    });
    expect(mock.messages.map((m) => m.kind)).toEqual(["focus", "create_tab", "create_tab"]);
    expect(mock.messages[1]!.createTab?.windowId).toBe("win-focused");
    expect(mock.messages[2]!.createTab?.windowId).toBeUndefined();

    // Non-retryable error status (INVALID_PROFILE_NAME = 1) and ServerOriginatedMessage.error
    const errMock = await startMockItermServer((msg, send) => {
      if (msg.kind === "focus") {
        send(encodeMockFocusResponse(msg.id, []));
      } else if (msg.kind === "create_tab") {
        send(encodeMockCreateTabResponse(msg.id, { status: 1 }));
      }
    });
    const errViewer = new ItermViewer({
      platform: "darwin",
      socketPath: errMock.socketPath,
      authCachePath: join(cacheDir, "auth2.json"),
      cookie: "c",
      key: "k",
      env: {},
    });
    const errRes = await errViewer.open(targetUrl);
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) expect(errRes.error).toContain("INVALID_PROFILE_NAME");

    const apiErrMock = await startMockItermServer((msg, send) => {
      if (msg.kind === "focus") send(encodeMockFocusResponse(msg.id, []));
      else if (msg.kind === "create_tab") send(encodeMockErrorResponse(msg.id, "browser plugin disabled"));
    });
    const apiErrRes = await new ItermViewer({
      platform: "darwin",
      socketPath: apiErrMock.socketPath,
      authCachePath: join(cacheDir, "auth3.json"),
      cookie: "c",
      key: "k",
      env: {},
    }).open(targetUrl);
    expect(apiErrRes).toEqual({ ok: false, error: "iTerm2 API error: browser plugin disabled" });
  });

  it("handles server timeouts, non-local URLs, and missing socket cleanly without hanging", async () => {
    const cacheDir = makeTempDir("hq2-iterm-timeout-");
    // Silent mock server that never responds to any RPC
    const silentMock = await startMockItermServer(() => {
      // intentionally never reply
    });
    const start = Date.now();
    const timedOut = await new ItermViewer({
      platform: "darwin",
      socketPath: silentMock.socketPath,
      authCachePath: join(cacheDir, "auth.json"),
      cookie: "c",
      key: "k",
      env: {},
      timeoutMs: 150,
    }).open("http://127.0.0.1:4317/p/page_1/launch/lnch_timeout");
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error).toMatch(/timed out/i);
    expect(Date.now() - start).toBeLessThan(2000);

    // Non-local URL rejected immediately without calling requestAuth
    const authSpy = vi.fn(async () => ({ cookie: "c", key: "k" }));
    const nonLocal = await new ItermViewer({
      platform: "darwin",
      socketPath: silentMock.socketPath,
      authCachePath: join(cacheDir, "auth2.json"),
      requestAuth: authSpy,
    }).open("https://example.com/phish");
    expect(nonLocal.ok).toBe(false);
    expect(authSpy).not.toHaveBeenCalled();

    // Missing socket fails fast without calling requestAuth (avoids launching iTerm2 via osascript)
    const missing = await new ItermViewer({
      platform: "darwin",
      socketPath: join(makeTempDir("hq2-missing-"), "does-not-exist.sock"),
      authCachePath: join(cacheDir, "auth3.json"),
      requestAuth: authSpy,
    }).open("http://127.0.0.1:4317/p/page_1/launch/lnch_missing");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("socket not found");
    expect(authSpy).not.toHaveBeenCalled();
  });
});

// ── (e) CLI `hq2 page url` and `hq2 page open` behavior ──────────────────────────────────────────

describe("CLI hq2 page url and hq2 page open", () => {
  it("resolves pageId or threadId, formats OSC 8 vs plain/json, opens via configured or overridden surface, and blocks inside agent sessions", async () => {
    const dataDir = makeTempDir("hq2-cli-page-open-");
    const store = new PageAuthorityStore({ dataDir });
    const server = new PageAuthorityServer({ store, host: "127.0.0.1", port: 0 });
    const started = await server.start();
    cleanups.push(() => server.close());

    const privPage = await store.createPrivatePage(ADA, {
      workspaceId: "ws-cli",
      title: "CLI Launch Page",
    });

    // Also create a thread-bound page to verify <threadId> resolution
    store.setStandingTeamAdmission({
      teamId: "team-cli",
      workspaceId: "ws-cli",
      designatedHumanOwner: ADA,
      humanMembers: [{ actorId: ADA.actorId, handle: ADA.handle, role: "editor" }],
      agents: [],
      grantedBy: ADA.actorId,
      grantedAt: new Date().toISOString(),
    });
    const threadPage = await store.materializeThreadPage(ADA, {
      workspaceId: "ws-cli",
      source: "eng",
      threadId: "thr_launch_99",
      teamId: "team-cli",
      threadTitle: "Thread Launch Spec",
    });

    const adaToken = server.issueSessionToken(ADA);
    const remoteEnv: NodeJS.ProcessEnv = {
      HQ2_PAGE_URL: started.url,
      HQ2_PAGE_TOKEN: adaToken,
    };

    // 1. `hq2 page url <pageId>` on TTY prints OSC 8 clickable link with Page title as visible label (hiding lnch_ token)
    const ttyLines: string[] = [];
    await runPageCli(["url", privPage.pageId], {
      env: remoteEnv,
      stdoutIsTTY: true,
      stdout: (l) => ttyLines.push(l),
    });
    expect(ttyLines).toHaveLength(1);
    const expectedPrivUrl = server.mintLocalLaunchUrl(ADA, privPage.pageId)!;
    expect(ttyLines[0]).toBe(`\x1b]8;;${expectedPrivUrl}\x07CLI Launch Page\x1b]8;;\x07`);

    // 2. `hq2 page url <pageId> --plain` and piped (stdoutIsTTY=false) print plain URL
    const plainLines: string[] = [];
    await runPageCli(["url", privPage.pageId, "--plain"], {
      env: remoteEnv,
      stdoutIsTTY: true,
      stdout: (l) => plainLines.push(l),
    });
    expect(plainLines).toEqual([expectedPrivUrl]);

    const pipedLines: string[] = [];
    await runPageCli(["url", privPage.pageId], {
      env: remoteEnv,
      stdoutIsTTY: false,
      stdout: (l) => pipedLines.push(l),
    });
    expect(pipedLines).toEqual([expectedPrivUrl]);

    // 3. `hq2 page url <threadId> --json` resolves threadId -> bound pageId + launch URL
    const jsonLines: string[] = [];
    await runPageCli(["url", "thr_launch_99", "--json"], {
      env: remoteEnv,
      stdoutIsTTY: false,
      stdout: (l) => jsonLines.push(l),
    });
    const parsedJson = JSON.parse(jsonLines.join("\n")) as {
      ok: boolean;
      pageId: string;
      url: string;
      title: string;
    };
    expect(parsedJson.ok).toBe(true);
    expect(parsedJson.pageId).toBe(threadPage.pageId);
    expect(parsedJson.url).toMatch(new RegExp(`/p/${threadPage.pageId}/launch/lnch_[0-9a-f]{32}$`));

    // 4. `hq2 page open <threadId> --surface iterm` routes to itermViewer and prints OSC 8 link with Page title label
    const itermOpened: string[] = [];
    const browserOpened: string[] = [];
    const openLines: string[] = [];
    await runPageCli(["open", "thr_launch_99", "--surface", "iterm"], {
      env: remoteEnv,
      platform: "darwin",
      stdoutIsTTY: true,
      stdout: (l) => openLines.push(l),
      openInBrowser: (u) => {
        browserOpened.push(u);
        return true;
      },
      itermViewer: {
        open: async (u) => {
          itermOpened.push(u);
          return { ok: true, windowId: "w1", tabId: "t1" };
        },
      },
    });
    expect(itermOpened).toEqual([parsedJson.url]);
    expect(browserOpened).toEqual([]);
    expect(openLines[0]).toBe(`\x1b]8;;${parsedJson.url}\x07Thread Launch Spec\x1b]8;;\x07`);

    // 5. `hq2 page open <pageId> --surface browser` routes directly to browser
    await runPageCli(["open", privPage.pageId, "--surface", "browser", "--plain"], {
      env: remoteEnv,
      platform: "darwin",
      stdoutIsTTY: true,
      stdout: () => {},
      openInBrowser: (u) => {
        browserOpened.push(u);
        return true;
      },
      itermViewer: {
        open: async () => ({ ok: true }),
      },
    });
    expect(browserOpened).toEqual([expectedPrivUrl]);

    // 6. Invalid --surface throws clear error
    await expect(
      runPageCli(["open", privPage.pageId, "--surface", "nope"], {
        env: remoteEnv,
        stdout: () => {},
      }),
    ).rejects.toThrow(/Invalid --surface/);

    // 7. Blocked via assertNotBlockedInAgentSession in agent, assistant, and board-profile sessions
    await expect(
      runPageCli(["url", privPage.pageId], {
        env: { ...remoteEnv, HQ2_SESSION_ID: "sess-agent-1" },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Refused to run `hq2 page url` from inside an agent session/);
    await expect(
      runPageCli(["open", privPage.pageId], {
        env: { ...remoteEnv, HQ2_SESSION_ID: "sess-agent-1" },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Refused to run `hq2 page open` from inside an agent session/);
    await expect(
      runPageCli(["url", privPage.pageId], {
        env: { ...remoteEnv, HQ2_SESSION_KIND: "assistant" },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Refused to run `hq2 page url` from inside the hq2 Assistant session/);
    await expect(
      runPageCli(["open", privPage.pageId], {
        env: { ...remoteEnv, HQ2_SESSION_KIND: "assistant" },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Refused to run `hq2 page open` from inside the hq2 Assistant session/);
    await expect(
      runPageCli(["url", privPage.pageId], {
        env: { ...remoteEnv, HQ2_BOARD_PROFILE: "fable" },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Refused to run `hq2 page url` from inside an agent session/);
  });
});
