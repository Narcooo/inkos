import {z} from 'zod';
import {ObservationSchema,type Observation,validateObservationSources} from '../models/observation.js';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';

const range={start:z.number().int().nonnegative(),count:z.number().int().positive()};
export const ReviewQuestionProgressSchema=z.array(z.discriminatedUnion('kind',[
  z.object({...range,kind:z.literal('split')}).strict(),
  z.object({...range,kind:z.literal('reviewed'),summary:z.string(),observations:z.array(ObservationSchema)}).strict(),
]));
type Progress=z.infer<typeof ReviewQuestionProgressSchema>;
export interface QuestionRecovery {
  readonly previous?:Progress;
  readonly save:(progress:Progress)=>Promise<void>;
}
type Review={summary:string;observations:ReadonlyArray<Observation>};

/** Every group reads the complete source. Only the list of required answers is divided. */
export async function reviewQuestionGroups(questions:readonly string[],sources:ReadonlyMap<string,string>,
  read:(questions:readonly string[])=>Promise<Review>,recovery?:QuestionRecovery):Promise<Review>{
  const progress=[...(recovery?.previous??[])];
  const save=async(step:Progress[number])=>{
    progress.push(step);
    await recovery?.save([...progress]);
  };
  const run=async(start:number,count:number):Promise<Review[]>=>{
    const batch=questions.slice(start,start+count);
    const prior=progress.find(p=>p.start===start && p.count===count);
    if(prior?.kind==='reviewed'){
      const answered=prior.observations.flatMap(o=>o.reviewQuestion?[o.reviewQuestion]:[]);
      if(answered.length!==count || !batch.every(question=>answered.includes(question))){
        throw Object.assign(new Error('Saved review answers do not match the requested questions.'),{code:'REVIEW_QUESTION_PROGRESS_MISMATCH'});
      }
      validateObservationSources(prior.observations,sources);
      recordExecutionEvidence("review-question-group-restored",{start,count});
      return [prior];
    }
    if(!prior){
      let review:Review;
      try{review=await read(batch);}
      catch(error){
        if(!(error instanceof Error && 'code' in error && error.code==='MODEL_OUTPUT_LIMIT') || count===1)throw error;
        await save({kind:'split',start,count});
        recordExecutionEvidence('review-questions-split',{code:error.code,start,count,questions:batch});
        return halves(start,count);
      }
      if(count<questions.length)await save({kind:'reviewed',start,count,summary:review.summary,observations:[...review.observations]});
      return [review];
    }
    return halves(start,count);
  };
  async function halves(start:number,count:number):Promise<Review[]>{
    if(count===1)throw Object.assign(new Error('A saved single-question review cannot be subdivided.'),{code:'REVIEW_QUESTION_PROGRESS_MISMATCH'});
    const mid=Math.ceil(count/2);
    const left=await run(start,mid);
    return [...left,...await run(start+mid,count-mid)];
  }
  const reports=await run(0,questions.length);
  if(reports.length===1)return reports[0]!;
  const seen=new Set<string>(),observations:Observation[]=[];
  for(const [group,report] of reports.entries()){
    for(const finding of report.observations){
      if(finding.reviewQuestion){
        observations.push({...finding,code:'check_'+(questions.indexOf(finding.reviewQuestion)+1)});
      }else{
        const signature=JSON.stringify(finding);
        if(seen.has(signature))continue;
        seen.add(signature);
        observations.push({...finding,code:`group_${group+1}_${finding.code}`});
      }
    }
  }
  return {summary:reports.map(report=>report.summary).join('\n\n'),observations};
}
