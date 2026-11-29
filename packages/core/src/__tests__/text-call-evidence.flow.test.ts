import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {expect,it} from 'vitest';
import {chatCompletion,createLLMClient} from '../llm/provider.js';
import {runWithAgentTrajectory} from '../llm/agent-trajectory.js';
import {withExecutionEvidence} from '../harness/execution-evidence.js';

it('joins text-generation timings, upstream retries and reported tokens to the same author request',async()=>{
  const submitted:Array<{stream:boolean;roles:string[];sha256:string}>=[],events:Array<{type:string;payload:Record<string,unknown>}>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const wire=Buffer.concat(chunks);
    const body=JSON.parse(wire.toString());
    submitted.push({sha256:createHash('sha256').update(wire).digest('hex'),stream:body.stream,roles:body.messages.map((m:{role:string})=>m.role)});
    if(submitted.length===1){res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Temporarily unavailable'}}));return;}
    if(submitted.length===2){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'System role is not supported'}}));return;}
    if(submitted.length===4){res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Bad gateway'}}));return;}
    if(body.stream){
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const partial=submitted.length===6;
      res.end('data: '+JSON.stringify({choices:[{delta:{content:partial?'Draft':'Done'},finish_reason:partial?null:'stop'}]})+'\n\n'+(partial?'':'data: [DONE]\n\n'));return;
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'Done'}}],usage:{prompt_tokens:20,prompt_tokens_details:{cached_tokens:7},completion_tokens:3,total_tokens:23}}));
  });
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const baseUrl='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1';
    const deltas:string[]=[];
    const submit=(stream:boolean)=>withExecutionEvidence((type,payload)=>events.push({type,payload}),()=>
      runWithAgentTrajectory({conversationId:'conversation',runId:'run',agentRole:'subagent'},()=>
        chatCompletion(createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl,
          apiFormat:'chat',stream,thinkingBudget:0}),'fixture',[{role:'system',content:'Write dialogue.'},{role:'user',content:'Finish the scene.'}],stream?{onTextDelta:d=>deltas.push(d)}:undefined)));
    expect((await submit(false)).usage).toEqual({promptTokens:20,completionTokens:3,totalTokens:23});
    expect((await submit(true)).content).toBe('Done');
    await expect(submit(true)).rejects.toMatchObject({code:'LLM_STREAM_INTERRUPTED'});
    expect(deltas).toEqual(['Done','Draft']);
    const rows=(type:string)=>events.filter(e=>e.type===type).map(e=>e.payload);
    const starts=rows('model-call-started'),ends=rows('model-call-completed'),attempts=rows('model-attempt-completed');
    expect(starts).toHaveLength(3);expect(starts.map(s=>s.modelCallId)).toEqual(ends.map(s=>s.modelCallId));
    expect(starts[0]).toMatchObject({trace:{conversationId:'conversation',modelCallId:starts[0]!.modelCallId}});
    expect(new Set(starts.map(s=>s.modelCallId)).size).toBe(3);
    expect(ends.map(e=>[e.status,e.attempts])).toEqual([['done',2],['done',2],['error',1]]);
    expect(attempts).toMatchObject([
      {modelCallId:starts[0]!.modelCallId,clientAttempt:1,status:'error',httpStatus:503,reportedUsage:{}},
      {modelCallId:starts[0]!.modelCallId,clientAttempt:2,status:'done',responseStatus:200,reportedUsage:{inputIncludingCache:20,cacheRead:7,output:3}},
      {modelCallId:starts[1]!.modelCallId,clientAttempt:1,status:'error',httpStatus:502,reportedUsage:{}},
      {modelCallId:starts[1]!.modelCallId,clientAttempt:2,status:'done',responseStatus:200,reportedUsage:{}},
      {modelCallId:starts[2]!.modelCallId,clientAttempt:1,status:'error',responseStatus:200,reportedUsage:{}},
    ]);
    expect(rows('model-request-format-retry')).toEqual([{modelCallId:starts[0]!.modelCallId,clientAttempt:2,reason:'system_role_unsupported',httpStatus:400}]);
    expect(rows('text-model-request-prepared').map(e=>e.sha256)).toEqual(submitted.map(s=>s.sha256));
    expect(submitted.map(s=>s.roles)).toEqual([['system','user'],['system','user'],['user'],['system','user'],['system','user'],['system','user']]);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);
