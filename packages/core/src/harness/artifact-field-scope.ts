import {AsyncLocalStorage} from "node:async_hooks";
import {isDeepStrictEqual} from "node:util";
import {readArtifactRevision} from "./artifact-reader.js";
import {recordExecutionEvidence} from "./execution-evidence.js";
import type {ArtifactFieldScope} from "./contracts.js";

const storage=new AsyncLocalStorage<{scope:ArtifactFieldScope;values:Record<string,unknown>;current:Record<string,unknown>}>();

export function fieldScopeFor(workId:string,path:string){
  const entry=storage.getStore();
  return entry?.scope.workId===workId && entry.scope.path===path ? entry.scope : undefined;
}

export async function withArtifactFieldScope<T>(root:string,scope:ArtifactFieldScope|undefined,task:()=>Promise<T>):Promise<T>{
  if(!scope || (!scope.protectedFields.length && !scope.requiredSourceFields.length))return task();
  const source=await readArtifactRevision({projectRoot:root,...scope});
  if(source.revision.path!==scope.path)throw Object.assign(new Error("The field permission points to a different artifact."),{code:"ARTIFACT_FIELD_SOURCE_MISMATCH"});
  const values=JSON.parse(source.bytes.toString("utf8"));
  const current=source.artifact.currentRevisionId===source.revision.id ? values : JSON.parse((await readArtifactRevision({
    projectRoot:root,workId:scope.workId,artifactId:scope.artifactId})).bytes.toString("utf8"));
  return storage.run({scope,values,current},task);
}

/** Field-level generation uses the original edition's protected values. The
 * actual assembled document is what gets reviewed, persisted and exported. */
export function projectArtifactFields<T extends Record<string,unknown>>(workId:string,path:string,proposal:T):T{
  const entry=storage.getStore();
  if(!entry || entry.scope.workId!==workId || entry.scope.path!==path)return proposal;
  const projected={...proposal};
  const changed=[];
  for(const {field} of entry.scope.protectedFields){
    if(!Object.hasOwn(entry.values,field)||!Object.hasOwn(proposal,field))throw Object.assign(new Error("The protected field is absent from the selected document."),{code:"ARTIFACT_FIELD_MISSING",field});
    if(!isDeepStrictEqual(entry.values[field],proposal[field]))changed.push(field);
    Object.assign(projected,{[field]:entry.values[field]});
  }
  recordExecutionEvidence("artifact-field-scope-applied",{workId,path,sourceRevision:entry.scope.revisionId,protectedFields:entry.scope.protectedFields,discardedProposalFields:changed});
  return projected;
}

export function assertArtifactFieldsUnchanged(workId:string,path:string,document:unknown,fromGenericEditor=false){
  const entry=storage.getStore();
  if(!entry || entry.scope.workId!==workId || entry.scope.path!==path)return;
  const fields=entry.scope.protectedFields.filter(({field})=>!document || typeof document!=="object" ||
    !isDeepStrictEqual(entry.values[field],(document as Record<string,unknown>)[field]));
  if(fromGenericEditor && document && typeof document==="object"){
    assertFieldSources(entry.scope,entry.current,document as Record<string,unknown>,[]);
  }
  if(fields.length)throw Object.assign(new Error("This edit changes fields the author protected."),{code:"ARTIFACT_FIELDS_PROTECTED",
    recovery:{action:"workspace__read",parameters:{workId,artifactId:entry.scope.artifactId,revisionId:entry.scope.revisionId},fields}});
}

/** Check the accepted values under the Work lock before constructing a write,
 * so an older request cannot restore over someone else's newer edit. */
export async function assertFieldBaselineCurrent(root:string,workId:string,path:string){
  const entry=storage.getStore();
  if(!entry || entry.scope.workId!==workId || entry.scope.path!==path)return;
  const current=await readArtifactRevision({projectRoot:root,workId,artifactId:entry.scope.artifactId});
  const now=current.revision.id===entry.scope.revisionId?entry.values:JSON.parse(current.bytes.toString("utf8"));
  entry.current=now;
  const changed=entry.scope.protectedFields.filter(({field})=>!isDeepStrictEqual(now[field],entry.values[field]));
  if(changed.length)throw Object.assign(new Error("Protected fields changed in a newer accepted version."),{
    code:"ARTIFACT_FIELD_BASELINE_CHANGED", recovery:{action:"workspace__read",
      parameters:{workId,artifactId:entry.scope.artifactId,revisionId:current.revision.id},changed,baseline:entry.scope.revisionId}});

}

function assertFieldSources(scope:ArtifactFieldScope,current:Record<string,unknown>,proposed:Record<string,unknown>,sourced:readonly string[]){
  const missing=scope.requiredSourceFields.filter(({field})=>!sourced.includes(field) && !isDeepStrictEqual(proposed[field],current[field]));
  if(missing.length)throw Object.assign(new Error("These fields require the source requested by the author."),{code:"ARTIFACT_FIELD_REQUIRES_SOURCE",fields:missing});
}
export function assertProposedFieldSources(workId:string,path:string,proposed:Record<string,unknown>,sourced:readonly string[]){
  const entry=storage.getStore();
  if(entry && entry.scope.workId===workId && entry.scope.path===path)assertFieldSources(entry.scope,entry.current,proposed,sourced);
}
