import {mkdtemp, mkdir, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {once} from "node:events";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it} from "vitest";
import {Type} from "@sinclair/typebox";
import {groundAuthorQuotes} from "../agent/author-quote-addresses.js";
import {createLLMClient} from "../llm/provider.js";
import {RequestDeliveryLedger, interpretDeliveryRequirements} from "../agent/request-delivery.js";
import {createWorkManifest,saveWorkManifest} from "../harness/work-store.js";
import {syncWorkSourceArtifacts} from "../harness/source-sync.js";
import {validatedArtifactWrites} from "../harness/artifact-validation.js";
import {existingSalesSource} from "../harness/package-field-edits.js";
import {withArtifactFieldScope,projectArtifactFields,assertFieldBaselineCurrent,assertProposedFieldSources} from "../harness/artifact-field-scope.js";
import {makeShortSalesPackage,renderShortFictionSalesPackage} from "../agents/short-fiction.js";

it("binds protected fields to the original edition through interpretation, edits and request restoration",async()=>{
  const root=await mkdtemp(join(tmpdir(),"inkos-package-fields-")),workId="glen",path="source/final/sales-package.json";
  const original=makeShortSalesPackage({title:"Glen",intro:"The winding road.",sellingPoints:["A hard choice."],coverPrompt:"A painted valley."});
  const keep="Keep the synopsis exactly as written",pixels="describe the registered cover";
  const request=keep+", refine the selling points, and "+pixels+".";
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const x of req)chunks.push(x);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const tool=body.tools[0].function;
    const answers=Object.fromEntries(Object.keys(tool.parameters.properties).map(field=>[field,""]));
    if(tool.name==="verify_field_permission"){
      Object.assign(answers,{decision:"revise",quote:pixels});
    }else if(tool.name==="locate_author_instruction"){
      for(const key of Object.keys(answers))Object.assign(answers,{[key]:key.startsWith("preserveIntro")?1:0});
    }else{
      Object.assign(answers,{editSubjects:[],currentReviewSubjects:[],packageQuote:"refine the selling points",preserveIntro:"Keep the summary exactly as written",
        imageBasis:pixels,preserveBrief:pixels,generateCoverQuote:"Generate new artwork."});
    }
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",
      message:{role:"assistant",tool_calls:[{type:"function",id:"interpret",function:{name:tool.name,arguments:JSON.stringify(answers)}}]}}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    await saveWorkManifest(root,createWorkManifest({id:workId,title:"Glen",profileId:"short-fiction",language:"en"}));
    await mkdir(join(root,"works",workId,"source"),{recursive:true});
    const save=(value:typeof original)=>syncWorkSourceArtifacts({projectRoot:root,workId,accept:true,writes:[
      {relativePath:join("works",workId,path),content:JSON.stringify(value)},
      {relativePath:join("works",workId,"source/final/sales-package.md"),content:renderShortFictionSalesPackage(value,"en")+"\n"}]});
    const baseline=await save(original),source=existingSalesSource(baseline)!;
    const client=createLLMClient({configSource:"studio",model:"fixture",service:"custom",provider:"openai",apiKey:"fixture",stream:false,
      baseUrl:"http://127.0.0.1:"+(server.address() as {port:number}).port+"/v1",apiFormat:"chat",thinkingBudget:0});
    await expect(groundAuthorQuotes(client,request,{protectedAction:"A disputed transcription."},
      {protectedAction:Type.String()},undefined,["protectedAction"])).rejects.toMatchObject({code:"AUTHOR_QUOTE_UNRESOLVED"});
    const ledger=new RequestDeliveryLedger(request);
    ledger.initialize(await interpretDeliveryRequirements(client,request,undefined,source));
    const pending=new RequestDeliveryLedger(request,ledger.snapshot());
    expect(pending.hasDisputedFieldPermissions).toBe(true);
    await pending.resolveFieldPermissions(client);
    const restored=new RequestDeliveryLedger(request,pending.snapshot());
    expect(restored.hasDisputedFieldPermissions).toBe(false);
    expect(restored.fieldScope?.permissionDecisions).toEqual([{field:"coverPrompt",decision:"revise",quote:pixels}]);
    expect(restored.fieldScope).toMatchObject({...source,protectedFields:[{field:"intro",quote:request.slice(0,request.indexOf(",")+1)}],requiredSourceFields:[{field:"coverPrompt",quote:pixels}]});
    expect(restored.snapshot().steps.map(step=>step.operation)).toEqual(["package"]);
    const keepBrief="Keep the existing artwork description unchanged.";
    const preserveRequest="Update the selling points. "+keepBrief;
    const historic=new RequestDeliveryLedger(preserveRequest);
    historic.initialize({packageQuote:"Update the selling points.",reviewQuote:null,exportQuote:null,
      fieldScope:{...source,protectedFields:[{field:"coverPrompt",quote:keepBrief}],requiredSourceFields:[{field:"coverPrompt",quote:keepBrief}],
        permissionDecisions:[{field:"coverPrompt",decision:"preserve",quote:keepBrief}]}});
    const savedPreserve=historic.snapshot();
    expect(savedPreserve.fieldScope?.requiredSourceFields).toEqual([]);
    savedPreserve.fieldScope!.requiredSourceFields=[{field:"coverPrompt",quote:keepBrief}];
    const recovered=new RequestDeliveryLedger(preserveRequest,savedPreserve);
    expect(recovered.fieldScope?.requiredSourceFields).toEqual([]);
    expect(recovered.fieldScope?.protectedFields).toEqual([{field:"coverPrompt",quote:keepBrief}]);
    const sales=baseline.artifacts.find(a=>a.revisions.some(r=>r.path==="source/final/sales-package.md"))!;
    await recovered.bind(root,{steps:[{id:"package",targets:[{workId,artifactId:sales.id}]}]});
    await recovered.record(root,[{operation:"package",sources:[{workId,artifactId:sales.id,revisionId:sales.currentRevisionId!}]}]);
    await expect(recovered.validate(root)).resolves.toBeUndefined();
    await withArtifactFieldScope(root,restored.fieldScope,async()=>{
      const proposed={...original,intro:"Changed introduction.",sellingPoints:["A harder choice."],coverPrompt:"Two hills."};
      const scoped=projectArtifactFields(workId,path,proposed);
      expect(scoped.intro).toBe(original.intro);expect(scoped.sellingPoints).toEqual(proposed.sellingPoints);
      expect(()=>assertProposedFieldSources(workId,path,scoped,[])).toThrow(expect.objectContaining({code:"ARTIFACT_FIELD_REQUIRES_SOURCE"}));
      assertProposedFieldSources(workId,path,scoped,["coverPrompt"]);
      expect(()=>validatedArtifactWrites(baseline,path,JSON.stringify({...original,intro:"An unauthorized replacement."})))
        .toThrow(expect.objectContaining({code:"ARTIFACT_FIELDS_PROTECTED"}));
      await assertFieldBaselineCurrent(root,workId,path);
      await save(makeShortSalesPackage({...original,intro:"Changed by another request."}));
      await expect(assertFieldBaselineCurrent(root,workId,path)).rejects.toMatchObject({code:"ARTIFACT_FIELD_BASELINE_CHANGED"});
    });
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
});
