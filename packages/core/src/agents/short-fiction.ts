import {reviewQuestionGroups,type QuestionRecovery} from './review-question-groups.js';
import {recordExecutionEvidence} from "../harness/execution-evidence.js";
import type { ActivatedSkillGuidance } from '../agent/skill-tool.js';
import { BaseAgent, resolveWorkerMethod, type AgentContext } from "./base.js";
import { ReviserAgent } from "./reviser.js";
import {createStoryIntervalTool} from './story-interval.js';
import {createStoryScheduleTool} from './story-schedule.js';
import {revisionEvidence,RepairEvidenceRole,type RepairSourceFact} from './revision-evidence.js';
import {createReviewQuoteTool} from './review-quote.js';
import {createReviewCalculationTool} from './review-calculation.js';
import {shortAuthorScopeRequest, type ShortAuthorScope} from './short-revision-scope.js';
import { z } from "zod";
import {sourceLineBodies} from "../utils/source-text.js";
import { Type, type Static } from "@sinclair/typebox";
import {
  countChapterLength,
  buildLengthSpec,
  resolveLengthCountingMode,
} from "../utils/length-metrics.js";
import {
  type ShortFictionLanguage,
  type ShortFictionReferencePromptInput,
  buildShortFictionDraftReviewSystemPrompt,
  buildShortFictionDraftReviewUserPrompt,
  buildShortFictionOutlineSystemPrompt,
  buildShortFictionOutlineUserPrompt,
  buildShortFictionPackageSystemPrompt,
  buildShortFictionPackageUserPrompt,
  buildShortFictionWriterSystemPrompt,
  buildShortFictionWriterUserPrompt,
} from "../prompts/short-fiction.js";
import { ShortDraftBatchToolSchema, ShortDraftChapterToolSchema, ShortRevisionChapterToolSchema, shortDraftBatchToolSchema, shortOutlineToolSchema, ShortPackageToolSchema, ShortRevisionPlanSchema, shortRevisionPlanSubmissionSchema } from "./short-fiction-tool.js";
import { citesSourceGroups, numberReviewSource, type Observation, resolveObservationSources } from "../models/observation.js";

export const SHORT_FICTION_DEFAULT_CHAPTERS = 12;
export const SHORT_FICTION_DEFAULT_COVER_SIZE = "960x1280";
export const SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER = 1000;
export const SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER = 650;

export type { ShortFictionLanguage } from "../prompts/short-fiction.js";

export interface ShortFictionOutline {
  readonly storyTitle: string;
  readonly rawContent: string;
}

export interface ShortFictionChapter {
  readonly number: number;
  readonly title: string;
  readonly content: string;
  readonly charCount: number;
}

export interface ShortFictionBatchDraft {
  readonly storyTitle: string;
  readonly openingHook?: string;
  readonly chapters: ReadonlyArray<ShortFictionChapter>;
  readonly rawContent: string;
}

export interface ShortFictionMeasurements {
  readonly title: string;
  readonly chapterCount: number;
  readonly totalLength: number;
  readonly unit: "words" | "non-whitespace-characters";
  readonly openingHookLength: number;
  readonly chapterLengths: Array<{number:number;length:number}>;
}

export function measureShortFictionDraft(draft: ShortFictionBatchDraft, language: ShortFictionLanguage = "zh"): ShortFictionMeasurements {
  const mode=resolveLengthCountingMode(language);
  const chapterLengths=draft.chapters.map(chapter=>({number:chapter.number,length:countChapterLength(chapter.content,mode)}));
  const openingHookLength=countChapterLength(draft.openingHook??"",mode);
  return {title:draft.storyTitle,chapterCount:draft.chapters.length,
    totalLength:chapterLengths.reduce((total,chapter)=>total+chapter.length,openingHookLength),
    unit:language==="en"?"words":"non-whitespace-characters",openingHookLength,chapterLengths};
}

export const ShortFictionBatchDraftSchema = z.object({
  storyTitle: z.string().min(1),
  openingHook: z.string().optional(),
  chapters: z.array(z.object({
    number: z.number().int().positive(),
    title: z.string(),
    content: z.string(),
    charCount: z.number().int().nonnegative(),
  }).strict()),
  rawContent: z.string(),
}).strict();

export interface ShortFictionSalesPackage {
  readonly title: string;
  readonly intro: string;
  readonly sellingPoints: ReadonlyArray<string>;
  readonly coverPrompt: string;
  readonly rawContent: string;
}

function renderSalesCopy(sales: ShortFictionSalesPackage, language: ShortFictionLanguage): string {
  const synopsis = language === "en" ? "## Synopsis" : "## 简介";
  const points = language === "en" ? "## Selling Points" : "## 卖点";
  return [`# ${sales.title}`, "", synopsis, "", sales.intro, "", points, "",
    ...sales.sellingPoints.map(point => `- ${point}`)].join("\n");
}

function safeFileName(value: string): string {
  const cleaned = value
    .replace(/[\\/:\0*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "short-fiction";
}

export function shortTitlePath(title:string):string|undefined {
  const name=`${safeFileName(title)}.md`;
  if(['full.md','sales-package.md','cover-prompt.md'].includes(name.toLowerCase()))return undefined;
  return `source/final/${name}`;
}

export function renderShortFictionSalesPackage(sales: ShortFictionSalesPackage, language: ShortFictionLanguage): string {
  const cover = language === "en" ? "## Cover Prompt" : "## 封面提示词";
  return [renderSalesCopy(sales, language), "", cover, "", sales.coverPrompt].join("\n");
}

export function shortPackageReviewMethod(context: AgentContext): Promise<ActivatedSkillGuidance> {
  return resolveWorkerMethod(context, 'inkos-sales-package-review');
}

export function shortManuscriptReviewMethod(context: AgentContext): Promise<ActivatedSkillGuidance> {
  return resolveWorkerMethod(context, 'inkos-short-writing');
}

function separateBriefClauses(brief: string, quotes: string[]): boolean {
  // Quotes have already been checked against the original source by the review tool.
  return quotes.some(first => quotes.some(second =>
    first !== second && brief.indexOf(first) + first.length <= brief.lastIndexOf(second)));
}

export interface ShortFictionDraftReview {
  readonly summary: string;
  readonly observations: ReadonlyArray<Observation>;
}

export interface ShortRevisionProgress {
  readonly plan: Static<typeof ShortRevisionPlanSchema>;
  readonly draft: ShortFictionBatchDraft;
  readonly completed: ReadonlyArray<number>;
}

/** The host may count edits already written and registered by this operation. */
type BeforeShortChapterWrites = (progress:ShortRevisionProgress)=>Promise<void | "reviewed_staged_edition">;

export interface ShortFictionReference extends ShortFictionReferencePromptInput {
  readonly path?: string;
  readonly text: string;
}

export interface ShortFictionOutlineInput {
  readonly title?: string;
  readonly direction: string;
  readonly chapterCount: number;
  readonly charsPerChapter: number;
  readonly reference?: ShortFictionReference;
  readonly language?: ShortFictionLanguage;
}

export interface ShortFictionDraftInput {
  readonly title?: string;
  readonly openingHookChars?: number;
  readonly direction: string;
  readonly outlineMarkdown: string;
  readonly chapterCount: number;
  readonly charsPerChapter: number;
  readonly minChapterLength?: number;
  readonly maxChapterLength?: number;
  readonly maxChaptersPerCall?: number;
  readonly language?: ShortFictionLanguage;
  readonly chapterNumbers?: readonly number[];
  readonly permissionReader?:AgentContext;
  readonly currentFindings?: readonly Observation[];
  readonly sourceFacts?: readonly RepairSourceFact[];
  readonly rejectedProposal?: {readonly plan: ShortRevisionProgress["plan"]; readonly issues: ReadonlyArray<Observation>};
  readonly authorScope?: ShortAuthorScope;
  readonly authorSource?: {
    readonly workId:string; readonly artifactId:string; readonly revisionId:string;
    readonly request:string; readonly draft:ShortFictionBatchDraft;
  };
  readonly onProgress?: (message: string) => void;
  readonly onBatchComplete?: (
    draft: ShortFictionBatchDraft,
    completedChapterNumbers: ReadonlyArray<number>,
  ) => void | Promise<void>;
}

export interface ShortFictionDraftReviewInput extends ShortFictionDraftInput {
  readonly questionRecovery?:QuestionRecovery;
  readonly reviewQuestions?:readonly string[];
  readonly reference?: ShortFictionReference;
  readonly revisionRequest?: string;
  readonly reviewScope?: string;
  readonly draft: ShortFictionBatchDraft;
  readonly comparison?: {
    readonly scope: "episode_start" | "parent_revision";
    readonly before: { readonly artifactId: string; readonly revisionId: string; readonly checksum: string };
    readonly after: { readonly artifactId: string; readonly revisionId: string; readonly checksum: string };
    readonly draft: ShortFictionBatchDraft;
  };
}

export interface ShortFictionPackageInput {
  readonly previousPackage?: Omit<ShortFictionSalesPackage, "rawContent">;
  readonly direction: string;
  readonly draft: ShortFictionBatchDraft;
  readonly language?: ShortFictionLanguage;
  readonly revision?: {
    readonly previous: ShortFictionSalesPackage;
    readonly observations: ReadonlyArray<Observation>;
  };
}

export class ShortFictionOutlineAgent extends BaseAgent {
  get name(): string {
    return "short-fiction-outline";
  }

  async createOutline(input: ShortFictionOutlineInput): Promise<ShortFictionOutline> {
    const response = await this.submitStructured([
        { role: "system", content: buildShortFictionOutlineSystemPrompt(input.language) },
        { role: "user", content: buildShortFictionOutlineUserPrompt(input, input.language) },
      ], {
        name: "submit_short_outline",
        label: "Submit short-fiction outline",
        description: "Submit the story title and complete readable plan.",
        parameters: shortOutlineToolSchema(input.chapterCount,input.title),
        supportingTools:[createStoryIntervalTool(),createReviewCalculationTool()],
      }, {  maxTokens: Math.min(8192, safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)) });

    return {
      storyTitle: response.result.storyTitle.trim(),
      rawContent: [response.result.planMarkdown.trim(), ...Array.from({length:input.chapterCount},(_,index) => (
        `## ${input.language === "en" ? `Chapter ${index+1}` : `第${index+1}章`}\n\n${(response.result as Record<string,string>)[`chapter_${index+1}_plan`]!.trim()}`
      ))].join("\n\n"),
    };
  }
}

export class ShortFictionWriterAgent extends BaseAgent {
  constructor(ctx:AgentContext,private readonly planningContext?:AgentContext){super(ctx);}
  get name(): string {
    return "short-fiction-writer";
  }

  async selectAuthorScope(draft:ShortFictionBatchDraft, authorRequest:string):Promise<ShortAuthorScope> {
    const request=shortAuthorScopeRequest(draft,authorRequest);
    return (await this.submitStructured(request.messages,request.tool,{professionalGuidance:false})).result;
  }

  async reviseDraft(input: ShortFictionDraftInput & {
    readonly draft: ShortFictionBatchDraft;
    readonly review: string;
    readonly resume?: ShortRevisionProgress;
    readonly beforeChapterWrites?: BeforeShortChapterWrites;
    readonly onRevisionProgress?: (progress: ShortRevisionProgress) => Promise<void>;
  }): Promise<{draft:ShortFictionBatchDraft;outlineMarkdown:string}> {
    const scope = input.authorScope;
    if (!input.resume && scope?.opening && !scope.wholeManuscript && !scope.outline && !scope.storyTitle &&
        scope.chapterNumbers.length === 0 && input.chapterCount === input.draft.chapters.length) {
      const request = input.authorSource?.request ?? input.direction;
      const openingHook = await this.writeOpening(input, input.draft, {request, review: input.review});
      return this.applyRevisionPlan(input, {revisionBrief:request, openingHook,
        outlineMarkdown:input.outlineMarkdown, chapters:[]});
    }
    const submittedPlan: Static<typeof ShortRevisionPlanSchema> = input.resume?.plan ?? (input.chapterNumbers?.length === 1 && !input.currentFindings?.length && !input.authorScope?.opening && !input.authorScope?.outline && !input.authorScope?.storyTitle ? {
      revisionBrief:input.direction,chapters:input.chapterNumbers.map(number=>({number,instruction:input.direction})),
    } : await (this.planningContext?new ShortFictionWriterAgent(this.planningContext):this).planRevision(input,Boolean(input.beforeChapterWrites)));
    const plan={...submittedPlan,outlineMarkdown:submittedPlan.outlineMarkdown??input.outlineMarkdown};
    return this.applyRevisionPlan(input,plan);
  }

  private async planRevision(input:ShortFictionDraftInput & {readonly draft:ShortFictionBatchDraft;readonly review:string}, reviewUnchanged:boolean):Promise<Static<typeof ShortRevisionPlanSchema>> {
    function instructionFor(result: Record<string,unknown>, decisionKey: string, instructionKey: string): string | undefined {
      const editing=result[decisionKey]==='edit';
      const instruction=(result[instructionKey] as string | undefined)?.trim();
      if (editing !== (instruction!==undefined) || instruction==='') throw Object.assign(new Error(
        'Provide an instruction only for an edit decision. Kept or unselected parts keep their registered text.'), {
        code:'SHORT_REVISION_DECISION_CONFLICT', decisionKey, instructionKey,
      });
      return instruction;
    }
    const sources=manuscriptTextSources(input.draft);
    const basis=revisionEvidence(sources,input.currentFindings??[],input.rejectedProposal?.issues??[]);
    const reviewedSources=[...new Set(basis.passages.map(p=>p.sourceId))];
    const fixedLayout=reviewedSources.length>0 && input.authorSource!==undefined && input.authorScope!==undefined
      && !input.authorScope.wholeManuscript && !input.authorScope.outline && !input.authorScope.storyTitle
      && !input.authorScope.chapterTitleNumbers?.length && input.chapterCount===input.draft.chapters.length;
    const numbered=fixedLayout ? input.draft.chapters.map(chapter=>{
      const sourceId=`manuscript-chapter-${chapter.number}`;
      return {number:chapter.number,sourceId,text:numberReviewSource(sources.get(sourceId)!)};
    }) : undefined;
    const lineCounts=fixedLayout ? new Map(input.draft.chapters.map(ch=>[ch.number,sourceLineBodies(sources.get(`manuscript-chapter-${ch.number}`)!).length])) : undefined;
    const normalize = (result: Record<string, unknown>): Static<typeof ShortRevisionPlanSchema> => ({
      storyTitle:typeof result.storyTitle==='string'?result.storyTitle.trim():undefined,
      revisionBrief:result.revisionBrief as string,
      ...(result.passageOutcomes===undefined?{}:{passageOutcomes:result.passageOutcomes as Record<string,string>}),
      outlineMarkdown:typeof result.outlineMarkdown==="string"?result.outlineMarkdown:undefined,
      openingInstruction:instructionFor(result,'openingDecision','openingInstruction'),
      chapters:Array.from({length:input.chapterCount},(_,index):ShortRevisionProgress["plan"]["chapters"][number]=>{
        const number=index+1, sourceNumber=result[`chapter_${number}_sourceNumber`];
        if(fixedLayout){
          const action=result[`chapter_${number}_action`] as undefined | {action:"keep";fact:string} | {action:"edit";lines:number[];instruction:string};
          return action?.action==="edit"
            ? {number,instruction:action.instruction,bodyLines:action.lines.map(line=>line-1).sort((a,b)=>a-b)}
            : {number};
        }
        const instruction=instructionFor(result,`chapter_${number}_decision`,`chapter_${number}_instruction`);
        return {number,...(typeof sourceNumber==="number"?{sourceNumber}:{}),...(instruction===undefined?{}:{instruction})};
      }).filter(chapter=>(chapter.sourceNumber!==undefined&&chapter.sourceNumber!==chapter.number)||chapter.instruction!==undefined),
    });
    const {result}=await this.submitStructured([
      {role:"system",content:[
        "Plan only the changes required by the author's current request. The supplied slots are the only chapters to plan. Put shared decisions in revisionBrief. An unchanged opening is reused verbatim; use openingDecision and openingInstruction for an authorized change. An opening-only change needs no chapter edits.",
        fixedLayout
          ? "Submit one chapter_N_action per selected chapter. Select keep and state the retained fact, or select edit and submit the instruction and numbered source lines together. Only an edit action is executed. The writer may change only author-permitted text on those lines. The shared brief does not issue edits."
          : "Select each chapter's action in chapter_N_decision. For edit, put the editing instruction in chapter_N_instruction. Omit the instruction for keep, including chapters used only for context. Chapter fields refer to final slots. When restructuring, give the complete updated outline and map each displaced sourceNumber. Source number 0 needs a new scene instruction. Use each unchanged source scene only once.",
        "Use the supplied final chapter count. Preserve author constraints and chronology. Reviewer and coordinator suggestions are diagnoses to verify against the manuscript, not permission to expand the edit."
      ].join(" ")},
      {role:"user",content:JSON.stringify({title:input.draft.storyTitle,userRequest:input.authorSource?.request??input.direction,allowedParts:input.authorScope,
        ...(input.authorSource?{revisionGuidance:{source:'coordinator',instruction:input.direction,authority:'advice_within_author_scope'}}:{}),
        ...(basis.editionFindings.length || basis.rejectedEffects.length ? {repairEvidence:basis} : {}),
        ...(input.sourceFacts ? {sourceFacts:input.sourceFacts} : {}),
        requiredChapterCount:input.chapterCount,allowedChapterNumbers:input.chapterNumbers,outline:input.outlineMarkdown,review:input.review,originalManuscript:numbered??input.draft.chapters,openingHook:input.draft.openingHook,...(input.openingHookChars?{openingHookTarget:openingHookLengthContract(input.openingHookChars,input.language)}:{})})},
    ],{name:"submit_short_revision_plan",label:"Plan requested revision",description:"Submit only authorized changes to the book title, chapters, opening scene or outline.",parameters:shortRevisionPlanSubmissionSchema(
      input.chapterNumbers ?? allChapterNumbers(input.chapterCount), input.draft.chapters.length, {
        storyTitle: input.authorScope?.storyTitle === true,
        opening: input.authorScope ? input.authorScope.opening : !input.chapterNumbers?.length,
        outline: !input.authorScope || input.authorScope.wholeManuscript || input.authorScope.outline,
      }, input.chapterNumbers !== undefined, reviewedSources, lineCounts),maxTurns:6,supportingTools:[createStoryScheduleTool(sources,basis.passages),createStoryIntervalTool(),createReviewCalculationTool(),createReviewQuoteTool(sources)],validate:(plan)=>{
      this.validateRevisionPlan(normalize(plan),input,reviewUnchanged);
      return plan;
    }},
    {maxTokens:safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)});
    return normalize(result);
  }

  private validateRevisionPlan(plan:Static<typeof ShortRevisionPlanSchema>,input:ShortFictionDraftInput & {draft:ShortFictionBatchDraft}, reviewUnchanged:boolean):void {
    const sourceCount=input.draft.chapters.length;
    if(plan.storyTitle!==undefined&&!plan.storyTitle.trim())throw Object.assign(new Error('A revised book title must contain text.'),{code:'SHORT_REVISION_PLAN_INVALID'});
    if(plan.storyTitle!==undefined&&plan.storyTitle!==input.draft.storyTitle&&!input.authorScope?.storyTitle)throw Object.assign(new Error('The book title is outside the author-authorized scope.'),{code:'SHORT_REVISION_OUT_OF_SCOPE'});
    if(input.chapterNumbers&&plan.chapters.some(chapter=>!input.chapterNumbers!.includes(chapter.number)))throw Object.assign(new Error("The plan changes a chapter outside the author's selected scope."),{code:"SHORT_REVISION_OUT_OF_SCOPE"});
    if(input.chapterNumbers?.length&&!input.authorScope?.opening&&(plan.openingInstruction!==undefined||plan.openingHook!==undefined&&plan.openingHook.trim()!==(input.draft.openingHook??"")))throw Object.assign(new Error("The opening is outside the selected chapter scope."),{code:"SHORT_REVISION_OUT_OF_SCOPE"});
    if(input.openingHookChars&&plan.openingHook!==undefined&&plan.openingHook.trim()!==(input.draft.openingHook??""))validateOpeningHook(plan.openingHook,input.openingHookChars,input.language);
    if(!reviewUnchanged)this.assertExecutableRevision(plan,input);
    if(new Set(plan.chapters.map(chapter=>chapter.number)).size!==plan.chapters.length
      ||plan.chapters.some(chapter=>chapter.number<1||chapter.number>input.chapterCount
        ||(chapter.sourceNumber!==undefined&&(chapter.sourceNumber<0||chapter.sourceNumber>sourceCount))
        ||(!chapter.instruction?.trim()&&(chapter.sourceNumber===undefined||chapter.sourceNumber===0))))throw Object.assign(new Error("Each new scene requires a writing instruction; every destination and original source must be valid."),{code:"SHORT_REVISION_PLAN_INVALID"});
    const copies=new Map<number,number[]>();
    for(let number=1;number<=input.chapterCount;number++){
      const item=plan.chapters.find(chapter=>chapter.number===number);
      if(item?.instruction?.trim())continue;
      const source=item?.sourceNumber??number;
      if(source>sourceCount)throw Object.assign(new Error("A new chapter requires a writing instruction."),{code:"SHORT_REVISION_PLAN_INVALID",chapterNumber:number});
      copies.set(source,[...(copies.get(source)??[]),number]);
    }
    const duplicates=[...copies].filter(([,destinations])=>destinations.length>1).map(([sourceNumber,destinations])=>({sourceNumber,destinations}));
    if(duplicates.length)throw Object.assign(new Error(JSON.stringify({code:"SHORT_REVISION_SOURCE_REUSED",duplicates,requiredChapterCount:input.chapterCount,instruction:"Assign every affected final slot. Move each unchanged original scene once and write a distinct scene in any remaining slot."})),{code:"SHORT_REVISION_SOURCE_REUSED"});
    if((input.chapterCount!==sourceCount||plan.chapters.some(chapter=>chapter.sourceNumber!==undefined&&chapter.sourceNumber!==chapter.number))&&!plan.outlineMarkdown?.trim())throw Object.assign(new Error("Provide the outline for the restructured manuscript."),{code:"SHORT_REVISION_OUTLINE_REQUIRED"});
  }

  private assertExecutableRevision(plan:ShortRevisionProgress["plan"],input:ShortFictionDraftInput & {draft:ShortFictionBatchDraft}):void {
    if(!plan.chapters.length&&input.chapterCount===input.draft.chapters.length
      &&(plan.storyTitle===undefined||plan.storyTitle===input.draft.storyTitle)
      &&plan.openingInstruction===undefined&&(plan.openingHook===undefined||plan.openingHook.trim()===(input.draft.openingHook??""))
      &&(plan.outlineMarkdown===undefined||plan.outlineMarkdown===input.outlineMarkdown))throw Object.assign(new Error("The summary did not select an executable change. Supply an editing decision for each chapter needing a change, or supply the authorized new title, opening, outline, or chapter mapping."),{code:"SHORT_REVISION_PLAN_EMPTY"});
  }

  private async applyRevisionPlan(input:ShortFictionDraftInput & {readonly draft:ShortFictionBatchDraft;readonly review:string;readonly resume?:ShortRevisionProgress;readonly beforeChapterWrites?:BeforeShortChapterWrites;readonly onRevisionProgress?:(progress:ShortRevisionProgress)=>Promise<void>},plan:Static<typeof ShortRevisionPlanSchema>&{outlineMarkdown:string}):Promise<{draft:ShortFictionBatchDraft;outlineMarkdown:string}> {
    this.validateRevisionPlan(plan,input,Boolean(input.beforeChapterWrites));
    let draft=input.resume?.draft ?? input.draft;
    if(draft.chapters.length!==input.chapterCount)draft={...draft,chapters:Array.from({length:input.chapterCount},(_,index)=>draft.chapters.find(chapter=>chapter.number===index+1)??{number:index+1,title:"",content:"",charCount:0})};
    const completed=[...(input.resume?.completed ?? [])];
    const restructuring=input.chapterCount!==input.draft.chapters.length||plan.chapters.some(chapter=>chapter.sourceNumber!==undefined&&chapter.sourceNumber!==chapter.number);
    const scoped=Boolean(input.authorSource&&input.authorScope&&(!input.authorScope.wholeManuscript||!restructuring));
    const initialProgress = {plan,draft,completed};
    await input.onRevisionProgress?.(initialProgress);
    if(input.beforeChapterWrites){
      const reviewed=await input.beforeChapterWrites(initialProgress);
      if(reviewed!=="reviewed_staged_edition")this.assertExecutableRevision(plan,input);
    }
    for(const chapterPlan of plan.chapters) {
      if(completed.includes(chapterPlan.number)) continue;
      const chapter=draft.chapters.find(item=>item.number===chapterPlan.number)!;
      const originalChapter=chapterPlan.sourceNumber===0?undefined:input.draft.chapters.find(item=>item.number===(chapterPlan.sourceNumber??chapter.number))!;
      if(!chapterPlan.instruction?.trim()&&!scoped) {
        draft={...draft,chapters:draft.chapters.map(item=>item.number===chapter.number?{...originalChapter!,number:chapter.number}:item)};
        completed.push(chapter.number);
        await input.onRevisionProgress?.({plan,draft,completed});
        continue;
      }
      const otherChapters=draft.chapters.filter(item=>item.number!==chapter.number);
      if(scoped&&input.authorSource&&input.authorScope){
        const original=input.authorSource.draft.chapters.find(item=>item.number===chapter.number);
        if(!original)throw Object.assign(new Error('The authorized chapter is absent from the original manuscript.'),{code:'SHORT_REVISION_OUT_OF_SCOPE'});
        let content=chapter.content,title=chapter.title;
        if(input.authorScope.chapterNumbers.includes(chapter.number)||(input.authorScope.wholeManuscript&&input.authorScope.chapterNumbers.length===0)){
          const plannedContent=chapterPlan.bodyLines ? input.draft.chapters.find(c=>c.number===chapter.number)!.content : content;
          const revised=await new ReviserAgent(this.ctx).reviseChapter('',plannedContent,chapter.number,[],'spot-fix',undefined,{
            ...(chapterPlan.bodyLines && input.beforeChapterWrites && input.permissionReader ? {reviewedLines:{
              reader:input.permissionReader,instruction:chapterPlan.instruction!,
              evidence:[...revisionEvidence(manuscriptTextSources(input.draft),input.currentFindings??[],input.rejectedProposal?.issues??[]).passages,
                ...(input.sourceFacts??[])],
            }} : {}),
            ...(plannedContent!==content?{candidateText:content}:{}),
            language:input.language??'zh',chapterTitle:original.title,
            instruction:JSON.stringify({revisionBrief:plan.revisionBrief,chapterInstruction:chapterPlan.instruction}),
            ...(chapterPlan.bodyLines || plan.chapters.length > 1 || plan.openingHook !== undefined ? {
              revisionPlan: {sharedDecisions: plan.revisionBrief, chapterInstruction: chapterPlan.instruction,
                targetLines:chapterPlan.bodyLines?.map(line=>({startLine:line,endLine:line}))},
            } : {}),
            authorSource:{...input.authorSource,content:original.content},
            contextPackage:{chapter:chapter.number,selectedContext:[
              {source:'original-manuscript',reason:'Preserve continuity with the opening and the other chapters of this revision.',excerpt:JSON.stringify({openingHook:plan.openingHook ?? draft.openingHook,chapters:otherChapters}),protection:'protected'},
            ]},
            lengthSpec:buildLengthSpec(input.charsPerChapter,input.language,{minChapterLength:input.minChapterLength??1,maxChapterLength:input.maxChapterLength}),
            onCandidate:async candidate=>{
              const distance=(text:string)=>{const count=countChapterLength(text,resolveLengthCountingMode(input.language));return Math.max(0,(input.minChapterLength??1)-count,count-(input.maxChapterLength??Infinity));};
              const current=draft.chapters.find(item=>item.number===chapter.number)!;
              if(current.content===original.content||distance(candidate)<distance(current.content)){
                draft=mergeShortFictionBatch(draft,asShortDraftBatch({storyTitle:input.draft.storyTitle,number:chapter.number,title:original.title,content:candidate}),input.chapterCount,input.language);
                await input.onRevisionProgress?.({plan,draft,completed});
              }
            },
          });
          if(revised.retainedOperation){
            plan={...plan,chapters:plan.chapters.filter(item=>item.number!==chapter.number),
              retainedOperations:[...(plan.retainedOperations??[]),{chapter:chapter.number,receipt:revised.retainedOperation}]};
            const retainedProgress={plan,draft,completed};
            await input.onRevisionProgress?.(retainedProgress);
            recordExecutionEvidence('short-revision-chapter-retained',{chapter:chapter.number,receipt:revised.retainedOperation});
            const reviewed=await input.beforeChapterWrites!(retainedProgress);
            if(reviewed!=="reviewed_staged_edition")this.assertExecutableRevision(plan,input);
            continue;
          }
          content=revised.revisedContent;
        }
        if(input.authorScope.chapterTitleNumbers?.includes(chapter.number)){
          const result=await this.submitStructured([
            {role:'system',content:'Revise only this chapter title as requested by the author. Keep its promise grounded in the supplied chapter.'},
            {role:'user',content:JSON.stringify({authorRequest:input.authorSource.request,chapterNumber:chapter.number,currentTitle:title,content})},
          ],{name:'submit_short_revision_title',label:'Revise an authorized chapter title',description:'Submit only the requested chapter title.',parameters:Type.Object({title:Type.String({minLength:1})},{additionalProperties:false})});
          title=result.result.title;
        }else title=original.title;
        const bound={storyTitle:input.draft.storyTitle,number:chapter.number,title,content};
        validateRequestedShortChapter(bound,[chapter.number],input,true);
        draft=mergeShortFictionBatch(draft,asShortDraftBatch(bound),input.chapterCount,input.language);
        completed.push(chapter.number);
        await input.onRevisionProgress?.({plan,draft,completed});
        continue;
      }
      const compressCandidate=async()=>{
        const pending=draft.chapters.find(item=>item.number===chapter.number)!;
        // Preserve the developed candidate. Mechanical compression uses the
        // same bounded, source-bound edits as other local chapter revisions.
        const repaired=await new ReviserAgent(this.ctx).reviseChapter("",pending.content,chapter.number,[{
          code:"CHAPTER_LENGTH_OUT_OF_RANGE",assessment:"issue",category:"quality",evidence:[],
          summary:"Compress this existing candidate to the supplied length range. Remove repeated explanation or redundant phrasing while preserving its events, facts, knowledge, chronology, decisions and complete scenes. Do not repeat the semantic rewrite or change its title.",
        }],"spot-fix",undefined,{language:input.language??"zh",contextPackage:{chapter:chapter.number,selectedContext:[{
          source:"revision-scope",reason:"Keep this revision's scope while fitting its candidate to the length contract.",excerpt:input.direction,protection:"protected",
        }]},
          onCandidate:async content=>{
            const mode=resolveLengthCountingMode(input.language),count=countChapterLength(content,mode);
            const best=draft.chapters.find(item=>item.number===chapter.number)!;
            if(count>input.maxChapterLength!&&count<countChapterLength(best.content,mode)){
              const candidate=mergeShortFictionBatch(draft,asShortDraftBatch({storyTitle:input.draft.storyTitle,number:chapter.number,title:pending.title,content}),input.chapterCount,input.language);
              validateShortFictionDraftForFinal({...candidate,chapters:[candidate.chapters.find(item=>item.number===chapter.number)!]},{expectedChapters:1,minChapterLength:1,language:input.language});
              draft=candidate;
              await input.onRevisionProgress?.({plan,draft,completed});
            }
          },
          lengthSpec:buildLengthSpec(input.charsPerChapter,input.language,{minChapterLength:input.minChapterLength??1,maxChapterLength:input.maxChapterLength})});
        const result={title:pending.title,content:repaired.revisedContent};
        validateRequestedShortChapter({...result,storyTitle:input.draft.storyTitle,number:chapter.number},[chapter.number],input,true);
        return {result};
      };
      const originalDestination=input.draft.chapters.find(item=>item.number===chapter.number);
      const retainedCandidate=Boolean(input.resume&&chapter.content.trim()&&chapter.content!==originalDestination?.content);
      const resumeCompression=retainedCandidate&&input.maxChapterLength!==undefined
        &&countChapterLength(chapter.content,resolveLengthCountingMode(input.language))>input.maxChapterLength;
      const revised=resumeCompression?await compressCandidate():await this.submitStructured([
        {role:"system",content: input.language==="en"
          ? "Use the activated Skill, user request and revision plan to revise the specified chapter. Submit its title and complete prose within the supplied length range. Express the revision as in-world actions and dialogue; keep editorial chapter references and review instructions in the plan, outside the story prose."
          : "按已激活的 Skill、用户修改要求与修订方案修改指定章节，提交本章标题和完整正文，并满足给定篇幅范围。把修改落实为故事中的行动与对白；章号引用、审稿意见和修改说明留在方案中，不写进故事正文。"},
        {role:"user",content:JSON.stringify({storyTitle:input.draft.storyTitle,userRequest:input.direction,chapterNumber:chapter.number,currentLength:countChapterLength(chapterPlan.sourceNumber===0&&!retainedCandidate?"":chapter.content,resolveLengthCountingMode(input.language)),targetLength:input.charsPerChapter,minLength:input.minChapterLength,maxLength:input.maxChapterLength,lengthUnit:input.language==="en"?"words":"non-whitespace characters including punctuation",corrections:plan.revisionBrief,outline:plan.outlineMarkdown,instruction:chapterPlan.instruction,...(chapterPlan.sourceNumber!==undefined&&chapterPlan.sourceNumber!==chapter.number?{originalChapter}:{}),currentChapter:chapterPlan.sourceNumber===0&&!retainedCandidate?undefined:chapter,otherChapters})},
      ],{name:"submit_short_revision_chapter",label:"Revise one chapter",description:`Submit the title and prose for chapter ${chapter.number}.`,parameters:ShortRevisionChapterToolSchema,
        supportingTools:[createStoryIntervalTool(),createReviewCalculationTool(),createReviewQuoteTool(manuscriptTextSources(draft))],
        validate:async(result)=>{
          const bound = {...result,storyTitle:input.draft.storyTitle,number:chapter.number};
          validateRequestedShortChapter(bound,[chapter.number],input);
          const candidate=mergeShortFictionBatch(draft,asShortDraftBatch(bound),input.chapterCount,input.language);
          const changed=candidate.chapters.find(item=>item.number===chapter.number)!;
          validateShortFictionDraftForFinal({...candidate,chapters:[changed]},{expectedChapters:1,minChapterLength:1,language:input.language});
          const distance=(content:string)=>{
            const length=countChapterLength(content,resolveLengthCountingMode(input.language));
            return Math.max(0,(input.minChapterLength??1)-length,length-(input.maxChapterLength??Infinity));
          };
          const current=draft.chapters.find(item=>item.number===chapter.number)!;
          const firstReplacement=!current.content.trim()||current.content===originalDestination?.content;
          if(distance(changed.content)>0&&(firstReplacement||distance(changed.content)<distance(current.content))){
            // Keep improving candidates across interrupted corrections without
            // marking the destination complete or replacing the final manuscript.
            // The destination's old prose is not a replacement candidate, even
            // when the plan creates a new scene or maps a different source.
            draft=candidate;
            await input.onRevisionProgress?.({plan,draft,completed});
          }
          validateRequestedShortChapter(bound,[chapter.number],input,true);
          validateShortFictionDraftForFinal({storyTitle:bound.storyTitle,rawContent:"",chapters:[{number:bound.number,title:bound.title,content:bound.content,charCount:0}]},{expectedChapters:1,minChapterLength:input.minChapterLength,language:input.language});
          return result;
        }}, {maxTokens:chapterPlan.sourceNumber===0 ? safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens) : Math.min(8192,this.ctx.client.defaults.maxTokens)}).catch(async error=>{
          const pending=draft.chapters.find(item=>item.number===chapter.number)!;
          if((error as {code?:string}).code!=="SHORT_CHAPTER_TOO_LONG" || input.maxChapterLength===undefined
            || countChapterLength(pending.content,resolveLengthCountingMode(input.language))<=input.maxChapterLength)throw error;
          return compressCandidate();
        });
      draft=mergeShortFictionBatch(draft,asShortDraftBatch({...revised.result,storyTitle:input.draft.storyTitle,number:chapter.number}),input.chapterCount,input.language);
      completed.push(chapter.number);
      await input.onRevisionProgress?.({plan,draft,completed});
    }
    draft={...draft,storyTitle:plan.storyTitle??draft.storyTitle};
    if (plan.openingInstruction && plan.openingHook===undefined) {
      const openingHook=await this.writeOpening(input,draft,{request:input.authorSource?.request??input.direction,review:input.review,instruction:plan.openingInstruction});
      plan={...plan,openingHook};
      draft={...draft,openingHook};
      await input.onRevisionProgress?.({plan,draft,completed});
    } else if (plan.openingHook!==undefined) {
      draft={...draft,openingHook:plan.openingHook.trim()||undefined};
    }
    return {draft:{...draft,rawContent:renderShortFictionDraftMarkdown(draft,input.language)},outlineMarkdown:plan.outlineMarkdown};
  }

  async writeDraft(input: ShortFictionDraftInput): Promise<ShortFictionBatchDraft> {
    // Buffered requests have a total deadline. Keep their default output bounded
    // while retaining one whole-story drafting stage and explicit caller control.
    const outputBudget=this.ctx.client.stream===false && input.maxChaptersPerCall===undefined
      ? Math.min(8192,this.ctx.client.defaults.maxTokens) : this.ctx.client.defaults.maxTokens;
    const batches = buildShortFictionChapterBatches(
      input.chapterNumbers ?? allChapterNumbers(input.chapterCount),
      input.charsPerChapter,
      outputBudget,
      input.maxChaptersPerCall,
    );
    let currentDraft: ShortFictionBatchDraft | undefined;
    const submitBatch = (chapterNumbers: number[]) => this.submitStructured([
          { role: "system", content: buildShortFictionWriterSystemPrompt(input.language) },
          {
            role: "user",
            content: buildShortFictionWriterUserPrompt({
              ...input,
              chapterNumbers,
              ...(currentDraft ? { previousDraftMarkdown: renderShortFictionDraftMarkdown(currentDraft, input.language) } : {}),
            }, input.language),
          },
        ], {
          name: chapterNumbers.length === 1 ? "submit_short_chapter" : "submit_short_draft_batch",
          label: "Submit short-fiction draft batch",
          description: "Submit the requested complete chapter drafts.",
          parameters: chapterNumbers.length === 1 ? ShortDraftChapterToolSchema : shortDraftBatchToolSchema(chapterNumbers,input.title),
          // Preserve structurally complete candidates. Length and opening-scene
          // repair belong to the completion pass, before final acceptance.
          validate: result => validateRequestedShortChapter(result, chapterNumbers, input),
        }, {maxTokens:safeShortFictionOutputBudget(outputBudget)});
    while (batches.length) {
      const chapterNumbers = batches.shift()!;
      let response: Awaited<ReturnType<typeof submitBatch>>;
      try {
        response = await submitBatch(chapterNumbers);
      } catch (error) {
        this.ctx.signal?.throwIfAborted();
        if (!(error instanceof Error && "code" in error && error.code === "MODEL_OUTPUT_LIMIT") || chapterNumbers.length === 1) throw error;
        // No typed batch was submitted. Retry only these unwritten chapters;
        // preserve the model's output headroom and the preceding story context.
        const mid = Math.ceil(chapterNumbers.length / 2);
        const parts = [chapterNumbers.slice(0,mid), chapterNumbers.slice(mid)];
        recordExecutionEvidence('short-draft-batch-split',{code:error.code,chapterNumbers,nextBatches:parts});
        input.onProgress?.(input.language==='en'
          ? `Output limit reached for chapters ${chapterNumbers.join(', ')}. Continuing with ${parts[0]!.join(', ')} first.`
          : `第 ${chapterNumbers.join('、')} 章达到模型输出上限，先续写第 ${parts[0]!.join('、')} 章。`);
        batches.unshift(...parts);
        continue;
      }
      currentDraft = mergeShortFictionBatch(currentDraft, asShortDraftBatch(response.result, chapterNumbers), input.chapterCount, input.language);
      const incomplete = new Set(findIncompleteShortFictionChapters(currentDraft,input));
      const completedChapterNumbers=currentDraft.chapters.filter(chapter=>!incomplete.has(chapter.number)).map(chapter=>chapter.number);
      await input.onBatchComplete?.(currentDraft, completedChapterNumbers);
    }

    if (!currentDraft) throw new Error("Short-fiction writer returned no chapter batch");
    return currentDraft;
  }

  async continueDraft(input: ShortFictionDraftInput & { readonly draft: ShortFictionBatchDraft }): Promise<ShortFictionBatchDraft> {
    let currentDraft = mergeShortFictionBatch(input.draft, {
      storyTitle:input.draft.storyTitle,chapters:[],
    },input.chapterCount,input.language);
    if(input.title&&currentDraft.storyTitle!==input.title)throw Object.assign(new Error("The saved draft has a different story title"),{code:"SHORT_TITLE_MISMATCH",expectedTitle:input.title,actualTitle:currentDraft.storyTitle});
    const missingChapters = findIncompleteShortFictionChapters(currentDraft, input);
    if (missingChapters.length) {
      // Completion and later revision share the same chapter editor. The host
      // selects invalid slots; writing a new batch is not a repair operation.
      const revised = await this.applyRevisionPlan({
        ...input, draft:currentDraft, chapterNumbers:missingChapters, review:"",
        onRevisionProgress:async progress=>{
          if(progress.draft===currentDraft)return;
          const invalid=new Set(findIncompleteShortFictionChapters(progress.draft,input));
          await input.onBatchComplete?.(progress.draft,progress.draft.chapters.filter(chapter=>!invalid.has(chapter.number)).map(chapter=>chapter.number));
        },
      }, {
        revisionBrief:"Complete only the selected invalid chapters. Preserve valid chapters, the independent opening scene, chronology and evidence. Keep each chapter within its own story boundary.",
        outlineMarkdown:input.outlineMarkdown,
        chapters:missingChapters.map(number=>{
          const chapter=currentDraft.chapters.find(chapter=>chapter.number===number)!;
          const length=countChapterLength(chapter.content,resolveLengthCountingMode(input.language));
          const operation=!chapter.content.trim()?"Write the missing complete scene"
            :input.maxChapterLength!==undefined&&length>input.maxChapterLength
              ?"Condense this existing chapter: retain the core conflict, evidence, decisions and transitions; remove repeated explanation and nonessential beats"
              :"Complete this chapter with concrete action, dialogue and evidence";
          return {number,sourceNumber:chapter.content.trim()?number:0,
            instruction:`${operation}. Current measured length: ${length}. Target: ${input.charsPerChapter}; minimum: ${input.minChapterLength??1}; maximum: ${input.maxChapterLength??"not specified"}. Do not import the following chapter's events.`};
        }),
      });
      currentDraft = revised.draft;
    }
    if (!input.openingHookChars) return currentDraft;
    const contract = openingHookLengthContract(input.openingHookChars, input.language);
    const length = countChapterLength(currentDraft.openingHook ?? "", resolveLengthCountingMode(input.language));
    if (length >= contract.minimum && length <= contract.maximum) return currentDraft;
    const completed={...currentDraft,openingHook:await this.writeOpening(input,currentDraft)};
    return {...completed,rawContent:renderShortFictionDraftMarkdown(completed,input.language)};
  }

  private async writeOpening(input: ShortFictionDraftInput, draft: ShortFictionBatchDraft, revision?: {request:string; review:string; instruction?:string}): Promise<string> {
    const target=input.openingHookChars;
    const lengthContract=target ? openingHookLengthContract(target,input.language) : undefined;
    const distance=(text:string|undefined)=>{
      if (!lengthContract) return 0;
      const length=countChapterLength(text??"",resolveLengthCountingMode(input.language));
      return Math.max(0,lengthContract.minimum-length,length-lengthContract.maximum);
    };
    let bestDistance=distance(draft.openingHook);
    const {result}=await this.submitStructured([
      {role:"system",content:"Write the requested independent opening scene using the finished manuscript. Preserve its events, chronology and all chapters. Submit only the opening scene. For a revision, the original author request defines the change; check review suggestions against the manuscript."},
      {role:"user",content:JSON.stringify({
        title:draft.storyTitle,lengthContract,direction:input.direction,
        ...(revision?{authorRequest:revision.request,review:revision.review,openingInstruction:revision.instruction}:{}),
        chapters:draft.chapters.map(({number,title,content})=>({number,title,content})),
        currentOpeningHook:draft.openingHook,
      })},
    ],{
      name:"submit_short_opening_hook",label:"Write opening scene",description:"Submit the independent opening scene as finished prose.",
      parameters:Type.Object({openingHook:Type.String({minLength:1})}),
      validate:async result=>{
        const candidate=result.openingHook.trim();
        if (!candidate || (revision && candidate === draft.openingHook?.trim())) throw Object.assign(
          new Error("Supply the requested change in the opening scene itself."),{code:"SHORT_OPENING_EDIT_EMPTY"});
        if (input.onBatchComplete && distance(candidate) <= bestDistance) {
          bestDistance=distance(candidate);
          const partial={...draft,openingHook:candidate};
          await input.onBatchComplete({...partial,rawContent:renderShortFictionDraftMarkdown(partial,input.language)},
            partial.chapters.map(chapter=>chapter.number));
        }
        if(target)validateOpeningHook(candidate,target,input.language);
        return result;
      },
    },{maxTokens:Math.min(16_384,this.ctx.client.defaults.maxTokens)});
    return result.openingHook.trim();
  }
}

type ShortDraftSubmission = Static<typeof ShortDraftBatchToolSchema | typeof ShortDraftChapterToolSchema | ReturnType<typeof shortDraftBatchToolSchema>>;
function validateRequestedShortChapter<T extends ShortDraftSubmission>(result: T, numbers: readonly number[], input: ShortFictionDraftInput, enforceLength = false): T {
  if(input.title&&result.storyTitle.trim()!==input.title.trim())throw Object.assign(new Error("Submit the requested story title exactly"),{code:"SHORT_TITLE_MISMATCH",expectedTitle:input.title});
  if ("number" in result && (numbers.length !== 1 || result.number !== numbers[0])) {
    throw Object.assign(new Error(`Submit only chapter ${numbers.join(", ")}`), {code:"SHORT_REVISION_OUT_OF_SCOPE"});
  }
  const chapters = asShortDraftBatch(result, numbers).chapters;
  if (chapters.length !== numbers.length || chapters.some(chapter => !numbers.includes(chapter.number)) || new Set(chapters.map(chapter=>chapter.number)).size !== numbers.length) {
    throw Object.assign(new Error(`Submit only chapters ${numbers.join(", ")}`), {code:"SHORT_REVISION_OUT_OF_SCOPE"});
  }
  // Accepted draft checkpoints satisfy the same explicit length bounds as delivery.
  if (enforceLength && input.minChapterLength !== undefined) {
    const short = chapters.map(chapter => ({number:chapter.number,length:countChapterLength(chapter.content,resolveLengthCountingMode(input.language ?? "zh"))})).filter(chapter=>chapter.length<input.minChapterLength!);
    if (short.length) {
      const details={code:"SHORT_CHAPTER_TOO_SHORT",minChapterLength:input.minChapterLength,chapters:short,instruction:"Expand the requested scene within its chapter boundary. Preserve the events assigned to neighboring chapters."};
      throw Object.assign(new Error(JSON.stringify(details)),details);
    }
  }
  if (enforceLength && input.maxChapterLength !== undefined) {
    const overlong = chapters.map(chapter => ({number:chapter.number,length:countChapterLength(chapter.content,resolveLengthCountingMode(input.language ?? "zh"))})).filter(chapter=>chapter.length>input.maxChapterLength!);
    if (overlong.length) {
      const details={code:"SHORT_CHAPTER_TOO_LONG",maxChapterLength:input.maxChapterLength,chapters:overlong,instruction:"Submit complete scenes within their own chapter plan and length limit."};
      throw Object.assign(new Error(JSON.stringify(details)),details);
    }
  }
  return result;
}
function asShortDraftBatch(result: ShortDraftSubmission, numbers?: readonly number[]): Static<typeof ShortDraftBatchToolSchema> {
  if ("chapters" in result && Array.isArray(result.chapters)) return result as Static<typeof ShortDraftBatchToolSchema>;
  if ("number" in result) {
    const {number,title,content,...story}=result as Static<typeof ShortDraftChapterToolSchema>;
    return {...story,chapters:[{number,title,content}]};
  }
  if (!numbers) throw new Error("Flat batch submission requires its requested chapter numbers");
  const fields=result as Record<string,string>;
  return {storyTitle:result.storyTitle,chapters:numbers.map(number=>({
    number,title:fields[`chapter_${number}_title`]!,content:fields[`chapter_${number}_content`]!,
  }))};
}

export class ShortFictionDraftReviewerAgent extends BaseAgent {
  get name(): string {
    return "short-fiction-draft-reviewer";
  }

  async readRepairEvidence(request:string,chapters:readonly ShortFictionChapter[],opening?:string):Promise<RepairSourceFact[]>{
    const index:Array<Pick<RepairSourceFact,"sourceId"|"sourceLine"|"quote">>=[];
    const sections=chapters.map(c=>({sourceId:`manuscript-chapter-${c.number}`,text:c.content,firstLine:2}));
    if(opening)sections.unshift({sourceId:"manuscript-opening",text:opening,firstLine:1});
    const manuscript=sections.map(({sourceId,text,firstLine})=>{
      const numbered:string[]=[];
      sourceLineBodies(text).forEach((quote,i)=>{
        if(quote.trim())numbered.push(`[${index.push({sourceId,sourceLine:firstLine+i,quote})}] ${quote}`);
      });
      return {sourceId,text:numbered.join("\n")};
    });
    const method=await shortManuscriptReviewMethod(this.ctx);
    const {result}=await this.submitStructured([
      {role:"system",content:"Read this portion of the original manuscript for the author's requested correction. Select source evidence, including relevant facts that are already compatible. Keep prerequisites and separate commitments identifiable. Do not propose replacement prose. Each passage number identifies one exact original line."},
      {role:"user",content:JSON.stringify({authorRequest:request,manuscript})},
    ],{name:"submit_short_repair_evidence",label:"Read passages for revision",description:"Select the grounded facts needed from these scenes.",
      parameters:Type.Object({facts:Type.Array(Type.Object({
        passage:Type.Integer({minimum:1,maximum:index.length}),act:Type.String({minLength:1}),
        role:RepairEvidenceRole,
      },{additionalProperties:false}))},{additionalProperties:false})},{maxTokens:5500,professionalGuidance:{method}});
    return result.facts.map(({passage,act,role})=>({...index[passage-1]!,act,role}));
  }

  async reviewRevisionPlan(input: {
    request: string; draft: ShortFictionBatchDraft; outline: string; plan: ShortRevisionProgress["plan"]; issues: readonly Observation[]; written?: readonly ShortFictionChapter[];
  }): Promise<ShortFictionDraftReview> {
    const sources = manuscriptTextSources(input.draft);
    for(const chapter of input.written??[])sources.set(`written-chapter-${chapter.number}`,chapter.title+"\n"+chapter.content);
    const proposal = input.plan;
    // Keep the original prose and the proposed edits separately addressable.
    if (proposal.outlineMarkdown !== undefined && proposal.outlineMarkdown !== input.outline) {
      sources.set("original-outline", input.outline);
    }
    sources.set("revision-proposal", [
      JSON.stringify({retainedChapters:input.draft.chapters.filter(c=>!proposal.chapters.some(edit=>edit.number===c.number)).map(c=>c.number),sharedIntent:proposal.revisionBrief, storyTitle:proposal.storyTitle,
        openingInstruction:proposal.openingInstruction, openingHook:proposal.openingHook}),
      ...proposal.chapters.map(chapter => {
        const lines=chapter.bodyLines && sourceLineBodies(input.draft.chapters.find(c=>c.number===chapter.number)!.content);
        return JSON.stringify({...chapter,...(lines?{targetText:chapter.bodyLines!.map(n=>lines[n-1])}:{})});
      }),
      ...(proposal.passageOutcomes ? [JSON.stringify({claimedEffectsToVerify:proposal.passageOutcomes})] : []),
      ...(sources.has("original-outline") ? [JSON.stringify({outlineMarkdown:proposal.outlineMarkdown})] : []),
    ].join("\n"));
    const method = await shortManuscriptReviewMethod(this.ctx);
    const evidence: Array<{sourceId:string; quote:string}>=[];
    const manuscript = [...sources].filter(([id])=>id!=="revision-proposal").map(([sourceId,text])=>{
      const lines:string[]=[];
      for (const quote of sourceLineBodies(text)) {
        if (!quote.trim()) continue;
        const id=evidence.push({sourceId,quote});
        lines.push(`[${id}] ${quote}`);
      }
      return {sourceId,lines:lines.join("\n")};
    });
    const proposalText=sources.get("revision-proposal")!;
    const decision=Type.Object({
      outcome:Type.Union([Type.Literal("still_conflicts"),Type.Literal("corrected"),
        Type.Literal("compatible"),Type.Literal("outside_request"),Type.Literal("insufficient_evidence")]),
      projectedFacts:Type.String({minLength:1,description:"State what the reader will learn after the actual instructions are applied, including the consequence for this finding."}),
      proposalLine:Type.Integer({minimum:1,maximum:sourceLineBodies(proposalText).length,description:"Number of the decisive line in the proposal."}),
      passageIds:Type.Array(Type.Integer({minimum:1,maximum:evidence.length}),{minItems:1,uniqueItems:true,
        description:"Bracketed IDs of the manuscript passages that support this projected outcome."}),
    },{additionalProperties:false});
    const slots=input.issues.map((issue,index)=>({key:`finding_${index+1}`,issue}));
    const assessments={still_conflicts:"issue",corrected:"resolved",compatible:"observation",outside_request:"observation",insufficient_evidence:"unavailable"} as const;
    const readDecisions=(submitted:Record<string, Static<typeof decision>>)=>resolveObservationSources(slots.map(({key,issue})=>{
      const value=submitted[key]!;
      return {code:issue.code,assessment:assessments[value.outcome],summary:value.projectedFacts,evidence:[],
        sourceRefs:[{sourceId:"revision-proposal",startLine:value.proposalLine,endLine:value.proposalLine},
          ...value.passageIds.map(id=>evidence[id-1]!)]};
    }),sources);
    const {result}=await this.submitStructured([
      {role:"system",content:"Assess the projected manuscript after applying the executable chapter and opening instructions. For chapters with a written-chapter source, use that actual candidate. Every retained chapter keeps its original wording, even when the shared intent describes a different outcome. A correction to a protected author requirement does not satisfy the request. Decide the disposition of each supplied finding under the original author request. A finding is a claim to verify. Return still_conflicts if the proposal would leave that conflict in place or create another conflict that prevents the requested correction. Corrected means following the actual instructions removes it. Compatible means the cited material already supports the result. Outside_request means the author did not ask to correct that finding. Use insufficient_evidence when the available material cannot settle it."},
      {role:"user",content:JSON.stringify({authorRequest:input.request,findings:Object.fromEntries(slots.map(({key,issue})=>[key,issue])),
        manuscript,proposal:numberReviewSource(proposalText)})},
    ],{name:"submit_short_proposal_review",label:"Assess the proposed revision",
      description:"Return one evidenced projected outcome per existing finding.",
      parameters:Type.Object(Object.fromEntries(slots.map(({key})=>[key,decision])),{additionalProperties:false}),
      supportingTools:[createStoryIntervalTool(),createReviewCalculationTool(),createReviewQuoteTool(sources)],
      validate:submitted=>{readDecisions(submitted);return submitted;},
    },{maxTokens:3900,professionalGuidance:{method}});
    const observations=readDecisions(result);
    return {summary:observations.map(item=>item.summary).join("\n"),observations};
  }

  async reviewDraft(input: ShortFictionDraftReviewInput): Promise<ShortFictionDraftReview> {
    const sources = shortReviewSources(input);
    if(input.reviewQuestions && input.reviewQuestions.length>1){
      return reviewQuestionGroups(input.reviewQuestions,sources,questions=>this.readManuscript({...input,reviewQuestions:questions},sources),input.questionRecovery);
    }
    return this.readManuscript(input,sources);
  }

  private async readManuscript(input:ShortFictionDraftReviewInput,sources:Map<string,string>):Promise<ShortFictionDraftReview>{
    const prior = input.comparison?.draft;
    const beforeChapters = new Map(prior?.chapters.map(chapter => [chapter.number, chapter]) ?? []);
    const afterChapters = new Map(input.draft.chapters.map(chapter => [chapter.number, chapter]));
    const chapters = [...new Set([...beforeChapters.keys(), ...afterChapters.keys()])].sort((a,b) => a-b).map(number => {
      const before = beforeChapters.get(number), after = afterChapters.get(number);
      return { number, titleChanged: before?.title !== after?.title, contentChanged: before?.content !== after?.content,
        beforeSourceId: sources.has(`baseline-manuscript-chapter-${number}`) ? `baseline-manuscript-chapter-${number}` : undefined,
        afterSourceId: after ? `manuscript-chapter-${number}` : undefined };
    });
    const changedSources = prior ? chapters.filter(c=>c.contentChanged || c.titleChanged)
      .map(c=>c.afterSourceId ?? c.beforeSourceId!) : [];
    const retainedOpening = prior && input.draft.openingHook && prior.openingHook === input.draft.openingHook;
    const fullReview = input.revisionRequest || input.reviewScope === 'whole-story' || input.reviewScope === undefined;
    const requiredComparison = retainedOpening && fullReview && changedSources.length
      ? {retainedSourceId:'manuscript-opening',changedSourceIds:changedSources} : undefined;
    const comparison = input.comparison ? {
      requiredComparison, scope: input.comparison.scope, before: input.comparison.before, after: input.comparison.after,
      titleChanged: prior!.storyTitle !== input.draft.storyTitle,
      openingChanged: (prior!.openingHook ?? "") !== (input.draft.openingHook ?? ""),
      chapters,
    } : undefined;
    const response = await this.submitSourcedReview([
        { role: "system", content: buildShortFictionDraftReviewSystemPrompt(input.language) },
        { role: "user", content: buildShortFictionDraftReviewUserPrompt({
          ...input,
          comparison,
          measurements: measureShortFictionDraft(input.draft,input.language),
          reference: input.reference ? {...input.reference,text:numberReviewSource(input.reference.text)} : undefined,
          draftMarkdown: [...sources].filter(([id]) => id !== "reference-material").map(([id, text]) => `## Source: ${id}\n${numberReviewSource(text)}`).join("\n\n"),
        }, input.language) },
      ], sources, {
        name: "submit_short_fiction_review",
        label: "Submit short-fiction review",
        description: "Submit evidence-backed observations for the persisted short-fiction draft.",
      }, {requireToolAfterTruncation:true,requiredChecks:new Map(input.reviewQuestions?.map((question,i)=>[`check_${i+1}`,question])),maxTokens:Math.min(16384,safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)),
        ...(requiredComparison ? {validateFinalObservations:(observations: ReturnType<typeof resolveObservationSources>)=>{
          const groups = [new Set([requiredComparison.retainedSourceId]), new Set(requiredComparison.changedSourceIds)];
          if (!observations.some(o => citesSourceGroups(o.sourceRefs, groups))) {
            const details={code:'SHORT_REVIEW_OPENING_COMPARISON_REQUIRED',sourceIds:[requiredComparison.retainedSourceId,...requiredComparison.changedSourceIds],
              instruction:'Select a sourced comparison of the retained opening and the changed material. An unrelated change can be recorded as an observation.'};
            throw Object.assign(new Error(JSON.stringify(details)),details);
          }
        }} : {}),
        validateObservations:observations=>{
        const unsupported=observations.filter(item=>(item.assessment==='issue' || (item.reviewQuestion!==undefined && item.assessment!=='unavailable'))
          && !item.sourceRefs.some(ref=>ref.sourceId.startsWith('manuscript-'))).map(item=>item.code);
        if(unsupported.length)throw Object.assign(new Error(JSON.stringify({code:'SHORT_REVIEW_CURRENT_SOURCE_REQUIRED',observationCodes:unsupported,instruction:'Cite current manuscript evidence for a defect or an answered question. When a requested check lacks evidence, record it as unavailable.'})),{code:'SHORT_REVIEW_CURRENT_SOURCE_REQUIRED'});
      }});
    return response.result;
  }

  async reviewPackage(input: {draft: ShortFictionBatchDraft; sales: ShortFictionSalesPackage; language?: ShortFictionLanguage}, method?: ActivatedSkillGuidance): Promise<ShortFictionDraftReview> {
    const language = input.language ?? 'zh';
    const sources = new Map([
      ['package', renderSalesCopy(input.sales, language)],
      ['cover-brief', input.sales.coverPrompt],
      ['manuscript', renderShortFictionDraftMarkdown(input.draft, language)],
    ]);
    const response = await this.submitSourcedReview([
      { role: 'system', content: language === 'en'
        ? 'Review the supplied sales copy and cover brief in English using the sales-package review method. Submit findings with their original sources.'
        : '按销售包审稿方法核对简介、卖点与封面说明，用中文提交判断和对应的原文证据。' },
      { role: 'user', content: [...sources].map(([id, text]) => `## Source: ${id}\n${numberReviewSource(text)}`).join('\n\n') },
    ], sources, {name:'submit_short_package_review', label:'Review package fidelity', description:'Submit source-grounded package findings.'}, {
      maxTokens: Math.min(12288, safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)),
      professionalGuidance: { method: method ?? await shortPackageReviewMethod(this.ctx) },
      allowSourceQuotes: true,
      categoryRequired: true,
      validateObservations: observations => {
        const unsupported = observations.filter(item => {
          if (item.assessment !== 'issue') return false;
          const ids = new Set(item.sourceRefs.map(ref => ref.sourceId));
          if (ids.size === 1 && ids.has('cover-brief')) {
            return !separateBriefClauses(input.sales.coverPrompt, item.sourceRefs.map(ref => ref.quote));
          }
          return !citesSourceGroups(item.sourceRefs, [new Set(['manuscript']), new Set(['package','cover-brief'])]);
        }).map(item => item.code);
        if (unsupported.length) throw Object.assign(new Error(JSON.stringify({
          code: 'SHORT_PACKAGE_REVIEW_PAIR_REQUIRED', observationCodes: unsupported,
          instruction: 'For a story claim cite its sales copy or visual direction and the manuscript. For incompatible instructions within the cover brief cite two distinct, non-overlapping clauses there. Use exact quotes if both occur on the same line.',
        })), { code: 'SHORT_PACKAGE_REVIEW_PAIR_REQUIRED' });
      },
    });
    return response.result;
  }
}

export class ShortFictionPackagingAgent extends BaseAgent {
  get name(): string {
    return "short-fiction-packaging";
  }

  async reviseSalesCopy(input: {
    direction: string;
    draft: ShortFictionBatchDraft;
    current: ShortFictionSalesPackage;
    language: ShortFictionLanguage;
    findings?: ReadonlyArray<Observation>;
  }): Promise<ShortFictionSalesPackage> {
    const { title, coverPrompt, intro, sellingPoints } = input.current;
    const { result } = await this.submitStructured([
      { role: "system", content: "Edit this book's existing synopsis and selling points in their original language. Apply the requested corrections to the affected claims. Preserve the other wording and check the people, evidence, amounts and outcome against the cited scenes." },
      { role: "user", content: JSON.stringify({
        request: input.direction, title, intro, sellingPoints, findings: input.findings,
        manuscript: renderShortFictionDraftMarkdown(input.draft, input.language),
      }) },
    ], {
      name: "submit_revised_sales_copy", label: "Revise the synopsis and selling points",
      description: "Return the revised synopsis and complete selling points in their current order.",
      parameters: Type.Pick(ShortPackageToolSchema, ["intro", "sellingPoints"], { additionalProperties: false }),
    }, { maxTokens: Math.min(16384, safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)) });
    return makeShortSalesPackage({ title, coverPrompt, intro: result.intro, sellingPoints: result.sellingPoints });
  }

  async generatePackage(input: ShortFictionPackageInput): Promise<ShortFictionSalesPackage> {
    const response = await this.submitStructured([
        { role: "system", content: buildShortFictionPackageSystemPrompt(input.language) },
        { role: "user", content: buildShortFictionPackageUserPrompt({
          direction: input.direction,
          draftMarkdown: renderShortFictionDraftMarkdown(input.draft, input.language),
          draftTitle: input.draft.storyTitle,
        }, input.language) },
        ...(input.previousPackage ? [{role:'user' as const,content:JSON.stringify({
          previousPackage:input.previousPackage,
          instruction:input.language==='en' ? 'Apply the current packaging request to this existing copy. Preserve correct material outside the requested changes and check all retained claims against the manuscript.'
            : '从这份现有销售包落实本次包装要求。保留修改范围外的准确信息，并用当前正文核实保留下来的说法。',
        })}] : []),
        ...(input.revision ? [{role:'user' as const,content:JSON.stringify({
          previousPackage:input.revision.previous,
          candidateFindings:input.revision.observations,
          instruction:input.language==='en'
            ? 'Recheck each finding against the manuscript, then correct supported factual mismatches in the package. Preserve justified commercial compression, metaphor and the story’s appeal. Findings are proposals, not source facts. Return the complete package; the manuscript stays unchanged.'
            : '逐条对照正文核实这些候选判断，再修正包装中有依据的事实偏差。保留合理的商业化压缩、隐喻与故事吸引力。审稿意见是待核实的判断，不是故事事实。提交完整包装，正文保持。',
        })}] : []),
      ], {
        name: "submit_short_package",
        label: "Submit short-fiction package",
        description: "Submit the synopsis, selling points and cover prompt for the supplied manuscript.",
        parameters: Type.Omit(ShortPackageToolSchema, ["title"], { additionalProperties: false }),
      }, {  maxTokens: Math.min(16384, safeShortFictionOutputBudget(this.ctx.client.defaults.maxTokens)) });

    const result = response.result;
    const intro = result.intro.trim();
    const sellingPoints = result.sellingPoints.map((point) => point.trim());
    if (!intro || sellingPoints.some((point) => !point)) {
      throw Object.assign(new Error("Short-fiction packaging returned empty sales copy."), { code: "SHORT_PACKAGE_CONTENT_INVALID" });
    }
    return makeShortSalesPackage({title:input.draft.storyTitle,intro,sellingPoints,coverPrompt:result.coverPrompt.trim()});
  }
}

export function makeShortSalesPackage(fields: Omit<ShortFictionSalesPackage, "rawContent">): ShortFictionSalesPackage {
  const { title, intro, sellingPoints, coverPrompt } = fields;
  const rawContent = [
    `# ${title}`,
    `## Intro\n${intro}`,
    `## Selling Points\n${sellingPoints.map(point => `- ${point}`).join("\n")}`,
    `## Cover Prompt\n${coverPrompt}`,
  ].join("\n\n");
  return { ...fields, rawContent };
}

function mergeShortFictionBatch(
  current: ShortFictionBatchDraft | undefined,
  batch: {
    readonly storyTitle: string;
    readonly openingHook?: string;
    readonly chapters: ReadonlyArray<{ readonly number: number; readonly title: string; readonly content: string }>;
  },
  expectedChapters: number,
  language: ShortFictionLanguage = "zh",
): ShortFictionBatchDraft {
  const countingMode = resolveLengthCountingMode(language);
  const byNumber = new Map(current?.chapters.map((chapter) => [chapter.number, chapter]) ?? []);
  const seen = new Set<number>();
  for (const chapter of batch.chapters) {
    if (!Number.isInteger(chapter.number) || chapter.number < 1 || chapter.number > expectedChapters) {
      throw new Error(`Short-fiction batch returned invalid chapter number ${chapter.number}.`);
    }
    if (seen.has(chapter.number)) throw new Error(`Short-fiction batch returned duplicate chapter ${chapter.number}.`);
    seen.add(chapter.number);
    const content = chapter.content.trim();
    const title = chapter.title.trim();
    if (!content || !title) throw new Error(`Short-fiction batch returned empty chapter ${chapter.number}.`);
    byNumber.set(chapter.number, {
      number: chapter.number,
      title,
      content,
      charCount: countChapterLength(content, countingMode),
    });
  }
  const storyTitle = current?.storyTitle || batch.storyTitle.trim();
  if (!storyTitle) throw new Error("Short-fiction batch returned an empty story title.");
  // Chapter batches own chapter text, not the existing story's metadata.
  // Global opening changes belong to the explicit whole-story revision plan.
  const openingHook = current ? current.openingHook : batch.openingHook?.trim();
  const chapters = Array.from({ length: expectedChapters }, (_, index) => {
    const number = index + 1;
    return byNumber.get(number) ?? {
      number,
      title: "",
      content: "",
      charCount: 0,
    };
  });
  const draft: ShortFictionBatchDraft = {
    storyTitle,
    ...(openingHook ? { openingHook } : {}),
    chapters,
    rawContent: "",
  };
  return { ...draft, rawContent: renderShortFictionDraftMarkdown(draft, language) };
}
export function validateShortFictionDraftForFinal(
  draft: ShortFictionBatchDraft,
  options?: { readonly title?:string; readonly openingHookChars?:number; readonly expectedChapters?: number; readonly minChapterLength?: number; readonly maxChapterLength?: number; readonly language?: ShortFictionLanguage },
): void {
  if(options?.title&&draft.storyTitle!==options.title)throw Object.assign(new Error("The manuscript title differs from the requested title"),{code:"SHORT_TITLE_MISMATCH",expectedTitle:options.title,actualTitle:draft.storyTitle});
  if(options?.openingHookChars)validateOpeningHook(draft.openingHook,options.openingHookChars,options.language);
  const corrupted = draft.chapters.filter((chapter) => chapter.content.includes("\uFFFD")).map((chapter) => chapter.number);
  if (corrupted.length > 0) {
    throw Object.assign(new Error(`Chapter text contains Unicode replacement characters: ${corrupted.join(", ")}`), {
      code: "SHORT_CHAPTER_TEXT_CORRUPTED", chapters: corrupted,
    });
  }
  if (options?.expectedChapters !== undefined && draft.chapters.length !== options.expectedChapters) {
    throw new Error(`Short-hit draft is incomplete; expected ${options.expectedChapters} chapters, got ${draft.chapters.length}.`);
  }

  const invalidChapters = findIncompleteShortFictionChapters(draft, options);
  if (invalidChapters.length > 0) {
    const details = invalidChapters
      .map((number) => {
        const chapter = draft.chapters.find((item) => item.number === number);
        return `${number} (${chapter?.charCount ?? 0})`;
      })
      .join(", ");
    throw Object.assign(new Error(`Short-fiction draft is incomplete; insufficient chapters: ${details}.`), {
      code: "SHORT_CHAPTER_INCOMPLETE", chapters: invalidChapters,
    });
  }
}

function openingHookLengthContract(target:number,language:ShortFictionLanguage="zh") {
  return {target,minimum:Math.max(1,Math.floor(target*0.75)),maximum:Math.ceil(target*1.25),unit:language==="en"?"words":"non-whitespace-characters"};
}

function validateOpeningHook(hook:string|undefined,target:number,language:ShortFictionLanguage="zh"):void {
  const length=countChapterLength(hook??"",resolveLengthCountingMode(language));
  const {minimum,maximum}=openingHookLengthContract(target,language);
  if(length<minimum||length>maximum)throw Object.assign(new Error(JSON.stringify({code:"SHORT_OPENING_HOOK_CONTRACT",length,minimum,maximum,instruction:"Submit an independent opening scene within the requested length, keeping chapter one complete."})),{code:"SHORT_OPENING_HOOK_CONTRACT",length,minimum,maximum});
}

export function findEmptyShortFictionChapters(draft: ShortFictionBatchDraft): number[] {
  return findIncompleteShortFictionChapters(draft);
}

export function findIncompleteShortFictionChapters(
  draft: ShortFictionBatchDraft,
  options?: { readonly minChapterLength?: number; readonly maxChapterLength?: number; readonly language?: ShortFictionLanguage },
): number[] {
  return draft.chapters
    .filter((chapter) => {
      const length=countChapterLength(chapter.content, resolveLengthCountingMode(options?.language ?? "zh"));
      return !chapter.title.trim() || chapter.content.includes("\uFFFD") || length < (options?.minChapterLength ?? 1) || (options?.maxChapterLength !== undefined && length > options.maxChapterLength);
    })
    .map((chapter) => chapter.number);
}

export function renderShortFictionDraftMarkdown(
  draft: ShortFictionBatchDraft,
  language: ShortFictionLanguage = "zh",
): string {
  const hookHeading = language === "en" ? "## Opening Hook" : "## 开篇钩子";
  const completedChapters = draft.chapters.filter((chapter) => chapter.title.trim() && chapter.content.trim());
  return [
    `# ${draft.storyTitle}`,
    draft.openingHook ? `${hookHeading}\n\n${draft.openingHook}` : "",
    ...completedChapters.map((chapter) => [
      `## ${formatShortFictionChapterHeading(chapter.number, chapter.title, language)}`,
      "",
      chapter.content,
    ].join("\n")),
  ].filter(Boolean).join("\n\n");
}

export function formatShortFictionChapterHeading(
  number: number,
  title: string,
  language: ShortFictionLanguage = "zh",
): string {
  const trimmed = title.trim();
  if (!trimmed) throw new Error(`Short-fiction chapter ${number} has no title.`);
  return language === "en" ? `Chapter ${number}: ${trimmed}` : `第${number}章 ${trimmed}`;
}

export function buildShortFictionChapterBatches(
  chapterNumbers: readonly number[],
  charsPerChapter: number,
  modelMaxOutput: number,
  maxChaptersPerCall?: number,
): number[][] {
  const budget = safeShortFictionOutputBudget(modelMaxOutput);
  const perChapter = Math.max(1, Math.ceil(charsPerChapter * 2.2));
  const batchSize = Math.max(1, Math.min(
    maxChaptersPerCall ?? chapterNumbers.length,
    Math.floor((budget - 2048) / perChapter),
  ));
  const normalized = [...new Set(chapterNumbers)]
    .filter((chapter) => Number.isInteger(chapter) && chapter > 0)
    .sort((a, b) => a - b);
  const batches: number[][] = [];
  for (let index = 0; index < normalized.length; index += batchSize) {
    batches.push(normalized.slice(index, index + batchSize));
  }
  return batches;
}

function safeShortFictionOutputBudget(modelMaxOutput: number): number {
  const usableModelLimit = Number.isFinite(modelMaxOutput) && modelMaxOutput > 0
    ? Math.floor(modelMaxOutput)
    : 12_288;
  return Math.max(1, Math.min(usableModelLimit, 24_576));
}

function allChapterNumbers(chapterCount: number): number[] {
  return Array.from({ length: chapterCount }, (_, index) => index + 1);
}

function selectShortFictionChapters(
  draft: ShortFictionBatchDraft,
  chapterNumbers: readonly number[],
): ShortFictionBatchDraft {
  const selected = new Set(chapterNumbers);
  return {
    ...draft,
    chapters: draft.chapters.filter((chapter) => selected.has(chapter.number)),
  };
}

function manuscriptTextSources(draft: ShortFictionBatchDraft) {
  return new Map([["manuscript-title", draft.storyTitle],
    ...(draft.openingHook ? [["manuscript-opening", draft.openingHook] as [string, string]] : []),
    ...draft.chapters.map(chapter => [`manuscript-chapter-${chapter.number}`, chapter.title + "\n" + chapter.content] as [string, string]),
  ]);
}

export function shortReviewSources(input: ShortFictionDraftReviewInput): Map<string, string> {
  // Plans remain separately reviewable artifacts. A draft review evaluates the
  // current reader-facing text, not compliance with generated planning prose.
  const sources = manuscriptTextSources(input.draft);
  if(input.reference?.text.trim())sources.set('reference-material',input.reference.text);
  if (input.comparison) {
    const before = input.comparison.draft;
    sources.set("baseline-manuscript-title", before.storyTitle);
    if (before.openingHook) sources.set("baseline-manuscript-opening", before.openingHook);
    for (const chapter of before.chapters) {
      const current = input.draft.chapters.find(item => item.number === chapter.number);
      if (chapter.title !== current?.title || chapter.content !== current?.content) {
        sources.set(`baseline-manuscript-chapter-${chapter.number}`, chapter.title + "\n" + chapter.content);
      }
    }
  }
  return sources;
}
export { validateObservationSources as validateShortReviewSources } from "../models/observation.js";
