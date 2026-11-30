import {it,expect} from 'vitest';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {createWorkManifest,saveWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {createLLMClient} from '../llm/provider.js';
import {appendTranscriptEvents} from '../interaction/session-transcript.js';
import {recoverInterruptedActionResults} from '../agent/interrupted-request.js';
import {RequestDeliveryLedger} from '../agent/request-delivery.js';
import {PipelineRunner} from '../pipeline/runner.js';
import {runAgentSession,evictAgentCache} from '../agent/agent-session.js';
import {deriveBookSessionFromTranscript,restoreAgentMessagesFromTranscript} from '../interaction/session-transcript-restore.js';

it('recovers a committed artifact operation after a final-model failure, preserves its UI receipt and rejects a stale source on retry',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-interrupted-action-'));
 await saveWorkManifest(root,createWorkManifest({id:'work',title:'Gallery',profileId:'script',language:'en'}));
 await mkdir(join(root,'works/work/source'),{recursive:true});
 const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'work',accept:true,writes:[{relativePath:'works/work/source/script.md',content:'Nora closes the gallery.\n'}]});
 const artifactId=work.artifacts[0]!.id,request='Export the current script.';
 let phase:'fail'|'resume'|'blocked'='fail',mainCalls=0,exportCalls=0;
 const recoveredExportSources:Array<{workId:string;artifactId:string;revisionId:string}>=[];
 const publishedReceipts:Array<{count:number;hasAssistantOwner:boolean}>=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());
  if(phase==='resume'){
   for(const message of body.messages){
    if((message.role==='system'||message.role==='developer') && typeof message.content==='string'){
     for(const line of message.content.split('\n').filter((s:string)=>s.startsWith('{') && s.endsWith('}'))){
      const recovered=JSON.parse(line).recoveredOperations;
      for(const operation of recovered??[])for(const receipt of operation.receipts??[]){
       if(receipt.operation==='export')recoveredExportSources.push(...receipt.sources);
      }
     }
    }
   }
  }
  let reply:{name:string;args:unknown};
  if(body.tools[0].function.name==='submit_requested_operations')reply={name:'submit_requested_operations',args:{editSubjects:[],currentReviewSubjects:[],coverStorySourceQuote:'',playableExportQuote:'',packageQuote:'',generateCoverQuote:'',coverQuote:'',sourceBindingQuote:'',sourceUseQuote:'',preDraftReviewQuote:'',contentReviewQuote:'',exportQuote:request}};
  else if(phase==='fail'){
   const call=mainCalls++;
   if(call===0)reply={name:'bind_delivery_sources',args:{steps:[{id:'export',targets:[{workId:'work',artifactId}]}]}};
   else if(call===1)reply={name:'workspace__export_work',args:{artifactId}};
   else{res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Fixture final response unavailable'}}));return;}
  }else{
   reply={name:'finish_turn',args:{status:phase!=='blocked'&&mainCalls++===0?'delivered':'blocked',message:'Fixture completion.'}};
  }
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:'call-'+phase+'-'+mainCalls,type:'function',function:{name:reply.name,arguments:JSON.stringify(reply.args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
 const observe=(sessionId:string)=>(event:any)=>{if(event.type==='tool_execution_end'&&event.toolName==='workspace__export_work'&&!event.isError){exportCalls++;
  const events=readFileSync(join(root,'.inkos/sessions',sessionId+'.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const results=events.filter(e=>e.type==='message'&&e.role==='toolResult'&&e.message.toolCallId===event.toolCallId&&e.message.toolName===event.toolName);
  publishedReceipts.push({count:results.length,hasAssistantOwner:results.every(r=>events.some(e=>e.uuid===r.sourceToolAssistantUuid&&e.role==='assistant'&&e.message.content.some((c:any)=>c.type==='toolCall'&&c.id===event.toolCallId)))});
 }};
 const config={projectRoot:root,sessionId:'resume-export',sessionKind:'work' as const,workId:'work',bookId:null,profileId:'script',language:'en',attachments:[{id:'note',filename:'note.txt',mimeType:'text/plain',size:5,text:'Nora.'}],model:client._piModel!,apiKey:'fixture',stream:false,pipeline:new PipelineRunner({projectRoot:root,client,model:'fixture'}),onEvent:observe('resume-export')};
 try{
  const failed=await runAgentSession(config,request);expect(failed.errorMessage).toBeDefined();evictAgentCache(config.sessionId);
  expect(publishedReceipts[0]).toEqual({count:1,hasAssistantOwner:true});
  const durableEvents=readFileSync(join(root,'.inkos/sessions/resume-export.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(durableEvents.filter(e=>e.type==='message'&&e.role==='toolResult'&&e.message.toolName==='workspace__export_work')).toHaveLength(1);
  const visible=await deriveBookSessionFromTranscript(root,config.sessionId);
  expect(visible?.messages.flatMap(message=>message.toolExecutions??[])).toEqual(expect.arrayContaining([expect.objectContaining({tool:'export_work',status:'completed'})]));
  const restored=await restoreAgentMessagesFromTranscript(root,config.sessionId,'work');
  const exportResult=restored.find((message:any)=>message.role==='toolResult'&&message.toolName==='workspace__export_work') as any;
  expect(exportResult?.details.hostExecution.status).toBe('success');
  const exportPath=join(root,'works/work',exportResult.details.path);
  const digest=()=>readFile(exportPath).then(bytes=>createHash('sha256').update(bytes).digest('hex'));
  const before=await digest();phase='blocked';mainCalls=0;
  expect((await runAgentSession({...config,recoverIncompleteRequest:true},request)).completion?.status).toBe('blocked');
  evictAgentCache(config.sessionId);phase='resume';mainCalls=0;
  const completed=await runAgentSession({...config,recoverIncompleteRequest:true},request);
  expect(completed.completion?.status).toBe('delivered');expect(exportCalls).toBe(1);expect(await digest()).toBe(before);

  const staleConfig={...config,sessionId:'stale-export',onEvent:observe('stale-export')};phase='fail';mainCalls=0;
  expect((await runAgentSession(staleConfig,request)).errorMessage).toBeDefined();evictAgentCache(staleConfig.sessionId);
  await syncWorkSourceArtifacts({projectRoot:root,workId:'work',accept:true,writes:[{relativePath:'works/work/source/script.md',content:'Nora reopens the gallery.\n'}]});
  phase='resume';mainCalls=0;
  const stale=await runAgentSession({...staleConfig,recoverIncompleteRequest:true},request);
  expect(stale.completion?.status).toBe('blocked');expect(exportCalls).toBe(2);
  expect(recoveredExportSources).toContainEqual(expect.objectContaining({workId:'work',artifactId,revisionId:work.artifacts[0]!.currentRevisionId}));
  expect(stale.messages.some((message:any)=>message.role==='toolResult'&&message.toolName==='finish_turn'&&message.isError)).toBe(true);
 }finally{evictAgentCache(config.sessionId);evictAgentCache('stale-export');server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},30000);


it('credits a surviving edit without replaying a multi-output action whose companion has changed', async () => {
  const root = await mkdtemp(join(tmpdir(),'inkos-surviving-write-'));
  const id = 'play', sessionId = 'opening', request = 'Revise the opening scene.';
  try {
    await saveWorkManifest(root,createWorkManifest({id,title:'Crossing',profileId:'script',language:'en'}));
    await mkdir(join(root,'works',id,'source'),{recursive:true});
    const write = (file:string,content:string) => ({relativePath:`works/${id}/source/${file}`,content});
    const commit = (...writes:ReturnType<typeof write>[]) => syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes});
    const before = await commit(write('script.md','A ferry arrives.'),write('scene-notes.md','Night.'));
    const change = await commit(write('script.md','A ferry departs.'),write('scene-notes.md','At dawn.'));
    const refs = change.artifacts.map(a=>({workId:id,artifactId:a.id,revisionId:a.currentRevisionId!,
      path:a.revisions.find(r=>r.id===a.currentRevisionId)!.path}));
    const scene = refs.find(ref=>ref.path==='source/script.md')!;
    const notes = refs.find(ref=>ref.path==='source/scene-notes.md')!;
    const original = before.artifacts.find(a=>a.id===scene.artifactId)!;
    const base = {version:1 as const,sessionId,requestId:'request',timestamp:100,sessionKind:'work' as const};
    const call = {id:'patch',name:'workspace__revise_work_artifact',type:'toolCall',arguments:{}};
    const {sessionKind,...messageBase}=base;
    await appendTranscriptEvents(root,sessionId,()=>[
      {...base,type:'request_started',seq:1,input:request},
      {...messageBase,type:'message',seq:2,uuid:'authoring',parentUuid:null,role:'assistant',message:{role:'assistant',content:[call]}},
      {...messageBase,type:'message',seq:3,uuid:'receipt',parentUuid:'authoring',sourceToolAssistantUuid:'authoring',role:'toolResult',
        message:{role:'toolResult',toolName:call.name,toolCallId:call.id,isError:false,content:[],details:{
          hostExecution:{risk:'recoverable-write',status:'success',artifacts:refs},
        }}},
    ]);
    await commit(write('scene-notes.md','Cloudy at dawn.'));
    const ledger=new RequestDeliveryLedger(request);
    ledger.initialize({requestedEdits:[{workId:id,artifactId:scene.artifactId,baselineRevisionId:original.currentRevisionId!,quote:request}],reviewQuote:null,exportQuote:null});
    const saved=ledger.snapshot();
    const recover=async()=>{
      const restored=new RequestDeliveryLedger(request,saved);
      const evidence=await recoverInterruptedActionResults(root,sessionId,request,sessionKind);
      expect(evidence.completed).toEqual([]);
      for(const partial of evidence.partial)await restored.record(root,[],partial.current);
      return {restored,evidence};
    };
    const first=await recover();
    expect(first.evidence.partial).toEqual([{toolName:call.name,current:[scene],missing:[{reference:notes,code:'RECOVERY_OUTPUT_SUPERSEDED'}]}]);
    await first.restored.validate(root);
    expect(first.restored.snapshot().receipts).toEqual([]);
    expect((await recoverInterruptedActionResults(root,sessionId,'Review the current draft.',sessionKind)).partial).toEqual([]);
    await commit(write('script.md','The ferry is gone.'));
    const next=await recover();
    expect(next.evidence.partial[0]!.current).toEqual([]);
    await expect(next.restored.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
  } finally {await rm(root,{recursive:true,force:true});}
});
