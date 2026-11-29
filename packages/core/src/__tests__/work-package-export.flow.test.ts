import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import JSZip from 'jszip';
import sharp from 'sharp';
import {it,expect} from 'vitest';
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {createExportWorkPackageTool,createExportWorkTool} from '../harness/tools/work-artifacts.js';
import {executeExplicitCapabilityTool} from '../harness/explicit-action.js';
import {inspectPackageSources} from '../harness/package-sources.js';
import {RequestDeliveryLedger} from '../agent/request-delivery.js';
import {createTurnCompletionTool,TurnArtifactDeliveries} from '../agent/turn-completion.js';

it('packages exact manuscript, sales and image revisions, reuses identical exports and detects a changed component',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-package-export-'));
  try{
    await saveWorkManifest(root,createWorkManifest({id:'story',title:'The Key',profileId:'short-fiction',language:'en'}));
    await mkdir(join(root,'works/story/source'),{recursive:true});
    const inputs={
      'final/归途.md':Buffer.from('# The Key\n\nThe keeper returns a borrowed key.\n'),
      'final/sales-package.md':Buffer.from('# The Key\n\nA keeper must return a key before dawn.\n'),
      'final/cover.png':Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'),
    };
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'story',accept:true,writes:Object.entries(inputs).map(([path,content])=>({relativePath:'works/story/source/'+path,content}))});
    const sourceRefs=work.artifacts.map(a=>({artifactId:a.id,revisionId:a.currentRevisionId!}));
    const pending=await syncWorkSourceArtifacts({projectRoot:root,workId:'story',accept:false,writes:[{relativePath:'works/story/source/notes.md',content:'Unaccepted notes.'}]});
    const note=pending.artifacts.find(a=>a.revisions.some(r=>r.path==='source/notes.md'))!;
    await writeFile(join(root,'works/story/source/final/归途.md'),'Unregistered working text.');
    const exportPackage=(selected=sourceRefs)=>executeExplicitCapabilityTool({projectRoot:root,workId:'story',tool:createExportWorkPackageTool(root,'story'),parameters:{sourceRefs:selected},binding:{capabilityId:'workspace',actionId:'export_work_package',profileId:'short-fiction',risk:'recoverable-write'}});
    const result=await exportPackage(),data=result.data as {path:string;includedSources:Array<{artifactId:string;revisionId:string;entry:string;checksum:string;byteLength:number}>};
    expect(result.operationReceipts).toEqual([{operation:'export',output:expect.objectContaining({workId:'story',path:data.path}),sources:expect.arrayContaining(sourceRefs.map(source=>({...source,workId:'story',path:work.artifacts.find(a=>a.id===source.artifactId)!.revisions[0]!.path})))}]);
    const bytes=await readFile(join(root,'works/story',data.path)),zip=await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).sort()).toEqual([...Object.keys(inputs),'inkos-package.json'].sort());
    for(const [entry,expected]of Object.entries(inputs))expect(await zip.file(entry)!.async('nodebuffer')).toEqual(expected);
    const manifest=JSON.parse(await zip.file('inkos-package.json')!.async('string'));
    const mismatched=await JSZip.loadAsync(bytes);
    const member=manifest.sources[0]!.entry;
    mismatched.file(member,"A different edition");
    await expect(inspectPackageSources(await loadWorkManifest(root,'story'),await mismatched.generateAsync({type:"nodebuffer"}))).rejects.toMatchObject({
      code:"DELIVERY_ARCHIVE_INVALID",cause:{code:"PACKAGE_BYTES_MISMATCH",item:member},
    });
    expect(manifest).toMatchObject({version:1,workId:'story',title:'The Key',sources:data.includedSources});
    for(const source of manifest.sources){const content=await zip.file(source.entry)!.async('nodebuffer');expect(source.checksum).toBe('sha256:'+createHash('sha256').update(content).digest('hex'));expect(source.byteLength).toBe(content.length);}
    const deliveries=new TurnArtifactDeliveries();deliveries.observe(result);await deliveries.validate(root);
    const before=(await loadWorkManifest(root,'story')).artifacts.find(a=>a.revisions.some(r=>r.path===data.path))!;
    const repeatedExport=await exportPackage();
    expect(repeatedExport.artifacts).toEqual([]);
    expect(repeatedExport.operationReceipts).toEqual(result.operationReceipts);
    expect(await readFile(join(root,'works/story',data.path))).toEqual(bytes);
    const repeated=await loadWorkManifest(root,'story');expect(repeated.artifacts.find(a=>a.id===before.id)!.revisions).toEqual(before.revisions);
    expect(repeated.artifacts.find(a=>a.id===note.id)!.currentRevisionId).toBeNull();
    const request = 'Export the manuscript Markdown, sales Markdown and cover together in a ZIP.';
    const ledger = new RequestDeliveryLedger(request);
    ledger.initialize({reviewQuote:null,exportQuote:request});
    await ledger.bind(root,{steps:[{id:'export',targets:sourceRefs.map(({artifactId})=>({workId:'story',artifactId,version:'current'}))}]});
    await ledger.record(root,result.operationReceipts!);
    await ledger.validate(root);
    const snapshot = ledger.snapshot();
    const legacy = new RequestDeliveryLedger(request,{...snapshot,receipts:snapshot.receipts.map(({output,...old})=>old)});
    await legacy.validate(root);
    const markdown = work.artifacts.find(a=>a.revisions[0]!.path==='source/final/sales-package.md')!;
    const withJson = await syncWorkSourceArtifacts({projectRoot:root,workId:'story',accept:true,acceptPaths:['source/final/sales-package.json'],
      writes:[{relativePath:'works/story/source/final/sales-package.json',content:'{"title":"The Key"}'}]});
    const json = withJson.artifacts.find(a=>a.revisions[0]!.path==='source/final/sales-package.json')!;
    const continuation=new RequestDeliveryLedger(request,{...ledger.snapshot(),archiveContinuation:{
      source:{workId:'story',artifactId:before.id,revisionId:before.currentRevisionId!,path:data.path},
      mode:'same_members',quote:request,members:manifest.sources.map((member:{artifactId:string;path:string})=>({artifactId:member.artifactId,path:member.path})),
    }});
    const refresh = 'Refresh the sales copy and reissue the same reader edition.';
    const editionLedger = new RequestDeliveryLedger(refresh, {
      ...continuation.snapshot(), authorRequest:refresh,
      archiveContinuation:{...continuation.archiveContinuation!,quote:refresh},
      steps:[{id:'package',operation:'package',sourceQuote:refresh,targets:[{workId:'story',artifactId:markdown.id,version:'current'}]}],
      fieldScope:{workId:'story',artifactId:json.id,revisionId:json.currentRevisionId!,path:'source/final/sales-package.json',
        separateCoverBriefQuote:null,protectedFields:[],requiredSourceFields:[]}, receipts:[],
    });
    const salesRef={workId:'story',artifactId:markdown.id,revisionId:markdown.currentRevisionId!};
    const alternate = await syncWorkSourceArtifacts({projectRoot:root,workId:'story',accept:true,
      writes:[{relativePath:'works/story/source/final/cover.jpg',content:await sharp({create:{width:1,height:1,channels:3,background:'white'}}).jpeg().toBuffer()}]});
    const alternateArt=alternate.artifacts.find(a=>a.revisions[0]!.path==='source/final/cover.jpg')!;
    await editionLedger.record(root,[{operation:'package',sources:[salesRef,{workId:'story',artifactId:alternateArt.id,revisionId:alternateArt.currentRevisionId!}]}]);
    const shipped=work.artifacts.find(a=>a.revisions[0]!.path==='source/final/cover.png')!;
    await expect(editionLedger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const unbound=editionLedger.snapshot();
    const concept='Draft a distinct cover concept for the publisher and reissue the same files for comparison.';
    const alternative=new RequestDeliveryLedger(concept,{...unbound,authorRequest:concept,
      steps:unbound.steps.map(step=>({...step,sourceQuote:concept})),archiveContinuation:{...unbound.archiveContinuation!,quote:concept},
      fieldScope:{...unbound.fieldScope!,separateCoverBriefQuote:concept},receipts:[{operation:'package',sources:[salesRef]}]});
    await alternative.validate(root);
    await editionLedger.record(root,[{operation:'package',sources:[salesRef,{workId:'story',artifactId:shipped.id,revisionId:shipped.currentRevisionId!}]}]);
    await new RequestDeliveryLedger(refresh,editionLedger.snapshot()).validate(root);
    const replacementRefs=sourceRefs.map(ref=>ref.artifactId===markdown.id?{artifactId:json.id,revisionId:json.currentRevisionId!}:ref);
    await expect(continuation.requireArchiveSelection(root,'story',{sourceRefs:replacementRefs})).rejects.toMatchObject({
      code:'DELIVERY_ARCHIVE_MEMBERS_CHANGED',recovery:{action:'workspace__export_work_package',parameters:{sourceRefs:expect.arrayContaining(sourceRefs)}},
    });
    await continuation.requireArchiveSelection(root,'story',{sourceRefs});
    const changedFormat=new RequestDeliveryLedger(request,{...continuation.snapshot(),archiveContinuation:{
      ...continuation.archiveContinuation!,mode:'new_selection',
    }});
    await changedFormat.requireArchiveSelection(root,'story',{sourceRefs:replacementRefs});
    const wrong = await exportPackage(sourceRefs.map(ref=>ref.artifactId===markdown.id?{artifactId:json.id,revisionId:json.currentRevisionId!}:ref));
    await ledger.record(root,wrong.operationReceipts!);
    await expect(new RequestDeliveryLedger(request,ledger.snapshot()).validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await expect(legacy.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await ledger.record(root,(await exportPackage()).operationReceipts!);
    await ledger.validate(root);
    await legacy.validate(root);
    await syncWorkSourceArtifacts({projectRoot:root,workId:'story',accept:true,acceptPaths:['source/final/sales-package.md'],writes:[{relativePath:'works/story/source/final/sales-package.md',content:'# The Key\n\nAn updated synopsis.\n'}]});
    const changedWork=await loadWorkManifest(root,'story');
    const inspected=await inspectPackageSources(changedWork,bytes);
    expect(inspected.status).toBe('stale');
    expect(inspected.sources.filter(s=>s.revisionId!==s.currentRevisionId)).toEqual([
      {artifactId:markdown.id,path:'source/final/sales-package.md',revisionId:markdown.currentRevisionId,currentRevisionId:changedWork.artifacts.find(a=>a.id===markdown.id)!.currentRevisionId},
    ]);
    const subset=new RequestDeliveryLedger(request);
    subset.initialize({reviewQuote:null,exportQuote:request});
    await subset.bind(root,{steps:[{id:'export',targets:[{workId:'story',artifactId:sourceRefs.find(ref=>ref.artifactId!==markdown.id)!.artifactId,version:'current'}]}]});
    await subset.record(root,result.operationReceipts!);
    await expect(subset.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const partial = createTurnCompletionTool({state:()=>({activeActions:0,hasDelivery:true,deliveryFailed:true}),
      checkPartialExports:()=>subset.checkPartialExports(root),complete:()=>{}});
    const blocked={status:'blocked' as const,message:'The reviewer is unavailable.'};
    await expect(partial.execute('partial',blocked)).rejects.toMatchObject({code:'DELIVERY_ARCHIVE_REFRESH_REQUIRED',
      outdatedExports:[{recovery:{action:'workspace__export_work_package',parameters:{sourceRefs:expect.arrayContaining([
        {artifactId:markdown.id,revisionId:changedWork.artifacts.find(a=>a.id===markdown.id)!.currentRevisionId},
      ])}}}]});
    await expect(partial.execute('still-blocked',blocked)).resolves.toMatchObject({details:{status:'blocked',outdatedExports:[{changed:[{artifactId:markdown.id}]}]}});
    await expect(exportPackage()).rejects.toMatchObject({code:'ARTIFACT_REVISION_CONFLICT'});
    expect(await readFile(join(root,'works/story',data.path))).toEqual(bytes);
    await expect(deliveries.validate(root)).rejects.toMatchObject({code:'TURN_DELIVERY_STALE'});
    const refreshed=await exportPackage(sourceRefs.map(s=>({...s,revisionId:changedWork.artifacts.find(a=>a.id===s.artifactId)!.currentRevisionId!})));
    await subset.record(root,refreshed.operationReceipts!);
    await expect(subset.checkPartialExports(root)).resolves.toEqual([]);
    await subset.validate(root);
  }finally{await rm(root,{recursive:true,force:true});}
});

it('isolates an unreadable earlier archive from an explicitly new export and reports its missing manifest',async()=>{
  const {interpretArchiveContinuation,previousDeliveryArchive}=await import('../agent/archive-continuation.js');
  const {createLLMClient}=await import('../llm/provider.js');
  const root=await mkdtemp(join(tmpdir(),'inkos-archive-baseline-')),request='Export a new selection.';
  let mode:'new_selection'|'same_members'='new_selection';
  const server=createServer(async(req,res)=>{
    for await(const _chunk of req){ /* consume the request body */ }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{
      role:'assistant',tool_calls:[{id:'format',type:'function',function:{name:'select_archive_continuation',arguments:JSON.stringify({mode,quote:request})}}]
    }}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await saveWorkManifest(root,createWorkManifest({id:'studio',title:'Stage',profileId:'script',language:'en'}));
    await mkdir(join(root,'works/studio/source'),{recursive:true});
    const state=await syncWorkSourceArtifacts({projectRoot:root,workId:'studio',accept:true,writes:[{relativePath:'works/studio/source/exports/delivery.zip',content:'invalid archive'}]});
    const source=previousDeliveryArchive(state)!;
    const client=createLLMClient({configSource:'studio',model:'test',service:'custom',provider:'openai',apiKey:'test',stream:false,
      baseUrl:'http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1',apiFormat:'chat',thinkingBudget:0});
    expect(await interpretArchiveContinuation(root,client,source,request)).toMatchObject({mode:'new_selection',priorManifest:{
      status:'degraded',missingStages:['previous_archive_manifest'],code:'DELIVERY_ARCHIVE_INVALID'}});
    mode='same_members';
    await expect(interpretArchiveContinuation(root,client,source,request)).rejects.toMatchObject({code:'DELIVERY_ARCHIVE_BASELINE_UNAVAILABLE',cause:{code:'DELIVERY_ARCHIVE_INVALID'}});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
});


it('pins a repeated manuscript download even after the working export is replaced',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-repeat-manuscript-'));
 try{
  const id='drama';await saveWorkManifest(root,createWorkManifest({id,title:'Kitchen',profileId:'script',language:'en'}));
  await mkdir(join(root,'works',id,'source'),{recursive:true});
  const publish=(content:string)=>syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:[{relativePath:'works/drama/source/script.md',content}]});
  const first=await publish('Eve banks the fire.\n');const manuscript=first.artifacts.find(a=>a.kind==='script')!;
  const run=()=>executeExplicitCapabilityTool({projectRoot:root,workId:id,authorRequest:'Export the current scene.',
   binding:{capabilityId:'workspace',actionId:'export_work',profileId:'script',risk:'recoverable-write'},
   tool:createExportWorkTool(root,id),parameters:{artifactId:manuscript.id}});
  const original=await run(),repeat=await run();
  const output=original.operationReceipts![0]!.output!;
  expect(output).toMatchObject({workId:id,path:original.artifacts[0]!.path,revisionId:original.artifacts[0]!.revisionId});
  expect(repeat.artifacts).toEqual([]);expect(repeat.operationReceipts![0]!.output).toEqual(output);
  await publish('Eve lights the fire.\n');const changed=await run();
  expect(changed.operationReceipts![0]!.output!.revisionId).not.toBe(output.revisionId);
  const {readArtifactRevision}=await import('../harness/artifact-reader.js');
  expect((await readArtifactRevision({projectRoot:root,...output})).bytes.toString()).toBe('Eve banks the fire.\n');
 }finally{await rm(root,{recursive:true,force:true});}
});
