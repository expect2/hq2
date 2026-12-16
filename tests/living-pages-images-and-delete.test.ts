import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { runPageCli } from "../src/cli/page.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { resolveLocalImagePathsInPageApplyOps } from "../src/daemon/page-images.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import {
  detectImageMimeType,
  PageAuthorityServer,
  PageAuthorityStore,
} from "../src/pages/index.js";
import type { HarnessProbeResult } from "../src/shared/protocol.js";
import type {
  ImageBlock,
  PageActor,
  PageApplyReceipt,
  PageReadResult,
  TableBlock,
  ThreadBinding,
} from "../src/pages/types.js";

// Valid 1x1 PNG (68 bytes)
const VALID_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
  "base64",
);
// Valid 1x1 GIF89a (43 bytes)
const VALID_GIF_BYTES = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
// Valid minimal JPEG header + EOI
const VALID_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
// Valid minimal WebP RIFF....WEBP header
const VALID_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

const OWNER: PageActor = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const VIEWER: PageActor = { actorId: "human:viewer", kind: "human", handle: "viewer", displayName: "Viewer" };
const OUTSIDER: PageActor = { actorId: "human:outsider", kind: "human", handle: "outsider", displayName: "Outsider" };
const AGENT: PageActor = {
  actorId: "agent:writer",
  kind: "agent",
  handle: "writer",
  harness: "codex",
  sessionId: "sess-writer",
  sessionKind: "persistent",
  audienceScope: "page_isolated",
};

const cleanupDirs: string[] = [];
const cleanupClosers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeFakeRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  const probes: HarnessProbeResult[] = [
    { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
    { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    { id: "agy", name: "Antigravity", available: true, binary: "agy", source: "builtin" },
    { id: "grok", name: "Grok Build", available: true, binary: "grok", source: "builtin" },
  ];
  reg.probeAll = async () => probes;
  return reg;
}

afterEach(async () => {
  while (cleanupClosers.length > 0) {
    const fn = cleanupClosers.pop()!;
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setupPrivatePageWithMembers(store: PageAuthorityStore) {
  const created = await store.createPrivatePage(OWNER, {
    workspaceId: "ws-img",
    title: "Image & Deletion Spec",
    initialBlocks: [
      { blockId: "blk-human", type: "paragraph", text: "Human-authored intro paragraph." },
    ],
  });
  const agentActor: PageActor = { ...AGENT, isolatedPageId: created.pageId };
  await store.admitAgent(OWNER, created.pageId, {
    actorId: agentActor.actorId,
    handle: agentActor.handle,
    harness: agentActor.harness ?? "codex",
    isolatedSessionId: "sess-writer",
  });
  const invite = await store.createInvite(OWNER, created.pageId, {
    invitedUserId: VIEWER.actorId,
    invitedHandle: VIEWER.handle,
    role: "viewer",
  });
  await store.redeemInvite(VIEWER, invite.token);
  return { pageId: created.pageId, agentActor };
}

describe("Living Pages image support & safe delete_block", () => {
  it("detectImageMimeType validates real magic bytes and rejects disguised non-images", () => {
    expect(detectImageMimeType(VALID_PNG_BYTES)).toBe("image/png");
    expect(detectImageMimeType(VALID_GIF_BYTES)).toBe("image/gif");
    expect(detectImageMimeType(Buffer.from("GIF87a\x01\x00\x01\x00"))).toBe("image/gif");
    expect(detectImageMimeType(VALID_JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageMimeType(VALID_WEBP_BYTES)).toBe("image/webp");

    expect(detectImageMimeType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("<html><body>hi</body></html>"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("plain text"))).toBeNull();
    expect(detectImageMimeType(Buffer.alloc(0))).toBeNull();
    expect(detectImageMimeType(Buffer.from([0x89, 0x50]))).toBeNull();
    expect(detectImageMimeType(Buffer.from("RIFF1234AVI "))).toBeNull();
  });

  it("allows admitted_agent storeAsset & inline bytesBase64 page_apply (live + forceProposal + draft_section) and serves exact bytes over HTTP", async () => {
    const dataDir = makeTempDir("hq2-pages-img-a-");
    const store = new PageAuthorityStore({ dataDir });
    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanupClosers.push(() => server.close());

    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);
    const ownerToken = server.issueSessionToken(OWNER);
    const agentToken = server.issueSessionToken(agentActor);

    // 1. admitted_agent uploads PNG & GIF via storeAsset directly
    const directPng = await store.storeAsset(agentActor, pageId, {
      bytes: VALID_PNG_BYTES,
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
    expect(directPng.mimeType).toBe("image/png");
    expect(directPng.sizeBytes).toBe(VALID_PNG_BYTES.byteLength);

    const directGif = await store.storeAsset(agentActor, pageId, {
      bytes: VALID_GIF_BYTES,
      mimeType: "image/gif",
      width: 1,
      height: 1,
    });
    expect(directGif.mimeType).toBe("image/gif");

    // 2. admitted_agent embeds PNG live via page_apply (bytesBase64, omitted mimeType -> auto-detected)
    const liveReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-img-live-1",
      ops: [
        {
          key: "png_live",
          op: "propose_block",
          block: {
            blockId: "blk-png-live",
            type: "image",
            bytesBase64: VALID_PNG_BYTES.toString("base64"),
            altText: "Live PNG diagram",
            caption: "Figure 1: Live PNG",
            width: 1,
            height: 1,
          },
        },
        {
          key: "gif_live_ref",
          op: "propose_block",
          block: {
            blockId: "blk-gif-live",
            type: "image",
            assetHash: directGif.hash,
            altText: "Live GIF animation",
            caption: "Figure 2: Live GIF",
          },
        },
      ],
    });
    expect(liveReceipt.ok).toBe(true);
    expect(liveReceipt.results[0]?.appliedLive).toBe(true);
    expect(liveReceipt.results[1]?.appliedLive).toBe(true);

    // 3. admitted_agent stages a forceProposal: true GIF via bytesBase64 -> Keep lands cleanly
    const propReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-img-prop-1",
      ops: [
        {
          key: "gif_prop",
          op: "propose_block",
          forceProposal: true,
          rationale: "Add animated demo GIF",
          block: {
            blockId: "blk-gif-prop",
            type: "image",
            bytesBase64: VALID_GIF_BYTES.toString("base64"),
            mimeType: "image/gif",
            altText: "Proposed GIF",
            caption: "Proposed caption",
          },
        },
      ],
    });
    expect(propReceipt.ok).toBe(true);
    const propId = propReceipt.results[0]!.proposalId!;
    expect(propId).toBeTruthy();

    // Proposal asset is already servable over HTTP for SideRail preview before Keep
    const pngResp = await fetch(`${bound.url}/api/pages/${encodeURIComponent(pageId)}/assets/${directPng.hash}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(pngResp.status).toBe(200);
    expect(pngResp.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await pngResp.arrayBuffer()).equals(VALID_PNG_BYTES)).toBe(true);

    const gifResp = await fetch(`${bound.url}/api/pages/${encodeURIComponent(pageId)}/assets/${directGif.hash}`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    expect(gifResp.status).toBe(200);
    expect(gifResp.headers.get("content-type")).toBe("image/gif");
    expect(Buffer.from(await gifResp.arrayBuffer()).equals(VALID_GIF_BYTES)).toBe(true);

    // Keep the image proposal
    const keepRes = await store.decideProposal(OWNER, pageId, {
      proposalId: propId,
      decision: "keep",
      decisionOpId: "dec-keep-gif-1",
    });
    expect(keepRes.ok).toBe(true);

    // 4. draft_section + update_draft appendBlock with inline bytesBase64
    const draftReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-draft-img-1",
      ops: [
        {
          key: "draft1",
          op: "propose_block",
          forceProposal: true,
          draftBlocks: [
            {
              blockId: "blk-draft-png",
              type: "image",
              bytesBase64: VALID_PNG_BYTES.toString("base64"),
              altText: "Draft PNG",
            },
          ],
        },
      ],
    });
    expect(draftReceipt.ok).toBe(true);
    const draftPropId = draftReceipt.results[0]!.proposalId!;

    const updReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-draft-img-2",
      ops: [
        {
          key: "upd1",
          op: "update_draft",
          proposalId: draftPropId,
          expectedDraftVersion: 1,
          appendBlock: {
            blockId: "blk-draft-gif",
            type: "image",
            bytesBase64: VALID_GIF_BYTES.toString("base64"),
            altText: "Appended Draft GIF",
          },
        },
      ],
    });
    expect(updReceipt.ok).toBe(true);

    // 5. exportMarkdown includes image captions
    const md = store.exportMarkdown(OWNER, pageId);
    expect(md.markdown).toContain(`![Live PNG diagram](assets/${directPng.hash})\n*Figure 1: Live PNG*`);
    expect(md.markdown).toContain(`![Live GIF animation](assets/${directGif.hash})\n*Figure 2: Live GIF*`);
    expect(md.markdown).toContain(`![Proposed GIF](assets/${directGif.hash})\n*Proposed caption*`);

    // 6. Verify bytesBase64 is NEVER persisted in page JSON on disk or in proposals
    const rawPageJson = readFileSync(join(dataDir, "pages", `${pageId}.json`), "utf8");
    expect(rawPageJson).not.toContain("bytesBase64");
    expect(rawPageJson).not.toContain(VALID_PNG_BYTES.toString("base64"));
    expect(rawPageJson).not.toContain(VALID_GIF_BYTES.toString("base64"));
  });

  it("enforces security invariants: 403 viewer/non-member, 415 disguised SVG/text, 413 oversized, 400 raw filePath, rejected unknown assetHash", async () => {
    const dataDir = makeTempDir("hq2-pages-img-sec-");
    const store = new PageAuthorityStore({ dataDir, maxAssetBytes: 128 });
    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanupClosers.push(() => server.close());

    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);
    const viewerToken = server.issueSessionToken(VIEWER);
    const outsiderToken = server.issueSessionToken(OUTSIDER);
    const agentToken = server.issueSessionToken(agentActor);

    // Viewer & outsider rejected 403 on storeAsset
    await expect(
      store.storeAsset(VIEWER, pageId, { bytes: VALID_PNG_BYTES, mimeType: "image/png" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      store.storeAsset(OUTSIDER, pageId, { bytes: VALID_PNG_BYTES, mimeType: "image/png" }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Viewer & outsider rejected 403 on HTTP POST /api/pages/:id/assets
    for (const tok of [viewerToken, outsiderToken]) {
      const resp = await fetch(`${bound.url}/api/pages/${encodeURIComponent(pageId)}/assets`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ bytesBase64: VALID_PNG_BYTES.toString("base64"), mimeType: "image/png" }),
      });
      expect(resp.status).toBe(403);
    }

    // Disguised SVG & plain text claimed as image/png rejected 415 in storeAsset and pageApply
    const fakeSvg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    await expect(
      store.storeAsset(agentActor, pageId, { bytes: fakeSvg, mimeType: "image/png" }),
    ).rejects.toMatchObject({ code: "unsupported_media_type", statusCode: 415 });

    await expect(
      store.storeAsset(agentActor, pageId, { bytes: VALID_PNG_BYTES, mimeType: "image/gif" }),
    ).rejects.toMatchObject({ code: "unsupported_media_type", statusCode: 415 });

    await expect(
      store.pageApply(agentActor, {
        pageId,
        opId: "op-bad-svg",
        ops: [
          {
            key: "svg1",
            op: "propose_block",
            block: {
              type: "image",
              bytesBase64: fakeSvg.toString("base64"),
              mimeType: "image/png",
              altText: "evil",
            },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "unsupported_media_type", statusCode: 415 });

    // Oversized image rejected 413 in storeAsset and pageApply
    const bigPng = Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(200, 0)]);
    await expect(
      store.storeAsset(agentActor, pageId, { bytes: bigPng, mimeType: "image/png" }),
    ).rejects.toMatchObject({ code: "asset_too_large", statusCode: 413 });

    await expect(
      store.pageApply(agentActor, {
        pageId,
        opId: "op-big-png",
        ops: [
          {
            key: "big1",
            op: "propose_block",
            block: {
              type: "image",
              bytesBase64: bigPng.toString("base64"),
              altText: "too big",
            },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "asset_too_large", statusCode: 413 });

    // Raw filePath rejected 400 invalid_block at store AND HTTP boundary
    await expect(
      store.pageApply(agentActor, {
        pageId,
        opId: "op-raw-filepath-store",
        ops: [
          {
            key: "fp1",
            op: "propose_block",
            block: {
              type: "image",
              filePath: "/etc/passwd",
              altText: "attempt",
            },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_block", statusCode: 400 });

    const httpFilePathResp = await fetch(`${bound.url}/api/pages/${encodeURIComponent(pageId)}/apply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        opId: "op-raw-filepath-http",
        ops: [
          {
            key: "fp2",
            op: "propose_block",
            block: { type: "image", filePath: "/etc/passwd", altText: "http attempt" },
          },
        ],
      }),
    });
    expect(httpFilePathResp.status).toBe(400);
    const httpErr = (await httpFilePathResp.json()) as { error?: { code?: string } };
    expect(httpErr.error?.code).toBe("invalid_block");

    // Unknown assetHash rejected without creating a broken image block
    const unknownHash = "a".repeat(64);
    const unknownReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-unknown-hash",
      ops: [
        {
          key: "u1",
          op: "propose_block",
          block: {
            blockId: "blk-broken",
            type: "image",
            assetHash: unknownHash,
            mimeType: "image/png",
            altText: "missing",
          },
        },
      ],
    });
    expect(unknownReceipt.ok).toBe(false);
    expect(unknownReceipt.results[0]?.status).toBe("rejected");
    expect(unknownReceipt.results[0]?.reason).toContain("asset_not_found");
    const afterUnknown = store.pageRead(OWNER, { pageId });
    expect(afterUnknown.blocks.some((b) => b.blockId === "blk-broken")).toBe(false);
  });

  it("resolves local filePath within workspace containment (relative & in-workspace absolute), blocks traversal/symlinks/spoofed cwd, and rejects non-images", async () => {
    const hq2Home = makeTempDir("hq2-img-daemon-home-");
    const parentTmp = makeTempDir("hq2-img-workspace-parent-");
    const sessionCwd = join(parentTmp, "workspace");
    const externalDir = join(parentTmp, "external");

    mkdirSync(join(sessionCwd, "shots"), { recursive: true });
    mkdirSync(join(sessionCwd, "nested"), { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    writeFileSync(join(sessionCwd, "shots", "diagram.png"), VALID_PNG_BYTES);
    const inWorkspaceAbsGifPath = join(sessionCwd, "nested", "demo.gif");
    writeFileSync(inWorkspaceAbsGifPath, VALID_GIF_BYTES);
    const badTextPath = join(sessionCwd, "shots", "not-an-image.png");
    writeFileSync(badTextPath, "not actually a png");

    // Outside-workspace fixtures for containment checks
    const outsideSiblingPath = join(parentTmp, "outside-sibling.png");
    writeFileSync(outsideSiblingPath, VALID_PNG_BYTES);
    const outsideAbsPath = join(externalDir, "outside.png");
    writeFileSync(outsideAbsPath, VALID_PNG_BYTES);
    const escapeSymlinkPath = join(sessionCwd, "shots", "escape-link.png");
    symlinkSync(outsideAbsPath, escapeSymlinkPath);

    // Direct helper unit checks: valid relative & in-workspace absolute paths succeed
    const resolvedRel = resolveLocalImagePathsInPageApplyOps(
      [
        {
          key: "img1",
          op: "propose_block",
          block: { type: "image", filePath: "shots/diagram.png", altText: "Rel PNG" },
        },
        {
          key: "img2",
          op: "propose_block",
          block: { type: "image", filePath: inWorkspaceAbsGifPath, altText: "In-workspace Abs GIF" },
        },
      ],
      sessionCwd,
    );
    const resolvedBlk1 = (resolvedRel[0] as { block?: Record<string, unknown> }).block!;
    expect(resolvedBlk1.filePath).toBeUndefined();
    expect(resolvedBlk1.mimeType).toBe("image/png");
    expect(resolvedBlk1.bytesBase64).toBe(VALID_PNG_BYTES.toString("base64"));
    const resolvedBlk2 = (resolvedRel[1] as { block?: Record<string, unknown> }).block!;
    expect(resolvedBlk2.filePath).toBeUndefined();
    expect(resolvedBlk2.mimeType).toBe("image/gif");
    expect(resolvedBlk2.bytesBase64).toBe(VALID_GIF_BYTES.toString("base64"));

    // (a) Relative traversal `../outside-sibling.png` rejected 403
    expect(() =>
      resolveLocalImagePathsInPageApplyOps(
        [
          {
            key: "esc_rel",
            op: "propose_block",
            block: { type: "image", filePath: "../outside-sibling.png", altText: "Traversal" },
          },
        ],
        sessionCwd,
      ),
    ).toThrow(expect.objectContaining({ code: "image_path_outside_workspace", statusCode: 403 }));

    // (b) Out-of-workspace absolute path rejected 403
    expect(() =>
      resolveLocalImagePathsInPageApplyOps(
        [
          {
            key: "esc_abs",
            op: "propose_block",
            block: { type: "image", filePath: outsideAbsPath, altText: "Outside abs" },
          },
        ],
        sessionCwd,
      ),
    ).toThrow(expect.objectContaining({ code: "image_path_outside_workspace", statusCode: 403 }));

    // (c) Symlink inside baseDir pointing outside baseDir rejected 403
    expect(() =>
      resolveLocalImagePathsInPageApplyOps(
        [
          {
            key: "esc_symlink",
            op: "propose_block",
            block: { type: "image", filePath: "shots/escape-link.png", altText: "Symlink escape" },
          },
        ],
        sessionCwd,
      ),
    ).toThrow(expect.objectContaining({ code: "image_path_outside_workspace", statusCode: 403 }));

    // Non-image file rejected 415
    expect(() =>
      resolveLocalImagePathsInPageApplyOps(
        [
          {
            key: "bad1",
            op: "propose_block",
            block: { type: "image", filePath: "shots/not-an-image.png", altText: "Fake" },
          },
        ],
        sessionCwd,
      ),
    ).toThrow(expect.objectContaining({ code: "unsupported_media_type", statusCode: 415 }));

    // End-to-end through Hq2Daemon (RPC page.apply with callerSessionId -> anchored to session.cwd)
    const daemon = new Hq2Daemon({
      hq2Home,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanupClosers.push(() => daemon.shutdown({ stopSessions: true }));

    const { team, sessions } = await daemon.createTeam({
      name: "img-team",
      cwd: sessionCwd,
      slots: [{ name: "writer", role: "driver", harness: "claude" }],
    });
    const writer = sessions[0]!;

    const threadBinding: ThreadBinding = {
      workspaceId: "default",
      source: "board",
      threadId: "thr-img-resolve",
      teamId: team.id,
      threadTitle: "Image Embeds",
    };

    const receipt = (await daemon.handleRpcRequest("page.apply", {
      callerSessionId: writer.id,
      threadBinding,
      opId: "op-daemon-filepath-1",
      ops: [
        {
          key: "rel_png",
          op: "propose_block",
          block: {
            blockId: "blk-rel-png",
            type: "image",
            filePath: "shots/diagram.png",
            altText: "Relative PNG",
            caption: "From session.cwd",
          },
        },
        {
          key: "abs_gif",
          op: "propose_block",
          block: {
            blockId: "blk-abs-gif",
            type: "image",
            filePath: inWorkspaceAbsGifPath,
            altText: "In-workspace Absolute GIF",
          },
        },
      ],
    })) as PageApplyReceipt;

    expect(receipt.ok).toBe(true);
    const readRes = (await daemon.handleRpcRequest("page.read", {
      callerSessionId: writer.id,
      pageId: receipt.pageId,
    })) as PageReadResult;
    const imgBlocks = readRes.blocks.filter((b): b is ImageBlock => b.type === "image");
    expect(imgBlocks).toHaveLength(2);
    expect(imgBlocks[0]?.mimeType).toBe("image/png");
    expect(imgBlocks[1]?.mimeType).toBe("image/gif");

    // Agent session CANNOT override imageBaseDir via `p.cwd` to escape `callerSession.cwd`
    await expect(
      daemon.handleRpcRequest("page.apply", {
        callerSessionId: writer.id,
        cwd: externalDir,
        pageId: receipt.pageId,
        opId: "op-daemon-spoof-cwd",
        ops: [
          {
            key: "spoof",
            op: "propose_block",
            block: { type: "image", filePath: "outside.png", altText: "Spoofed cwd" },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "image_file_not_found", statusCode: 400 });

    await expect(
      daemon.handleRpcRequest("page.apply", {
        callerSessionId: writer.id,
        cwd: externalDir,
        pageId: receipt.pageId,
        opId: "op-daemon-spoof-abs",
        ops: [
          {
            key: "spoof_abs",
            op: "propose_block",
            block: { type: "image", filePath: outsideAbsPath, altText: "Spoofed abs" },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "image_path_outside_workspace", statusCode: 403 });

    // Symlink escape through daemon RPC rejected 403
    await expect(
      daemon.handleRpcRequest("page.apply", {
        callerSessionId: writer.id,
        pageId: receipt.pageId,
        opId: "op-daemon-symlink-esc",
        ops: [
          {
            key: "sym",
            op: "propose_block",
            block: { type: "image", filePath: "shots/escape-link.png", altText: "Symlink" },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "image_path_outside_workspace", statusCode: 403 });

    // Non-image file rejected through daemon RPC
    await expect(
      daemon.handleRpcRequest("page.apply", {
        callerSessionId: writer.id,
        pageId: receipt.pageId,
        opId: "op-daemon-bad-img",
        ops: [
          {
            key: "bad",
            op: "propose_block",
            block: { type: "image", filePath: "shots/not-an-image.png", altText: "Bad" },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "unsupported_media_type", statusCode: 415 });

    // CLI `hq2 page apply --json-stdin` resolves relative path against cwd before RPC
    const cliStdout: string[] = [];
    await runPageCli(["apply", "--json-stdin"], {
      env: { HQ2_HOME: hq2Home, HQ2_SESSION_ID: writer.id },
      stdinIsTTY: false,
      stdinText: async () =>
        JSON.stringify({
          pageId: receipt.pageId,
          opId: "op-cli-filepath-1",
          ops: [
            {
              key: "cli_gif",
              op: "propose_block",
              block: { type: "image", filePath: inWorkspaceAbsGifPath, altText: "CLI GIF" },
            },
          ],
        }),
      stdout: (line) => cliStdout.push(line),
      client: {
        call: <T>(method: string, params?: Record<string, unknown>) =>
          daemon.handleRpcRequest(method, params ?? {}) as Promise<T>,
      },
    });
    const cliReceipt = JSON.parse(cliStdout.join("\n")) as PageApplyReceipt;
    expect(cliReceipt.ok).toBe(true);

    // MCP `page_apply` resolves relative `filePath` against session.cwd
    await daemon.mcpServer.ensureStarted();
    const mcpGrant = daemon.mcpServer.issueTokenForSession(writer.id);
    const mcpResp = await fetch(mcpGrant.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mcpGrant.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "page_apply",
          arguments: {
            pageId: receipt.pageId,
            opId: "op-mcp-filepath-1",
            ops: [
              {
                key: "mcp_png",
                op: "propose_block",
                block: {
                  blockId: "blk-mcp-png",
                  type: "image",
                  filePath: "shots/diagram.png",
                  altText: "MCP Relative PNG",
                  caption: "Via MCP",
                },
              },
            ],
          },
        },
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcpJson = (await mcpResp.json()) as { result: { content: Array<{ text: string }> } };
    const mcpReceipt = JSON.parse(mcpJson.result.content[0]!.text) as PageApplyReceipt;
    expect(mcpReceipt.ok).toBe(true);
    expect(mcpReceipt.results[0]?.blockIds).toEqual(["blk-mcp-png"]);
  });

  it("supports safe delete_block: live on non-humanTouched blocks (blocks + Yjs) and proposal on humanTouched blocks (Accept deletes, Reject preserves)", async () => {
    const dataDir = makeTempDir("hq2-pages-delete-");
    const store = new PageAuthorityStore({ dataDir });
    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

    // 1. Agent adds a placeholder paragraph (humanTouched: false) and a comment on it
    const seedReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-seed-placeholder",
      ops: [
        {
          key: "placeholder",
          op: "propose_block",
          block: { blockId: "blk-placeholder", type: "paragraph", text: "[Image: architecture diagram]" },
        },
        {
          key: "cmt",
          op: "comment",
          dependsOn: ["placeholder"],
          blockId: "blk-placeholder",
          text: "Will replace with real PNG shortly.",
        },
      ],
    });
    expect(seedReceipt.ok).toBe(true);

    // 2. Agent atomically inserts real PNG AND deletes the non-humanTouched placeholder live!
    const replaceReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-replace-placeholder",
      ops: [
        {
          key: "insert_png",
          op: "propose_block",
          afterBlockId: "blk-placeholder",
          block: {
            blockId: "blk-real-png",
            type: "image",
            bytesBase64: VALID_PNG_BYTES.toString("base64"),
            altText: "Architecture diagram",
          },
        },
        {
          key: "del_placeholder",
          op: "delete_block",
          dependsOn: ["insert_png"],
          blockId: "blk-placeholder",
          expectedVersion: 1,
          expectedText: "[Image: architecture diagram]",
          rationale: "Replaced text placeholder with embedded PNG",
        },
      ],
    });
    expect(replaceReceipt.ok).toBe(true);
    expect(replaceReceipt.results[1]?.appliedLive).toBe(true);
    expect(replaceReceipt.results[1]?.blockIds).toEqual(["blk-placeholder"]);

    // Verify block is removed from canonical blocks, comment marked blockDeleted, AND Yjs XML fragment updated!
    const afterLiveDelete = store.pageRead(OWNER, { pageId, includeComments: true });
    expect(afterLiveDelete.blocks.map((b) => b.blockId)).toEqual(["blk-human", "blk-real-png"]);
    expect(afterLiveDelete.commentThreads?.[0]?.blockDeleted).toBe(true);

    const yjsState = store.getYjsState(OWNER, pageId);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, yjsState.update);
    const frag = ydoc.getXmlFragment("default");
    const fragIds: string[] = [];
    for (let i = 0; i < frag.length; i++) {
      const child = frag.get(i);
      if (child instanceof Y.XmlElement) fragIds.push(String(child.getAttribute("blockId") ?? ""));
    }
    expect(fragIds).not.toContain("blk-placeholder");
    expect(fragIds).toContain("blk-real-png");

    // 3. Agent attempts delete_block on humanTouched block ("blk-human") -> MUST stage block_deletion proposal!
    const humanDelReceipt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-del-human-1",
      ops: [
        {
          key: "del_human",
          op: "delete_block",
          blockId: "blk-human",
          expectedVersion: 1,
          rationale: "Redundant intro",
        },
      ],
    });
    expect(humanDelReceipt.ok).toBe(true);
    expect(humanDelReceipt.results[0]?.appliedLive).toBeUndefined();
    const delPropId1 = humanDelReceipt.results[0]!.proposalId!;
    expect(delPropId1).toBeTruthy();

    // Block still exists while pending
    const pendingSnap = store.pageRead(OWNER, { pageId, includeProposals: true });
    expect(pendingSnap.blocks.some((b) => b.blockId === "blk-human")).toBe(true);
    const delProp = pendingSnap.proposals?.find((p) => p.proposalId === delPropId1);
    expect(delProp?.kind).toBe("block_deletion");
    expect(delProp?.blockId).toBe("blk-human");
    expect(delProp?.expectedText).toBe("Human-authored intro paragraph.");

    // 4. Reject preserves the block
    const rejectRes = await store.decideProposal(OWNER, pageId, {
      proposalId: delPropId1,
      decision: "decline",
      decisionOpId: "dec-reject-del-1",
    });
    expect(rejectRes.ok).toBe(true);
    expect(store.pageRead(OWNER, { pageId }).blocks.some((b) => b.blockId === "blk-human")).toBe(true);

    // 5. Re-propose deletion and Accept -> deletes cleanly from blocks AND Yjs fragment!
    const humanDelReceipt2 = await store.pageApply(agentActor, {
      pageId,
      opId: "op-del-human-2",
      ops: [
        {
          key: "del_human_2",
          op: "delete_block",
          blockId: "blk-human",
          expectedVersion: 1,
          rationale: "Remove old intro",
        },
      ],
    });
    const delPropId2 = humanDelReceipt2.results[0]!.proposalId!;

    const acceptRes = await store.decideProposal(OWNER, pageId, {
      proposalId: delPropId2,
      decision: "keep",
      decisionOpId: "dec-accept-del-2",
    });
    expect(acceptRes.ok).toBe(true);
    expect(store.pageRead(OWNER, { pageId }).blocks.map((b) => b.blockId)).toEqual(["blk-real-png"]);

    const yjsAfterAccept = store.getYjsState(OWNER, pageId);
    const ydoc2 = new Y.Doc();
    Y.applyUpdate(ydoc2, yjsAfterAccept.update);
    const frag2 = ydoc2.getXmlFragment("default");
    const fragIds2: string[] = [];
    for (let i = 0; i < frag2.length; i++) {
      const child = frag2.get(i);
      if (child instanceof Y.XmlElement) fragIds2.push(String(child.getAttribute("blockId") ?? ""));
    }
    expect(fragIds2).toEqual(["blk-real-png"]);
  });

  it("stages agent delete_block on a table block as a block_deletion proposal (preserving human cell edits), marks stale on version bump, and cleanly handles Decline & Keep", async () => {
    const dataDir = makeTempDir("hq2-pages-delete-table-");
    const store = new PageAuthorityStore({ dataDir });
    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

    // 1. Agent creates a table block (block.humanTouched === false)
    const createTable = await store.pageApply(agentActor, {
      pageId,
      opId: "op-agent-create-table",
      ops: [
        {
          key: "tbl1",
          op: "propose_block",
          block: {
            blockId: "blk-agent-tbl",
            type: "table",
            table: {
              tableId: "tbl-steward",
              title: "Launch Checklist",
              columns: [
                { colId: "item", name: "Item", type: "text" },
                { colId: "status", name: "Status", type: "status", options: ["todo", "done"] },
              ],
              rows: {
                r1: {
                  rowId: "r1",
                  cells: {
                    item: { value: "Verify images", version: 1, updatedAt: "2026-12-16T00:00:00Z", updatedBy: agentActor.actorId },
                    status: { value: "todo", version: 1, updatedAt: "2026-12-16T00:00:00Z", updatedBy: agentActor.actorId },
                  },
                  createdAt: "2026-12-16T00:00:00Z",
                  createdBy: agentActor.actorId,
                  updatedAt: "2026-12-16T00:00:00Z",
                  updatedBy: agentActor.actorId,
                },
              },
              rowOrder: ["r1"],
            },
          },
        },
      ],
    });
    expect(createTable.ok).toBe(true);
    expect(createTable.results[0]?.appliedLive).toBe(true);

    // 2. Human edits a cell in that agent-created table (cell.humanTouched = true, table.version = 2, block.humanTouched remains false)
    await store.humanEditTableCell(OWNER, pageId, {
      tableId: "tbl-steward",
      rowId: "r1",
      colId: "status",
      value: "done",
    });

    const beforeDel = store.pageRead(OWNER, { pageId });
    const tblBefore = beforeDel.blocks.find((b): b is TableBlock => b.blockId === "blk-agent-tbl");
    expect(tblBefore).toBeDefined();
    expect(tblBefore?.humanTouched).toBe(false);
    expect(tblBefore?.version).toBe(2);
    expect(tblBefore?.table.rows.r1?.cells.status?.value).toBe("done");
    expect(tblBefore?.table.rows.r1?.cells.status?.humanTouched).toBe(true);

    // 3. Agent calls delete_block on the table block -> MUST stage a pending block_deletion proposal (never live delete)
    const delTableAttempt = await store.pageApply(agentActor, {
      pageId,
      opId: "op-agent-del-table-1",
      ops: [
        {
          key: "del_tbl",
          op: "delete_block",
          blockId: "blk-agent-tbl",
          expectedVersion: 2,
          rationale: "Superseded by new table",
        },
      ],
    });
    expect(delTableAttempt.ok).toBe(true);
    expect(delTableAttempt.results[0]?.appliedLive).toBeUndefined();
    const propId1 = delTableAttempt.results[0]!.proposalId!;
    expect(propId1).toBeTruthy();

    // Table and human cell edit remain intact while proposal is pending
    const pendingSnap = store.pageRead(OWNER, { pageId, includeProposals: true });
    const pendingTbl = pendingSnap.blocks.find((b): b is TableBlock => b.blockId === "blk-agent-tbl");
    expect(pendingTbl?.table.rows.r1?.cells.status?.value).toBe("done");
    const prop1 = pendingSnap.proposals?.find((p) => p.proposalId === propId1);
    expect(prop1?.kind).toBe("block_deletion");
    expect(prop1?.status).toBe("pending");
    expect(prop1?.expectedVersion).toBe(2);

    // 4. Decline preserves the table and human cell edit
    const declineRes = await store.decideProposal(OWNER, pageId, {
      proposalId: propId1,
      decision: "decline",
      decisionOpId: "dec-decline-tbl-1",
    });
    expect(declineRes.ok).toBe(true);
    const afterDeclineTbl = store
      .pageRead(OWNER, { pageId })
      .blocks.find((b): b is TableBlock => b.blockId === "blk-agent-tbl");
    expect(afterDeclineTbl?.table.rows.r1?.cells.status?.value).toBe("done");

    // 5. Stage a proposal at v2, then human edits cell (bumps table to v3) -> Keep marks stale cleanly
    const delTableStale = await store.pageApply(agentActor, {
      pageId,
      opId: "op-agent-del-table-2",
      ops: [{ key: "del_tbl_2", op: "delete_block", blockId: "blk-agent-tbl", expectedVersion: 2 }],
    });
    const stalePropId = delTableStale.results[0]!.proposalId!;
    await store.humanEditTableCell(OWNER, pageId, {
      tableId: "tbl-steward",
      rowId: "r1",
      colId: "item",
      value: "Verify images + tables",
    });
    const keepStaleRes = await store.decideProposal(OWNER, pageId, {
      proposalId: stalePropId,
      decision: "keep",
      decisionOpId: "dec-keep-stale-tbl",
    });
    expect(keepStaleRes.ok).toBe(false);
    expect(keepStaleRes.status).toBe("stale_target");
    expect(store.pageRead(OWNER, { pageId }).blocks.some((b) => b.blockId === "blk-agent-tbl")).toBe(true);

    // 6. Fresh block_deletion proposal with current version (v3) followed by Keep deletes the table cleanly (blocks + Yjs)
    const delTableCurrent = await store.pageApply(agentActor, {
      pageId,
      opId: "op-agent-del-table-3",
      ops: [{ key: "del_tbl_3", op: "delete_block", blockId: "blk-agent-tbl", expectedVersion: 3 }],
    });
    expect(delTableCurrent.ok).toBe(true);
    expect(delTableCurrent.results[0]?.appliedLive).toBeUndefined();
    const keepPropId = delTableCurrent.results[0]!.proposalId!;

    const keepRes = await store.decideProposal(OWNER, pageId, {
      proposalId: keepPropId,
      decision: "keep",
      decisionOpId: "dec-keep-tbl-3",
    });
    expect(keepRes.ok).toBe(true);
    expect(store.pageRead(OWNER, { pageId }).blocks.some((b) => b.blockId === "blk-agent-tbl")).toBe(false);

    const yjsAfterKeep = store.getYjsState(OWNER, pageId);
    const ydocAfter = new Y.Doc();
    Y.applyUpdate(ydocAfter, yjsAfterKeep.update);
    expect(ydocAfter.getMap("tableMeta").has("tbl-steward")).toBe(false);
    expect(ydocAfter.getArray<string>("blockOrder").toArray()).not.toContain("blk-agent-tbl");
  });

  it("retrying page_apply with the same opId (image bytesBase64 + delete_block) deduplicates cleanly with zero duplicate image blocks", async () => {
    const dataDir = makeTempDir("hq2-pages-idempotent-img-");
    const store = new PageAuthorityStore({ dataDir });
    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

    await store.pageApply(agentActor, {
      pageId,
      opId: "op-seed-ph",
      ops: [
        {
          key: "ph",
          op: "propose_block",
          block: { blockId: "blk-ph", type: "paragraph", text: "[Image: latency chart]" },
        },
      ],
    });

    const replaceReq = {
      pageId,
      opId: "op-idempotent-replace-1",
      ops: [
        {
          key: "img",
          op: "propose_block" as const,
          afterBlockId: "blk-ph",
          block: {
            type: "image" as const,
            bytesBase64: VALID_PNG_BYTES.toString("base64"),
            altText: "Latency chart",
            caption: "P95 latency under load",
          },
        },
        {
          key: "del",
          op: "delete_block" as const,
          dependsOn: ["img"],
          blockId: "blk-ph",
          expectedVersion: 1,
          expectedText: "[Image: latency chart]",
        },
      ],
    };

    const first = await store.pageApply(agentActor, replaceReq);
    expect(first.ok).toBe(true);
    expect(first.deduplicated).toBe(false);

    const retry = await store.pageApply(agentActor, replaceReq);
    expect(retry.ok).toBe(true);
    expect(retry.deduplicated).toBe(true);
    expect(retry.results).toEqual(first.results);

    const snap = store.pageRead(OWNER, { pageId });
    expect(snap.blocks.some((b) => b.blockId === "blk-ph")).toBe(false);
    const imgBlocks = snap.blocks.filter((b): b is ImageBlock => b.type === "image");
    expect(imgBlocks).toHaveLength(1);
    expect(imgBlocks[0]?.altText).toBe("Latency chart");
    expect(imgBlocks[0]?.caption).toBe("P95 latency under load");
  });

  it("delete_block on a commented non-humanTouched block deletes the block while preserving the open comment thread intact", async () => {
    const dataDir = makeTempDir("hq2-pages-delete-commented-");
    const store = new PageAuthorityStore({ dataDir });
    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

    const seed = await store.pageApply(agentActor, {
      pageId,
      opId: "op-seed-commented",
      ops: [
        {
          key: "draft_p",
          op: "propose_block",
          block: { blockId: "blk-commented", type: "paragraph", text: "[Image: old placeholder text]" },
        },
        {
          key: "open_cmt",
          op: "comment",
          dependsOn: ["draft_p"],
          blockId: "blk-commented",
          quotedText: "[Image: old placeholder text]",
          text: "Please swap this placeholder for the real screenshot.",
        },
      ],
    });
    expect(seed.ok).toBe(true);
    const threadId = seed.results[1]!.commentThreadId!;

    const del = await store.pageApply(agentActor, {
      pageId,
      opId: "op-del-commented",
      ops: [
        {
          key: "del_p",
          op: "delete_block",
          blockId: "blk-commented",
          expectedVersion: 1,
          rationale: "Placeholder replaced",
        },
      ],
    });
    expect(del.ok).toBe(true);
    expect(del.results[0]?.appliedLive).toBe(true);

    const snap = store.pageRead(OWNER, { pageId, includeComments: true });
    expect(snap.blocks.some((b) => b.blockId === "blk-commented")).toBe(false);
    const thread = snap.commentThreads?.find((t) => t.commentThreadId === threadId);
    expect(thread).toBeDefined();
    expect(thread?.blockDeleted).toBe(true);
    expect(thread?.status).toBe("open");
    expect(thread?.quotedText).toBe("[Image: old placeholder text]");
    expect(thread?.comments).toHaveLength(1);

    // Preserved comment thread remains replyable and resolvable
    const reply = await store.pageApply(OWNER, {
      pageId,
      opId: "op-reply-deleted-thread",
      ops: [{ key: "r1", op: "comment", commentThreadId: threadId, text: "Looks great now." }],
    });
    expect(reply.ok).toBe(true);
    await store.resolveCommentThread(OWNER, pageId, threadId);
    const afterResolve = store.pageRead(OWNER, { pageId, includeComments: true });
    const resolvedThread = afterResolve.commentThreads?.find((t) => t.commentThreadId === threadId);
    expect(resolvedThread?.status).toBe("resolved");
    expect(resolvedThread?.comments).toHaveLength(2);
  });

  it("serves tracked multi-frame docs/assets/hq2-demo.gif byte-for-byte after page_apply filePath resolution", async () => {
    const hq2Home = makeTempDir("hq2-pages-demo-gif-home-");
    const repoRoot = resolve(import.meta.dirname, "..");
    const demoGifPath = join(repoRoot, "docs", "assets", "hq2-demo.gif");
    const expectedGifBytes = readFileSync(demoGifPath);
    expect(expectedGifBytes.byteLength).toBeGreaterThan(1000);
    expect(detectImageMimeType(expectedGifBytes)).toBe("image/gif");

    const daemon = new Hq2Daemon({
      hq2Home,
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanupClosers.push(() => daemon.shutdown({ stopSessions: true }));

    const { team, sessions } = await daemon.createTeam({
      name: "demo-gif-team",
      cwd: repoRoot,
      slots: [{ name: "writer", role: "driver", harness: "claude" }],
    });
    const writer = sessions[0]!;

    const server = new PageAuthorityServer({ store: daemon.pageStore });
    const bound = await server.start();
    cleanupClosers.push(() => server.close());

    const threadBinding: ThreadBinding = {
      workspaceId: "default",
      source: "board",
      threadId: "thr-demo-gif",
      teamId: team.id,
      threadTitle: "Multi-frame GIF Demo",
    };

    const receipt = (await daemon.handleRpcRequest("page.apply", {
      callerSessionId: writer.id,
      threadBinding,
      opId: "op-demo-gif-1",
      ops: [
        {
          key: "demo_gif",
          op: "propose_block",
          block: {
            blockId: "blk-demo-gif",
            type: "image",
            filePath: "docs/assets/hq2-demo.gif",
            altText: "hq2 live demo",
            caption: "Multi-frame hq2 terminal demo",
          },
        },
      ],
    })) as PageApplyReceipt;
    expect(receipt.ok).toBe(true);

    const readRes = (await daemon.handleRpcRequest("page.read", {
      callerSessionId: writer.id,
      pageId: receipt.pageId,
    })) as PageReadResult;
    const imgBlock = readRes.blocks.find((b): b is ImageBlock => b.blockId === "blk-demo-gif");
    expect(imgBlock?.type).toBe("image");
    expect(imgBlock?.mimeType).toBe("image/gif");
    expect(imgBlock?.assetHash).toMatch(/^[a-f0-9]{64}$/);

    const writerActor = daemon.buildPageActorForSession(writer);
    const token = server.issueSessionToken(writerActor);
    const resp = await fetch(
      `${bound.url}/api/pages/${encodeURIComponent(receipt.pageId)}/assets/${imgBlock!.assetHash}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("image/gif");
    const servedBytes = Buffer.from(await resp.arrayBuffer());
    expect(servedBytes.byteLength).toBe(expectedGifBytes.byteLength);
    expect(servedBytes.equals(expectedGifBytes)).toBe(true);
  });

  it("renders SideRail image proposal previews (block_proposal + draft_section) and Delete block cards", async () => {
    const dataDir = makeTempDir("hq2-pages-siderail-");
    const store = new PageAuthorityStore({ dataDir });
    const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

    await store.pageApply(agentActor, {
      pageId,
      opId: "op-siderail-seed",
      ops: [
        {
          key: "img_prop",
          op: "propose_block",
          forceProposal: true,
          rationale: "Stage architecture PNG",
          block: {
            blockId: "blk-prop-png",
            type: "image",
            bytesBase64: VALID_PNG_BYTES.toString("base64"),
            altText: "Staged PNG preview",
            caption: "Staged PNG caption",
          },
        },
        {
          key: "draft_gif",
          op: "propose_block",
          forceProposal: true,
          draftBlocks: [
            {
              blockId: "blk-draft-gif",
              type: "image",
              bytesBase64: VALID_GIF_BYTES.toString("base64"),
              altText: "Draft GIF preview",
              caption: "Draft GIF caption",
            },
          ],
        },
        {
          key: "del_human",
          op: "delete_block",
          blockId: "blk-human",
          rationale: "Clean up old intro",
        },
      ],
    });

    const snap = store.pageRead(OWNER, { pageId, includeProposals: true, includeComments: true, includeAsks: true });
    // Dynamic import keeps `src/pages/web` (DOM tsconfig) out of Node's `tsconfig.json` graph.
    const sideRailModPath = "../src/pages/web/SideRail.js";
    const { SideRail } = (await import(sideRailModPath)) as {
      SideRail: React.ComponentType<Record<string, unknown>>;
    };
    const html = renderToStaticMarkup(
      React.createElement(SideRail, {
        page: snap,
        actorId: OWNER.actorId,
        canEdit: true,
        isOwner: true,
        activeTab: "proposals",
        drawerOpen: true,
        askTarget: null,
        selectionQuote: null,
        commentRequest: null,
        onClearSelection: () => {},
        onSelectTab: () => {},
        onCloseDrawer: () => {},
        onClearAskTarget: () => {},
        onComposerDirtyChange: () => {},
        onRefreshPage: async () => {},
      }),
    );

    expect(html).toContain('class="lp-proposal-image-preview"');
    expect(html).toContain(`/api/pages/${encodeURIComponent(pageId)}/assets/`);
    expect(html).toContain('alt="Staged PNG preview"');
    expect(html).toContain("Staged PNG caption");
    expect(html).toContain('alt="Draft GIF preview"');
    expect(html).toContain("Draft GIF caption");
    expect(html).toContain("Delete block");
    expect(html).toContain("Human-authored intro paragraph.");
  });

  const pwCandidate = [
    process.env.PLAYWRIGHT_PATH,
    "/tmp/hq2-pw-runtime/node_modules/playwright-core/index.mjs",
    "/tmp/hq2-pw-runtime/node_modules/playwright-core/index.js",
  ].find((p): p is string => Boolean(p && existsSync(p)));

  it.skipIf(!pwCandidate)(
    "renders live PNG & GIF blocks and SideRail image + block_deletion proposals in real Chromium browser",
    async () => {
      const dataDir = makeTempDir("hq2-pages-browser-img-");
      const store = new PageAuthorityStore({ dataDir });
      const server = new PageAuthorityServer({ store });
      const bound = await server.start();
      cleanupClosers.push(() => server.close());

      const { pageId, agentActor } = await setupPrivatePageWithMembers(store);

      // Live PNG + live GIF + staged image proposal + staged block_deletion proposal
      await store.pageApply(agentActor, {
        pageId,
        opId: "op-browser-seed",
        ops: [
          {
            key: "live_png",
            op: "propose_block",
            block: {
              blockId: "blk-ui-png",
              type: "image",
              bytesBase64: VALID_PNG_BYTES.toString("base64"),
              altText: "Browser PNG",
              caption: "PNG Caption",
            },
          },
          {
            key: "live_gif",
            op: "propose_block",
            block: {
              blockId: "blk-ui-gif",
              type: "image",
              bytesBase64: VALID_GIF_BYTES.toString("base64"),
              altText: "Browser GIF",
              caption: "GIF Caption",
            },
          },
          {
            key: "staged_img",
            op: "propose_block",
            forceProposal: true,
            rationale: "Propose adding preview chart",
            block: {
              blockId: "blk-ui-prop-png",
              type: "image",
              bytesBase64: VALID_PNG_BYTES.toString("base64"),
              altText: "Staged Proposal PNG",
              caption: "Staged Caption",
            },
          },
          {
            key: "staged_del",
            op: "delete_block",
            blockId: "blk-human",
            rationale: "Remove outdated intro",
          },
        ],
      });

      const pw = (await import(pwCandidate!)) as {
        chromium: { launch: (opts?: Record<string, unknown>) => Promise<any> };
      };
      const browser = await pw.chromium.launch({ headless: true });
      cleanupClosers.push(() => browser.close());

      const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
      const page = await context.newPage();
      const redeemUrl = server.mintBrowserRedeemUrl(OWNER, pageId)!;
      await page.goto(redeemUrl, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-connection-state="synced"]', { timeout: 10_000 });
      await page.waitForSelector(".ProseMirror img.lp-image-preview", { timeout: 10_000 });

      // Wait until both inline images (PNG & GIF) and the SideRail proposal preview image finish loading
      await page.waitForFunction(
        `(() => {
          const inlineImgs = Array.from(document.querySelectorAll(".ProseMirror img.lp-image-preview"));
          const railImgs = Array.from(document.querySelectorAll(".lp-rail img.lp-proposal-image-preview"));
          return (
            inlineImgs.length >= 2 &&
            railImgs.length >= 1 &&
            [...inlineImgs, ...railImgs].every((img) => img.complete && img.naturalWidth > 0)
          );
        })()`,
        { timeout: 10_000 },
      );

      const metrics = (await page.evaluate(
        `(() => {
          const inlineImgs = Array.from(document.querySelectorAll(".ProseMirror img.lp-image-preview")).map(
            (img) => ({ alt: img.alt, complete: img.complete, naturalWidth: img.naturalWidth }),
          );
          const captions = Array.from(document.querySelectorAll(".ProseMirror .lp-image-caption")).map(
            (el) => el.textContent,
          );
          const railImgs = Array.from(document.querySelectorAll(".lp-rail img.lp-proposal-image-preview")).map(
            (img) => ({ alt: img.alt, complete: img.complete, naturalWidth: img.naturalWidth }),
          );
          const railText = document.querySelector(".lp-rail")?.textContent ?? "";
          return { inlineImgs, captions, railImgs, railText };
        })()`,
      )) as {
        inlineImgs: Array<{ alt: string; complete: boolean; naturalWidth: number }>;
        captions: Array<string | null>;
        railImgs: Array<{ alt: string; complete: boolean; naturalWidth: number }>;
        railText: string;
      };

      expect(metrics.inlineImgs).toHaveLength(2);
      expect(metrics.inlineImgs.every((i: { complete: boolean; naturalWidth: number }) => i.complete && i.naturalWidth > 0)).toBe(true);
      expect(metrics.inlineImgs.map((i: { alt: string }) => i.alt)).toEqual(["Browser PNG", "Browser GIF"]);
      expect(metrics.captions).toEqual(["PNG Caption", "GIF Caption"]);

      expect(metrics.railImgs).toHaveLength(1);
      expect(metrics.railImgs[0]).toMatchObject({ alt: "Staged Proposal PNG", complete: true });
      expect(metrics.railImgs[0]!.naturalWidth).toBeGreaterThan(0);

      expect(metrics.railText).toContain("Delete block");
      expect(metrics.railText).toContain("Human-authored intro paragraph.");
    },
    30_000,
  );
});
