import {resolveWorkerMethod} from '../agents/base.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { createWorkManifest, saveWorkManifest, loadWorkManifest } from '../harness/work-store.js';
import { syncWorkSourceArtifacts } from '../harness/source-sync.js';
import { createArtifactMethodTools } from '../harness/tools/artifact-methods.js';
import { createLLMClient } from '../llm/provider.js';
import { PipelineRunner } from '../pipeline/runner.js';
import { generateShortFictionCover, runShortFictionStage } from '../pipeline/short-fiction-runner.js';
import { renderShortFictionDraftMarkdown } from '../agents/short-fiction.js';
import { numberReviewSource } from '../models/observation.js';
import { createProductionCapabilityRegistry } from '../harness/production-capabilities.js';
import { createBuiltInWorkProfileRegistry } from '../harness/builtin-profiles.js';
import { createGenerateCoverTool, createReadTool } from '../agent/agent-tools.js';
import { actionResultFacts } from '../harness/action-observation.js';
import { changedSourceRegion, priorReviewLines, splitSourceLines } from '../utils/source-text.js';
import { createAdoptWorkRevisionTool, createReplaceWorkArtifactTool } from '../harness/tools/work-artifacts.js';
import { executeExplicitCapabilityTool } from '../harness/explicit-action.js';
import { currentExecutionAuthorRequest, withExecutionEvidence } from '../harness/execution-evidence.js';
import {StoryGraphSchema} from '../interactive-film/graph-schema.js';

it('preserves prior-edition citation lines across an insertion and a truncated change preview',()=>{
  const lead='The clerk sets the unopened parcel on the desk.\r\n';
  const tail='The porter puts the receipt into the ledger.\n';
  const prior=lead.repeat(4)+'原记录\r\n'+tail.repeat(5);
  const current=lead.repeat(4)+'First amendment.\nSecond amendment.\n'+tail.repeat(5);
  const view=priorReviewLines(prior,'current',changedSourceRegion(prior,current,1));
  expect(view).toEqual({sameLinesAs:'current',sharedLines:[
    {priorStart:1,currentStart:1,count:4},{priorStart:6,currentStart:7,count:5},
  ],numberedChangedLines:'5\t原记录\r'});
  expect(priorReviewLines('One line.','current',changedSourceRegion('One line.','A replacement.'))).toEqual({numberedLines:'1\tOne line.'});
});

it('reviews registered short manuscripts and chapters with their versioned sources and configured reader',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-short-review-reference-'));const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));requests.push(body);
    const name=body.tools[0].function.name;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'review-'+requests.length,type:'function',function:{name,arguments:JSON.stringify({summary:'Recorded review.',observationCodes:[]})}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await saveWorkManifest(root,createWorkManifest({id:'short',title:'Receipt',profileId:'short-fiction',language:'en'}));
    await mkdir(join(root,'works/short/source'),{recursive:true});
    const draft={storyTitle:'Receipt',rawContent:'',chapters:[{number:1,title:'Return',content:'Mara returns the receipt.',charCount:4}]};
    const manuscript=renderShortFictionDraftMarkdown(draft,'en'),sample='Original: A clerk returns a stamped letter.\nDeconstruction: The object pays off the opening promise.';
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,writes:[
      {relativePath:'works/short/source/source-material.md',content:sample},
      {relativePath:'works/short/source/outline/v001.md',content:'Mara returns the receipt.'},
      {relativePath:'works/short/source/final/chapters/0002.md',content:'The east gate is shut.'},
      {relativePath:'works/short/source/drafts/proof/chapters/0007.md',content:'The crossing is empty.'},
      {relativePath:'works/short/source/drafts/proof/full.md',content:'The crossing is empty.'},
      {relativePath:'works/short/source/notes.md',content:'A separate source.'},
      {relativePath:'works/short/source/final/full.md',content:manuscript},
      {relativePath:'works/short/source/final/short-story.json',content:JSON.stringify(draft)},
      {relativePath:'works/short/source/production-state.json',content:JSON.stringify({version:2,intent:'Return the receipt.',target:{chapterCount:1,charsPerChapter:4,minChapterLength:1,language:'en'},stages:{}})},
    ]});
    const target=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/full.md'))!;
    const reference=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/source-material.md'))!;
    const version=reference.revisions.find(r=>r.id===reference.currentRevisionId)!;
    const identity={workId:'short',artifactId:reference.id,revisionId:version.id,checksum:version.checksum};
    await writeFile(join(root,'works/short/source/source-material.md'),'Unregistered working copy');
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const pipeline=new PipelineRunner({client,model:'fixture',projectRoot:root});
    const result=await createArtifactMethodTools(pipeline,root,'short')[0]!.execute('review',{artifactId:target.id,instruction:'Compare with the bound sample.'});
    const genericInput=JSON.parse(requests[0].messages.find((m:any)=>m.role==='user').content);
    expect(genericInput.sources.find((s:any)=>s.sourceId===reference.id)).toMatchObject({revisionId:version.id,checksum:version.checksum,role:'reference',numberedLines:numberReviewSource(sample)});
    expect(result.details).toMatchObject({reviewedReferences:[{artifactId:reference.id,revisionId:version.id,checksum:version.checksum}]});
    const runtime={client,model:'fixture',projectRoot:root};
    const options={projectRoot:root,storyId:'short',direction:'',stage:'review' as const,runtimes:{planner:runtime,writer:runtime,draftReview:runtime,package:runtime}};
    await runShortFictionStage(options);
    const statePath=join(root,'works/short/source/production-state.json');
    const first=JSON.parse(await readFile(statePath,'utf8')).stages.review;
    expect(first).toMatchObject({status:'completed',reviewedReference:identity});
    const input=requests.at(-1).messages.find((m:any)=>m.role==='user').content;
    expect(input).toContain(numberReviewSource(sample));expect(input).toContain(JSON.stringify(identity));
    const updated=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,writes:[{relativePath:'works/short/source/source-material.md',content:sample+'\nA second payoff uses the same object.'}]});
    await runShortFictionStage(options);
    const second=JSON.parse(await readFile(statePath,'utf8')).stages.review;
    expect(second.reviewedReference.revisionId).toBe(updated.artifacts.find(a=>a.id===reference.id)!.currentRevisionId);
    expect(second.requestHash).not.toBe(first.requestHash);
    expect(await readFile(join(root,'works/short/source/final/full.md'),'utf8')).toBe(manuscript);
    expect(await readFile(join(root,'works/short',version.snapshotPath!),'utf8')).toBe(sample);
    expect(requests).toHaveLength(3);
    const chapterPath='final/chapters/0002.md';
    const current=await syncWorkSourceArtifacts({projectRoot:root,workId:'short',accept:true,writes:[
      {relativePath:'works/short/source/'+chapterPath,content:'The west gate is shut.'},
      {relativePath:'works/short/source/final/full.md',content:'The gate was locked.\nThe west gate is shut.'},
    ]});
    const address = (snapshot: typeof work, name: string) => {
      const a = snapshot.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId && r.path==='source/'+name))!;
      return {artifactId:a.id,revisionId:a.currentRevisionId!};
    };
    const context = vi.spyOn(pipeline,'createAgentContext');
    const review = createArtifactMethodTools(pipeline,root,'short')[0]!;
    const currentPart = address(current,chapterPath), originalPart = address(work,chapterPath);
    const full = address(current,'final/full.md'), note = address(current,'notes.md');
    const read = async (target: typeof full, role: string, references?: string[]) => {
      const result = await review.execute('source-review',{...target,instruction:'Review this edition.',referenceArtifactIds:references});
      expect(context).toHaveBeenLastCalledWith(role,'short');
      const details = result.details as {path:string;reviewedReferences:Array<typeof full>};
      const report = JSON.parse(await readFile(join(root,'works/short',details.path),'utf8'));
      expect(report).toMatchObject({...target,reviewer:{role,model:'fixture'},references:details.reviewedReferences});
      return details.reviewedReferences.map(({artifactId,revisionId})=>({artifactId,revisionId}));
    };
    expect(await read(currentPart,'short-draft-review')).toEqual([originalPart,full]);
    expect(await read(originalPart,'short-draft-review')).not.toContainEqual(full);
    expect(await read(currentPart,'short-draft-review',[note.artifactId])).toEqual([originalPart,note]);
    expect(await read(address(current,'drafts/proof/chapters/0007.md'),'short-draft-review')).toEqual([address(current,'drafts/proof/full.md')]);
    expect(await read(note,'auditor')).toEqual([]);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('reviews a pinned graph with deterministic structural facts and persists the same evidence',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-graph-review-'));const requests:any[]=[];
  const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));requests.push(body);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'review',type:'function',function:{name:body.tools[0].function.name,arguments:JSON.stringify({summary:'Reviewed',observationCodes:[]})}}]}}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await saveWorkManifest(root,createWorkManifest({id:'film',title:'Relay',profileId:'interactive-film',language:'en'}));
    await mkdir(join(root,'works/film/source'),{recursive:true});
    const graph=StoryGraphSchema.parse({schemaVersion:1,projectId:'film',title:'Relay',
      variables:[{name:'signed',type:'flag',default:false}],nodes:[
      {id:'s',type:'start',choices:[
        {id:'sign',text:'Sign in',targetNodeId:'desk',effects:[{var:'signed',op:'set',value:true}]},
        {id:'guest',text:'Visit as a guest',targetNodeId:'desk'},
      ]},
      {id:'desk',type:'normal',choices:[
        {id:'record',text:'Add my signature to the archive',targetNodeId:'e',effects:[{var:'signed',op:'set',value:true}]},
        {id:'continue',text:'Continue',targetNodeId:'e',condition:{var:'signed',op:'==',value:true}},
        {id:'guest-exit',text:'Leave as a guest',targetNodeId:'e',condition:{var:'signed',op:'==',value:false}},
      ]},
      {id:'e',type:'ending',choices:[]},
    ],endings:[{id:'end',nodeId:'e',title:'Outside',type:'end'}]});
    const saved=await syncWorkSourceArtifacts({projectRoot:root,workId:'film',accept:true,writes:[
      {relativePath:'works/film/source/story-graph.json',content:JSON.stringify(graph)},
      {relativePath:'works/film/source/delivery-requirements.json',content:JSON.stringify({nodeCount:4,minRouteChoices:1})},
    ]});
    const artifact=saved.artifacts.find(a=>a.revisions.some(r=>r.path==='source/story-graph.json'))!;
    const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId)!;
    const extended=StoryGraphSchema.parse({...graph,nodes:[...graph.nodes,{id:'extra',type:'normal',choices:[]}]});
    await syncWorkSourceArtifacts({projectRoot:root,workId:'film',accept:true,writes:[{relativePath:'works/film/source/story-graph.json',content:JSON.stringify(extended)}]});
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,temperature:0,thinkingBudget:0});
    const pipeline=new PipelineRunner({projectRoot:root,client,model:'fixture'});
    const reviewed=await createArtifactMethodTools(pipeline,root,'film')[0]!.execute('review',{artifactId:artifact.id,revisionId:revision.id,instruction:'Review this saved revision against the current requirements.'});
    expect(requests).toHaveLength(1);
    const input=JSON.parse(requests[0].messages.find((m:any)=>m.role==='user').content);
    expect(input.structure).toMatchObject({revisionId:revision.id,targetHash:revision.checksum,nodeCount:3,longestObservedSimpleRoute:{choices:2},delivery:{status:'needs_revision',issues:expect.arrayContaining([{code:'FILM_NODE_COUNT',expected:4,actual:3}])}});
    expect(input.structure.sharedChoiceOutcomes).toEqual({exhaustive:true,groups:[
      {nodeId:'desk',targetNodeId:'e',choiceIds:['record','continue'],observedInputStates:1,witness:{before:{signed:true},after:{signed:true}}},
    ]});
    const report=JSON.parse(await readFile(join(root,'works/film',(reviewed.details as {path:string}).path),'utf8'));
    expect(report.structure).toEqual(input.structure);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('reviews an explicit candidate snapshot without adopting it or unrelated source candidates', async () => {
  const root=await mkdtemp(join(tmpdir(),'inkos-candidate-review-'));
  const requests: Array<{messages: Array<{role: string; content: string}>}> = [];
  const server=createServer(async(req,res)=>{
    const chunks: Buffer[]=[]; for await(const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const args={summary:'Candidate inspected',observationCodes:[]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({id:'review',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'review-call',type:'function',function:{name:'submit_artifact_review',arguments:JSON.stringify(args)}}]},finish_reason:null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({id:'review',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    await saveWorkManifest(root,createWorkManifest({id:'candidate',title:'Candidate',profileId:'short-fiction',language:'en'}));
    const base=join(root,'works/candidate/source');await mkdir(base,{recursive:true});
    await writeFile(join(base,'draft.md'),'A complete candidate scene.');
    await writeFile(join(base,'notes.md'),'Unaccepted planning notes.');
    const before=await syncWorkSourceArtifacts({projectRoot:root,workId:'candidate',accept:false});
    const target=before.artifacts.find(a=>a.revisions[0].path==='source/draft.md')!;
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:true,temperature:0,thinkingBudget:0});
    const pipeline=new PipelineRunner({client,model:'fixture',projectRoot:root});
    const tool=createArtifactMethodTools(pipeline,root,'candidate')[0];
    await expect(tool.execute('missing',{artifactId:target.id,instruction:'Review candidate'})).rejects.toMatchObject({code:'ARTIFACT_REVISION_REQUIRED'});
    const authorRequest='Review this candidate scene and preserve the separate notes.';
    const delegatedInstruction='Check the scene entry and exit states against the supplied source.';
    const result=await executeExplicitCapabilityTool({projectRoot:root,workId:'candidate',authorRequest,
      binding:{capabilityId:'workspace',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},tool,
      parameters:{artifactId:target.id,revisionId:target.revisions[0].id,instruction:delegatedInstruction},
    });
    const after=await loadWorkManifest(root,'candidate');
    for(const original of before.artifacts) expect(after.artifacts.find(a=>a.id===original.id)).toEqual(original);
    const report=JSON.parse(await readFile(join(root,'works/candidate',(result.data as {path:string}).path),'utf8'));
    expect(report).toMatchObject({artifactId:target.id,revisionId:target.revisions[0].id,targetHash:target.revisions[0].checksum,scope:authorRequest,coordinatorInstruction:delegatedInstruction,reviewBasis:'author_request'});
    const request = JSON.parse([...requests[0]!.messages].reverse().find(message => message.role === 'user')!.content);
    expect(request).toMatchObject({instruction:authorRequest,reviewFocus:delegatedInstruction});
    const authorContexts=requests[0]!.messages.flatMap(message=>message.content.split('\n\n')).flatMap(block=>{try{const value=JSON.parse(block);return value.authorRequest?[value.authorRequest]:[];}catch{return[];}});
    expect(authorContexts).toEqual([authorRequest]);
    expect(currentExecutionAuthorRequest()).toBeUndefined();
    expect(request.sources[0]).toMatchObject({revisionId:target.revisions[0].id,checksum:target.revisions[0].checksum});
    expect(request.sources[0].measurements).toEqual(report.measurements);
    expect(report.measurements).toMatchObject({scope:'full_artifact',lineCount:1,hanCharacters:0,englishWords:4});
    expect(result.data).toMatchObject({artifactId:target.id,revisionId:target.revisions[0].id,measurements:report.measurements});
    expect(after.artifacts.filter(a=>a.currentRevisionId!==null)).toHaveLength(1);
    await executeExplicitCapabilityTool({projectRoot:root,workId:'candidate',
      binding:{capabilityId:'workspace',actionId:'adopt_work_revision',profileId:'short-fiction',risk:'recoverable-write'},
      tool:createAdoptWorkRevisionTool(root,'candidate'),
      parameters:{artifactId:target.id,revisionId:target.revisions[0].id,expectedCurrentRevisionId:null},
    });
    const adopted=await loadWorkManifest(root,'candidate');
    expect(adopted.artifacts.find(a=>a.id===target.id)?.currentRevisionId).toBe(target.revisions[0].id);
    const notes=before.artifacts.find(a=>a.revisions[0].path==='source/notes.md')!;
    expect(adopted.artifacts.find(a=>a.id===notes.id)?.currentRevisionId).toBeNull();
  } finally {server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('reviews a sales package against the current manuscript version', async () => {
  const root=await mkdtemp(join(tmpdir(),'inkos-package-sources-'));
  const requests:Array<{messages:Array<{role:string;content:string}>}>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({id:'review',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'review',type:'function',function:{name:'submit_artifact_review',arguments:JSON.stringify({summary:'Compared production sources',observationCodes:[]})}}]},finish_reason:null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({id:'review',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    await saveWorkManifest(root,createWorkManifest({id:'package',title:'Receipt',profileId:'short-fiction',language:'en'}));
    await mkdir(join(root,'works/package/source'),{recursive:true});
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'package',accept:true,writes:[
      {relativePath:'works/package/source/outline/v001.md',content:'Mara is 27. The receipt proves the final amount.'},
      {relativePath:'works/package/source/final/full.md',content:'Mara produces the signed receipt.'},
      {relativePath:'works/package/source/final/sales-package.md',content:'A young clerk proves who signed the receipt.'},
    ]});
    const artifact=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/sales-package.md'))!;
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:true,temperature:0,thinkingBudget:0});
    const result=await createArtifactMethodTools(new PipelineRunner({client,model:'fixture',projectRoot:root}),root,work.id)[0]!.execute('review',{artifactId:artifact.id,instruction:'Check the package against its story.'});
    const input=JSON.parse([...requests[0]!.messages].reverse().find(m=>m.role==='user')!.content);
    expect(new Set(input.sources.map((source:{path:string})=>source.path))).toEqual(new Set(['source/final/sales-package.md','source/final/full.md']));
    for(const source of input.sources){
      const artifact=work.artifacts.find(item=>item.id===source.sourceId)!;
      const revision=artifact.revisions.find(item=>item.id===artifact.currentRevisionId)!;
      expect(source).toMatchObject({revisionId:revision.id,checksum:revision.checksum,path:revision.path});
    }
    expect(result.details).toMatchObject({kind:'artifact_reviewed',reviewedReferences:expect.any(Array)});
    expect((result.details as {reviewedReferences:unknown[]}).reviewedReferences).toHaveLength(1);
  } finally {server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('regenerates a cover into the active canonical Work and preserves its earlier image revision', async () => {
  const root=await mkdtemp(join(tmpdir(),'inkos-cover-target-'));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const priorPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const {default: sharp} = await import("sharp");
  const webp = await sharp({create:{width:240,height:320,channels:3,background:"#397eb9"}}).webp({lossless:true}).toBuffer();
  const requests:Array<{prompt:string;reference?:Buffer;styleImages?:Buffer[];route?:string;size:string}>=[];
  let rejectRender = false;
  let returnedImages=1;
  const server=createServer(async(req,res)=>{
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes=Buffer.concat(chunks);
    if(req.headers['content-type']?.startsWith('multipart/form-data')){
      const form=await new Request('http://localhost'+req.url,{
        method:'POST',headers:{'Content-Type':req.headers['content-type']},body:new Uint8Array(bytes),
      }).formData();
      const single=form.get('image') as File|null;
      const styleImages=await Promise.all((form.getAll('image[]') as File[]).map(async image=>Buffer.from(await image.arrayBuffer())));
      requests.push({prompt:String(form.get('prompt')).replaceAll('\r\n','\n'),size:String(form.get('size')),route:req.url,
        reference:single?Buffer.from(await single.arrayBuffer()):undefined,styleImages});
    } else {
      requests.push({...JSON.parse(bytes.toString('utf8')),route:req.url});
    }
    if (rejectRender) {
      res.writeHead(422, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:{code:'render_rejected'}})); return;
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    const returned = requests.at(-1)!.styleImages?.length ? webp : png;
    res.end(JSON.stringify({data:Array.from({length:returnedImages},()=>({b64_json:returned.toString('base64')}))}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    vi.stubEnv('INKOS_COVER_ENDPOINT',`http://127.0.0.1:${(server.address() as {port:number}).port}/v1/images/generations`);
    vi.stubEnv('INKOS_COVER_BASE_URL','');vi.stubEnv('INKOS_COVER_API_KEY','fixture');vi.stubEnv('INKOS_COVER_MODEL','image-fixture');
    await saveWorkManifest(root,createWorkManifest({id:'cover-test',title:'Fixture',profileId:'visual-asset',language:'en'}));
    const base=join(root,'works/cover-test/source');await mkdir(base,{recursive:true});await writeFile(join(base,'cover.png'),priorPng);
    const storySource='Mira repairs a costume for a community performance at East Quay Hall.\n\n```json\n{"setting":"East Quay Hall"}\n```';
    await writeFile(join(base,'source-material.md'),storySource);
    const before=await syncWorkSourceArtifacts({projectRoot:root,workId:'cover-test',accept:true});
    const source=before.artifacts.find(a=>a.revisions.some(r=>r.path==='source/source-material.md'))!;
    const sourceRevision=source.revisions.find(r=>r.id===source.currentRevisionId)!;
    const sourceReference={artifactId:source.id,revisionId:sourceRevision.id,checksum:sourceRevision.checksum,content:storySource};
    const initialContext={intro:'A tailor prepares a community performance.',sellingPoints:['A repaired costume brings old friends together.']};
    const generated=await createGenerateCoverTool(root,{activeWorkId:'cover-test'}).execute('cover',{
      title:'Fixture',...initialContext,coverPrompt:'Revised visual direction',outputDir:'works/cover-test/source',
      coverEndpoint:'https://wrong.invalid/images/generations',coverBaseUrl:'https://wrong.invalid/v1',
    } as never);
    const result=generated.details;
    expect(requests[0].route).toBe('/v1/images/edits');
    expect(requests[0].reference).toEqual(priorPng);
    expect(requests[0].size).toBe('960x1280');
    expect(result).toMatchObject({workId:'cover-test',coverImagePath:'works/cover-test/source/cover.png'});
    expect(generated.content.filter(block=>block.type==='image')).toEqual([{type:'image',mimeType:'image/png',data:png.toString('base64')}]);
    expect(await readdir(join(root,'works'))).toEqual(['cover-test']);
    expect(await readFile(join(base,'cover.png'))).toEqual(png);
    const after=await loadWorkManifest(root,'cover-test');
    expect(after.artifacts.find(a=>a.kind==='image')?.revisions).toHaveLength(2);
    expect(result).toMatchObject({coverArtifactId:after.artifacts.find(a=>a.kind==='image')!.id,coverRevisionId:after.artifacts.find(a=>a.kind==='image')!.currentRevisionId});
    await createGenerateCoverTool(root,{activeWorkId:'cover-test'}).execute('regenerate',{title:'Fixture',coverPrompt:'Use a warmer palette.'});
    const regenerated=JSON.parse(requests.at(-1)!.prompt.split('```json\n').at(-1)!.split('\n```')[0]!);
    expect(regenerated).toMatchObject({visualBrief:'Use a warmer palette.',storyReference:{title:'Fixture',synopsis:initialContext.intro,sellingPoints:initialContext.sellingPoints,sources:[sourceReference]}});
    expect(await readFile(join(base,'source-material.md'),'utf8')).toBe(storySource);
    const updatedSource='Mira prepares a new performance at North Quay Hall.';
    const updated=await syncWorkSourceArtifacts({projectRoot:root,workId:'cover-test',accept:true,writes:[{relativePath:'works/cover-test/source/source-material.md',content:updatedSource}]});
    const updatedArtifact=updated.artifacts.find(a=>a.id===source.id)!;
    const updatedRevision=updatedArtifact.revisions.find(r=>r.id===updatedArtifact.currentRevisionId)!;
    const currentReference={artifactId:source.id,revisionId:updatedRevision.id,checksum:updatedRevision.checksum,content:updatedSource};
    await createGenerateCoverTool(root,{activeWorkId:'cover-test'}).execute('updated-source',{title:'Fixture',coverPrompt:'Use a quieter composition.'});
    const currentRequest=JSON.parse(requests.at(-1)!.prompt.split('```json\n').at(-1)!.split('\n```')[0]!);
    expect(currentRequest.storyReference).toEqual({title:'Fixture',synopsis:'',sellingPoints:[],sources:[currentReference]});
    await expect(generateShortFictionCover({projectRoot:root,workId:'cover-test',title:'Fixture',outputDir:'works/other/source'})).rejects.toMatchObject({code:'COVER_WORK_MISMATCH'});
    await expect(generateShortFictionCover({projectRoot:root,title:'Fixture',outputDir:'works/../source'})).rejects.toMatchObject({code:'COVER_OUTPUT_INVALID'});
    const sales={title:'Fixture',intro:'A tailor prepares a community performance.',sellingPoints:['A repaired costume brings old friends together.'],coverPrompt:'A tailor holding an embroidered costume.'};
    await syncWorkSourceArtifacts({projectRoot:root,workId:'cover-test',accept:true,writes:[{relativePath:'works/cover-test/source/final/sales-package.json',content:JSON.stringify(sales)}]});
    const authorRequest='Use the current story and add the subtitle "Together again" below the title.';
    const grounded=await withExecutionEvidence(()=>{},()=>createGenerateCoverTool(root,{activeWorkId:'cover-test'}).execute('grounded',{title:'Fixture'}),undefined,undefined,authorRequest);
    expect(grounded.details).toMatchObject({coverImagePath:'works/cover-test/source/final/cover.png'});
    const renderingInput=JSON.parse(requests.at(-1)!.prompt.split('```json\n').at(-1)!.split('\n```')[0]!);
    const expectedMethod=await resolveWorkerMethod({projectRoot:root},'inkos-story-cover');
    const {renderingMethod,...artRequest}=renderingInput;
    const illustration=expectedMethod.resources.filter(r=>r.path==='references/illustration.md');
    expect(illustration.length).toBeGreaterThan(0);
    expect(renderingMethod).toEqual({id:expectedMethod.skill.id,status:'applied',references:illustration.map(r=>({path:r.path,body:r.body}))});
    expect(artRequest).toEqual({version:1,authorRequest,printedTitle:'Fixture',visualBrief:sales.coverPrompt,storyReference:{title:sales.title,synopsis:sales.intro,sellingPoints:sales.sellingPoints}});
    expect(await readFile(join(base,'final/cover-request.md'),'utf8')).toBe(requests.at(-1)!.prompt+'\n');
    expect(await readFile(join(base,'final/sales-package.json'),'utf8')).toBe(JSON.stringify(sales));
    const {RequestDeliveryLedger}=await import('../agent/request-delivery.js');
    const {resolveOperationEvidence}=await import('../harness/operation-receipts.js');
    const request='Generate a new cover.';
    const ledger=new RequestDeliveryLedger(request);
    ledger.initialize({generateCoverQuote:request,coverQuote:request,reviewQuote:null,exportQuote:null});
    const existing=grounded.details as {coverArtifactId:string;coverRevisionId:string};
    await ledger.bind(root,{steps:[{id:'generate_cover',targets:[{workId:'cover-test',artifactId:existing.coverArtifactId}]}]});
    await ledger.record(root,[{operation:'export',sources:[{workId:'cover-test',artifactId:existing.coverArtifactId,revisionId:existing.coverRevisionId}]}]);
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const fresh=await createGenerateCoverTool(root,{activeWorkId:'cover-test'}).execute('fresh',{title:'Fixture',intro:'New synopsis',sellingPoints:['New pitch'],coverPrompt:'Move the title up.',newComposition:true});
    expect(requests.at(-1)!.route).toBe('/v1/images/generations');
    const freshRequest = JSON.parse(requests.at(-1)!.prompt.split('```json\n').at(-1)!.split('\n```')[0]!);
    expect(freshRequest).toMatchObject({visualBrief:sales.coverPrompt,drawingDirection:'Move the title up.'});
    expect(await readFile(join(base,'final/cover-prompt.md'),'utf8')).toBe(sales.coverPrompt+'\n');
    expect(await readFile(join(base,'final/cover-request.md'),'utf8')).toBe(requests.at(-1)!.prompt+'\n');
    const measured=fresh.content.filter(b=>b.type==='text').map(b=>b.text).find(t=>t.startsWith('{'));
    expect(JSON.parse(measured!)).toMatchObject({pixelWidth:1,pixelHeight:1,kind:'artifact_image_read'});
    const evidence=await resolveOperationEvidence(root,fresh.details,[]);
    await ledger.record(root,evidence.operationReceipts);
    await ledger.validate(root);
    const packagePath='works/cover-test/source/final/sales-package.json';
    await syncWorkSourceArtifacts({projectRoot:root,workId:'cover-test',accept:true,writes:[{relativePath:packagePath,content:JSON.stringify({...sales,coverPrompt:'A newly approved lighting direction.'})}]});
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    expect(requests).toHaveLength(5);
    const library = await syncWorkSourceArtifacts({projectRoot:root, workId:'cover-test', accept:true, writes:[
      {relativePath:'works/cover-test/source/samples/first.png',content:priorPng},
      {relativePath:'works/cover-test/source/samples/second.png',content:png},
    ]});
    const styleReferences = ['first','second'].map(name=>{
      const artifact = library.artifacts.find(a=>a.revisions.some(r=>r.path==='source/samples/'+name+'.png'))!;
      return {workId:library.id,artifactId:artifact.id,revisionId:artifact.currentRevisionId!};
    });
    await syncWorkSourceArtifacts({projectRoot:root,workId:library.id,accept:true,writes:[
      {relativePath:'works/cover-test/source/samples/first.png',content:png},
    ]});
    const illustratedResult=await createGenerateCoverTool(root,{activeWorkId:library.id}).execute('illustrate',{title:'Fixture',newComposition:true,styleReferences});
    const illustrated=requests.at(-1)!;
    expect(illustrated.route).toBe('/v1/images/edits');
    expect(illustrated.styleImages).toEqual([priorPng,png]);
    const savedPng=await readFile(join(base,'final/cover.png'));
    expect((await sharp(savedPng).metadata()).format).toBe('png');
    expect(await sharp(savedPng).raw().toBuffer()).toEqual(await sharp(webp).raw().toBuffer());
    expect(illustratedResult.details).toMatchObject({thumbnail:{width:225,height:300},pixelWidth:240,pixelHeight:320});
    const imageBlocks=illustratedResult.content.filter(block=>block.type==='image');
    expect(await sharp(Buffer.from(imageBlocks[0]!.data,'base64')).metadata()).toMatchObject({width:225,height:300,format:'png'});
    expect(Buffer.from(imageBlocks[1]!.data,'base64')).toEqual(savedPng);
    const brief=JSON.parse(illustrated.prompt.split('```json\n')[1]!.split('\n```')[0]!);
    expect(brief.styleReferences).toMatchObject(styleReferences);
    const narrative='The lights go down.\nMira threads the blue sash through the buckle.\nThe curtain rises.\n';
    const story=await syncWorkSourceArtifacts({projectRoot:root,workId:library.id,accept:true,writes:[{
      relativePath:'works/cover-test/source/final/Glen.md',content:narrative}]});
    const page=story.artifacts.find(a=>a.revisions.some(r=>r.path==='source/final/Glen.md'))!;
    const passage={artifactId:page.id,revisionId:page.currentRevisionId!,startLine:2,endLine:2};
    const tool=createGenerateCoverTool(root,{activeWorkId:library.id});
    const quotedTool = createGenerateCoverTool(root, {activeWorkId: library.id,
      requiredStorySourceQuote: () => "Use registered lines from this scene for the illustration."});
    const callsBeforeSelection = requests.length;
    await expect(quotedTool.execute('without-sources', {title: 'Fixture', newComposition: true}))
      .rejects.toMatchObject({code: 'COVER_STORY_SOURCE_REQUIRED'});
    expect(requests).toHaveLength(callsBeforeSelection);
    const replacement = 'A stage curtain opens onto a costume on a wooden chair.';
    const selected=await quotedTool.execute('excerpt',{title:'Fixture',storyExcerpts:[passage],visualBriefMode:'replace',coverPrompt:replacement});
    expect(selected.details).toMatchObject({storyExcerpts:[{...passage,checksum:page.revisions[0]!.checksum}]});
    const excerptReceipt=await resolveOperationEvidence(root,selected.details,[]);
    expect(excerptReceipt.operationReceipts[0]!.sources).toContainEqual({workId:library.id,artifactId:page.id,revisionId:page.currentRevisionId});
    const requestOf=()=>JSON.parse(requests.at(-1)!.prompt.split('```json\n').at(-1)!.split('\n```')[0]!);
    expect(requestOf().visualBrief).toBe(replacement);
    expect(requestOf().drawingDirection).toBeUndefined();
    expect(requestOf().storyReference).toMatchObject({scope:"selected_passages",title:"Fixture"});
    expect(requestOf().storyReference).not.toHaveProperty("sellingPoints");
    expect(requestOf().storyReference).not.toHaveProperty("synopsis");
    expect(requestOf().storyReference.sources).toEqual([{...passage,checksum:page.revisions[0]!.checksum,content:'Mira threads the blue sash through the buckle.\n'}]);
    await quotedTool.execute('carry',{title:'Fixture'});
    expect(requestOf().storyReference.sources[0]).toMatchObject(passage);
    await syncWorkSourceArtifacts({projectRoot:root,workId:library.id,accept:true,writes:[{
      relativePath:'works/cover-test/source/final/Glen.md',content:'The stage is empty.\n'}]});
    const retainedPaths = ['final/cover.png','final/cover-prompt.md','final/cover-request.md'];
    const beforeFailure = await Promise.all(retainedPaths.map(path=>readFile(join(base,path))));
    const manifestBeforeFailure = await loadWorkManifest(root,library.id);
    rejectRender = true;
    await expect(tool.execute('failed-render',{title:'Fixture',newComposition:true,coverPrompt:'A different edition.'}))
      .rejects.toMatchObject({code:'IMAGE_PROVIDER_HTTP_ERROR'});
    expect(await Promise.all(retainedPaths.map(path=>readFile(join(base,path))))).toEqual(beforeFailure);
    expect(await loadWorkManifest(root,library.id)).toEqual(manifestBeforeFailure);
    rejectRender = false;
    returnedImages=2;
    await expect(tool.execute('ambiguous-render',{title:'Fixture',newComposition:true}))
      .rejects.toMatchObject({code:'IMAGE_PROVIDER_RESULT_COUNT',expectedCount:1,resultCount:2});
    expect(await Promise.all(retainedPaths.map(path=>readFile(join(base,path))))).toEqual(beforeFailure);
    expect(await loadWorkManifest(root,library.id)).toEqual(manifestBeforeFailure);
    returnedImages=1;
    const callsBeforeStale=requests.length;
    await expect(tool.execute('stale-excerpt',{title:'Fixture'})).rejects.toMatchObject({code:'COVER_STORY_SOURCE_CHANGED'});
    expect(requests.length).toBe(callsBeforeStale);
    await expect(quotedTool.execute('clear-required', {title: 'Fixture', storyExcerpts: []}))
      .rejects.toMatchObject({code: 'COVER_STORY_SOURCE_REQUIRED'});
    await tool.execute('clear',{title:'Fixture',storyExcerpts:[]});
    expect(requestOf().storyReference.sources).toBeUndefined();

  } finally {vi.unstubAllEnvs();server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('revises selected Markdown lines with registered source material while preserving surrounding bytes and prior revisions',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-scoped-revision-'));let calls=0;
 const requests:Array<{messages:Array<{role:string,content:string}>}>=[];
 const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));calls++;
  const args={range_0_content:'Changed action.\nLast scene remains.\n'};res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.write(`data: ${JSON.stringify({id:'edit',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'edit-call',type:'function',function:{name:'submit_artifact_revision',arguments:JSON.stringify(args)}}]},finish_reason:null}]})}\n\n`);
  res.end(`data: ${JSON.stringify({id:'edit',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  await saveWorkManifest(root,createWorkManifest({id:'script',title:'Script',profileId:'script',language:'en'}));
  await mkdir(join(root,'works/script/source'),{recursive:true});
  const source='First scene: "Keep this."\r\n\r\nOld action.\nLast scene remains.\n';
  const material='The witness waited for the neighbour. The neighbour arrived after the shop closed.';
  const before=await syncWorkSourceArtifacts({projectRoot:root,workId:'script',accept:true,writes:[{relativePath:'works/script/source/script.md',content:source},{relativePath:'works/script/source/source-material.md',content:material}]});
  const artifact=before.artifacts.find(a=>a.revisions[0].path==='source/script.md')!;
  const reference=before.artifacts.find(a=>a.revisions[0].path==='source/source-material.md')!;
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:true,temperature:0,thinkingBudget:0});
  const tool=createArtifactMethodTools(new PipelineRunner({client,model:'fixture',projectRoot:root}),root,'script')[1];
  await expect(tool.execute('invalid',{artifactId:artifact.id,instruction:'Change action',editRanges:[{startLine:3,endLine:8}]})).rejects.toMatchObject({code:'ARTIFACT_EDIT_RANGE_INVALID'});
  expect(calls).toBe(0);
  const page = (await createReadTool(root,{workId:'script'}).execute('read',{artifactId:artifact.id,startLine:3})).details as {startLine:number;endLine:number;totalLines:number};
  expect(page).toMatchObject({startLine:3,endLine:4,totalLines:4});
  const changed = await tool.execute('edit',{artifactId:artifact.id,instruction:'Change action only',editRanges:[{startLine:page.startLine,endLine:page.endLine}]});
  const request=JSON.parse(requests[0]!.messages.find(message=>message.role==='user')!.content);
  expect(request.references).toEqual([{sourceId:reference.id,content:material}]);
  expect(await readFile(join(root,'works/script/source/script.md'),'utf8')).toBe('First scene: "Keep this."\r\n\r\nChanged action.\nLast scene remains.\n');
  expect(await readFile(join(root,'works/script',artifact.revisions[0].snapshotPath!),'utf8')).toBe(source);
  expect((await loadWorkManifest(root,'script')).artifacts.find(a=>a.id===artifact.id)!.revisions).toHaveLength(2);
  const facts=actionResultFacts(changed.details);
  const after=await loadWorkManifest(root,'script');
  expect(after.artifacts.find(a=>a.id===reference.id)).toEqual(reference);
  expect(facts.revisionId).toBe(after.artifacts.find(a=>a.id===artifact.id)!.currentRevisionId);
  const region=facts.changedRegion as {before:{startLine:number;lineCount:number;content:string;truncated:boolean};after:{startLine:number;lineCount:number;content:string;truncated:boolean}};
  expect(region.before.truncated || region.after.truncated).toBe(false);
  const originalLines=splitSourceLines(source);
  expect(region.before.content).toBe(originalLines.slice(region.before.startLine-1,region.before.startLine-1+region.before.lineCount).join(''));
  const reconstructed=originalLines.slice(0,region.before.startLine-1).join('')+region.after.content+originalLines.slice(region.before.startLine-1+region.before.lineCount).join('');
  expect(reconstructed).toBe(await readFile(join(root,'works/script/source/script.md'),'utf8'));
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('commits a scoped camera edit with its numbered prompt and retained asset metadata',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-storyboard-edit-'));
  const request='Change the angle in shot 2 and add a lit sign.';
  let rejectPrompt=false,protectedPrompt=false;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString()),tool=body.tools[0].function;
    const name=tool.name;
    const args=name==='locate_storyboard_prompt_changes'
      ? protectedPrompt ? {disposition:'protected_conflict',selections:[],reason:'The request protects the prompt.'} : {disposition:'update',selections:[{shotId:'shot-002',text:'high-angle',placement:'replace',authorQuote:'shot 2'},{shotId:'shot-002',text:'Jo leaving',placement:'insert_after',authorQuote:'add a lit sign'}],reason:'The second prompt specifies the former angle.'}
      : 'range_0_content' in tool.parameters.properties ? {range_0_content:protectedPrompt?'Low wide shot of Jo leaving.\n':'Eye-level wide shot of Jo leaving beneath a lit sign.\n'}
      : {selection_0_text:'eye-level',selection_1_text:' beneath a lit sign'};
    if(rejectPrompt&&'selection_0_text' in args){
      res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'invalid_request_error',message:'fixture rejected'}}));return;
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',
      message:{tool_calls:[{id:'response',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const wid='closing',base=join(root,'works',wid,'source');
    await mkdir(base,{recursive:true});
    await saveWorkManifest(root,createWorkManifest({id:wid,title:'Closing',profileId:'storyboard',language:'en'}));
    const board='## Shot 1\nJo waits.\n## Shot 2\nHigh-angle wide shot of Jo leaving.\n';
    const prompts='1. Jo waits by a cool window.\n2. The high-angle wide view of Jo leaving.\n';
    const assets={version:1,kind:'storyboard_assets',projectId:wid,title:'Closing',assets:[
      {shotId:'shot-001',prompt:'Jo waits by a cool window.',variants:[],sourceRefs:[],status:'prompt_ready'},
      {shotId:'shot-002',prompt:'The high-angle wide view of Jo leaving.',variants:[{id:'v1',path:'assets/jo.png',status:'selected'}],selectedPath:'assets/jo.png',status:'selected',sourceRefs:['jo']},
    ]};
    const texts={'storyboard.md':board,'image-prompts.md':prompts,'assets.json':JSON.stringify(assets,null,2)+'\n'};
    const registered=await syncWorkSourceArtifacts({projectRoot:root,workId:wid,accept:true,writes:Object.entries(texts).map(([file,content])=>({relativePath:'works/'+wid+'/source/'+file,content}))});
    const id=(file:string)=>registered.artifacts.find(a=>a.revisions.some(r=>r.path==='source/'+file))!;
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const pipeline=new PipelineRunner({projectRoot:root,model:'fixture',client});
    const revise=()=>createArtifactMethodTools(pipeline,root,wid)[1]!.execute('change',{artifactId:id('storyboard.md').id,instruction:request,editRanges:[{startLine:4,endLine:4}]});
    rejectPrompt=true;await expect(revise()).rejects.toThrow();
    expect((await loadWorkManifest(root,wid)).artifacts).toEqual(registered.artifacts);
    for(const [name,content] of Object.entries(texts))expect(await readFile(join(base,name),'utf8')).toBe(content);
    rejectPrompt=false;const r=await revise();expect(r.details).toMatchObject({storyboardPrompts:{changedShotIds:['shot-002'],indexedShotIds:['shot-002']}});
    expect(await readFile(join(base,'storyboard.md'),'utf8')).toBe(board.replace('High-angle wide shot of Jo leaving.','Eye-level wide shot of Jo leaving beneath a lit sign.'));
    expect(await readFile(join(base,'image-prompts.md'),'utf8')).toBe(prompts.replace('high-angle wide view of Jo leaving.','eye-level wide view of Jo leaving beneath a lit sign.'));
    const tracked=JSON.parse(await readFile(join(base,'assets.json'),'utf8'));
    expect(tracked).toEqual({...assets,assets:[assets.assets[0],{...assets.assets[1],prompt:'The eye-level wide view of Jo leaving beneath a lit sign.'}]});
    const updated=await loadWorkManifest(root,wid),prompt=id('image-prompts.md');
    const current=updated.artifacts.find(a=>a.id===prompt.id)!;
    await createAdoptWorkRevisionTool(root,wid).execute('restore-prompt',{artifactId:prompt.id,revisionId:prompt.currentRevisionId!,expectedCurrentRevisionId:current.currentRevisionId!});
    expect(JSON.parse(await readFile(join(base,'assets.json'),'utf8'))).toEqual(assets);
    protectedPrompt=true;
    const protectedResult=await createArtifactMethodTools(pipeline,root,wid)[1]!.execute('protect',{artifactId:id('storyboard.md').id,instruction:'Lower shot 2. Keep all existing prompt text.',editRanges:[{startLine:4,endLine:4}]});
    expect(actionResultFacts(protectedResult.details)).toMatchObject({storyboardPrompts:{status:'degraded',missingStages:['image_prompt_alignment'],changedShotIds:[]}});
    expect(await readFile(join(base,'image-prompts.md'),'utf8')).toBe(prompts);
    expect(JSON.parse(await readFile(join(base,'assets.json'),'utf8'))).toEqual(assets);
    const raw=createReplaceWorkArtifactTool(root,wid);
    await expect(raw.execute('extra-prompt',{artifactId:prompt.id,content:prompts+'3. Jo exits.\n'})).rejects.toMatchObject({code:'STORYBOARD_PROMPT_LAYOUT_INVALID'});
    const third={shotId:'shot-003',prompt:'Jo exits.',sourceRefs:[],variants:[],status:'prompt_ready'};
    const expanded={...assets,assets:[...assets.assets,third]};
    await raw.execute('add-shot',{artifactId:id('assets.json').id,content:JSON.stringify(expanded)});
    expect(await readFile(join(base,'image-prompts.md'),'utf8')).toBe(prompts+'3. Jo exits.\n');
    expect(JSON.parse(await readFile(join(base,'assets.json'),'utf8'))).toEqual(expanded);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);
