import {Type, type Static} from '@sinclair/typebox';
import {Value} from '@sinclair/typebox/value';
import type {AgentTool} from '@mariozechner/pi-agent-core';

const Clock = Type.String({minLength:1,description:'The shared, text-supported time origin. For dayOfMonth, identify the same month in the story.'});
const Minute = Type.Optional(Type.Integer({minimum:0,maximum:1439,description:'Hour*60+minute. Supply the time of day on both endpoints when known.'}));
const WeekPoint = Type.Object({
  clock:Clock,
  week:Type.Integer({minimum:1,maximum:10000}),
  weekday:Type.Integer({minimum:1,maximum:7,description:'Monday=1 through Sunday=7.'}),
  minuteOfDay:Minute,
},{additionalProperties:false});
const MonthPoint = Type.Object({
  clock:Clock,
  dayOfMonth:Type.Integer({minimum:1,maximum:31,description:'Day number within the named month. Establish it from the scene containing the event or statement.'}),
  minuteOfDay:Minute,
},{additionalProperties:false});
const Point = Type.Union([WeekPoint, MonthPoint]);
function dayIndex(point:Static<typeof Point>):number {
  return 'dayOfMonth' in point ? point.dayOfMonth - 1 : (point.week - 1) * 7 + point.weekday - 1;
}
const Parameters=Type.Object({start:Point,end:Point},{additionalProperties:false});

/** Local arithmetic on stated relative dates; this does not establish fictional facts. */
export function createStoryIntervalTool():AgentTool{
  return {name:'calculate_story_interval',label:'Calculate story interval',parameters:Parameters,
    description:'Compute the signed interval from start to end. Use week and weekday on one established week clock, or dayOfMonth for dates in one established month. Add minuteOfDay to both endpoints for precise event ordering. Resolve relative expressions at the scene where they are spoken.',
    async execute(_id,input){
      if (!Value.Check(Parameters,input)) throw Object.assign(new Error('Supply two valid story time points.'),{code:'STORY_INTERVAL_INVALID'});
      const {start,end}=input;
      if(!start.clock.trim()||start.clock.trim()!==end.clock.trim())throw Object.assign(new Error('Relate the two clock origins using source evidence before comparing the dates.'),{code:'STORY_INTERVAL_CLOCK_MISMATCH'});
      if (('dayOfMonth' in start) !== ('dayOfMonth' in end)) throw Object.assign(new Error('Express both dates on the same calendar or week scale.'),{code:'STORY_INTERVAL_CLOCK_MISMATCH'});
      if((start.minuteOfDay===undefined)!==(end.minuteOfDay===undefined))throw Object.assign(new Error('Use the same precision for both endpoints; an unknown time is not midnight.'),{code:'STORY_INTERVAL_PRECISION_MISMATCH'});
      const coordinate=(point:Static<typeof Point>)=>dayIndex(point)*1440+(point.minuteOfDay??0);
      const minutes=coordinate(end)-coordinate(start),absolute=Math.abs(minutes);
      const receipt={kind:'story_interval',start,end,precision:start.minuteOfDay===undefined?'days':'minutes',direction:Math.sign(minutes),
        elapsedMinutes:minutes,elapsedDays:minutes/1440,
        magnitude:{weeks:Math.floor(absolute/10080),days:Math.floor(absolute%10080/1440),hours:Math.floor(absolute%1440/60),minutes:absolute%60},
        exactWholeWeeks:minutes%10080===0};
      return {content:[{type:'text',text:JSON.stringify(receipt)}],details:receipt};
    }};
}
