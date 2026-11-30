import {authorTextScopeContract,authorEditPermission,type RetainedLineOperation} from './author-edit-scope.js';
import {SourceLocatorAgent} from './source-locator.js';
import type {RevisionPassage} from './revision-evidence.js';
import {createStoryIntervalTool} from './story-interval.js';
import {createReviewQuoteTool} from './review-quote.js';
import {createReviewCalculationTool} from './review-calculation.js';
import {currentExecutionAuthorRequest,currentExecutionBaselineWork,currentExecutionWork} from '../harness/execution-evidence.js';
import {resolveAuthorTextPermission,narrowAuthorTextPermission,type AuthorScopeStep} from '../harness/author-text-permission.js';
import {readArtifactRevision} from '../harness/artifact-reader.js';
import { BaseAgent, type AgentContext } from "./base.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { Observation } from "../models/observation.js";
import type { ContextPackage } from "../models/input-governance.js";
import { countChapterLength, assertChapterLength } from "../utils/length-metrics.js";
import { Type } from '@sinclair/typebox';
import { numberReviewSource } from '../models/observation.js';
import {textRangeEditContract,textSelectionEditContract,TextEditRangeSchema,type TextEditRange} from '../utils/text-range-edits.js';
import { ChapterRewriteToolSchema } from "./reviser-tool.js";
import {chapterDocumentBody} from '../utils/chapter-document.js';
import {sourceLineBodies,splitSourceLines} from '../utils/source-text.js';
import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";

export type ReviseMode = "polish" | "rewrite" | "rework" | "anti-detect" | "spot-fix";

export const DEFAULT_REVISE_MODE: ReviseMode = "rewrite";

export interface ReviseOutput {
  readonly revisedContent: string;
  readonly retainedOperation?:RetainedLineOperation;
  readonly wordCount: number;
  readonly editPermission?: ReturnType<typeof authorEditPermission>;
  readonly tokenUsage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

export class ReviserAgent extends BaseAgent {
  get name(): string {
    return "reviser";
  }

  async reviseChapter(
    _bookDir: string,
    chapterContent: string,
    chapterNumber: number,
    observations: ReadonlyArray<Observation>,
    mode: ReviseMode = DEFAULT_REVISE_MODE,
    _genre?: string,
    options?: {
      readonly language: "zh" | "en";
      readonly chapterTitle?:string;
      readonly instruction?:string;
      readonly revisionPlan?: { readonly sharedDecisions: string; readonly chapterInstruction?: string; readonly targetLines?: readonly TextEditRange[] };
      readonly reviewedLines?:{reader:AgentContext;evidence:readonly RevisionPassage[];instruction:string};
      readonly targetText?:string;
      readonly candidateText?:string;
      /** Host-resolved immutable source for a chapter stored inside another artifact. */
      readonly authorSource?: {
        readonly workId:string; readonly artifactId:string; readonly revisionId:string;
        readonly content:string; readonly request:string;
      };
      readonly contextPackage: ContextPackage;
      readonly lengthSpec?: LengthSpec;
      /** Observe a complete source-bound candidate without adopting it. */
      readonly onCandidate?: (content: string) => Promise<void>;
    },
  ): Promise<ReviseOutput> {
    if (!options) throw new Error("Reviser requires governed context and language.");
    const body=(content:string)=>options.chapterTitle===undefined?content:chapterDocumentBody(content,chapterNumber,options.chapterTitle,options.language);
    const originalInput=chapterContent;
    const normalizedBody=body(chapterContent);
    const wrapperLines=splitSourceLines(chapterContent.slice(0,chapterContent.length-normalizedBody.length)).length;
    const plannedRanges=options.revisionPlan?.targetLines?.map(({startLine,endLine})=>({
      startLine:startLine-wrapperLines,endLine:endLine-wrapperLines,
    }));
    chapterContent=normalizedBody;
    const isEnglish = options.language === "en";
    const reviewObservations = observations.length > 0
      ? observations.map((issue) => [
          `- ${issue.code}: ${issue.summary}`,
          ...(issue.evidence.length > 0
            ? [`  ${isEnglish ? "Evidence" : "证据"}: ${issue.evidence.join("; ")}`]
            : []),
        ].join("\n")).join("\n")
      : (isEnglish ? "- Follow the user's explicit revision instruction in the governed context." : "- 按 governed context 中的用户明确修订要求执行。");
    const observationList = [options.instruction, reviewObservations].filter(Boolean).join("\n\n");
    const context = renderNarrativeSelectedContext(options.contextPackage.selectedContext, options.language);
    const lengthBlock = options.lengthSpec
      ? (isEnglish
          ? `\n## Length contract\n${JSON.stringify({...options.lengthSpec,currentCount:countChapterLength(chapterContent,options.lengthSpec.countingMode),unit:"words"})}`
          : `\n## 篇幅要求\n${JSON.stringify({...options.lengthSpec,currentCount:countChapterLength(chapterContent,options.lengthSpec.countingMode),unit:"正文非空白字符，含标点，不含标题"})}`)
      : "";
    const systemPrompt = buildRevisionProtocol(mode, options.language);
    const authorRequest=options.authorSource?.request??currentExecutionAuthorRequest();
    const baseline=currentExecutionBaselineWork();
    const work=currentExecutionWork();
    const prefix=`source/chapters/${String(chapterNumber).padStart(4,'0')}_`;
    const originalArtifact=baseline&&baseline.id===work?.id?baseline.artifacts.find(artifact=>artifact.revisions.some(revision=>revision.id===artifact.currentRevisionId&&revision.path.startsWith(prefix)&&revision.path.endsWith('.md'))):undefined;
    const predatesRequest=baseline===undefined||Boolean(originalArtifact);
    let authorized:ReturnType<typeof authorTextScopeContract>|undefined;
    let scopeSource=chapterContent;
    let operationBound=false;
    if(authorRequest&&(options.authorSource||predatesRequest)){
      const select=(source:string,request:string,step?:AuthorScopeStep)=>new SourceLocatorAgent(this.ctx).select(source,request,{kind:'chapter',chapterNumber,title:options.chapterTitle},step);
      if(options.authorSource){
        scopeSource=body(options.authorSource.content);
        const check=options.reviewedLines;
        // Source line numbers may be used directly only on the edition in which they were planned.
        const subset=check && plannedRanges && scopeSource===chapterContent ? {
          lines:plannedRanges.map(r=>r.startLine),instruction:check.instruction,evidence:check.evidence,
        } : undefined;
        const permission=await resolveAuthorTextPermission({projectRoot:this.ctx.projectRoot,...options.authorSource,
          originalContent:scopeSource,currentContent:chapterContent,authorRequest,selectorVersion:8,select,
          operation:subset && check ? {key:JSON.stringify({v:1,chapterNumber,model:check.reader.model,subset}),
            select:()=>new SourceLocatorAgent(check.reader).selectReviewedLines(scopeSource,authorRequest,{kind:'chapter',chapterNumber,title:options.chapterTitle},subset)} : undefined});
        if("kind" in permission){
          const sourceLines=sourceLineBodies(scopeSource);
          if(!subset || permission.decisions.length!==subset.lines.length || permission.decisions.some((item,i)=>
            item.line!==subset.lines[i] || sourceLines[item.line-1]!==item.sourceText ||
            !authorRequest.includes(item.authorWords) || !subset.instruction.includes(item.instructionWords))){
            throw Object.assign(new Error('The retained-line receipt does not match this operation and source.'),{code:'AUTHOR_SCOPE_RECORD_INVALID'});
          }
          if(options.candidateText!==undefined && options.candidateText!==originalInput)throw Object.assign(
            new Error('An unfinished edit differs from the source the reviewed instruction retains. Replan against that candidate.'),{code:'ARTIFACT_EDIT_CANDIDATE_CONFLICT'});
          return {revisedContent:originalInput,retainedOperation:permission,
            wordCount:countChapterLength(normalizedBody,options.lengthSpec?.countingMode??(isEnglish?'en_words':'zh_chars'))};
        }
        authorized=permission;operationBound=permission.operationBound;
      }else if(originalArtifact?.currentRevisionId&&baseline){
        const original=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:baseline.id,artifactId:originalArtifact.id,revisionId:originalArtifact.currentRevisionId});
        scopeSource=body(original.bytes.toString('utf8'));
        authorized=await resolveAuthorTextPermission({projectRoot:this.ctx.projectRoot,workId:baseline.id,artifactId:originalArtifact.id,revisionId:original.revision.id,originalContent:scopeSource,currentContent:chapterContent,authorRequest,selectorVersion:8,select});
      }else authorized=authorTextScopeContract(chapterContent,await select(chapterContent,authorRequest));
    }
    const scopedAuthorRequest = authorRequest && authorized
      ? authorRequest : undefined;
    const source=mode==='spot-fix'||authorized?numberReviewSource(chapterContent):chapterContent;
    const userPrompt = scopedAuthorRequest ? JSON.stringify({
      instruction: scopedAuthorRequest,
      chapterNumber,
      ...(options.revisionPlan ? { revisionPlan: {
        ...options.revisionPlan,
        application: "Keep the same shared facts across the selected passages. Apply only changes supported by the author request, within the supplied editable text.",
      } } : {}),
      // A localized edit executes the original request directly. A second
      // creative plan can substitute a different subject within the same bytes.
      ...(options.instruction?.trim() && !('startOffset' in authorized!.ranges[0]!) ? {revisionGuidance: {
        source: 'coordinator',
        instruction: options.instruction,
        authority: 'advice_within_author_scope',
      }} : {}),
      // The task memo is the coordinator's proposed rewrite, not story evidence.
      // Keep it out of factual references and supply current advice above.
      references: options.contextPackage.selectedContext.filter(entry => entry.source !== 'runtime/chapter_memo'),
      observations,
      ...(options.lengthSpec ? {lengthContract: {...options.lengthSpec,
        unit:options.lengthSpec.countingMode==='en_words'?'words':'non-whitespace-characters',
        currentCount: countChapterLength(chapterContent, options.lengthSpec.countingMode)}} : {}),
      currentChapter: source,
    }) : isEnglish
      ? `Revise chapter ${chapterNumber}.\n\n## Observations or instruction\n${observationList}\n\n## Governed context\n${context}${lengthBlock}\n\n## Current chapter\n${source}`
      : `修订第${chapterNumber}章。\n\n## 观察或用户指令\n${observationList}\n\n## 权威上下文\n${context}${lengthBlock}\n\n## 当前章节\n${source}`;
    const messages = [
      { role: "system" as const, content: systemPrompt },
      { role: "user" as const, content: userPrompt },
    ];
    if(options.candidateText)messages.push({role:'user',content:JSON.stringify({unfinishedCandidate:body(options.candidateText),instruction:'Continue improving this unfinished candidate toward the original request. The original chapter remains authoritative for facts and protected text. Return only the requested replacement fields or complete revision; do not restart from the original when this candidate already addresses part of the task.'})});
    const outputBudget = Math.min(this.ctx.client.defaults.maxTokens, Math.max(8192, Math.ceil((options.lengthSpec?.target ?? chapterContent.length) * 4) + 8192));
    const output = authorized || mode === "spot-fix" || options.targetText!==undefined
      ? await this.submitSpotFix(messages, chapterContent, outputBudget, options.lengthSpec,options.targetText??(operationBound?undefined:plannedRanges),options.onCandidate,authorized,mode==='spot-fix')
      : await this.submitRewrite(messages, outputBudget, options.lengthSpec,body,options.onCandidate);
    const wordCount = options.lengthSpec
      ? countChapterLength(output.revisedContent, options.lengthSpec.countingMode)
      : output.wordCount;
    const editPermission=scopedAuthorRequest?authorEditPermission(authorized):undefined;
    return { ...output, wordCount, ...(editPermission?{editPermission}:{}) };
  }

  private async submitSpotFix(
    messages: ReadonlyArray<{ readonly role: "system" | "user"; readonly content: string }>,
    originalChapter: string,
    maxTokens: number,
    lengthSpec?: LengthSpec,
    targetText?:string|readonly TextEditRange[],
    onCandidate?: (content: string) => Promise<void>,
    authorized?:ReturnType<typeof authorTextScopeContract>,
    selectOperationRanges=false,
  ): Promise<ReviseOutput> {
    let planUsage={promptTokens:0,completionTokens:0,totalTokens:0};
    let contract:ReturnType<typeof textRangeEditContract>|ReturnType<typeof textSelectionEditContract>|ReturnType<typeof authorTextScopeContract>;
    // Whole-chapter permission is an upper bound, not an instruction to
    // regenerate it. A local operation chooses the text it actually needs.
    if (targetText !== undefined) {
      contract = authorized
        ? narrowAuthorTextPermission(originalChapter, authorized, targetText,undefined,typeof targetText!=="string")
        : typeof targetText==="string" ? textSelectionEditContract(originalChapter,targetText) : textRangeEditContract(originalChapter,targetText);
    } else if (authorized && (!selectOperationRanges || 'startOffset' in authorized.ranges[0]!)) {
      contract = authorized;
    }
    else{
    const plan=await this.submitStructured(messages,{
      name:'submit_chapter_edit_ranges',label:'Select chapter edit ranges',
      description:'Select the smallest non-overlapping inclusive source line ranges needed for the requested local changes. Do not submit prose or select unrelated passages.',
      parameters:Type.Object({ranges:Type.Array(TextEditRangeSchema,{minItems:1})},{additionalProperties:false}),
      validate:result=>{textRangeEditContract(originalChapter,result.ranges);return result;},
    },{maxTokens:Math.min(maxTokens,4096),professionalGuidance:false});
    planUsage=plan.usage;
    contract=authorized?narrowAuthorTextPermission(originalChapter,authorized,plan.result.ranges):textRangeEditContract(originalChapter,plan.result.ranges);
    }
    const fixedContent=contract.apply(Object.fromEntries(Object.keys(contract.parameters.properties).map(field=>[field, ''])));
    const fixedLength=lengthSpec?countChapterLength(fixedContent,lengthSpec.countingMode):undefined;
    const replacementBudget=lengthSpec&&fixedLength!==undefined?{
      countingMode:lengthSpec.countingMode,fixedContentLength:fixedLength,
      unit:lengthSpec.countingMode==='en_words'?'words':'non-whitespace-characters',
      minimum:Math.max(0,(lengthSpec.minChapterLength??0)-fixedLength),
      ...(lengthSpec.maxChapterLength===undefined?{}:{maximum:lengthSpec.maxChapterLength-fixedLength}),
    }:undefined;
    if(replacementBudget?.maximum!==undefined&&replacementBudget.maximum<0)throw Object.assign(new Error('The protected text alone exceeds the chapter maximum. These edit ranges cannot satisfy both scope and length constraints.'),{code:'CHAPTER_EDIT_SCOPE_CONFLICT',replacementBudget});
    const replacementFields=Object.keys(contract.parameters.properties);
    const editableRanges = contract.ranges.map((range, index) => ({field: replacementFields[index], ...range}));
    const fieldLengths=(replacements:Record<string,string>)=>lengthSpec
      ? replacementFields.map((field,index)=>({field,
          originalCount:countChapterLength(contract.ranges[index]!.content,lengthSpec.countingMode),
          submittedCount:countChapterLength(replacements[field]!,lengthSpec.countingMode)}))
      : undefined;
    const { result, usage } = await this.submitStructured([...messages,{role:'user',content:JSON.stringify({editableRanges,replacementBudget,instruction:'Submit only replacement text in each named field. Read protectedPrefix, your proposed replacement and protectedSuffix together as one sentence. Keep the wording and punctuation supplied by either neighbor in that neighbor. These selections identify the original authorized source, even if the current revision split a selection into multiple paragraphs. Continue improving the current prose within that same permission. The replacement budget is shared by all fields, not per field. Allocate it across the selections before writing. Rephrase redundant wording to make room for the requested change while preserving established facts. For non-whitespace-characters, punctuation, Latin letters and digits also count; only whitespace is excluded. Keep the original trailing newline when present. Preserve all source bytes outside the selected ranges.'})}], {
      name: "submit_chapter_range_replacements",
      label: "Submit chapter range replacements",
      description: "Submit replacement prose only within the author-authorized source selections, using their named fields.",
      parameters: contract.parameters,
      supportingTools:[createStoryIntervalTool(),createReviewCalculationTool(),createReviewQuoteTool(new Map([["chapter",originalChapter]]))],
      validate: async result => {
        const candidate=contract.apply(result);
        await onCandidate?.(candidate);
        try{assertChapterLength(candidate,lengthSpec);}
        catch(error){
          const failure=error as Error&{code?:string;delivery?:object};
          if(failure.code!=='CHAPTER_LENGTH_OUT_OF_RANGE')throw error;
          const sourceLength=lengthSpec?countChapterLength(originalChapter,lengthSpec.countingMode):undefined;
          const submittedLength=lengthSpec&&fixedLength!==undefined?countChapterLength(candidate,lengthSpec.countingMode)-fixedLength:undefined;
          const measuredBudget=replacementBudget&&submittedLength!==undefined?{...replacementBudget,submittedLength,
            increaseByAtLeast:Math.max(0,replacementBudget.minimum-submittedLength),
            ...(replacementBudget.maximum===undefined?{}:{reduceByAtLeast:Math.max(0,submittedLength-replacementBudget.maximum)})}:replacementBudget;
          throw Object.assign(new Error(JSON.stringify({code:failure.code,...failure.delivery,scope:'selected_ranges',replacementBudget:measuredBudget,fieldLengths:fieldLengths(result),source:{length:sourceLength,unchangedByThisAttempt:true},candidateCommitted:false,instruction:'Revise only the named replacement fields. Their individual counts locate the excess or shortage; the assembled chapter measurement is authoritative. Meet the entire measured reduction or increase in the next submission, not just part of it. Rephrase the selected passages when small deletions cannot recover enough space; preserve facts and the requested creative effect. Do not repeat the rejected wording unchanged or modify protected surrounding text.'})),{code:failure.code,delivery:failure.delivery,replacementBudget:measuredBudget});
        }
        return result;
      },
    }, {maxTokens,professionalGuidance:!('startOffset' in contract.ranges[0]!)});
    const revisedContent = contract.apply(result);
    return {
      revisedContent,
      wordCount: revisedContent.length,
      tokenUsage:{promptTokens:planUsage.promptTokens+usage.promptTokens,completionTokens:planUsage.completionTokens+usage.completionTokens,totalTokens:planUsage.totalTokens+usage.totalTokens},
    };
  }

  private async submitRewrite(
    messages: ReadonlyArray<{ readonly role: "system" | "user"; readonly content: string }>,
    maxTokens: number,
    lengthSpec?: LengthSpec,
    normalizeContent:(content:string)=>string=content=>content,
    onCandidate?:(content:string)=>Promise<void>,
  ): Promise<ReviseOutput> {
    const { result, usage } = await this.submitStructured(messages, {
      name: "submit_revised_chapter",
      label: "Submit revised chapter",
      description: "Submit the complete revised chapter and addressed observations.",
      parameters: ChapterRewriteToolSchema,
      validate: async result => {
        const revisedContent=normalizeContent(result.revisedContent);
        if(!revisedContent.trim())throw Object.assign(new Error('Submit chapter prose in addition to its title'),{code:'CHAPTER_BODY_EMPTY'});
        await onCandidate?.(revisedContent);
        assertChapterLength(revisedContent,lengthSpec);
        return{...result,revisedContent};
      },
    }, {  maxTokens });
    return {
      revisedContent: result.revisedContent,
      wordCount: result.revisedContent.length,
      tokenUsage: usage,
    };
  }
}

function buildRevisionProtocol(mode: ReviseMode, language: "zh" | "en"): string {
  const modes: Record<ReviseMode, { readonly en: string; readonly zh: string }> = {
    polish: { en: "Edit wording only; keep facts, events, characters, and causality.", zh: "只改文字表面，保持事实、事件、人物和因果。" },
    rewrite: { en: "Rewrite the affected passages; rewrite the whole chapter only when the instruction spans it.", zh: "重写受影响段落；只有要求跨越整章时才重写整章。" },
    rework: { en: "Scenes and conflict may be restructured within the supplied authority.", zh: "可在输入权威范围内重构场景与冲突。" },
    "anti-detect": { en: "Change wording only while preserving story facts and causality.", zh: "只调整文字表面，保持剧情事实和因果。" },
    "spot-fix": { en: "Select only the source line ranges needed for the local request, then replace those ranges while preserving surrounding text.", zh: "先选择局部请求涉及的原文行范围，再替换这些范围，保留范围外正文。" },
  };
  return language === "en"
    ? `Revise with the activated professional Skill and governed context. ${modes[mode].en} Submit the result through the required tool.`
    : `按已激活的专业 Skill 和 governed context 修订。${modes[mode].zh}通过指定结果工具提交。`;
}
