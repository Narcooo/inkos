import {Type, type TSchema} from "@sinclair/typebox";
import type {LLMClient} from "../llm/provider.js";
import {runWithAgentTrajectoryRole} from "../llm/agent-trajectory.js";
import {recordExecutionEvidence} from "../harness/execution-evidence.js";
import {runWorkerAgentTool} from "./worker-agent.js";

/** Offsets refer to the original string; punctuation and whitespace are retained. */
export function addressablePhrases(source:string) {
  const phrases:Array<{start:number;end:number;text:string}>=[];
  for(const sentence of new Intl.Segmenter(undefined,{granularity:"sentence"}).segment(source)){
    for(const part of sentence.segment.matchAll(/[^,，;；\r\n]+[,，;；\r\n]*|[,，;；\r\n]+/gu)){
      const start=sentence.index+part.index;
      phrases.push({start,end:start+part[0].length,text:part[0]});
    }
  }
  return phrases;
}

/** A failed transcription is a claim to locate, never evidence of permission.
 * Ask for addresses only for the unresolved claims and recover the original bytes. */
export async function groundAuthorQuotes<T extends Record<string,string>>(client:LLMClient,source:string,claims:T,definitions:Record<string,TSchema>,signal?:AbortSignal,requiredEvidence:readonly string[]=[]):Promise<T>{
  const unresolved=Object.keys(claims).filter(field=>claims[field] && !source.includes(claims[field]!));
  if(!unresolved.length)return claims;
  // Several obligations can cite one passage. A transcription has a single
  // location independent of how many operations originally cited it.
  const groups=new Map<string,string[]>();
  for(const field of unresolved){
    const transcription=claims[field]!;
    const group=groups.get(transcription);
    if(group)group.push(field);else groups.set(transcription,[field]);
  }
  const passages=[...groups].map(([transcription,fields])=>({id:fields[0]!,transcription,fields}));
  const phrases=addressablePhrases(source);
  const number=Type.Integer({minimum:-1,maximum:phrases.length});
  const parameters=Type.Object(Object.fromEntries(passages.flatMap(({id})=>[[id+"Start",number],[id+"End",number]])),{additionalProperties:false});
  const positions=await runWithAgentTrajectoryRole("workflow",()=>runWorkerAgentTool(client,client._piModel!.id,[
    {role:"system",content:"Locate each proposed transcription in the original author's numbered phrases. This is a source-address task. Select the shortest contiguous range containing the original passage that the transcription represents. Typographic differences can identify the same passage. Preserve its context and qualifications. Never map a statement to a passage with a different meaning, speaker, action, quantity, condition or negation. Return 0 for both numbers if the alleged passage does not exist, or -1 for both if its identity is ambiguous. Do not rewrite the original text."},
    {role:"user",content:JSON.stringify({passages:passages.map(({id,transcription,fields})=>({id,transcription,uses:fields.map(field=>definitions[field]!.description)})),
      original:phrases.map((phrase,i)=>({number:i+1,text:phrase.text}))})},
  ],{name:"locate_author_instruction",label:"Locate original author instructions",description:"Select the supporting phrase range for each field.",parameters,
    validate:r=>{for(const {id:field} of passages){
      const first=r[field+"Start"]!,last=r[field+"End"]!;
      if(last<first || (first<=0 && last!==first))throw Object.assign(new Error("Use an ordered positive range or two matching decision values."),{code:"AUTHOR_QUOTE_RANGE_INVALID",field});
    }return r;},
  },{signal,maxTokens:2048}));
  const resolved:Record<string,string>={...claims};
  const addresses=[];
  for(const {id,fields} of passages){
    const first=positions[id+"Start"]!,last=positions[id+"End"]!;
    if(first===-1 || (first===0 && fields.some(field=>requiredEvidence.includes(field))))throw Object.assign(new Error("The author's instruction cannot be resolved to source evidence."),{code:"AUTHOR_QUOTE_UNRESOLVED",fields});
    for(const field of fields){
      if(first===0){resolved[field]="";addresses.push({field,status:"absent"});continue;}
      const start=phrases[first-1]!.start,end=phrases[last-1]!.end;
      resolved[field]=source.slice(start,end);
      addresses.push({field,status:"located",start,end});
    }
  }
  recordExecutionEvidence("author-quote-addresses-resolved",{addresses});
  return resolved as T;
}
