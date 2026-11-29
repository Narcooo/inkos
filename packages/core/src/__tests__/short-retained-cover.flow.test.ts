import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {expect,it} from 'vitest';
import {createLLMClient} from '../llm/provider.js';
import {validatedArtifactWrites} from '../harness/artifact-validation.js';
import {PipelineRunner} from '../pipeline/runner.js';
import {makeShortSalesPackage,renderShortFictionSalesPackage} from '../agents/short-fiction.js';
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {createShortProductionStageTools} from '../harness/tools/short-production.js';
import {executeExplicitCapabilityTool} from '../harness/explicit-action.js';
import {withArtifactFieldScope} from '../harness/artifact-field-scope.js';
import {RequestDeliveryLedger} from '../agent/request-delivery.js';

it('reads a pinned cover, changes only its sales description and invalidates the receipt after the image changes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-retained-cover-'));
  const makeImage=(background:string)=>sharp({create:{width:450,height:600,channels:3,background}}).png().toBuffer();
  const originalImage=await makeImage('navy'), replacementImage=await makeImage('white');
  const rewriteRequest='Write a new cover caption from the finished image.';
  const combinedRequest='Revise the synopsis and pitches and replace the artwork description.';
  let combined=false;
  const correctionRequest='Calibrate only the registered cover description.';
  let checkCorrection=false, recorded=false, sawImageFeedback=false;
  const previous=makeShortSalesPackage({title:'Harbor',intro:'Ada waits on the quay.',sellingPoints:['She chooses to wait.'],coverPrompt:'An old proposed layout.'});
  const draft={storyTitle:'Harbor',rawContent:'',chapters:[{number:1,title:'The quay',content:'Ada waits on the quay.',charCount:5}]};
  const calls:string[]=[];
  const initialReads:Array<{budget:number;messages:string}>=[];
  let failReview = false;
  const description='A dark blue portrait cover, observed at both sizes.';
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());
    let name=body.tools[0].function.name;calls.push(name);
    let args;
    if(name==='submit_registered_cover_description'){
      if(initialReads.length<2){
        initialReads.push({budget:body.max_tokens??body.max_completion_tokens,messages:JSON.stringify(body.messages)});
        if(initialReads.length===1){
          res.writeHead(200,{'Content-Type':'application/json'});
          res.end(JSON.stringify({choices:[{finish_reason:'length',message:{role:'assistant',content:null,reasoning_content:'Inspecting the supplied pixels.'}}]}));
          return;
        }
      }
      const prompt=body.messages.at(-1).content.find((block:any)=>block.type==='text');
      const input=JSON.parse(prompt.text);
      const rewrite=input.authorRequest===rewriteRequest || input.authorRequest===combinedRequest;
      if(checkCorrection){
        expect(input.authorRequest).toBe(correctionRequest);
        expect(input.drawingPassages.map((p:{content:string;current:boolean})=>[p.content,p.current])).toEqual([
          ['Ada waits.',true],['Hold the ferry.',false],
        ]);
        if(input.reviewFindings){
          expect(input.reviewFindings).toMatchObject([{code:'mark-direction',references:[
            {sourceId:'cover-brief',quote:'The mark faces left.'},{sourceId:'cover-brief',quote:'That same mark faces right.'}]}]);
          sawImageFeedback=true;
        }
      }else{
      expect(input).toEqual(rewrite
        ? {authorRequest:combined?combinedRequest:rewriteRequest,storyTitle:'Harbor',synopsis:'Ada returns to the quay.',images:['phoneThumbnail','registeredOriginal']}
        : {authorRequest:'Update the sales package to describe the registered cover.',previousDescription:previous.coverPrompt,images:['phoneThumbnail','registeredOriginal']});
      }
      const images=body.messages.flatMap((m:any)=>Array.isArray(m.content)?m.content.filter((c:any)=>c.type==='image_url'):[]);
      const bytes=images.map((c:any)=>Buffer.from(c.image_url.url.split(',')[1],'base64'));
      expect(bytes).toHaveLength(2);expect(await sharp(bytes[0]).metadata()).toMatchObject({width:225,height:300});
      expect(bytes[1]).toEqual(rewrite||checkCorrection?replacementImage:originalImage);
      args={description:checkCorrection?(sawImageFeedback?'Plain white artwork.':'The mark faces left. That same mark faces right.'):combined?'A white field fills the portrait.':rewrite?'A pale cover.':description};
    } else if(name==='submit_revised_sales_copy'){
      expect(Object.keys(body.tools[0].function.parameters.properties).sort()).toEqual(['intro','sellingPoints']);
      args=combined?{intro:'An empty quay.',sellingPoints:['One last crossing.']}:{intro:'Ada returns to the quay.',sellingPoints:['Ada chooses to return.']};
    } else if(name==='submit_short_package_review'){
      if (failReview) {
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({choices:[{finish_reason:'length',message:{role:'assistant',content:'partial'}}]}));
        return;
      }
      if(checkCorrection && !sawImageFeedback && !recorded){
        name="record_review_observation";recorded=true;
        args={code:"mark-direction",category:"quality",assessment:"issue",summary:"The same mark cannot face both directions.",
          sourceRefs:[{sourceId:"cover-brief",quote:"The mark faces left."},{sourceId:"cover-brief",quote:"That same mark faces right."}]};
      }else args={summary:'Read current sales and manuscript.',observationCodes:checkCorrection&&recorded&&!sawImageFeedback?['mark-direction']:[]};
    } else {res.writeHead(400);res.end();return;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[
      {type:'function',id:'cover-'+calls.length,function:{name,arguments:JSON.stringify(args)}}]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await saveWorkManifest(root,createWorkManifest({id:'harbor',title:'Harbor',profileId:'short-fiction',language:'en'}));
    await mkdir(join(root,'works/harbor/source'),{recursive:true});
    const files:Record<string,string|Buffer>={'outline/v001.md':'Ada waits.', 'final/short-story.json':JSON.stringify(draft),
      'final/cover.png':originalImage,'final/sales-package.json':JSON.stringify(previous),'final/sales-package.md':renderShortFictionSalesPackage(previous,'en'),
      'production-state.json':JSON.stringify({version:2,intent:'Ada waits.',target:{chapterCount:1,charsPerChapter:5,language:'en'},stages:{}})};
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:'harbor',accept:true,writes:Object.entries(files).map(([name,content])=>({relativePath:'works/harbor/source/'+name,content}))});
    const artifact=(path:string)=>work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/'+path))!;
    const cover=artifact('final/cover.png'),manuscript=artifact('final/short-story.json');
    const client=createLLMClient({configSource:'studio',service:'custom',provider:'openai',model:'vision-fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const pipeline=new PipelineRunner({client,projectRoot:root,model:'vision-fixture'}),tool=createShortProductionStageTools(pipeline,root,'harbor').find(t=>t.name==='package_short_fiction')!;
    expect(() => validatedArtifactWrites(work,'source/final/sales-package.md','uncommitted')).toThrow(expect.objectContaining({
      code:'ARTIFACT_DERIVED',recovery:{action:'workspace__read',parameters:{workId:'harbor',
        artifactId:artifact('final/sales-package.json').id,revisionId:artifact('final/sales-package.json').currentRevisionId},
        edits:[{fields:['intro','sellingPoints'],action:'short-fiction__package_short_fiction',parameters:{workId:'harbor',reviseSalesCopyOnly:true}},
          {fields:['coverPrompt'],action:'short-fiction__package_short_fiction',parameters:{workId:'harbor',
            retainedCoverDescription:{artifactId:cover.id,revisionId:cover.currentRevisionId}}}],reason:expect.any(String)},
    }));
    const request='Update the sales package to describe the registered cover.';
    const execute=()=>executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:request,tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',retainedCoverDescription:{artifactId:cover.id,revisionId:cover.currentRevisionId}}});
    const result=await execute();
    expect(initialReads[1]!.messages).toBe(initialReads[0]!.messages);
    expect(initialReads[1]!.budget).toBeGreaterThan(initialReads[0]!.budget);
    expect(calls).toEqual(['submit_registered_cover_description','submit_registered_cover_description','submit_short_package_review']);
    const expected=makeShortSalesPackage({...previous,coverPrompt:description});
    const freshReview=result.operationReceipts!.find(receipt=>receipt.operation==='review');
    expect(freshReview?.sources).toEqual([{workId:'harbor',artifactId:artifact('final/sales-package.md').id,
      revisionId:result.operationReceipts!.find(receipt=>receipt.operation==='package')!.sources[0]!.revisionId}]);
    expect(JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'))).toEqual(expected);
    expect(await readFile(join(root,'works/harbor/source/final/sales-package.md'),'utf8')).toBe(renderShortFictionSalesPackage(expected,'en')+'\n');
    const current=await loadWorkManifest(root,'harbor');const storedCover=current.artifacts.find(a=>a.id===cover.id)!;
    expect(storedCover.revisions).toEqual(cover.revisions);expect(current.artifacts.find(a=>a.id===manuscript.id)!.revisions).toEqual(manuscript.revisions);
    const state=JSON.parse(await readFile(join(root,'works/harbor/source/production-state.json'),'utf8'));
    expect(state.stages.package.retainedCover).toMatchObject({artifactId:cover.id,revisionId:cover.currentRevisionId});
    const edition = new RequestDeliveryLedger(request);
    edition.initialize({generateCoverQuote:request,reviewQuote:null,exportQuote:null});
    await edition.bind(root,{steps:[{id:"generate_cover",targets:[{workId:"harbor",artifactId:cover.id}]}]});
    await edition.record(root,[{operation:"generate_cover",sources:[cover,artifact("final/sales-package.json")].map(a=>({
      workId:"harbor",artifactId:a.id,revisionId:a.currentRevisionId!,
    }))}]);
    await expect(edition.validate(root)).rejects.toMatchObject({code:"REQUEST_DELIVERY_INCOMPLETE"});
    await edition.record(root,result.operationReceipts!);
    await edition.validate(root);
    const ledger=new RequestDeliveryLedger(request);ledger.initialize({packageQuote:request,reviewQuote:null,exportQuote:null});
    await ledger.bind(root,{steps:[{id:'package',targets:[{workId:'harbor',artifactId:artifact('final/sales-package.md').id,version:'current'}]}]});
    await ledger.record(root,result.operationReceipts!);await ledger.validate(root);
    const protectedEdition=ledger.snapshot();
    protectedEdition.fieldScope={workId:'harbor',artifactId:artifact('final/sales-package.json').id,
      revisionId:artifact('final/sales-package.json').currentRevisionId!,path:'source/final/sales-package.json',
      protectedFields:[],requiredSourceFields:[{field:'coverPrompt',quote:'registered cover'}]};
    await new RequestDeliveryLedger(request,protectedEdition).validate(root);
    const ungrounded={...protectedEdition,receipts:protectedEdition.receipts.map(r=>({...r,sources:r.sources.filter(ref=>ref.artifactId!==cover.id)}))};
    await expect(new RequestDeliveryLedger(request,ungrounded).validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE',
      recovery:{action:'short-fiction__package_short_fiction',parameters:{workId:'harbor',retainedCoverDescription:{artifactId:cover.id,revisionId:cover.currentRevisionId}}}});

    const reviseCopy=()=>executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:'Correct the sales copy only.',tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',reviseSalesCopyOnly:true,direction:'Correct the sales copy only.'}});
    const corrected=await reviseCopy();
    expect(corrected.operationReceipts!.find(r=>r.operation==='package')!.sources).toContainEqual(expect.objectContaining({artifactId:cover.id,revisionId:cover.currentRevisionId}));
    const revised=JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'));
    expect(revised).toEqual(makeShortSalesPackage({title:previous.title,coverPrompt:description,intro:'Ada returns to the quay.',sellingPoints:['Ada chooses to return.']}));
    expect(calls).toEqual(['submit_registered_cover_description','submit_registered_cover_description','submit_short_package_review','submit_revised_sales_copy','submit_short_package_review']);
    const callsBeforeSalesRetry=calls.length;
    await expect(edition.validate(root)).rejects.toMatchObject({code:"REQUEST_DELIVERY_INCOMPLETE"});
    failReview=true;
    const failed = await reviseCopy().then(() => null, (error: Error & {code: string; recovery: {parameters: object}}) => error);
    const revisedWork=await loadWorkManifest(root,'harbor');
    const savedMarkdown=revisedWork.artifacts.find(a=>a.id===artifact('final/sales-package.md').id)!;
    const saved={artifactId:savedMarkdown.id,revisionId:savedMarkdown.currentRevisionId};
    expect(failed).toMatchObject({code:'MODEL_OUTPUT_LIMIT',recovery:{parameters:{workId:'harbor',reviewExistingPackage:saved}}});
    const statePath=join(root,'works/harbor/source/production-state.json');
    const checkpoint=JSON.parse(await readFile(statePath,'utf8')).stages.package.savedGeneration;
    expect(checkpoint).toMatchObject({...saved,manuscriptRevisionId:manuscript.currentRevisionId,generationId:expect.any(String)});
    failReview=false;
    const onlyReview=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:'Review the current package.',tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',reviewExistingPackage:saved}});
    expect(onlyReview.operationReceipts!.map(receipt=>receipt.operation)).toEqual(['review']);
    expect(JSON.parse(await readFile(statePath,'utf8')).stages.package.savedGeneration).toEqual(checkpoint);
    const beforeWrongToken=await readFile(statePath);
    await expect(tool.execute('mismatched-generation',{workId:'harbor',reviewExistingPackage:{
      ...saved,revisionId:saved.revisionId!,generationId:'another-operation',
    }})).rejects.toMatchObject({code:'SHORT_PACKAGE_RECOVERY_STALE'});
    expect(await readFile(statePath)).toEqual(beforeWrongToken);
    const review=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:'Review the saved package.',tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:failed!.recovery.parameters});
    expect(review.operationReceipts!.map(receipt=>receipt.operation)).toEqual(['package','review']);
    expect(review.operationReceipts![1]!.sources).toEqual([{workId:'harbor',...saved}]);
    expect((await loadWorkManifest(root,'harbor')).artifacts.find(a=>a.id===saved.artifactId)!.revisions).toEqual(savedMarkdown.revisions);
    expect(calls.slice(callsBeforeSalesRetry)).toEqual(['submit_revised_sales_copy','submit_short_package_review','submit_short_package_review','submit_short_package_review']);
    const oldMarkdown=artifact('final/sales-package.md');
    await expect(tool.execute('stale-review',{workId:'harbor',reviewExistingPackage:{
      artifactId:oldMarkdown.id,revisionId:oldMarkdown.currentRevisionId!,
    }})).rejects.toMatchObject({code:'ARTIFACT_REVISION_CONFLICT'});
    await syncWorkSourceArtifacts({projectRoot:root,workId:'harbor',accept:true,writes:[{relativePath:'works/harbor/source/final/cover.png',content:replacementImage}]});
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    await expect(execute()).rejects.toMatchObject({code:'ARTIFACT_REVISION_CONFLICT'});
    await expect(reviseCopy()).rejects.toMatchObject({code:'SHORT_PACKAGE_COVER_CHANGED'});
    expect(calls).toHaveLength(9);
    const latest=(await loadWorkManifest(root,'harbor')).artifacts.find(a=>a.id===cover.id)!;
    const rewritten=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:rewriteRequest,tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',retainedCoverDescription:{artifactId:latest.id,revisionId:latest.currentRevisionId,mode:'rewrite'}}});
    expect(rewritten.operationReceipts![0]!.sources).toContainEqual({workId:'harbor',artifactId:latest.id,revisionId:latest.currentRevisionId});
    expect(JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'))).toEqual(makeShortSalesPackage({...revised,coverPrompt:'A pale cover.'}));
    const beforeCombined=await loadWorkManifest(root,'harbor');
    const jsonId=artifact('final/sales-package.json').id;
    const savedJson=beforeCombined.artifacts.find(a=>a.id===jsonId)!;
    const countBeforeRefusal=calls.length;
    await expect(withArtifactFieldScope(root,{workId:'harbor',path:'source/final/sales-package.json',artifactId:jsonId,
      revisionId:savedJson.currentRevisionId!,protectedFields:['intro','sellingPoints'].map(field=>({field,quote:'Keep the synopsis and pitches.'})),requiredSourceFields:[]},
      ()=>tool.execute('protected-combination',{workId:'harbor',reviseSalesCopyOnly:true,
        retainedCoverDescription:{artifactId:latest.id,revisionId:latest.currentRevisionId!}}))).rejects.toMatchObject({code:'SHORT_PACKAGE_EDIT_OUT_OF_SCOPE'});
    expect(calls).toHaveLength(countBeforeRefusal);
    combined=true;
    const all=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:combinedRequest,tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',reviseSalesCopyOnly:true,retainedCoverDescription:{artifactId:latest.id,revisionId:latest.currentRevisionId,mode:'rewrite'}}});
    const afterCombined=await loadWorkManifest(root,'harbor');
    expect(afterCombined.artifacts.find(a=>a.id===jsonId)!.revisions.length).toBe(beforeCombined.artifacts.find(a=>a.id===jsonId)!.revisions.length+1);
    expect(afterCombined.artifacts.find(a=>a.id===latest.id)).toEqual(latest);
    expect(all.operationReceipts!.map(r=>r.operation)).toEqual(['package','review']);
    expect(JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'))).toEqual(
      makeShortSalesPackage({title:'Harbor',intro:'An empty quay.',sellingPoints:['One last crossing.'],coverPrompt:'A white field fills the portrait.'}));
    const inserted=await syncWorkSourceArtifacts({projectRoot:root,workId:'harbor',accept:true,
      writes:[{relativePath:'works/harbor/source/shore-note.md',content:'At the landing.\nHold the ferry.'}]});
    const oldNote=inserted.artifacts.find(a=>a.revisions.some(r=>r.path==='source/shore-note.md'))!;
    const outline=artifact('outline/v001.md');
    const drawingRequest={version:1,storyReference:{sources:[{artifactId:outline.id,revisionId:outline.currentRevisionId,startLine:1,endLine:1},
      {artifactId:oldNote.id,revisionId:oldNote.currentRevisionId,startLine:2,endLine:2}]}};
    await syncWorkSourceArtifacts({projectRoot:root,workId:'harbor',accept:true,writes:[
      {relativePath:'works/harbor/source/final/cover-request.md',content:['```json',JSON.stringify(drawingRequest),'```'].join('\n')},
      {relativePath:'works/harbor/source/shore-note.md',content:'Depart at noon.'},
    ]});
    checkCorrection=true;
    const fixed=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:correctionRequest,tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},
      parameters:{workId:'harbor',retainedCoverDescription:{artifactId:latest.id,revisionId:latest.currentRevisionId}}});
    expect(sawImageFeedback).toBe(true);
    expect(fixed.operationReceipts!.map(r=>r.operation)).toEqual(['package','review']);
    expect(JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'))).toEqual(
      makeShortSalesPackage({title:'Harbor',intro:'An empty quay.',sellingPoints:['One last crossing.'],coverPrompt:'Plain white artwork.'}));
    const oldHeading=makeShortSalesPackage({...JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8')),title:'Harbour'});
    const imported=await syncWorkSourceArtifacts({projectRoot:root,workId:'harbor',accept:true,writes:[
      {relativePath:'works/harbor/source/final/sales-package.json',content:JSON.stringify(oldHeading,null,2)+'\n'},
      {relativePath:'works/harbor/source/final/sales-package.md',content:renderShortFictionSalesPackage(oldHeading,'en')+'\n'},
    ]});
    const currentSales=imported.artifacts.find(a=>a.id===jsonId)!;
    const priorCalls=calls.length;
    const stale=await tool.execute('old-heading',{workId:'harbor',reviseSalesCopyOnly:true}).then(()=>undefined,error=>error);
    expect(stale).toMatchObject({code:'SHORT_PACKAGE_TITLE_MISMATCH',recovery:{parameters:{workId:'harbor',syncManuscriptTitle:true}}});
    await expect(withArtifactFieldScope(root,{workId:'harbor',path:'source/final/sales-package.json',artifactId:jsonId,
      revisionId:currentSales.currentRevisionId!,protectedFields:[{field:'title',quote:'Keep the sales heading verbatim.'}],requiredSourceFields:[]},
      ()=>tool.execute('protected-heading',stale.recovery.parameters))).rejects.toMatchObject({code:'SHORT_PACKAGE_TITLE_PROTECTED',recovery:{action:'workspace__read'}});
    expect(calls).toHaveLength(priorCalls);
    const aligned=await executeExplicitCapabilityTool({projectRoot:root,workId:'harbor',authorRequest:'Align the archive heading with the book and preserve the creative copy.',tool,
      binding:{capabilityId:'short-fiction',actionId:tool.name,profileId:'short-fiction',risk:'recoverable-write'},parameters:stale.recovery.parameters});
    expect(aligned.operationReceipts!.map(receipt=>receipt.operation)).toEqual(['package','review']);
    expect(calls.slice(priorCalls)).toEqual(['submit_short_package_review']);
    const alignedSales=JSON.parse(await readFile(join(root,'works/harbor/source/final/sales-package.json'),'utf8'));
    expect(alignedSales).toEqual(makeShortSalesPackage({...oldHeading,title:draft.storyTitle}));
    const finalWork=await loadWorkManifest(root,'harbor');
    for(const id of [cover.id,manuscript.id])expect(finalWork.artifacts.find(a=>a.id===id)).toEqual(imported.artifacts.find(a=>a.id===id));
  }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});}
},20000);
