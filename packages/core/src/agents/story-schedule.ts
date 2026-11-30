import type {RevisionPassage} from './revision-evidence.js';
import type {AgentTool} from '@mariozechner/pi-agent-core';
import {Type, type Static} from '@sinclair/typebox';
import {Value} from '@sinclair/typebox/value';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';
import {numberSourceLines,sourceLineBodies} from '../utils/source-text.js';

const weekdays = ["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"] as const;
const minuteOfDay=Type.Integer({minimum:0,maximum:1439,description:'Hour × 60 + minute.'});
const time=Type.Union([
  Type.Object({week:Type.Integer({minimum:-10000,maximum:10000,description:'Use week 1 for the story reference week. Every week begins on Monday.'}),
    weekday:Type.Union(weekdays.map(day=>Type.Literal(day))),minuteOfDay},{additionalProperties:false}),
  Type.Object({day:Type.Integer({minimum:-70000,maximum:70000,description:'Use a day offset only for an undated relative clock. The origin is day zero.'}),
    minuteOfDay},{additionalProperties:false}),
]);
const citation={
  sourceId:Type.String({minLength:1}),
  quote:Type.Optional(Type.String({minLength:1,description:'Exact original text. Use either this literal or one numbered source line.'})),
  sourceLine:Type.Optional(Type.Integer({minimum:1,description:'One numbered source line, copied by the host. Omit quote when selecting a line.'})),
};
const event=Type.Object({
  id:Type.String({minLength:1,description:'A unique name for this event or deadline.'}),
  ...citation,
  fixed:Type.Boolean({description:'True for a protected anchor. A flexible event may move within the author’s scope.'}),
  preferred:time,
},{additionalProperties:false});
const precedence=Type.Object({
  predecessorId:Type.String({minLength:1}),successorId:Type.String({minLength:1}),
  minimumMinutes:Type.Integer({minimum:0,maximum:100800000,description:'Required minimum elapsed time. Use zero when simultaneity is allowed.'}),
},{additionalProperties:false});
const parameters=Type.Object({
  origin:Type.String({minLength:1,description:'Identify the story week or the scene that anchors undated offsets. Use named weekdays throughout a dated week schedule.'}),
  events:Type.Array(event,{minItems:2,maxItems:128}),
  deadlines:Type.Array(Type.Object({
    eventId:Type.String({minLength:1,description:'The actual event that must happen by this cutoff.'}),
    latest:time,...citation,
  },{additionalProperties:false}),{maxItems:128,description:'Bind each cutoff directly to its required act. Use an empty list for a sequence with no deadlines.'}),
  requirements:Type.Array(precedence,{maxItems:512}),
},{additionalProperties:false});

interface Edge {from:number; to:number; lag:number}
function atMinute(point:Static<typeof time>){
  const day='weekday' in point ? (point.week-1)*7+weekdays.indexOf(point.weekday) : point.day;
  return day*1440+point.minuteOfDay;
}
function fromMinute(value:number,weekly:boolean){
  const day=Math.floor(value/1440),minuteOfDay=value-day*1440;
  if(!weekly)return {day,minuteOfDay};
  const weekIndex=Math.floor(day/7);
  return {week:weekIndex+1,weekday:weekdays[day-weekIndex*7]!,minuteOfDay};
}

// Propagate latest permitted times backwards, then choose feasible preferred times forwards.
// A relaxation still needed after |V| rounds implies a positive-duration cycle.
function fitSchedule(preferred:number[],fixed:boolean[],edges:Edge[],radius:number) {
  const upper=preferred.map((t,i)=>fixed[i]?t:t+radius);
  const lower=preferred.map((t,i)=>fixed[i]?t:t-radius);
  for(let pass=0;pass<upper.length;pass++){
    let changed=false;
    for(const edge of edges){
      const latest=upper[edge.to]!-edge.lag;
      if(upper[edge.from]!<=latest)continue;
      if(latest<lower[edge.from]!)return {conflict:edge} as const;
      upper[edge.from]=latest;changed=true;
      if(pass===upper.length-1)return {conflict:edge} as const;
    }
    if(!changed)break;
  }
  const times=preferred.map((t,i)=>Math.min(t,upper[i]!));
  for(let pass=1;pass<times.length;pass++){
    let changed=false;
    for(const edge of edges){
      const earliest=times[edge.from]!+edge.lag;
      if(times[edge.to]!>=earliest)continue;
      times[edge.to]=earliest;changed=true;
    }
    if(!changed)break;
  }
  return {times} as const;
}

export function createStoryScheduleTool(sources:ReadonlyMap<string,string>,reviewPassages:readonly RevisionPassage[]=[]):AgentTool{
  return {name:'schedule_story_events',label:'Schedule related story events',parameters,
    description:'Fit a chain of prerequisites to protected dates. When the story names weekdays, enter week and weekday directly on every event and cutoff. Give each event an exact source quotation, a preferred time and whether that time is fixed. List actual actions in events. Put every time limit in deadlines with the ID of the specific action due by then. Use the latest permissible minute on this clock. The calculation minimizes the largest shift from any preferred time. It checks the supplied relationships; use the source to establish their meaning. Source IDs: '+[...sources.keys()].join(', '),
    async execute(_id,raw){
      if(!Value.Check(parameters,raw))throw Object.assign(new Error('Supply named events on one clock and their minimum separations.'),{code:'STORY_SCHEDULE_INVALID'});
      const input=raw as Static<typeof parameters>;
      const {requirements,origin}=input;
      const failures:Array<{sourceId:string; item:string; quote?:string; sourceLine?:number}>=[];
      const resolve=<T extends {sourceId:string; quote?:string; sourceLine?:number}>(item:T,label:string)=>{
        const {sourceId,quote,sourceLine}=item;
        const text=sources.get(sourceId);
        const selected=sourceLine===undefined ? quote : text===undefined ? undefined : sourceLineBodies(text)[sourceLine-1];
        if((quote===undefined)===(sourceLine===undefined) || !selected?.trim() || !text?.includes(selected)) {
          failures.push({item:label,sourceId,quote,sourceLine});
        }
        return {...item,quote:selected};
      };
      const events=input.events.map(e=>resolve(e,e.id));
      const deadlines=input.deadlines.map(d=>resolve(d,d.eventId));
      if(failures.length){
        const numberedSources=Object.fromEntries([...new Set(failures.map(f=>f.sourceId))].filter(id=>sources.has(id))
          .map(id=>[id,numberSourceLines(sources.get(id)!)]));
        const details={code:'REVIEW_SOURCE_MISMATCH',failures,numberedSources,sourceIds:[...sources.keys()],
          instruction:'For each failed item choose one displayed sourceLine and omit quote, or supply one exact quote. Keep the other citations.'};
        throw Object.assign(new Error(JSON.stringify(details)),details);
      }
      const weekly='weekday' in events[0]!.preferred;
      const points=[...events.map(e=>e.preferred),...deadlines.map(d=>d.latest)];
      if(points.some(p=>('weekday' in p)!==weekly))throw Object.assign(
        new Error('Use one clock throughout the proposed schedule: named weekdays of a story week, or undated day offsets.'),{code:'STORY_SCHEDULE_CLOCK_MISMATCH'});
      const calendar=weekly?'named_weekdays':'relative_days';
      const indices=new Map<string,number>();
      events.forEach((e,i)=>{
        if(indices.has(e.id))throw Object.assign(new Error('Give each event a distinct ID.'),{code:'STORY_SCHEDULE_DUPLICATE_EVENT',event:e.id});
        indices.set(e.id,i);
      });
      const edges=requirements.map(link=>{
        const from=indices.get(link.predecessorId),to=indices.get(link.successorId);
        if(from===undefined||to===undefined)throw Object.assign(new Error('Use an existing event at each end of the relationship.'),{code:'STORY_SCHEDULE_EVENT_UNKNOWN',link});
        return {from,to,lag:link.minimumMinutes};
      });
      const preferred=events.map(e=>atMinute(e.preferred)),fixed=events.map(e=>e.fixed);
      const dueEvents=deadlines.map((deadline,i)=>{
        const from=indices.get(deadline.eventId);
        if(from===undefined)throw Object.assign(new Error('Bind the deadline to an existing action.'),{code:'STORY_SCHEDULE_EVENT_UNKNOWN',eventId:deadline.eventId});
        edges.push({from,to:events.length+i,lag:0});
        preferred.push(atMinute(deadline.latest));
        fixed.push(true);
        return from;
      });
      const connected=new Set(edges.flatMap(edge=>[edge.from,edge.to]));
      const independentEvents=events.filter((_,i)=>!connected.has(i)).map(e=>e.id);
      // On a feasible graph at most the sum of all lags separates its extremal anchors.
      let hi=Math.max(...preferred)-Math.min(...preferred)+edges.reduce((sum,e)=>sum+e.lag,0),lo=0;
      const bound=fitSchedule(preferred,fixed,edges,hi);
      let receipt;
      if(bound.conflict){
        const edge=bound.conflict;
        receipt={status:'infeasible',code:'STORY_SCHEDULE_INFEASIBLE',calendar,origin,
          conflictingRelation:edge.to<events.length
            ? {predecessorId:events[edge.from]!.id,successorId:events[edge.to]!.id,minimumMinutes:edge.lag}
            : {deadline:deadlines[edge.to-events.length]}};
      }else{
        let times=bound.times;
        while(lo<hi){
          const mid=Math.floor((lo+hi)/2),test=fitSchedule(preferred,fixed,edges,mid);
          if(test.conflict)lo=mid+1;
          else{hi=mid;times=test.times;}
        }
        receipt={status:'feasible',calendar,origin,maximumShiftMinutes:hi,independentEvents,
          deadlines:deadlines.map((d,i)=>({...d,slackMinutes:atMinute(d.latest)-times[dueEvents[i]!]!})),
          events:events.map((e,i)=>({
          ...e,scheduled:fromMinute(times[i]!,weekly),shiftMinutes:times[i]!-preferred[i]!,
        })),requirements};
      }
      if(reviewPassages.length){
        const inputs=[...events,...deadlines];
        const uncited=reviewPassages.filter(p=>!inputs.some(input=>input.sourceId===p.sourceId &&
          (input.quote!.includes(p.quote) || p.quote.includes(input.quote!))));
        const evidenceCoverage={scope:'citation_overlap',reviewedPassages:reviewPassages.length,uncited,
          instruction:'Check the uncited passages against the requested result. Include necessary prerequisites in the schedule. When a passage concerns a separate event or can stay unchanged, explain its actual effect in the plan.'};
        receipt={...receipt,evidenceCoverage};
      }
      recordExecutionEvidence('story-schedule-checked',receipt);
      return {content:[{type:'text',text:JSON.stringify(receipt)}],details:receipt};
    }};
}
