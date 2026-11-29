import {resolveAuthorTextPermission} from '../harness/author-text-permission.js';
import {createServer} from 'node:http';import {once} from 'node:events';import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {it,expect} from 'vitest';
import {createWorkManifest,saveWorkManifest} from '../harness/work-store.js';import {syncWorkSourceArtifacts} from '../harness/source-sync.js';import {createLLMClient} from '../llm/provider.js';import {PipelineRunner} from '../pipeline/runner.js';import {createArtifactMethodTools} from '../harness/tools/artifact-methods.js';import {executeExplicitCapabilityTool} from '../harness/explicit-action.js';
import {scriptDialogueScopeRequest,scriptSubjectRequest,locateScriptExchange,scriptDialogueIndex,scriptDialogueEditContract} from '../agents/script-edit-scope.js';
import {authorTextScopeContract} from '../agents/author-edit-scope.js';
import {SourceLocatorAgent} from '../agents/source-locator.js';
import {Value} from '@sinclair/typebox/value';
import {CreativeEpisodeStore} from '../harness/episode-store.js';
import {checkDialogueNotation} from '../agents/script-notation.js';

it('checks authority for a changed performance cue and accepts a spoken qualification in the same syntax',async()=>{
 const names:string[]=[];
 const responses=[{slot_0:'spoken'},{slot_0:'performance'},{change_1:{decision:'outside_scope',evidence:[1]}},
   {slot_0:'performance'},{change_1:{decision:'permitted',evidence:[1]}}];
 const server=createServer(async(req,res)=>{
   const bytes:Buffer[]=[];for await(const b of req)bytes.push(Buffer.from(b));
   const body=JSON.parse(Buffer.concat(bytes).toString()),name=body.tools[0].function.name;
   names.push(name);res.writeHead(200,{'Content-Type':'application/json'});
   res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'decision-'+names.length,type:'function',function:{name,arguments:JSON.stringify(responses.shift())}}]}}]}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
   const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
   const source={workId:'hall',artifactId:'script',revisionId:'source',path:'source/script.md'};
   const slot={index:0,scriptContext:{speakerName:'Ren'}};
   const verify=(request:string,before:string,after:string)=>checkDialogueNotation(client,request,source,[{...slot,content:before}],{selection_0_text:after});
   await verify('Revise the spoken reply.','Seven (local time).','Eight (local time).');
   await verify('Say which time zone applies.','Eight.','Eight (local time).');
   const note='Eight. (Ren lowers the flag.)';
   await expect(verify('Change only the spoken reply.','Eight.',note)).rejects.toMatchObject({code:'ARTIFACT_EDIT_NOT_AUTHORIZED',source});
   await verify('Add a silent flag signal after the line.','Eight.',note);
   expect(names).toEqual(['classify_dialogue_notation','classify_dialogue_notation','classify_proposed_edits','classify_dialogue_notation','classify_proposed_edits']);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('requires a selection result for every authorized target and merges overlaps without widening prose',async()=>{
 const source='Release: Thursday. Exactly four weeks passed. Keep this sentence.\n';
 const request='Correct the release weekday and the exact interval, including the number of weeks; preserve all other text.';
 const requests:any[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);const name=body.tools[0].function.name;
  const interval={selections:[{unitId:'p1.l1',text:'Exactly four weeks'}],reason:'The elapsed interval.'};
  const args=name==='submit_edit_location'?{location:{kind:'reference',targets:[
   {quote:'the release weekday'},{quote:'the exact interval'},
   {quote:'the number of weeks'},
  ]}}:requests.length===2?{target_1:interval}:{
   target_0:{selections:[{unitId:'p1.l1',text:'Thursday'}],reason:'The weekday.'},target_1:interval,
   target_2:{selections:[{unitId:'p1.l1',text:'four weeks'}],reason:'The same quantity.'},
  };
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'target-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const scope=await new SourceLocatorAgent({client,model:'fixture',projectRoot:'/tmp'}).select(source,request,{kind:'chapter',chapterNumber:11});
  expect(requests).toHaveLength(3);
  const variants = requests[0].tools[0].function.parameters.properties.location.anyOf;
  const referenceVariant = variants.find((v:any)=>v.properties.kind.const==='reference');
  const positionalVariant = variants.find((v:any)=>v.properties.kind.const==='paragraphs');
  expect(Object.keys(referenceVariant.properties).sort()).toEqual(['kind','targets']);
  expect(Object.keys(positionalVariant.properties).sort()).toEqual(['boundary','count','kind']);
  const resolvedInput = JSON.parse(requests[1].messages.findLast((m:any)=>m.role==='user').content);
  expect(resolvedInput.targets).toEqual(['the release weekday','the exact interval','the number of weeks'].map((quote,index)=>({id:'target_'+index,quote})));
  const feedback=requests[2].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(feedback).toContainEqual(expect.objectContaining({code:'WORKER_SCHEMA_INVALID'}));
  const contract=authorTextScopeContract(source,scope);
  expect(contract.ranges.map(r=>r.content)).toEqual(['Thursday','Exactly four weeks']);
  expect(contract.apply({selection_0_text:'Friday',selection_1_text:'Four weeks and four days'})).toBe('Release: Friday. Four weeks and four days passed. Keep this sentence.\n');
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);

it.each(['plain','bold-name','bold-colon'])('maps %s speech to exact source bytes while preserving cast, cues and earlier exchanges',format=>{
 const source='# Late close\n\n## Cast\n\n**Mara**（45）\nCleaner.\n\n**Noah**（28）\nTicket clerk.\n\n## Script\n\n**First scene**\n\nNoah: We should go.\n\n**Final scene**\n\nMara: Can you stay?\nNoah：（puts the note away）Maybe.\n\nThey leave together.\n'.replace(/^(Mara|Noah)([:：])/gmu,(_match,name,colon)=>format==='bold-name'?`**${name}**${colon}`:format==='bold-colon'?`**${name}${colon}**`:name+colon);
 const request=scriptDialogueScopeRequest(source,'Change only the ticket clerk’s final spoken response; preserve all other text.');
 expect(request).toBeDefined();
 const indexed=JSON.parse(request!.messages[1]!.content);
 expect(indexed.cast.map((c:any)=>({id:c.id,name:c.name}))).toEqual([{id:'speaker-1',name:'Mara'},{id:'speaker-2',name:'Noah'}]);
 const speeches=indexed.sourceUnits.filter((unit:any)=>unit.kind==='dialogue'&&unit.speakerId==='speaker-2');
 expect(speeches).toHaveLength(2);
 const last=speeches[1],selection={wholeDocument:false,speakerIds:['speaker-2'],selections:[{unitId:last.id,text:''}],reason:'The final clerk response.'};
 const scope=request!.toAuthorScope(selection),contract=authorTextScopeContract(source,scope);
 expect(scope.selections[0]!.unitId).toBe(last.sourceUnitId);
 expect(contract.apply({selection_0_text:'I will wait with you.'})).toBe(source.replace('Maybe.','I will wait with you.'));
 const label=indexed.sourceUnits.find((unit:any)=>unit.kind==='speaker_label'&&unit.sourceUnitId===last.sourceUnitId);
 expect(()=>request!.tool.validate({...selection,selections:[{unitId:last.id,text:label.text+last.text}]})).toThrow(expect.objectContaining({code:'SCRIPT_SCOPE_SEGMENT_INVALID'}));
 const positional={...selection,selections:[],speechPosition:{scene:last.scene,position:'last' as const}};
 expect(request!.toAuthorScope(positional)).toEqual(scope);
 expect(()=>request!.tool.validate({...positional,selections:selection.selections})).toThrow(expect.objectContaining({code:'SCRIPT_SCOPE_POSITION_INVALID'}));
});

it('resolves a cast role and positional speech across Markdown scene headings after a presentation title',async()=>{
 const source='# 收工单\n\n**短片剧本**\n\n## 人物\n**小谢**，售票员。\n**吴姐**，保洁员。\n\n## 剧本正文\n### 第一场 门口\n**小谢**：先等一会。\n\n### 第三场 大厅\n**吴姐**：谁来登记？\n**小谢**：（抬头）我来。\n**吴姐**：好。\n\n*吴姐关好柜门，在门口停住。*\n\n**吴姐**：小谢。\n**小谢**：（转身）\n**吴姐**：留张便条吧。\n';
 const subjects=scriptSubjectRequest(source,'只改第三场售票员最后一句对白。')!;
 const cast=JSON.parse(subjects.messages[1]!.content).cast;
 expect(cast.map((c:any)=>[c.name,c.description])).toEqual([['小谢','，售票员。'],['吴姐','，保洁员。']]);
 const clerk=cast[0].id, request=scriptDialogueScopeRequest(source,'只改第三场售票员最后一句对白。',[clerk])!;
 const selected=request.toAuthorScope({wholeDocument:false,speakerIds:[clerk],speechPosition:{scene:'第三场 大厅',position:'last'},selections:[],reason:'Final speech of the requested clerk.'});
 const contract=authorTextScopeContract(source,selected);
 expect(contract.ranges.map(r=>r.content)).toEqual(['我来。']);
 expect(contract.apply({selection_0_text:'我负责签收。'})).toBe(source.replace('我来。','我负责签收。'));
 const scene=JSON.parse(subjects.messages[1]!.content).scenes.find((s:any)=>s.label==='第三场 大厅');
 const exchange=await locateScriptExchange(source,{sceneId:scene.id,position:'last'},[clerk],async()=>({boundary:4}));
 const boundary=authorTextScopeContract(source,exchange);
 expect(boundary.ranges.map(r=>r.content)).toEqual(['小谢。','','留张便条吧。']);
 expect(boundary.apply({selection_0_text:'小谢。',selection_1_text:'我来留。',selection_2_text:'留张便条吧。'})).toBe(source.replace('（转身）','（转身）我来留。'));
});

it('expands across an observation boundary and keeps every line in a multi-line speech',async()=>{
 const speeches=Array.from({length:13},(_,i)=>`**${i%2?'Kit':'Ren'}**\nBeat ${i}.\nSecond line ${i}.`);
 const source='# Hall\n\n## Cast\n\n**Ren** Clerk.\n\n**Kit** Courier.\n\n## Handoff\n\n'+speeches.join('\n\n');
 const index=scriptDialogueIndex(source),sceneId=index.cues[0]!.sceneId;
 for(const edge of ['first','last'] as const){
  const observed:number[]=[];
  const scope=await locateScriptExchange(source,{sceneId,position:edge},[],async(_messages,tool)=>{
   observed.push(tool.parameters.properties.boundary.maximum!);
   if(observed.length===1)return {boundary:edge==='first'?8:1};
   return {boundary:edge==='first'?12:3};
  });
  expect(observed).toEqual([8,13]);
  const expected=edge==='first'?index.cues.slice(0,22):index.cues.slice(4);
  expect(scope.selections.map(s=>s.unitId)).toEqual(expected.map(c=>c.sourceUnitId));
 }
});

it('binds a listed cast member to a marked dialogue cue and leaves its direction and speaker label intact',()=>{
 const source='# Packing room\n\n## Cast\n\n- __Ren__ Inventory clerk.\n1. **Kit** Courier.\n\n## The handoff\n\n__Ren__ (checks the seal) Sign here: I counted four.\n\n**Kit** (at the door): I will wait.\n\n__Ren__—still holding the ledger—closes the door.\n';
 const instruction="Change only the inventory clerk's final speech in The handoff.";
 const subjects=scriptSubjectRequest(source,instruction)!;
 const {cast,scenes}=JSON.parse(subjects.messages[1]!.content);
 expect(cast.map((c:{name:string;description:string})=>[c.name,c.description])).toEqual([
  ['Ren','Inventory clerk.'],['Kit','Courier.'],
 ]);
 const request=scriptDialogueScopeRequest(source,instruction,[cast[0].id])!;
 const selected=request.toAuthorScope({wholeDocument:false,speakerIds:[cast[0].id],selections:[],reason:'Final speech before the action.',
  speechPosition:{scene:scenes[0].label,position:'last'}});
 const contract=authorTextScopeContract(source,selected);
 expect(contract.ranges.map(r=>r.content)).toEqual(['Sign here: I counted four.']);
 expect(contract.apply({selection_0_text:'I will sign for the four.'})).toBe(source.replace('Sign here: I counted four.','I will sign for the four.'));
 const spoken=scriptDialogueEditContract(source,contract as ReturnType<typeof import('../utils/text-range-edits.js').textScopedSelectionEditContract>);
 expect(()=>spoken.apply({selection_0_text:'(opens the crate) I will sign.'})).toThrow(expect.objectContaining({code:'SCRIPT_SPOKEN_SLOT_REQUIRED',selection:0}));
 expect(spoken.apply({selection_0_text:'I will sign for four (including the sample).'})).toBe(source.replace('Sign here: I counted four.','I will sign for four (including the sample).'));
 const courier=scriptDialogueScopeRequest(source,"The courier's first speech.",[cast[1].id])!;
 const response=courier.toAuthorScope({wholeDocument:false,speakerIds:[cast[1].id],selections:[],reason:'First reply.',
  speechPosition:{scene:scenes[0].label,position:'first'}});
 expect(authorTextScopeContract(source,response).ranges.map(r=>r.content)).toEqual(['I will wait.']);
});

it('keeps multi-line speeches together and lets contextual exchanges cross protected action beats',()=>{
 const source='# Closing\n\n## Cast\n\n**Nora** Archivist.\n\n**Eli** Porter.\n\n## Script\n\n**Final scene**\n\n**Nora**\nWe can close.\nThe ledger can wait.\n\nEli puts down the crate.\n\n**Eli**\nI will leave.\n\nNora smiles.\n\n**Nora**\nThen let us go.\n\nThey turn off the lights.\n';
 const request=scriptDialogueScopeRequest(source,'Revise the last exchange to give the porter a concrete choice. Preserve all action beats.')!;
 const units=JSON.parse(request.messages[1]!.content).sourceUnits.filter((unit:any)=>unit.kind==='dialogue');
 const selection={wholeDocument:false,speakerIds:['speaker-1','speaker-2'],selections:units.map((unit:any)=>({unitId:unit.id,text:''})),reason:'The closing exchange continues across both action beats.'};
 expect(Value.Check(request.tool.parameters,selection)).toBe(true);
 const contract=authorTextScopeContract(source,request.toAuthorScope(selection));
 expect(contract.ranges).toHaveLength(4);
 const replacements=Object.fromEntries(contract.ranges.map((range,index)=>[`selection_${index}_text`,units[index].speakerId==='speaker-2'?'I will sign for the crate first.':range.content]));
 expect(contract.apply(replacements)).toBe(source.replace('I will leave.','I will sign for the crate first.'));
 const firstSpeech={wholeDocument:false,speakerIds:['speaker-1'],speechPosition:{scene:'Final scene',position:'first' as const},selections:[],reason:'Only the first individual speech.'};
 const spoken=authorTextScopeContract(source,request.toAuthorScope(firstSpeech));
 expect(spoken.ranges.map(range=>range.content)).toEqual(units.slice(0,2).map((unit:any)=>unit.text));
 expect(()=>request.toAuthorScope({...firstSpeech,speakerIds:['speaker-1','speaker-2']})).toThrow(expect.objectContaining({code:'SCRIPT_SCOPE_POSITION_INVALID'}));
 expect(Value.Check(request.tool.parameters,{...firstSpeech,dialoguePosition:{scene:'Final scene',position:'last',unit:'exchange'}})).toBe(false);
});

it.each([
 {format:'inline',cast:'**Mara** Cleaner.\n\n**Noah** Ticket clerk.'},
 {format:'multiline',cast:'## 人物\n\n**Mara**\nCleaner.\n\n**Noah**\nTicket clerk.\n\n## 剧本正文'},
 {format:'separate paragraphs',cast:'## Cast\n\n**Mara**\n\nCleaner.\n\n**Noah**\n\nTicket clerk.\n\n## Script'},
 {format:'separate speaker with inline cue',cast:'## Cast\n\n**Mara**\nCleaner.\n\n**Noah**\nTicket clerk.\n\n## Script',inlineCue:true},
])('binds a requested speaker to speech lines and protects $format cast and stage directions',async({cast,inlineCue=false})=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-script-dialogue-')),requests:any[]=[];let selections=0;
 const original=`# Late close\n\n${cast}\n\n**Final scene**\n\nMara puts down the bucket.\n\n**MARA**\n(quietly)${inlineCue?'':'\n'}Let us go.\n\n**NOAH**\n(puts the note away)${inlineCue?'':'\n'}All right.\n\nThey leave together.\n`;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const name=body.tools[0].function.name,scope=name==='submit_script_edit_scope'?JSON.parse(body.messages.find((m:any)=>m.role==='user').content):undefined;
  const selectedSpeaker=scope&&++selections===1?'speaker-1':'speaker-2';
  const args=name==='resolve_script_subjects'?{focusSpeakerIds:['speaker-2']}:scope
   ?{wholeDocument:false,speakerIds:['speaker-2'],selections:[{unitId:scope.sourceUnits.find((unit:any)=>unit.kind==='dialogue'&&unit.speakerId===selectedSpeaker)?.id,text:''}],reason:'Only the requested clerk speech.'}
   :{selection_0_text:'I will register the box first.'};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'dialogue-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  await saveWorkManifest(root,createWorkManifest({id:'gallery',profileId:'script',title:'Gallery',language:'en'}));await mkdir(join(root,'works/gallery/source'),{recursive:true});
  const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/script.md',content:original}]});
  const llm={service:'custom',provider:'openai' as const,configSource:'studio' as const,model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat' as const,stream:false,thinkingBudget:0,maxTokens:8192};
  const pipeline=new PipelineRunner({projectRoot:root,client:createLLMClient(llm),model:'fixture',defaultLLMConfig:llm});
  const edited=await executeExplicitCapabilityTool({projectRoot:root,workId:'gallery',authorRequest:'Change only the ticket clerk’s final speech to express a concrete choice. Preserve all stage directions.',binding:{capabilityId:'workspace',actionId:'revise_work_artifact',profileId:'script',risk:'recoverable-write'},tool:createArtifactMethodTools(pipeline,root,'gallery')[1]!,parameters:{artifactId:work.artifacts[0]!.id,instruction:'Rewrite Mara’s closing scene, including her actions.'}});
  expect(requests.map(r=>r.tools[0].function.name)).toEqual(['resolve_script_subjects','submit_script_edit_scope','submit_script_edit_scope','submit_artifact_revision']);
  const episodes=new CreativeEpisodeStore(join(root,'.inkos/harness.sqlite'));
  try {
   const [episode]=episodes.listEpisodes({workId:'gallery'});
   const applied=episodes.listEvents(episode!.id,'skills-applied').map(e=>e.payload.skills);
   expect(applied.at(-1)).toEqual([expect.objectContaining({id:'inkos-script-writing'})]);
   expect(applied.slice(0,-1).flat()).toEqual([]);
  } finally { episodes.close(); }
  expect(JSON.parse(requests[2].messages.find((m:any)=>m.role==='tool').content)).toMatchObject({code:'SCRIPT_SCOPE_SPEAKER_MISMATCH'});
  const identityInput=JSON.parse(requests[0].messages.find((m:any)=>m.role==='user').content);
  expect(Object.keys(identityInput).sort()).toEqual(['authorRequest','cast','scenes']);
  const indexed=JSON.parse(requests[1].messages.find((m:any)=>m.role==='user').content);
  expect(indexed.cast).toMatchObject([{id:'speaker-1',name:'Mara',description:'Cleaner.'},{id:'speaker-2',name:'Noah',description:'Ticket clerk.'}]);
  const ending='';
  expect(indexed.sourceUnits.filter((unit:any)=>unit.kind==='dialogue').map((unit:any)=>({speakerId:unit.speakerId,text:unit.text}))).toEqual([{speakerId:'speaker-1',text:'Let us go.'+ending},{speakerId:'speaker-2',text:'All right.'+ending}]);
  expect(edited.data).toMatchObject({editPermission:{basis:'original_author_request',selectedOriginalText:['All right.'+ending],surroundingText:'protected'}});
  expect(JSON.parse(requests.at(-1).messages.findLast((m:any)=>m.role==='user').content).revisionGuidance).toBeUndefined();
  expect(JSON.parse(requests.at(-1).messages.findLast((m:any)=>m.role==='user').content).editableSelections).toMatchObject([{scriptContext:{kind:'dialogue',speakerId:'speaker-2',speakerName:'Noah'}}]);
  expect(JSON.parse(requests.at(-1).messages.findLast((m:any)=>m.role==='user').content).authorFocus).toEqual([{id:'speaker-2',name:'Noah',description:'Ticket clerk.'}]);
  expect(edited.data).toMatchObject({editPermission:{focus:[{id:'speaker-2',name:'Noah',description:'Ticket clerk.'}]}});
  expect(await readFile(join(root,'works/gallery/source/script.md'),'utf8')).toBe(original.replace('All right.','I will register the box first.'));
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);
it('intersects current operation ranges with author permission before committing prose',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-author-scope-')),requests:any[]=[];let replacements=0;
 const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));requests.push(body);const name=body.tools[0].function.name,args=name==='submit_edit_location'?{location:{kind:'reference',targets:[{quote:JSON.parse(body.messages.find((m:any)=>m.role==='user').content).authorRequest}]}}:name==='submit_author_target_scopes'?{target_0:{selections:[{unitId:'p2.l1',text:'Maybe.'}],reason:'The final speech line is between protected stage directions.'}}:{selection_0_text:++replacements===1?'I will stay.\nNOAH: An unauthorized extra line.':'I will stay.'};res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'scope-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));});server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const original='The gallery is open.\n\nMARA (facing the window): Maybe.\nNOAH: Maybe.\n\nShe closes the door.\n',authorRequest='Change only Mara’s final spoken response. Preserve both stage directions.';
  await saveWorkManifest(root,createWorkManifest({id:'gallery',profileId:'script',title:'Gallery',language:'en'}));await mkdir(join(root,'works/gallery/source'),{recursive:true});const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/script.md',content:original}]});
  const llm={service:'custom',provider:'openai' as const,configSource:'studio' as const,model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat' as const,stream:false,temperature:0,thinkingBudget:0,maxTokens:8192};
  const pipeline=new PipelineRunner({projectRoot:root,client:createLLMClient(llm),model:'fixture',defaultLLMConfig:llm});
  await expect(executeExplicitCapabilityTool({projectRoot:root,workId:'gallery',authorRequest,binding:{capabilityId:'workspace',actionId:'revise_work_artifact',profileId:'script',risk:'recoverable-write'},tool:createArtifactMethodTools(pipeline,root,'gallery')[1]!,parameters:{artifactId:work.artifacts[0]!.id,editRanges:[{startLine:4,endLine:4}],instruction:'Rewrite the closing passage.'}})).rejects.toMatchObject({code:'ARTIFACT_EDIT_OPERATION_BOUNDARY',
    recovery:{action:'workspace__read',parameters:{workId:'gallery',artifactId:work.artifacts[0]!.id},allowed:expect.arrayContaining([expect.objectContaining({startLine:expect.any(Number),endOffset:expect.any(Number)})]),
      proposed:[expect.objectContaining({startOffset:expect.any(Number)})]}});
  expect(await readFile(join(root,'works/gallery/source/script.md'),'utf8')).toBe(original);
  await executeExplicitCapabilityTool({projectRoot:root,workId:'gallery',authorRequest,binding:{capabilityId:'workspace',actionId:'revise_work_artifact',profileId:'script',risk:'recoverable-write'},tool:createArtifactMethodTools(pipeline,root,'gallery')[1]!,parameters:{artifactId:work.artifacts[0]!.id,editRanges:[{startLine:1,endLine:5}],instruction:'Rewrite the entire closing passage to make her choice clear.'}});
  expect(requests.map(r=>r.tools[0].function.name)).toEqual(['submit_edit_location','submit_author_target_scopes','submit_artifact_revision','submit_artifact_revision']);
  expect(JSON.parse(requests[0].messages.findLast((m:any)=>m.role==='user').content).authorRequest).toBe(authorRequest);
  expect(JSON.parse(requests[2].messages.findLast((m:any)=>m.role==='user').content).editableSelections).toMatchObject([{startLine:3,endLine:3}]);
  expect(JSON.parse(requests[2].messages.findLast((m:any)=>m.role==='user').content)).toMatchObject({instruction:authorRequest});
  expect(await readFile(join(root,'works/gallery/source/script.md'),'utf8')).toBe('The gallery is open.\n\nMARA (facing the window): I will stay.\nNOAH: Maybe.\n\nShe closes the door.\n');
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('retains review guidance for an authorized whole-document rewrite',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-whole-revision-')),requests:any[]=[];
 const original='Mara waits in the gallery.\n',revised='Mara locks the gallery and leaves.\n';
 const authorRequest='Revise the complete script using the professional review. Preserve Mara as the sole character.';
 const instruction='Replace the passive ending with Mara locking the gallery before leaving.';
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);const name=body.tools[0].function.name;
  const args=name==='submit_edit_location'?{location:{kind:'document'}}:{range_0_content:revised};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'whole-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  await saveWorkManifest(root,createWorkManifest({id:'gallery',profileId:'script',title:'Gallery',language:'en'}));await mkdir(join(root,'works/gallery/source'),{recursive:true});
  const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/script.md',content:original}]});
  const llm={service:'custom',provider:'openai' as const,configSource:'studio' as const,model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat' as const,stream:false,thinkingBudget:0,maxTokens:8192};
  const pipeline=new PipelineRunner({projectRoot:root,client:createLLMClient(llm),model:'fixture',defaultLLMConfig:llm});
  await executeExplicitCapabilityTool({projectRoot:root,workId:'gallery',authorRequest,binding:{capabilityId:'workspace',actionId:'revise_work_artifact',profileId:'script',risk:'recoverable-write'},tool:createArtifactMethodTools(pipeline,root,'gallery')[1]!,parameters:{artifactId:work.artifacts[0]!.id,instruction}});
  expect(JSON.parse(requests[1].messages.findLast((m:any)=>m.role==='user').content)).toMatchObject({instruction:authorRequest,revisionGuidance:{source:'coordinator',instruction,authority:'advice_within_author_scope'},editableRanges:[{startLine:1,endLine:1}]});
  const authorContexts=requests[1].messages.flatMap((m:any)=>m.content.split('\n\n')).flatMap((block:string)=>{try{return [JSON.parse(block).authorRequest].filter(Boolean);}catch{return[];}});
  expect(authorContexts).toEqual([authorRequest]);
  expect(await readFile(join(root,'works/gallery/source/script.md'),'utf8')).toBe(revised);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('retains the original final paragraph permission after committed prose expands into multiple paragraphs',async()=>{
 const {ReviserAgent}=await import('../agents/reviser.js');
 const {withExecutionEvidence}=await import('../harness/execution-evidence.js');
 const root=await mkdtemp(join(tmpdir(),'inkos-fixed-scope-')),requests:any[]=[];
 let revision=0;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const name=body.tools[0].function.name,args=name==='submit_edit_location'
   ?JSON.parse(body.messages.find((m:any)=>m.role==='user').content).documentIdentity.chapterNumber===2
    ?{location:{kind:'none'}}
    :{location:{kind:'paragraphs',boundary:'last',count:1}}
   :{selection_0_text:++revision===1?'She locks the door.\n\nThen pockets the key.':'She pockets the key and leaves.'};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'fixed-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const original='The gallery closes at nine.\n\nMara puts the ledger beside the lamp.\n\nMaybe she should wait.';
  await saveWorkManifest(root,createWorkManifest({id:'gallery',profileId:'longform-novel',title:'Gallery',language:'en'}));
  await mkdir(join(root,'works/gallery/source'),{recursive:true});
  const protectedChapter='The gallery opens the next morning.\n';
  const baseline=await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/chapters/0001_Close.md',content:original},{relativePath:'works/gallery/source/chapters/0002_Open.md',content:protectedChapter}]});
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const authorRequest='Rewrite only the final paragraph of chapter 1 into a concrete decision. Preserve chapter 2 and every other paragraph.';
  const revise=(content:string,chapter=1)=>withExecutionEvidence(()=>{},()=>new ReviserAgent({client,model:'fixture',projectRoot:root}).reviseChapter(root,content,chapter,[],'rewrite',undefined,{language:'en',contextPackage:{chapter,selectedContext:[]}}),undefined,baseline,authorRequest,baseline);
  await expect(revise(protectedChapter,2)).rejects.toMatchObject({code:'ARTIFACT_EDIT_NOT_AUTHORIZED',identity:{kind:'chapter',chapterNumber:2}});
  expect(requests.map(r=>r.tools[0].function.name)).toEqual(['submit_edit_location']);
  expect(await readFile(join(root,'works/gallery/source/chapters/0002_Open.md'),'utf8')).toBe(protectedChapter);
  const first=await revise(original);
  await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/chapters/0001_Close.md',content:first.revisedContent}]});
  const second=await revise(first.revisedContent);
  expect(JSON.parse(requests.at(-1).messages.findLast((m:any)=>m.role==='user').content).editableRanges[0].content).toBe('She locks the door.\n\nThen pockets the key.');
  expect(second.editPermission?.selectedOriginalText).toEqual(['Maybe she should wait.']);
  expect(second.revisedContent).toBe(original.replace('Maybe she should wait.','She pockets the key and leaves.'));
  expect(requests.filter(r=>r.tools[0].function.name==='submit_edit_location')).toHaveLength(2);
  expect(JSON.parse(requests[1].messages.find((m:any)=>m.role==='user').content)).toEqual({authorRequest,documentIdentity:{kind:'chapter',chapterNumber:1}});
  await expect(revise(first.revisedContent.replace('The gallery closes at nine.','The gallery closes at eight.'))).rejects.toMatchObject({code:'ARTIFACT_EDIT_BASELINE_CONFLICT'});
  expect(requests).toHaveLength(4);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);


it.each([
 {language:'en' as const,original:'Before dawn, Mara checks the locked gallery.\n\nMaybe.\n\nShe closes the door.\n',selected:'Maybe.',replacement:'I will stay.',lineBreak:'I will\nstay.',overlong:'I '.repeat(40),authorRequest:'Change only the final spoken response, Maybe. Preserve all surrounding narration.',target:15,minimum:10,maximum:16,unit:'words'},
 {language:'zh' as const,original:'天亮前，她确认画廊的门锁。\n\n再想想。\n\n她关上门。\n',selected:'再想想。',replacement:'我留下。',lineBreak:'我会\n留下。',overlong:'我'.repeat(40),authorRequest:'只修改最后一句发言“再想想。”，其余叙述保持不变。',target:22,minimum:20,maximum:24,unit:'non-whitespace-characters'},
])('keeps original chapter scope and explicit $unit when a failed repair is retried',async fixture=>{
 const {ReviserAgent}=await import('../agents/reviser.js');
 const {withExecutionEvidence}=await import('../harness/execution-evidence.js');
 const {buildLengthSpec}=await import('../utils/length-metrics.js');
 const {original,authorRequest}=fixture;
 const requests:any[]=[];let repair=false;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const name=body.tools[0].function.name;
  const args=name==='submit_edit_location'?{location:{kind:'reference',targets:[{quote:JSON.parse(body.messages.find((m:any)=>m.role==='user').content).authorRequest}]}}:name==='submit_author_target_scopes'?{target_0:{selections:[{unitId:'p2',text:fixture.selected}],reason:'Only the spoken response is authorized.'}}:{selection_0_text:repair?fixture.replacement:requests.filter(r=>r.tools[0].function.name==='submit_chapter_range_replacements').length===1?fixture.lineBreak:fixture.overlong};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'scope-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const reviser=new ReviserAgent({client,model:'fixture',projectRoot:'/tmp'});
  const reference={source:'story/canon.md',protection:'protected' as const,reason:'Established story fact',excerpt:'Mara is the gallery keeper.'};
  const options={language:fixture.language,lengthSpec:buildLengthSpec(fixture.target,fixture.language,{minChapterLength:fixture.minimum,maxChapterLength:fixture.maximum}),contextPackage:{chapter:1,selectedContext:[{source:'runtime/chapter_memo',protection:'protected' as const,reason:'Coordinator workaround',excerpt:'Shorten the entire chapter and revise any paragraph necessary to fit the length budget.'},reference]}};
  const failed=await withExecutionEvidence(()=>{},()=>reviser.reviseChapter('/tmp',original,1,[],'polish',undefined,options),undefined,undefined,authorRequest).then(()=>{throw new Error('Overlong replacement was accepted');},error=>error);
  expect(failed).toMatchObject({code:'CHAPTER_LENGTH_OUT_OF_RANGE'});
  const budget=JSON.parse(failed.message).replacementBudget;
  expect(budget.submittedLength).toBe(40);
  expect(budget.reduceByAtLeast).toBe(40-budget.maximum);
  repair=true;
  const revisionGuidance='Use a shorter direct response. Rewrite the surrounding narration if necessary.';
  const result=await withExecutionEvidence(()=>{},()=>reviser.reviseChapter('/tmp',original,1,[],'rewrite',undefined,{...options,instruction:revisionGuidance,targetText:original}),undefined,undefined,authorRequest);
  expect(result.revisedContent).toBe(original.replace(fixture.selected,fixture.replacement));
  expect(result.editPermission).toEqual({basis:'original_author_request',selectedOriginalText:[fixture.selected],surroundingText:'protected'});
  const {actionResultFacts}=await import('../harness/action-observation.js');
  expect(actionResultFacts(result).editPermission).toEqual(result.editPermission);
  const scopes=requests.filter(r=>r.tools[0].function.name==='submit_author_target_scopes');
  expect(scopes).toHaveLength(2);
  for(const scope of scopes)expect(JSON.parse(scope.messages.findLast((m:any)=>m.role==='user').content)).toMatchObject({authorRequest});
  expect(requests.filter(r=>r.tools[0].function.name==='submit_edit_location').every(r=>JSON.parse(r.messages.findLast((m:any)=>m.role==='user').content).authorRequest===authorRequest)).toBe(true);
  const writes=requests.filter(r=>r.tools[0].function.name==='submit_chapter_range_replacements');
  expect(writes).toHaveLength(4);
  const resumedTask=JSON.parse(writes.at(-1).messages.find((message:any)=>message.role==='user').content);
  expect(resumedTask.revisionGuidance).toBeUndefined();
  expect(writes.every(r=>Object.keys(r.tools[0].function.parameters.properties).join(',')==='selection_0_text')).toBe(true);
  for(const request of writes){
    const task=JSON.parse(request.messages.find((message:any)=>message.role==='user').content);
    expect(task).toMatchObject({instruction:authorRequest,references:[reference],lengthContract:{minChapterLength:fixture.minimum,maxChapterLength:fixture.maximum,unit:fixture.unit}});
    const selection=JSON.parse(request.messages.findLast((message:any)=>message.role==='user').content);
    expect(selection.editableRanges[0].singleLine).toBe(true);
    expect(selection.replacementBudget.unit).toBe(fixture.unit);
  }
  // A later operation targets a different paragraph under the same author request.
  const disjointTarget = original.split('\n')[0]!;
  await expect(withExecutionEvidence(() => {}, () => reviser.reviseChapter(
    '/tmp', original, 1, [], 'spot-fix', undefined, { ...options, targetText: disjointTarget },
  ), undefined, undefined, authorRequest)).rejects.toMatchObject({ code: 'ARTIFACT_EDIT_OPERATION_BOUNDARY' });
  expect(requests.filter(r => r.tools[0].function.name === 'submit_chapter_range_replacements')).toHaveLength(writes.length);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},20000);

it('resolves the first two text paragraphs from a bounded location without exposing prose or changing Markdown headings',async()=>{
 const {SourceLocatorAgent}=await import('../agents/source-locator.js');
 const requests:any[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const args={location:{kind:'paragraphs',boundary:'first',count:requests.length===1?4:2}};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'position-'+requests.length,type:'function',function:{name:body.tools[0].function.name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const source='# Arrival\n\nMara reaches the gallery.\n\nThe curator waits outside.\n\n---\n\nThe door stays locked.\n';
  const authorRequest='Rewrite only the first two paragraphs to make the arrival urgent; preserve the title and all other text.';
  const identity={kind:'artifact' as const,path:'source/arrival.md'};
  const selected=await new SourceLocatorAgent({client,model:'fixture',projectRoot:'/tmp'}).select(source,authorRequest,identity);
  expect(selected.selections.map(s=>s.unitId)).toEqual(['p2','p3']);
  expect(authorTextScopeContract(source,selected).apply({selection_0_text:'Mara runs to the gallery.\n',selection_1_text:'The curator waves from the steps.\n'})).toBe('# Arrival\n\nMara runs to the gallery.\n\nThe curator waves from the steps.\n\n---\n\nThe door stays locked.\n');
  expect(requests).toHaveLength(2);
  expect(JSON.parse(requests[0].messages.find((m:any)=>m.role==='user').content)).toEqual({authorRequest,documentIdentity:identity});
  expect(requests[1].messages.find((m:any)=>m.role==='tool')).toBeDefined();
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);


it('retains the resolved subject when a later exchange lookup fails and binds a different request independently',async()=>{
 const {resolveAuthorTextPermission}=await import('../harness/author-text-permission.js');
 const {Value}=await import('@sinclair/typebox/value');
 const root=await mkdtemp(join(tmpdir(),'inkos-subject-'));
 const original='# Hall\n\n## Cast\n\n**Ren** Clerk.\n\n**Kit** Courier.\n\n## Arrival\n\n**Exposure:** One second.\n\n## Handoff\n\n**Exposure:** Half a second.\n\n**Ren:** Sign here.\n\n**Intercom:** Door closing.\n\n**Kit:** I will wait.\n\n**Intercom:** Door closed.\n';
 const named:string[]=[];
 const resolve=(request:string,subjectIndex:number,invalidExchange:boolean)=>resolveAuthorTextPermission({
  projectRoot:root,workId:'hall',artifactId:'script',revisionId:'source',originalContent:original,currentContent:original,authorRequest:request,
  select:async(source,author,step)=>{
   const subjects=scriptSubjectRequest(source,author)!;
   const {cast,scenes}=JSON.parse(subjects.messages[1]!.content);
   const focus=await step<ReturnType<typeof subjects.tool.validate>>(subjects.tool.name,data=>subjects.tool.validate(Value.Parse(subjects.tool.parameters,data)),async()=>{
    named.push(cast[subjectIndex].name);
    return {focusSpeakerIds:[cast[subjectIndex].id],wholeExchange:{position:'last',sceneId:scenes.at(-1).id}};
   });
   return locateScriptExchange(source,focus.wholeExchange!,focus.focusSpeakerIds,async(_messages,tool)=>{
    expect(()=>tool.validate!({boundary:0,attributes:[2]})).toThrow(expect.objectContaining({code:'SCRIPT_CUE_CLASSIFICATION_INVALID'}));
    return {boundary:invalidExchange?-1:0,attributes:[1]};
   });
  },
 });
 try{
  await expect(resolve("Clarify the courier's choice in the last exchange.",1,true)).rejects.toMatchObject({code:'SCRIPT_EXCHANGE_SCOPE_AMBIGUOUS'});
  const retry=await resolve("Clarify the courier's choice in the last exchange.",0,false);
  expect(retry.focus?.map(actor=>actor.name)).toEqual(['Kit']);
  expect(retry.ranges.map(r=>r.content)).toEqual(['Sign here.','Door closing.','I will wait.','Door closed.']);
  const other=await resolve("Clarify the clerk's choice in the last exchange.",0,false);
  expect(other.focus?.map(actor=>actor.name)).toEqual(['Ren']);
  expect(named).toEqual(['Kit','Ren']);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('projects repeated edits onto current text and preserves earlier changes outside a narrowed operation',async()=>{
 const {resolveAuthorTextPermission,narrowAuthorTextPermission}=await import('../harness/author-text-permission.js');
 const root=await mkdtemp(join(tmpdir(),'inkos-projected-permission-'));
 const original='First.\n\nProtected.\n\nLast.\n';let selections=0;
 const resolve=(currentContent:string)=>resolveAuthorTextPermission({projectRoot:root,workId:'gallery',artifactId:'script',revisionId:'original',originalContent:original,currentContent,authorRequest:'Revise the first and last paragraphs only.',select:async()=>{selections++;return{wholeDocument:false,selections:[{unitId:'p1',text:''},{unitId:'p3',text:''}],reason:'The two edge paragraphs.'};}});
 try{
  const initial=await resolve(original);
  const first=initial.apply({selection_0_text:'First change.\nAnother line.\n',selection_1_text:'Last.\n'});
  const resumed=await resolve(first);
  expect(resumed.ranges.map(r=>r.content)).toEqual(['First change.\nAnother line.\n','Last.\n']);
  const narrowed=narrowAuthorTextPermission(first,resumed,[{startLine:6,endLine:6}]);
  const second=narrowed.apply({selection_0_text:'Final change.\n'});
  expect(second).toBe(first.replace('Last.','Final change.'));
  expect(narrowed.originalSelectionTexts).toEqual(['First.\n','Last.\n']);
  const deletion=await resolve(second);
  const deleted=deletion.apply({selection_0_text:deletion.ranges[0]!.content,selection_1_text:''});
  const restored=await resolve(deleted);
  expect(restored.apply({selection_0_text:restored.ranges[0]!.content,selection_1_text:'Restored.\n'})).toBe(first.replace('Last.','Restored.'));
  expect(selections).toBe(1);
  await expect(resolve(second.replace('Protected.','Changed.'))).rejects.toMatchObject({code:'ARTIFACT_EDIT_BASELINE_CONFLICT'});
  const ambiguous=initial.apply({selection_0_text:'First.\n\nProtected.\n\nExtra.\n',selection_1_text:'Last.\n'});
  await expect(resolve(ambiguous)).rejects.toMatchObject({code:'ARTIFACT_EDIT_BASELINE_AMBIGUOUS'});
 }finally{await rm(root,{recursive:true,force:true});}
});

it('selects a bounded chapter operation inside whole-chapter permission before writing',async()=>{
 const {ReviserAgent}=await import('../agents/reviser.js');
 const {buildLengthSpec}=await import('../utils/length-metrics.js');
 const root=await mkdtemp(join(tmpdir(),'inkos-chapter-operation-')),requests:any[]=[];
 const source='The gallery closes at nine.\n\nMara holds the key.\n\nShe considers leaving.\n';
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);const name=body.tools[0].function.name;
  const args=name==='submit_edit_location'?{location:{kind:'document'}}
   :name==='submit_chapter_edit_ranges'?{ranges:[{startLine:5,endLine:5}]}:{selection_0_text:'She locks the door.\n'};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'operation-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const revised=await new ReviserAgent({client,model:'fixture',projectRoot:root}).reviseChapter(root,source,1,[],'spot-fix',undefined,{
   language:'en',contextPackage:{chapter:1,selectedContext:[]},lengthSpec:buildLengthSpec(12,'en',{minChapterLength:10,maxChapterLength:15}),
   authorSource:{workId:'gallery',artifactId:'chapter',revisionId:'before',content:source,request:'Improve chapter 1 through clearer action while preserving its established facts.'},
  });
  expect(requests.map(r=>r.tools[0].function.name)).toEqual(['submit_edit_location','submit_chapter_edit_ranges','submit_chapter_range_replacements']);
  const writing=JSON.parse(requests[2].messages.findLast((m:any)=>m.role==='user').content);
  expect(writing).toMatchObject({editableRanges:[{startLine:5,endLine:5}],replacementBudget:{fixedContentLength:9,maximum:6}});
  expect(revised.revisedContent).toBe(source.replace('She considers leaving.','She locks the door.'));
  expect(revised.wordCount).toBe(13);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},15000);

it('resumes an over-limit author location batch from exact targets without broadening permission',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-scope-split-')),source='A red label.\n\nThe green stamp.';
 const authorRequest='Correct the red label and the green stamp. Preserve everything else.';
 const calls:string[][]=[];let second=0;
 const server=createServer(async(req,res)=>{
  const buf:Buffer[]=[];for await(const c of req)buf.push(Buffer.from(c));
  const prompt=JSON.parse(Buffer.concat(buf).toString()),tool=prompt.tools[0].function;
  let args:unknown;let truncated=false;
  if(tool.name==='submit_edit_location'){
   calls.push(['location']);args={location:{kind:'reference',targets:[{quote:'the red label'},{quote:'the green stamp'}]}};
  }else{
   const ids=Object.keys(tool.parameters.properties);calls.push(ids);
   truncated=ids.length===2 || (ids[0]==='target_1'&&second++===0);
   args=Object.fromEntries(ids.map(id=>[id,{reason:'Only the named colour.',selections:[id==='target_0'
    ? {unitId:'p1.l1',text:'red'}:{unitId:'p2.l1',text:'green'}]}]));
  }
  const choice=truncated?{finish_reason:'length',message:{content:'partial'}}:{finish_reason:'tool_calls',
    message:{tool_calls:[{type:'function',id:'r'+calls.length,function:{name:tool.name,arguments:JSON.stringify(args)}}]}};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[choice]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
    baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
  const locator=new SourceLocatorAgent({client,model:'fixture',projectRoot:root});
  const run=()=>resolveAuthorTextPermission({projectRoot:root,workId:'labels',artifactId:'chapter',revisionId:'version',originalContent:source,currentContent:source,authorRequest,
   select:(text,request,step)=>locator.select(text,request,{kind:'chapter',chapterNumber:2},step)});
  await expect(run()).rejects.toMatchObject({code:'MODEL_OUTPUT_LIMIT',resultTool:'submit_author_target_scopes'});
  const result=await run();
  expect(result.ranges.map(r=>r.content)).toEqual(['red','green']);
  expect((await run()).ranges).toEqual(result.ranges);
  expect(calls).toEqual([['location'],['target_0','target_1'],['target_0'],['target_1'],['target_1']]);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
});
