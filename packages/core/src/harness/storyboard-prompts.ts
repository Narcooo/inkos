import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import type {WorkManifest, WorkProfile} from "./contracts.js";
import {readArtifactRevision} from "./artifact-reader.js";
import {artifactDomainOwner} from "./artifact-edit-policy.js";

export const storyboardPath = "source/storyboard.md";
export const promptsPath = "source/image-prompts.md";
export const assetsPath = "source/assets.json";

const Assets = z.object({
  version:z.literal(1), kind:z.literal("storyboard_assets"), projectId:z.string(),
  assets:z.array(z.object({shotId:z.string().min(1),prompt:z.string().min(1)}).passthrough()).min(1),
}).passthrough();

function invalid(code:string,message:string,cause?:unknown) {
  return Object.assign(new Error(message,{cause}),{code});
}

export function hasStoryboardPrompts(work:WorkManifest,profile:WorkProfile){
  return profile.capabilityIds.includes("storyboard") && !artifactDomainOwner(work,storyboardPath,profile)
    && work.artifacts.some(a=>a.revisions.some(r=>r.id===a.currentRevisionId
      && ["source/storyboard-spec.md",assetsPath].includes(r.path)));
}

function parseStoryboardAssets(content:string, workId:string) {
  let assets:z.infer<typeof Assets>;
  try {assets=Assets.parse(JSON.parse(content));}
  catch(cause){throw invalid("STORYBOARD_ASSETS_INVALID","Expected a registered storyboard asset manifest.",cause);}
  if(assets.projectId!==workId || new Set(assets.assets.map(a=>a.shotId)).size!==assets.assets.length){
    throw invalid("STORYBOARD_ASSETS_INVALID","The manifest must identify this Work and each shot exactly once.");
  }
  return assets;
}

/** The producer's numbered list may contain multiple lines per prompt. Use the
 * registered prompt lengths when possible, including for embedded numbered lists. */
function storyboardPromptSlots(markdown:string, assets:ReturnType<typeof parseStoryboardAssets>){
  let offset=0;
  return assets.assets.map((asset,index)=>{
    const prefix=`${index+1}. `;
    if(!markdown.startsWith(prefix,offset))throw invalid("STORYBOARD_PROMPT_LAYOUT_INVALID",`Prompt ${index+1} needs its numbered slot in the registered shot order.`);
    const start=offset+prefix.length;
    const next=index+1===assets.assets.length?undefined:`\n${index+2}. `;
    const knownEnd=start+asset.prompt.length;
    let end:number;
    if(next===undefined){
      end=markdown.endsWith("\n")?markdown.length-1:markdown.length;
      const extra=`\n${index+2}. `;
      if(markdown.indexOf(extra,start)>=0 && !asset.prompt.includes(extra)){
        throw invalid("STORYBOARD_PROMPT_LAYOUT_INVALID","An added shot needs its own asset ID. Change the shot list in the asset manifest.");
      }
    }
    else if(markdown.startsWith(asset.prompt,start)&&markdown.startsWith(next,knownEnd))end=knownEnd;
    else{
      end=markdown.indexOf(next,start);
      if(end<0||markdown.indexOf(next,end+next.length)>=0)throw invalid("STORYBOARD_PROMPT_LAYOUT_INVALID",`Cannot uniquely locate prompt ${index+2} in the registered shot order.`);
    }
    offset=end+1;
    if(markdown[end-1]==="\r" && markdown[end]==="\n")end--;
    const text=markdown.slice(start,end);
    if(!text.trim())throw invalid("STORYBOARD_PROMPT_LAYOUT_INVALID",`Prompt ${index+1} is empty.`);
    return {shotId:asset.shotId,text,start,end};
  });
}

async function readStoryboardSources(root:string,work:WorkManifest) {
  const get=async(path:string)=>{
    const artifact=work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path===path));
    if(!artifact)throw invalid("STORYBOARD_COMPANION_MISSING",`Missing registered storyboard source: ${path}`);
    const source=await readArtifactRevision({projectRoot:root,workId:work.id,artifactId:artifact.id,revisionId:artifact.currentRevisionId!});
    return {path,revisionId:source.revision.id,artifactId:artifact.id,checksum:source.revision.checksum,content:source.bytes.toString("utf8")};
  };
  const [prompts,manifest]=await Promise.all([get(promptsPath),get(assetsPath)]);
  return {prompts,manifest};
}

export async function loadStoryboardPrompts(root:string,work:WorkManifest) {
  const sources=await readStoryboardSources(root,work);
  const assets=parseStoryboardAssets(sources.manifest.content,work.id);
  return {...sources,assets,slots:storyboardPromptSlots(sources.prompts.content,assets)};
}

export type StoryboardPrompts = Awaited<ReturnType<typeof loadStoryboardPrompts>>;

async function assertStoryboardPins(root:string,work:WorkManifest,sources:Pick<StoryboardPrompts,"prompts"|"manifest">){
  for(const pin of [sources.prompts,sources.manifest]){
    const a=work.artifacts.find(a=>a.id===pin.artifactId);
    const bytes=await readFile(join(root,"works",work.id,pin.path));
    if(a?.currentRevisionId!==pin.revisionId||"sha256:"+createHash("sha256").update(bytes).digest("hex")!==pin.checksum){
      throw invalid("ARTIFACT_REVISION_CONFLICT",`The storyboard companion changed during revision: ${pin.path}`);
    }
  }
}

async function storyboardPromptWrites(root:string,work:WorkManifest,sources:StoryboardPrompts,markdown:string, scoped:boolean) {
  await assertStoryboardPins(root,work,sources);
  const slots=storyboardPromptSlots(markdown,sources.assets);
  const changed=slots.filter((slot,i)=>slot.text!==sources.slots[i]!.text).map(s=>s.shotId);
  const inconsistent=slots.filter((slot,i)=>slot.text!==sources.assets.assets[i]!.prompt).map(s=>s.shotId);
  const indexed=scoped?inconsistent.filter(id=>changed.includes(id)):inconsistent;
  const unchangedConflicts=inconsistent.filter(id=>!indexed.includes(id));
  const write=(path:string,content:string)=>({relativePath:join("works",work.id,path),content});
  const writes=markdown===sources.prompts.content?[]:[write(promptsPath,markdown)];
  if(indexed.length){
    const updated={...sources.assets,assets:sources.assets.assets.map((asset,i)=>indexed.includes(asset.shotId)?{...asset,prompt:slots[i]!.text}:asset)};
    writes.push(write(assetsPath,JSON.stringify(updated,null,2)+"\n"));
  }
  return {writes,changedShotIds:changed,indexedShotIds:indexed,unchangedConflicts};
}

export interface StoryboardPromptUpdate {
  sources:StoryboardPrompts; markdown:string;
  disposition:"aligned"|"updated"|"protected_conflict"; reason:string;
}

export async function storyboardCompanionsForWrite(root:string, work:WorkManifest, profile:WorkProfile, path:string, content:string, update?:StoryboardPromptUpdate){
  const empty={writes:[] as Array<{relativePath:string;content:string}>,details:{}};
  if(![storyboardPath,promptsPath,assetsPath].includes(path)||!hasStoryboardPrompts(work,profile))return empty;
  if(path===storyboardPath&&!update)return {...empty,details:{storyboardPrompts:{status:"unverified",source:promptsPath}}};
  if(path===assetsPath){
    const next=parseStoryboardAssets(content,work.id);
    const sources=await readStoryboardSources(root,work);
    await assertStoryboardPins(root,work,sources);
    const projected=renderStoryboardPrompts(next.assets.map(asset=>asset.prompt))+"\n";
    let previous,slots;
    try {
      previous=parseStoryboardAssets(sources.manifest.content,work.id);
      slots=storyboardPromptSlots(sources.prompts.content,previous);
    } catch(error){
      const code=(error as {code?:string}).code;
      if(code!=="STORYBOARD_ASSETS_INVALID"&&code!=="STORYBOARD_PROMPT_LAYOUT_INVALID")throw error;
      // A validated authority revision can repair its own unreadable projection.
      return {writes:[{relativePath:join("works",work.id,promptsPath),content:projected}],
        details:{storyboardPrompts:{status:"repaired",source:assetsPath,previousError:code}}};
    }
    const changed=next.assets.length!==previous.assets.length||next.assets.some((asset,i)=>
      asset.shotId!==previous.assets[i]!.shotId||asset.prompt!==previous.assets[i]!.prompt);
    if(!changed)return empty;
    for(const [i,slot] of slots.entries()){
      const proposed=next.assets.find(asset=>asset.shotId===slot.shotId);
      if(proposed?.prompt===previous.assets[i]!.prompt && slot.text!==previous.assets[i]!.prompt){
        throw invalid("STORYBOARD_PROMPT_SOURCE_CONFLICT",`The registered prompt for ${slot.shotId} diverges from the index. Resolve its wording before projecting the asset edit.`);
      }
    }
    return {writes:[{relativePath:join("works",work.id,promptsPath),content:projected}],
      details:{storyboardPrompts:{status:"projected",source:assetsPath}}};
  }
  const sources=update?.sources??await loadStoryboardPrompts(root,work);
  const result=await storyboardPromptWrites(root,work,sources,update?update.markdown:content,Boolean(update));
  const primary=join("works",work.id,path);
  const missingStages=[
    ...(update?.disposition==="protected_conflict"?["image_prompt_alignment"]:[]),
    ...(result.unchangedConflicts.length?["asset_prompt_alignment"]:[]),
  ];
  return {writes:result.writes.filter(w=>w.relativePath!==primary),details:{storyboardPrompts:{
    status:missingStages.length?"degraded":update?.disposition??"projected",
    ...(missingStages.length?{missingStages}:{}),
    ...(result.unchangedConflicts.length?{unresolvedShotIds:result.unchangedConflicts}:{}),
    ...(update?{reason:update.reason}:{}),
    changedShotIds:result.changedShotIds,indexedShotIds:result.indexedShotIds,
  }}};
}

export function renderStoryboardPrompts(prompts:readonly string[]):string{
  return prompts.map((prompt,i)=>`${i+1}. ${prompt}`).join("\n");
}
