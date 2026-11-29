import {createReplaceWorkArtifactTool} from '../harness/tools/work-artifacts.js';
import {executeExplicitCapabilityTool} from '../harness/explicit-action.js';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {registeredWorkSources} from '../harness/source-sets.js';
import {RequestDeliveryLedger} from '../agent/request-delivery.js';
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createLLMClient} from '../llm/provider.js';
import {PipelineRunner} from '../pipeline/runner.js';
import {runAgentSession,evictAgentCache} from '../agent/agent-session.js';

it('keeps recovery checkpoints available for fixed reads and rebinds an interrupted edit to its live source', async () => {
  const root = await mkdtemp(join(tmpdir(),'inkos-checkpoint-binding-'));
  try {
    const id = 'station';
    await saveWorkManifest(root, createWorkManifest({id,title:'Station',profileId:'interactive-film',language:'en'}));
    await mkdir(join(root,'works',id,'source'),{recursive:true});
    const graph = JSON.stringify({schemaVersion:1, projectId:id, title:'Station', variables:[], nodes:[], endings:[], characters:[]});
    const files = {'authoring-state.json':'{"rev":7}', 'story-graph.json':graph, 'snapshots/6.json':graph, 'snapshots/field-notes.md':'Platform notes.'};
    const publish = (path:string, content:string) => ({relativePath:`works/${id}/source/${path}`,content});
    const start = await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:Object.entries(files).map(([path,content])=>publish(path,content))});
    const sources = registeredWorkSources(start);
    const archive = sources.find(source=>source.recoveryCheckpoint)!;
    const live = sources.find(source=>source.kind==='story-graph')!;
    expect(sources.filter(source=>source.recoveryCheckpoint).map(source=>source.path)).toEqual(['source/snapshots/6.json']);
    const quote='Revise and review the scene.';
    const subject = (s:typeof live) => ({workId:id,artifactId:s.artifactId,quote});
    const old = new RequestDeliveryLedger(quote);
    old.initialize({reviewQuote:quote,exportQuote:null,requestedEdits:[{...subject(archive),baselineRevisionId:archive.revisionId}],currentReviewSubjects:[subject(archive)]});
    const saved = old.snapshot();
    const retry = new RequestDeliveryLedger(quote,saved);
    retry.reopenCheckpointBindings(start);
    expect(retry.snapshot()).toEqual(saved);
    expect([retry.editsChecked,retry.currentReviewsChecked]).toEqual([false,false]);
    const changed = await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:[publish('story-graph.json',graph.replace('Station','Night Station'))]});
    const output = registeredWorkSources(changed).find(s=>s.artifactId===live.artifactId)!;
    await retry.record(root,[],[output]);
    retry.initialize({reviewQuote:quote,exportQuote:null,requestedEdits:[{...subject(live),baselineRevisionId:live.revisionId}],currentReviewSubjects:[subject(live)]});
    expect(retry.snapshot().requestedEdits).toEqual([{...subject(live),baselineRevisionId:live.revisionId,writtenRevisionId:output.revisionId}]);
    expect(retry.snapshot().steps[0]!.targets).toEqual([{workId:id,artifactId:live.artifactId,version:'current'}]);
    const history = new RequestDeliveryLedger('Review the earlier version.');
    history.initialize({reviewQuote:'Review the earlier version.',exportQuote:null});
    const reference={workId:id,artifactId:archive.artifactId};
    await expect(history.bind(root,{steps:[{id:'review',targets:[reference]}]})).rejects.toMatchObject({code:'DELIVERY_CHECKPOINT_REQUIRES_FIXED_REVISION'});
    await history.bind(root,{steps:[{id:'review',targets:[{...reference,version:'fixed',revisionId:archive.revisionId}]}]});
    expect(history.snapshot().steps[0]!.targets[0]!.revisionId).toBe(archive.revisionId);
    const prose = await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:[
      publish('book.json','{"id":"station"}'),publish('story/snapshots/4/state/facts.json','[]'),publish('story/state/facts.json','[]'),
    ]});
    expect(registeredWorkSources(prose).filter(s=>s.recoveryCheckpoint).map(s=>s.path).sort()).toEqual(['source/snapshots/6.json','source/story/snapshots/4/state/facts.json']);
  } finally {await rm(root,{recursive:true,force:true});}
});

it('reviews the current planning source before drafting and repeats the prerequisite after a plan version changes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-plan-before-draft-'));
  await saveWorkManifest(root,createWorkManifest({id:'short',title:'The Key',profileId:'short-fiction',language:'en'}));
  await mkdir(join(root,'works/short/source'),{recursive:true});
  const quote='Review the plan before drafting the prose.';
  const request='Create a one-chapter plan. '+quote;
  const stage={workId:'short',chapters:1,charsPerChapter:40,minChapterLength:20,maxChapterLength:60,openingHookChars:null,coverRequired:false};
  let mainCalls=0,reviews=0,drafts=0;const sourceVersions:string[]=[];
  const states:Array<ReturnType<RequestDeliveryLedger['snapshot']>>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());
    const worker=body.tools[0].function.name;let name:string,args:unknown;
    if(worker==='submit_requested_operations'){name=worker;args={editSubjects:[],currentReviewSubjects:[],coverStorySourceQuote:'',playableExportQuote:'',packageQuote:'',generateCoverQuote:'',coverQuote:'',sourceBindingQuote:'',sourceUseQuote:'',preDraftReviewQuote:quote,contentReviewQuote:'',exportQuote:''};}
    else if(worker==='resolve_plan_review_prerequisite'){name=worker;args={operation:'evaluate_plan_before_prose',reviewInstruction:quote};}
    else if(worker==='submit_short_outline'){name=worker;args={storyTitle:'The Key',planMarkdown:'The keeper returns a key.',chapter_1_plan:'Return the borrowed key.'};}
    else if(worker==='submit_artifact_review'){reviews++;name=worker;args={summary:'Evaluated the supplied plan.',observationCodes:[]};}
    else if(worker==='submit_short_chapter'){drafts++;expect(reviews).toBe(2);name=worker;args={storyTitle:'The Key',number:1,title:'Return',content:'The keeper returns the borrowed key to its owner. They check the worn metal together beside the door. The owner thanks her, and she leaves quietly.'};}
    else{
      mainCalls++;
      if(mainCalls===1){name='short-fiction__plan_short_fiction';args={...stage,direction:'The keeper returns a borrowed key.'};}
      else if([2,4,6].includes(mainCalls)){
        const work=await loadWorkManifest(root,'short'),outline=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/outline/v001.md'))!;
        expect(outline.currentRevisionId).not.toBeNull();sourceVersions.push(outline.currentRevisionId!);
        if(mainCalls===4)await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,writes:[{relativePath:'works/short/source/outline/v001.md',content:'The keeper returns the key at dawn, after checking its number.'}]});
        name='short-fiction__draft_short_fiction';args=stage;
      }else if([3,5].includes(mainCalls)){
        const work=await loadWorkManifest(root,'short'),outline=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/outline/v001.md'))!;
        name='workspace__review_work_artifact';args={artifactId:outline.id,instruction:quote};
      }else{name='finish_turn';args={status:'delivered',message:'The reviewed plan and draft are saved.'};}
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:'preflight-'+mainCalls+'-'+reviews+'-'+drafts,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const config={projectRoot:root,sessionId:'pre-draft-review',bookId:null,workId:'short',profileId:'short-fiction',language:'en',model:client._piModel!,apiKey:'fixture',stream:false,pipeline:new PipelineRunner({projectRoot:root,client,model:'fixture'}),onDeliveryStateChange:async(state:ReturnType<RequestDeliveryLedger['snapshot']>)=>{states.push(state);}};
  try{
    const result=await runAgentSession(config,request);
    expect(result.errorMessage).toBeUndefined();expect(result.completion?.status).toBe('delivered');
    const errors=result.messages.filter((m:any)=>m.role==='toolResult'&&m.isError).map((m:any)=>JSON.parse(m.content[0].text));
    expect(errors.map(e=>e.code)).toEqual(['PRE_DRAFT_REVIEW_REQUIRED','PRE_DRAFT_REVIEW_REQUIRED']);
    expect(reviews).toBe(2);expect(drafts).toBe(1);expect(sourceVersions[0]).toBe(sourceVersions[1]);expect(sourceVersions[2]).not.toBe(sourceVersions[1]);
    const final=states.at(-1)!;expect(final.steps.map(s=>({id:s.id,beforeDraft:s.beforeDraft}))).toEqual([{id:'pre_draft_review',beforeDraft:true}]);
    expect(final.receipts.map(receipt=>receipt.operation)).toEqual(['review','review']);
    const restored=new RequestDeliveryLedger(request,JSON.parse(JSON.stringify(final)));
    await expect(restored.requireBeforeDraft(root,'short',['source/outline/v001.md'])).resolves.toBeUndefined();
    await saveWorkManifest(root,createWorkManifest({id:'library',title:'Reference stories',profileId:'workspace-default',language:'en'}));
    await mkdir(join(root,'works/library/source'),{recursive:true});
    const library=await syncWorkSourceArtifacts({projectRoot:root,workId:'library',accept:true,writes:[{relativePath:'works/library/source/reading.md',content:'An original reference passage.'}]});
    const sample={workId:'library',artifactId:library.artifacts[0]!.id,version:'current' as const};
    const plan=restored.snapshot().steps[0]!.targets;
    await expect(restored.bind(root,{steps:[{id:'pre_draft_review',targets:[...plan,sample]}]},{workId:'short',paths:['source/outline/v001.md']})).rejects.toMatchObject({code:'DELIVERY_PLAN_SOURCE_REQUIRED'});
    expect(restored.snapshot().steps[0]!.targets).toEqual(plan);
    const legacy=restored.snapshot();legacy.steps[0]!.targets.push(sample);
    const repaired=new RequestDeliveryLedger(request,legacy);
    await repaired.requireBeforeDraft(root,'short',['source/outline/v001.md']);
    expect(repaired.snapshot().steps[0]!.targets).toEqual(plan);
    expect(repaired.snapshot().receipts).toEqual(final.receipts);
    expect(JSON.parse(await readFile(join(root,'works/short/source/final/short-story.json'),'utf8')).chapters).toHaveLength(1);
  }finally{evictAgentCache(config.sessionId);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('retains requested operations across restoration and requires every declared source version even when a review was never attempted',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-request-delivery-'));
  try{
    const request='Create two scenes. Review and export both.';
    const ledger=new RequestDeliveryLedger(request);
    expect(()=>ledger.requireDeclaration()).toThrow(expect.objectContaining({code:'DELIVERY_REQUIREMENTS_UNDECLARED'}));
    const steps=[{id:'review',operation:'review' as const,sourceQuote:'Review and export both.'},{id:'export',operation:'export' as const,sourceQuote:'Review and export both.'}];
    ledger.initialize({reviewQuote:'Review and export both.',exportQuote:'Review and export both.'});
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await saveWorkManifest(root,createWorkManifest({id:'work',title:'Scenes',profileId:'script',language:'en'}));
    await mkdir(join(root,'works/work/source'),{recursive:true});
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'work',accept:true,writes:[{relativePath:'works/work/source/one.md',content:'A visitor arrives.'},{relativePath:'works/work/source/two.md',content:'The visitor leaves.'}]});
    const targets=work.artifacts.map(a=>({workId:work.id,artifactId:a.id}));
    const sources=work.artifacts.map(a=>({workId:work.id,artifactId:a.id,revisionId:a.currentRevisionId!}));
    const restoredBinding=new RequestDeliveryLedger(request,ledger.snapshot());
    restoredBinding.initialize({reviewQuote:null,exportQuote:null,currentReviewSubjects:targets.map(t=>({...t,quote:"Review and export both."}))});
    const bound=new RequestDeliveryLedger(request,restoredBinding.snapshot());
    expect(bound.currentReviewsChecked).toBe(true);
    const required=bound.snapshot().steps.find(s=>s.id==="review")!.targets;
    expect(required.map(s=>s.artifactId)).toEqual(targets.map(t=>t.artifactId));
    await expect(bound.bind(root,{steps:[{id:"review",targets:[targets[0]!]}]})).rejects.toMatchObject({
      code:"DELIVERY_REQUIREMENT_REMOVED",stepId:"review",requiredTargets:required,
    });
    const withReport=await syncWorkSourceArtifacts({projectRoot:root,workId:work.id,accept:true,writes:[
      {relativePath:"works/work/source/reviews/result.json",content:JSON.stringify({result:"reviewed"})},
    ]});
    const output=withReport.artifacts.find(a=>!work.artifacts.some(prior=>prior.id===a.id))!;
    await expect(bound.bind(root,{steps:[{id:"review",targets:[...targets,{workId:work.id,artifactId:output.id}]}]}))
      .rejects.toMatchObject({code:"DELIVERY_REVIEW_SUBJECT_OUT_OF_SCOPE",recovery:{action:"bind_delivery_sources"}});
    expect(bound.snapshot().steps.find(s=>s.id==="review")!.targets).toEqual(required);
    const singleRequest="Review the first scene using the other scene as a reference.";
    const oldSingle=new RequestDeliveryLedger(singleRequest);
    oldSingle.initialize({reviewQuote:"Review the first scene",exportQuote:null,currentReviewSubjects:[]});
    await oldSingle.bind(root,{steps:[{id:"review",targets:[{workId:work.id,artifactId:output.id}]}]});
    const legacySingle=oldSingle.snapshot();
    legacySingle.reviewSubjectsVersion=2;
    const corrected=new RequestDeliveryLedger(singleRequest,legacySingle);
    expect(corrected.currentReviewsChecked).toBe(false);
    corrected.initialize({reviewQuote:"Review the first scene",exportQuote:null,currentReviewSubjects:[{...targets[0]!,quote:"Review the first scene"}]});
    expect(corrected.snapshot().steps.find(s=>s.id==="review")?.targets.map(t=>t.artifactId)).toEqual([targets[0]!.artifactId]);
    await expect(corrected.bind(root,{steps:[{id:"review",targets:[{workId:work.id,artifactId:output.id}]}]})).rejects.toMatchObject({code:"DELIVERY_REVIEW_SUBJECT_OUT_OF_SCOPE"});
    const mixed=new RequestDeliveryLedger("Review the first scene and the future report.");
    mixed.initialize({reviewQuote:"Review the first scene",exportQuote:null,currentReviewSubjects:[{...targets[0]!,quote:"Review the first scene"}],
      pendingReviewQuotes:["the future report"]});
    expect(mixed.snapshot().steps.map(s=>[s.sourceQuote,s.targets.length])).toEqual([["Review the first scene",1],["the future report",0]]);
    await mixed.bind(root,{steps:[{id:"review-subject-1",targets:[{workId:work.id,artifactId:output.id}]}]});
    await ledger.bind(root,{steps:steps.map(step=>({...step,targets}))});
    await ledger.bind(root,{steps:steps.map(step=>({...step,targets:sources}))});
    expect(ledger.snapshot().steps.flatMap(step=>step.targets).every(target=>target.version==='current'&&target.revisionId===undefined)).toBe(true);
    await ledger.record(root,[{operation:'export',sources}]);
    const restored=new RequestDeliveryLedger(request,JSON.parse(JSON.stringify(ledger.snapshot())));
    const legacy={...restored.snapshot(),newContentQuote:'Create two scenes.'};
    const upgraded=new RequestDeliveryLedger(request,legacy);
    expect(upgraded.interpretationComplete).toBe(true);
    expect(upgraded.snapshot().steps).toEqual(restored.snapshot().steps);
    expect(upgraded.snapshot().receipts).toEqual(restored.snapshot().receipts);
    const {coverQuote: _oldCover, ...beforeCoverScope}=restored.snapshot();
    const oldRequest=new RequestDeliveryLedger(request,beforeCoverScope);
    expect(oldRequest.interpretationComplete).toBe(false);
    oldRequest.initialize({reviewQuote:null,exportQuote:null,coverQuote:null});
    expect(oldRequest.interpretationComplete).toBe(true);
    expect(oldRequest.requiresCover).toBe(false);
    expect(oldRequest.snapshot().steps).toEqual(restored.snapshot().steps);
    expect(oldRequest.snapshot().receipts).toEqual(restored.snapshot().receipts);
    const coverOnly=new RequestDeliveryLedger('Deliver the saved cover.');
    coverOnly.initialize({coverQuote:'Deliver the saved cover.',reviewQuote:null,exportQuote:null});
    const restoredCover=new RequestDeliveryLedger('Deliver the saved cover.',JSON.parse(JSON.stringify(coverOnly.snapshot())));
    expect(restoredCover.hasRequirements).toBe(true);
    expect(restoredCover.requiresCover).toBe(true);
    await expect(restored.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await restored.bind(root,{steps:[{id:'export',targets}]});
    expect(restored.snapshot().steps.map(step=>step.operation)).toEqual(['review','export']);
    await expect(restored.bind(root,{steps:[{id:'unknown',targets}]})).rejects.toMatchObject({code:'DELIVERY_STEP_UNKNOWN'});
    await restored.record(root,[{operation:'review',sources:[sources[0]!]}]);
    await expect(restored.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await restored.record(root,[{operation:'review',sources:[sources[1]!]}]);
    await expect(restored.validate(root)).resolves.toBeUndefined();
    const changed=await syncWorkSourceArtifacts({projectRoot:root,workId:'work',accept:true,writes:[{relativePath:'works/work/source/two.md',content:'The visitor returns.'}]});
    await expect(restored.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const current=changed.artifacts.find(a=>a.id===targets[1]!.artifactId)!;
    const revised=[{...targets[1]!,revisionId:current.currentRevisionId!}];
    await restored.record(root,[{operation:'review',sources:revised},{operation:'export',sources:revised}]);
    await expect(restored.validate(root)).resolves.toBeUndefined();
    const exportOnly=new RequestDeliveryLedger('Export the first scene.');
    exportOnly.initialize({reviewQuote:null,exportQuote:'Export the first scene.'});
    await exportOnly.bind(root,{steps:[{id:'export',targets:[targets[0]!]}]});
    await exportOnly.record(root,[{operation:'export',sources:[sources[0]!]}]);
    await expect(exportOnly.validate(root)).resolves.toBeUndefined();
    const historical=new RequestDeliveryLedger('Review the earlier second scene.');
    historical.initialize({reviewQuote:'Review the earlier second scene.',exportQuote:null});
    await historical.bind(root,{steps:[{id:'review',targets:[{...sources[1]!,version:'fixed'}]}]});
    await historical.record(root,[{operation:'review',sources:[sources[1]!]}]);
    await expect(historical.validate(root)).resolves.toBeUndefined();
    expect(()=>new RequestDeliveryLedger('A new unrelated request.',restored.snapshot())).toThrow(expect.objectContaining({code:'DELIVERY_REQUEST_CONFLICT'}));
  }finally{await rm(root,{recursive:true,force:true});}
});

it('keeps an unattempted requested review pending in the main agent and isolates a later export-only request',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-required-review-'));
  await saveWorkManifest(root,createWorkManifest({id:'work',title:'Scene',profileId:'script',language:'en'}));
  await mkdir(join(root,'works/work/source'),{recursive:true});
  const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'work',accept:true,writes:[{relativePath:'works/work/source/script.md',content:'The visitor returns the key.\n'}]});
  const artifactId=work.artifacts[0]!.id,target={workId:'work',artifactId};
  const requested='Review and export the current script.',exportOnly='Export the current script.';
  let phase:'both'|'export'='both',mainCalls=0,reviews=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString());
    let reply:{name:string;args:unknown};
    if(body.tools[0].function.name==='submit_requested_operations'){
      const inputs=body.messages.filter((m:any)=>m.role==='user').map((m:any)=>m.content);
      expect(inputs.at(-1)).toBe(phase==='both'?requested:exportOnly);
      expect(JSON.parse(inputs[0]).registeredSources).toContainEqual({number:1,path:'source/script.md',kind:'script'});
      expect(inputs).toHaveLength(2);
      expect(body.temperature).toBeUndefined();expect(body.tool_choice).toBeUndefined();
      reply={name:'submit_requested_operations',args:{editSubjects:[],currentReviewSubjects:[],coverStorySourceQuote:'',playableExportQuote:'',packageQuote:'',generateCoverQuote:'',coverQuote:'',sourceBindingQuote:'',sourceUseQuote:'',preDraftReviewQuote:'',contentReviewQuote:phase==='both'?requested:'',exportQuote:phase==='both'?requested:exportOnly}};
    }else if(body.tools[0].function.name==='submit_artifact_review'){
      reviews++;reply={name:'submit_artifact_review',args:{summary:'The scene is coherent.',observationCodes:[]}};
    }else{
      const plan={name:'bind_delivery_sources',args:{steps:[{id:'export',targets:[target]}]}};
      const bindReview={name:'bind_delivery_sources',args:{steps:[{id:'review',targets:[target]}]}};
      const exportAction={name:'workspace__export_work',args:{artifactId}};
      const finish={name:'finish_turn',args:{status:'delivered',message:'Completed.'}};
      const replies=phase==='both'?[exportAction,plan,finish,bindReview,{name:'workspace__review_work_artifact',args:{artifactId,instruction:'Review this source.'}},finish]:[exportAction,plan,finish];
      reply=replies[mainCalls++]!;
      if(!reply){res.writeHead(500);res.end();return;}
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:'call-'+phase+'-'+mainCalls+'-'+reviews,type:'function',function:{name:reply.name,arguments:JSON.stringify(reply.args)}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const states:Array<ReturnType<RequestDeliveryLedger['snapshot']>>=[];
  const config={projectRoot:root,sessionId:'required-review',bookId:null,workId:'work',profileId:'script',language:'en',model:client._piModel!,apiKey:'fixture',stream:false,pipeline:new PipelineRunner({projectRoot:root,client,model:'fixture'}),onDeliveryStateChange:async(state:ReturnType<RequestDeliveryLedger['snapshot']>)=>{states.push(state);}};
  try{
    const result=await runAgentSession(config,requested);
    expect(result.errorMessage).toBeUndefined();expect(result.completion?.status).toBe('delivered');
    expect(result.messages.some((m:any)=>m.role==='toolResult'&&m.toolName==='finish_turn'&&m.isError)).toBe(true);
    expect(states.some(state=>state.steps.length===2&&state.receipts.some(r=>r.operation==='export')&&!state.receipts.some(r=>r.operation==='review'))).toBe(true);
    expect(reviews).toBe(1);
    phase='export';mainCalls=0;
    const exported=await runAgentSession(config,exportOnly);
    expect(exported.errorMessage).toBeUndefined();expect(exported.completion?.status).toBe('delivered');
    expect(reviews).toBe(1);expect(states.at(-1)?.steps.map(step=>step.operation)).toEqual(['export']);
  }finally{evictAgentCache(config.sessionId);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('requires an accepted change to the named source from this request even after successful review and export',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-edit-evidence-')),workId='gallery';
  try{
    await saveWorkManifest(root,createWorkManifest({id:workId,title:'Gallery',profileId:'script',language:'en'}));
    await mkdir(join(root,'works',workId,'source'),{recursive:true});
    const path='works/gallery/source/afterword.md';
    const save=(content:string)=>syncWorkSourceArtifacts({projectRoot:root,workId,accept:true,writes:[{relativePath:path,content}]});
    const initial=(await save('The room is quiet.')).artifacts[0]!;
    const request='Rewrite the afterword, review it and export it.';
    const target={workId,artifactId:initial.id,version:'current' as const};
    const ref=(revisionId:string)=>({workId,artifactId:initial.id,revisionId});
    const operations={requestedEdits:[{workId,artifactId:initial.id,baselineRevisionId:initial.currentRevisionId!,quote:'Rewrite the afterword'}],
      reviewQuote:'review it',exportQuote:'export it'};
    const ledger=new RequestDeliveryLedger(request);ledger.initialize(operations);
    await ledger.bind(root,{steps:[{id:'review',targets:[target]},{id:'export',targets:[target]}]});
    const reviewAndExport=(revision:string)=>[{operation:'review' as const,sources:[ref(revision)]},{operation:'export' as const,sources:[ref(revision)]}];
    await ledger.record(root,reviewAndExport(initial.currentRevisionId!));
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE',missing:[{reason:'requested_source_unchanged'}],recovery:{parameters:ref(initial.currentRevisionId!)}});
    const external=(await save('A draft from another editor.')).artifacts[0]!;
    await ledger.record(root,reviewAndExport(external.currentRevisionId!));
    await expect(new RequestDeliveryLedger(request,ledger.snapshot()).validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE',missing:[{reason:'current_edit_not_from_request'}],recovery:{parameters:ref(external.currentRevisionId!)}});
    const tool=createReplaceWorkArtifactTool(root,workId);
    const edited=await executeExplicitCapabilityTool({projectRoot:root,workId,tool,binding:{capabilityId:'workspace',
      actionId:tool.name,profileId:'script',risk:'recoverable-write'},parameters:{artifactId:initial.id,expectedRevisionId:external.currentRevisionId,content:'The visitors left their letters on the desk.'}});
    const revision=edited.artifacts.find(a=>a.artifactId===initial.id)!.revisionId!;
    await ledger.record(root,reviewAndExport(revision),edited.artifacts);
    await new RequestDeliveryLedger(request,ledger.snapshot()).validate(root);
    const legacy=ledger.snapshot();delete legacy.requestedEdits;
    const restored=new RequestDeliveryLedger(request,legacy);
    await restored.record(root,[],edited.artifacts);restored.initialize(operations);
    await restored.validate(root);
  }finally{await rm(root,{recursive:true,force:true});}
});

it('requires the requested chapter range across retries and permits a planning-only request on the same Work',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-chapter-delivery-'));
  const writing='Outline twelve chapters and write the first two chapters.';
  const planning='Outline twelve chapters and export the existing prose.';
  const calls:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const input=JSON.parse(body.messages.filter((m:{role:string})=>m.role==='user').at(-1).content);
    calls.push(input.authorRequest);
    const result=input.authorRequest===writing?{authorQuote:'write the first two chapters',ranges:[[1,2]]}:{authorQuote:'',ranges:[]};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',
      message:{tool_calls:[{id:'scope',type:'function',function:{name:'identify_requested_chapter_prose',arguments:JSON.stringify(result)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const work=createWorkManifest({id:'garden',title:'The Garden',profileId:'longform-novel',language:'en'});
    await saveWorkManifest(root,work);
    await mkdir(join(root,'works',work.id,'source','chapters'),{recursive:true});
    const write=(file:string,content:string)=>({relativePath:'works/garden/source/'+file,content});
    await syncWorkSourceArtifacts({projectRoot:root,workId:work.id,accept:true,writes:[write('book.json','{}'),write('chapters/0001_Spring.md','The seedlings open.')]});
    const ledger=new RequestDeliveryLedger(writing);
    const check=(l:RequestDeliveryLedger)=>l.checkChapterProduction(root,work.id,work,client,async()=>{});
    await expect(check(ledger)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE',missing:[{operation:'write_chapters',missingRanges:[[2,2]],registeredChapters:[1]}]});
    await check(new RequestDeliveryLedger(planning));
    const resumed=new RequestDeliveryLedger(writing,ledger.snapshot());
    await expect(check(resumed)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await syncWorkSourceArtifacts({projectRoot:root,workId:work.id,accept:true,writes:[write('chapters/0002_Bloom.md','The first flower opens.')]});
    await check(resumed);
    expect(calls).toEqual([writing,planning]);
  } finally {
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});
  }
},15000);
