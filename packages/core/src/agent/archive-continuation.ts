import {Type} from "@sinclair/typebox";
import type {ArchiveContinuation, WorkManifest} from "../harness/contracts.js";
import {inspectPackageSources} from "../harness/package-sources.js";
import {readArtifactRevision} from "../harness/artifact-reader.js";
import {loadWorkManifest} from "../harness/work-store.js";
import type {LLMClient} from "../llm/provider.js";
import {runWithAgentTrajectoryRole} from "../llm/agent-trajectory.js";
import {groundAuthorQuotes} from "./author-quote-addresses.js";
import {runWorkerAgentTool} from "./worker-agent.js";

export function previousDeliveryArchive(work:WorkManifest|null|undefined) {
  if(!work)return;
  for(const artifact of work.artifacts){
    const r=artifact.revisions.find(r=>r.id===artifact.currentRevisionId && r.path==="source/exports/delivery.zip");
    if(r)return {workId:work.id,artifactId:artifact.id,revisionId:r.id,path:r.path};
  }
}

export async function interpretArchiveContinuation(root:string,client:LLMClient,source:ArchiveContinuation["source"],authorRequest:string,signal?:AbortSignal):Promise<ArchiveContinuation>{
  let members:ArchiveContinuation["members"]=[];
  let priorManifest:ArchiveContinuation["priorManifest"]={status:"available"};
  let manifestError:unknown;
  try{
    const selected=await readArtifactRevision({projectRoot:root,...source});
    const edition=await inspectPackageSources(selected.work,selected.bytes);
    members=edition.sources.map(({artifactId,path})=>({artifactId,path}));
  }catch(cause){
    const code=(cause as NodeJS.ErrnoException).code;
    if(!code || !["DELIVERY_ARCHIVE_INVALID","ARTIFACT_SNAPSHOT_UNAVAILABLE","ARTIFACT_REVISION_CONFLICT","ARTIFACT_NOT_FOUND","ENOENT"].includes(code))throw cause;
    // A separate, explicitly new export does not consume the old archive.
    manifestError=cause;
    priorManifest={status:"degraded",missingStages:["previous_archive_manifest"],code};
  }
  const decision=await runWithAgentTrajectoryRole("workflow",()=>runWorkerAgentTool(client,client._piModel!.id,[
    {role:"system",content:"Decide whether the author wants one updated edition of the existing downloadable archive with the same components and file representations. Use same_members for a refresh of that delivery, including an update to its contents followed by a complete ZIP in the same form. Use new_selection for a changed set, a different format, a renamed source file, separate additional exports, or an unrelated export. The previous paths are evidence of the accepted delivery format; a structured production source and its reader-facing rendering are different representations. Use only the original author instruction. Cite its exact export wording."},
    {role:"user",content:JSON.stringify({authorRequest,priorManifest,previousMembers:members.map(m=>m.path)})},
  ],{name:"select_archive_continuation",label:"Identify the requested archive edition",description:"Bind the requested edition to its prior member list or identify a new selection.",
    parameters:Type.Object({mode:Type.Union([Type.Literal("same_members"),Type.Literal("new_selection")]),quote:Type.String({minLength:1})},{additionalProperties:false}),

  },{signal,maxTokens:1536}));
  const {quote}=await groundAuthorQuotes(client,authorRequest,{quote:decision.quote},{
    quote:Type.String({description:"Exact original instruction to export the archive in the selected form."}),
  },signal);
  if(!quote)throw Object.assign(new Error("The archive selection has no supporting author instruction."),{code:"DELIVERY_REQUIREMENT_SOURCE_MISMATCH"});
  if(decision.mode==="same_members" && manifestError)throw Object.assign(
    new Error("The requested prior archive cannot supply its member list.",{cause:manifestError}),
    {code:"DELIVERY_ARCHIVE_BASELINE_UNAVAILABLE",source,priorManifest});
  return {source,mode:decision.mode,quote,members,priorManifest};
}

export function sameArchiveMembers(expected:readonly {artifactId:string}[],proposed:readonly {artifactId?:string}[]) {
  const ids=new Set(proposed.map(p=>p.artifactId));
  return expected.length===proposed.length && ids.size===expected.length && expected.every(member=>ids.has(member.artifactId));
}

export async function archiveSelectionError(root:string,edition:ArchiveContinuation) {
  const workId=edition.source.workId,work=await loadWorkManifest(root,workId);
  const sourceRefs=edition.members.map(member=>{
    const artifact=work.artifacts.find(item=>item.id===member.artifactId);
    if(!artifact?.currentRevisionId)throw Object.assign(new Error("An expected archive member has no current edition."),{
      code:"DELIVERY_ARCHIVE_MEMBER_UNAVAILABLE",member,recovery:{action:"workspace__inspect_work",parameters:{workId}}});
    return {artifactId:artifact.id,revisionId:artifact.currentRevisionId};
  });
  const recovery={action:"workspace__export_work_package",workId,parameters:{sourceRefs},reason:"Use the current revisions of the previously delivered components in the requested file formats."};
  const detail={code:"DELIVERY_ARCHIVE_MEMBERS_CHANGED",basis:edition.source,authorQuote:edition.quote,expectedMembers:edition.members,recovery};
  return Object.assign(new Error(JSON.stringify(detail)),detail);
}
