import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  AUTHORITY_LOCK_FILENAME,
  forwardToLiveAuthority,
  isLoopbackRemoteAddress,
  PageAuthorityError,
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
} from "../src/pages/index.js";
import { formatOsc8Link, supportsOsc8Hyperlinks } from "../src/shared/osc8.js";
import type { DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import {
  formatPageOpenErrorToast,
  PAGE_OPEN_FAILURE_TOAST,
  resolvePageOpenUrl,
  shouldFallbackToPageRedeemUrl,
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import {
  ItermViewer,
  redactLaunchUrl,
  type ItermExecFn,
} from "../src/tui/viewer/iterm-viewer.js";
import { createReviewUrlOpener } from "../src/tui/viewer/mac-viewer.js";
import { renderTui } from "./helpers/tui.js";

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

  it("enforces loopback origin when publicUrl is configured, forwards over localUrl, and rejects non-loopback listeners or callers", async () => {
    const dataDir = makeTempDir("hq2-pages-publicurl-");
    const store = new PageAuthorityStore({ dataDir });
    const server = new PageAuthorityServer({
      store,
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://pages.example.test",
    });
    const started = await server.start();
    cleanups.push(() => server.close());

    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-pub",
      title: "Public Origin Page",
    });

    // getBaseUrl() uses publicUrl, while getLocalLoopbackBaseUrl() and mintLocalLaunchUrl() always use the loopback listener
    expect(started.url).toBe("https://pages.example.test");
    const localBase = `http://127.0.0.1:${started.port}`;
    expect(server.getLocalLoopbackBaseUrl()).toBe(localBase);

    const launchUrl = server.mintLocalLaunchUrl(ADA, page.pageId)!;
    expect(launchUrl.startsWith(`${localBase}/p/${encodeURIComponent(page.pageId)}/launch/lnch_`)).toBe(true);
    expect(launchUrl).not.toContain("pages.example.test");

    // Loopback redemption succeeds cleanly against the bound local listener
    const click = await fetch(launchUrl, { redirect: "manual" });
    expect(click.status).toBe(302);
    expect(click.headers.get("location")).toBe(`/p/${encodeURIComponent(page.pageId)}`);

    // forwardToLiveAuthority talks directly to lock.localUrl (NOT https://pages.example.test) for page.mintLaunchUrl
    const fwd = await forwardToLiveAuthority<{ url: string; pageId: string; title: string }>(
      dataDir,
      "page.mintLaunchUrl",
      ADA,
      { pageId: page.pageId },
    );
    expect(fwd.forwarded).toBe(true);
    if (fwd.forwarded) {
      expect(fwd.result.url).toBe(launchUrl);
      expect(fwd.result.pageId).toBe(page.pageId);
    }

    // Ordinary service RPCs (e.g. page.list, page.read) continue using lock.url even when lock.localUrl is present
    const observedFetchUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      observedFetchUrls.push(String(input));
      return new Response(JSON.stringify({ result: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      await forwardToLiveAuthority(dataDir, "page.list", ADA, {});
      await forwardToLiveAuthority(dataDir, "page.read", ADA, { pageId: page.pageId });
    } finally {
      fetchSpy.mockRestore();
    }
    expect(observedFetchUrls).toEqual([
      "https://pages.example.test/api/service/rpc",
      "https://pages.example.test/api/service/rpc",
    ]);

    // When lock.url is reachable (live server) AND lock.localUrl is a failing https:// loopback listener:
    // 1) page.mintLaunchUrl hits ONLY lock.localUrl (never lock.url) and throws PageAuthorityError(local_launch_unavailable, 503)
    // 2) Taking exact new Error(caught.message) (plain Error crossing JSON-RPC with NO .code),
    //    shouldFallbackToPageRedeemUrl / resolvePageOpenUrl falls back cleanly to mintPageRedeemUrl over lock.url
    // 3) Ordinary page.read / page.list continue using lock.url and succeed
    const realLock = JSON.parse(readFileSync(join(dataDir, AUTHORITY_LOCK_FILENAME), "utf8")) as {
      serviceToken: string;
    };
    const tlsLockDir = makeTempDir("hq2-pages-tls-lock-");
    writeFileSync(
      join(tlsLockDir, AUTHORITY_LOCK_FILENAME),
      JSON.stringify({
        pid: process.pid,
        url: localBase, // reachable live authority endpoint
        localUrl: `https://127.0.0.1:${started.port}`, // plain HTTP listener -> loopback TLS handshake fails
        wsUrl: `ws://127.0.0.1:${started.port}`,
        serviceToken: realLock.serviceToken,
        startedAt: new Date().toISOString(),
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const origFetch = globalThis.fetch;
    const tlsFetchCalls: string[] = [];
    const tlsFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      tlsFetchCalls.push(String(input));
      return origFetch(input, init);
    });
    let tlsErr: unknown;
    try {
      await forwardToLiveAuthority(tlsLockDir, "page.mintLaunchUrl", ADA, { pageId: page.pageId });
    } catch (err) {
      tlsErr = err;
    } finally {
      tlsFetchSpy.mockRestore();
    }
    expect(tlsFetchCalls).toEqual([`https://127.0.0.1:${started.port}/api/service/rpc`]);
    expect(tlsErr).toBeInstanceOf(PageAuthorityError);
    expect((tlsErr as PageAuthorityError).code).toBe("local_launch_unavailable");
    expect((tlsErr as PageAuthorityError).statusCode).toBe(503);
    expect((tlsErr as PageAuthorityError).message).toContain("local_launch_unavailable:");

    // Exact plain Error text crossing daemon JSON-RPC (no `.code` property)
    const rpcSerializedErr = new Error((tlsErr as PageAuthorityError).message);
    expect("code" in rpcSerializedErr).toBe(false);
    expect(shouldFallbackToPageRedeemUrl(rpcSerializedErr)).toBe(true);

    const resolvedViaFallback = await resolvePageOpenUrl(
      {
        mintPageLaunchUrl: async () => {
          try {
            const r = await forwardToLiveAuthority<{ url: string; pageId: string }>(
              tlsLockDir,
              "page.mintLaunchUrl",
              ADA,
              { pageId: page.pageId },
            );
            if (!r.forwarded) throw new Error("not forwarded");
            return r.result;
          } catch (err) {
            throw new Error(err instanceof Error ? err.message : String(err));
          }
        },
        mintPageRedeemUrl: async ({ pageId }) => {
          const r = await forwardToLiveAuthority<{ url: string; pageId: string }>(
            tlsLockDir,
            "page.mintBrowserRedeemUrl",
            ADA,
            { pageId },
          );
          if (!r.forwarded) throw new Error("not forwarded");
          return r.result;
        },
      },
      page.pageId,
    );
    expect(resolvedViaFallback.pageId).toBe(page.pageId);
    expect(resolvedViaFallback.url).toContain(`/p/${encodeURIComponent(page.pageId)}/redeem?code=`);

    // Ordinary page.list & page.read continue using lock.url and succeed
    const listFwd = await forwardToLiveAuthority<Array<{ pageId: string }>>(
      tlsLockDir,
      "page.list",
      ADA,
      {},
    );
    expect(listFwd.forwarded).toBe(true);
    if (listFwd.forwarded) {
      expect(listFwd.result.some((p) => p.pageId === page.pageId)).toBe(true);
    }
    const readFwd = await forwardToLiveAuthority<{ pageId: string; title: string }>(
      tlsLockDir,
      "page.read",
      ADA,
      { pageId: page.pageId, includeBlocks: false },
    );
    expect(readFwd.forwarded).toBe(true);
    if (readFwd.forwarded) {
      expect(readFwd.result.title).toBe("Public Origin Page");
    }

    // Non-loopback HTTP caller to POST /api/pages/mint-launch-url is rejected with 403 loopback_required
    const adaToken = server.issueSessionToken(ADA);
    const rawHttpServer = (server as unknown as { server: HttpServer }).server;
    const nonLoopbackMint = await new Promise<{ statusCode: number; body: string }>((resolveReq) => {
      const fakeReq = Object.assign(new EventEmitter(), {
        method: "POST",
        url: "/api/pages/mint-launch-url",
        headers: {
          host: `127.0.0.1:${started.port}`,
          authorization: `Bearer ${adaToken}`,
          "content-type": "application/json",
        },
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
      process.nextTick(() => {
        fakeReq.emit("data", Buffer.from(JSON.stringify({ pageId: page.pageId })));
        fakeReq.emit("end");
      });
    });
    expect(nonLoopbackMint.statusCode).toBe(403);
    expect(JSON.parse(nonLoopbackMint.body)).toMatchObject({
      error: { code: "loopback_required" },
    });

    // Non-loopback bound listener returns local_launch_unavailable (400)
    const nonLoopbackServer = new PageAuthorityServer({
      store,
      host: "10.0.0.5",
      port: 0,
    });
    (nonLoopbackServer as unknown as { boundPort: number }).boundPort = 4455;
    expect(nonLoopbackServer.getLocalLoopbackBaseUrl()).toBeNull();
    expect(() => nonLoopbackServer.mintLocalLaunchUrl(ADA, page.pageId)).toThrow(
      /loopback-bound Page Authority listener/i,
    );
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

// ── (d) ItermViewer bundled `it2` CLI + ephemeral 0o600 Dynamic Profile tests ────────────────────

describe("ItermViewer (bundled it2 CLI + ephemeral Dynamic Profile)", () => {
  it("writes a 0o600 Dynamic Profile, polls profile list via a real stub it2 executable, opens tab in ITERM_SESSION_ID window, and deletes temp profile in finally", async () => {
    const targetUrl = "http://127.0.0.1:4555/p/page_42/launch/lnch_1234567890abcdef1234567890abcdef";
    const root = makeTempDir("hq2-it2-stub-");
    const dynamicProfilesDir = join(root, "DynamicProfiles");
    const callsLogPath = join(root, "it2-calls.jsonl");
    const observedProfilePath = join(root, "observed-profile.json");
    const stubBin = join(root, "fake-it2");

    // Real executable Node/Bun stub simulating iTerm2's bundled `it2` CLI
    const stubScript = [
      `#!${process.execPath}`,
      `import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `const args = process.argv.slice(2);`,
      `const dpDir = ${JSON.stringify(dynamicProfilesDir)};`,
      `const callsLog = ${JSON.stringify(callsLogPath)};`,
      `const obsPath = ${JSON.stringify(observedProfilePath)};`,
      `appendFileSync(callsLog, JSON.stringify(args) + "\\n");`,
      `if (args[0] === "profile" && args[1] === "list") {`,
      `  const files = readdirSync(dpDir).filter((f) => f.endsWith(".json"));`,
      `  for (const f of files) {`,
      `    const full = join(dpDir, f);`,
      `    const raw = JSON.parse(readFileSync(full, "utf8"));`,
      `    const mode = statSync(full).mode & 0o777;`,
      `    writeFileSync(obsPath, JSON.stringify({ file: f, mode, content: raw }));`,
      `    for (const p of raw.Profiles || []) console.log(p.Name + "  " + p.Guid);`,
      `  }`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === "session" && args[1] === "list" && args[2] === "--json") {`,
      `  console.log(JSON.stringify([`,
      `    { id: "AAAA-1111", window_id: "pty-window-other" },`,
      `    { id: "BBBB-2222", window_id: "pty-window-mine" }`,
      `  ]));`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === "tab" && args[1] === "new") {`,
      `  console.log("Created new tab: tab-99");`,
      `  process.exit(0);`,
      `}`,
      `process.stderr.write("unexpected args: " + args.join(" ") + "\\n");`,
      `process.exit(1);`,
    ].join("\n");
    writeFileSync(stubBin, `${stubScript}\n`, { encoding: "utf8", mode: 0o755 });
    chmodSync(stubBin, 0o755);

    const viewer = new ItermViewer({
      platform: "darwin",
      it2BinPath: stubBin,
      dynamicProfilesDir,
      env: { ITERM_SESSION_ID: "w0t1p0:BBBB-2222" },
      pollIntervalMs: 10,
      // The stub is a Bun script; under full-suite load it can take seconds to start.
      profilePollTimeoutMs: 20_000,
      commandTimeoutMs: 20_000,
    });

    const res = await viewer.open(targetUrl);
    expect(res).toEqual({ ok: true, windowId: "pty-window-mine", tabId: "tab-99" });

    // Dynamic Profile was written with 0o600 permissions inside 0o700 dir with exact Browser fields
    expect(statSync(dynamicProfilesDir).mode & 0o777).toBe(0o700);
    const observed = JSON.parse(readFileSync(observedProfilePath, "utf8")) as {
      file: string;
      mode: number;
      content: { Profiles: Array<Record<string, unknown>> };
    };
    expect(observed.file).toMatch(/^hq2-open-[0-9a-f-]+\.json$/);
    expect(observed.mode).toBe(0o600);
    expect(observed.content.Profiles).toHaveLength(1);
    const prof = observed.content.Profiles[0]!;
    expect(prof["Custom Command"]).toBe("Browser");
    expect(prof["Initial URL"]).toBe(targetUrl);
    expect(String(prof.Name)).toMatch(/^hq2 Review [0-9a-f]{8}$/);
    expect(String(prof.Guid)).toMatch(/^hq2-open-[0-9a-f-]+$/);

    // Exact it2 command sequence
    const calls = readFileSync(callsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    expect(calls).toEqual([
      ["profile", "list"],
      ["session", "list", "--json"],
      ["tab", "new", "--window", "pty-window-mine", "--profile", String(prof.Name)],
    ]);

    // Temp Dynamic Profile JSON file (and any .tmp file) is ALWAYS deleted in finally -> zero leftover files!
    expect(readdirSync(dynamicProfilesDir)).toEqual([]);
  });

  it("falls through ITERM_SESSION_ID -> app get-focus -> window list -> window new (and retries window new on stale window)", async () => {
    const targetUrl = "http://localhost:4555/p/page_7/launch/lnch_abcdef1234567890abcdef1234567890";
    const dynamicProfilesDir = join(makeTempDir("hq2-it2-cascade-"), "DynamicProfiles");

    const readCurrentGuid = () => {
      const files = readdirSync(dynamicProfilesDir).filter((f) => f.endsWith(".json"));
      const parsed = JSON.parse(readFileSync(join(dynamicProfilesDir, files[0]!), "utf8")) as {
        Profiles: Array<{ Guid: string; Name: string }>;
      };
      return parsed.Profiles[0]!;
    };

    // Case 1: No ITERM_SESSION_ID -> uses `app get-focus` (`Current window: pty-focused-1`)
    const calls1: string[][] = [];
    const execFocus: ItermExecFn = async (_bin, args) => {
      calls1.push(args);
      if (args[0] === "profile" && args[1] === "list") {
        const p = readCurrentGuid();
        return { stdout: `${p.Name}  ${p.Guid}\n`, stderr: "" };
      }
      if (args[0] === "app" && args[1] === "get-focus") {
        return { stdout: "Current window: pty-focused-1\n", stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "new") {
        return { stdout: "Created new tab: tab-focus-1\n", stderr: "" };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const res1 = await new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      env: {},
      execIt2: execFocus,
      pollIntervalMs: 10,
    }).open(targetUrl);
    expect(res1).toEqual({ ok: true, windowId: "pty-focused-1", tabId: "tab-focus-1" });
    expect(calls1.map((c) => c.slice(0, 2))).toEqual([
      ["profile", "list"],
      ["app", "get-focus"],
      ["tab", "new"],
    ]);
    expect(readdirSync(dynamicProfilesDir)).toEqual([]);

    // Case 2: `app get-focus` has no window -> falls back to `window list`; then `tab new` fails with `No such window` -> retries with `window new`
    const calls2: string[][] = [];
    const execWinListAndRetry: ItermExecFn = async (_bin, args) => {
      calls2.push(args);
      if (args[0] === "profile" && args[1] === "list") {
        const p = readCurrentGuid();
        return { stdout: `${p.Name}  ${p.Guid}\n`, stderr: "" };
      }
      if (args[0] === "app" && args[1] === "get-focus") {
        return { stdout: "Current window: (none)\n", stderr: "" };
      }
      if (args[0] === "window" && args[1] === "list") {
        return { stdout: "ID              Title\npty-stale-9     zsh\n", stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "new") {
        throw new Error("No such window: pty-stale-9");
      }
      if (args[0] === "window" && args[1] === "new") {
        return { stdout: "Created new window: pty-fresh-2\nCreated new tab: tab-fresh-2\n", stderr: "" };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const res2 = await new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      env: {},
      execIt2: execWinListAndRetry,
      pollIntervalMs: 10,
    }).open(targetUrl);
    expect(res2).toEqual({ ok: true, windowId: "pty-fresh-2", tabId: "tab-fresh-2" });
    expect(calls2.map((c) => c.slice(0, 2))).toEqual([
      ["profile", "list"],
      ["app", "get-focus"],
      ["window", "list"],
      ["tab", "new"],
      ["window", "new"],
    ]);
    expect(readdirSync(dynamicProfilesDir)).toEqual([]);

    // Case 3: Zero windows exist -> goes straight to `window new --profile <Name>`
    const calls3: string[][] = [];
    let pollCount = 0;
    const execNoWindows: ItermExecFn = async (_bin, args) => {
      calls3.push(args);
      if (args[0] === "profile" && args[1] === "list") {
        pollCount += 1;
        // Simulate 100ms ingestion delay: appear on second poll
        if (pollCount < 2) return { stdout: "Default  default-guid\n", stderr: "" };
        const p = readCurrentGuid();
        return { stdout: `Default  default-guid\n${p.Name}  ${p.Guid}\n`, stderr: "" };
      }
      if (args[0] === "app" && args[1] === "get-focus") {
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "window" && args[1] === "list") {
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "window" && args[1] === "new") {
        return { stdout: "Created new tab: tab-brand-new\n", stderr: "" };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const res3 = await new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      env: {},
      execIt2: execNoWindows,
      pollIntervalMs: 10,
    }).open(targetUrl);
    expect(res3).toEqual({ ok: true, tabId: "tab-brand-new" });
    expect(pollCount).toBe(2);
    expect(calls3.map((c) => c.slice(0, 2))).toEqual([
      ["profile", "list"],
      ["profile", "list"],
      ["app", "get-focus"],
      ["window", "list"],
      ["window", "new"],
    ]);
    expect(readdirSync(dynamicProfilesDir)).toEqual([]);
  });

  it("handles missing it2 binary, non-macOS, non-local URLs, poll timeouts, and it2 errors (redacting lnch_ and deleting temp profile) with browser fallback", async () => {
    const secretLaunchToken = "lnch_deadbeef0123456789abcdef01234567";
    const localUrl = `http://127.0.0.1:4317/p/page_1/launch/${secretLaunchToken}`;
    const dynamicProfilesDir = join(makeTempDir("hq2-it2-err-"), "DynamicProfiles");

    expect(redactLaunchUrl(`failed opening ${localUrl}`)).toBe(
      "failed opening http://127.0.0.1:4317/p/page_1/launch/lnch_<redacted>",
    );

    // 1. Missing it2 binary -> clear error, no profile written
    const missingRes = await new ItermViewer({
      platform: "darwin",
      it2BinPath: join(makeTempDir("hq2-no-it2-"), "missing-it2"),
      dynamicProfilesDir,
    }).open(localUrl);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.error).toContain("bundled it2 CLI not found");

    // 2. Non-macOS and non-local URLs rejected before calling execIt2
    const execUnused = vi.fn<ItermExecFn>(async () => ({ stdout: "", stderr: "" }));
    expect(
      (
        await new ItermViewer({
          platform: "linux",
          dynamicProfilesDir,
          execIt2: execUnused,
        }).open(localUrl)
      ).ok,
    ).toBe(false);
    expect(
      (
        await new ItermViewer({
          platform: "darwin",
          dynamicProfilesDir,
          execIt2: execUnused,
        }).open("https://example.com/phish")
      ).ok,
    ).toBe(false);
    expect(execUnused).not.toHaveBeenCalled();

    // 3. `it2` fails with error containing launch URL -> redacts lnch_ token, cleans up Dynamic Profile, and triggers browser fallback in createReviewUrlOpener
    const logs: string[] = [];
    const notices: string[] = [];
    const browserFallback = vi.fn(() => true);
    const failingViewer = new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      execIt2: async () => {
        throw new Error(`Python API disabled while opening ${localUrl}`);
      },
      log: (m) => logs.push(m),
    });

    const open = createReviewUrlOpener({
      openInBrowser: browserFallback,
      readSurface: () => "iterm",
      itermViewer: failingViewer,
      platform: "darwin",
      log: (m) => logs.push(m),
      notify: (m) => notices.push(m),
    });
    expect(open(localUrl)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    expect(browserFallback).toHaveBeenCalledWith(localUrl);
    expect(readdirSync(dynamicProfilesDir)).toEqual([]); // temp profile deleted in finally even on error!
    expect(logs.join("\n")).not.toContain(secretLaunchToken);
    expect(logs.join("\n")).toContain("lnch_<redacted>");
    expect(notices.join("\n")).not.toContain(secretLaunchToken);
    expect(notices.join("\n")).toContain("lnch_<redacted>");

    // 4. Profile poll timeout cleans up temp Dynamic Profile
    const timeoutRes = await new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      execIt2: async () => ({ stdout: "Default  other-guid\n", stderr: "" }),
      pollIntervalMs: 10,
      profilePollTimeoutMs: 60,
    }).open(localUrl);
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.error).toMatch(/timed out/i);
    expect(readdirSync(dynamicProfilesDir)).toEqual([]);
  });

  it("sweeps ONLY stale UUID hq2-open-<uuid>.json/.tmp regular files older than 60s while leaving non-UUID names, symlinks, fresh files, and unrelated profiles untouched", async () => {
    const localUrl = "http://127.0.0.1:4317/p/page_sweep/launch/lnch_11112222333344445555666677778888";
    const root = makeTempDir("hq2-it2-sweep-");
    const dynamicProfilesDir = join(root, "DynamicProfiles");
    mkdirSync(dynamicProfilesDir, { recursive: true, mode: 0o700 });

    const staleUuidJson = join(
      dynamicProfilesDir,
      "hq2-open-11111111-2222-3333-4444-555555555555.json",
    );
    const staleUuidTmp = join(
      dynamicProfilesDir,
      "hq2-open-11111111-2222-3333-4444-555555555555.json.123.tmp",
    );
    const stalePersonalJson = join(dynamicProfilesDir, "hq2-open-personal.json");
    const freshUuidFilename = "hq2-open-99999999-8888-7777-6666-555555555555.json";
    const freshUuidJson = join(dynamicProfilesDir, freshUuidFilename);
    const unrelatedJson = join(dynamicProfilesDir, "user-custom-profile.json");

    const symlinkTarget = join(root, "important-target.json");
    const staleSymlinkFilename = "hq2-open-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json";
    const staleSymlinkPath = join(dynamicProfilesDir, staleSymlinkFilename);

    for (const f of [staleUuidJson, staleUuidTmp, stalePersonalJson, freshUuidJson, unrelatedJson, symlinkTarget]) {
      writeFileSync(f, "{}\n", { encoding: "utf8", mode: 0o600 });
    }
    symlinkSync(symlinkTarget, staleSymlinkPath);

    const twoMinutesAgo = new Date(Date.now() - 120_000);
    utimesSync(staleUuidJson, twoMinutesAgo, twoMinutesAgo);
    utimesSync(staleUuidTmp, twoMinutesAgo, twoMinutesAgo);
    utimesSync(stalePersonalJson, twoMinutesAgo, twoMinutesAgo);
    utimesSync(unrelatedJson, twoMinutesAgo, twoMinutesAgo);
    utimesSync(symlinkTarget, twoMinutesAgo, twoMinutesAgo);
    lutimesSync(staleSymlinkPath, twoMinutesAgo, twoMinutesAgo);

    const preservedNames = new Set([freshUuidFilename, staleSymlinkFilename, "hq2-open-personal.json"]);
    const execSweep: ItermExecFn = async (_bin, args) => {
      if (args[0] === "profile" && args[1] === "list") {
        const currentFiles = readdirSync(dynamicProfilesDir).filter(
          (f) => f.startsWith("hq2-open-") && f.endsWith(".json") && !preservedNames.has(f),
        );
        const raw = JSON.parse(readFileSync(join(dynamicProfilesDir, currentFiles[0]!), "utf8")) as {
          Profiles: Array<{ Guid: string; Name: string }>;
        };
        const p = raw.Profiles[0]!;
        return { stdout: `${p.Name}  ${p.Guid}\n`, stderr: "" };
      }
      if (args[0] === "app" && args[1] === "get-focus") {
        return { stdout: "Current window: pty-sweep-1\n", stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "new") {
        return { stdout: "Created new tab: tab-sweep-1\n", stderr: "" };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };

    const res = await new ItermViewer({
      platform: "darwin",
      dynamicProfilesDir,
      env: {},
      execIt2: execSweep,
      pollIntervalMs: 10,
    }).open(localUrl);
    expect(res).toEqual({ ok: true, windowId: "pty-sweep-1", tabId: "tab-sweep-1" });

    // Stale UUID regular files (>60s) were swept
    expect(existsSync(staleUuidJson)).toBe(false);
    expect(existsSync(staleUuidTmp)).toBe(false);
    // Stale non-UUID `hq2-open-personal.json` (>60s) is untouched
    expect(existsSync(stalePersonalJson)).toBe(true);
    // Stale symlink matching UUID pattern (>60s) and its target are both untouched
    expect(lstatSync(staleSymlinkPath).isSymbolicLink()).toBe(true);
    expect(existsSync(symlinkTarget)).toBe(true);
    // Fresh UUID file and unrelated user profile are untouched
    expect(existsSync(freshUuidJson)).toBe(true);
    expect(existsSync(unrelatedJson)).toBe(true);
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

    // 6. Explicit `--surface viewer` throws actionable error without opening browser; invalid `--surface` throws clear error
    const browserOnExplicitViewer = vi.fn(() => true);
    await expect(
      runPageCli(["open", privPage.pageId, "--surface", "viewer"], {
        env: remoteEnv,
        platform: "darwin",
        stdout: () => {},
        openInBrowser: browserOnExplicitViewer,
      }),
    ).rejects.toThrow(/docked macOS viewer only runs inside the live hq2 TUI/i);
    expect(browserOnExplicitViewer).not.toHaveBeenCalled();

    // 6b. No `--surface` when saved preference is `"viewer"` falls back to browser with stderr notice
    const fallbackBrowserOpened: string[] = [];
    const stderrLines: string[] = [];
    await runPageCli(["open", privPage.pageId, "--plain"], {
      env: remoteEnv,
      platform: "darwin",
      stdoutIsTTY: false,
      stdout: () => {},
      stderr: (l) => stderrLines.push(l),
      readSurface: () => "viewer",
      openInBrowser: (u) => {
        fallbackBrowserOpened.push(u);
        return true;
      },
    });
    expect(fallbackBrowserOpened).toEqual([expectedPrivUrl]);
    expect(stderrLines.join("\n")).toContain(
      "Docked viewer is only available inside the hq2 TUI; opening in default browser instead.",
    );

    await expect(
      runPageCli(["open", privPage.pageId, "--surface", "nope"], {
        env: remoteEnv,
        stdout: () => {},
      }),
    ).rejects.toThrow(/Invalid --surface/);

    // 6c. Non-loopback `--url` / `HQ2_PAGE_URL` throws actionable local-only error
    await expect(
      runPageCli(["url", privPage.pageId, "--url", "https://pages.example.test", "--token", adaToken], {
        env: {},
        stdout: () => {},
      }),
    ).rejects.toThrow(/Stable local launch links require a loopback Page Authority URL/i);
    await expect(
      runPageCli(["open", privPage.pageId], {
        env: { HQ2_PAGE_URL: "https://pages.example.test", HQ2_PAGE_TOKEN: adaToken },
        stdout: () => {},
      }),
    ).rejects.toThrow(/Stable local launch links require a loopback Page Authority URL/i);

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

// ── (f) WorkspaceApp handleOpenPageInViewer secret redaction & fallback regression ───────────────

describe("WorkspaceApp handleOpenPageInViewer secret safety and remote fallback", () => {
  it("omits raw launch and redeem URLs from toasts when openUrlInBrowser returns false and redacts error toasts", async () => {
    const launchSecret = "lnch_cafebabe0123456789abcdef01234567";
    const redeemSecret = "onetimesecretcode999";

    expect(
      formatPageOpenErrorToast(
        new Error(`open failed for http://127.0.0.1:4317/p/pg1/launch/${launchSecret} ?code=${redeemSecret}`),
      ),
    ).toBe("open failed for http://127.0.0.1:4317/p/pg1/launch/lnch_<redacted> ?code=<redacted>");

    const snap: DaemonSnapshot = {
      daemonPid: process.pid,
      hostAlias: "local",
      teams: [],
      sessions: [],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
    };

    const makeBackend = (overrides: Partial<WorkspaceRedesignBackend>): WorkspaceRedesignBackend =>
      ({
        getSnapshot: async () => snap,
        subscribe: () => () => {},
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendInput: async () => ({ delivered: true, steered: false, queued: false }),
        respondInteraction: async () => ({ ok: true }),
        createSession: async () => {
          throw new Error("unused");
        },
        createTeam: async () => {
          throw new Error("unused");
        },
        addTeamMember: async () => {
          throw new Error("unused");
        },
        stopSession: async () => {},
        startSession: async () => {},
        stopTeam: async () => {},
        startTeam: async () => {},
        discoverExternalSessions: async () => [],
        importSession: async () => {
          throw new Error("unused");
        },
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        listBoardChannels: async () => [],
        listBoardThreads: async () => [],
        readBoardThread: async () => null,
        postBoardMessage: async () => null,
        replyBoardThread: async () => null,
        attachSession: async () => {},
        addHost: async () => {},
        removeHost: async () => {},
        togglePlugin: async () => {},
        removePlugin: async () => {},
        installPlugin: async () => {},
        setLastConversation: async () => {},
        markActivityRead: async () => {},
        ...overrides,
      }) as WorkspaceRedesignBackend;

    // Case 1: launch URL minted, openUrlInBrowser returns false -> safe toast, ZERO raw launchSecret
    const mintLaunchSpy = vi.fn(async ({ pageId }: { pageId: string }) => ({
      pageId,
      url: `http://127.0.0.1:4317/p/${pageId}/launch/${launchSecret}`,
      title: "Secret Launch Page",
    }));
    const tui1 = await renderTui(
      React.createElement(WorkspaceApp, {
        backend: makeBackend({
          listPages: async () => [
            {
              pageId: "pg_secret_1",
              title: "Secret Launch Page",
              visibility: "private",
              seq: 1,
              updatedAt: new Date().toISOString(),
            },
          ],
          mintPageLaunchUrl: mintLaunchSpy,
          openUrlInBrowser: () => false,
        }),
        cwd: process.cwd(),
        initialSnapshot: snap,
      }),
      { columns: 120, rows: 32 },
    );
    cleanups.push(() => tui1.unmount());
    await tui1.settle();
    tui1.stdin.write("/pages\r");
    await tui1.settle();
    tui1.stdin.write("\r");
    await tui1.settle();

    expect(mintLaunchSpy).toHaveBeenCalledWith({ pageId: "pg_secret_1" });
    const frame1 = tui1.lastFrame();
    expect(frame1).toContain("Could not open Living Page");
    expect(frame1).not.toContain(launchSecret);
    expect(PAGE_OPEN_FAILURE_TOAST).toContain("hq2 page url");

    // Case 2: launch URL fails with local_launch_unavailable -> falls back to mintPageRedeemUrl,
    // and when openUrlInBrowser returns false -> ZERO raw redeemSecret in toast!
    const mintRedeemSpy = vi.fn(async ({ pageId }: { pageId: string }) => ({
      pageId,
      url: `https://pages.example.test/p/${pageId}/redeem?code=${redeemSecret}`,
    }));
    const tui2 = await renderTui(
      React.createElement(WorkspaceApp, {
        backend: makeBackend({
          listPages: async () => [
            {
              pageId: "pg_secret_2",
              title: "Remote Redeem Page",
              visibility: "private",
              seq: 1,
              updatedAt: new Date().toISOString(),
            },
          ],
          mintPageLaunchUrl: async () => {
            throw new Error("local_launch_unavailable: loopback required");
          },
          mintPageRedeemUrl: mintRedeemSpy,
          openUrlInBrowser: () => false,
        }),
        cwd: process.cwd(),
        initialSnapshot: snap,
      }),
      { columns: 120, rows: 32 },
    );
    cleanups.push(() => tui2.unmount());
    await tui2.settle();
    tui2.stdin.write("/pages\r");
    await tui2.settle();
    tui2.stdin.write("\r");
    await tui2.settle();

    expect(mintRedeemSpy).toHaveBeenCalledWith({ pageId: "pg_secret_2" });
    const frame2 = tui2.lastFrame();
    expect(frame2).toContain("Could not open Living Page");
    expect(frame2).not.toContain(redeemSecret);
  });
});
