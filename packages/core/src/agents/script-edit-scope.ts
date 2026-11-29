import {Type,type Static} from '@sinclair/typebox';
import {sourceUnits,AuthorTextScopeSchema,authorTextScopeContract,AUTHOR_TARGET_AUTHORITY,type AuthorTextScope} from './author-edit-scope.js';
import {splitSourceLines} from '../utils/source-text.js';
import type {LLMMessage} from '../llm/provider.js';
import type {WorkerResultTool} from '../agent/worker-agent.js';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';
import type {textScopedSelectionEditContract} from '../utils/text-range-edits.js';

const leadingDirection=(text:string)=>text.match(/^(?:[ \t]*[（(][^）)\n]*[）)])+[ \t]*/u)?.[0]??'';

const ScriptScope=Type.Object({
  speakerIds:Type.Array(Type.String({description:'IDs of speakers whose spoken text is selected. Empty when no spoken text is selected, or for an authorized whole-document rewrite.'})),
  speechPosition:Type.Optional(Type.Object({
    scene:Type.String({description:'Exact scene label from the indexed dialogue.'}),
    position:Type.Union([Type.Literal('first'),Type.Literal('last')]),
  },{additionalProperties:false,description:'Only for the first or last individual speech of one selected speaker in a scene. Leave selections empty. For a conversation or exchange, select its spoken source units from context instead; intervening stage directions do not define an exchange boundary.'})),
  ...Type.Omit(AuthorTextScopeSchema,['focus']).properties,
},{additionalProperties:false});

/** Index the Markdown speaker blocks emitted by the script producer. Unknown
 * formats keep the general source selector; this index never rewrites text. */
export function scriptDialogueIndex(content:string){
  const {paragraphs}=sourceUnits(content);
  const cast:Array<{id:string;name:string;description:string;sourceUnitId?:string}>=[];
  const sameName=(left:string,right:string|undefined)=>left.toLocaleLowerCase()===right?.toLocaleLowerCase();
  const strongLabel=(line:string)=>line.match(/^[ \t]*(\*\*|__)(.+?)\1/u);
  const inlineSpeech=(text:string)=>{
    const ending=text.match(/\r?\n$/u)?.[0]??'';
    const line=text.slice(0,text.length-ending.length);
    const strong=strongLabel(line);
    const declared=strong&&cast.find(c=>c.sourceUnitId&&sameName(c.name,strong[2]!.trim()));
    let name:string,start:number;
    if(strong&&declared){
      name=declared.name;
      start=strong[0].length;
      // A name emphasized inside an action sentence is not a speaker cue.
      if (!/^(?:[ \t:：（(「『“"]|$)/u.test(line.slice(start))) return undefined;
      const separator=line.slice(start).match(/^[ \t]*[:：]/u);
      if(separator)start+=separator[0].length;
    }else{
      const colon=line.search(/[:：]/u);
      if(colon<0)return undefined;
      name=line.slice(0,colon).trim();start=colon+1;
      // The colon may be inside the emphasized speaker name.
      for(const marker of ['**','__','*','_']){
        if(name.startsWith(marker)&&!name.endsWith(marker)&&line.slice(start).startsWith(marker)){
          name=name.slice(marker.length);start+=marker.length;break;
        }
      }
      name=name.replace(/[（(][^）)\n]*[）)]\s*$/u,'').trim().replace(/^(\*\*|__|\*|_)(.*?)\1$/u,'$2');
      if(!name||/[:：\n()（）*]/u.test(name))return undefined;
    }
    start+=line.slice(start).match(/^[ \t]*/u)![0].length;
    let direction=leadingDirection(line.slice(start));
    if(direction && declared)direction+=line.slice(start+direction.length).match(/^[:：][ \t]*/u)?.[0]??'';
    const spoken=line.slice(start+direction.length);
    if(!spoken.trim()&&!direction)return undefined;
    return {name,label:line.slice(0,start),direction,text:spoken};
  };
  const headingOf=(text:string)=>text.trim().match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/u);
  const castHeading=(title:string)=>/^(?:人物|人物表|人物介绍|角色|角色表|角色介绍|cast|characters)$/iu.test(title);
  const definitionOf=(text:string)=>{
    const line=text.trim().replace(/^(?:[-+*]|\d+[.)])[ \t]+/u,'');
    const label=strongLabel(line);
    return label&&{name:label[2]!.trim().replace(/[:：]$/u,''),description:line.slice(label[0].length).trim()};
  };
  const labelOf=(text:string)=>{
    const line=text.trim(),label=strongLabel(line);
    return label?.[0]===line?label[2]!.trim():undefined;
  };
  const lines=paragraphs.flatMap(paragraph=>paragraph.lines);
  const castLines=new Set<string>();
  const addCharacter=(name:string,description:string,sourceUnitId?:string)=>{
    const existing=cast.find(character=>sameName(character.name,name));
    if(existing)return existing;
    const character={id:`speaker-${cast.length+1}`,name,description,sourceUnitId};
    cast.push(character);
    return character;
  };
  let castDepth:number|undefined;
  let character:typeof cast[number]|undefined;
  for(const line of lines){
    const heading=headingOf(line.text);
    if(heading){
      if(castDepth!==undefined&&heading[1]!.length<=castDepth)castDepth=undefined;
      if(castHeading(heading[2]!))castDepth=heading[1]!.length;
      character=undefined;
      if(castDepth!==undefined)castLines.add(line.id);
      continue;
    }
    if(castDepth===undefined)continue;
    castLines.add(line.id);
    const definition=definitionOf(line.text);
    if(definition)character=addCharacter(definition.name,definition.description,line.id);
    else if(character)character.description=[character.description,line.text.trim()].filter(Boolean).join('\n');
  }
  if(!castLines.size){
    // Unheaded cast lists put role descriptions before the first standalone cue.
    for(const paragraph of paragraphs){
      const line=paragraph.lines[0]!;
      const definition=definitionOf(line.text);
      if(!definition)continue;
      if(!definition.description)break;
      if(!cast.some(c=>sameName(c.name,definition.name))){
        addCharacter(definition.name,definition.description,line.id);
        for(const part of paragraph.lines)castLines.add(part.id);
      }
    }
  }
  const castParagraphIds=new Set(paragraphs.filter(p=>p.lines.every(line=>castLines.has(line.id))).map(p=>p.id));
  const labels=new Map<string,number>();
  for(const line of lines){
    if(castLines.has(line.id)||headingOf(line.text))continue;
    const inline=inlineSpeech(line.text);
    const name=labelOf(line.text)??(inline?.text?inline.name:undefined);
    if(name)labels.set(name,(labels.get(name)??0)+1);
  }
  for(const [name,count] of labels)if(count>1)addCharacter(name,'Repeated speaker label; no separate cast definition supplied.');
  const dialogue:Array<{id:string;speakerId:string;scene:string;sceneId:string;speechId:string;precedingDirection:string;text:string;sourceUnitId:string;label?:string;direction?:string}>=[];
  let scene='',sceneId='document',precedingDirection='';
  for(const paragraph of paragraphs){
    let blockSpeaker:typeof cast[number]|undefined;
    let speechId=paragraph.id;
    for(const line of paragraph.lines){
      if(castLines.has(line.id))continue;
      const heading=headingOf(line.text);
      if(heading){scene=heading[2]!;sceneId=line.id;precedingDirection='';blockSpeaker=undefined;continue;}
      const label=labelOf(line.text);
      if(label){
        blockSpeaker=cast.find(c=>sameName(c.name,label));
        speechId=line.id;
        if(!blockSpeaker){scene=label;sceneId=line.id;precedingDirection='';}
        continue;
      }
      const inline=inlineSpeech(line.text);
      const inlineSpeaker=inline&&cast.find(c=>sameName(c.name,inline.name));
      if(inline&&inlineSpeaker){
        dialogue.push({id:`${line.id}.speech`,sourceUnitId:line.id,speakerId:inlineSpeaker.id,scene,sceneId,speechId:line.id,
          precedingDirection:precedingDirection+inline.direction,text:inline.text,label:inline.label,direction:inline.direction});
        blockSpeaker=undefined;
        continue;
      }
      if(!blockSpeaker||/^[（(].*[）)]\s*$/u.test(line.text.trim())){precedingDirection=line.text;continue;}
      const direction=leadingDirection(line.text);
      const spoken=line.text.slice(direction.length).replace(/\r?\n$/u,'');
      dialogue.push({id:direction?`${line.id}.speech`:line.id,sourceUnitId:line.id,speakerId:blockSpeaker.id,scene,sceneId,speechId,
        precedingDirection:precedingDirection+direction,text:spoken,...(direction?{label:'',direction}:{})});
    }
  }
  return {cast,cues:dialogue,dialogue:dialogue.filter(line=>line.text.length>0),castParagraphIds};
}

/** Carry the indexed speaker identity into each writing slot. Numeric ranges
 * enforce bytes; they do not tell a writer whose words those bytes represent. */
export function scriptSelectionContexts(content:string,ranges:readonly {startOffset:number;endOffset:number}[]){
  const catalog=scriptDialogueIndex(content),{byId}=sourceUnits(content);
  const offsets=[0];for(const line of splitSourceLines(content))offsets.push(offsets.at(-1)!+line.length);
  const speeches=catalog.cues.map(speech=>{
    const unit=byId.get(speech.sourceUnitId??speech.id)!;
    const startOffset=offsets[unit.startLine-1]!+(speech.label?.length??0)+(speech.direction?.length??0);
    return{...speech,startOffset,endOffset:startOffset+speech.text.length};
  });
  return ranges.map(range=>{
    const speech=speeches.find(speech=>range.startOffset>=speech.startOffset&&range.endOffset<=speech.endOffset);
    if(!speech)return undefined;
    const speaker=catalog.cast.find(speaker=>speaker.id===speech.speakerId)!;
    return{kind:'dialogue' as const,speakerId:speaker.id,speakerName:speaker.name,speakerDescription:speaker.description,scene:speech.scene,startsSpeech:range.startOffset===speech.startOffset};
  });
}

/** A replacement at the start of a spoken slot must still parse as speech.
 * Check the assembled line so adjacent partial replacements cannot turn its
 * opening into a new performance direction. Interior spoken punctuation stays editable. */
export function scriptDialogueEditContract(content:string,contract:ReturnType<typeof textScopedSelectionEditContract>){
  const contexts=scriptSelectionContexts(content,contract.ranges);
  return {...contract,ranges:contract.ranges.map((range,i)=>({...range,...(contexts[i]?{scriptContext:contexts[i]}:{})})),
    apply(values:Record<string,string>){
      const revised=contract.apply(values);
      let delta=0;
      for(const range of contract.ranges){
        const i=range.index, start=range.startOffset+delta;
        if(contexts[i]?.startsSpeech && leadingDirection(revised.slice(start))){
          throw Object.assign(new Error(`selection_${i}_text starts a spoken line. Submit words the character speaks and retain the existing stage cue.`),{code:'SCRIPT_SPOKEN_SLOT_REQUIRED',selection:i});
        }
        delta+=values[`selection_${i}_text`]!.length-(range.endOffset-range.startOffset);
      }
      return revised;
    }};
}

const ExchangePosition=Type.Object({
  sceneId:Type.String({description:'ID of the single scene identified in the author request.'}),
  position:Type.Union([Type.Literal('first'),Type.Literal('last')]),
},{additionalProperties:false});

/** Resolve named identities before narrative prominence can bias the edit. */
export function scriptSubjectRequest(content:string,authorRequest:string){
  const {cast,dialogue}=scriptDialogueIndex(content);
  if(!cast.length||!dialogue.length)return undefined;
  const scenes=[...new Map(dialogue.map(c=>[c.sceneId,{id:c.sceneId,label:c.scene}])).values()];
  return{
    messages:[
      {role:'system' as const,content:'Identify only the characters explicitly singled out by the author as the subject of the requested change. Resolve names or occupations using the supplied cast, not dramatic prominence. Return their cast IDs. Return an empty array if no character is singled out. Also identify wholeExchange only when the author asks to revise the entire first or last dialogue exchange in one scene. A character named for the desired effect is not a restriction to that speaker alone. Omit wholeExchange for an individual speech, selected words, or a request restricted to one speaker’s words. Do not choose source lines or plan a rewrite.'},
      {role:'user' as const,content:JSON.stringify({authorRequest,cast,scenes})},
    ],
    tool:{name:'resolve_script_subjects',label:'Resolve requested characters',description:'Resolve author-named identities before selecting dialogue.',
      parameters:Type.Object({focusSpeakerIds:Type.Array(Type.String()),wholeExchange:Type.Optional(ExchangePosition)},{additionalProperties:false}),
      validate:(result:{focusSpeakerIds:string[];wholeExchange?:Static<typeof ExchangePosition>})=>{
        if(result.wholeExchange&&!scenes.some(scene=>scene.id===result.wholeExchange!.sceneId))throw Object.assign(new Error('Choose a supplied scene.'),{code:'SCRIPT_SCOPE_POSITION_INVALID'});
        if(result.focusSpeakerIds.some(id=>!cast.some(speaker=>speaker.id===id)))throw Object.assign(new Error('Choose only cast IDs supplied for the original author request.'),{code:'SCRIPT_SCOPE_FOCUS_INVALID'});
        return result;
      },
    },
  };
}

function exchangeBoundaryParameters(count:number, attributes:readonly number[]) {
  const boundary=Type.Integer({minimum:-1,maximum:count,description:'Number of the initiating cue. Use 0 if no separate exchange is visible and -1 if the boundary is unclear.'});
  if(!attributes.length)return Type.Object({boundary},{additionalProperties:false});
  return Type.Object({boundary,attributes:Type.Array(Type.Integer({minimum:1,maximum:count}),{uniqueItems:true,maxItems:attributes.length,
    description:'Numbers of scene or document attributes among the repeated labels. Include no spoken or silent character responses.'})},{additionalProperties:false});
}

type ExchangeParameters = ReturnType<typeof exchangeBoundaryParameters>;
type ExchangeDecision = {boundary:number;attributes?:number[]};
type ReadExchange = (messages:ReadonlyArray<LLMMessage>, tool:WorkerResultTool<ExchangeParameters>)=>Promise<ExchangeDecision>;

/** Locate the requested exchange from the specified end of the scene. A
 * window controls observation size; it never limits what the author can edit. */
export async function locateScriptExchange(content:string,position:Static<typeof ExchangePosition>,focusSpeakerIds:readonly string[],read:ReadExchange):Promise<AuthorTextScope>{
  const catalog=scriptDialogueIndex(content);
  const cues=catalog.cues.filter(cue=>cue.sceneId===position.sceneId);
  if(!cues.length)throw Object.assign(new Error('The requested scene has no dialogue.'),{code:'SCRIPT_SCOPE_POSITION_INVALID'});
  const cueIds=[...new Set(cues.map(cue=>cue.speechId))];
  const lastUnit=new Map(cues.map(cue=>[cue.speechId,cue.sourceUnitId]));
  const declared=new Set(catalog.cast.filter(c=>c.sourceUnitId).map(c=>c.id));
  const inferred=new Set(cues.filter(cue=>!declared.has(cue.speakerId)).map(cue=>cue.speechId));
  const {byId}=sourceUnits(content);
  const lines=splitSourceLines(content);
  const last=position.position==='last';
  for(let width=8;;width*=2){
    const visible=last?cueIds.slice(-width):cueIds.slice(0,width);
    const more=visible.length<cueIds.length;
    const numbers=new Map(visible.map((id,i)=>[byId.get(id)!.startLine,i+1]));
    const firstLine=byId.get(visible[0]!)!.startLine;
    const lastLine=byId.get(lastUnit.get(visible.at(-1)!)!)!.endLine;
    const excerpt=lines.slice(firstLine-1,lastLine).map((text,i)=>{
      const number=numbers.get(firstLine+i);
      return number===undefined?text:`[${number}] ${text}`;
    }).join('');
    const possible=visible.flatMap((id,i)=>inferred.has(id)?[i+1]:[]);
    const instruction=last
      ? 'Select the number where the final dialogue exchange starts, after the previous exchange closes.'
      : 'Select the number where the second dialogue exchange starts, after the opening exchange closes.';
    const parameters=exchangeBoundaryParameters(visible.length,possible);
    const result=await read([
      {role:'system',content:instruction+' Include the initiating call, its replies, follow-up answers and acknowledgements in the same exchange, even across a gesture or pause. A new matter or renewed address after closure starts another exchange. A clipped excerpt can be expanded. Return 0 if you see only one exchange, or -1 if you cannot locate the boundary.'+
        (possible.length?` Of the repeated labels numbered ${possible.join(', ')}, identify any that describe the scene or document. Retain actual speech by unlisted characters.`:'')},
      {role:'user',content:`${cues[0]!.scene}\n${more&&last?'…\n':''}${excerpt}${more&&!last?'\n…':''}`},
    ],{name:'locate_script_exchange',label:'Locate a dialogue exchange',description:'Return the cue number in the displayed excerpt.',parameters,
      validate:value=>{
        const attrs='attributes' in value?value.attributes:[];
        if(attrs.some(n=>!possible.includes(n))||attrs.includes(value.boundary))throw Object.assign(new Error('Only repeated-label attributes may be excluded. Select a speaking or reacting character as the boundary.'),{code:'SCRIPT_CUE_CLASSIFICATION_INVALID'});
        if(value.boundary>0&&!last&&!visible.some((_,i)=>i+1<value.boundary&&!attrs.includes(i+1)))throw Object.assign(new Error('The opening exchange must precede the second exchange. Select its successor or report that no separation is visible.'),{code:'SCRIPT_EXCHANGE_MAP_INVALID'});
        return value;
      },
    });
    const attrs=new Set(result.attributes??[]);
    const spoken=visible.filter((_,i)=>!attrs.has(i+1));
    const boundary=result.boundary>0?visible[result.boundary-1]:undefined;
    const atOpenEdge=boundary!==undefined && boundary===(last?spoken[0]:spoken.at(-1));
    const expand=more&&(result.boundary<=0||atOpenEdge);
    recordExecutionEvidence('script-exchange-window',{sceneId:position.sceneId,position:position.position,firstCue:visible[0],lastCue:visible.at(-1),cueCount:visible.length,totalCues:cueIds.length,boundary:result.boundary,attributes:[...attrs],expand});
    if(expand)continue;
    if(result.boundary<0||!spoken.length)throw Object.assign(new Error('The dialogue exchange cannot be identified in the complete scene.'),{code:'SCRIPT_EXCHANGE_SCOPE_AMBIGUOUS'});
    const included=new Set(visible.filter((_,i)=>!attrs.has(i+1)&&(result.boundary===0||(last?i+1>=result.boundary:i+1<result.boundary))));
    const selected=cues.filter(c=>included.has(c.speechId));
    const insertions=selected.filter(c=>!c.text).map(c=>c.sourceUnitId);
    return {wholeDocument:false,reason:`${position.position} dialogue exchange in ${cues[0]!.scene} (${selected[0]!.speechId}–${selected.at(-1)!.speechId})`,
      selections:selected.filter(c=>c.text).map(c=>({unitId:c.sourceUnitId,text:c.text})),
      ...(insertions.length?{dialogueInsertions:insertions}:{}),
      focus:catalog.cast.filter(c=>focusSpeakerIds.includes(c.id)).map(({id,name,description})=>({id,name,description}))};
  }
}

export function scriptDialogueScopeRequest(content:string,authorRequest:string,focusSpeakerIds:readonly string[]=[]){
  const catalog=scriptDialogueIndex(content);
  if(!catalog.cast.length||!catalog.dialogue.length)return undefined;
  const {paragraphs}=sourceUnits(content);
  const speechById=new Map(catalog.dialogue.map(line=>[line.id,line]));
  const inlineByLine=new Map(catalog.dialogue.filter(line=>line.sourceUnitId).map(line=>[line.sourceUnitId!,line]));
  const units=paragraphs.flatMap(paragraph=>{
    const spoken=paragraph.lines.some(line=>speechById.has(line.id)||inlineByLine.has(line.id));
    if(spoken)return paragraph.lines.flatMap(line=>{
      const inline=inlineByLine.get(line.id);
      if(inline)return [
        ...(inline.label?[{id:`line-${line.id}-speaker`,kind:'speaker_label',sourceUnitId:line.id,text:inline.label}]:[]),
        ...(inline.direction?[{id:`line-${line.id}-direction`,kind:'stage_direction',sourceUnitId:line.id,text:inline.direction}]:[]),
        {...inline,kind:'dialogue'},
      ];
      const speech=speechById.get(line.id);
      return [{id:line.id,kind:speech?'dialogue':line===paragraph.lines[0]?'speaker_label':'stage_direction',...speech,text:line.text}];
    });
    return [{id:paragraph.id,kind:catalog.castParagraphIds.has(paragraph.id)?'cast_definition':'stage_or_heading',text:paragraph.lines.map(line=>line.text).join('')}];
  });
  const byId=new Map(units.map(unit=>[unit.id,unit]));
  const selectionsFor=(result:Static<typeof ScriptScope>)=>{
    if(!result.speechPosition)return result.selections;
    if(result.wholeDocument||result.selections.length||result.speakerIds.length!==1)throw Object.assign(new Error('A positional speech selection requires exactly one speaker and no additional source selections.'),{code:'SCRIPT_SCOPE_POSITION_INVALID'});
    const position=result.speechPosition;
    const candidates=catalog.dialogue.filter(line=>line.scene===position.scene&&result.speakerIds.includes(line.speakerId));
    const edge=position.position==='first'?candidates[0]:candidates.at(-1);
    if(!edge)throw Object.assign(new Error('Choose a supplied scene and speaker combination containing dialogue.'),{code:'SCRIPT_SCOPE_POSITION_INVALID'});
    return candidates.filter(line=>line.speechId===edge.speechId).map(line=>({unitId:line.id,text:''}));
  };
  const toAuthorScope=(result:Static<typeof ScriptScope>):AuthorTextScope=>({
    wholeDocument:result.wholeDocument,reason:result.reason,
    ...(focusSpeakerIds.length?{focus:focusSpeakerIds.map(id=>{
      const speaker=catalog.cast.find(speaker=>speaker.id===id)!;
      return{id:speaker.id,name:speaker.name,description:speaker.description};
    })}:{}),
    selections:selectionsFor(result).map(selection=>{
      const unit=byId.get(selection.unitId);
      if(unit&&'sourceUnitId' in unit&&unit.sourceUnitId){
        const text=selection.text||unit.text;
        if(!unit.text.includes(text))throw Object.assign(new Error('Select text within the addressed script segment.'),{code:'SCRIPT_SCOPE_SEGMENT_INVALID'});
        return {unitId:unit.sourceUnitId,text};
      }
      return selection;
    }),
  });
  const validate=(result:Static<typeof ScriptScope>)=>{
    const selections=selectionsFor(result);
    if(selections.some(selection=>!byId.has(selection.unitId)))throw Object.assign(new Error(JSON.stringify({code:'SCRIPT_SCOPE_UNIT_INVALID',instruction:'Choose only the supplied unit IDs. Mixed speaker paragraphs have separate label, direction and dialogue lines; do not select their parent paragraph.'})),{code:'SCRIPT_SCOPE_UNIT_INVALID'});
    const selectedSpeakers=new Set(selections.flatMap(selection=>{
      const speech=speechById.get(selection.unitId);return speech?[speech.speakerId]:[];
    }));
    if(result.speakerIds.length!==selectedSpeakers.size||result.speakerIds.some(id=>!selectedSpeakers.has(id)))throw Object.assign(new Error(JSON.stringify({code:'SCRIPT_SCOPE_SPEAKER_MISMATCH',instruction:'Declare exactly the speakers whose dialogue is selected. Match the requested names or occupations to the cast before choosing speech. Whole-document scope uses no speaker or selection IDs.'})),{code:'SCRIPT_SCOPE_SPEAKER_MISMATCH'});
    authorTextScopeContract(content,toAuthorScope(result));
    return result;
  };
  return {
    messages:[
      {role:'system' as const,content:`Locate only the text edits authorized by the original request; do not rewrite anything. ${AUTHOR_TARGET_AUTHORITY} Resolve requested speakers through the cast definitions, not a character’s prominence or dramatic arc. Each source unit is labelled as dialogue, speaker label, stage direction or other text. For dialogue-only requests select spoken text, preserving labels and stage directions. A conversation or exchange is a contextual unit: select its authorized spoken source units even when stage directions intervene. A pause, gesture or intervening action does not by itself start a new exchange. For an explicitly requested first/last individual speech of one speaker within a scene, use speechPosition and leave selections empty; the host resolves source order and includes all lines of that speech. Use exact source selections for other edits. Emotional effect or a concrete choice does not authorize extra actions. Review, export, saving and version retention are separate operations, not permission to select more text. Use wholeDocument only for an explicitly authorized whole-document rewrite.`},
      {role:'user' as const,content:JSON.stringify({authorRequest,cast:catalog.cast,authorFocus:catalog.cast.filter(speaker=>focusSpeakerIds.includes(speaker.id)),sourceUnits:units})},
    ],
    tool:{name:'submit_script_edit_scope',label:'Locate script edit scope',description:'Bind author-requested script edits to speaker identities and typed source units.',parameters:ScriptScope,validate},
    toAuthorScope(result:Static<typeof ScriptScope>):AuthorTextScope{
      validate(result);
      return toAuthorScope(result);
    },
  };
}
