import {Type,type Static} from '@sinclair/typebox';
import {Value} from '@sinclair/typebox/value';
import {sourceLineBodies} from '../utils/source-text.js';
import type {Observation} from '../models/observation.js';

export interface RevisionPassage {
  sourceId:string;
  quote:string;
  firstLine?:number;
}

export const RepairEvidenceRole=Type.Union([Type.Literal("constraint"),Type.Literal("prerequisite"),
  Type.Literal("fulfillment"),Type.Literal("separate_event"),Type.Literal("retelling")]);
const RepairRead=Type.Object({
  chapterNumbers:Type.Array(Type.Integer({minimum:1}),{minItems:1}),
  model:Type.String({minLength:1}),
  facts:Type.Array(Type.Object({
    sourceId:Type.String(),sourceLine:Type.Integer({minimum:1}),quote:Type.String({minLength:1}),act:Type.String({minLength:1}),role:RepairEvidenceRole,
  },{additionalProperties:false})),
},{additionalProperties:false});
export type RepairSourceRead=Static<typeof RepairRead>;
export type RepairSourceFact=RepairSourceRead["facts"][number];

export function restoreRepairReads(value:unknown,chapters:readonly {number:number;title:string;content:string}[],opening?:string):RepairSourceRead[]{
  const invalid=()=>Object.assign(new Error("Saved repair evidence does not match the registered chapter sequence and source lines."),{code:"SHORT_REVISION_EVIDENCE_MISMATCH"});
  if(!Value.Check(Type.Array(RepairRead),value))throw invalid();
  let offset=0;
  for(const batch of value){
    const sources=new Map<string,string[]>();
    if(offset===0 && opening)sources.set("manuscript-opening",sourceLineBodies(opening));
    for(const number of batch.chapterNumbers){
      const chapter=chapters[offset++];
      if(chapter?.number!==number)throw invalid();
      sources.set(`manuscript-chapter-${number}`,sourceLineBodies(chapter.title+"\n"+chapter.content));
    }
    if(batch.facts.some(fact=>sources.get(fact.sourceId)?.[fact.sourceLine-1]!==fact.quote))throw invalid();
  }
  return value;
}

export function revisionEvidence(sources:ReadonlyMap<string,string>, findings:readonly Observation[], feedback:readonly Observation[]) {
  const passages:RevisionPassage[]=[];
  function describe(item:Observation) {
    const passageNumbers=new Set<number>();
    for(const ref of item.sourceRefs ?? []){
      const text=sources.get(ref.sourceId);
      // Reviews can also cite the superseded proposal, references or a comparison edition.
      if(text===undefined)continue;
      let index=passages.findIndex(p=>p.sourceId===ref.sourceId && p.quote===ref.quote);
      if(index<0){
        const offset=text.indexOf(ref.quote);
        if(offset<0 || !ref.quote.length)throw Object.assign(new Error('The review citation does not match the current manuscript.'),{
          code:'REVIEW_SOURCE_MISMATCH',sourceId:ref.sourceId,quote:ref.quote,
        });
        const unique=text.indexOf(ref.quote,offset+1)<0;
        index=passages.push({...ref,...(unique?{firstLine:1+(text.slice(0,offset).match(/\n/g)?.length??0)}:{})})-1;
      }
      passageNumbers.add(index+1);
    }
    return {code:item.code,summary:item.summary,passages:[...passageNumbers]};
  }
  const editionFindings=findings.map(describe);
  const rejectedEffects=feedback.map(describe);
  return {editionFindings,rejectedEffects,passages};
}
