import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect,it,vi } from 'vitest';
import { Hq2Daemon } from '../src/daemon/index.js';

it('Grok print fallback builds independently of the ACP loopback listener',async()=>{
  vi.stubEnv('HQ2_GROK_TRANSPORT','print');
  const root=mkdtempSync('/private/tmp/astra-print-mcp.');
  const daemon:any=new Hq2Daemon({hq2Home:join(root,'hq2'),homeDir:root,enablePlugins:false,enableBoardPolling:false,installGlobalHooks:false});
  const sess={name:'print',id:'scratch-print',harness:'grok',settings:{},cwd:root,host:'local',runtimeMode:'protocol',desiredState:'running',status:'completed',queuedWakeups:[],attachedClients:0,tmuxSession:'none'};
  daemon.state.sessions.push(sess);
  const original=daemon.mcpServer.ensureStarted.bind(daemon.mcpServer);
  let starts=0;
  daemon.mcpServer.ensureStarted=async()=>{starts++;return original()};
  try {
    const {built}=await daemon.protocolManager.hooks.buildCommand(sess,'Hello');
    const preview=await daemon.assembleSessionSystemPrompt(sess);
    console.log('PRINT',JSON.stringify({transport:built.transport,loopbackStarts:starts,issued:daemon.mcpServer.hasActiveTokenForSession(sess.id),attached:(built.acpConfig?.mcpServers?.length??0),cleanup:!!built.acpConfig?.onDriverRetired,previewMcp:preview.preview.sections.some((s:any)=>s.id==='harness-grok-mcp')}));
    expect({starts,activeGrant:daemon.mcpServer.hasActiveTokenForSession(sess.id),advertisesTools:preview.preview.sections.some((s:any)=>s.id==="harness-grok-mcp")}).toEqual({starts:0,activeGrant:false,advertisesTools:false});
    daemon.mcpServer.ensureStarted=async()=>{throw new Error("loopback unavailable in fixture")};
    const retry=await daemon.protocolManager.hooks.buildCommand(sess,'Still available');
    expect(retry.built.transport).toBe('turn-grok-stream-json');
  }finally{await daemon.mcpServer.close();vi.unstubAllEnvs();}
});
