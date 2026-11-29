import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {Type} from '@sinclair/typebox';
import {expect,it} from 'vitest';
import {runWorkerAgentTool} from '../agent/worker-agent.js';
import {createLLMClient} from '../llm/provider.js';

it('only commits complete tool arguments across stream retries and buffered no-argument actions',async()=>{
  let mode:'clipped'|'recover'|'invalid-empty'|'absent'|'empty'='clipped';
  let attempts=0, committedNotes=0;
  const final={body:'The sign says "Closed".\nReturn at noon.'};
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const request=JSON.parse(Buffer.concat(chunks).toString()),name=request.tools[0].function.name;
    attempts++;
    if(!request.stream){
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{
        id:'read',type:'function',function:{name,arguments:mode==='empty'?'{}':mode==='absent'?undefined:'{"partial":'},
      }]}}]}));return;
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(mode==='absent'){
      res.end('data: '+JSON.stringify({choices:[{index:0,finish_reason:null,delta:{tool_calls:[{index:0,id:'empty',type:'function',function:{name}}]}}]})+'\n\n');
      return;
    }
    if(mode==='clipped'){
      res.write('data: '+JSON.stringify({choices:[{index:0,finish_reason:null,delta:{tool_calls:[{
        index:0,id:'note',type:'function',function:{name:'record_note',arguments:JSON.stringify({note:'Before the cutoff'})},
      }]}}]})+'\n\n');
    }
    const valid=mode==='recover' && attempts>1;
    const text=valid?JSON.stringify(final):'{"body":"The sign';
    const split=8;
    for(const [i,fragment] of [text.slice(0,split),text.slice(split)].entries()){
      const call={index:mode==='clipped'?1:0,...(i===0?{id:'edit',type:'function'}:{}),function:{...(i===0?{name}:{}),arguments:fragment}};
      res.write('data: '+JSON.stringify({choices:[{index:0,finish_reason:null,delta:{tool_calls:[call]}}]})+'\n\n');
    }
    if(valid)res.write('data: '+JSON.stringify({choices:[{index:0,finish_reason:'tool_calls',delta:{}}]})+'\n\ndata: [DONE]\n\n');
    res.end();
  });
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const client=(stream:boolean)=>createLLMClient({provider:'openai',service:'custom',apiFormat:'chat',configSource:'studio',
      baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',apiKey:'fixture',model:'fixture',stream,thinkingBudget:0});
    const messages=[{role:'user' as const,content:'Submit the complete document.'}];
    const document={name:'submit_document',label:'Submit document',description:'Submit a complete document.',parameters:Type.Object({body:Type.String({minLength:1})}),supportingTools:[{
      name:'record_note',label:'Record note',description:'Record a note.',parameters:Type.Object({note:Type.String()}),
      execute:async()=>{committedNotes++;return {content:[{type:'text' as const,text:'Recorded'}],details:{recorded:true}};},
    }]};
    await expect(runWorkerAgentTool(client(true),'fixture',messages,document)).rejects.toMatchObject({code:'MODEL_TOOL_ARGUMENTS_INVALID'});
    expect(attempts).toBe(2);expect(committedNotes).toBe(0);
    mode='recover';attempts=0;
    await expect(runWorkerAgentTool(client(true),'fixture',messages,document)).resolves.toEqual(final);
    expect(attempts).toBe(2);
    const empty={...document,name:'finish',parameters:Type.Object({},{additionalProperties:false})};
    mode='invalid-empty';attempts=0;
    await expect(runWorkerAgentTool(client(false),'fixture',messages,empty)).rejects.toMatchObject({code:'MODEL_TOOL_ARGUMENTS_INVALID'});
    mode='absent';
    await expect(runWorkerAgentTool(client(false),'fixture',messages,empty)).rejects.toMatchObject({code:'MODEL_TOOL_ARGUMENTS_INVALID'});
    await expect(runWorkerAgentTool(client(true),'fixture',messages,empty)).rejects.toMatchObject({code:'MODEL_TOOL_ARGUMENTS_INVALID'});
    mode='empty';
    await expect(runWorkerAgentTool(client(false),'fixture',messages,empty)).resolves.toEqual({});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);
