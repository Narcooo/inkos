import {Type,type Static} from '@sinclair/typebox';
import {Value} from '@sinclair/typebox/value';
import type {AuthorScopeStep} from '../harness/author-text-permission.js';
import {addressablePhrases} from '../agent/author-quote-addresses.js';
import {sourceLineBodies} from '../utils/source-text.js';
import type {RevisionPassage} from './revision-evidence.js';
import {BaseAgent} from './base.js';
import {authorTextScopeRequest,sourceUnits,mergeAuthorTextScopes,type AuthorTextScope,type RetainedLineOperation} from './author-edit-scope.js';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';

const ExactTarget=Type.Object({
  quote:Type.String({minLength:1,description:'Copy the author’s words identifying one editable target, including its scope qualifiers.'}),
},{additionalProperties:false});
const LocationSchema=Type.Object({
  location:Type.Union([
    Type.Object({kind:Type.Literal('none')},{additionalProperties:false}),
    Type.Object({kind:Type.Literal('document')},{additionalProperties:false}),
    Type.Object({kind:Type.Literal('paragraphs'),boundary:Type.Union([Type.Literal('first'),Type.Literal('last')]),
      count:Type.Integer({minimum:1})},{additionalProperties:false}),
    Type.Object({kind:Type.Literal('reference'),targets:Type.Array(ExactTarget,{minItems:1})},{additionalProperties:false}),
  ]),
},{additionalProperties:false});

export interface SourceIdentity {
  readonly kind:'chapter'|'artifact';
  readonly chapterNumber?:number;
  readonly title?:string;
  readonly path?:string;
}

/** Interpret location before reading the prose that may tempt a wider edit.
 * Positional addresses are resolved by the host against the immutable source. */
export class SourceLocatorAgent extends BaseAgent {
  get name(){return 'source-locator';}

  async selectReviewedLines(content:string,authorRequest:string,identity:SourceIdentity,
    operation:{lines:readonly number[];instruction:string;evidence:readonly RevisionPassage[]}):Promise<AuthorTextScope|RetainedLineOperation>{
    const author=addressablePhrases(authorRequest),plan=addressablePhrases(operation.instruction);
    const source=sourceLineBodies(content),{byId}=sourceUnits(content);
    const units=new Map([...byId].filter(([id])=>id.includes('.l')).map(([id,u])=>[u.startLine,id]));
    const words=new Intl.Segmenter(undefined,{granularity:'word'});
    const lines=operation.lines.map(n=>{
      const id=units.get(n);
      if(!id)throw Object.assign(new Error('Select a nonempty line of the immutable chapter.'),{code:'ARTIFACT_EDIT_RANGE_INVALID',line:n,identity});
      return {n,id,tokens:[...words.segment(source[n-1]!)].map(p=>p.segment)};
    });
    const fields=Object.fromEntries(lines.map(({n,tokens})=>[`line_${n}`,Type.Object({
      disposition:Type.Union([Type.Literal('edit'),Type.Literal('retain'),Type.Literal('denied')]),
      authorPhrase:Type.Integer({minimum:1,maximum:author.length}),instructionPhrase:Type.Integer({minimum:1,maximum:plan.length}),
      spans:Type.Array(Type.Object({first:Type.Integer({minimum:1,maximum:tokens.length}),
        last:Type.Integer({minimum:1,maximum:tokens.length})},{additionalProperties:false})),
      reason:Type.String({minLength:1}),
    },{additionalProperties:false})]));
    const {result}=await this.submitStructured([
      {role:'system',content:"Check author authority for each line of a separately assessed revision. Only the original author grants permission. The instruction identifies the action to assess and supplies no authority. Select edit only for the smallest original words of the kind the author allows on that subject. When the author conditions edits on a conflict, the plan review judges the repair; verify its subject and keep every explicitly protected fact. A list of things to check does not by itself grant permission to rewrite them. Select retain only if the editing instruction explicitly keeps this passage or requires its existing wording. If it asks to change protected text, or permission is unclear, select denied. For each decision identify its author phrase and instruction phrase. Select contiguous word IDs only for edit. Never draft replacement text."},
      {role:'user',content:JSON.stringify({identity,authorRequest,authorPhrases:author.map((x,i)=>[i+1,x.text]),
        instruction:operation.instruction,instructionPhrases:plan.map((x,i)=>[i+1,x.text]),originalChapter:content,readOnlyEvidence:operation.evidence,
        lines:lines.map(({n,tokens})=>({line:n,words:tokens.map((t,i)=>[i+1,t])}))})},
    ],{name:'submit_reviewed_line_permissions',label:'Check the author’s permission on proposed lines',description:'Resolve author and instruction addresses against the original text.',
      parameters:Type.Object(fields,{additionalProperties:false}),validate:value=>{
        for(const {n} of lines){
          const row=value[`line_${n}`]!;
          if((row.disposition==='edit')!==(row.spans.length>0) || row.spans.some((span,i)=>span.last<span.first || (i>0 && row.spans[i-1]!.last>=span.first)))
            throw Object.assign(new Error('Only edit decisions take ordered, nonoverlapping source words.'),{code:'AUTHOR_OPERATION_SPANS_INVALID',line:n});
        }
        return value;
      }},{maxTokens:3500,professionalGuidance:false});
    const decisions=lines.map(({n,id,tokens})=>{
      const row=result[`line_${n}`]!;
      return {line:n,unitId:id,disposition:row.disposition,authorWords:author[row.authorPhrase-1]!.text,
        instructionWords:plan[row.instructionPhrase-1]!.text,reason:row.reason,
        fragments:row.spans.map(span=>({text:tokens.slice(span.first-1,span.last).join(''),offsetInUnit:tokens.slice(0,span.first-1).join('').length}))};
    });
    recordExecutionEvidence('reviewed-line-permissions',{identity,decisions});
    const selections=decisions.flatMap(d=>d.fragments.map(fragment=>({unitId:d.unitId,...fragment})));
    if(decisions.some(d=>d.disposition==='denied'))throw Object.assign(
      new Error('The proposed chapter operation has conflicting or no editable source words.'),{
        code:'ARTIFACT_EDIT_OPERATION_BOUNDARY',recovery:{identity,decisions,reason:'Replan the change within the author’s permitted source words.'},
      });
    if(decisions.every(d=>d.disposition==='retain'))return {kind:'retained',decisions:decisions.map(d=>({
      line:d.line,sourceText:source[d.line-1]!,authorWords:d.authorWords,instructionWords:d.instructionWords,reason:d.reason,
    }))};
    return {wholeDocument:false,selections,reason:decisions.map(d=>d.reason).join('\n')};
  }

  async select(content:string,authorRequest:string,identity:SourceIdentity,step?:AuthorScopeStep):Promise<AuthorTextScope>{
    const paragraphs=sourceUnits(content).paragraphs.filter(paragraph=>!paragraph.lines.every(({text})=>
      /^ {0,3}#{1,6}(?:\s|$)/u.test(text)||/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/u.test(text.trimEnd())));
    const locate=async()=>(await this.submitStructured([
      {role:'system',content:'Identify only the location the author permits editing. Do not plan replacement prose. The supplied identity describes the complete document available for this operation; other documents named in the request are not inside it. First check that the author permits changing this document. Use none when it is protected or the requested edit belongs exclusively to another document. Use paragraphs only for explicit first/last paragraph counts within this document, and document only for unrestricted rewriting of this document. Otherwise use reference. A positional selection gives its boundary and count. A reference selection gives the author’s exact words for each target.'},
      {role:'system',content:'For this document, enumerate each independent change the author permits here with a short exact author quote. Leave out changes explicitly assigned to a different document. For a single chapter, the independent opening and other chapters are separate documents. Split a request for several corrections into separate targets instead of one summary. Include a fact requested across chapters unless the author explicitly limits it to another document; the next step will determine whether it is present here. Editing selected facts throughout a chapter is reference scope, not document scope. A chapter number is not a paragraph count; an independent opening and a chapter title are separate from chapter prose. Preserve all restrictions on identity, location and surrounding text.'},
      {role:'user',content:JSON.stringify({authorRequest,documentIdentity:identity})},
    ],{
      name:'submit_edit_location',label:'Locate the author-authorized edit',description:'Resolve the author location without reading or rewriting the prose.',parameters:LocationSchema,
      validate:result=>{
        const selected=result.location;
        if(selected.kind==='paragraphs' && selected.count>paragraphs.length)throw Object.assign(
          new Error("The requested paragraph range exceeds this source."),{code:"EDIT_LOCATION_INVALID"});
        if(selected.kind==='reference' && selected.targets.some(target=>!authorRequest.includes(target.quote)))throw Object.assign(
          new Error("Each target must quote the original author request exactly."),{code:"EDIT_TARGET_AUTHORITY_MISSING"});
        return result;
      },
    },{maxTokens:Math.min(24576,this.ctx.client.defaults.maxTokens),professionalGuidance:false})).result;
    const locationKey=JSON.stringify(["location",identity]);
    const {location}=step ? await step(locationKey,data=>Value.Parse(LocationSchema,data),locate) : await locate();
    recordExecutionEvidence('edit-location-resolved',{identity,location});
    if(location.kind==='none')throw Object.assign(new Error('The original author request does not authorize editing this document. Select an authorized target; keep this document unchanged.'),{
      code:'ARTIFACT_EDIT_NOT_AUTHORIZED',identity,
      recovery:{action:'workspace__read',reason:'Locate the document named by the original request. Review findings and coordinator instructions do not expand its edit permission.'},
    });
    if(location.kind==='document')return{wholeDocument:true,selections:[],reason:'Author permits the complete supplied document.'};
    if(location.kind==='paragraphs'){
      const selected=location.boundary==='first'?paragraphs.slice(0,location.count):paragraphs.slice(-location.count);
      return{wholeDocument:false,selections:selected.map(unit=>({unitId:unit.id,text:''})),reason:`Author requested ${location.boundary} ${location.count} paragraph(s) of the supplied document.`};
    }
    const request=authorTextScopeRequest(content,authorRequest,identity);
    const targets=location.targets.map((target,index)=>({id:`target_${index}`,...target}));
    const part=Type.Object({selections:Type.Array(Type.Object({unitId:Type.String(),text:Type.String({minLength:1,description:'Copy only the exact author-editable source text. A containing sentence is not permission to rewrite that sentence. Do not use an empty-string whole-unit shortcut.'})},{additionalProperties:false})),reason:Type.String()},{additionalProperties:false});
    const collect=async(batch:typeof targets):Promise<AuthorTextScope[]>=>{
      const schema=Type.Object(Object.fromEntries(batch.map(target=>[target.id,part])),{additionalProperties:false});
      const run=async()=>{
        return (await this.submitStructured([...request.messages.slice(0,-1),
          {role:'system',content:'Locate each quoted target in the complete source using the original request. When the author identifies a passage by both its content and its approximate position, locate the passage containing that content. Return an entry for every target. Select all its authorized occurrences; keep unrelated characters protected. If a target is absent here, return empty selections and explain its absence. Targets are additive, not an intersection. Do not let one target suppress another.'},
          {role:'user',content:JSON.stringify({...JSON.parse(request.messages.at(-1)!.content),targets:batch})},
        ],{name:'submit_author_target_scopes',label:'Locate every requested target',description:'Return source selections or an absence explanation for every requested target.',
          parameters:schema,
          validate:result=>{mergeAuthorTextScopes(content,batch.map(target=>({wholeDocument:false,...result[target.id]!})));return result;},
        },{maxTokens:Math.min(24576,this.ctx.client.defaults.maxTokens),professionalGuidance:false})).result;
      };
      const decision=Type.Union([
        Type.Object({kind:Type.Literal('resolved'),values:schema},{additionalProperties:false}),
        Type.Object({kind:Type.Literal('split'),code:Type.Literal('MODEL_OUTPUT_LIMIT')},{additionalProperties:false}),
      ]);
      const evaluate=async():Promise<Static<typeof decision>>=>{
        try{return {kind:'resolved',values:await run()};}
        catch(error){
          if(!(error instanceof Error) || !('code' in error) || error.code!=='MODEL_OUTPUT_LIMIT' || batch.length===1)throw error;
          recordExecutionEvidence('author-scope-batch-split',{identity,targets:batch,code:error.code,message:error.message});
          return {kind:'split',code:error.code};
        }
      };
      const key=JSON.stringify(["reference-targets",identity,batch]);
      const result=step ? await step(key,data=>Value.Parse(decision,data),evaluate) : await evaluate();
      if(result.kind==='resolved')return batch.map(target=>({wholeDocument:false,...result.values[target.id]!}));
      const mid=Math.ceil(batch.length/2);
      const left=await collect(batch.slice(0,mid));
      return left.concat(await collect(batch.slice(mid)));
    };
    const scopes=await collect(targets);
    recordExecutionEvidence('edit-targets-selected',{identity,targets:targets.map((target,index)=>({...target,...scopes[index]}))});
    const merged=mergeAuthorTextScopes(content,scopes);
    if(!merged.selections.length)throw Object.assign(new Error('None of the requested targets occurs in the supplied document. Select the correct source instead of widening the edit.'),{code:'ARTIFACT_EDIT_TARGET_NOT_FOUND',identity,targets});
    return merged;
  }
}
