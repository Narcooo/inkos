import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Value} from '@sinclair/typebox/value';
import {RetainedLineOperationSchema,type RetainedLineOperation,StoredAuthorTextScopeSchema, authorTextScopeContract, type AuthorTextScope, type AuthorTextEditContract} from '../agents/author-edit-scope.js';
import {commitAtomicFileSet} from '../utils/atomic-file-set.js';
import {recordExecutionEvidence} from './execution-evidence.js';
import {textOffsetSelectionEditContract,textRangeEditContract,textSelectionEditContract,type TextEditRange} from '../utils/text-range-edits.js';
import {splitSourceLines} from '../utils/source-text.js';

/** A tool operation may narrow author permission, never widen it. Build only
 * the intersecting slots so a writer cannot reset earlier permitted changes. */
export function narrowAuthorTextPermission(content:string,permission:AuthorTextEditContract,operation:readonly TextEditRange[]|string, source?:{workId:string;artifactId:string;revisionId:string},requireEachRange=false):AuthorTextEditContract{
  const offsets=[0];for(const line of splitSourceLines(content))offsets.push(offsets.at(-1)!+line.length);
  const limits = typeof operation === 'string'
    ? textSelectionEditContract(content, operation).ranges
    : textRangeEditContract(content, operation).ranges.map(range => ({
        startOffset: offsets[range.startLine - 1]!,
        endOffset: offsets[range.endLine]!,
      }));
  const covered=new Set<number>();
  const spans=permission.ranges.flatMap(range=>{
    const start='startOffset' in range?range.startOffset:offsets[range.startLine-1]!;
    const end='endOffset' in range?range.endOffset:offsets[range.endLine]!;
    return limits.flatMap(({startOffset:limitStart, endOffset:limitEnd},index)=>{
      // A deleted slot at a shared line boundary belongs to the following
      // range; EOF belongs to the last range. Never emit it twice.
      if(start===end&&(start<limitStart||start>limitEnd||(start===limitEnd&&limitEnd<content.length)))return [];
      const startOffset=Math.max(start,limitStart),endOffset=Math.min(end,limitEnd);
      if(startOffset>endOffset||(startOffset===endOffset&&start!==end))return [];
      covered.add(index);
      return [{startOffset,endOffset,singleLine:'singleLine' in range&&range.singleLine===true}];
    });
  });
  if (!spans.length || (requireEachRange && covered.size!==limits.length)) {
    const allowed = permission.ranges.map(range => ({
      startLine: range.startLine, endLine: range.endLine,
      startOffset: 'startOffset' in range ? range.startOffset : offsets[range.startLine-1]!,
      endOffset: 'endOffset' in range ? range.endOffset : offsets[range.endLine]!,
    }));
    throw Object.assign(new Error("The proposed edit falls outside the author's selections."), {
      code: "ARTIFACT_EDIT_OPERATION_BOUNDARY",
      recovery: {
        ...(source ? {action: "workspace__read", parameters: source} : {}),
        allowed, uncovered:limits.filter((_,index)=>!covered.has(index)), proposed: limits.map(({startOffset,endOffset}) => ({startOffset,endOffset})),
        reason: "Use these addresses in the current text to locate the requested change. Preserve text outside the permitted selections. Report a finding in protected text separately.",
      },
    });
  }
  return{...textOffsetSelectionEditContract(content,spans),focus:permission.focus,originalSelectionTexts:permission.originalSelectionTexts??permission.ranges.map(range=>range.content)};
}

/** Match immutable fragments around arbitrary replacements without regex
 * backtracking. Earliest ordered matches leave maximal room for later pieces. */
export function matchesProtectedFragments(content:string,parts:readonly string[]):boolean{
  const prefix=parts[0]??'',suffix=parts.at(-1)??'';
  if(!content.startsWith(prefix)||!content.endsWith(suffix))return false;
  let cursor=prefix.length;
  const end=content.length-suffix.length;
  if(cursor>end)return false;
  for(const part of parts.slice(1,-1)){
    const index=content.indexOf(part,cursor);
    if(index<0||index+part.length>end)return false;
    cursor=index+part.length;
  }
  return true;
}

export type AuthorScopeStep = <T>(name:string,read:(data:unknown)=>T,resolve:()=>Promise<T>)=>Promise<T>;

async function readDecision<T>(root:string,file:string,parse:(value:unknown)=>T):Promise<{value:T;restored:true}|undefined>{
  let text:string;
  try{text=await readFile(join(root,file),'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  try{return {value:parse(JSON.parse(text)),restored:true};}
  catch(cause){throw Object.assign(new Error('The saved author-scope decision could not be read.',{cause}),{code:'AUTHOR_SCOPE_RECORD_INVALID',path:file});}
}

async function readOrResolve<T>(root:string,file:string,parse:(value:unknown)=>T,resolve:()=>Promise<T>) {
  const saved=await readDecision(root,file,parse);
  if(saved)return saved;
  const value=await resolve();
  await commitAtomicFileSet({rootDir:root,writes:[{relativePath:file,content:JSON.stringify(value,null,2)}]});
  return {value,restored:false};
}

/** Resolve permission once against the request's immutable source. Later prose
 * can change paragraph counts, but cannot redefine what the author selected. */
interface PermissionInput {
  projectRoot:string; workId:string; artifactId:string; revisionId:string;
  originalContent:string; currentContent:string; authorRequest:string;
  selectorVersion?:number;
  operation?:{key:string;select:()=>Promise<AuthorTextScope|RetainedLineOperation>};
  select:(source:string,authorRequest:string,step:AuthorScopeStep)=>Promise<AuthorTextScope>;
}
type EditablePermission=AuthorTextEditContract&{originalSelectionTexts:string[];operationBound:boolean};
export function resolveAuthorTextPermission(input:PermissionInput & {operation?:undefined}):Promise<EditablePermission>;
export function resolveAuthorTextPermission(input:PermissionInput):Promise<EditablePermission|RetainedLineOperation>;
export async function resolveAuthorTextPermission(input:PermissionInput):Promise<EditablePermission|RetainedLineOperation>{
  const {projectRoot,workId,artifactId,revisionId,originalContent,currentContent,authorRequest}=input;
  const key=createHash('sha256').update(JSON.stringify({version:input.selectorVersion??1,workId,artifactId,revisionId,originalContent,authorRequest})).digest('hex');
  const relativePath=join('.inkos','author-text-permissions',`${key}.json`);
  const step:AuthorScopeStep=async(name,parse,resolve)=>{
    const id=createHash('sha256').update(JSON.stringify([key,name])).digest('hex');
    const file=join('.inkos','author-text-permissions','steps',id+'.json');
    const result=await readOrResolve(projectRoot,file,parse,resolve);
    recordExecutionEvidence('author-scope-step',{workId,artifactId,revisionId,name,id,restored:result.restored});
    return result.value;
  };
  const parse=(data:unknown)=>Value.Parse(StoredAuthorTextScopeSchema,data) as AuthorTextScope;
  const broad=input.operation ? await readDecision(projectRoot,relativePath,parse) : undefined;
  const bounded=input.operation && !broad ? input.operation : undefined;
  const file=bounded ? join('.inkos','author-text-permissions','operations',createHash('sha256').update(JSON.stringify([key,bounded.key])).digest('hex')+'.json') : relativePath;
  const parseOperation=(data:unknown):AuthorTextScope|RetainedLineOperation=>{
    if(bounded && Value.Check(RetainedLineOperationSchema,data))return data;
    return parse(data);
  };
  const {value:selected}=broad??await readOrResolve(projectRoot,file,parseOperation,async()=>{
    const scope=bounded ? await bounded.select() : await input.select(originalContent,authorRequest,step);
    if(!("kind" in scope))authorTextScopeContract(originalContent,scope);
    return scope;
  });
  if("kind" in selected)return selected;
  const originalContract=authorTextScopeContract(originalContent,selected);
  let contract=originalContract;
  if(!selected.wholeDocument&&currentContent!==originalContent){
    const ranges=originalContract.ranges.map(range=>{
      if(!('startOffset' in range)||!('endOffset' in range)||typeof range.startOffset!=='number'||typeof range.endOffset!=='number')throw new Error('Partial author selections require source offsets.');
      return {startOffset:range.startOffset,endOffset:range.endOffset,singleLine:'singleLine' in range&&range.singleLine===true};
    });
    const merged:typeof ranges=[];
    for(const range of ranges){
      const previous=merged.at(-1);
      if(previous&&previous.endOffset===range.startOffset){previous.endOffset=range.endOffset;previous.singleLine=previous.singleLine&&range.singleLine&&!/[\r\n]/u.test(originalContent.slice(previous.startOffset,previous.endOffset));}
      else merged.push({...range});
    }
    let cursor=0;
    const protectedParts=merged.map(range=>{const text=originalContent.slice(cursor,range.startOffset);cursor=range.endOffset;return text;});
    protectedParts.push(originalContent.slice(cursor));
    if(!matchesProtectedFragments(currentContent,protectedParts))throw Object.assign(new Error('Protected source changed after this request began. Start a new request against the current revision.'),{code:'ARTIFACT_EDIT_BASELINE_CONFLICT',workId,artifactId,revisionId});
    const left:number[]=[],right:number[]=[];
    cursor=protectedParts[0]!.length;
    for(const part of protectedParts.slice(1,-1)){const index=currentContent.indexOf(part,cursor);left.push(index);cursor=index+part.length;}
    cursor=currentContent.length-protectedParts.at(-1)!.length;
    for(let i=protectedParts.length-2;i>=1;i--){const part=protectedParts[i]!;const index=currentContent.lastIndexOf(part,cursor-part.length);right.unshift(index);cursor=index;}
    if(left.some((position,index)=>position!==right[index]))throw Object.assign(new Error('The current text has multiple possible mappings to the original edit selections. Do not guess or widen the edit.'),{code:'ARTIFACT_EDIT_BASELINE_AMBIGUOUS',workId,artifactId,revisionId});
    cursor=protectedParts[0]!.length;
    const projected=merged.map((range,index)=>{
      const endOffset=index<left.length?left[index]!:currentContent.length-protectedParts.at(-1)!.length;
      const span={startOffset:cursor,endOffset,singleLine:range.singleLine};cursor=endOffset+protectedParts[index+1]!.length;return span;
    });
    contract={...textOffsetSelectionEditContract(currentContent,projected),focus:originalContract.focus};
  }else if(selected.wholeDocument&&currentContent!==originalContent){
    contract=authorTextScopeContract(currentContent,selected);
  }
  const originalSelectionTexts=originalContract.ranges.map(range=>range.content);
  recordExecutionEvidence('edit-scope-selected',{workId,artifactId,revisionId,authority:'author_request',sourceRanges:originalContract.ranges,ranges:contract.ranges,currentContentHash:createHash('sha256').update(currentContent).digest('hex')});
  return {...contract,originalSelectionTexts,operationBound:bounded!==undefined};
}
