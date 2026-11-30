import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { evictAgentCache, runAgentSession, type AgentSessionConfig } from "../agent/agent-session.js";
import { readTranscriptEvents } from "../interaction/session-transcript.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { createPlayDB } from "../play/play-db-factory.js";
import { createPlayPresentation } from "../play/play-presentation.js";
import { PlayStore } from "../play/play-store.js";

it("binds a native option to one saved render across sessions and preserves free-text interpretation", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "inkos-scene-choice-"));
  const options = ["Review the ledger", "Return the key"];
  const calls: string[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const names = body.tools.map((tool: {function: {name: string}}) => tool.function.name);
    let name: string, args: object;
    if (names.includes("submit_play_turn")) {
      name = "submit_play_turn";
      args = { action: {actionKind:"wait", intent:"Read"}, summary:"Read the ledger", timeAdvance:{elapsed:"one minute",anchor:"noon",rationale:"Reading",synchronized:[]},
        changeIds:[], blocked:false, blockedReason:"", notes:[], sceneText:"The clerk opens another page.", suggestedActions:options };
    } else if (names.includes("submit_requested_operations")) {
      name = "submit_requested_operations";
      args = {editSubjects:[],currentReviewSubjects:[],coverStorySourceQuote:"",playableExportQuote:"",packageQuote:"",generateCoverQuote:"",coverQuote:"",sourceBindingQuote:"",sourceUseQuote:"",preDraftReviewQuote:"",contentReviewQuote:"",exportQuote:""};
    } else {
      name = "interactive-world__play_step";
      args = {input:options[0]};
    }
    calls.push(name);
    response.writeHead(200, {"Content-Type":"application/json"});
    response.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{id:"call-"+calls.length,type:"function",function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const baseUrl = 'http://127.0.0.1:'+(upstream.address() as {port:number}).port+'/v1';
  const client = createLLMClient({provider:"openai",service:"custom",configSource:"studio",baseUrl,model:"fixture",apiKey:"fixture",apiFormat:"chat",stream:false,temperature:0,thinkingBudget:0});
  const run: AgentSessionConfig = {projectRoot, workId:"library", sessionId:"play-session", sessionKind:"play", profileId:"interactive-world",
    bookId:null, language:"en", pipeline:new PipelineRunner({client,model:"fixture",projectRoot}), model:client._piModel!, apiKey:"fixture",stream:false};
  const store = new PlayStore(projectRoot);
  try {
    await store.createWorld({id:"library",title:"Ledger",premise:"A clerk waits",worldContract:"Read one page",visualContract:"",mode:"guided",choiceCount:2,language:"en"});
    await store.ensureRun("library", "main");
    await store.saveCurrentState("library","main",{turn:0});
    const db = createPlayDB(store.runDir("library","main"));
    try {
      for (const [id,type] of [["actor_player","actor"],["book","item"]] as const) {
        db.upsertEntity({id,type,label:id,summary:id,status:"present",createdEventId:"evt-0",updatedEventId:"evt-0"});
      }
    } finally { db.close!(); }
    const opening = createPlayPresentation(0, "A book lies open.", options);
    await store.savePresentation("library", "main", opening);
    const button: AgentSessionConfig = {...run, actionSource:"button", actionPayload:{playChoice:{renderId:opening.renderId,index:0}}};
    await expect(runAgentSession(button, options[1]!)).rejects.toMatchObject({code:"PLAY_CHOICE_MISMATCH"});
    expect(calls).toEqual([]);
    const attempts = await Promise.allSettled([runAgentSession(button,options[0]!),runAgentSession({...button,sessionId:"other-session",sessionKind:"work"},options[0]!)]);
    expect(attempts).toEqual(expect.arrayContaining([expect.objectContaining({status:"fulfilled",value:expect.objectContaining({completion:expect.objectContaining({status:"delivered"})})}),
      expect.objectContaining({status:"rejected",reason:expect.objectContaining({code:"PLAY_CHOICE_STALE"})})]));
    expect(calls).toEqual(["submit_play_turn"]);
    expect((await store.readEvents("library","main")).map(event=>event.rawInput)).toEqual([options[0]]);
    expect((await store.readPresentation("library","main"))?.renderId).not.toBe(opening.renderId);
    const free = await runAgentSession(run, options[0]!);
    expect(free.completion?.status).toBe("delivered");
    expect(calls.slice(1)).toContain("submit_requested_operations");
    expect((await store.readEvents("library","main")).map(event=>event.turn)).toEqual([1,2]);
    const transcripts = (await Promise.all(["play-session","other-session"].map(id=>readTranscriptEvents(projectRoot,id)))).flat();
    expect(transcripts.filter(event=>event.type==="request_committed")).toHaveLength(2);
    expect(transcripts.filter(event=>event.type==="request_failed").map(event=>event.errorCode).sort()).toEqual(["PLAY_CHOICE_MISMATCH","PLAY_CHOICE_STALE"]);
  } finally {
    evictAgentCache("play-session"); evictAgentCache("other-session");
    upstream.closeAllConnections(); await new Promise<void>((resolve,reject)=>upstream.close(error=>error?reject(error):resolve()));
    await rm(projectRoot,{recursive:true,force:true});
  }
}, 30000);
