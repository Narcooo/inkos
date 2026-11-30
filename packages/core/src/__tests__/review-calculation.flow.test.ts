import {createServer} from 'node:http';
import {once} from 'node:events';
import {it,expect} from 'vitest';
import {BaseAgent} from '../agents/base.js';
import {createLLMClient} from '../llm/provider.js';
import {createReviewCalculationTool} from '../agents/review-calculation.js';
import {createReviewQuoteTool} from '../agents/review-quote.js';
import {createStoryIntervalTool} from '../agents/story-interval.js';
import {createStoryScheduleTool} from '../agents/story-schedule.js';
import {ShortFictionWriterAgent} from '../agents/short-fiction.js';

it('uses a computed weekday interval in a revision plan and rejects incompatible clock precision',async()=>{
  const points={start:{clock:'project',week:2,weekday:1},end:{clock:'project',week:6,weekday:5}};
  const draft={storyTitle:'The receipt',rawContent:'',chapters:[{number:1,title:'Return',content:'She sent the warning in week two on Monday. The loan arrived in week six on Friday. Exactly four weeks had passed.',charCount:25}]};
  const original=JSON.stringify(draft),requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const name=requests.length===1?'calculate_story_interval':body.tools[0].function.name;
    const receipt=body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content)).find((r:any)=>r.kind==='story_interval');
    const args=requests.length===1?points:requests.length===2?{
      revisionBrief:JSON.stringify(receipt),chapter_1_decision:'edit',chapter_1_instruction:'Replace the elapsed interval using the computed weeks and days; preserve the events.',
    }:{title:'Return',content:'She sent the warning in week two on Monday. The loan arrived in week six on Friday. Four weeks and four days had passed.'};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'interval-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'writing-fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const planningClient=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'planning-fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const result=await new ShortFictionWriterAgent({client,model:'writing-fixture',projectRoot:'/tmp'},{client:planningClient,model:'planning-fixture',projectRoot:'/tmp'}).reviseDraft({draft,direction:'Correct the elapsed interval.',review:'',outlineMarkdown:'A warning precedes the loan.',chapterCount:1,charsPerChapter:30,minChapterLength:1,maxChapterLength:60,language:'en'});
    expect(requests.map(request=>request.model)).toEqual(['planning-fixture','planning-fixture','writing-fixture']);
    const receipts=requests[1].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
    expect(receipts).toContainEqual(expect.objectContaining({kind:'story_interval',elapsedDays:32,exactWholeWeeks:false,magnitude:{weeks:4,days:4,hours:0,minutes:0}}));
    expect(result.draft.chapters[0]!.content).toBe('She sent the warning in week two on Monday. The loan arrived in week six on Friday. Four weeks and four days had passed.');
    expect(JSON.stringify(draft)).toBe(original);
    const calc=createStoryIntervalTool();
    const meeting = {clock:'November',dayOfMonth:17,minuteOfDay:600};
    const announcement = {...meeting,minuteOfDay:660};
    expect((await calc.execute('before-announcement',{start:announcement,end:meeting})).details)
      .toMatchObject({precision:'minutes',direction:-1,elapsedMinutes:-60});
    expect((await calc.execute('overnight',{start:{...meeting,dayOfMonth:16,minuteOfDay:1437},end:meeting})).details)
      .toMatchObject({direction:1,elapsedMinutes:603});
    await expect(calc.execute('mixed-clocks',{start:points.start,end:{...meeting,clock:points.start.clock}}))
      .rejects.toMatchObject({code:'STORY_INTERVAL_CLOCK_MISMATCH'});
    await expect(calc.execute('ambiguous',{start:{...meeting,week:1,weekday:2},end:meeting}))
      .rejects.toMatchObject({code:'STORY_INTERVAL_INVALID'});
    const timed=await calc.execute('timed',{start:{...points.start,minuteOfDay:1006},end:{...points.end,minuteOfDay:940}});
    expect(timed.details).toMatchObject({precision:'minutes',elapsedMinutes:46014,exactWholeWeeks:false,magnitude:{weeks:4,days:3,hours:22,minutes:54}});
    expect((await calc.execute('reverse',{start:points.end,end:points.start})).details).toMatchObject({direction:-1,elapsedDays:-32,exactWholeWeeks:false});
    expect((await calc.execute('same-day',{start:points.start,end:{...points.start,week:6}})).details).toMatchObject({elapsedDays:28,exactWholeWeeks:true});
    await expect(calc.execute('clock',{...points,end:{...points.end,clock:'employment'}})).rejects.toMatchObject({code:'STORY_INTERVAL_CLOCK_MISMATCH'});
    await expect(calc.execute('precision',{...points,end:{...points.end,minuteOfDay:940}})).rejects.toMatchObject({code:'STORY_INTERVAL_PRECISION_MISMATCH'});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);

it('fits related events around protected anchors across midnight and distinguishes impossible precedences',async()=>{
  const source='The ferry waits for the tide. The key changes hands before boarding. The lighthouse stays lit.';
  const tool=createStoryScheduleTool(new Map([['scene',source]]));
  const point=(id:string,quote:string,day:number,minuteOfDay:number,fixed=false)=>({id,sourceId:'scene',quote,preferred:{day,minuteOfDay},fixed});
  const key=point('key','The key changes hands before boarding.',0,15);
  const tide=point('tide','The ferry waits for the tide.',0,5,true);
  const light=point('light','The lighthouse stays lit.',0,20);
  const input={origin:'departure day',events:[key,tide,light],deadlines:[],requirements:[{predecessorId:'key',successorId:'tide',minimumMinutes:10}]};
  const schedule=(await tool.execute('plan',input)).details;
  expect(schedule).toMatchObject({status:'feasible',maximumShiftMinutes:20,events:[
    {id:'key',scheduled:{day:-1,minuteOfDay:1435}},{id:'tide',shiftMinutes:0},{id:'light',shiftMinutes:0},
  ]});
  const reviewed=[{sourceId:'scene',quote:'The key changes hands before boarding.'},
    {sourceId:'other',quote:'A different passenger returns in the morning.'}];
  const checkedTool=createStoryScheduleTool(new Map([['scene',source],['other',reviewed[1]!.quote]]),reviewed);
  const checked=(await checkedTool.execute('reviewed',input)).details;
  expect(checked).toMatchObject({status:'feasible',evidenceCoverage:{scope:'citation_overlap',reviewedPassages:2,uncited:[reviewed[1]]}});
  const impossible=(await tool.execute('plan',{...input,events:[{...key,fixed:true},tide,light]})).details;
  expect(impossible).toMatchObject({status:'infeasible',code:'STORY_SCHEDULE_INFEASIBLE',conflictingRelation:input.requirements[0]});
  const shared=(await tool.execute('plan',{...input,events:[key,{...tide,fixed:false},light]})).details;
  expect(shared).toMatchObject({maximumShiftMinutes:10,events:[{shiftMinutes:-10},{shiftMinutes:10},{shiftMinutes:0}]});
  const cutoff={eventId:'light',latest:{day:0,minuteOfDay:10},sourceId:'scene',quote:'The lighthouse stays lit.'};
  const linked=(await tool.execute('cutoff',{...input,deadlines:[cutoff]})).details;
  expect(linked).toMatchObject({status:'feasible',independentEvents:[],deadlines:[{eventId:'light',slackMinutes:0}],
    events:[{id:'key'},{id:'tide'},{id:'light',scheduled:{day:0,minuteOfDay:10}}]});
  const namedDay=(weekday:'Monday'|'Sunday',minuteOfDay:number,week=1)=>({week,weekday,minuteOfDay});
  const weekly={...input,origin:'opening week',events:[{...key,preferred:namedDay('Monday',15)},
    {...tide,preferred:namedDay('Monday',5)},{...light,preferred:namedDay('Sunday',20)}]};
  expect((await tool.execute('weekly',weekly)).details).toMatchObject({calendar:'named_weekdays',
    events:[{scheduled:namedDay('Sunday',1435,0)},{scheduled:namedDay('Monday',5)},{scheduled:namedDay('Sunday',20)}]});
  await expect(tool.execute('mixed-clock',{...weekly,deadlines:[cutoff]})).rejects.toMatchObject({code:'STORY_SCHEDULE_CLOCK_MISMATCH'});
  await expect(tool.execute('cutoff',{...input,deadlines:[{...cutoff,eventId:'missing'}]}))
    .rejects.toMatchObject({code:'STORY_SCHEDULE_EVENT_UNKNOWN'});
  await expect(tool.execute('plan',{...input,events:[{...key,quote:'Different text'},tide,light]}))
    .rejects.toMatchObject({code:'REVIEW_SOURCE_MISMATCH',failures:[{item:'key',sourceId:'scene'}],numberedSources:{scene:`1\t${source}`}});
  const {quote:literal,...keyAddress}=key;
  const selected=(await tool.execute('source-line',{...input,events:[{...keyAddress,sourceLine:1},tide,light]})).details;
  expect(selected).toMatchObject({status:'feasible',events:[{quote:source,sourceLine:1},{id:'tide'},{id:'light'}]});
});

it('returns computed quantities to a sourced reviewer before recording its finding',async()=>{
  const source='Monthly income: 12000. Expenses: 5000, 3000, 3000, 6000. Claimed deficit: 2000. Stamp: e\u0301🚲.';
  const requests:any[]=[];
  const calculations=[
    {operation:'add',values:[12000,-5000,-3000,-3000,-6000]},
    {operation:'divide',values:[18,6]},
    {operation:'multiply',values:[30,12,500]},
  ];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const call=(name:string,args:unknown,id:string)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
    let calls;
    if(requests.length===1)calls=[...calculations.map((input,index)=>call('calculate_review_values',input,'calc-'+index)),
      call('measure_review_quote',{sourceId:'ledger',quote:'e\u0301🚲',compareWith:{sourceId:'copy',quote:'🚲e\u0301🚲!'}},'lettering')];
    else if(requests.length===2){
      const results=body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
      expect(results.slice(0,3).map((r:any)=>r.result)).toEqual([-5000,3,180000]);
      expect(results.slice(0,3).map((r:any)=>({operation:r.operation,values:r.values}))).toEqual(calculations);
      expect(results[3]).toEqual({kind:'review_quote_measurement',sourceId:'ledger',quote:'e\u0301🚲',graphemes:['e\u0301','🚲'],graphemeCount:2,
        comparison:{sourceId:'copy',quote:'🚲e\u0301🚲!',graphemes:['🚲','e\u0301','🚲','!'],graphemeCount:4,sharedGraphemes:['e\u0301','🚲']}});
      calls=[call('record_review_observation',{code:'BALANCE',assessment:'issue',summary:'The listed expenses exceed income by5000.',sourceRefs:[{sourceId:'ledger',startLine:1,endLine:1}]},'finding')];
    }else calls=[call('submit_calculated_review',{summary:'Balance checked.',observationCodes:['BALANCE']},'finish')];
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:calls}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    class Reviewer extends BaseAgent{
      get name(){return 'calculation-review';}
      review(){return this.submitSourcedReview([{role:'user',content:source}],new Map([['ledger',source],['copy','The copied mark: 🚲e\u0301🚲!']]),{name:'submit_calculated_review',label:'Review',description:'Submit the sourced review.'},{maxTokens:1024});}
    }
    const review=await new Reviewer({client,model:'fixture',projectRoot:'/tmp'}).review();
    expect(requests).toHaveLength(3);
    const budgets=requests.map(request=>request.messages.flatMap((message:any)=>String(message.content??'').split('\n')).flatMap((line:string)=>{try{const value=JSON.parse(line);return value.workerBudget?[value.workerBudget]:[];}catch{return[];}}));
    expect(budgets).toEqual([1,2,3].map(response=>[{response,maxResponses:16,remainingResponses:16-response,finalTool:'submit_calculated_review'}]));
    expect(review.result.observations).toMatchObject([{code:'BALANCE',assessment:'issue',sourceRefs:[{sourceId:'ledger',quote:source}]}]);
    const quoted=createReviewQuoteTool(new Map([['mark','e\u0301 ©️ ©']]));
    await expect(quoted.execute('missing',{sourceId:'mark',quote:'é'})).rejects.toMatchObject({code:'REVIEW_SOURCE_MISMATCH'});
    await expect(quoted.execute('partial',{sourceId:'mark',quote:'e'})).rejects.toMatchObject({code:'REVIEW_QUOTE_PARTIAL_GRAPHEME'});
    expect((await quoted.execute('whole',{sourceId:'mark',quote:'©'})).details).toMatchObject({graphemeCount:1,graphemes:['©']});
    await expect(createReviewCalculationTool().execute('undefined',{operation:'divide',values:[1,0]})).rejects.toMatchObject({code:'REVIEW_CALCULATION_UNDEFINED'});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);

it('reserves time to record unanswered checks after repeated source lookups',async()=>{
  const source='The east gallery opens in May. The west gallery opens in June.';
  const questions=['When does the east gallery open?','When does the west gallery open?'];
  const recorded:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const tools=body.tools.map((tool:{function:{name:string}})=>tool.function.name);
    let name:string,args:unknown;
    if(!recorded.length || tools.length===1 && tools[0]==='record_review_observation'){
      name='record_review_observation';
      const code='check_'+(recorded.length+1);
      args={code,assessment:'observation',summary:recorded.length?'June':'May',sourceRefs:[{sourceId:'catalog',startLine:1,endLine:1}]};
      recorded.push(code);
    }else if(recorded.length===1){
      name='measure_review_quote';args={sourceId:'catalog',quote:'June'};
    }else{
      name='submit_catalog_reading';args={summary:'Both openings were located.',observationCodes:recorded};
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{type:'function',id:'call-'+body.messages.length,function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    class Reader extends BaseAgent{
      get name(){return 'catalog-reader';}
      read(){return this.submitSourcedReview([{role:'user',content:source}],new Map([['catalog',source]]),
        {name:'submit_catalog_reading',label:'Review catalog',description:'Return the recorded findings.'},{maxTokens:1024,requiredChecks:new Map(questions.map((question,i)=>[`check_${i+1}`,question]))});}
    }
    const {result}=await new Reader({client,model:'fixture',projectRoot:'/tmp'}).read();
    expect(result.observations).toMatchObject(questions.map(reviewQuestion=>({reviewQuestion,sourceRefs:[{sourceId:'catalog',quote:source}]})));
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},15000);
