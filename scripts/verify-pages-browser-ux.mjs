#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PageAuthorityServer, PageAuthorityStore } from "../src/pages/index.ts";

const ADA = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const BEN = { actorId: "human:ben", kind: "human", handle: "ben", displayName: "Ben" };
const ATLAS = {
  actorId: "agent:atlas",
  kind: "agent",
  handle: "atlas",
  displayName: "Atlas",
  harness: "claude",
  sessionId: "sess-atlas",
  sessionKind: "persistent",
  audienceScope: "page_isolated",
};

const VIEWPORTS = [
  { name: "420x820", width: 420, height: 820, expectCollapsedRail: true },
  { name: "540x900", width: 540, height: 900, expectCollapsedRail: true },
  { name: "1280x840", width: 1280, height: 840, expectCollapsedRail: false },
];

const SCREENSHOT_DIR = process.env.HQ2_SCREENSHOT_DIR || "/tmp/hq2-slice3-screenshots";

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    "/tmp/hq2-pw-runtime/node_modules/playwright-core/index.mjs",
    "/tmp/hq2-pw-runtime/node_modules/playwright-core",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(candidate);
    }
  }
  throw new Error(
    "playwright-core not found. Set PLAYWRIGHT_PATH or install playwright-core in /tmp/hq2-pw-runtime.",
  );
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function waitForSynced(page) {
  await page.waitForSelector('[data-connection-state="synced"]', { timeout: 10_000 });
  await page.waitForSelector(".ProseMirror", { timeout: 10_000 });
}

async function createRichPage(store, title) {
  const page = await store.createPrivatePage(ADA, {
    workspaceId: "ws-ux",
    title,
    initialBlocks: [
      { blockId: "blk-h1", type: "heading", level: 1, text: "Q4 Release Plan" },
      { blockId: "blk-p1", type: "paragraph", text: "Shared living spec for launch readiness." },
      {
        blockId: "blk-tbl",
        type: "table",
        table: {
          tableId: "tbl-ux",
          title: "Launch Readiness Matrix",
          columns: [
            { colId: "item", name: "Item", type: "text" },
            { colId: "status", name: "Status", type: "status", options: ["todo", "in_progress", "done"] },
            { colId: "owner", name: "Owner", type: "participant" },
            { colId: "ready", name: "Ready", type: "checkbox" },
          ],
          rows: {
            r1: {
              rowId: "r1",
              cells: {
                item: { value: "Auth cookies", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                status: { value: "in_progress", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                owner: { value: "ada", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                ready: { value: false, version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
              },
              createdAt: "2026-12-09T10:00:00Z",
              createdBy: ADA.actorId,
              updatedAt: "2026-12-09T10:00:00Z",
              updatedBy: ADA.actorId,
            },
            r2: {
              rowId: "r2",
              cells: {
                item: { value: "WebKit viewer", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                status: { value: "todo", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                owner: { value: "ben", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
                ready: { value: false, version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
              },
              createdAt: "2026-12-09T10:00:00Z",
              createdBy: ADA.actorId,
              updatedAt: "2026-12-09T10:00:00Z",
              updatedBy: ADA.actorId,
            },
          },
          rowOrder: ["r1", "r2"],
        },
      },
    ],
  });

  // Admit Ben (via invite) and Atlas (isolated agent)
  const inv = await store.createInvite(ADA, page.pageId, {
    invitedUserId: BEN.actorId,
    invitedHandle: BEN.handle,
    role: "editor",
  });
  await store.redeemInvite(BEN, inv.token);
  await store.admitAgent(ADA, page.pageId, {
    actorId: ATLAS.actorId,
    handle: ATLAS.handle,
    harness: "claude",
    supportsIsolation: true,
    isolatedSessionId: "sess-atlas",
  });

  return page.pageId;
}

async function runBrowserSuite(browserType, browserName) {
  const dataDir = mkdtempSync(join(tmpdir(), `hq2-ux-${browserName}-`));
  const store = new PageAuthorityStore({ dataDir });
  const server = new PageAuthorityServer({ store });
  const bound = await server.start();
  const browser = await browserType.launch();

  const consoleErrors = [];
  const pageErrors = [];
  const viewportResults = [];

  try {
    const pageId = await createRichPage(store, `Living Page (${browserName})`);

    // -----------------------------------------------------------------------
    // 1. Two real browser tabs (Ada + Ben) on isolated browser contexts (separate cookies)
    // -----------------------------------------------------------------------
    const adaCtx = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const benCtx = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const adaPage = await adaCtx.newPage();
    const benPage = await benCtx.newPage();

    for (const [label, p] of [
      [`${browserName}:ada`, adaPage],
      [`${browserName}:ben`, benPage],
    ]) {
      p.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(`[${label}] ${msg.text()}`);
      });
      p.on("pageerror", (err) => {
        pageErrors.push(`[${label}] ${err.message}`);
      });
    }

    // Redeem single-use codes -> clean URLs with HttpOnly SameSite=Lax cookies
    const adaRedeem = server.mintBrowserRedeemUrl(ADA, pageId);
    const benRedeem = server.mintBrowserRedeemUrl(BEN, pageId);
    await adaPage.goto(adaRedeem, { waitUntil: "domcontentloaded" });
    await benPage.goto(benRedeem, { waitUntil: "domcontentloaded" });
    await waitForSynced(adaPage);
    await waitForSynced(benPage);

    assert(new URL(adaPage.url()).search === "", `${browserName}: Ada URL has query params: ${adaPage.url()}`);
    assert(new URL(benPage.url()).search === "", `${browserName}: Ben URL has query params: ${benPage.url()}`);

    // -----------------------------------------------------------------------
    // 2. Responsive layout, pure-black ground, zero horizontal overflow & drawer checks at 420 / 540 / 1280
    // -----------------------------------------------------------------------
    for (const vp of VIEWPORTS) {
      await adaPage.setViewportSize({ width: vp.width, height: vp.height });
      await adaPage.waitForTimeout(150);

      const metrics = await adaPage.evaluate(() => {
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const shellBg = getComputedStyle(document.querySelector(".lp-shell")).backgroundColor;
        const docScrollW = document.documentElement.scrollWidth;
        const innerW = window.innerWidth;
        const rail = document.querySelector(".lp-rail");
        const railDisplay = rail ? getComputedStyle(rail).display : "missing";
        const toggleBtn = document.querySelector(".lp-topbar .lp-rail-toggle-btn");
        const toggleDisplay = toggleBtn ? getComputedStyle(toggleBtn).display : "missing";
        const topbarRect = document.querySelector(".lp-topbar").getBoundingClientRect();
        return {
          bodyBg,
          shellBg,
          docScrollW,
          innerW,
          overflowPx: docScrollW - innerW,
          railDisplay,
          toggleDisplay,
          topbarHeight: Math.round(topbarRect.height),
        };
      });

      assert(
        metrics.bodyBg === "rgb(10, 10, 12)" && metrics.shellBg === "rgb(10, 10, 12)",
        `${browserName}@${vp.name}: ground must be rgb(10, 10, 12), got body=${metrics.bodyBg} shell=${metrics.shellBg}`,
      );
      assert(
        metrics.docScrollW <= metrics.innerW,
        `${browserName}@${vp.name}: horizontal overflow detected (scrollWidth=${metrics.docScrollW} > innerWidth=${metrics.innerW})`,
      );

      let drawerCheck = { tested: false, overlapPx: 0 };
      let desktopTabsSingleRow = null;
      if (vp.expectCollapsedRail) {
        assert(
          metrics.railDisplay === "none",
          `${browserName}@${vp.name}: rail should be collapsed (display:none), got ${metrics.railDisplay}`,
        );
        assert(
          metrics.toggleDisplay !== "none",
          `${browserName}@${vp.name}: rail toggle button should be visible`,
        );

        await adaPage.screenshot({
          path: join(SCREENSHOT_DIR, `${browserName}-${vp.name}.png`),
          fullPage: false,
        });

        // Open drawer, check it becomes visible AND does not overlap the topbar, capture screenshot, then close
        await adaPage.click(".lp-topbar .lp-rail-toggle-btn");
        await adaPage.waitForTimeout(100);
        const openMetrics = await adaPage.evaluate(() => {
          const rail = document.querySelector(".lp-rail");
          const topbar = document.querySelector(".lp-topbar");
          const railRect = rail.getBoundingClientRect();
          const topbarRect = topbar.getBoundingClientRect();
          return {
            railDisplay: getComputedStyle(rail).display,
            railTop: Math.round(railRect.top),
            topbarBottom: Math.round(topbarRect.bottom),
            overlapPx: Math.max(0, Math.round(topbarRect.bottom - railRect.top)),
            docScrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        });
        assert(openMetrics.railDisplay !== "none", `${browserName}@${vp.name}: drawer failed to open`);
        assert(
          openMetrics.docScrollW <= openMetrics.innerW,
          `${browserName}@${vp.name}: drawer caused horizontal overflow`,
        );
        assert(
          openMetrics.overlapPx <= 1,
          `${browserName}@${vp.name}: drawer top (${openMetrics.railTop}px) overlaps wrapped topbar bottom (${openMetrics.topbarBottom}px) by ${openMetrics.overlapPx}px`,
        );
        drawerCheck = { tested: true, overlapPx: openMetrics.overlapPx };
        if (vp.width === 420) {
          await adaPage.screenshot({
            path: join(SCREENSHOT_DIR, `${browserName}-${vp.name}-drawer.png`),
            fullPage: false,
          });
        }
        await adaPage.click(".lp-rail .lp-rail-toggle-btn");
        await adaPage.waitForTimeout(80);
      } else {
        assert(
          metrics.railDisplay !== "none",
          `${browserName}@${vp.name}: rail should be visible on desktop, got ${metrics.railDisplay}`,
        );
        assert(
          metrics.toggleDisplay === "none",
          `${browserName}@${vp.name}: rail toggle button should be hidden on desktop`,
        );

        const tabMetrics = await adaPage.evaluate(() => {
          const tabs = Array.from(document.querySelectorAll(".lp-rail-tabs .lp-tab"));
          const tops = tabs.map((t) => Math.round(t.getBoundingClientRect().top));
          return {
            count: tabs.length,
            minTop: tops.length ? Math.min(...tops) : 0,
            maxTop: tops.length ? Math.max(...tops) : 0,
          };
        });
        assert(
          tabMetrics.count === 5,
          `${browserName}@${vp.name}: expected 5 right-rail tabs, got ${tabMetrics.count}`,
        );
        assert(
          tabMetrics.maxTop - tabMetrics.minTop <= 2,
          `${browserName}@${vp.name}: right-rail tabs wrapped onto multiple rows (minTop=${tabMetrics.minTop}, maxTop=${tabMetrics.maxTop})`,
        );
        desktopTabsSingleRow = tabMetrics.maxTop - tabMetrics.minTop <= 2;
      }

      viewportResults.push({
        viewport: vp.name,
        ground: metrics.bodyBg,
        overflowPx: metrics.overflowPx,
        topbarHeight: metrics.topbarHeight,
        railCollapsed: vp.expectCollapsedRail,
        drawerOverlapPx: drawerCheck.overlapPx,
        ...(desktopTabsSingleRow !== null ? { tabsSingleRow: desktopTabsSingleRow } : {}),
      });
    }

    // Back at 1280x840 for interactive & multiplayer tests
    await adaPage.setViewportSize({ width: 1280, height: 840 });
    await adaPage.waitForTimeout(100);

    // -----------------------------------------------------------------------
    // 3. window.__hq2Dirty() transitions
    // -----------------------------------------------------------------------
    const dirtyInitial = await adaPage.evaluate(() => window.__hq2Dirty?.());
    assert(dirtyInitial === false, `${browserName}: expected __hq2Dirty() === false when synced, got ${dirtyInitial}`);

    await adaPage.click('button[role="tab"]:has-text("Comments")');
    await adaPage.fill('textarea[placeholder="Add a comment…"]', "Draft comment not submitted yet");
    const dirtyWithDraft = await adaPage.evaluate(() => window.__hq2Dirty?.());
    assert(dirtyWithDraft === true, `${browserName}: expected __hq2Dirty() === true with composer draft`);

    await adaPage.fill('textarea[placeholder="Add a comment…"]', "");
    const dirtyCleared = await adaPage.evaluate(() => window.__hq2Dirty?.());
    assert(
      dirtyCleared === false,
      `${browserName}: expected __hq2Dirty() === false immediately after clearing draft, got ${dirtyCleared}`,
    );

    // -----------------------------------------------------------------------
    // 4. Non-focus-stealing live arrival while focused in .ProseMirror AND table input
    // -----------------------------------------------------------------------
    await adaPage.click('button[role="tab"]:has-text("Review")');
    await adaPage.click(".ProseMirror p");
    const focusedBeforeProse = await adaPage.evaluate(() => Boolean(document.activeElement?.closest(".ProseMirror")));
    assert(focusedBeforeProse, `${browserName}: failed to focus .ProseMirror`);

    // Remote agent submits a proposal over PageAuthorityStore -> WS room_event -> arrival pill
    const prop1 = await store.pageApply(
      { ...ATLAS, isolatedPageId: pageId },
      {
        pageId,
        opId: `ux-prop-1-${browserName}`,
        ops: [
          {
            op: "propose_edit",
            key: "p1",
            tableId: "tbl-ux",
            cells: [
              {
                rowId: "r2",
                colId: "status",
                expectedValue: "todo",
                expectedType: "status",
                expectedVersion: 1,
                proposedValue: "done",
                rationale: "Verified WebKit viewer in Slice 3",
              },
            ],
            rationale: "Mark WebKit viewer done",
          },
        ],
      },
    );
    assert(prop1.ok, `${browserName}: remote agent proposal failed`);

    // Wait for arrival pill to render
    await adaPage.waitForSelector(".lp-topbar .lp-pill--focus", { timeout: 5_000 });
    const arrivalText = await adaPage.textContent(".lp-topbar .lp-pill--focus");
    assert(arrivalText && arrivalText.includes("new proposal"), `${browserName}: unexpected arrival pill text: ${arrivalText}`);

    const focusedAfterProse = await adaPage.evaluate(() => Boolean(document.activeElement?.closest(".ProseMirror")));
    assert(focusedAfterProse, `${browserName}: FOCUS STEAL detected in .ProseMirror on live proposal arrival!`);

    // Also test non-focus-stealing while focused inside a table text input!
    const firstCellInput = adaPage
      .locator('.lp-table tbody tr:first-child input.lp-cell-input[type="text"]')
      .first();
    await firstCellInput.click();
    const focusedInTableBefore = await adaPage.evaluate(() =>
      Boolean(document.activeElement?.classList.contains("lp-cell-input")),
    );
    assert(focusedInTableBefore, `${browserName}: failed to focus table cell input`);

    await store.pageApply(
      { ...ATLAS, isolatedPageId: pageId },
      {
        pageId,
        opId: `ux-comment-1-${browserName}`,
        ops: [
          {
            op: "comment",
            key: "c1",
            quotedText: "WebKit viewer",
            text: "Checked focus preservation in WebKit and Chromium.",
          },
        ],
      },
    );
    await adaPage.waitForTimeout(350);
    const focusedInTableAfter = await adaPage.evaluate(() =>
      Boolean(document.activeElement?.classList.contains("lp-cell-input")),
    );
    assert(focusedInTableAfter, `${browserName}: FOCUS STEAL detected in table cell input on live arrival!`);

    // -----------------------------------------------------------------------
    // 5. Two-tab multiplayer: typing, Bold formatting, inline Callout order,
    //    rectangular spreadsheet paste + version-safe Undo, and Accept proposal!
    // -----------------------------------------------------------------------
    // 5a. Ada types prose + bold text
    await adaPage.click(".ProseMirror p");
    await adaPage.keyboard.press("End");
    await adaPage.keyboard.press("Enter");
    await adaPage.keyboard.type("Live sync check: ");
    await adaPage.click('.lp-toolbar-btn:text-is("B")');
    await adaPage.keyboard.type("bold-confirmed");
    await adaPage.click('.lp-toolbar-btn:text-is("B")');

    // Verify Ben receives both the text AND the <strong> bold mark live!
    await benPage.waitForFunction(
      () => {
        const strongs = Array.from(document.querySelectorAll(".ProseMirror strong"));
        return strongs.some((el) => (el.textContent || "").includes("bold-confirmed"));
      },
      { timeout: 8_000 },
    );

    // 5b. Ada inserts an inline Callout -> wait for BOTH tabs to render it before comparing block order
    await adaPage.click('.lp-toolbar-btn:has-text("+ Callout")');
    await Promise.all([
      adaPage.waitForSelector('.ProseMirror [data-block-type="callout"]', { timeout: 8_000 }),
      benPage.waitForSelector('.ProseMirror [data-block-type="callout"]', { timeout: 8_000 }),
    ]);
    const adaOrder = await adaPage.evaluate(() =>
      Array.from(document.querySelectorAll(".ProseMirror [data-block-id]")).map((el) => el.getAttribute("data-block-id")),
    );
    const benOrder = await benPage.evaluate(() =>
      Array.from(document.querySelectorAll(".ProseMirror [data-block-id]")).map((el) => el.getAttribute("data-block-id")),
    );
    assert(
      JSON.stringify(adaOrder) === JSON.stringify(benOrder),
      `${browserName}: inline block order diverged: ada=${JSON.stringify(adaOrder)} ben=${JSON.stringify(benOrder)}`,
    );

    // 5c. Ada pastes a 2-row rectangular TSV into row 2 of the table -> preview -> Apply -> Ben syncs -> version-safe Undo!
    const targetInput = adaPage
      .locator('.lp-table tbody tr:nth-child(2) input.lp-cell-input[type="text"]')
      .first();
    await targetInput.focus();
    await targetInput.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "WebKit viewer v2\tin_progress\tben\ttrue\nNew pasted check\ttodo\tada\tfalse");
      const evt = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(evt);
    });

    await adaPage.waitForSelector(".lp-paste-preview", { timeout: 5_000 });
    await adaPage.click('.lp-paste-preview button:has-text("Apply paste")');
    await benPage.waitForFunction(
      () => {
        const rows = document.querySelectorAll(".lp-table tbody tr");
        return rows.length === 3;
      },
      { timeout: 8_000 },
    );

    // Verify Undo last paste reverts the pasted row cleanly across BOTH tabs
    await adaPage.click('button:has-text("Undo last paste")');
    await benPage.waitForFunction(
      () => document.querySelectorAll(".lp-table tbody tr").length === 2,
      { timeout: 8_000 },
    );

    // 5d. Ada accepts Atlas's pending proposal -> Ben converges on status="done" for r2!
    await adaPage.click('button[role="tab"]:has-text("Review")');
    const reviewTargetLabel = await adaPage.textContent('.lp-rail .lp-card strong[title="r2.status"]');
    assert(
      reviewTargetLabel === "WebKit viewer · Status",
      `${browserName}: expected human-readable proposal label "WebKit viewer · Status", got "${reviewTargetLabel}"`,
    );
    await adaPage.click('.lp-rail button:has-text("Accept")');
    await benPage.waitForFunction(
      () => {
        const select = document.querySelector(".lp-table tbody tr:nth-child(2) select.lp-cell-input");
        return select && select.value === "done";
      },
      { timeout: 8_000 },
    );

    // Capture final desktop screenshot (1280x840) showing synced prose, bold, table, inline callout & Review panel
    await adaPage.screenshot({
      path: join(SCREENSHOT_DIR, `${browserName}-1280x840.png`),
      fullPage: false,
    });

    assert(consoleErrors.length === 0, `${browserName}: console errors: ${consoleErrors.join(" | ")}`);
    assert(pageErrors.length === 0, `${browserName}: page errors: ${pageErrors.join(" | ")}`);

    return {
      browser: browserName,
      version: browser.version(),
      viewports: viewportResults,
      dirtyHookVerified: true,
      focusStealProse: false,
      focusStealTable: false,
      multiplayerBoldSynced: true,
      inlineCalloutOrderMatch: true,
      spreadsheetPasteAndUndoVerified: true,
      proposalAcceptConverged: true,
      consoleErrors: 0,
      pageErrors: 0,
    };
  } finally {
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const pw = await loadPlaywright();

  const results = [];
  for (const [name, launcher] of [
    ["chromium", pw.chromium],
    ["webkit", pw.webkit],
  ]) {
    const res = await runBrowserSuite(launcher, name);
    results.push(res);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        screenshotDir: resolve(SCREENSHOT_DIR),
        browsers: results,
      },
      null,
      2,
    ),
  );
}

await main();
