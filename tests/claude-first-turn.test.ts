import { it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { Hq2Daemon } from "../src/daemon/index.js";

it("attaches to the recorded Claude conversation after an interrupted first turn", async () => {
  const home = mkdtempSync(join(tmpdir(), "astra-first-attach-"));
  try {
    const daemon = new Hq2Daemon({hq2Home:join(home, ".hq2"), enableBoardPolling:false, enablePlugins:false, installGlobalHooks:false});
    const internals = daemon as any;
    internals.registry.register(new ClaudeHarnessAdapter(home));
    const agent = await daemon.createSession({name:"reader", harness:"claude", cwd:home});
    const savedId = randomUUID();
    const session = internals.state.sessions.find((s:any) => s.id === agent.id);
    Object.assign(session, {runtimeMode:"protocol", harnessSessionId:savedId, harnessSessionPersisted:false, status:"crashed"});
    const dir = join(home, ".claude", "projects", home.replace(/[^a-zA-Z0-9-]/g, "-"));
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, savedId+".jsonl"),JSON.stringify({type:"user",sessionId:savedId,message:{role:"user",content:"Continue the first task"}})+"\n");
    vi.spyOn(internals.tmux,"hasSession").mockResolvedValue(false);
    const spawn = vi.spyOn(internals,"spawnInTmux").mockResolvedValue(undefined);
    await daemon.prepareAttachSession(agent.id);
    const argv = (spawn.mock.calls.at(-1)?.[1] as {argv:string[]}).argv;

    expect(argv.slice(1,3)).toEqual(["--resume",savedId]);
  } finally {rmSync(home,{recursive:true,force:true});}
});

it("resumes the interrupted fork itself once its destination transcript exists", () => {
  const home=mkdtempSync(join(tmpdir(),"astra-fork-"));
  try {
    const sourceId=randomUUID(), destinationId=randomUUID();
    const dir=join(home,".claude","projects","-scratch");
    mkdirSync(dir,{recursive:true});
    const adapter=new ClaudeHarnessAdapter(home);
    const session={kind:"agent",harness:"claude",name:"fork-review",cwd:"/scratch",settings:{permissions:"auto"},harnessSessionId:destinationId,harnessSessionPersisted:false,importedFrom:{originalSessionId:sourceId,forked:true}} as any;
    const build=()=>adapter.buildProtocolCommand({session,prompt:"continue",socketPath:"/tmp/fixture.sock"}).argv;
    expect(build()).toContain("--fork-session");
    writeFileSync(join(dir,destinationId+".jsonl"),JSON.stringify({type:"user",sessionId:destinationId,message:{role:"user",content:"Continue the fork task"}})+"\n");
    const argv=build();
    expect(argv[argv.indexOf("--resume")+1]).toBe(destinationId);
    expect(argv).not.toContain("--fork-session");
  } finally {rmSync(home,{recursive:true,force:true});}
});
