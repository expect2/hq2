import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import { deriveArtifactCardActions } from "../src/shared/artifacts.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";

const IDE2_WEB_BIN =
  process.env.HQ2_IDE2_TEST_BIN?.trim() ||
  resolve(import.meta.dirname, "../../ide2-web/bin/ide2.mjs");

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("hq2 ↔ ide2 focused review integration (Design §7 Step 2 + overnight round-trip)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origIde2Bin = process.env.HQ2_IDE2_BIN;

  afterEach(async () => {
    if (origIde2Bin === undefined) {
      delete process.env.HQ2_IDE2_BIN;
    } else {
      process.env.HQ2_IDE2_BIN = origIde2Bin;
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("derives direct, independent card actions matching only what was published", () => {
    // Ella's pure Markdown plan -> Read only
    const docOnly = deriveArtifactCardActions({
      parts: [{ name: "retry-policy.md", kind: "markdown" }],
    });
    expect(docOnly.map((a) => a.label)).toEqual(["Read"]);

    // Wayne's finished change -> Walkthrough, Diff, Read, Preview, Link
    const mixed = deriveArtifactCardActions({
      parts: [
        { name: "notes.md", kind: "markdown" },
        { name: "demo.html", kind: "html" },
        { name: "PR #142", kind: "link", url: "https://github.com/org/repo/pull/142" },
      ],
      changeFileCount: 3,
      walkthroughStopCount: 4,
    });
    expect(mixed.map((a) => `${a.label}${a.detail ? ` (${a.detail})` : ""}`)).toEqual([
      "Walkthrough (4 stops)",
      "Diff (3 files)",
      "Read (notes.md)",
      "Preview (demo.html)",
      "PR #142",
    ]);

    // Pure HTML preview -> Preview only
    const htmlOnly = deriveArtifactCardActions({
      parts: [{ name: "demo.html", kind: "html" }],
    });
    expect(htmlOnly.map((a) => a.label)).toEqual(["Preview"]);

    // Pure external link -> link name only
    const linkOnly = deriveArtifactCardActions({
      parts: [{ name: "PR #142", kind: "link", url: "https://github.com/org/repo/pull/142" }],
    });
    expect(linkOnly.map((a) => a.label)).toEqual(["PR #142"]);
  });

  it("proves Astra's full overnight round-trip across real hq2d + real ide2 serve after deleting the branch & repo checkout", async () => {
    if (!existsSync(IDE2_WEB_BIN)) {
      return;
    }
    process.env.HQ2_IDE2_BIN = IDE2_WEB_BIN;

    const home = mkdtempSync(join(tmpdir(), "hq2-ide2-e2e-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "hq2-ide2-e2e-repo-"));
    cleanups.push(
      () => rmSync(home, { recursive: true, force: true }),
      () => rmSync(repoDir, { recursive: true, force: true }),
    );

    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Wayne",
          GIT_AUTHOR_EMAIL: "wayne@example.com",
          GIT_COMMITTER_NAME: "Wayne",
          GIT_COMMITTER_EMAIL: "wayne@example.com",
        },
        stdio: "pipe",
      });

    git(["init", "-b", "main"]);
    writeFileSync(join(repoDir, "retry.ts"), "export const MAX_MS = 30_000;\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "initial"]);

    git(["checkout", "-b", "feat/webhook-retries"]);
    writeFileSync(
      join(repoDir, "retry.ts"),
      "export const MAX_MS = 60_000;\nexport const HONOR_RETRY_AFTER = true;\n",
      "utf8",
    );
    git(["add", "."]);
    git(["commit", "-m", "raise retry cap to 60s"]);

    const policyV1 = join(repoDir, "retry-policy.md");
    const demoHtml = join(repoDir, "demo.html");
    writeFileSync(
      policyV1,
      "# Retry Policy\n\nRetry for up to 30 seconds.\n\n## Edge\n\nRetry for up to 30 seconds.\n",
      "utf8",
    );
    writeFileSync(demoHtml, "<!doctype html><html><body><h1>Demo</h1></body></html>", "utf8");

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    // Publish A1@1 (initial)
    const pub1 = await daemon.publishArtifact({
      title: "Webhook retries",
      summary: "Initial retry draft",
      author: "wayne",
      conversationId: "team:payments",
      channel: "payments",
      files: [policyV1],
      cwd: repoDir,
    });
    expect(pub1.revision.ref).toBe("A1@1");

    // Revise to A1@2 with diff snapshot + 3 walkthrough stops + repeated sentence in doc + HTML demo
    writeFileSync(
      policyV1,
      "# Retry Policy\n\nRetry for up to 60 seconds.\n\n## Edge\n\nRetry for up to 60 seconds.\n",
      "utf8",
    );
    // Also add an extra repo file referenced ONLY by a walkthrough `file:` stop (not in `--file` or `--diff`) to test review 606!
    const helperFile = join(repoDir, "context.txt");
    writeFileSync(helperFile, "Walkthrough-only source bytes preserved overnight.\n", "utf8");

    const pub2 = await daemon.publishArtifact({
      revise: "A1@1",
      summary: "Raised retry cap to 60s with walkthrough",
      author: "wayne",
      conversationId: "team:payments",
      channel: "payments",
      files: [policyV1, demoHtml],
      diffRange: "main..HEAD",
      repoPath: repoDir,
      walkthroughStops: [
        { target: "part:retry-policy.md", title: "Policy change", body: "Explains the 60s cap." },
        { target: "diff:retry.ts:1-2", title: "Retry cap code", body: "Updated MAX_MS to 60_000." },
        { target: "file:context.txt:1", title: "Background context", body: "Walkthrough-only file stop." },
        { target: "preview:demo.html", title: "Interactive demo", body: "Shows backoff curve." },
      ],
      cwd: repoDir,
    });
    expect(pub2.revision.ref).toBe("A1@2");
    expect(pub2.revision.change?.files.length).toBe(1);
    expect(pub2.revision.walkthrough?.length).toBe(4);

    // Record open review requests for @2 and (later) @3 so Finish review of @2 settles ONLY @2
    const reviewReqV2 = daemon.workspaceStore.appendLocalMessage("team:payments", {
      channel: "payments",
      text: "Please review A1@2 before merge.",
      labels: { kind: "review", status: "open", artifact: "A1", review_revision: "2" },
      by: { name: "wayne" },
    });

    // OVERNIGHT BOUNDARY: switch back to main, delete feature branch, and delete the entire repo checkout!
    git(["checkout", "main"]);
    git(["branch", "-D", "feat/webhook-retries"]);
    rmSync(repoDir, { recursive: true, force: true });

    // Morning: open Walkthrough directly from hq2 -> launches real ide2 serve --review-hq2
    const openedWalkthrough = await daemon.openArtifactUrl("A1", 2, { view: "walkthrough" });
    expect(openedWalkthrough.usedIde2).toBe(true);
    expect(openedWalkthrough.url).toContain("/auth?token=");
    expect(openedWalkthrough.url).toContain(encodeURIComponent("/review/walkthrough/A1/2"));

    // Preview action bypasses ide2 and opens hq2's own isolated /raw/ preview directly
    const openedPreview = await daemon.openArtifactUrl("A1", 2, {
      view: "preview",
      target: "demo.html",
    });
    expect(openedPreview.usedIde2).toBe(false);
    expect(openedPreview.url).toContain("/raw/A1/2/");
    expect(openedPreview.url).toContain("demo.html");

    // Exchange ide2 one-time bootstrap link for port-scoped cookie + CSRF token
    const ide2Url = new URL(openedWalkthrough.url);
    const ide2Port = Number(ide2Url.port);
    const authRes = await rawHttpRequest({
      port: ide2Port,
      method: "GET",
      path: `${ide2Url.pathname}${ide2Url.search}`,
      headers: { Host: `127.0.0.1:${ide2Port}` },
    });
    expect(authRes.status).toBe(302);
    const cookie = (authRes.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    expect(cookie).toContain(`ide2_sid_${ide2Port}=`);

    const pageRes = await rawHttpRequest({
      port: ide2Port,
      method: "GET",
      path: authRes.headers.location!,
      headers: { Host: `127.0.0.1:${ide2Port}`, Cookie: cookie },
    });
    expect(pageRes.status).toBe(200);
    const csrf = pageRes.body.match(/<meta name="ide2-csrf" content="([^"]+)"/)![1]!;

    // Fetch A1@2 through ide2 -> diff rows + walkthrough stops + isolated HTML preview URL all work AFTER repo deletion!
    const rev2Res = await rawHttpRequest({
      port: ide2Port,
      method: "GET",
      path: "/api/review/A1/2",
      headers: { Host: `127.0.0.1:${ide2Port}`, Cookie: cookie },
    });
    expect(rev2Res.status).toBe(200);
    const rev2 = JSON.parse(rev2Res.body);
    expect(rev2.walkthrough.length).toBe(4);
    // Walkthrough-only `file:context.txt` stop preserved its full bytes after checkout deletion (review 606)!
    expect(rev2.parts.find((p: { name: string }) => p.name === "context.txt")?.content).toContain(
      "Walkthrough-only source bytes preserved overnight.",
    );
    expect(rev2.change.files[0].path).toBe("retry.ts");
    expect(rev2.change.files[0].diff.rows.some((r: { newText?: string }) => r.newText?.includes("60_000"))).toBe(true);
    const demoPart = rev2.parts.find((p: { name: string }) => p.name === "demo.html");
    expect(demoPart.previewUrl).toContain("/raw/A1/2/");
    expect(demoPart.previewUrl).toContain("demo.html");
    expect(rev2.openReviewRequest?.decisionId).toBe(reviewReqV2.id);

    // Publish A1@3 with a new open review request BEFORE finishing @2 (tests Astra's non-clobber rule!)
    const pub3 = await daemon.publishArtifact({
      revise: "A1@2",
      summary: "Handle 429 Retry-After 90s",
      author: "wayne",
      conversationId: "team:payments",
      channel: "payments",
      texts: [
        {
          name: "retry-policy.md",
          content: "# Retry Policy\n\nRetry for up to 60 seconds.\n\n## Edge\n\nHonor provider Retry-After up to 90 seconds.\n",
        },
      ],
    });
    expect(pub3.revision.ref).toBe("A1@3");
    const reviewReqV3 = daemon.workspaceStore.appendLocalMessage("team:payments", {
      channel: "payments",
      text: "Please review A1@3.",
      labels: { kind: "review", status: "open", artifact: "A1", review_revision: "3" },
      by: { name: "wayne" },
    });

    // Annotate 2nd occurrence of repeated sentence on A1@2 and Finish review of @2
    const sendRes = await rawHttpRequest({
      port: ide2Port,
      method: "POST",
      path: "/api/review/A1/2/send",
      headers: {
        Host: `127.0.0.1:${ide2Port}`,
        Cookie: cookie,
        "X-IDE2-CSRF": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        notes: [
          {
            idempotencyKey: "draft_occ2_note",
            part: "retry-policy.md",
            quote: "Retry for up to 60 seconds.",
            occurrence: 2,
            stopId: "stop-2",
            text: "Does this cover 429 Retry-After: 90s?",
          },
          {
            idempotencyKey: "draft_removed_line",
            part: "retry.ts",
            side: "old",
            quote: "export const MAX_MS = 30_000;",
            text: "Confirm 30s default was not relied upon by legacy callers.",
          },
        ],
        finishReview: true,
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendBody = JSON.parse(sendRes.body);
    expect(sendBody.ok).toBe(true);
    expect(sendBody.annotations).toHaveLength(2);
    expect(sendBody.annotations[0].anchor.occurrence).toBe(2);
    expect(sendBody.annotations[1].anchor.side).toBe("old");
    expect(sendBody.reviewSettled).toBe(true);
    expect(sendBody.settledRevision).toBe(2);

    // Replaying the EXACT same Send batch (lost ack retry) MUST be idempotent: 0 duplicate notes, 0 duplicate thread posts (review 604 #1)!
    const replaySend = await rawHttpRequest({
      port: ide2Port,
      method: "POST",
      path: "/api/review/A1/2/send",
      headers: {
        Host: `127.0.0.1:${ide2Port}`,
        Cookie: cookie,
        "X-IDE2-CSRF": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        notes: [
          {
            idempotencyKey: "draft_occ2_note",
            part: "retry-policy.md",
            quote: "Retry for up to 60 seconds.",
            occurrence: 2,
            stopId: "stop-2",
            text: "Does this cover 429 Retry-After: 90s?",
          },
        ],
        finishReview: false,
      }),
    });
    expect(replaySend.status).toBe(200);

    // Verify note reached the thread ONCE with NO ephemeral 127.0.0.1:<port> URL and WITH durable passage labels (reviews 611, 613, 615 #4)
    const { extractArtifactPassageRef } = await import("../src/tui/redesign/SidePanels.js");
    const threadMsgs = daemon.workspaceStore
      .getLocalMessages("team:payments")
      .filter((m) => m.text.includes("Does this cover 429 Retry-After: 90s?"));
    expect(threadMsgs).toHaveLength(1);
    expect(threadMsgs[0]!.text).not.toContain("127.0.0.1:");
    expect(threadMsgs[0]!.text).toContain("Annotated **A1@2**");
    expect(threadMsgs[0]!.labels?.artifact).toBe("A1");
    expect(threadMsgs[0]!.labels?.artifact_rev).toBe("2");
    expect(threadMsgs[0]!.labels?.artifact_occ).toBe("2");
    expect(threadMsgs[0]!.labels?.artifact_note).toBeTruthy();
    const resolvedFromLabels = extractArtifactPassageRef(threadMsgs[0]!);
    expect(resolvedFromLabels).toMatchObject({
      ref: "A1",
      revision: 2,
      target: "retry-policy.md",
      occurrence: 2,
    });
    // Also resolves cleanly from plain Board reply text even without labels (survives daemon restarts!)
    const resolvedFromText = extractArtifactPassageRef({
      ...threadMsgs[0]!,
      labels: undefined,
    });
    expect(resolvedFromText).toMatchObject({
      ref: "A1",
      revision: 2,
      target: "retry-policy.md",
    });

    // Verify Finish review of @2 settled @2's review request and left @3 OPEN!
    const settledIds = daemon.workspaceStore.getState().settledDecisionIds;
    expect(settledIds).toContain(reviewReqV2.id);
    expect(settledIds).not.toContain(reviewReqV3.id);

    // Compare @3 against last reviewed revision (@2)
    const cmpRes = await rawHttpRequest({
      port: ide2Port,
      method: "GET",
      path: "/api/review/A1/3/compare/2",
      headers: { Host: `127.0.0.1:${ide2Port}`, Cookie: cookie },
    });
    expect(cmpRes.status).toBe(200);
    const cmp = JSON.parse(cmpRes.body);
    expect(cmp.fromRevision).toBe(2);
    expect(cmp.toRevision).toBe(3);
    expect(cmp.files[0].path).toBe("retry-policy.md");
    expect(cmp.files[0].diff.rows.some((r: { newText?: string }) => r.newText?.includes("90 seconds"))).toBe(true);
    expect(cmp.earlierAnnotations[0].anchor.occurrence).toBe(2);

    // Follow original note back to A1@2 -> still anchored on @2 occurrence #2!
    const backToV2 = await rawHttpRequest({
      port: ide2Port,
      method: "GET",
      path: "/api/review/A1/2",
      headers: { Host: `127.0.0.1:${ide2Port}`, Cookie: cookie },
    });
    expect(backToV2.status).toBe(200);
    const backBody = JSON.parse(backToV2.body);
    expect(backBody.annotations[0].revisionRef).toBe("A1@2");
    expect(backBody.annotations[0].anchor.occurrence).toBe(2);
    expect(backBody.lastReviewedRevision).toBe(2);
  });

  it("falls back cleanly to hq2's built-in page when ide2 is not installed", async () => {
    process.env.HQ2_IDE2_BIN = "/nonexistent/path/to/ide2";
    const home = mkdtempSync(join(tmpdir(), "hq2-ide2-fallback-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.publishArtifact({
      title: "Fallback doc",
      summary: "Simple spec",
      author: "ella",
      conversationId: "team:payments",
      channel: "payments",
      texts: [{ name: "spec.md", content: "# Spec\nHello\n" }],
    });

    const opened = await daemon.openArtifactUrl("A1", 1, { view: "read" });
    expect(opened.usedIde2).toBe(false);
    expect(opened.url).toContain("/a/A1/1");
  });

  it("enforces exact Finish review matching (A1@1 never closes A1@10 or unrelated decisions), removes settled review from Activity, and never writes disconnected builder:A1 into Desk A1 (reviews 604, 606, 607)", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-ide2-guards-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.publishArtifact({
      title: "Desk artifact",
      summary: "v1",
      author: "ella",
      conversationId: "team:payments",
      channel: "payments",
      texts: [{ name: "spec.md", content: "# Spec\nHello\n" }],
    });

    // 1. Add an open review for A1@10 and an unrelated rollout decision mentioning A1@1
    const req10 = daemon.workspaceStore.appendLocalMessage("team:payments", {
      channel: "payments",
      text: "Please review A1@10",
      labels: { kind: "review", status: "open", artifact: "A1", review_revision: "10" },
      by: { name: "ella" },
    });
    const unrelatedDecision = daemon.workspaceStore.appendLocalMessage("team:payments", {
      channel: "decisions",
      text: "Should we roll out after A1@1 lands?",
      labels: { kind: "decision", status: "open" },
      by: { name: "ella" },
    });

    // A1@1 MUST NOT see either request as its openReviewRequest!
    const meta1 = await daemon.getArtifactReviewMeta("A1", 1);
    expect(meta1.openReviewRequest).toBeUndefined();

    // Even if finishReview is sent on A1@1, neither req10 nor unrelatedDecision is settled!
    await daemon.sendArtifactReviewBatch({
      artifactRef: "A1",
      revisionNumber: 1,
      author: "you",
      notes: [],
      finishReview: true,
    });
    expect(daemon.workspaceStore.getState().settledDecisionIds).not.toContain(req10.id);
    expect(daemon.workspaceStore.getState().settledDecisionIds).not.toContain(unrelatedDecision.id);

    // 2. Settling an exact review thread removes it from Activity `forYou` (review 607)
    const snap = daemon.getSnapshot();
    const reviewThread = {
      id: "th_rev_exact",
      channel: "payments",
      title: "Review A1@1",
      rootText: "Review A1@1",
      preview: "Review A1@1",
      authorLabel: "ella",
      isHuman: false,
      labels: { kind: "review", status: "open", artifact: "A1", review_revision: "1" },
      replyCount: 0,
      createdAt: "2026-12-06T12:00:00Z",
      updatedAt: "2026-12-06T12:00:00Z",
    };
    const beforeAct = buildActivityItems({
      snapshot: snap,
      workspace: daemon.workspaceStore.getState(),
      threads: [reviewThread],
      transcriptsBySession: new Map(),
    });
    expect(beforeAct.forYou.some((i) => i.threadId === "th_rev_exact")).toBe(true);

    daemon.workspaceStore.markDecisionSettled("th_rev_exact");
    const afterAct = buildActivityItems({
      snapshot: snap,
      workspace: daemon.workspaceStore.getState(),
      threads: [reviewThread],
      transcriptsBySession: new Map(),
    });
    expect(afterAct.forYou.some((i) => i.threadId === "th_rev_exact")).toBe(false);

    // 3. Disconnected remote `builder:A1` MUST refuse Send & Compare and MUST NOT touch Desk's A1 (review 604 #2)
    const remoteSend = await daemon.sendArtifactReviewBatch({
      artifactRef: "builder:A1",
      revisionNumber: 1,
      author: "you",
      notes: [{ idempotencyKey: "draft_remote", text: "Note meant for builder" }],
      finishReview: true,
    });
    expect(remoteSend.ok).toBe(false);
    expect(remoteSend.error).toMatch(/offline/i);
    expect(daemon.artifactStore.get("A1")?.annotations.length).toBe(0);

    await expect(
      daemon.compareArtifactRevisionsWithFederation("builder:A1", 1, 2),
    ).rejects.toThrow(/offline/i);
  });

  it("supports Step 3 companion-tab reuse over SSE and Step 4 read-only proposed-edit diff + fleet agent badges", async () => {
    const { extractProposedEditFromInteraction } = await import(
      "../src/tui/redesign/RequestReviewDialog.js"
    );

    // 1. Proposed-edit extractor returns diff ONLY when toolInput carries file edits (null for shell/DB commands)
    expect(
      extractProposedEditFromInteraction({
        id: "req_bash",
        kind: "permission",
        toolName: "Bash",
        title: "Run psql",
        detail: JSON.stringify({ command: "psql -c 'DROP TABLE temp;'" }),
        options: [],
        requestedAt: new Date().toISOString(),
      }),
    ).toBeNull();

    const extracted = extractProposedEditFromInteraction({
      id: "req_edit",
      kind: "permission",
      toolName: "Edit",
      title: "Raise MAX to 60",
      detail: JSON.stringify({
        file_path: "src/retry.ts",
        old_string: "export const MAX = 30;",
        new_string: "export const MAX = 60;",
      }),
      options: [],
      requestedAt: new Date().toISOString(),
    });
    expect(extracted).toEqual({
      filePath: "src/retry.ts",
      oldText: "export const MAX = 30;",
      newText: "export const MAX = 60;",
    });

    // 1b. Real ClaudeStreamDriver control_request populates interaction.proposedEdit for Edit and omits it for Bash (review 616)
    const { ClaudeStreamDriver } = await import("../src/daemon/protocol/claude-stream-driver.js");
    const { defaultSpawnProcess } = await import("../src/daemon/protocol/types.js");
    const receivedInteractions: import("../src/shared/protocol.js").PendingInteraction[] = [];
    const fakeDriver = new ClaudeStreamDriver({
      argv: ["claude"],
      cwd: process.cwd(),
      env: {},
      spawnProcess: defaultSpawnProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: (interaction) => receivedInteractions.push(interaction),
        onInteractionResolved: () => {},
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    const handleLine = (fakeDriver as unknown as { handleLine(line: string): void }).handleLine.bind(fakeDriver);
    handleLine(
      JSON.stringify({
        type: "control_request",
        request_id: "claude_req_edit",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: {
            file_path: "src/retry.ts",
            old_string: "export const MAX = 30;",
            new_string: "export const MAX = 60;",
          },
        },
      }),
    );
    handleLine(
      JSON.stringify({
        type: "control_request",
        request_id: "claude_req_bash",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm -rf /tmp/scratch" },
        },
      }),
    );
    expect(receivedInteractions).toHaveLength(2);
    expect(receivedInteractions[0]!.detail).toBe("src/retry.ts");
    expect(receivedInteractions[0]!.proposedEdit).toEqual({
      filePath: "src/retry.ts",
      oldText: "export const MAX = 30;",
      newText: "export const MAX = 60;",
    });
    expect(extractProposedEditFromInteraction(receivedInteractions[0]!)).toEqual({
      filePath: "src/retry.ts",
      oldText: "export const MAX = 30;",
      newText: "export const MAX = 60;",
    });
    expect(receivedInteractions[1]!.proposedEdit).toBeUndefined();
    expect(extractProposedEditFromInteraction(receivedInteractions[1]!)).toBeNull();

    // 1c. HQ2_PREVIEW=1 resolves sibling ide2-web binary automatically without manual HQ2_IDE2_BIN (review 615 #1)
    if (existsSync(IDE2_WEB_BIN)) {
      const { resolveIde2Binary } = await import("../src/daemon/ide2-bridge.js");
      const prevBin = process.env.HQ2_IDE2_BIN;
      const prevPreview = process.env.HQ2_PREVIEW;
      try {
        delete process.env.HQ2_IDE2_BIN;
        process.env.HQ2_PREVIEW = "1";
        const resolved = resolveIde2Binary();
        expect(resolved).not.toBeNull();
        expect(resolved!.prefixArgs.join(" ")).toContain("ide2-web/bin/ide2.mjs");
      } finally {
        if (prevBin === undefined) delete process.env.HQ2_IDE2_BIN;
        else process.env.HQ2_IDE2_BIN = prevBin;
        if (prevPreview === undefined) delete process.env.HQ2_PREVIEW;
        else process.env.HQ2_PREVIEW = prevPreview;
      }
    }

    // 2. Proposed-edit preview is strictly read-only (POST /send -> 403) and /api/fleet/agents requires CSRF
    const home = mkdtempSync(join(tmpdir(), "hq2-ide2-step34-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.artifactServer.ensureStarted();
    const hq2Base = new URL(daemon.artifactServer.getBaseUrl()!);
    const hq2Port = Number(hq2Base.port);

    const proposedId = daemon.artifactServer.registerProposedEdit({
      id: "req_edit",
      title: "Proposed edit · src/retry.ts",
      author: "wayne",
      summary: "Raise MAX to 60",
      filePath: "src/retry.ts",
      oldText: "export const MAX = 30;",
      newText: "export const MAX = 60;",
    });

    const getProposed = await rawHttpRequest({
      port: hq2Port,
      method: "GET",
      path: `/api/review/${proposedId}/1`,
      headers: {
        Host: `127.0.0.1:${hq2Port}`,
        "X-HQ2-CSRF": daemon.artifactServer.csrfToken,
      },
    });
    expect(getProposed.status).toBe(200);
    expect(JSON.parse(getProposed.body).change.files[0].headText).toBe("export const MAX = 60;");

    const postProposed = await rawHttpRequest({
      port: hq2Port,
      method: "POST",
      path: `/api/review/${proposedId}/1/send`,
      headers: {
        Host: `127.0.0.1:${hq2Port}`,
        "X-HQ2-CSRF": daemon.artifactServer.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ notes: [], finishReview: true }),
    });
    expect(postProposed.status).toBe(403);

    const fleetUnauth = await rawHttpRequest({
      port: hq2Port,
      method: "GET",
      path: "/api/fleet/agents",
      headers: { Host: `127.0.0.1:${hq2Port}` },
    });
    expect(fleetUnauth.status).toBe(403);

    const fleetAuth = await rawHttpRequest({
      port: hq2Port,
      method: "GET",
      path: "/api/fleet/agents",
      headers: {
        Host: `127.0.0.1:${hq2Port}`,
        "X-HQ2-CSRF": daemon.artifactServer.csrfToken,
      },
    });
    expect(fleetAuth.status).toBe(200);
    expect(Array.isArray(JSON.parse(fleetAuth.body).agents)).toBe(true);

    // 3. Companion-tab SSE reuse (Step 3): once a tab is connected to /api/events, second openArtifactUrl returns reusedTab: true!
    if (existsSync(IDE2_WEB_BIN)) {
      process.env.HQ2_IDE2_BIN = IDE2_WEB_BIN;
      await daemon.publishArtifact({
        title: "Companion doc",
        summary: "v1",
        author: "ella",
        conversationId: "team:payments",
        channel: "payments",
        texts: [{ name: "spec.md", content: "# Spec\nHello\n" }],
      });
      const firstOpen = await daemon.openArtifactUrl("A1", 1, { view: "read" });
      expect(firstOpen.usedIde2).toBe(true);
      expect(firstOpen.reusedTab).toBe(false);

      const u = new URL(firstOpen.url);
      const ide2Port = Number(u.port);
      const auth = await rawHttpRequest({
        port: ide2Port,
        method: "GET",
        path: `${u.pathname}${u.search}`,
        headers: { Host: `127.0.0.1:${ide2Port}` },
      });
      const cookie = (auth.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;

      const sseNav = new Promise<string>((resolveNav) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: ide2Port,
            method: "GET",
            path: "/api/events",
            headers: { Host: `127.0.0.1:${ide2Port}`, Cookie: cookie },
          },
          (res) => {
            let buf = "";
            res.on("data", (c: Buffer) => {
              buf += c.toString("utf8");
              if (buf.includes("navigate-review")) {
                req.destroy();
                resolveNav(buf);
              }
            });
          },
        );
        req.on("error", () => {});
        req.end();
      });

      await new Promise((r) => setTimeout(r, 50));
      const secondOpen = await daemon.openArtifactUrl("A1", 1, { view: "read", target: "spec.md" });
      expect(secondOpen.usedIde2).toBe(true);
      expect(secondOpen.reusedTab).toBe(true);
      expect(await sseNav).toContain("/review/doc/A1/1/spec.md");
    }
  });
});
