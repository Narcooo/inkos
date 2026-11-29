import {once} from "node:events";
import {createServer} from "node:http";
import {mkdir, mkdtemp, readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createHash} from "node:crypto";
import sharp from "sharp";
import {expect,it} from "vitest";
import {createLLMClient} from "../llm/provider.js";
import {PipelineRunner} from "../pipeline/runner.js";
import {createArtifactMethodTools} from "../harness/tools/artifact-methods.js";
import {executeExplicitCapabilityTool} from "../harness/explicit-action.js";
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from "../harness/work-store.js";
import {syncWorkSourceArtifacts} from "../harness/source-sync.js";

it("reviews the selected historical pixels and a text reference, persisting the inspected crop without adopting the image",async()=>{
  const root=await mkdtemp(join(tmpdir(),"inkos-image-review-"));
  const id="studio",path="works/studio/source/";
  const image=await sharp({create:{width:300,height:400,channels:3,background:"#225544"}}).png().toBuffer();
  const later=await sharp({create:{width:300,height:400,channels:3,background:"#ccaa44"}}).png().toBuffer();
  const rect={left:60,top:75,width:70,height:80};
  const crop=await sharp(image).extract(rect).png().toBuffer();
  let referenceId="",sawOriginal=false,sawDetail=false,calls=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const x of req)chunks.push(x);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const checkImages=(part:unknown)=>{
      if(!part || typeof part!=="object")return;
      const data=(part as {image_url?:{url:string}}).image_url?.url;
      if(data){const bytes=Buffer.from(data.split(",")[1]!,"base64");sawOriginal ||= bytes.equals(image);sawDetail ||= bytes.equals(crop);}
      Object.values(part).forEach(checkImages);
    };
    checkImages(body.messages);
    const name=calls++===0?"inspect_image_region":"submit_image_review";
    const args=name==="inspect_image_region"?rect:{summary:"Surface checked.",findings:[{
      assessment:"issue",finding:"The selected surface differs from the requested finish.",view:"detail-1",
      references:[{sourceId:referenceId,startLine:1,endLine:1}],
    }]};
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{
      id:"review-"+calls,type:"function",function:{name,arguments:JSON.stringify(args)},
    }]}}]}));
  });server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    await saveWorkManifest(root,createWorkManifest({id,title:"Festival",language:"en",profileId:"short-fiction"}));
    await mkdir(join(root,path),{recursive:true});
    const initial=await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:[
      {relativePath:path+"banner.png",content:image},{relativePath:path+"brief.md",content:"Display a yellow banner."},
    ]});
    const selected=initial.artifacts.find(a=>a.kind==="image")!;
    referenceId=initial.artifacts.find(a=>a.id!==selected.id)!.id;
    const changed=await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,writes:[{relativePath:path+"banner.png",content:later}]});
    const client=createLLMClient({model:"fixture",service:"custom",configSource:"studio",provider:"openai",apiKey:"fixture",apiFormat:"chat",stream:false,
      baseUrl:"http://127.0.0.1:"+(server.address() as {port:number}).port+"/v1",thinkingBudget:0});
    const review=createArtifactMethodTools(new PipelineRunner({projectRoot:root,client,model:"fixture"}),root,id)[0]!;
    const instruction="Compare the banner with the design brief.";
    const currentImage=changed.artifacts.find(a=>a.id===selected.id)!;
    await expect(executeExplicitCapabilityTool({projectRoot:root,workId:id,tool:review,
      binding:{profileId:"short-fiction",capabilityId:"workspace",actionId:review.name,risk:"recoverable-write"},
      parameters:{artifactId:referenceId,referenceArtifactIds:[selected.id],instruction}})).rejects.toMatchObject({
      code:"ARTIFACT_REVIEW_REFERENCE_UNSUPPORTED",revisionId:currentImage.currentRevisionId,
      recovery:{action:"workspace__review_work_artifact",parameters:{workId:id,artifactId:selected.id,
        revisionId:currentImage.currentRevisionId,referenceArtifactIds:[referenceId],instruction}},
    });
    const result=await executeExplicitCapabilityTool({projectRoot:root,workId:id,tool:review,
      binding:{profileId:"short-fiction",capabilityId:"workspace",actionId:review.name,risk:"recoverable-write"},
      parameters:{artifactId:selected.id,revisionId:selected.currentRevisionId,referenceArtifactIds:[referenceId],instruction:"Review the banner against the design brief."}});
    expect(sawOriginal&&sawDetail).toBe(true);
    expect(result.operationReceipts).toContainEqual({operation:"review",sources:[{workId:id,artifactId:selected.id,revisionId:selected.currentRevisionId}]});
    const data=result.data as {path:string};const saved=JSON.parse(await readFile(join(root,"works",id,data.path),"utf8"));
    expect(saved.imageEvidence.regions).toEqual([{id:"detail-1",rect,checksum:"sha256:"+createHash("sha256").update(crop).digest("hex")}]);
    expect(saved.observations[0]).toMatchObject({assessment:"issue",category:"quality",evidence:["detail-1"],sourceRefs:[{sourceId:referenceId,quote:"Display a yellow banner."}],target:{revisionId:selected.currentRevisionId}});
    expect((await loadWorkManifest(root,id)).artifacts.find(a=>a.id===selected.id)).toEqual(changed.artifacts.find(a=>a.id===selected.id));
  }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});}
});
