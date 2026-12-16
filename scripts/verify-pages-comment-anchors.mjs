import assert from "node:assert/strict";

// Drag across the actual glyphs so selection also exercises the non-editable React node view.
async function dragQuote(page, locator, quote) {
  await locator.scrollIntoViewIfNeeded();
  const { left, right, y } = await locator.evaluate((el, text) => {
    const node = el.firstChild;
    const at = node.textContent.indexOf(text);
    if (at < 0) throw new Error(`Missing fixture text: ${text}`);
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + text.length);
    const rect = range.getBoundingClientRect();
    return { left: rect.left + 0.5, right: rect.right - 0.5, y: rect.top + rect.height / 2 };
  }, quote);
  await page.mouse.move(left, y);
  await page.mouse.down();
  await page.mouse.move(right, y, { steps: 12 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => getSelection().toString()), quote);
}

async function verifyPanelScroll(page) {
  for (const width of [420, 1280]) {
    const height = 840;
    await page.setViewportSize({ width, height });
    // Allow the header's border-box ResizeObserver to publish its current height.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const documentY = await page.evaluate(() => {
      window.scrollTo(0, window.innerHeight);
      return window.scrollY;
    });
    assert.ok(documentY > 400, "Fixture must scroll by at least 400 px");
    const drawer = width < 960;
    if (drawer) {
      const toggle = page.locator(".lp-topbar .lp-rail-toggle-btn");
      const bounds = await toggle.boundingBox();
      assert.ok(bounds && bounds.y >= 0, "Panel toggle must stay in view");
      await toggle.click();
    }
    const commentsTab = await page.getByRole("tab", { name: /Comments/ }).boundingBox();
    assert.ok(commentsTab && commentsTab.y >= 0 && commentsTab.y < height, "Comments tab must be in view");
    await page.mouse.click(commentsTab.x + commentsTab.width / 2, commentsTab.y + commentsTab.height / 2);
    const metrics = await page.locator(".lp-rail").evaluate((rail) => {
      const body = rail.querySelector(".lp-rail-body");
      body.scrollTop = body.scrollHeight;
      return {
        pageY: window.scrollY,
        panelY: body.scrollTop,
        tabsTop: rail.querySelector(".lp-rail-tabs").getBoundingClientRect().top,
        headerBottom: document.querySelector(".lp-topbar").getBoundingClientRect().bottom,
        lastBottom: body.querySelector("article:last-child").getBoundingClientRect().bottom,
      };
    });
    assert.equal(metrics.pageY, documentY, "Scrolling the panel must keep the document in place");
    assert.ok(metrics.panelY > 0 && metrics.lastBottom <= height + 1, "Last comment must be reachable");
    assert.ok(metrics.tabsTop >= 0 && Math.abs(metrics.tabsTop - metrics.headerBottom) <= 2,
      "Review tabs must stay below the sticky header");
    await page.getByRole("tab", { name: /Review/ }).click();
    if (drawer) await page.locator(".lp-rail .lp-rail-toggle-btn").click();
    await page.evaluate(() => window.scrollTo(0, 0));
  }
}

export async function verifyCommentAnchors({ page, viewer, store, server, owner, reader }) {
  const title = "Comment selection fixture";
  const { pageId } = await store.createPrivatePage(owner, {
    workspaceId: "ws-ux",
    title,
    initialBlocks: [
      { type: "paragraph", blockId: "intro", text: "Review the time before sharing." },
      { type: "callout", blockId: "note", text: "Discuss release timing together." },
      {
        blockId: "blk-checklist",
        type: "paragraph",
        text: "Verify a release checklist item. ".repeat(350),
      },
    ],
  });
  await store.pageApply(owner, {
    pageId,
    opId: "seed-review-comments",
    ops: Array.from({ length: 12 }, (_, i) => ({
      op: "comment", key: `review-${i}`, text: `Review checklist item ${i + 1}.`,
    })),
  });

  const invite = await store.createInvite(owner, pageId, {
    invitedUserId: reader.actorId,
    invitedHandle: reader.handle,
    role: "viewer",
  });
  await store.redeemInvite(reader, invite.token);
  for (const [tab, actor] of [[page, owner], [viewer, reader]]) {
    await tab.goto(server.mintBrowserRedeemUrl(actor, pageId));
    await tab.waitForSelector('[data-connection-state="synced"]');
    await tab.waitForSelector('.ProseMirror [data-block-id="intro"]');
  }
  await verifyPanelScroll(page);
  const paragraph = page.locator('.ProseMirror p[data-block-id="intro"]');
  const action = page.getByRole("button", { name: "Comment on selection", exact: true });
  const composer = page.getByPlaceholder("Add a comment…");

  async function postAndCheck(text, expectedBlock, expectedQuote) {
    await composer.fill(text);
    await page.getByRole("button", { name: "Post comment" }).click();
    await page.locator(".lp-rail article").filter({ hasText: text }).waitFor();
    const threads = Object.values(store.getPageStateInternal(pageId).commentThreads);
    const thread = threads.find((t) => t.comments.some((c) => c.text === text));
    assert.equal(thread?.blockId, expectedBlock);
    assert.equal(thread?.quotedText, expectedQuote);
  }

  // Edit and select backwards across the new text. Both spaces belong to the quote.
  await paragraph.click();
  await paragraph.evaluate((el) => getSelection().collapse(el.firstChild, "Review the time".length));
  await page.keyboard.insertText("line");
  const quote = " the timeline ";
  await paragraph.evaluate((el) => getSelection().collapse(el.firstChild, el.textContent.indexOf("before")));
  for (const _ of quote) await page.keyboard.press("Shift+ArrowLeft");
  assert.equal(await page.evaluate(() => getSelection().toString()), quote);
  await action.focus();
  await action.press("Enter");
  assert.equal(await page.locator(".lp-rail form blockquote").textContent(), quote);
  await composer.fill("Please clarify this wording.");

  // Force a room event and a page reread while the composer owns focus.
  await store.pageApply(owner, {
    pageId, opId: "refresh-during-comment",
    ops: [{ op: "comment", key: "remote", text: "Concurrent review note" }],
  });
  await page.locator(".lp-rail article").filter({ hasText: "Concurrent review note" }).waitFor();
  assert.equal(await composer.inputValue(), "Please clarify this wording.");
  await postAndCheck("Please clarify this wording.", "intro", quote);

  // Clearing a previous draft releases its target for the next selection.
  await composer.fill("Discard this note.");
  await composer.fill("");
  await page.getByRole("tab", { name: /Review/ }).click();
  const callout = page.getByText("Discuss release timing together.", { exact: true });
  await dragQuote(page, callout, "release timing");
  await page.getByRole("tab", { name: /Comments/ }).click();
  await postAndCheck("Is the date confirmed?", "note", "release timing");

  await paragraph.click();
  await dragQuote(page, paragraph, "Review");
  await page.keyboard.press("Control+Alt+m");
  await page.locator("textarea:focus").and(composer).waitFor();
  await page.getByRole("button", { name: "Remove quote" }).click();
  await postAndCheck("Keep the whole page in scope.", undefined, title);

  // A click back into the canvas deliberately collapses the next selection.
  await dragQuote(page, callout, "timing");
  await paragraph.click();
  await postAndCheck("A note for the whole page.", undefined, title);

  await dragQuote(viewer, viewer.getByText("Discuss release timing together.", { exact: true }), "timing");
  assert.equal(await viewer.getByRole("button", { name: "Comment on selection" }).isVisible(), false);
  await viewer.getByRole("tab", { name: /Comments/ }).click();
  await viewer.locator(".lp-rail article").filter({ hasText: "Is the date confirmed?" }).waitFor();
  assert.equal(await viewer.getByPlaceholder("Add a comment…").isVisible(), false);
  assert.equal(await viewer.locator(".lp-rail").getByRole("combobox").count(), 0);
  await verifyCommentMentions({ page, store, server, owner });
}

async function verifyCommentMentions({ page, store, server, owner }) {
  const teamId = "fixture-review-team";
  const agentId = "review-scout";
  const workspaceId = "review-workspace";
  store.setStandingTeamAdmission({
    teamId, workspaceId, designatedHumanOwner: owner,
    humanMembers: [{ actorId: "vercel:user:fixture-reader", handle: "review-reader", role: "viewer" }],
    agents: [{ actorId: agentId, handle: "Scout", boardProfile: "review-scout", harness: "codex" }],
    grantedBy: owner.actorId, grantedAt: new Date().toISOString(),
  });
  const { pageId } = await store.humanMutateBlocks(owner, {
    threadBinding: { workspaceId, teamId, threadId: "msg_fixture_1", source: "hq/fixture" },
    addBlocks: [{ block: { blockId: "intro", type: "paragraph", text: "Review the timeline." } }],
  });
  await page.goto(server.mintBrowserRedeemUrl(owner, pageId));
  await page.waitForSelector('[data-connection-state="synced"]');
  const paragraph = page.locator('.ProseMirror p[data-block-id="intro"]');
  await paragraph.evaluate((el) => {
    el.closest(".ProseMirror").focus();
    getSelection().selectAllChildren(el);
  });
  await page.getByRole("button", { name: "Comment on selection" }).click();
  const quote = await paragraph.textContent();
  const form = page.locator(".lp-rail form");
  const field = form.getByRole("combobox");
  const options = form.getByRole("option");
  await field.fill("@");
  await options.nth(1).waitFor();
  assert.equal(await options.count(), 2);
  const first = await field.getAttribute("aria-activedescendant");
  await field.press("ArrowDown");
  assert.notEqual(await field.getAttribute("aria-activedescendant"), first);
  await field.press("ArrowUp");
  assert.equal(await field.getAttribute("aria-activedescendant"), first);
  await field.press("Escape");
  assert.equal(await field.getAttribute("aria-expanded"), "false");
  await field.press("Enter");
  assert.equal(await field.inputValue(), "@\n");

  await field.fill("Check  today.");
  for (const _ of " today.") await field.press("ArrowLeft");
  await page.keyboard.type("@sco");
  await form.getByRole("option", { name: /@hq2\/review-scout/ }).waitFor();
  await field.press("Tab");
  assert.equal(await field.inputValue(), "Check @hq2/review-scout today.");
  assert.equal(await field.evaluate((el) => el === document.activeElement), true);
  assert.equal(await form.locator("blockquote").textContent(), quote);
  assert.equal(await page.evaluate(() => window.__hq2Dirty()), true);
  await form.getByRole("button", { name: "Post comment" }).click();
  const thread = page.locator(".lp-rail article").filter({ hasText: "Check @hq2/review-scout today." });
  const reply = thread.getByRole("combobox");
  await reply.fill("Please ask @review-r");
  await thread.getByRole("option", { name: /@review-reader/ }).click();
  assert.equal(await reply.inputValue(), "Please ask @review-reader ");
  assert.equal(await reply.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.type("and @sco");
  await reply.press("Enter");
  assert.equal(await reply.inputValue(), "Please ask @review-reader and @hq2/review-scout ");
  await reply.press("Backspace");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await thread.getByText("Please ask @review-reader and @hq2/review-scout", { exact: false }).waitFor();
  const saved = Object.values(store.getPageStateInternal(pageId).commentThreads).find(
    (item) => item.comments[0].text === "Check @hq2/review-scout today.",
  );
  assert.equal(saved.blockId, "intro");
  assert.equal(saved.quotedText, quote);
  assert.equal(saved.comments[1].text, "Please ask @review-reader and @hq2/review-scout");

  await field.fill("@sco");
  await options.first().waitFor();
  await store.removeMember(owner, pageId, agentId);
  await store.pageApply(owner, {
    pageId, opId: "refresh-mention-roster",
    ops: [{ op: "comment", key: "refresh", text: "Review roster updated" }],
  });
  await options.first().waitFor({ state: "hidden" });
  assert.equal(await field.inputValue(), "@sco");
  assert.equal(await field.evaluate((el) => el === document.activeElement), true);
}
