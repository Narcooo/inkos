import {CreativeEpisodeStore} from '../harness/episode-store.js';
import {HARNESS_VERSION} from '../harness/contracts.js';
import {inspectMatchingShortRevision} from '../pipeline/short-fiction-runner.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShortFictionOutlineAgent, ShortFictionWriterAgent, ShortFictionDraftReviewerAgent, ShortFictionPackagingAgent, renderShortFictionDraftMarkdown, type ShortFictionBatchDraft, type ShortRevisionProgress } from "../agents/short-fiction.js";
import { createInspectWorkTool, createShortFictionReviseTool } from "../agent/agent-tools.js";
import { runShortFictionProduction, runShortFictionStage, reviseShortFictionProduction } from "../pipeline/short-fiction-runner.js";
import { createInitialWorkManifestWrite, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { executeExplicitCapabilityTool } from "../harness/explicit-action.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { createProductionCapabilityRegistry } from "../harness/production-capabilities.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { actionObservation } from "../harness/action-observation.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import {shortRevisionPlanSubmissionSchema} from "../agents/short-fiction-tool.js";
import {SourceLocatorAgent} from '../agents/source-locator.js';
import {RequestDeliveryLedger} from "../agent/request-delivery.js";
import {createLLMClient} from '../llm/provider.js';
import {PipelineRunner} from '../pipeline/runner.js';
import {createArtifactMethodTools} from '../harness/tools/artifact-methods.js';
import {createShortProductionStageTools} from '../harness/tools/short-production.js';
import {Value} from '@sinclair/typebox/value';
import {shortInputHash} from '../pipeline/short-production-state.js';

const roots:string[]=[];
beforeEach(()=>{vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewPackage').mockResolvedValue({summary:'Reviewed package facts.',observations:[]});});
afterEach(async()=>{vi.restoreAllMocks();await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});

it('renames only an authorized book title, resumes its saved candidate, and preserves prose and earlier delivery assets',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-title-revision-'));roots.push(root);
  const base='works/short/source',oldTitle='The Quiet Gate',newTitle='The Returned Key';
  const draft={storyTitle:oldTitle,openingHook:'A key waits on the counter.',rawContent:'',chapters:[
    {number:1,title:'Arrival',content:'Nora finds a key under the counter and asks Eli who lost it.',charCount:14},
    {number:2,title:'Return',content:'Eli recognizes his key. Nora hands it back, and they close the shop.',charCount:14},
  ]};
  const protectedFiles=new Map([
    ['outline/v001.md','Nora finds a key and returns it to Eli.'],
    ['final/sales-package.json',JSON.stringify({title:oldTitle,intro:'Original copy.'})],
    ['final/sales-package.md','Original sales copy.'],['final/cover-prompt.md','Original cover brief.'],
    ['final/cover.png','original-image'],['exports/delivery.zip','original-export'],
  ]);
  const raw=JSON.stringify(draft),markdown=renderShortFictionDraftMarkdown(draft,'en');
  const writes=[...[...protectedFiles].map(([path,content])=>({relativePath:base+'/'+path,content})),
    {relativePath:base+'/final/short-story.json',content:raw},{relativePath:base+'/final/full.md',content:markdown},
    {relativePath:base+`/final/${oldTitle}.md`,content:markdown},
    {relativePath:base+'/production-state.json',content:JSON.stringify({version:2,intent:'A lost key returns to its owner.',target:{title:oldTitle,chapterCount:2,charsPerChapter:14,minChapterLength:1,maxChapterLength:30,coverRequired:true,language:'en'},stages:{package:{status:'completed',inputHash:'older-manuscript',updatedAt:'2026-01-01T00:00:00.000Z',observations:[{code:'OLD_PACKAGE_NOTICE',assessment:'observation',category:'quality',summary:'An earlier package observation.',evidence:[]}]}}})},
  ];
  await commitAtomicFileSet({rootDir:root,writes:[...writes,createInitialWorkManifestWrite({workId:'short',title:oldTitle,profileId:'short-fiction',language:'en',writes}).write]});
  const baseline=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true});
  let allowTitle=true,requestedTitle=newTitle,controller=new AbortController();const calls:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString()),name=body.tools[0].function.name;calls.push(name);
    const args=name==='submit_short_author_scope'?{wholeManuscript:!allowTitle,storyTitle:allowTitle,chapterNumbers:allowTitle?[]:[1,2],opening:false,outline:false}
      :name==='submit_short_revision_plan'?{revisionBrief:'Revise the book title only.',storyTitle:allowTitle?requestedTitle:'Unauthorized title'}
      :name==='submit_short_package'?{intro:'Nora returns a lost key.',sellingPoints:['A quiet choice.'],coverPrompt:'The owner receives a key.'}:undefined;
    res.writeHead(args?200:400,{'Content-Type':'application/json'});res.end(JSON.stringify(args?{choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'title-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}:{error:{message:'Unexpected fixture operation'}}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={client,model:'fixture',projectRoot:root};
    const request='Only rename the book to match the actual story. Keep the opening, chapter titles, prose, outline and existing delivery assets unchanged.';
    const pipeline=new PipelineRunner({projectRoot:root,client,model:'fixture'});
    const generic=createArtifactMethodTools(pipeline,root,'short')[1]!;
    for(const path of ['source/final/short-story.json','source/final/full.md',`source/final/${oldTitle}.md`]){
      const artifact=baseline.artifacts.find(a=>a.revisions.some(r=>r.path===path))!;
      await expect(generic.execute('generic',{artifactId:artifact.id,instruction:request})).rejects.toMatchObject({code:'ARTIFACT_DOMAIN_ACTION_REQUIRED',recovery:{action:'short-fiction__revise_short_fiction'}});
    }
    expect(calls).toHaveLength(0);
    const options={projectRoot:root,storyId:'short',direction:request,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
    const review=vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewDraft').mockImplementationOnce(async()=>{controller.abort();throw controller.signal.reason;}).mockResolvedValue({summary:'Reviewed renamed manuscript.',observations:[]});
    await expect(withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,signal:controller.signal}),undefined,baseline,request)).rejects.toMatchObject({name:'AbortError'});
    const checkpoint=JSON.parse(await readFile(join(root,'.inkos/short-revisions/short.json'),'utf8'));
    expect(checkpoint.finalization.result.draft.storyTitle).toBe(newTitle);
    expect((await loadWorkManifest(root,'short')).title).toBe(oldTitle);
    expect(await readFile(join(root,base,'final/short-story.json'),'utf8')).toBe(raw);
    controller=new AbortController();
    const result=await withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,direction:'',signal:controller.signal,resumeOperationId:checkpoint.operationId}),undefined,baseline,'Continue the saved operation.');
    const current=await loadWorkManifest(root,'short'),saved=JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8'));
    expect(current.title).toBe(newTitle);expect(saved.storyTitle).toBe(newTitle);
    expect(saved.chapters).toEqual(draft.chapters);expect(saved.openingHook).toBe(draft.openingHook);
    expect(result.revisionChanges).toEqual({chapterNumbers:[],openingChanged:false,titleChanged:true,outlineChanged:false});
    expect(result.delivery?.target).toMatchObject({title:newTitle,coverRequired:true});
    expect(result.observations.map(o=>o.code)).not.toContain('OLD_PACKAGE_NOTICE');
    expect(JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8')).stages.package.observations).toMatchObject([{code:'OLD_PACKAGE_NOTICE'}]);
    expect(review.mock.calls.at(-1)![0]).toMatchObject({title:newTitle,draft:{storyTitle:newTitle},comparison:{draft:{storyTitle:oldTitle}}});
    expect(calls.filter(name=>name==='submit_short_revision_plan')).toHaveLength(1);
    const oldNamed=baseline.artifacts.find(a=>a.revisions.some(r=>r.path===`source/final/${oldTitle}.md`))!;
    expect(current.artifacts.find(a=>a.id===oldNamed.id)!.currentRevisionId).toBeNull();
    expect(await readFile(join(root,'works/short',oldNamed.revisions[0]!.snapshotPath!),'utf8')).toBe(markdown);
    await expect(readFile(join(root,base,`final/${oldTitle}.md`))).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(join(root,base,`final/${newTitle}.md`))).toEqual(await readFile(join(root,base,'final/full.md')));
    for(const [path,content]of protectedFiles){
      expect(await readFile(join(root,base,path),'utf8')).toBe(content);
      const old=baseline.artifacts.find(a=>a.revisions.some(r=>r.path==='source/'+path))!;
      expect(current.artifacts.find(a=>a.id===old.id)!.currentRevisionId).toBe(old.currentRevisionId);
    }
    allowTitle=false;
    await expect(withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,direction:'Revise the prose only. Keep the book title.'}),undefined,current,'Revise the prose only. Keep the book title.')).rejects.toMatchObject({code:'WORKER_SCHEMA_INVALID'});
    expect((await loadWorkManifest(root,'short')).title).toBe(newTitle);
    expect(JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8'))).toEqual(saved);
    allowTitle=true;requestedTitle='sales-package';
    await withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,restartPendingRevision:true}),undefined,current,request);
    expect((await loadWorkManifest(root,'short')).title).toBe(requestedTitle);
    expect(JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8')).chapters).toEqual(saved.chapters);
    expect(await readFile(join(root,base,'final/sales-package.md'),'utf8')).toBe(protectedFiles.get('final/sales-package.md'));
    const stages=createShortProductionStageTools(pipeline,root,'short'),args={workId:'short',direction:'Package the current manuscript.'};
    expect(Value.Check(stages.find(tool=>tool.name==='plan_short_fiction')!.parameters,{workId:'short'})).toBe(false);
    for(const name of ['draft_short_fiction','review_short_fiction','package_short_fiction'])expect(Value.Check(stages.find(tool=>tool.name===name)!.parameters,{workId:'short'})).toBe(true);
    const {RequestDeliveryLedger}=await import('../agent/request-delivery.js');
    const {resolveOperationEvidence}=await import('../harness/operation-receipts.js');
    const ledger=new RequestDeliveryLedger(args.direction);
    ledger.initialize({packageQuote:args.direction, reviewQuote:null, exportQuote:null});
    const oldPackage = current.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/sales-package.md'))!;
    const target={workId:'short',artifactId:oldPackage.id};
    await ledger.bind(root,{steps:[{id:'package',targets:[target]}]});
    await ledger.record(root,[{operation:'export',sources:[{...target,revisionId:oldPackage.currentRevisionId!}]}]);
    const packageTool=stages.find(tool=>tool.name==='package_short_fiction')!;
    const failure=Object.assign(new Error('Fixture interrupted'), {code:'MODEL_OUTPUT_LIMIT'});
    vi.spyOn(ShortFictionPackagingAgent.prototype,'generatePackage').mockRejectedValueOnce(failure);
    await expect(packageTool.execute('failed-package',args)).rejects.toMatchObject({code:failure.code,cause:failure,recovery:{action:'short-fiction__package_short_fiction',parameters:args}});
    const failedState=JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8'));
    expect(failedState.stages.package).toMatchObject({status:'failed',errorCode:failure.code});
    const continued=new RequestDeliveryLedger(args.direction,ledger.snapshot());
    await expect(continued.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const packaged=await packageTool.execute('package',args);
    const evidence=await resolveOperationEvidence(root,packaged.details,[]);
    await continued.record(root,evidence.operationReceipts);
    await continued.validate(root);
    expect(packaged.details).toMatchObject({stageStatus:'completed',delivery:{target:{title:requestedTitle,chapterCount:2,minChapterLength:1,maxChapterLength:30,coverRequired:true}}});
    expect(JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8')).chapters).toEqual(saved.chapters);
    expect(JSON.parse(await readFile(join(root,base,'final/sales-package.json'),'utf8')).title).toBe(requestedTitle);
    await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,writes:[{
      relativePath:base+'/final/short-story.json',content:JSON.stringify({...saved,openingHook:'A different beginning.'}),
    }]});
    await expect(continued.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('keeps a control decision distinct from the text of a chapter change', () => {
  const schema=shortRevisionPlanSubmissionSchema([2],3,{storyTitle:false,opening:false,outline:false},true);
  const check=(decision: unknown, instruction?: string)=>Value.Check(schema,{revisionBrief:'Retain the existing scene.',
    chapter_2_decision:decision,...(instruction===undefined?{}:{chapter_2_instruction:instruction})});
  expect(check('keep')).toBe(true);
  expect(check('edit','Set the displayed value to null.')).toBe(true);
  expect(check('null')).toBe(false);
  expect(check(null)).toBe(false);
  expect(check('edit',' ')).toBe(false);
});

it('preserves inline author permission through a broad manuscript flag, length failure and resume',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-short-inline-'));roots.push(root);
  const request='只把第2章该册修复年份改成2031，其余正文、标点和标题保持原样；第3章仅把标题改成归档。';
  const draft={storyTitle:'旧馆',openingHook:'灯还亮着。',rawContent:'',chapters:[
    {number:1,title:'原始档案',content:'她在2031年登记了这本旧书。',charCount:0},
    {number:2,title:'核对',content:'“别动旁边的记录。”他说。\n\n该册修复于1999年，评级三级。\n\n她收好台账，关上柜门。\n\n1999年那册的修复档，她明天再来取。',charCount:0},
    {number:3,title:'旧标题',content:'“档案已经收好了。”她说。',charCount:0},
  ]};
  const base='works/short/source';const raw=JSON.stringify(draft);
  const writes=[{relativePath:base+'/outline/v001.md',content:'核对同一册书的修复日期。'},
    {relativePath:base+'/final/short-story.json',content:raw},
    {relativePath:base+'/production-state.json',content:JSON.stringify({version:2,intent:'核对旧档案',target:{chapterCount:3,charsPerChapter:50,minChapterLength:1,maxChapterLength:draft.chapters[1]!.content.replace(/\s/g,'').length,language:'zh'},stages:{}})}];
  const initial=createInitialWorkManifestWrite({workId:'short',title:draft.storyTitle,profileId:'short-fiction',language:'zh',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  const baseline=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true});
  const calls:Array<{name:string;body:any}>=[];let allowCompletion=false;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const primary=body.tools[0].function.name;
    const firstReview=primary==='submit_short_fiction_review'&&!calls.some(call=>call.name==='record_review_observation');
    const name=firstReview?'record_review_observation':primary;
    calls.push({name,body});
    if(name==='submit_author_target_scopes')expect(JSON.parse(body.messages.find((m:any)=>m.role==='user').content)).toMatchObject({authorRequest:request,documentIdentity:{kind:'chapter',chapterNumber:2,title:'核对'}});
    const firstPlan = name === 'submit_short_revision_plan' && calls.filter(call => call.name === name).length === 1;
    const args=firstPlan ? {revisionBrief:'Narrow chronology repair.'} : name==='submit_short_author_scope'?{wholeManuscript:true,chapterNumbers:[2],chapterTitleNumbers:[3],opening:false,outline:false}
      :name==='submit_short_revision_plan'?{revisionBrief:'Correct the year and add its cause.',chapter_2_decision:'edit',chapter_2_instruction:'Correct the year; add an explanation and polish dialogue.',chapter_3_decision:'edit',chapter_3_instruction:'Rename the title.'}
      :name==='submit_edit_location'?{location:{kind:'reference',targets:[{quote:JSON.parse(body.messages.find((m:any)=>m.role==='user').content).authorRequest}]}}
      :name==='submit_author_target_scopes'?{target_0:{selections:[{unitId:'p2.l1',text:'1999'},{unitId:'p4.l1',text:'1999'}],reason:'Only the two references to the repair year are editable.'}}
      :name==='submit_chapter_range_replacements'?{selection_0_text:allowCompletion?'2031':'2031年，因为发生了额外事件',selection_1_text:'2031'}
      :name==='submit_short_revision_title'?{title:'归档'}
      :name==='record_review_observation'?{code:'YEAR',category:'quality',assessment:'observation',summary:'修复年份与开篇亮灯的场景相容。',
        sourceRefs:[{sourceId:'manuscript-opening',startLine:1,endLine:1},{sourceId:'manuscript-chapter-2',startLine:4,endLine:4}]}
      :name==='submit_short_fiction_review'?{summary:'Reviewed current sources.',observationCodes:['YEAR']}
      :name==='submit_short_package'?{intro:'她核对了一册旧书。',sellingPoints:['旧档案'],coverPrompt:'一本旧书'}:undefined;
    res.writeHead(args?200:400,{'Content-Type':'application/json'});res.end(JSON.stringify(args?{choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'inline-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}:{error:{message:'Unexpected operation'}}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={client,model:'fixture',projectRoot:root};
    const options={projectRoot:root,storyId:'short',direction:'补充修复缘由，让角色通过一本工作日志解释年份。',cover:false,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
    await expect(withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,revisionChapterNumbers:[2,3]}),undefined,baseline,request)).rejects.toMatchObject({code:'CHAPTER_LENGTH_OUT_OF_RANGE'});
    expect(await readFile(join(root,base,'final/short-story.json'),'utf8')).toBe(raw);
    const checkpoint=JSON.parse(await readFile(join(root,'.inkos/short-revisions/short.json'),'utf8'));
    expect(checkpoint.progress.completed).toEqual([]);
    expect(checkpoint.authorSource.revisionId).toBe(baseline.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/short-story.json'))!.currentRevisionId);
    allowCompletion=true;
    await withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({...options,direction:'',resumeOperationId:checkpoint.operationId}),undefined,baseline,'Continue the saved operation.');
    const result=JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8'));
    expect(result.chapters.map((c:any)=>({number:c.number,title:c.title,content:c.content}))).toEqual(draft.chapters.map(c=>({number:c.number,title:c.number===3?'归档':c.title,content:c.number===2?c.content.replaceAll('1999','2031'):c.content})));
    expect(result.openingHook).toBe(draft.openingHook);expect(result.storyTitle).toBe(draft.storyTitle);
    expect(calls.filter(c=>c.name==='submit_edit_location')).toHaveLength(1);
    expect(calls.filter(c=>c.name==='submit_author_target_scopes')).toHaveLength(1);
    const replacements=calls.filter(c=>c.name==='submit_chapter_range_replacements');
    for(const {body}of replacements)expect(Object.keys(body.tools[0].function.parameters.properties)).toEqual(['selection_0_text','selection_1_text']);
    const finalInput=replacements.at(-1)!.body.messages.filter((m:any)=>m.role==='user').map((m:any)=>{try{return JSON.parse(m.content);}catch{return null;}}).find((m:any)=>m?.instruction===request);
    const planningCalls = calls.filter(c=>c.name==='submit_short_revision_plan');
    expect(planningCalls).toHaveLength(2);
    const planningCall = planningCalls[0]!.body;
    expect(planningCall.tools[0].function.parameters.required).toEqual(expect.arrayContaining(['chapter_2_decision','chapter_3_decision']));
    const fields=planningCall.tools.find((tool:any)=>tool.function.name==='submit_short_revision_plan').function.parameters.properties;
    expect(fields).not.toHaveProperty('openingHook');
    expect(fields).not.toHaveProperty('storyTitle');
    const planningInput=JSON.parse(planningCall.messages.find((m:any)=>m.role==='user').content);
    expect(planningInput.userRequest).toBe(request);
    expect(planningInput.revisionGuidance.authority).toBe('advice_within_author_scope');
    const stateAfterResume=JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8'));
    expect(stateAfterResume.revisionRequest).toBe(request);
    expect(finalInput.instruction).toBe(request);
    expect(finalInput.references.map((reference:any)=>reference.source)).toEqual(['original-manuscript']);
    expect(finalInput.revisionGuidance).toBeUndefined();
    expect(finalInput.revisionPlan.sharedDecisions).toEqual('Correct the year and add its cause.');
    expect(calls.filter(c=>c.name==='submit_short_revision_title')).toHaveLength(1);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('checks story claims against the manuscript and visual conflicts against both clauses of the brief',async()=>{
  vi.mocked(ShortFictionDraftReviewerAgent.prototype.reviewPackage).mockRestore();
  const root=await mkdtemp(join(tmpdir(),'inkos-package-sources-'));roots.push(root);
  const draft={storyTitle:'The receipt',rawContent:'',chapters:[{number:1,title:'Return',content:'Nora returns the receipt to Eli.',charCount:6}]};
  const sales={title:draft.storyTitle,intro:'Nora burns the receipt.',sellingPoints:['A choice'],coverPrompt:'Draw the paper folded. Show that same sheet entirely unfolded.',rawContent:''};
  const requests:any[]=[];
  const finding={code:'PACKAGE_EVENT',assessment:'issue',category:'quality',summary:'The package describes a different action.'};
  const manuscript={sourceId:'manuscript',quote:draft.chapters[0]!.content};
  const packageRef={sourceId:'package',quote:sales.intro};
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const step=requests.length;
    const coverFinding = {...finding,code:'COVER_CONFLICT',summary:'The same sheet is shown in two incompatible states.'};
    const first = {sourceId:'cover-brief',quote:'Draw the paper folded.'};
    const second = {sourceId:'cover-brief',quote:'Show that same sheet entirely unfolded.'};
    const inputs = [
      {...finding,sourceRefs:[{...packageRef,sourceId:'cover-brief'},manuscript]},
      {...finding,sourceRefs:[manuscript]}, {...finding,sourceRefs:[packageRef]}, {...finding,sourceRefs:[packageRef,manuscript]},
      {...coverFinding,sourceRefs:[first,first]}, {...coverFinding,sourceRefs:[first,second]},
    ];
    const name = step <= inputs.length ? 'record_review_observation' : 'submit_short_package_review';
    const args = inputs[step-1] ?? {summary:'Reviewed the sales copy and cover brief.',observationCodes:[finding.code,coverFinding.code]};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'package-'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const before=JSON.stringify({draft,sales});
    const evidence:Array<{type:string;payload:Record<string,unknown>}>=[];
    const result=await withExecutionEvidence((type,payload)=>evidence.push({type,payload}),()=>new ShortFictionDraftReviewerAgent({client,model:'fixture',projectRoot:root}).reviewPackage({draft,sales,language:'en'}));
    expect(evidence.filter(event=>event.type==='skills-applied').map(event=>event.payload.skills)).toMatchObject([[{id:'inkos-sales-package-review',source:'builtin'}]]);
    const feedback=requests.at(-1).messages.filter((message:any)=>message.role==='tool').map((message:any)=>JSON.parse(message.content));
    expect(feedback[0].issues).toMatchObject([{sourceId:'cover-brief',matchingSourceIds:['package']}]);
    expect(feedback.map((value:any)=>value.code)).toEqual(['REVIEW_SOURCE_MISMATCH','SHORT_PACKAGE_REVIEW_PAIR_REQUIRED','SHORT_PACKAGE_REVIEW_PAIR_REQUIRED',finding.code,'SHORT_PACKAGE_REVIEW_PAIR_REQUIRED','COVER_CONFLICT']);
    expect(result.observations).toMatchObject([{...finding,sourceRefs:[{sourceId:'package',quote:sales.intro},{sourceId:'manuscript',quote:draft.chapters[0]!.content}]},{code:'COVER_CONFLICT',sourceRefs:[{sourceId:'cover-brief',quote:'Draw the paper folded.'},{sourceId:'cover-brief',quote:'Show that same sheet entirely unfolded.'}]}]);
    expect(JSON.stringify({draft,sales})).toBe(before);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('resumes the closest unfinished opening without rewriting saved chapters',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-opening-recovery-'));roots.push(root);
  const words=(n:number)=>Array(n).fill('word').join(' ');
  const draft={storyTitle:'The receipt',openingHook:words(40),rawContent:'',chapters:[{number:1,title:'Return',content:words(20),charCount:20},{number:2,title:'Handover',content:'The closing receipt carries both signatures. '+words(14),charCount:20}]};
  const checkpoint=join(root,'partial.json');await writeFile(checkpoint,JSON.stringify(draft));
  const rewritten='The keeper slid the receipt across the closed counter. Both signatures were still damp under the desk lamp.';
  const submissions=[words(30),words(28),words(32),words(20),rewritten];let calls=0;const inputs:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());
    inputs.push(JSON.parse(body.messages.find((m:any)=>m.role==='user').content));
    expect(body.tools[0].function.name).toBe('submit_short_opening_hook');
    // The real provider exhausted this output allowance before it could submit the opening.
    if ((body.max_completion_tokens ?? body.max_tokens) <= 4096) {
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{finish_reason:'length',message:{role:'assistant',content:''}}]}));
      return;
    }
    const openingHook=submissions[calls++]!;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'opening-'+calls,type:'function',function:{name:'submit_short_opening_hook',arguments:JSON.stringify({openingHook})}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const options={direction:'Return the receipt.',outlineMarkdown:'A handover.',chapterCount:2,charsPerChapter:20,minChapterLength:15,maxChapterLength:25,openingHookChars:20,language:'en' as const,onBatchComplete:async(value:ShortFictionBatchDraft,completed:ReadonlyArray<number>)=>{expect(completed).toEqual([1,2]);await writeFile(checkpoint,JSON.stringify(value));}};
    await expect(new ShortFictionWriterAgent({client,model:'fixture',projectRoot:root}).continueDraft({...options,draft})).rejects.toMatchObject({code:'SHORT_OPENING_HOOK_CONTRACT'});
    const saved=JSON.parse(await readFile(checkpoint,'utf8'));expect(saved.openingHook).toBe(words(28));expect(saved.chapters).toEqual(draft.chapters);
    const resumed=await new ShortFictionWriterAgent({client,model:'fixture',projectRoot:root}).continueDraft({...options,draft:saved});
    expect(resumed.openingHook).toBe(words(20));expect(resumed.chapters).toEqual(draft.chapters);
    expect(inputs.every(input=>input.chapters[1].content===draft.chapters[1]!.content)).toBe(true);
    expect(calls).toBe(4);expect(inputs.at(-1)).toMatchObject({currentOpeningHook:words(28),lengthContract:{target:20,minimum:15,maximum:25,unit:'words'}});
    const request="Revise only the independent opening using the signed receipt. Preserve both chapters and the outline.";
    const writer=new ShortFictionWriterAgent({client,model:'fixture',projectRoot:root});
    const revision={...options,draft:resumed,review:'Check the handover against the final chapter.',
      authorScope:{wholeManuscript:false,chapterNumbers:[],opening:true,storyTitle:false,outline:false},
      authorSource:{workId:'receipt',artifactId:'story',revisionId:'current',request,draft:resumed}};
    let progress:ShortRevisionProgress|undefined;
    const interrupted=new Error('Checkpoint written');
    await expect(writer.reviseDraft({...revision,onRevisionProgress:async value=>{progress=value;throw interrupted;}})).rejects.toBe(interrupted);
    expect(progress?.plan).toMatchObject({openingHook:rewritten,chapters:[]});
    const edited=await writer.reviseDraft({...revision,resume:progress});
    expect(edited.draft).toMatchObject({storyTitle:resumed.storyTitle,openingHook:rewritten,chapters:resumed.chapters});
    expect(edited.outlineMarkdown).toBe(options.outlineMarkdown);
    expect(inputs.at(-1)).toMatchObject({authorRequest:request,review:revision.review,currentOpeningHook:resumed.openingHook});
    expect(calls).toBe(5);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('bounds package correction to one pass and binds remaining findings to the current package while preserving the manuscript',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-package-fidelity-'));roots.push(root);
  const draft={storyTitle:'The receipt',rawContent:'',chapters:[{number:1,title:'Return',content:'Nora returns the borrowed receipt to Eli. They check the signature together.',charCount:13}]};
  const manuscript=JSON.stringify(draft),base='works/short/source';
  const writes=[{relativePath:base+'/outline/v001.md',content:'The receipt is returned.'},
    {relativePath:base+'/final/short-story.json',content:manuscript},
    {relativePath:base+'/production-state.json',content:JSON.stringify({version:2,intent:'A witnessed handover.',target:{chapterCount:1,charsPerChapter:20,language:'en'},stages:{}})}];
  const initial=createInitialWorkManifestWrite({workId:'short',title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true});
  const first={title:draft.storyTitle,intro:'Nora burns the receipt.',sellingPoints:['A handover'],coverPrompt:'A receipt',rawContent:''};
  const second={...first,intro:'Nora returns the receipt.'};
  const issue={code:'PACKAGE_EVENT',category:'quality' as const,assessment:'issue' as const,summary:'The described event conflicts with the manuscript.',evidence:[]};
  const remaining={...issue,code:'PACKAGE_UNRESOLVED'};
  const reviewer=vi.mocked(ShortFictionDraftReviewerAgent.prototype.reviewPackage).mockReset()
    .mockResolvedValueOnce({summary:'Review first package.',observations:[issue]})
    .mockResolvedValueOnce({summary:'Review revised package.',observations:[remaining]});
  const packager=vi.spyOn(ShortFictionPackagingAgent.prototype,'generatePackage').mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const runtime={projectRoot:root,model:'fixture',client:{defaults:{maxTokens:4096}}} as never;
  const result=await runShortFictionStage({projectRoot:root,storyId:'short',stage:'package',direction:'Package the current story.',cover:false,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}});
  expect(packager).toHaveBeenCalledTimes(2);expect(reviewer).toHaveBeenCalledTimes(2);
  expect(packager.mock.calls[1]![0].revision).toEqual({previous:first,observations:[issue]});
  expect(reviewer.mock.calls.map(([input])=>input.draft)).toEqual([draft,draft]);
  expect(await readFile(join(root,base,'final/short-story.json'),'utf8')).toBe(manuscript);
  const work=await loadWorkManifest(root,'short'),artifact=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/sales-package.md'))!;
  expect(artifact.revisions).toHaveLength(2);
  const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId)!;
  expect(result.stageStatus).toBe('completed');
  expect(result.observations).toEqual(expect.arrayContaining([expect.objectContaining({code:'PACKAGE_UNRESOLVED',assessment:'issue',scope:'sales-package',targetHash:revision.checksum,target:{workId:'short',artifactId:artifact.id,revisionId:revision.id}})]));
  expect(result.observations.some(o=>o.code==='PACKAGE_EVENT')).toBe(false);
});

it('keeps original author chapter permission across completed edits and rejects protected writes before committing',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-short-permission-'));roots.push(root);
  const draft={storyTitle:'Night light',openingHook:'A lamp fails.',rawContent:'',chapters:[1,2].map(number=>({number,title:`Scene ${number}`,content:Array(40).fill(`scene${number}`).join(' '),charCount:40}))};
  const writes=[
    {relativePath:'works/short/source/outline/v001.md',content:'Original outline'},
    {relativePath:'works/short/source/final/short-story.json',content:JSON.stringify(draft)},
    {relativePath:'works/short/source/final/full.md',content:renderShortFictionDraftMarkdown(draft,'en')},
    {relativePath:'works/short/source/production-state.json',content:JSON.stringify({version:2,intent:'Original intent',target:{chapterCount:2,charsPerChapter:40,language:'en'},stages:{}})},
  ];
  const initial=createInitialWorkManifestWrite({workId:'short',title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  const baseline=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true});
  const scope=vi.spyOn(ShortFictionWriterAgent.prototype,'selectAuthorScope').mockResolvedValue({wholeManuscript:false,chapterNumbers:[2],opening:false,outline:false});
  const writer=vi.spyOn(ShortFictionWriterAgent.prototype,'reviseDraft').mockImplementation(async(input)=>({draft:{...input.draft,chapters:input.draft.chapters.map(chapter=>chapter.number===2?{...chapter,content:Array(40).fill('revised').join(' ')}:chapter)},outlineMarkdown:input.outlineMarkdown}));
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewDraft').mockResolvedValue({summary:'Reviewed',observations:[]});
  vi.spyOn(ShortFictionPackagingAgent.prototype,'generatePackage').mockResolvedValue({title:draft.storyTitle,intro:'A shared decision.',sellingPoints:['A lamp'],coverPrompt:'A lamp',rawContent:''});
  const runtime={projectRoot:root,model:'fixture',client:{defaults:{maxTokens:4096}}} as never;
  const authorRequest='Change only chapter 2. Preserve chapter 1, the opening and title; review the whole story.';
  const execute=(revisionChapterNumbers?:number[])=>withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({projectRoot:root,storyId:'short',direction:'Apply the latest review findings.',revisionChapterNumbers,cover:false,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}}),undefined,baseline,authorRequest,baseline);
  await execute();
  expect(writer.mock.calls[0]![0].chapterNumbers).toEqual([2]);
  const manuscriptPath=join(root,'works/short/source/final/short-story.json');
  const accepted=await readFile(manuscriptPath);
  expect(JSON.parse(accepted.toString()).chapters[0]).toEqual(draft.chapters[0]);
  await expect(execute([1])).rejects.toMatchObject({code:'SHORT_REVISION_OUT_OF_SCOPE',allowedChapterNumbers:[2]});
  expect(writer).toHaveBeenCalledTimes(1);
  expect(scope).toHaveBeenCalledTimes(1);
  expect(scope.mock.calls[0]).toEqual([draft,authorRequest]);
  expect(await readFile(manuscriptPath)).toEqual(accepted);
  writer.mockImplementationOnce(async(input)=>({draft:{...input.draft,openingHook:'An unauthorized new opening.'},outlineMarkdown:input.outlineMarkdown}));
  await expect(execute([2])).rejects.toMatchObject({code:'SHORT_REVISION_OUT_OF_SCOPE',changedParts:['opening']});
  expect(await readFile(manuscriptPath)).toEqual(accepted);
  const checkpoint=JSON.parse(await readFile(join(root,'.inkos/short-revisions/short.json'),'utf8'));
  await withExecutionEvidence(()=>{},()=>reviseShortFictionProduction({projectRoot:root,storyId:'short',direction:'',resumeOperationId:checkpoint.operationId,cover:false,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}}),undefined,await loadWorkManifest(root,'short'),'Continue the saved revision.');
  expect(scope).toHaveBeenCalledTimes(1);
  expect(JSON.parse(writer.mock.calls.at(-1)![0].direction).authorRequest).toBe(authorRequest);
  expect(JSON.parse(await readFile(manuscriptPath,'utf8')).chapters[0]).toEqual(draft.chapters[0]);
});

it.each([
  {sceneChapter:1,changedChapter:1,assessment:'issue'},
  {sceneChapter:3,changedChapter:3,assessment:'issue'},
  {sceneChapter:3,changedChapter:2,assessment:'observation'},
] as const)('checks a retained chapter $sceneChapter scene after chapter $changedChapter changes', async ({sceneChapter,changedChapter,assessment}) => {
  const root = await mkdtemp(join(tmpdir(),'inkos-opening-comparison-'));
  roots.push(root);
  const base = 'works/short/source';
  const source = 'source/final/short-story.json';
  const original = {storyTitle:'Departure', openingHook:'The train leaves at noon.', rawContent:'',
    chapters:[1,2,3].map(number=>({number,title:'Stop '+number,
      content:number===sceneChapter?'The train leaves at noon.':'The driver opens the window.',charCount:5}))};
  const edited = {...original,chapters:original.chapters.map(c=>c.number===changedChapter
    ? {...c,content:assessment==='issue'?'The train leaves at dusk.':'The driver shuts the window.'} : c)};
  const sourceId = `manuscript-chapter-${changedChapter}`;
  const manifest = createInitialWorkManifestWrite({workId:'short',title:original.storyTitle,profileId:'short-fiction',language:'en',writes:[]});
  await commitAtomicFileSet({rootDir:root,writes:[manifest.write,
    {relativePath:base+'/outline/v001.md',content:'A passenger counts her fare.'},
    {relativePath:base+'/production-state.json',content:JSON.stringify({version:2,intent:'A passenger counts her fare.',target:{chapterCount:3,charsPerChapter:5,language:'en'},stages:{}})},
  ]});
  const persist = (draft:typeof original) => syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,
    acceptPaths:[source],writes:[{relativePath:'works/short/'+source,content:JSON.stringify(draft)}]});
  const before = await persist(original);
  const after = await persist(edited);
  const manuscript = after.artifacts.find(a=>a.revisions.some(r=>r.path===source))!;
  const calls:Array<{tools:any[];messages:any[]}> = [];
  const server = createServer(async(req,res)=>{
    const chunks:Buffer[]=[]; for await(const chunk of req) chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());calls.push(body);
    const n=calls.length;
    const recording=n===2;
    const name=recording?'record_review_observation':'submit_short_fiction_review';
    const args=recording?{code:'SCENE',assessment,category:'quality',summary:assessment==='issue'?'The departure time changed.':'The window action does not affect the departure.',
      sourceRefs:[{sourceId:'manuscript-opening',startLine:1,endLine:1},{sourceId,startLine:2,endLine:2}]}:
      {summary:'Compared the changed scene.',observationCodes:n===1?[]:['SCENE']};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',
      message:{tool_calls:[{id:'fare-'+n,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={projectRoot:root,model:'fixture',client};
    const result=await withExecutionEvidence(()=>{},()=>runShortFictionStage({storyId:'short',projectRoot:root,stage:'review',direction:'',
      language:'en',chapterCount:3,charsPerChapter:5,runtimes:{draftReview:runtime,planner:runtime,writer:runtime,package:runtime}}),
      undefined,after,'Create and review a complete short story.',null);
    expect(result.stageStatus).toBe('completed');
    expect(result.observations).toMatchObject([{code:'SCENE',assessment,sourceRefs:[
      {sourceId:'manuscript-opening',quote:original.openingHook},{sourceId,quote:edited.chapters[changedChapter-1]!.content}]}]);
    expect(calls).toHaveLength(3);
    const feedback=calls[1]!.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    expect(feedback).toContainEqual(expect.objectContaining({code:'SHORT_REVIEW_OPENING_COMPARISON_REQUIRED',
      sourceIds:['manuscript-opening',sourceId]}));
    const state=JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8'));
    expect(state.stages.review.comparison).toMatchObject({scope:'parent_revision',
      before:{revisionId:before.artifacts.find(a=>a.id===manuscript.id)!.currentRevisionId},after:{revisionId:manuscript.currentRevisionId}});
    expect(state.delivery.status).toBe(assessment==='issue'?'needs_revision':'checks_passed');
    expect(JSON.parse(await readFile(join(root,'works/short',source),'utf8'))).toEqual(edited);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it("reuses completed production only for the same review request and preserves review provenance during packaging", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-review-request-")); roots.push(root);
  const draft = {storyTitle:"Night light", rawContent:"", chapters:[{number:1, title:"Return", content:Array(40).fill("word").join(" "), charCount:40}]};
  vi.spyOn(ShortFictionOutlineAgent.prototype,"createOutline").mockResolvedValue({storyTitle:draft.storyTitle,rawContent:"A keeper repairs a lamp."});
  vi.spyOn(ShortFictionWriterAgent.prototype,"writeDraft").mockResolvedValue(draft);
  const continueDraft = vi.spyOn(ShortFictionWriterAgent.prototype,"continueDraft");
  const reviewer = vi.spyOn(ShortFictionDraftReviewerAgent.prototype,"reviewDraft").mockResolvedValue({summary:"Reviewed",observations:[{code:'SCOPE_CHECK',category:'scope',assessment:'observation',summary:'Scope checked.',evidence:[]}]});
  const packager = vi.spyOn(ShortFictionPackagingAgent.prototype,"generatePackage").mockResolvedValue({title:draft.storyTitle,intro:"A keeper repairs a lamp.",sellingPoints:["A choice"],coverPrompt:"A lamp",rawContent:""});
  const methodDir = join(root, 'short-writing-method');
  await mkdir(join(methodDir, 'references'), {recursive:true});
  const methodPath = join(methodDir, 'references', 'reading.md');
  await writeFile(methodPath, 'Compare the account to the witnessed event.');
  const activatedSkills = [{skill:{id:'inkos-short-writing', name:'Short writing', body:'Read `references/reading.md`.', baseDir:methodDir}, resources:[]}];
  const runtime = {activatedSkills,projectRoot:root,model:"fixture",client:{defaults:{maxTokens:4096}}} as never;
  const options = {projectRoot:root,storyId:"night-light",direction:"A keeper repairs a lamp.",language:"en" as const,chapterCount:1,charsPerChapter:40,cover:false,
    runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
  const run = (authorRequest:string, reviewScope:string) => withExecutionEvidence(()=>{},()=>runShortFictionProduction({...options,reviewScope}),undefined,undefined,authorRequest);
  await run("Review the keeper's motivation.", "motivation");
  const manuscript = await readFile(join(root,"works/night-light/source/final/short-story.json"));
  await run("Review the keeper's motivation.", "motivation");
  expect(reviewer).toHaveBeenCalledTimes(1);
  expect(reviewer.mock.calls[0]![0].revisionRequest).toBeUndefined();
  expect(continueDraft).toHaveBeenCalledTimes(1);
  await run("Review the keeper's motivation.", "chronology");
  expect(reviewer).toHaveBeenCalledTimes(2);
  await run("Review the apprentice's chronology.", "chronology");
  expect(reviewer).toHaveBeenCalledTimes(3);
  await writeFile(methodPath, 'Compare the account to the witnessed event and its date.');
  await run("Review the apprentice's chronology.", "chronology");
  expect(reviewer).toHaveBeenCalledTimes(4);
  await run("Review the apprentice's chronology.", "chronology");
  expect(reviewer).toHaveBeenCalledTimes(4);
  const statePath = join(root,"works/night-light/source/production-state.json");
  const reviewed = JSON.parse(await readFile(statePath,"utf8"));
  expect(reviewed.stages.review.observations[0]).toMatchObject({code:'SCOPE_CHECK',category:'scope'});
  await runShortFictionStage({...options,stage:"package"});
  const packaged = JSON.parse(await readFile(statePath,"utf8"));
  expect(packaged.reviewScope).toBe("chronology");
  expect(packaged.stages.review).toEqual(reviewed.stages.review);
  const approved = JSON.parse(await readFile(join(root,"works/night-light/source/final/sales-package.json"),"utf8"));
  await runShortFictionStage({...options,stage:"package",direction:"Keep the existing copy and make the brief describe the lamp in the keeper’s hand."});
  const {title, intro, sellingPoints, coverPrompt} = approved;
  expect(packager.mock.lastCall![0].previousPackage).toEqual({title, intro, sellingPoints, coverPrompt});
  expect(await readFile(join(root,"works/night-light/source/final/short-story.json"))).toEqual(manuscript);
});

it("defers the cover when packaging fails and resumes it from the completed visual brief", async () => {
  const root=await mkdtemp(join(tmpdir(),"inkos-cover-dependency-"));roots.push(root);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  const requests:Array<{prompt:string}>=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({data:[{b64_json:png.toString("base64")}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    vi.stubEnv("INKOS_TEST_COVER_KEY","fixture");
    const draft={storyTitle:"Night light",rawContent:"",chapters:[{number:1,title:"Return",content:Array(40).fill("word").join(" "),charCount:40}]};
    vi.spyOn(ShortFictionOutlineAgent.prototype,"createOutline").mockResolvedValue({storyTitle:draft.storyTitle,rawContent:"A lighthouse keeper repairs the lamp."});
    vi.spyOn(ShortFictionWriterAgent.prototype,"writeDraft").mockResolvedValue(draft);
    vi.spyOn(ShortFictionWriterAgent.prototype,"continueDraft").mockResolvedValue(draft);
    vi.spyOn(ShortFictionDraftReviewerAgent.prototype,"reviewDraft").mockResolvedValue({summary:"Reviewed",observations:[]});
    const sales={title:draft.storyTitle,intro:"A keeper repairs the lamp.",sellingPoints:["A return to the lighthouse"],coverPrompt:"An adult lighthouse keeper holds a repaired lamp.",rawContent:""};
    vi.spyOn(ShortFictionPackagingAgent.prototype,"generatePackage").mockRejectedValueOnce(new Error("Packaging unavailable")).mockResolvedValue(sales);
    const runtime={projectRoot:root,model:"fixture",client:{defaults:{maxTokens:4096}}} as never;
    const options={projectRoot:root,storyId:"night-light",direction:"A keeper repairs a lamp.",language:"en" as const,chapterCount:1,charsPerChapter:40,cover:true,
      coverEndpoint:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1/images/generations`,coverApiKeyEnv:"INKOS_TEST_COVER_KEY",coverModel:"image-fixture",
      runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
    const first=await runShortFictionProduction(options);
    expect(first.observations).toEqual(expect.arrayContaining([expect.objectContaining({code:"SHORT_COVER_PACKAGE_REQUIRED",assessment:"unavailable"})]));
    expect(requests).toEqual([]);
    await expect(readFile(join(root,"works/night-light/source/final/sales-package.json"))).rejects.toMatchObject({code:"ENOENT"});
    const manuscript=await readFile(join(root,"works/night-light/source/final/short-story.json"));
    const staged=await syncWorkSourceArtifacts({projectRoot:root,workId:"night-light",accept:false,writes:[{relativePath:"works/night-light/source/notes.md",content:"An unrelated candidate."}]});
    const notes=staged.artifacts.find(a=>a.revisions.some(r=>r.path==="source/notes.md"))!;
    const second=await runShortFictionProduction({...options,retryStages:["package","cover"]});
    expect(second.coverError).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain(sales.coverPrompt);
    expect(await readFile(join(root,"works/night-light/source/final/cover.png"))).toEqual(png);
    expect(await readFile(join(root,"works/night-light/source/final/short-story.json"))).toEqual(manuscript);
    expect((await loadWorkManifest(root,"night-light")).artifacts.find(a=>a.id===notes.id)?.currentRevisionId).toBeNull();
  }finally{
    vi.unstubAllEnvs();server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }
},15000);

it('packages the current manuscript while preserving its separate delivery issues',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-review-only-'));roots.push(root);
  const draft={storyTitle:'Short',rawContent:'',chapters:[{number:1,title:'First',content:'One small scene.',charCount:3}]};
  const initial=createInitialWorkManifestWrite({workId:'short',title:'Short',profileId:'short-fiction',language:'en',writes:[]});
  await commitAtomicFileSet({rootDir:root,writes:[initial.write,
    {relativePath:'works/short/source/outline/v001.md',content:'A complete plan'},
    {relativePath:'works/short/source/final/short-story.json',content:JSON.stringify(draft)},
    {relativePath:'works/short/source/final/full.md',content:renderShortFictionDraftMarkdown(draft,'en')},
    {relativePath:'works/short/source/production-state.json',content:JSON.stringify({version:2,intent:'Original story',target:{chapterCount:1,charsPerChapter:40,language:'en'},stages:{}})},
  ]});
  const copy = 'source/drafts/v001/draft.json';
  const registered = await syncWorkSourceArtifacts({projectRoot:root, workId:'short', accept:true, writes:[
    {relativePath:'works/short/'+copy,content:JSON.stringify(draft)},
  ], acceptPaths:[copy,'source/final/short-story.json']});
  const canonical = registered.artifacts.find(a => a.revisions.some(r => r.path === 'source/final/short-story.json'))!;
  const draftCopy = registered.artifacts.find(a => a.revisions.some(r => r.path === copy))!;
  const before=await readFile(join(root,'works/short/source/final/short-story.json'));
  const writer=vi.spyOn(ShortFictionWriterAgent.prototype,'continueDraft');
  const reviewSpy=vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewDraft').mockResolvedValue({summary:'Reviewed',observations:[]});
  const packageSpy=vi.spyOn(ShortFictionPackagingAgent.prototype,'generatePackage').mockResolvedValue({title:'Short',intro:'A small scene',sellingPoints:['A choice'],coverPrompt:'A scene',rawContent:''});
  const runtime={client:{} as never,model:'fixture',projectRoot:root};
  const options={projectRoot:root,storyId:'short',direction:'',minChapterLengthRatio:0.9,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
  const review=await runShortFictionStage({...options,stage:'review'});
  expect(reviewSpy.mock.calls[0]![0]).toMatchObject({chapterCount:1,charsPerChapter:40,minChapterLength:36,language:'en'});
  expect(review.observations).toEqual(expect.arrayContaining([expect.objectContaining({code:'SHORT_CHAPTER_CONTRACT',assessment:'issue',scope:'chapter:1'})]));
  const target = {artifactId:canonical.id,revisionId:canonical.currentRevisionId!};
  expect(review.reviewedArtifact).toEqual(target);
  const ledger = new RequestDeliveryLedger('Review the manuscript.');
  ledger.initialize({reviewQuote:'Review the manuscript.',exportQuote:null});
  await ledger.bind(root,{steps:[{id:'review',targets:[{workId:'short',artifactId:canonical.id}]}]});
  await ledger.record(root,[{operation:'review',sources:[{workId:'short',...review.reviewedArtifact!}]}]);
  await ledger.validate(root);
  const packagingRequest="Emphasize the shared decision in the synopsis.";
  await runShortFictionStage({...options,stage:'package',direction:packagingRequest});
  expect(writer).not.toHaveBeenCalled();
  expect(await readFile(join(root,'works/short/source/final/short-story.json'))).toEqual(before);
  expect(Object.keys(packageSpy.mock.calls[0]![0]).sort()).toEqual(['direction','draft','language']);
  expect(packageSpy.mock.calls[0]![0].draft.chapters).toEqual(draft.chapters);
  expect(packageSpy.mock.calls[0]![0].direction).toContain(packagingRequest);
  expect(packageSpy.mock.calls[0]![0].direction).toContain("Original story");
  const state=JSON.parse(await readFile(join(root,'works/short/source/production-state.json'),'utf8'));
  expect(state.delivery.status).toBe('needs_revision');
  expect(state.intent).toBe("Original story");
  const preservedPaths=["source/reviews/draft-v001.md","source/final/sales-package.json","source/final/sales-package.md","source/final/cover-prompt.md"];
  const preservedBytes=await Promise.all(preservedPaths.map(path=>readFile(join(root,"works/short",path))));
  const acceptedBefore=await loadWorkManifest(root,"short");
  for (const source of [canonical,draftCopy]) {
    expect(acceptedBefore.artifacts.find(a=>a.id===source.id)!.revisions).toEqual(source.revisions);
  }
  expect(reviewSpy).toHaveBeenCalledTimes(1);
  const workingPath = join(root,'works/short/source/final/short-story.json');
  await writeFile(workingPath,JSON.stringify({...draft,storyTitle:'Unregistered edit'}));
  await expect(runShortFictionStage({...options,stage:'review'})).rejects.toMatchObject({code:'SHORT_MANUSCRIPT_SOURCE_CHANGED',revisionId:target.revisionId});
  expect(reviewSpy).toHaveBeenCalledTimes(1);
  await writeFile(workingPath,before);
  reviewSpy.mockRejectedValueOnce(Object.assign(new Error("Review unavailable"),{code:"MODEL_EMPTY_RESPONSE"}));
  packageSpy.mockRejectedValueOnce(Object.assign(new Error("Packaging unavailable"),{code:"MODEL_EMPTY_RESPONSE"}));
  for(const stage of ["review","package"] as const){
    const failed=await runShortFictionStage({...options,stage});
    expect(failed.stageStatus).toBe("failed");
    expect(failed.artifactPaths).toContain(`works/short/source/reviews/${stage==="review"?"draft":"package"}-warning.md`);
    expect(failed.observations).toEqual(expect.arrayContaining([expect.objectContaining({category:"execution",assessment:"unavailable"})]));
  }
  expect(await Promise.all(preservedPaths.map(path=>readFile(join(root,"works/short",path))))).toEqual(preservedBytes);
  const acceptedAfter=await loadWorkManifest(root,"short");
  for(const path of preservedPaths){
    const original=acceptedBefore.artifacts.find(a=>a.revisions.some(r=>r.path===path))!;
    expect(acceptedAfter.artifacts.find(a=>a.id===original.id)?.currentRevisionId).toBe(original.currentRevisionId);
  }
  for(const stage of ["review","package"] as const){
    const resumed=await runShortFictionStage({...options,stage});
    expect(resumed.stageStatus).toBe("completed");
    await expect(readFile(join(root,`works/short/source/reviews/${stage==="review"?"draft":"package"}-warning.md`))).rejects.toMatchObject({code:"ENOENT"});
  }
  expect(await readFile(join(root,'works/short/source/final/short-story.json'))).toEqual(before);
  const withCandidate=await syncWorkSourceArtifacts({projectRoot:root,workId:"short",accept:false,writes:[
    {relativePath:"works/short/source/notes.md",content:"An unrelated candidate awaiting a separate decision."},
  ]});
  const candidate=withCandidate.artifacts.find(a=>a.revisions.some(r=>r.path==="source/notes.md"))!;
  const pipeline={createAgentContext:()=>runtime,runWithAgentContext:async(_context:unknown,task:()=>Promise<unknown>)=>task()};
  const registry=createProductionCapabilityRegistry({pipeline:pipeline as never,projectRoot:root,sessionId:"stage-scope",profileId:"short-fiction",work:withCandidate,language:"en",playWorldExists:false,sameSessionProposal:false,allowSystemFileRead:false});
  await registry.invoke("short-fiction","review_short_fiction",{projectRoot:root,episodeId:"stage-scope",work:withCandidate,profile:createBuiltInWorkProfileRegistry(root).require("short-fiction")},{workId:"short",minChapterLength:null,maxChapterLength:null,openingHookChars:null,coverRequired:null});
  expect((await loadWorkManifest(root,"short")).artifacts.find(a=>a.id===candidate.id)?.currentRevisionId).toBeNull();
});

it("exposes the completed outline for review while preserving partial draft recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-short-discovery-")); roots.push(root);
  const complete = { storyTitle: "Story", rawContent: "", chapters: [1, 2].map(number => ({
    number, title: `Chapter ${number}`, content: Array(40).fill("word").join(" "), charCount: 40,
  })) };
  const inspect = async () => (await executeExplicitCapabilityTool({
    projectRoot: root, workId: "short", tool: createInspectWorkTool(root), parameters: { workId: "short" },
    binding: { capabilityId: "workspace", actionId: "inspect_work", profileId: "short-fiction", risk: "read" },
  })).data as {
    artifacts: Array<{ path: string; status: string; revisionId: string }>;
  };
  vi.spyOn(ShortFictionOutlineAgent.prototype, "createOutline").mockResolvedValue({ storyTitle: "Story", rawContent: "Complete outline" });
  vi.spyOn(ShortFictionWriterAgent.prototype, "writeDraft").mockImplementationOnce(async input => {
    expect((await inspect()).artifacts).toContainEqual(expect.objectContaining({
      path: "works/short/source/outline/v001.md", status: "current",
    }));
    await input.onBatchComplete?.({ ...complete, chapters: [complete.chapters[0]!, { number: 2, title: "", content: "", charCount: 0 }] }, [1]);
    const partial = (await inspect()).artifacts;
    expect(partial).toContainEqual(expect.objectContaining({ path: "works/short/source/drafts/v001-partial/draft.json", status: "candidate" }));
    expect(partial.filter(artifact=>artifact.path.startsWith('works/short/source/drafts/')).every(artifact => artifact.status === "candidate")).toBe(true);
    throw Object.assign(new Error("model interrupted"), { code: "MODEL_STREAM_IDLE" });
  });
  vi.spyOn(ShortFictionWriterAgent.prototype, "continueDraft").mockResolvedValue(complete);
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype, "reviewDraft").mockResolvedValue({ summary: "Reviewed", observations: [] });
  vi.spyOn(ShortFictionPackagingAgent.prototype, "generatePackage").mockResolvedValue({ title: "Story", intro: "Synopsis", sellingPoints: ["Point"], coverPrompt: "Cover", rawContent: "" });
  const context = { projectRoot: root, model: "test", client: { defaults: { maxTokens: 4096 } } } as never;
  const options = { projectRoot: root, storyId: "short", direction: "Write a story", language: "en" as const, chapterCount: 2, charsPerChapter: 40, cover: false, runtimes: { planner: context, writer: context, draftReview: context, package: context } };
  await runShortFictionStage({...options,stage:"outline"});
  const outlinePath=join(root,'works/short/source/outline/v001.md'),savedOutline=await readFile(outlinePath);
  await writeFile(outlinePath,'Unregistered outline edit.');
  await expect(runShortFictionStage({...options,stage:'draft'})).rejects.toMatchObject({code:'DRAFT_SOURCE_CHANGED'});
  expect(ShortFictionWriterAgent.prototype.writeDraft).not.toHaveBeenCalled();
  await writeFile(outlinePath,savedOutline);
  let recoveryParameters:unknown;
  await expect(runShortFictionStage({...options,stage:"draft"}).catch(error=>{
    recoveryParameters=error.recovery?.parameters;throw error;
  })).rejects.toMatchObject({ code: "MODEL_STREAM_IDLE", recovery:{workId:"short",path:"works/short/source/drafts/v001-partial/draft.json",persistedChapterNumbers:[1],validChapterNumbers:[1],incompleteChapterNumbers:[2],requestedChapterCount:2} });
  await expect(reviseShortFictionProduction(options)).rejects.toMatchObject({
    code:"SHORT_MANUSCRIPT_NOT_READY",recovery:{action:"short-fiction__draft_short_fiction",parameters:{workId:"short",minChapterLength:null,maxChapterLength:null,openingHookChars:null,coverRequired:null}},
  });
  const work=await loadWorkManifest(root,'short');
  const pipeline={createAgentContext:()=>context,runWithAgentContext:async(_context:unknown,task:()=>Promise<unknown>)=>task()};
  const registry=createProductionCapabilityRegistry({pipeline:pipeline as never,projectRoot:root,sessionId:'partial-recovery',profileId:work.profileId,work,language:'en',playWorldExists:false,sameSessionProposal:false,allowSystemFileRead:false});
  await registry.invoke('short-fiction','draft_short_fiction',{projectRoot:root,episodeId:'partial-recovery',work,profile:createBuiltInWorkProfileRegistry(root).require(work.profileId)},recoveryParameters);
  for(const action of ['review_short_fiction','package_short_fiction']){
    const current=await loadWorkManifest(root,'short');
    await registry.invoke('short-fiction',action,{projectRoot:root,episodeId:'partial-recovery',work:current,profile:createBuiltInWorkProfileRegistry(root).require(current.profileId)},recoveryParameters);
  }
  expect(ShortFictionWriterAgent.prototype.continueDraft).toHaveBeenCalledOnce();
  expect((await inspect()).artifacts).toContainEqual(expect.objectContaining({ path: "works/short/source/final/short-story.json", status: "current" }));
  const revisions = (await loadWorkManifest(root,"short")).artifacts.flatMap(artifact=>artifact.revisions);
  for (const artifact of (await inspect()).artifacts) {
    const bytes=await readFile(join(root,artifact.path));
    expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(revisions.find(revision=>revision.id===artifact.revisionId)?.checksum);
  }
});

it.each(["resume", "restart", "finalize", "review-outage"] as const)("%s preserves revision ownership through changed retry wording and retains the prior manuscript",async(mode)=>{
  const root=await mkdtemp(join(tmpdir(),"inkos-short-revision-"));roots.push(root);
  const protectedFiles=new Map([
    ['source/final/sales-package.json',JSON.stringify({title:'Story',intro:'Original synopsis',sellingPoints:['Original point'],coverPrompt:'Original cover'})],
    ['source/final/sales-package.md','Original sales package.'],['source/final/cover-prompt.md','Original cover prompt.'],
    ['source/final/cover.png','saved-image-bytes'],['source/exports/delivery.zip','saved-export-bytes'],
  ]);
  const draft={storyTitle:"Story",chapters:[1,2].map(number=>({number,title:`Chapter ${number}`,content:Array(40).fill("word").join(" "),charCount:40})),rawContent:""};
  const changed={...draft,chapters:draft.chapters.map(chapter=>({...chapter,content:Array(40).fill("revised").join(" ")}))};
  const initial=createInitialWorkManifestWrite({workId:"short",title:"Story",profileId:"short-fiction",language:"en",writes:[
    {relativePath:"works/short/source/outline/v001.md",content:"Original outline"},
    {relativePath:"works/short/source/final/short-story.json",content:JSON.stringify(draft)},
    {relativePath:"works/short/source/final/full.md",content:renderShortFictionDraftMarkdown(draft,"en")},
  ]});
  await commitAtomicFileSet({rootDir:root,writes:[
    ...[...protectedFiles].map(([path,content])=>({relativePath:`works/short/${path}`,content})),
    {relativePath:"works/short/source/production-state.json",content:JSON.stringify({version:2,intent:"Original intent",target:{chapterCount:2,charsPerChapter:40,maxChapterLength:60,language:"en"},stages:{}})},
    {relativePath:"works/short/source/outline/v001.md",content:"Original outline"},
    {relativePath:"works/short/source/final/short-story.json",content:JSON.stringify(draft)},
    {relativePath:"works/short/source/final/full.md",content:renderShortFictionDraftMarkdown(draft,"en")},initial.write,
  ]});
  const before=await syncWorkSourceArtifacts({projectRoot:root,workId:"short",accept:true});
  const original=before.artifacts.find(a=>a.revisions.some(r=>r.path==="source/final/full.md"))!;
  const previous=original.revisions.find(r=>r.id===original.currentRevisionId)!;
  vi.spyOn(ShortFictionWriterAgent.prototype,"reviseDraft")
    .mockImplementationOnce(async(input)=>{
      expect(input.chapterNumbers).toEqual([1,2]);
      expect(input).toMatchObject({charsPerChapter:40,maxChapterLength:60});
      await input.onRevisionProgress?.({
        plan:{revisionBrief:"Correct shared facts",outlineMarkdown:"Updated outline",chapters:[{number:1,instruction:"Revise one"},{number:2,instruction:"Revise two"}]},
        draft:{...draft,chapters:[changed.chapters[0]!,draft.chapters[1]!]},completed:[1],
      });
      throw Object.assign(new Error("model interrupted"),{code:"MODEL_STREAM_IDLE"});
    })
    .mockImplementationOnce(async(input)=>{
      expect(input).toMatchObject({direction:mode!=="restart"?"Resolve the review":"Resolve the newly reviewed issue",review:mode!=="restart"?"":"A later review",chapterNumbers:[1,2],charsPerChapter:40,maxChapterLength:60});
      if(mode!=="restart") {
        expect(input.resume?.completed).toEqual([1]);
        expect(input.resume?.draft.chapters[0]).toEqual(changed.chapters[0]);
      } else {
        expect(input.resume).toBeUndefined();
        expect(input.draft).toEqual(draft);
      }
      return {draft:changed,outlineMarkdown:"Updated outline"};
    });
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype,"reviewDraft").mockResolvedValue({summary:"Reviewed",observations:[]});
  const pack=vi.spyOn(ShortFictionPackagingAgent.prototype,"generatePackage").mockResolvedValue({title:"Story",intro:"Synopsis",sellingPoints:["Point"],coverPrompt:"Cover",rawContent:""});
  const context={projectRoot:root,model:"test",client:{defaults:{maxTokens:4096}}};
  const pipeline={createAgentContext:()=>context,runWithAgentContext:async(_context:unknown,task:()=>Promise<unknown>)=>task()};
  let controller=new AbortController();
  const execute=(parameters:Record<string,unknown>)=>executeExplicitCapabilityTool({signal:controller.signal,projectRoot:root,workId:"short",binding:{capabilityId:"short-fiction",actionId:"revise_short_fiction",profileId:"short-fiction",risk:"recoverable-write"},tool:createShortFictionReviseTool(pipeline as never,root,"short"),parameters});
  const instruction={instruction:"Resolve the review",chapterNumbers:[1,2]};
  await expect(execute(instruction)).rejects.toMatchObject({code:"MODEL_STREAM_IDLE", recovery: {
    action:"short-fiction__revise_short_fiction",parameters:{resumeOperationId:expect.any(String)},
    completedChapterNumbers:[1],pendingChapterNumbers:[2],
  }});
  const checkpointPath=join(root,".inkos/short-revisions/short.json");
  const checkpointBytes=await readFile(checkpointPath);
  const checkpoint=JSON.parse(checkpointBytes.toString());
  const resume={resumeOperationId:checkpoint.operationId};
  await expect(execute({...instruction,instruction:"Resolve the review. Keep each chapter within the existing maximum."})).rejects.toMatchObject({code:"SHORT_REVISION_PENDING",recovery:{parameters:resume,completedChapterNumbers:[1],pendingChapterNumbers:[2]}});
  await expect(execute({...resume,maxChapterLength:50})).rejects.toMatchObject({code:"SHORT_REVISION_RESUME_CONFLICT"});
  await expect(execute({resumeOperationId:"another-operation"})).rejects.toMatchObject({code:"SHORT_REVISION_NOT_FOUND"});
  const outlinePath=join(root,"works/short/source/outline/v001.md");
  await writeFile(outlinePath,"A different source outline");
  await expect(execute(resume)).rejects.toMatchObject({code:"SHORT_REVISION_SOURCE_CHANGED"});
  await writeFile(outlinePath,"Original outline");
  expect(await readFile(checkpointPath)).toEqual(checkpointBytes);
  expect(ShortFictionWriterAgent.prototype.reviseDraft).toHaveBeenCalledTimes(1);
  expect((await loadWorkManifest(root,"short")).artifacts.find(a=>a.id===original.id)?.currentRevisionId).toBe(previous.id);
  // A newer review must not silently change the saved job's original inputs.
  await commitAtomicFileSet({rootDir:root,writes:[{relativePath:"works/short/source/reviews/draft-v001.md",content:"A later review"}]});
  if(mode==="finalize") {
    vi.mocked(ShortFictionDraftReviewerAgent.prototype.reviewDraft).mockImplementationOnce(async()=>{
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(execute(resume)).rejects.toMatchObject({name:"AbortError"});
    expect(ShortFictionWriterAgent.prototype.reviseDraft).toHaveBeenCalledTimes(2);
    controller=new AbortController();
  }
  let savedReview: {requestHash: string; after: string} | undefined;
  if (mode === "review-outage") {
    const outage = Object.assign(new Error("review transport failed"), {code: "WORKER_MODEL_ERROR"});
    vi.mocked(ShortFictionDraftReviewerAgent.prototype.reviewDraft).mockRejectedValueOnce(outage);
    await expect(execute(resume)).rejects.toMatchObject({
      code: outage.code, cause: outage,
      recovery: {stage: "finalize", parameters: resume, pendingChapterNumbers: []},
    });
    const persisted = JSON.parse(await readFile(checkpointPath, "utf8"));
    expect(persisted.finalization.result.draft).toEqual(changed);
    const state = JSON.parse(await readFile(join(root,"works/short/source/production-state.json"),"utf8"));
    expect(state.stages.review).toMatchObject({status:"failed", errorCode:outage.code});
    expect(state.stages.review.reviewedArtifact).toBeUndefined();
    savedReview = {requestHash:state.stages.review.requestHash, after:state.stages.review.comparison.after.revisionId};
    expect(JSON.parse(await readFile(join(root,"works/short/source/final/short-story.json"),"utf8"))).toEqual(changed);
  }
  let archivedBytes=checkpointBytes;
  if (mode === 'restart') {
    const legacy=JSON.parse(checkpointBytes.toString());
    delete legacy.chapterDecisionFormat;
    legacy.progress.plan.chapters[1].instruction='null';
    archivedBytes=Buffer.from(JSON.stringify(legacy));
    await writeFile(checkpointPath,archivedBytes);
    await expect(execute(resume)).rejects.toMatchObject({code:'SHORT_REVISION_PLAN_AMBIGUOUS',chapterNumbers:[2],
      recovery:{parameters:{restartPendingRevision:true,instruction:instruction.instruction}}});
    expect(await readFile(checkpointPath)).toEqual(archivedBytes);
  }
  const result=await execute(mode!=="restart"?resume:{...instruction,instruction:"Resolve the newly reviewed issue",restartPendingRevision:true});
  expect(ShortFictionWriterAgent.prototype.reviseDraft).toHaveBeenCalledTimes(2);
  await expect(readFile(checkpointPath)).rejects.toMatchObject({code:"ENOENT"});
  if(mode==="restart") {
    const archiveDir=join(root,".inkos/short-revisions/archive");
    const archives=await readdir(archiveDir);
    expect(archives).toHaveLength(1);
    expect(await readFile(join(archiveDir,archives[0]!))).toEqual(archivedBytes);
  }
  expect(result.status).toBe("success");
  const reviewInput=vi.mocked(ShortFictionDraftReviewerAgent.prototype.reviewDraft).mock.calls.at(-1)![0];
  const baselineArtifact=before.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path==='source/final/short-story.json'))!;
  expect(reviewInput.comparison).toMatchObject({scope:'episode_start',before:{artifactId:baselineArtifact.id,revisionId:baselineArtifact.currentRevisionId},draft});
  expect(reviewInput).toMatchObject({charsPerChapter:40,maxChapterLength:60});
  const reviewState=JSON.parse(await readFile(join(root,'works/short/source/production-state.json'),'utf8')).stages.review;
  expect(reviewState.comparison).toEqual({scope:reviewInput.comparison!.scope,before:reviewInput.comparison!.before,after:reviewInput.comparison!.after});
  expect((result.data as {kind:string}).kind).toBe("short_fiction_revised");
  expect(actionObservation(result).facts.revisionChanges).toEqual({chapterNumbers:[1,2],openingChanged:false,titleChanged:false,outlineChanged:true});
  expect(pack).not.toHaveBeenCalled();
  const after=await loadWorkManifest(root,"short");
  const finalManuscript=after.artifacts.find(a=>a.id===baselineArtifact.id)!;
  expect(reviewState.reviewedArtifact).toEqual({artifactId:finalManuscript.id,revisionId:finalManuscript.currentRevisionId});
  if (savedReview) expect({requestHash:reviewState.requestHash, after:finalManuscript.currentRevisionId}).toEqual(savedReview);
  expect(reviewInput.comparison!.after).toMatchObject(reviewState.reviewedArtifact);
  const artifact=after.artifacts.find(a=>a.id===original.id)!;
  expect(artifact.currentRevisionId).not.toBe(original.currentRevisionId);
  expect(artifact.revisions.find(r=>r.id===artifact.currentRevisionId)?.parentRevisionId).toBe(previous.id);
  const bytes=await readFile(join(root,"works/short/source/final/full.md"));
  expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(artifact.revisions.find(r=>r.id===artifact.currentRevisionId)?.checksum);
  expect(`sha256:${createHash("sha256").update(await readFile(join(root,"works/short",previous.snapshotPath!))).digest("hex")}`).toBe(previous.checksum);
  for(const [path,content]of protectedFiles){
    expect(await readFile(join(root,'works/short',path),'utf8')).toBe(content);
    const original=before.artifacts.find(a=>a.revisions.some(r=>r.path===path))!;
    expect(after.artifacts.find(a=>a.id===original.id)!.currentRevisionId).toBe(original.currentRevisionId);
    expect(result.artifacts.some(a=>a.path===path)).toBe(false);
  }
  expect(result.data).not.toHaveProperty('salesPackagePath');
});

it('retains a completed batch when an output-limited later batch must be split', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkos-draft-split-'));
  roots.push(root);
  const content = (n: number) => `Mara brings exhibit ${n} to the gallery.`;
  const part = (n: number) => ({number:n, title:`Exhibit ${n}`, content:content(n)});
  const answer = (numbers:number[]) => numbers.length === 1 ? {storyTitle:'Gallery', ...part(numbers[0]!)} :
    {storyTitle:'Gallery', ...Object.fromEntries(numbers.flatMap(n => [[`chapter_${n}_title`,part(n).title],[`chapter_${n}_content`,content(n)]]))};
  const replies = [answer([1,2]), null, answer([3]), answer([4])];
  const caps: number[] = [];
  const server = createServer(async (request,response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const result = replies[caps.length];
    caps.push(body.max_tokens ?? body.max_completion_tokens);
    response.writeHead(200,{'Content-Type':'application/json'});
    response.end(JSON.stringify({choices:[result === null ? {finish_reason:'length',message:{role:'assistant',content:'unfinished'}} :
      {finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:'submit-'+caps.length,type:'function',
        function:{name:body.tools[0].function.name,arguments:JSON.stringify(result)}}]}}]}));
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  try {
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const completed:number[][]=[];
    const splits:unknown[]=[];
    const draft=await withExecutionEvidence((kind,payload)=>{if(kind==='short-draft-batch-split')splits.push(payload);},
      ()=>new ShortFictionWriterAgent({client,model:'fixture',projectRoot:root}).writeDraft({
        title:'Gallery',direction:'Bring the exhibits together.',outlineMarkdown:'Four arrivals.',chapterCount:4,charsPerChapter:8,
        minChapterLength:4,maxChapterLength:20,maxChaptersPerCall:2,language:'en',
        onBatchComplete:async(_draft,chapters)=>{completed.push([...chapters]);},
      }));
    expect(splits).toEqual([expect.objectContaining({code:'MODEL_OUTPUT_LIMIT',chapterNumbers:[3,4],nextBatches:[[3],[4]]})]);
    expect(completed).toEqual([[1,2],[1,2,3],[1,2,3,4]]);
    expect(draft.chapters.map(c=>c.content)).toEqual([1,2,3,4].map(content));
    expect(caps).toHaveLength(4);
    expect(caps.every(n=>n===Math.min(24576,client.defaults.maxTokens))).toBe(true);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('holds an inconsistent cross-scene proposal before writing and recovers against the same registered edition', async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-proposal-')); roots.push(root);
  const base='works/short/source', intent='A courier returns a found letter.', outline='The sealed letter arrives.';
  const draft={storyTitle:'Red ink',rawContent:'',chapters:[
    {number:1,title:'The news',content:'Leah announces the address before the courier arrives.',charCount:9},
    {number:2,title:'The seal',content:'The courier arrives. Leah opens the letter and reads the address.',charCount:12},
  ]};
  const bytes=JSON.stringify(draft), manuscriptPath=join(root,base,'final/short-story.json');
  const writes=[{relativePath:base+'/outline/v001.md',content:outline},{relativePath:base+'/final/short-story.json',content:bytes}];
  const work=createInitialWorkManifestWrite({workId:'short',title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,work.write]});
  const current=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true});
  const manuscript=current.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/short-story.json'))!;
  const issue={code:'ACCESS',assessment:'issue' as const,summary:'Leah acts on an address she has not yet read.',evidence:[],
    sourceRefs:draft.chapters.map(c=>({sourceId:'manuscript-chapter-'+c.number,quote:c.content}))};
  await writeFile(join(root,base,'production-state.json'),JSON.stringify({version:2,intent,
    target:{chapterCount:2,charsPerChapter:12,minChapterLength:1,maxChapterLength:45,language:'en'},stages:{
      review:{status:'completed',updatedAt:new Date().toISOString(),inputHash:shortInputHash({draft,outline,intent}),
        reviewedArtifact:{artifactId:manuscript.id,revisionId:manuscript.currentRevisionId},observations:[issue]}}}));
  const reviewProposal=ShortFictionDraftReviewerAgent.prototype.reviewRevisionPlan;
  const assessment=vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewRevisionPlan')
    .mockImplementationOnce(reviewProposal)
    .mockRejectedValueOnce(Object.assign(new Error('service unavailable'),{code:'PROVIDER_UNAVAILABLE'}));
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewDraft').mockResolvedValue({summary:'Reviewed',observations:[]});
  const toolCalls:string[]=[]; const planningInputs:Array<{repairEvidence:ReturnType<typeof import("../agents/revision-evidence.js").revisionEvidence>}>=[];
  const finalContent='Leah waits for the courier to bring the address.';
  const server=createServer(async(req,res)=>{
    const parts:Buffer[]=[];for await(const chunk of req)parts.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(parts).toString()), name=body.tools[0].function.name;
    toolCalls.push(name);
    let args;
    if(name==='submit_short_repair_evidence'){
      args={facts:[{passage:1,act:'Leah acts before the letter arrives.',role:'constraint'},{passage:2,act:'The courier brings the address.',role:'prerequisite'}]};
    }else if(name==='submit_short_revision_plan'){
      const input=body.messages.filter((m:{role:string})=>m.role==='user').map((m:{content:string})=>JSON.parse(m.content)).find((u:{originalManuscript?:unknown})=>u.originalManuscript);
      planningInputs.push(input);
      args=planningInputs.length===1
        ? {revisionBrief:'No change needed.',chapter_1_decision:'keep',chapter_2_decision:'keep'}
        : {revisionBrief:'Preserve when the courier arrives',chapter_1_decision:'edit',chapter_1_instruction:'Show Leah waiting for the address before the courier arrives.'};
      args={...args,passageOutcomes:{'manuscript-chapter-1':planningInputs.length===1?draft.chapters[0]!.content:finalContent,'manuscript-chapter-2':draft.chapters[1]!.content}};
    }else if(name==='submit_short_proposal_review'){
      const input=body.messages.filter((m:{role:string})=>m.role==='user').map((m:{content:string})=>JSON.parse(m.content)).find((u:{findings?:unknown})=>u.findings);
      expect(input.findings.finding_1.code).toBe(issue.code);
      const stillConflicts=planningInputs.length===1;
      // The input presents the title and each chapter heading/body as numbered evidence.
      args={finding_1:{outcome:stillConflicts?'still_conflicts':'corrected',projectedFacts:stillConflicts?issue.summary:finalContent,
        proposalLine:stillConflicts?1:2,passageIds:[3,5]}};
    }else{
      args={title:'The news',content:finalContent};
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',
      message:{tool_calls:[{id:'call-'+toolCalls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={projectRoot:root,model:'fixture',client}, direction='Correct when Leah can use the address.';
    const run=(params:{direction:string;restartPendingRevision?:boolean;resumeOperationId?:string})=>reviseShortFictionProduction({
      projectRoot:root,storyId:'short',cover:false,runtimes:{writer:runtime,planner:runtime,draftReview:runtime,package:runtime},...params});
    const state=async()=>JSON.parse(await readFile(join(root,'.inkos/short-revisions/short.json'),'utf8'));
    await expect(run({direction})).rejects.toMatchObject({code:'SHORT_REVISION_PLAN_UNRESOLVED',recovery:{stage:'plan',parameters:{restartPendingRevision:true}}});
    const blocked=await state();
    await expect(run({direction:'',resumeOperationId:blocked.operationId})).rejects.toMatchObject({code:'SHORT_REVISION_PLAN_UNRESOLVED'});
    expect(assessment).toHaveBeenCalledTimes(1);
    expect(blocked.progress.completed).toEqual([]);
    expect(await readFile(manuscriptPath,'utf8')).toEqual(bytes);
    await expect(run({direction,restartPendingRevision:true})).rejects.toMatchObject({code:'PROVIDER_UNAVAILABLE',recovery:{stage:'review_plan',parameters:{resumeOperationId:expect.any(String)}}});
    const pending=await state();
    expect(pending.operationId).not.toBe(blocked.operationId);
    expect(pending.proposalReview).toBeUndefined();
    expect(blocked.proposalReview.observations[0]).toMatchObject({code:issue.code,assessment:'issue',
      sourceRefs:[{sourceId:'revision-proposal'},...issue.sourceRefs]});
    expect(planningInputs[1]!.repairEvidence.passages).toEqual(issue.sourceRefs.map(r=>({...r,firstLine:2})));
    expect(planningInputs[1]!.repairEvidence.rejectedEffects).toEqual([{code:issue.code,summary:issue.summary,passages:[1,2]}]);
    expect(planningInputs[0]!.repairEvidence.editionFindings[0]!.passages).toEqual([1,2]);
    expect(pending.sourceReads[0].chapterNumbers).toEqual([1,2]);
    expect(pending.sourceReads[0].facts.map((x:{quote:string})=>x.quote)).toEqual(draft.chapters.map(c=>c.content));
    expect(toolCalls).toEqual(['submit_short_revision_plan','submit_short_proposal_review','submit_short_repair_evidence','submit_short_revision_plan']);
    const checkpointFile=join(root,'.inkos/short-revisions/short.json');
    const savedCheckpoint=await readFile(checkpointFile);
    const corrupted=JSON.parse(savedCheckpoint.toString());
    corrupted.sourceReads[0].facts[0].sourceLine+=1;
    await writeFile(checkpointFile,JSON.stringify(corrupted));
    await expect(run({direction:'',resumeOperationId:pending.operationId})).rejects.toMatchObject({code:'SHORT_REVISION_EVIDENCE_MISMATCH'});
    await writeFile(checkpointFile,savedCheckpoint);
    await run({direction:'',resumeOperationId:pending.operationId});
    const repaired=JSON.parse(await readFile(manuscriptPath,'utf8'));
    expect(repaired.chapters[0].content).toBe(finalContent);
    expect(repaired.chapters[1]).toEqual(draft.chapters[1]);
    expect(assessment).toHaveBeenCalledTimes(3);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('executes a scoped chapter instruction only where both the plan and author selected prose',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-located-plan-'));roots.push(root);
  const chapters=[{number:1,title:'The key',content:'# Chapter 1: The key\n\nThe seal is red.\nThe label is gold.',charCount:8},
    {number:2,title:'The return',content:'She returns the key.',charCount:4}];
  const draft={storyTitle:'Sealed',chapters,rawContent:''};
  const issue={code:'SEAL',assessment:'issue' as const,evidence:[],summary:'Check the label against the return.',
    sourceRefs:chapters.map(c=>({sourceId:'manuscript-chapter-'+c.number,quote:c.content}))};
  const source=vi.spyOn(SourceLocatorAgent.prototype,'select').mockResolvedValue({
    wholeDocument:false,selections:[{unitId:'p1.l2',text:'gold'}],reason:'Only the label colour is editable.'});
  const calls:string[]=[];
  let selected=[4],instruction="Set the specified colour to green.",retainFirst=false;
  const server=createServer(async(req,res)=>{
    const parts:Buffer[]=[];for await(const c of req)parts.push(Buffer.from(c));
    const body=JSON.parse(Buffer.concat(parts).toString()),name=body.tools[0].function.name;calls.push(name);
    let args;
    if(name==='submit_short_revision_plan'){
      args={revisionBrief:'Update the label colour.',chapter_1_action:{action:'edit',instruction,lines:selected},
        chapter_2_action:retainFirst?{action:'edit',instruction:'Change the return to carrying.',lines:[2]}:{action:'keep',fact:'She returns the key.'}};
    }else if(name==='submit_reviewed_line_permissions'){
      const payload=body.messages.filter((m:{role:string})=>m.role==='user').map((m:{content:string})=>JSON.parse(m.content)).find((u:{lines?:unknown})=>u.lines);
      args=Object.fromEntries(payload.lines.map((l:{line:number;words:[number,string][]})=>{
        const word=l.words.find(w=>w[1]==='gold' || (retainFirst && w[1]==='returns'));
        return ['line_'+l.line,{disposition:word?'edit':retainFirst||selected.length>1?'retain':'denied',authorPhrase:word?2:1,
          instructionPhrase:word&&selected.length>1?2:1,spans:word?[{first:word[0],last:word[0]}]:[],reason:word?'Label colour.':'Preserve seal.'}];
      }));
    }else{args={selection_0_text:retainFirst?'carries':'green'};}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',
      message:{tool_calls:[{id:'call-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const writer=new ShortFictionWriterAgent({client,model:'fixture',projectRoot:root});
    const direction='Preserve the seal. Correct the label colour.';
    const input={draft,direction,language:'en' as const,chapterCount:2,chapterNumbers:[1,2],charsPerChapter:10,minChapterLength:1,maxChapterLength:60,outlineMarkdown:'Two scenes',review:issue.summary,currentFindings:[issue],
      authorScope:{wholeManuscript:false,chapterNumbers:[1,2],opening:false,outline:false},
      authorSource:{workId:'sealed',artifactId:'manuscript',revisionId:'r1',request:direction,draft}};
    await expect(writer.reviseDraft(input)).rejects.toMatchObject({code:'ARTIFACT_EDIT_OPERATION_BOUNDARY'});
    expect(calls).toEqual(['submit_short_revision_plan']);
    selected=[5];
    const revised=await writer.reviseDraft(input);
    expect(revised.draft.chapters[0]!.content).toBe('The seal is red.\nThe label is green.');
    expect(revised.draft.chapters[1]).toEqual(chapters[1]);
    expect(source).toHaveBeenCalledTimes(1);
    const checked={...input,beforeChapterWrites:async()=>{},permissionReader:{client,model:'fixture',projectRoot:root}};
    selected=[4];
    await expect(writer.reviseDraft(checked)).rejects.toMatchObject({code:'ARTIFACT_EDIT_OPERATION_BOUNDARY'});
    expect(calls).not.toContain('submit_reviewed_line_permissions'); // The existing full grant stays authoritative.
    const fresh={...checked,authorSource:{...checked.authorSource,revisionId:'r2'}};
    await expect(writer.reviseDraft(fresh)).rejects.toMatchObject({code:'ARTIFACT_EDIT_OPERATION_BOUNDARY',recovery:{decisions:[{disposition:'denied'}]}});
    selected=[4,5];instruction="Preserve the seal. Change the label colour.";
    const permitted=await writer.reviseDraft(fresh);
    expect(permitted.draft.chapters[0]!.content).toBe('The seal is red.\nThe label is green.');
    const firstPass=calls.filter(name=>name==='submit_reviewed_line_permissions').length;
    expect((await writer.reviseDraft(fresh)).draft).toEqual(permitted.draft);
    expect(calls.filter(name=>name==='submit_reviewed_line_permissions')).toHaveLength(firstPass);
    // A partial operation grant must not populate the document-wide permission cache.
    const full=await writer.reviseDraft({...input,authorSource:fresh.authorSource}).catch((e:Error & {code:string})=>e.code);
    expect(full).toBe('ARTIFACT_EDIT_OPERATION_BOUNDARY');
    expect(source).toHaveBeenCalledTimes(2);
    retainFirst=true;selected=[4];instruction='Retain the red seal exactly.';
    const cacheBefore=calls.length;
    const staged={...fresh,direction:'Retain the seal. Change the return to carrying.',
      authorSource:{...fresh.authorSource,request:'Retain the seal. Change the return to carrying.',revisionId:'r3'}};
    let latest:ShortRevisionProgress|undefined;const projections:number[][]=[];
    await expect(writer.reviseDraft({...staged,onRevisionProgress:async progress=>{latest=structuredClone(progress);},
      beforeChapterWrites:async({plan})=>{
        projections.push(plan.chapters.map(c=>c.number));
        if(plan.retainedOperations?.length)throw Object.assign(new Error('Review interrupted.'),{code:'REVIEW_INTERRUPTED'});
      }})).rejects.toMatchObject({code:'REVIEW_INTERRUPTED'});
    expect(projections).toEqual([[1,2],[2]]);
    expect(latest!.plan.retainedOperations).toMatchObject([{chapter:1,receipt:{kind:'retained',decisions:[{line:1,sourceText:'The seal is red.'}]}}]);
    expect(latest!.completed).toEqual([]);
    expect(latest!.draft).toEqual(draft);
    expect(calls.slice(cacheBefore)).toEqual(['submit_short_revision_plan','submit_reviewed_line_permissions']);
    const resumed=await writer.reviseDraft({...staged,resume:latest,beforeChapterWrites:async({plan})=>{expect(plan.chapters.map(c=>c.number)).toEqual([2]);}});
    expect(resumed.draft.chapters[0]).toEqual(draft.chapters[0]);
    expect(resumed.draft.chapters[1]!.content).toBe('She carries the key.');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('discovers the exact interrupted Work operation from its edition and latest matching failure receipt',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-recovery-observation-'));roots.push(root);
  const workId='paper-route',authorRequest='Correct the return and review the result.',operationId='saved-revision',actionId='revise_short_fiction';
  const draft={storyTitle:'The route',chapters:[{number:1,title:'Arrival',content:'The box arrives.',charCount:3}],rawContent:''};
  const outlineMarkdown='A return follows an arrival.',checkpointPath=join(root,'.inkos/short-revisions',workId+'.json');
  const base=`works/${workId}/source/`;
  const writes=[{relativePath:base+'final/short-story.json',content:JSON.stringify(draft)},{relativePath:base+'outline/v001.md',content:outlineMarkdown}];
  const initial=createInitialWorkManifestWrite({workId,title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  await mkdir(join(root,'.inkos/short-revisions'),{recursive:true});
  const saved={chapterDecisionFormat:2,operationId,authorRequest,sourceHash:shortInputHash({draft,outlineMarkdown}),
    request:{direction:authorRequest},progress:{plan:{chapters:[{number:1,instruction:'Keep the current return date.',bodyLines:[1]}]},completed:[]}};
  await writeFile(checkpointPath,JSON.stringify(saved));
  const ledger=new CreativeEpisodeStore(join(root,'.inkos/harness.sqlite'));
  try{
    const episodeId='episode-paper';
    ledger.create({version:HARNESS_VERSION,id:episodeId,workId,profileId:'short-fiction',status:'running',startedAt:new Date().toISOString(),completedAt:null});
    const inspect=(request=authorRequest)=>inspectMatchingShortRevision(root,workId,request,ledger);
    const log=(id:string,restart:boolean,bounds?:unknown)=>ledger.append({episodeId,workId,capabilityId:'short-fiction',actionId,type:'action-failed',payload:{
      code:restart?'ARTIFACT_EDIT_OPERATION_BOUNDARY':'PROVIDER_UNAVAILABLE',recovery:{action:'short-fiction__revise_short_fiction',workId,
        ...(restart?{operationId:id,bounds,parameters:{restartPendingRevision:true}}:{parameters:{resumeOperationId:id}})},
    }});
    log('other-revision',false);expect(await inspect()).toBeUndefined();
    const receipt=log(operationId,false);
    expect(await inspect()).toMatchObject({status:'resumable',workId,parameters:{resumeOperationId:operationId},
      pendingChapters:[1],completedChapters:[],failureReceipt:{episodeId,seq:receipt.seq,code:'PROVIDER_UNAVAILABLE'}});
    expect(await inspect('Read the work title.')).toBeUndefined();
    await writeFile(join(root,base,'outline/v001.md'),'A different edition.');
    expect(await inspect()).toMatchObject({status:'source_changed',code:'SHORT_REVISION_SOURCE_CHANGED'});
    await writeFile(join(root,base,'outline/v001.md'),outlineMarkdown);
    log(operationId,true);
    expect(await inspect()).toEqual({status:'needs_replan',workId,operationId});
    const retain={line:1,disposition:'retain',fragments:[],authorWords:'Correct the return',instructionWords:'Keep the current return date.'};
    const identity={kind:'chapter',chapterNumber:1};
    log(operationId,true,{identity,decisions:[retain]});
    expect(await inspect()).toMatchObject({status:'resumable',phase:'verify_retention',parameters:{resumeOperationId:operationId}});
    log(operationId,true,{identity,decisions:[{...retain,disposition:'denied'}]});
    expect(await inspect()).toEqual({status:'needs_replan',workId,operationId});
    const rejection={...saved,authorScope:{wholeManuscript:false,outline:false},proposalReview:{observations:[{assessment:'issue'}]},
      progress:{...saved.progress,completed:[1]}};
    await writeFile(checkpointPath,JSON.stringify(rejection));
    const replan=ledger.append({episodeId,workId,capabilityId:'short-fiction',actionId,type:'action-failed',payload:{
      code:'SHORT_REVISION_PLAN_UNRESOLVED',recovery:{operationId,action:'short-fiction__revise_short_fiction',parameters:{replanOperationId:operationId}}}});
    expect(await inspect()).toMatchObject({status:'replan_staged',parameters:{replanOperationId:operationId},completedChapters:[1],failureReceipt:{seq:replan.seq}});
    log(operationId,true);
    expect(await inspect()).toEqual({status:'needs_replan',workId,operationId});
  }finally{ledger.close();}
});

it('replans from completed chapters across two rejected proposals while preserving the registered source and original scope',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-staged-replan-'));roots.push(root);
  const workId='museum',base='works/'+workId+'/source/',outline='The curator identifies and returns a donated print.';
  const request='Correct the provenance of the print while preserving the rest of the catalogue.';
  const draft={storyTitle:'The print',rawContent:'',chapters:['A print arrives at the museum.',
    'The catalogue attributes it to the donor.','The curator returns the print.'].map((content,i)=>({number:i+1,title:['Arrival','Catalogue','Return'][i]!,content,charCount:content.split(' ').length}))};
  const writes=[
    {relativePath:base+'outline/v001.md',content:outline},
    {relativePath:base+'final/short-story.json',content:JSON.stringify(draft)},
    {relativePath:base+'source-material.md',content:'The gift certificate names its artist.'},
    {relativePath:base+'production-state.json',content:JSON.stringify({version:2,intent:request,target:{chapterCount:3,charsPerChapter:8,minChapterLength:1,maxChapterLength:40,language:'en'},stages:{}})},
  ];
  const initial=createInitialWorkManifestWrite({workId,title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  const registered=await syncWorkSourceArtifacts({projectRoot:root,workId,accept:true});
  const artifact=registered.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/short-story.json'))!;
  const permission={wholeManuscript:false,storyTitle:false,opening:false,outline:false,chapterNumbers:[1,2]};
  const first={...draft.chapters[0]!,content:'A signed print arrives at the museum.',charCount:7};
  const second={...draft.chapters[1]!,content:'The catalogue names the artist on the certificate.',charCount:8};
  const finding={code:'PROVENANCE',assessment:'issue' as const,summary:'The catalogue still names the donor.',evidence:[],
    sourceRefs:[{sourceId:'manuscript-chapter-2',quote:draft.chapters[1]!.content}]};
  const plan={revisionBrief:'Use the signature and certificate.',chapters:[{number:1,instruction:'Describe the signature.'},{number:2,instruction:'Correct the attribution.'}]};
  const parent='first-operation',checkpointPath=join(root,'.inkos/short-revisions',workId+'.json');
  const saved={operationId:parent,chapterDecisionFormat:2,sourceHash:shortInputHash({draft,outlineMarkdown:outline}),authorRequest:request,
    authorSource:{workId,artifactId:artifact.id,revisionId:artifact.currentRevisionId},authorScope:permission,request:{direction:request},
    progress:{plan,completed:[1],draft:{...draft,chapters:[first,{...second,content:'Unfinished attribution.'},draft.chapters[2]]}},
    proposalReview:{summary:'Review the catalogue again.',observations:[finding]}};
  const parentBytes=JSON.stringify(saved);
  await commitAtomicFileSet({rootDir:root,writes:[{relativePath:'.inkos/short-revisions/'+workId+'.json',content:parentBytes}]});
  const runtime={projectRoot:root,model:'fixture',client:{defaults:{maxTokens:4096}}} as never;
  const run=(replanOperationId:string,direction='')=>reviseShortFictionProduction({projectRoot:root,storyId:workId,cover:false,direction,replanOperationId,
    runtimes:{writer:runtime,planner:runtime,draftReview:runtime,package:runtime}});
  const good={summary:'The signed print and attribution agree.',observations:[]};
  const reviewer=vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewDraft').mockRejectedValueOnce(Object.assign(new Error('Reader disconnected'),{code:'READER_UNAVAILABLE'}))
    .mockResolvedValueOnce({summary:'Review current attribution.',observations:[finding]})
    .mockResolvedValueOnce({summary:'Verify the attribution against the signature.',observations:[{...finding,sourceRefs:[{sourceId:'manuscript-chapter-2',quote:second.content}]}]}).mockResolvedValue(good);
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'readRepairEvidence').mockImplementation(async(_request,chapters)=>
    chapters.map(c=>({sourceId:'manuscript-chapter-'+c.number,sourceLine:2,quote:c.content,act:c.content,role:'constraint' as const})));
  vi.spyOn(ShortFictionDraftReviewerAgent.prototype,'reviewRevisionPlan').mockResolvedValueOnce({summary:'Further changes to the signature would conflict.',observations:[finding]}).mockResolvedValue(good);
  const revise=ShortFictionWriterAgent.prototype.reviseDraft;
  const writer=vi.spyOn(ShortFictionWriterAgent.prototype,'reviseDraft').mockImplementationOnce(async input=>{
    expect(input).toMatchObject({draft:{chapters:[first,draft.chapters[1],draft.chapters[2]]},authorScope:permission,currentFindings:[finding]});
    expect(input.sourceFacts?.[0]?.quote).toBe(first.content);
    const progress={plan,completed:[2],draft:{...draft,chapters:[{...first,content:'Unfinished rewrite of an inherited chapter.'},second,draft.chapters[2]!]}};
    await input.onRevisionProgress!(progress);
    await input.beforeChapterWrites!(progress);
    throw new Error('Review should have rejected this proposal.');
  }).mockImplementationOnce(function(this:ShortFictionWriterAgent,input){
    return revise.call(this,{...input,resume:{draft:input.draft,completed:[],plan:{revisionBrief:'The signed print is already attributed correctly.',chapters:[]}}});
  });
  await expect(run(parent,'Change the ending.')).rejects.toMatchObject({code:'SHORT_REVISION_RESUME_CONFLICT'});
  await expect(run(parent)).rejects.toMatchObject({code:'READER_UNAVAILABLE',recovery:{stage:'review_staged'}});
  const child=JSON.parse(await readFile(checkpointPath,'utf8'));
  expect(child.operationId).not.toBe(parent);
  expect(child.stagedSource).toMatchObject({completedChapters:[1],before:{revisionId:artifact.currentRevisionId}});
  expect(reviewer.mock.calls[0]![0]).toMatchObject({draft:{chapters:[first,draft.chapters[1],draft.chapters[2]]},revisionRequest:request,
    reference:{source:{workId}},comparison:{before:child.stagedSource.before,after:child.stagedSource.after,draft}});
  expect(await readFile(join(root,base,'final/short-story.json'),'utf8')).toBe(JSON.stringify(draft));
  const archives=join(root,'.inkos/short-revisions/archive');
  expect(await readFile(join(archives,(await readdir(archives))[0]!),'utf8')).toBe(parentBytes);
  await expect(run(parent)).rejects.toMatchObject({code:'SHORT_REVISION_PLAN_UNRESOLVED',recovery:{parameters:{replanOperationId:child.operationId}}});
  expect((await loadWorkManifest(root,workId)).artifacts.find(a=>a.id===artifact.id)!.currentRevisionId).toBe(artifact.currentRevisionId);
  const result=await run(child.operationId);
  expect(result.revisionChanges).toEqual({chapterNumbers:[1,2],openingChanged:false,outlineChanged:false,titleChanged:false});
  expect(writer).toHaveBeenCalledTimes(2);
  expect(reviewer.mock.calls.at(-1)![0]).toMatchObject({comparison:{before:{revisionId:artifact.currentRevisionId},draft},draft:{chapters:[first,second,draft.chapters[2]]}});
  expect(JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8')).chapters).toEqual([first,second,draft.chapters[2]]);
  expect(await readdir(archives)).toHaveLength(2);
  await expect(readFile(checkpointPath)).rejects.toMatchObject({code:'ENOENT'});
});

it('keeps explicit review questions tied to their edition and rechecks a same-scene repair',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-stage-props-'));roots.push(root);
  const workId='stage-props',base='works/'+workId+'/source/',intent='A stagehand returns a borrowed prop.';
  const access='Could Ira read the note at that moment?',light='Who carries the lantern offstage?',donor='Who donated the lantern?',container='Which container holds the note?';
  const first='The cabinet is still locked.\nIra reads the note inside.\nIra unlocks the cabinet.';
  const corrected='The cabinet is still locked.\nIra unlocks the cabinet.\nIra reads the note inside.';
  const draft={storyTitle:'The prompt book',rawContent:'',chapters:[
    {number:1,title:'The cabinet',content:first,charCount:15},
    {number:2,title:'The exit',content:'The understudy carries the lantern offstage.',charCount:6},
  ]};
  const writes=[{relativePath:base+'final/short-story.json',content:JSON.stringify(draft)},
    {relativePath:base+'outline/v001.md',content:intent},
    {relativePath:base+'production-state.json',content:JSON.stringify({version:2,intent,target:{chapterCount:2,charsPerChapter:15,minChapterLength:1,maxChapterLength:45,language:'en'},stages:{}})}];
  const initial=createInitialWorkManifestWrite({workId,title:draft.storyTitle,profileId:'short-fiction',language:'en',writes});
  await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
  await syncWorkSourceArtifacts({projectRoot:root,workId,accept:true});
  const questionSets:unknown[]=[],feedback:string[]=[],calls:string[]=[];
  let originalRead=0,applied=false;
  const service=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));
    const body=JSON.parse(Buffer.concat(chunks).toString()),result=body.tools[0].function.name;calls.push(result);
    let name=result,args:unknown;
    if(result==='submit_short_fiction_review'){
      const rows=body.messages.filter((m:{role:string})=>m.role==='user');
      const prompt=rows.find((m:{content:string})=>m.content.startsWith('{"reviewQuestions":'));
      const questions=JSON.parse(prompt.content).reviewQuestions;questionSets.push(questions);
      for(const m of body.messages.filter((m:{role:string})=>m.role==='tool')){
        const parsed=JSON.parse(m.content);if(parsed.code)feedback.push(parsed.code);
      }
      const turn=applied?body.messages.filter((m:{role:string})=>m.role==='tool').length:originalRead++;
      const one={code:'check_1',assessment:applied?'resolved':'issue',category:'quality',summary:'Check cabinet access.',sourceRefs:[{sourceId:'manuscript-chapter-1',startLine:2,endLine:2},{sourceId:'manuscript-chapter-1',startLine:3,endLine:4}]};
      const two={code:'check_2',assessment:'observation',category:'quality',summary:'The understudy carries the lantern.',sourceRefs:[{sourceId:'manuscript-chapter-2',startLine:2,endLine:2}]};
      const containerAnswer={code:applied?'check_2':'check_3',assessment:'observation',category:'quality',summary:'The cabinet holds the note.',sourceRefs:[{sourceId:'manuscript-chapter-1',startLine:2,endLine:3}]};
      if(questions.check_1===donor){
        if(turn===0){name='record_review_observation';args={code:'check_1',assessment:'unavailable',category:'quality',summary:'The text does not name the donor.',sourceRefs:[]};}
        else args={summary:'Source unavailable.',observationCodes:['check_1']};
      }else if(turn===0){name='record_review_observation';args=one;}
      else if(!applied && turn===2){name='record_review_observation';args=two;}
      else if((applied && questions.check_2===container && turn===1) || (!applied && turn===3)){name='record_review_observation';args=containerAnswer;}
      else args={summary:'Reviewed the prompt book.',observationCodes:!applied&&turn===1?['check_1']:Object.keys(questions)};
    }else if(result==='submit_short_revision_plan'){
      args={revisionBrief:'Unlock the cabinet before reading.',chapter_1_decision:'edit',chapter_1_instruction:'Open the cabinet before the note is read.',passageOutcomes:{'manuscript-chapter-1':corrected}};
    }else if(result==='submit_short_proposal_review'){
      args={finding_1:{outcome:'corrected',projectedFacts:corrected,proposalLine:2,passageIds:[2,3]}};
    }else if(result==='submit_short_revision_chapter'){
      applied=true;args={title:'The cabinet',content:corrected};
    }else {res.writeHead(400);res.end(JSON.stringify({error:{message:'Unexpected fixture tool '+result}}));return;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'stage-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  service.listen(0,'127.0.0.1');await once(service,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(service.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={projectRoot:root,model:'fixture',client},runtimes={planner:runtime,writer:runtime,draftReview:runtime,package:runtime};
    const pipeline={createAgentContext:()=>runtime,runWithAgentContext:(_c:unknown,fn:()=>Promise<unknown>)=>fn()};
    const reviewer=createShortProductionStageTools(pipeline as never,root,workId).find(t=>t.name==='review_short_fiction')!;
    const state=async()=>JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8'));
    const review=(questions:string[])=>reviewer.execute('script', {workId,reviewScope:'stage continuity',reviewQuestions:questions});
    await review([access,light,container]);
    const prior=await state();expect(prior.delivery.status).toBe('needs_revision');
    expect(prior.stages.review.observations).toMatchObject([{reviewQuestion:access,assessment:'issue'},{reviewQuestion:light,assessment:'observation'},{reviewQuestion:container,assessment:'observation'}]);
    expect(feedback).toContain('REVIEW_QUESTIONS_UNANSWERED');
    const revision=await reviseShortFictionProduction({storyId:workId,projectRoot:root,direction:'Repair access to the note in scene one.',revisionChapterNumbers:[1],runtimes});
    expect(calls).toContain('submit_short_proposal_review');
    expect(revision.revisionChanges!.chapterNumbers).toEqual([1]);
    expect(revision.reviewedArtifact!.revisionId).not.toBe(prior.stages.review.reviewedArtifact.revisionId);
    expect(revision.observations).toContainEqual(expect.objectContaining({reviewQuestion:access,assessment:'resolved'}));
    expect(questionSets.at(-1)).toEqual({check_1:access,check_2:container});
    const committed=JSON.parse(await readFile(join(root,base,'final/short-story.json'),'utf8'));
    expect(committed.chapters.map((c:{content:string})=>c.content)).toEqual([corrected,draft.chapters[1]!.content]);
    await review([access]);
    const settled=(await state()).stages.review;
    await review([donor]);
    const pending=await state();expect(pending.stages.review.reviewedArtifact).toEqual(settled.reviewedArtifact);
    expect(pending.stages.review.requestHash).not.toBe(settled.requestHash);
    expect(pending.delivery).toMatchObject({status:'unverified',observations:[{reviewQuestion:donor,assessment:'unavailable'}]});
  }finally{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));}
});

it('resumes the unanswered review group after a model limit and keeps each answer tied to its original question',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-question-recovery-'));roots.push(root);
  const workId='greenhouse',base='works/'+workId+'/source/',intent='A gardener returns a borrowed lantern.';
  const questions=['Who holds the lantern?','Where does the gardener leave it?'];
  const draft={storyTitle:'The greenhouse',rawContent:'',chapters:[{number:1,title:'The bench',content:'Lina holds the lantern.\nShe leaves it on the potting bench.',charCount:12}]};
  const writes=[{relativePath:base+'final/short-story.json',content:JSON.stringify(draft)},{relativePath:base+'outline/v001.md',content:intent},
    {relativePath:base+'production-state.json',content:JSON.stringify({version:2,intent,target:{chapterCount:1,charsPerChapter:12,minChapterLength:1,maxChapterLength:25,language:'en'},stages:{}})}];
  await commitAtomicFileSet({rootDir:root,writes:[...writes,createInitialWorkManifestWrite({workId,title:draft.storyTitle,profileId:'short-fiction',language:'en',writes}).write]});
  const source=await syncWorkSourceArtifacts({projectRoot:root,workId,accept:true});
  const calls:string[][]=[];let recover=false;
  const service=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const input=body.messages.find((m:{role:string;content:string})=>m.role==='user' && m.content.startsWith('{"reviewQuestions":'));
    const asked=Object.values(JSON.parse(input.content).reviewQuestions) as string[];calls.push(asked);
    const limit=asked.length>1 || (!recover && asked[0]===questions[1]);
    const step=body.messages.filter((m:{role:string})=>m.role==='tool').length;
    const name=step===0?'record_review_observation':'submit_short_fiction_review',line=asked[0]===questions[0]?2:3;
    const args=step===0?{code:'check_1',category:'quality',assessment:'observation',summary:draft.chapters[0]!.content.split('\n')[line-2],sourceRefs:[{sourceId:'manuscript-chapter-1',startLine:line,endLine:line}]}:{summary:'Source verified.',observationCodes:['check_1']};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[limit?{finish_reason:'length',message:{role:'assistant',content:'unfinished'}}:
      {finish_reason:'tool_calls',message:{tool_calls:[{id:'group-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });service.listen(0,'127.0.0.1');await once(service,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(service.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const runtime={projectRoot:root,model:'fixture',client};
    const read=()=>runShortFictionStage({projectRoot:root,storyId:workId,language:'en',stage:'review',direction:intent,reviewQuestions:questions,runtimes:{draftReview:runtime,package:runtime,writer:runtime,planner:runtime}});
    const state=async()=>JSON.parse(await readFile(join(root,base,'production-state.json'),'utf8'));
    const first=await read();expect(first).toMatchObject({stageStatus:'failed',failure:{code:'MODEL_OUTPUT_LIMIT'}});
    const saved=await state();expect(saved.reviewQuestionProgress.groups).toMatchObject([{kind:'split',start:0,count:2},{kind:'reviewed',start:0,count:1,observations:[{reviewQuestion:questions[0]}]}]);
    expect(saved.stages.review.reviewedArtifact).toBeUndefined();
    const previousCalls=calls.length;recover=true;
    const second=await read();expect(second.stageStatus).toBe('completed');
    expect(calls.slice(previousCalls)).toEqual([[questions[1]],[questions[1]]]);
    expect(second.observations).toMatchObject([{code:'check_1',reviewQuestion:questions[0],sourceRefs:[{quote:'Lina holds the lantern.'}]},{code:'check_2',reviewQuestion:questions[1],sourceRefs:[{quote:'She leaves it on the potting bench.'}]}]);
    expect((await state()).reviewQuestionProgress).toBeUndefined();
    expect(second.reviewedArtifact!.revisionId).toBe(source.artifacts.find(a=>a.id===second.reviewedArtifact!.artifactId)!.currentRevisionId);
  }finally{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));}
});
