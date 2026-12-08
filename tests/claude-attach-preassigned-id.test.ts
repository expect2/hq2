import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { Hq2Daemon } from "../src/daemon/index.js";

it.each([false, true])("attach before Claude writes its first record, fork=%s", async (fork) => {
  const home = mkdtempSync(join(tmpdir(), "attach-before-file-"));
  try {
    const daemon = new Hq2Daemon({hq2Home:join(home,".hq2"),enableBoardPolling:false,enablePlugins:false,installGlobalHooks:false});
    const d = daemon as any;
    d.registry.register(new ClaudeHarnessAdapter(home));
    const created = await daemon.createSession({name:"reader",harness:"claude",cwd:home});
    const session = d.state.sessions.find((s:any)=>s.id===created.id);
    Object.assign(session,{runtimeMode:"protocol",harnessSessionId:randomUUID(),harnessSessionPersisted:false,status:"crashed"});
    if (fork) session.importedFrom = {originalSessionId:randomUUID(),forked:true};
    vi.spyOn(d.tmux,"hasSession").mockResolvedValue(false);
    const launched = vi.spyOn(d,"spawnInTmux").mockResolvedValue(undefined);
    await daemon.prepareAttachSession(created.id);
    const argv = (launched.mock.calls.at(-1)?.[1] as {argv:string[]}).argv;
    expect(argv).toContain("--session-id");
    expect(argv[argv.indexOf("--session-id")+1]).toBe(session.harnessSessionId);
  } finally {rmSync(home,{recursive:true,force:true});}
});
