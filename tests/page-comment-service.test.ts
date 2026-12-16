import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  forwardToLiveAuthority,
  PageAuthorityServer,
  PageAuthorityStore,
  readLiveAuthorityLock,
  type PageActor,
  type PageApplyReceipt,
  type PageCommentDelivery,
  type PageCommentDeliveryRef,
} from "../src/pages/index.js";

it("signals the daemon when a browser comment commits and gates the durable outbox with the service token", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hq2-page-comment-service-"));
  const store = new PageAuthorityStore({ dataDir });
  const server = new PageAuthorityServer({ store });
  const actor: PageActor = { actorId: "human:reviewer", kind: "human", handle: "reviewer" };
  const binding = { workspaceId: "default", source: "hq/samples", threadId: "msg_sample" };
  const connection = new AbortController();
  try {
    const { url } = await server.start();
    const { pageId } = await store.materializeThreadPage(actor, binding);
    const browserHeaders = { Authorization: `Bearer ${server.issueSessionToken(actor)}`, "Content-Type": "application/json" };
    const rpc = async <T,>(method: string, params = {}): Promise<T> => {
      const response = await forwardToLiveAuthority<T>(dataDir, `page.${method}`, null, params);
      if (!response.forwarded) throw new Error("Expected live Page authority");
      return response.result;
    };
    expect((await fetch(`${url}/api/service/rpc`, {
      method: "POST", headers: browserHeaders, body: JSON.stringify({ method: "page.listPendingCommentDeliveries" }),
    })).status).toBe(401);
    expect((await fetch(`${url}/api/service/events`, { headers: browserHeaders })).status).toBe(401);

    const serviceToken = readLiveAuthorityLock(dataDir)!.serviceToken;
    const stream = await fetch(`${url}/api/service/events`, {
      headers: { Authorization: `Bearer ${serviceToken}` },
      signal: connection.signal,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const nextFrame = async (): Promise<string> => {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Page service event stream closed");
        buffer += decoder.decode(value, { stream: true });
      }
      const index = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      return frame;
    };
    const wake = "event: board_comments_pending\ndata: {}";
    expect(await nextFrame()).toBe(wake);

    const comment = { op: "comment", key: "c1", text: "Please check @review-bot", quotedText: "Selected @text" };
    const submitted = await fetch(`${url}/api/pages/${pageId}/apply`, {
      method: "POST", headers: browserHeaders, body: JSON.stringify({ opId: "submit", ops: [comment] }),
    });
    expect(submitted.status).toBe(200);
    const receipt = await submitted.json() as PageApplyReceipt;
    const ref = { pageId, commentId: receipt.results[0]!.commentId! };
    expect(await nextFrame()).toBe(wake);
    expect(await rpc<PageCommentDeliveryRef[]>("listPendingCommentDeliveries")).toEqual([ref]);
    const claim = { ...ref, claimId: "test-worker" };
    expect(await rpc<PageCommentDelivery>("claimCommentDelivery", claim)).toMatchObject({
      ...ref, authorId: actor.actorId, text: comment.text, quotedText: comment.quotedText, threadBinding: binding,
    });
    expect(await rpc<boolean>("completeCommentDelivery", claim)).toBe(true);
    expect(await rpc<PageCommentDeliveryRef[]>("listPendingCommentDeliveries")).toEqual([]);
  } finally {
    connection.abort();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps comments local across all public routes that can materialize a client-supplied binding", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hq2-page-comment-binding-"));
  const store = new PageAuthorityStore({ dataDir });
  const server = new PageAuthorityServer({ store });
  const actor: PageActor = { actorId: "human:reader", kind: "human", handle: "reader" };
  try {
    const { url } = await server.start();
    const headers = {
      Authorization: `Bearer ${server.issueSessionToken(actor)}`,
      "Content-Type": "application/json",
    };
    const comment = { op: "comment", key: "c", text: "Local note" };
    const operations = [
      { route: "resolve-thread", params: { materialize: true } },
      { route: "apply", params: { opId: "first-apply", ops: [comment] } },
      { route: "run", params: { opId: "first-run", code: "await page.stageApply(page.input);", input: [comment] } },
    ];
    for (const { route, params } of operations) {
      const threadBinding = { workspaceId: "w", source: "hq/example", threadId: `msg_${route}` };
      const created = await fetch(`${url}/api/pages/${route}`, {
        method: "POST", headers, body: JSON.stringify({ threadBinding, ...params }),
      });
      expect(created.status).toBe(200);
      const page = store.resolveThreadPage(actor, threadBinding);
      expect(page.materialized).toBe(true);
      const posted = await fetch(`${url}/api/pages/${page.pageId}/apply`, {
        method: "POST", headers, body: JSON.stringify({ opId: "second-comment", ops: [comment] }),
      });
      expect(posted.status).toBe(200);
      expect((await posted.json() as PageApplyReceipt).results[0]?.status).toBe("delivered");
    }
    expect(store.listPendingCommentDeliveries()).toEqual([]);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
