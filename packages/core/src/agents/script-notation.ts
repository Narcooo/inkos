import {Type} from '@sinclair/typebox';
import type {LLMClient} from '../llm/provider.js';
import {runWorkerAgentTool} from '../agent/worker-agent.js';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';
import {authorStructuredEditReviewer, checkStructuredEdits, type StructuredEditSource} from '../harness/structured-edit-permission.js';

function parentheticals(text:string):string[]{
  const closing:Record<string,string>={'(':')','（':'）','[':']','【':'】'};
  const stack:string[]=[],parts:string[]=[];
  let start=0;
  for(let i=0;i<text.length;i++){
    const ch=text[i]!;
    if(Object.hasOwn(closing,ch)){
      if(!stack.length)start=i;
      stack.push(closing[ch]!);
    }else if(stack.length && ch===stack.at(-1)){
      stack.pop();
      if(!stack.length)parts.push(text.slice(start,i+1));
    }
  }
  return parts;
}

type SpokenSlot={index:number;content:string;scriptContext?:{speakerName:string}};

/** Markup inside a speech can be a spoken qualification or an instruction to
 * the performer. Check changed notation in context before attributing it to
 * a second editable field. Unmarked dialogue needs no extra model call. */
export async function checkDialogueNotation(client:LLMClient,authorRequest:string,source:StructuredEditSource,
  slots:readonly SpokenSlot[],replacements:Record<string,string>,signal?:AbortSignal){
  const parts=slots.flatMap(slot=>{
    if(!slot.scriptContext)return [];
    const originalLine=slot.content,proposedLine=replacements[`selection_${slot.index}_text`]!;
    const oldNotation=parentheticals(originalLine),newNotation=parentheticals(proposedLine);
    if(oldNotation.length===newNotation.length&&oldNotation.every((text,i)=>text===newNotation[i]))return [];
    return [{id:`slot_${slot.index}`,speaker:slot.scriptContext.speakerName,originalLine,proposedLine,oldNotation,newNotation}];
  });
  if(!parts.length)return;
  const kind=Type.Union([Type.Literal('spoken'),Type.Literal('performance'),Type.Literal('unclear')]);
  const kinds=await runWorkerAgentTool(client,client._piModel!.id,[
    {role:'system',content:'Read each original and proposed screenplay line. Classify only the changes to marked notation. Use spoken for words pronounced by the speaker, including a spoken qualification, literal term, unit, or emphasized alternative. Use performance for a change to gestures, blocking, pauses, or instructions to a performer. If both kinds changed, use performance. Use unclear if the notation cannot be distinguished. Do not decide whether the change was authorized or whether the rest of the dialogue is good.'},
    {role:'user',content:JSON.stringify({parts})},
  ],{name:'classify_dialogue_notation',label:'Read screenplay notation',description:'Identify what changed inside marked text.',parameters:Type.Object(Object.fromEntries(parts.map(p=>[p.id,kind])),{additionalProperties:false})},{signal,maxTokens:Math.min(4096,client.defaults.maxTokens)});
  recordExecutionEvidence('script-notation-classified',{source,kinds});
  const uncertain=parts.filter(p=>kinds[p.id]==='unclear').map(p=>p.id);
  if(uncertain.length)throw Object.assign(new Error('The marked addition or removal cannot be distinguished from a stage direction. Express the change in spoken words or retain the original notation.'),{code:'SCRIPT_NOTATION_UNRESOLVED',slots:uncertain});
  const changes=parts.filter(p=>kinds[p.id]==='performance').map(p=>({
    subject:{slot:p.id,speaker:p.speaker,field:'performance direction in a dialogue selection',originalLine:p.originalLine,proposedLine:p.proposedLine},
    before:p.oldNotation,after:p.newNotation,
  }));
  await checkStructuredEdits(authorStructuredEditReviewer(client,authorRequest,signal),source,changes);
}
