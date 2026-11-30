import { beginAgentModelCall, agentTrajectoryHeaders, type AgentModelCallTrace } from "../llm/agent-trajectory.js";
import { recordExecutionEvidence, currentExecutionAuthorRequest, currentExecutionBaselineWork } from "../harness/execution-evidence.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { withWorkMutationScope } from "../utils/work-mutation-scope.js";
import { Buffer } from "node:buffer";
import { rasterMimeType, type RasterMimeType } from "../utils/raster-format.js";
import { createHash, randomUUID } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import {z} from "zod";
import type {CreativeEpisodeStore} from "../harness/episode-store.js";
import {describeRegisteredShortCover,resolveCoverDrawingMethod,type CoverDrawingMethod} from './short-cover-description.js';
import { ShortRevisionPlanSchema, ShortPackageToolSchema } from "../agents/short-fiction-tool.js";
import {restoreRepairReads,type RepairSourceRead} from '../agents/revision-evidence.js';
import {ShortAuthorScopeSchema, assertShortAuthorScope, type ShortAuthorScope} from '../agents/short-revision-scope.js';
import { access, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, isAbsolute, relative } from "node:path";
import type {AgentContext} from "../agents/base.js";
import {
  SHORT_FICTION_DEFAULT_CHAPTERS,
  SHORT_FICTION_DEFAULT_COVER_SIZE,
  SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER,
  SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER,
  ShortFictionDraftReviewerAgent,
  ShortFictionOutlineAgent,
  ShortFictionPackagingAgent,
  ShortFictionWriterAgent,
  ShortFictionBatchDraftSchema,
  findIncompleteShortFictionChapters,
  formatShortFictionChapterHeading,
  renderShortFictionDraftMarkdown,
  shortTitlePath,
  renderShortFictionSalesPackage,
  shortPackageReviewMethod,
  makeShortSalesPackage,
  shortManuscriptReviewMethod,
  measureShortFictionDraft,
  validateShortFictionDraftForFinal,
  type ShortFictionBatchDraft,
  type ShortFictionDraftReview,
  type ShortFictionDraftReviewInput,
  type ShortFictionDraftInput,
  type ShortFictionLanguage,
  type ShortFictionReference,
  type ShortFictionSalesPackage,
  type ShortRevisionProgress,
} from "../agents/short-fiction.js";
import {
  coverSecretKey,
  normalizeCoverBaseUrl,
  normalizeCoverModelReference,
  resolveCoverProviderPreset,
  type CoverProviderPreset,
} from "../llm/cover-providers.js";
import { loadSecrets } from "../llm/secrets.js";
import type { Observation } from "../models/observation.js";
import { ProjectConfigSchema } from "../models/project.js";
import { StateManager } from "../state/manager.js";
import { countChapterLength, resolveLengthCountingMode } from "../utils/length-metrics.js";
import { safeChildPath } from "../utils/path-safety.js";
import { toPosixPath as projectPath } from "../utils/posix-path.js";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { syncWorkSourceArtifacts, captureWorkSourceState, changedWorkSourcePaths } from "../harness/source-sync.js";
import { readArtifactRevision } from "../harness/artifact-reader.js";

import {packageFieldEdits} from "../harness/package-field-edits.js";
import {assertFieldBaselineCurrent,assertProposedFieldSources,fieldScopeFor,projectArtifactFields} from "../harness/artifact-field-scope.js";
import {splitSourceLines} from "../utils/source-text.js";
import {selectSavedPackage} from "./short-package-selection.js";
import { readShortProductionState, writeShortProductionState, shortInputHash, type ShortProductionState } from "./short-production-state.js";

const SHORT_FICTION_DRAFT_COMPLETION_ATTEMPTS = 3;
const SHORT_DELIVERY_CONTRACT_CODES=new Set(["SHORT_CHAPTER_CONTRACT","SHORT_TITLE_MISMATCH","SHORT_OPENING_HOOK_CONTRACT"]);

function shortDraftMinimum(options: ShortFictionRunOptions) {
  const language = options.language ?? "zh";
  const ratio = options.minChapterLengthRatio;
  const identity={title:options.title,openingHookChars:options.openingHookChars};
  if (ratio === undefined) return { ...identity,language, minChapterLength: options.minChapterLength??1, maxChapterLength: options.maxChapterLength };
  if (!(ratio > 0 && ratio <= 1)) throw new Error("minChapterLengthRatio must be greater than 0 and at most 1");
  const target = options.charsPerChapter ?? (language === "en" ? SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER : SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER);
  return { ...identity,language, minChapterLength: options.minChapterLength??Math.max(1, Math.ceil(target * ratio)), maxChapterLength: options.maxChapterLength };
}

export interface ShortFictionRunRuntimes {
  readonly planner: AgentContext;
  readonly writer: AgentContext;
  readonly draftReview: AgentContext;
  readonly package: AgentContext;
}

export interface ShortFictionRunOptions {
  readonly projectRoot: string;
  readonly title?: string;
  readonly direction: string;
  readonly runtimes: ShortFictionRunRuntimes;
  readonly reference?: ShortFictionReference;
  readonly coverRequired?: boolean;
  readonly storyId?: string;
  readonly chapterCount?: number;
  // Per-chapter length in the language's native unit: zh characters or en words.
  readonly charsPerChapter?: number;
  readonly minChapterLengthRatio?: number;
  readonly minChapterLength?: number;
  readonly openingHookChars?: number;
  readonly maxChapterLength?: number;
  readonly maxChaptersPerCall?: number;
  readonly retryStages?: ReadonlyArray<"review" | "package" | "cover">;
  readonly reviewExistingPackage?: {readonly artifactId: string; readonly revisionId: string; readonly generationId?: string};
  readonly reviseSalesCopyOnly?: boolean;
  readonly syncManuscriptTitle?: boolean;
  readonly retainedCoverDescription?: {readonly artifactId:string; readonly revisionId:string; readonly reader:AgentContext; readonly mode?:"revise"|"rewrite"};
  readonly revisionRequest?: string;
  readonly reviewScope?: string;
  readonly reviewQuestions?:readonly string[];
  readonly revisionChapterNumbers?: ReadonlyArray<number>;
  readonly resumeOperationId?: string;
  readonly replanOperationId?: string;
  readonly restartPendingRevision?: boolean;
  readonly language?: ShortFictionLanguage;
  readonly cover?: boolean;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface ShortFictionRunResult {
  readonly generatedCover?: true;
  readonly coverPackageSource?: {readonly artifactId:string; readonly revisionId:string};
  readonly generatedPackage?: GeneratedPackage;
  readonly reviewedPackage?: {artifactId:string; revisionId:string};
  readonly reviewedArtifact?: {readonly artifactId:string;readonly revisionId:string};
  readonly exportSourcePaths?: readonly string[];
  readonly revisionChanges?: {
    readonly chapterNumbers: readonly number[];
    readonly openingChanged: boolean;
    readonly titleChanged: boolean;
    readonly outlineChanged: boolean;
  };
  readonly delivery?: ShortProductionState['delivery'];
  readonly storyId: string;
  readonly stageResults?: ShortProductionState["stages"];
  readonly observations: ReadonlyArray<Observation>;
  readonly outlinePath: string;
  readonly draftReviewPath: string;
  readonly finalMarkdownPath: string;
  readonly finalJsonPath: string;
  readonly salesPackagePath: string;
  readonly coverPromptPath: string;
  readonly coverImagePath?: string;
  readonly coverError?: string;
  readonly packageError?: string;
}

export type ShortFictionRevisionResult = Omit<ShortFictionRunResult,
  'salesPackagePath' | 'coverPromptPath' | 'coverImagePath' | 'coverError' | 'packageError'>;

type CoverStyleSource = {readonly workId: string; readonly artifactId: string; readonly revisionId: string};

interface CoverExcerptSelection {
  readonly artifactId:string;
  readonly revisionId:string;
  readonly startLine:number;
  readonly endLine:number;
}

export interface ShortFictionCoverOptions {
  readonly drawingMethod?: CoverDrawingMethod;
  readonly visualBriefMode?: "replace" | "amend";
  readonly requiredStorySourceQuote?: string;
  readonly storyExcerpts?: ReadonlyArray<CoverExcerptSelection>;
  readonly styleReferences?: ReadonlyArray<CoverStyleSource>;
  readonly newComposition?: boolean;
  readonly projectRoot: string;
  readonly authorRequest?: string;
  readonly workId?: string;
  readonly title: string;
  readonly intro?: string;
  readonly sellingPoints?: ReadonlyArray<string>;
  readonly coverPrompt?: string;
  readonly language?: ShortFictionLanguage;
  readonly outputDir?: string;
  readonly includeTitle?: boolean;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}

export interface ShortFictionCoverResult {
  readonly storyExcerpts?: ReadonlyArray<CoverExcerptSelection & {checksum:string}>;
  readonly coverPackageSource?: {readonly artifactId:string; readonly revisionId:string};
  readonly title: string;
  readonly workId: string;
  readonly outputDir: string;
  readonly coverPromptPath: string;
  readonly coverImagePath: string;
}

interface CoverStorySource {
  readonly startLine?:number;
  readonly endLine?:number;
  readonly artifactId: string;
  readonly revisionId: string;
  readonly checksum: string;
  readonly content: string;
}

function recordedCoverExcerpts(markdown: string): CoverExcerptSelection[] {
  const block=/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n|$)/mu.exec(markdown)?.[1];
  if(!block)return []; // Unstructured historical design briefs have no excerpt addresses.
  let request;
  try {request=JSON.parse(block);}
  catch(cause){throw Object.assign(new Error("The registered drawing request contains invalid JSON.",{cause}),{code:"COVER_REQUEST_INVALID"});}
  if(!request || typeof request!=="object")throw Object.assign(new Error("The registered drawing request must be an object."),{code:"COVER_REQUEST_INVALID"});
  if(request.version!==1 || request.storyReference?.sources===undefined)return [];
  if(!Array.isArray(request.storyReference.sources))throw Object.assign(new Error("The recorded story sources are invalid."),{code:"COVER_REQUEST_INVALID"});
  return request.storyReference.sources.flatMap((source:Partial<CoverStorySource>)=>{
    if(source.startLine===undefined && source.endLine===undefined)return [];
    if(typeof source.artifactId!=="string" || typeof source.revisionId!=="string" ||
        !Number.isInteger(source.startLine) || !Number.isInteger(source.endLine))throw Object.assign(
      new Error("The registered drawing request contains an incomplete story excerpt."),{code:"COVER_REQUEST_INVALID"});
    return [{artifactId:source.artifactId,revisionId:source.revisionId,startLine:source.startLine!,endLine:source.endLine!}];
  });
}


async function readCoverPassage(root: string, workId: string, selection: CoverExcerptSelection, version: "current" | "recorded") {
  const {artifact,revision,bytes}=await readArtifactRevision({projectRoot:root,workId,artifactId:selection.artifactId,revisionId:selection.revisionId});
  const recovery={action:"workspace__read",parameters:{workId,artifactId:artifact.id},reason:"Read the current story source and select its exact visible lines."};
  if(version === "current" && artifact.currentRevisionId!==revision.id)throw Object.assign(new Error("The selected story passage has changed."),{code:"COVER_STORY_SOURCE_CHANGED",recovery});
  if(!revision.contentType.startsWith("text/") && revision.contentType!=="application/json"){
    throw Object.assign(new Error("A story excerpt requires a registered text source."),{code:"COVER_STORY_SOURCE_NOT_TEXT",recovery});
  }
  const lines=splitSourceLines(bytes.toString("utf8"));
  if(!Number.isInteger(selection.startLine) || !Number.isInteger(selection.endLine) || selection.startLine<1 ||
      selection.endLine<selection.startLine || selection.endLine>lines.length){
    throw Object.assign(new Error("The selected line range is outside its story source."),{code:"COVER_STORY_SOURCE_RANGE_INVALID",lineCount:lines.length,recovery});
  }
  return {
    reference: { ...selection, checksum: revision.checksum },
    content: lines.slice(selection.startLine - 1, selection.endLine).join(""),
    current: artifact.currentRevisionId === revision.id,
  };
}

async function recordedPassageSelections(root: string, work: Awaited<ReturnType<typeof loadWorkManifest>>, sourceDir: string) {
  const request = work.artifacts.find(a => a.revisions.some(r =>
    r.id === a.currentRevisionId && r.path === sourceDir + "/cover-request.md"));
  if (!request) return [];
  const source = await readArtifactRevision({ projectRoot: root, workId: work.id, artifactId: request.id });
  return recordedCoverExcerpts(source.bytes.toString("utf8"));
}

/** Reuse the structured context in our saved request, not a new interpretation of its prose. */
function coverContextFromRequest(markdown: string, currentSources: readonly CoverStorySource[]): ShortFictionSalesPackage | undefined {
  const block = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n|$)/mu.exec(markdown)?.[1];
  if (!block) return undefined;
  let request: unknown;
  try { request = JSON.parse(block); } catch { return undefined; }
  if (!request || typeof request !== 'object') return undefined;
  const value = request as { version?: unknown; visualBrief?: unknown; storyReference?: { title?: unknown; synopsis?: unknown; sellingPoints?: unknown; sources?: unknown } };
  if (value.version !== 1 || !value.storyReference) return undefined;
  const priorSources = Array.isArray(value.storyReference.sources) ? value.storyReference.sources : [];
  if (priorSources.length !== currentSources.length || !currentSources.every(current => priorSources.some(prior =>
    prior?.artifactId === current.artifactId && prior.revisionId === current.revisionId && prior.checksum === current.checksum &&
    prior.startLine === current.startLine && prior.endLine === current.endLine))) return undefined;
  const context = { title: value.storyReference.title, intro: value.storyReference.synopsis,
    sellingPoints: value.storyReference.sellingPoints, coverPrompt: value.visualBrief };
  if (typeof context.title !== 'string' || typeof context.intro !== 'string' || typeof context.coverPrompt !== 'string'
    || !Array.isArray(context.sellingPoints) || !context.sellingPoints.every(point => typeof point === 'string')) return undefined;
  return {title: context.title, intro: context.intro, sellingPoints: context.sellingPoints, coverPrompt: context.coverPrompt, rawContent: ''};
}

export async function runShortFictionProduction(
  options: ShortFictionRunOptions,
): Promise<ShortFictionRunResult> {
  const root = options.projectRoot;
  const providedStoryId = options.storyId
    ? safeSegment(options.storyId)
    : options.title?.trim()
      ? safeSegment(slugify(options.title))
      : undefined;

  const execute = async () => {
  if (providedStoryId) {
    const completed = await loadCompletedShortRun(root, providedStoryId, options);
    if (completed) return completed;
  }

  try {
    return await produceShort(options, root, providedStoryId);
  } catch (error) {
    if (providedStoryId && await projectFileExists(root, join("works", providedStoryId, "work.json"))) {
      try {
        await syncWorkSourceArtifacts({ projectRoot: root, workId: providedStoryId, accept: false });
      } catch (syncError) {
        throw new AggregateError([error, syncError], `Short-fiction production failed and candidate artifacts could not be recorded for ${providedStoryId}`);
      }
    }
    throw providedStoryId&&!options.signal?.aborted
      ? await shortDraftRecoveryError(error,{...options,storyId:providedStoryId}) : error;
  }
  };
  return providedStoryId ? withWorkMutationScope(root, providedStoryId, () => new StateManager(root).acquireBookLock(providedStoryId), execute) : execute();
}

async function loadCompletedShortRun(
  root: string,
  storyId: string,
  options: ShortFictionRunOptions,
): Promise<ShortFictionRunResult | null> {
  const baseDir = shortWorkBaseDir(storyId);
  const required = [
    join(baseDir, "outline", "v001.md"),
    join(baseDir, "drafts", "v001", "draft.json"),
    join(baseDir, "final", "full.md"),
    join(baseDir, "final", "short-story.json"),
    join(baseDir, "final", "sales-package.json"),
    join(baseDir, "final", "sales-package.md"),
    join(baseDir, "final", "cover-prompt.md"),
  ];
  if (!(await Promise.all(required.map((path) => projectFileExists(root, path)))).every(Boolean)) return null;
  const draft = await tryReadShortFictionDraft(root, join(baseDir, "final", "short-story.json"));
  if (!draft) return null;
  try { validateShortFictionDraftForFinal(draft, {
    expectedChapters: options.chapterCount ?? SHORT_FICTION_DEFAULT_CHAPTERS,
    ...shortDraftMinimum(options),
  }); } catch { return null; }
  if (await projectFileExists(root, join(baseDir, "reviews", "package-warning.md"))) return null;
  const png = join(baseDir, "final", "cover.png");
  const jpg = join(baseDir, "final", "cover.jpg");
  const coverImagePath = await projectFileExists(root, png)
    ? projectPath(png)
    : await projectFileExists(root, jpg)
      ? projectPath(jpg)
      : undefined;
  if (options.cover !== false && !coverImagePath) return null;
  if (options.retryStages?.length) return null;
  const state = await readShortProductionState(root, baseDir);
  const outline = await tryReadProjectText(root, join(baseDir, "outline", "v001.md"));
  const inputHash = shortInputHash({ draft, outline, intent: state?.intent ?? "" });
  if (state && (state.stages.review?.inputHash !== inputHash || state.stages.package?.inputHash !== inputHash)) return null;
  if (state?.stages.review?.status === "completed" && state.stages.review.requestHash !== await shortReviewRequestHash({
    ...options,
    storyId,
    title: options.title ?? state.target?.title ?? draft.storyTitle,
    minChapterLength: options.minChapterLength ?? state.target?.minChapterLength,
    maxChapterLength: options.maxChapterLength ?? state.target?.maxChapterLength,
    openingHookChars: options.openingHookChars ?? state.target?.openingHookChars,
    chapterCount: options.chapterCount ?? state.target?.chapterCount,
    charsPerChapter: options.charsPerChapter ?? state.target?.charsPerChapter,
    language: options.language ?? state.target?.language,
  },await shortOutlineReference(root,storyId,options.reference,'short-fiction-review'))) return null;
  if (state?.stages.review?.status === "completed") {
    const work = await loadWorkManifest(root, storyId);
    const final = work.artifacts.find(artifact => artifact.revisions.some(revision => revision.path === "source/final/short-story.json"));
    const reviewed = state.stages.review.reviewedArtifact;
    if (!final?.currentRevisionId || reviewed?.artifactId !== final.id || reviewed.revisionId !== final.currentRevisionId) return null;
    const {bytes} = await readArtifactRevision({projectRoot:root, workId:storyId, artifactId:final.id, revisionId:final.currentRevisionId});
    if (!bytes.equals(await readFile(safeChildPath(root, join(baseDir, "final", "short-story.json"))))) return null;
  }
  const retained = state?.stages.package?.retainedCover;
  if (retained) {
    const work=await loadWorkManifest(root,storyId);
    if (!work.artifacts.some(a=>a.id===retained.artifactId && a.currentRevisionId===retained.revisionId)) return null;
  }
  if (state?.delivery) {
    const reviewer = options.runtimes.draftReview;
    const method = await shortPackageReviewMethod(reviewer);
    if (state.stages.package?.reviewHash !== shortPackageReviewHash(state.delivery, reviewer.model, method)) return null;
  }
  const observations: Observation[] = state
    ? Object.values(state.stages).flatMap(stage => stage?.observations ?? [])
    : [{ code: "production-history-unavailable", category: "execution", assessment: "unavailable", summary: "This manuscript predates persisted stage results. Review status requires verification.", evidence: [projectPath(join(baseDir, "reviews", "draft-v001.md"))] }];
  return buildShortRunResult(storyId, baseDir, observations, { coverImagePath,
    packageError: state?.stages.package?.error, coverError: state?.stages.cover?.error, stageResults: state?.stages,delivery:state?.delivery });
}

type ManuscriptEdition = {readonly artifactId: string; readonly revisionId: string};

function episodeStartManuscript(storyId:string | undefined): ManuscriptEdition | undefined {
  const baseline = currentExecutionBaselineWork();
  if (!baseline || baseline.id !== storyId) return undefined;
  const artifact = baseline.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === 'source/final/short-story.json'));
  if (artifact) return {artifactId: artifact.id, revisionId: artifact.currentRevisionId!};
}

/** Source identity alone cannot establish that a different review request ran. */
async function shortReviewRequestHash(options: ShortFictionRunOptions, reference?: ShortFictionReference,
  baseline = episodeStartManuscript(options.storyId)): Promise<string> {
  const method = await shortManuscriptReviewMethod(options.runtimes.draftReview);
  return shortInputHash({
    evidenceVersion: 10,
    manuscriptMethod: { body: method.skill.body, resources: method.resources },
    reference,
    constraints: shortDraftMinimum(options),
    comparison: {scope: baseline ? "episode_start" : "parent_revision", artifactId:baseline?.artifactId, revisionId:baseline?.revisionId},
    authorRequest: options.revisionRequest ?? currentExecutionAuthorRequest(),
    revisionRequest: options.revisionRequest,
    reviewScope: options.reviewScope ?? "whole-story",
    reviewQuestions:options.reviewQuestions,
    chapterCount: options.chapterCount,
    charsPerChapter: options.charsPerChapter,
    language: options.language ?? "zh",
    model: options.runtimes.draftReview.model,
    activatedSkills: options.runtimes.draftReview.activatedSkills,
  });
}

export type ShortProductionStage = "outline" | "draft" | "review" | "package";
function shortPackageReviewHash(delivery: ShortProductionState['delivery'], model: string, method: Awaited<ReturnType<typeof shortPackageReviewMethod>>): string {
  const {id, body, description, name} = method.skill;
  return shortInputHash({delivery, model, packageMethodVersion:5, method:{id, name, description, body, resources:method.resources}});
}
type GeneratedPackage = {artifactId:string; revisionId:string; manuscript:{artifactId:string; revisionId:string}; retainedCover?:NonNullable<NonNullable<ShortProductionState['stages']['package']>['retainedCover']>};
type StageFailure = Error & {code: string; savedForReview?: {artifactId: string; revisionId: string; generationId?: string}};

function failedShortStage(stage: "review" | "package", cause: unknown): StageFailure {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code = cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code : stage === "review" ? "SHORT_REVIEW_FAILED" : "SHORT_PACKAGE_FAILED";
  return Object.assign(new Error(message, { cause }), { code });
}

export type ShortProductionStageResult = { readonly generatedPackage?: GeneratedPackage; readonly recoveredGenerationFrom?:string; readonly storyId: string; readonly stage: ShortProductionStage; readonly observations: ReadonlyArray<Observation>; readonly artifactPaths: ReadonlyArray<string>; readonly coverRequired?:boolean; readonly delivery?:ShortProductionState['delivery']; readonly reviewedArtifact?:{readonly artifactId:string;readonly revisionId:string};readonly exportSourcePaths?:readonly string[]; } & (
  | { readonly stageStatus: 'completed' }
  | { readonly stageStatus: 'failed'; readonly failure: StageFailure }
);

export async function runShortFictionStage(options: ShortFictionRunOptions & { readonly storyId: string; readonly stage: ShortProductionStage }): Promise<ShortProductionStageResult> {
  const base = shortWorkBaseDir(safeSegment(options.storyId));
  if (options.stage !== "outline" && !(await projectFileExists(options.projectRoot, join(base, "outline", "v001.md")))) throw Object.assign(new Error("Create the outline first"), { code: "SHORT_OUTLINE_REQUIRED" });
  if (["review", "package"].includes(options.stage) && !(await projectFileExists(options.projectRoot, join(base, "final", "short-story.json")))) throw Object.assign(new Error("A complete manuscript is required"), { code: "SHORT_MANUSCRIPT_REQUIRED" });
  const state = await readShortProductionState(options.projectRoot, base);
  try {
    return await produceShort({ ...options, chapterCount: options.chapterCount ?? state?.target?.chapterCount, charsPerChapter: options.charsPerChapter ?? state?.target?.charsPerChapter, maxChapterLength: options.maxChapterLength ?? state?.target?.maxChapterLength, language: state?.target?.language ?? options.language, cover: false, retryStages: options.stage === "review" ? ["review"] : options.stage === "package" ? ["package"] : [] }, options.projectRoot, options.storyId, undefined, options.stage);
  } catch (error) {
    if (options.stage !== "draft" || options.signal?.aborted) throw error;
    throw await shortDraftRecoveryError(error,options);
  }
}

async function shortDraftRecoveryError(error:unknown,options:ShortFictionRunOptions & {storyId:string}):Promise<unknown>{
  const base=shortWorkBaseDir(options.storyId);
  const path=join(base,"drafts","v001-partial","draft.json");
  const partial=await tryReadShortFictionDraft(options.projectRoot,path);
  if(!partial)return error;
  const state=await readShortProductionState(options.projectRoot,base);
  const target={...state?.target,...Object.fromEntries(Object.entries(options).filter(([,value])=>value!==undefined))};
  const incompleteChapterNumbers=findIncompleteShortFictionChapters(partial,shortDraftMinimum(target as ShortFictionRunOptions));
  const recovery={action:"short-fiction__draft_short_fiction",parameters:{workId:options.storyId,minChapterLength:null,maxChapterLength:null,openingHookChars:null,coverRequired:null},workId:options.storyId,path:projectPath(path),persistedChapterNumbers:partial.chapters.filter(chapter=>chapter.title.trim()&&chapter.content.trim()).map(chapter=>chapter.number),validChapterNumbers:partial.chapters.filter(chapter=>!incompleteChapterNumbers.includes(chapter.number)).map(chapter=>chapter.number),incompleteChapterNumbers,requestedChapterCount:target.chapterCount};
  return Object.assign(new Error(`${error instanceof Error?error.message:String(error)}\nPersisted draft checkpoint: ${JSON.stringify(recovery)}`,{cause:error}),{code:(error as {code?:string})?.code??"SHORT_DRAFT_FAILED",recovery});
}

/** Resolve registered bytes, not a mutable working copy or a coordinator's summary. */
async function shortOutlineReference(root:string,workId:string|undefined,notes:ShortFictionReference|undefined,worker='short-fiction-outline'):Promise<ShortFictionReference|undefined> {
  if (!workId) return notes;
  let work;
  try { work = await loadWorkManifest(root,workId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return notes; throw error; }
  const artifact = work.artifacts.find(item => item.revisions.some(revision =>
    revision.id === item.currentRevisionId && revision.path === 'source/source-material.md'));
  if (!artifact) return notes;
  const {bytes,revision} = await readArtifactRevision({projectRoot:root,workId,artifactId:artifact.id});
  const source = {workId,artifactId:artifact.id,revisionId:revision.id,checksum:revision.checksum};
  recordExecutionEvidence('source-material-used',{worker,source,lineage:work.lineage});
  return {text:bytes.toString('utf8'),path:revision.path,source,notes:notes?.text};
}

async function produceShort(options: ShortFictionRunOptions, root: string, providedStoryId: string | undefined, revisedDraft?: ShortFictionBatchDraft): Promise<ShortFictionRunResult>;
async function produceShort(options: ShortFictionRunOptions, root: string, providedStoryId: string | undefined, revisedDraft: ShortFictionBatchDraft | undefined, stopAfter: ShortProductionStage, revisionBaseline?: ManuscriptEdition): Promise<ShortProductionStageResult>;
async function produceShort(
  options: ShortFictionRunOptions,
  root: string,
  providedStoryId: string | undefined,
  revisedDraft?: ShortFictionBatchDraft,
  stopAfter?: ShortProductionStage,
  revisionBaseline?: ManuscriptEdition,
): Promise<ShortFictionRunResult | ShortProductionStageResult> {
  if (options.reviewExistingPackage && (options.reviseSalesCopyOnly || options.retainedCoverDescription || options.syncManuscriptTitle)) {
    throw Object.assign(new Error('Select the current package for review, or request a package edit.'), {code:'SHORT_PACKAGE_SCOPE_CONFLICT'});
  }
  const scopedPackage = options.reviseSalesCopyOnly || options.retainedCoverDescription || options.reviewExistingPackage || options.syncManuscriptTitle;
  if (scopedPackage && stopAfter !== 'package') throw Object.assign(new Error('Scoped package edits belong to the packaging stage.'),{code:'SHORT_PACKAGE_STAGE_REQUIRED'});
  const savedTarget=providedStoryId?(await readShortProductionState(root,shortWorkBaseDir(providedStoryId)))?.target:undefined;
  options={...options,title:options.title??savedTarget?.title,minChapterLength:options.minChapterLength??savedTarget?.minChapterLength,openingHookChars:options.openingHookChars??savedTarget?.openingHookChars,maxChapterLength:options.maxChapterLength??savedTarget?.maxChapterLength,chapterCount:options.chapterCount??savedTarget?.chapterCount,charsPerChapter:options.charsPerChapter??savedTarget?.charsPerChapter};
  const language = options.language ?? "zh";
  let minimum = shortDraftMinimum(options);
  const chapterCount = positiveInteger(options.chapterCount, SHORT_FICTION_DEFAULT_CHAPTERS, "chapterCount");
  const charsPerChapter = language === "en"
    ? positiveInteger(options.charsPerChapter, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER, "charsPerChapter")
    : positiveInteger(options.charsPerChapter, SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, "charsPerChapter");

  // Resume the current outline from disk when this Work already exists.
  const resumedOutline = providedStoryId
    ? await tryReadProjectText(root, join(shortWorkBaseDir(providedStoryId), "outline", "v001.md"))
    : undefined;
  if(providedStoryId&&stopAfter==='draft'&&resumedOutline!==undefined){
    const work=await loadWorkManifest(root,providedStoryId);
    const artifact=work.artifacts.find(artifact=>artifact.revisions.some(revision=>revision.id===artifact.currentRevisionId&&revision.path==='source/outline/v001.md'));
    if(artifact){
      const {bytes,revision}=await readArtifactRevision({projectRoot:root,workId:providedStoryId,artifactId:artifact.id});
      if(resumedOutline!==bytes.toString('utf8'))throw Object.assign(new Error('The working outline differs from its registered version. Resolve that source before drafting.'),{
        code:'DRAFT_SOURCE_CHANGED',workId:providedStoryId,artifactId:artifact.id,revisionId:revision.id,
        recovery:{action:'workspace__inspect_work',parameters:{workId:providedStoryId},reason:'Select or register the intended outline version, review that version when requested, then retry drafting.'},
      });
    }
  }

  let outlineMarkdown: string;
  let storyId: string;
  let baseDir: string;
  let workTitle: string;
  let previousWorkTitle: string | undefined;
  let sourceBefore: ReadonlyMap<string, string>;
  let outlineSource: ShortFictionReference['source'];
  if (providedStoryId && resumedOutline?.trim()) {
    storyId = providedStoryId;
    baseDir = shortWorkBaseDir(storyId);
    sourceBefore = await captureWorkSourceState(root, storyId);
    outlineMarkdown = resumedOutline;
    await ensureShortWork(root, storyId, options.title?.trim() || storyId, language);
    previousWorkTitle = (await loadWorkManifest(root, storyId)).title;
    workTitle = options.title?.trim() || previousWorkTitle;
    options.onProgress?.("Resuming from existing outline (skipping outline stages)...");
  } else {
    options.onProgress?.("Creating short fiction outline...");
    const reference = await shortOutlineReference(root,providedStoryId,options.reference);
    outlineSource = reference?.source;
    const outlineAgent = new ShortFictionOutlineAgent(options.runtimes.planner);
    const outlineV1 = await outlineAgent.createOutline({
      title: options.title,
      direction: options.direction,
      chapterCount,
      charsPerChapter,
      reference,
      language,
    });

    storyId = providedStoryId ?? safeSegment(slugify(outlineV1.storyTitle || options.direction));
    baseDir = shortWorkBaseDir(storyId);
    sourceBefore = await captureWorkSourceState(root, storyId);
    workTitle = options.title?.trim() || outlineV1.storyTitle || storyId;
    await ensureShortWork(root, storyId, workTitle, language);
    await writeText(root, join(baseDir, "outline", "v001.md"), outlineV1.rawContent);
    outlineMarkdown = await readFile(safeChildPath(root, join(baseDir, "outline", "v001.md")), "utf8");
  }
  if (stopAfter === "package" && !options.reviewExistingPackage) {
    const scope=fieldScopeFor(storyId,"source/final/sales-package.json");
    if(scope){
      const protectedNames=new Set(scope.protectedFields.map(item=>item.field));
      const canEditCopy=!protectedNames.has("intro") || !protectedNames.has("sellingPoints");
      if ((!canEditCopy && protectedNames.has("coverPrompt") && protectedNames.has("title")) ||
          (scope.requiredSourceFields.some(item=>item.field==="coverPrompt") && !options.retainedCoverDescription && !options.syncManuscriptTitle && (!options.reviseSalesCopyOnly || !canEditCopy)) ||
          (options.retainedCoverDescription && protectedNames.has("coverPrompt")) ||
          (options.reviseSalesCopyOnly && !canEditCopy)){
        const {work}=await readArtifactRevision({projectRoot:root,workId:storyId,artifactId:scope.artifactId,revisionId:scope.revisionId});
        const alternatives=packageFieldEdits(work).filter(edit=>edit.fields.some(field=>!protectedNames.has(field)));
        const sales=work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId && r.path==="source/final/sales-package.md"));
        const readOnly=sales?.currentRevisionId ? {action:"short-fiction__package_short_fiction",parameters:{workId:storyId,
          reviewExistingPackage:{artifactId:sales.id,revisionId:sales.currentRevisionId}}} : {action:"workspace__inspect_work",parameters:{workId:storyId}};
        throw Object.assign(new Error("Choose an edit within the author's field permissions and use the requested artwork as its source."),{
          code:"SHORT_PACKAGE_EDIT_OUT_OF_SCOPE",recovery:{...(alternatives.at(0) ?? readOnly),
            alternatives,protectedFields:scope.protectedFields,requiredSourceFields:scope.requiredSourceFields,reason:"Use an authorized field edit. A content review of the existing edition uses reviewExistingPackage."}});
      }
    }
  }
  const previousState = await readShortProductionState(root, baseDir);
  const selection = options.reviewExistingPackage
    ? await selectSavedPackage(root, storyId, options.reviewExistingPackage)
    : undefined;
  options={...options,title:workTitle};
  minimum={...minimum,title:workTitle};
  let productionState: ShortProductionState = {
    outlineSource: outlineSource ?? previousState?.outlineSource,
    version: 2, target: { title:workTitle,chapterCount, charsPerChapter, minChapterLength:minimum.minChapterLength,maxChapterLength: options.maxChapterLength,openingHookChars:options.openingHookChars, language,
      coverRequired: options.coverRequired ?? (!stopAfter && !options.revisionRequest ? options.cover !== false || undefined : previousState?.target?.coverRequired),
    }, intent: previousState?.intent ?? (options.revisionRequest ? "" : options.direction),
    revisionRequest: stopAfter === "package" ? previousState?.revisionRequest : options.revisionRequest,
    reviewQuestionProgress:previousState?.reviewQuestionProgress,
    reviewScope: stopAfter === "package" ? previousState?.reviewScope : options.reviewScope ?? "whole-story",
    stages: previousState?.stages ?? {},
  };
  await writeShortProductionState(root, baseDir, productionState);
  await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: false });

  const manuscriptPath = "source/final/short-story.json";
  let manuscript: Awaited<ReturnType<typeof readArtifactRevision>>;
  let generatedPackage: GeneratedPackage | undefined;
  let performedPackageReview: {artifactId:string; revisionId:string} | undefined;
  const stageResult = async (stage: ShortProductionStage, paths: string[], failure?: StageFailure): Promise<ShortProductionStageResult> => {
    if(stage!=='outline')await refreshDelivery();
    const acceptPaths = stage === "review"
      ? ["source/reviews/draft-v001.md", "source/reviews/draft-warning.md", "source/production-state.json",...(revisedDraft?[...shortManuscriptPaths(finalDraft),...await changedWorkSourcePaths(root,storyId,sourceBefore)]:[])]
      : stage === "package"
      ? ["source/final/sales-package.json", "source/final/sales-package.md", "source/final/cover-prompt.md", "source/reviews/package-v001.md", "source/reviews/package-warning.md", "source/production-state.json"]
      : stage === "draft" ? [...shortManuscriptPaths(finalDraft), ...await changedWorkSourcePaths(root, storyId, sourceBefore)]
      : ["source/outline/v001.md", "source/production-state.json"];
    const previousTitlePath=previousWorkTitle?shortTitlePath(previousWorkTitle):undefined;
    if(previousTitlePath&&previousWorkTitle!==workTitle)acceptPaths.push(previousTitlePath);
    await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: true, acceptPaths, title: stage === "outline" ? workTitle : finalDraft.storyTitle });
    return { storyId, stage, ...(failure ? {stageStatus: "failed" as const, failure} : {stageStatus: "completed" as const}), delivery:productionState.delivery,coverRequired:productionState.target?.coverRequired,
      ...(stage==='package'&&!failure&&generatedPackage?{generatedPackage}:{}),
      ...(stage==='package'&&fieldScopeFor(storyId,'source/final/sales-package.json')?{fieldScope:fieldScopeFor(storyId,'source/final/sales-package.json')}:{}),
      ...(stage==='package'&&selection?.recoveredFrom?{recoveredGenerationFrom:selection.recoveredFrom}:{}),
      ...(stage==='review'&&!failure?{reviewedArtifact:productionState.stages.review?.reviewedArtifact}:{}),
      ...(stage==='package'&&!failure&&performedPackageReview?{reviewedArtifact:performedPackageReview}:{}),
      observations: [...(stage==='review'||stage==='package'?productionState.stages[stage]?.observations??[]:[]),...(productionState.delivery?.observations??[]).filter(o=>SHORT_DELIVERY_CONTRACT_CODES.has(o.code))], artifactPaths: paths.map(path => projectPath(join(baseDir, path))) };
  };
  if (stopAfter === "outline") return stageResult("outline", ["outline/v001.md"]);
  let finalDraft: ShortFictionBatchDraft;
  let draftReviewObservations: ReadonlyArray<Observation> = [];
  let draftFailure: StageFailure | undefined;
  let draftReviewWarning: string | undefined;
  let packageFailure: StageFailure | undefined;
  let packageWarning: string | undefined;
  let packageObservations: ReadonlyArray<Observation> = [];
  let packageReviewedArtifact: {artifactId:string;revisionId:string} | undefined;
  let salesPackage: ShortFictionSalesPackage | undefined;
  async function refreshDelivery(){
    const inputHash=shortInputHash({draft:finalDraft,outline:outlineMarkdown,intent:productionState.intent});
    const review=productionState.stages.review;
    const verified = review?.status === "completed" && review.inputHash === inputHash
      && review.reviewedArtifact?.artifactId === manuscript.artifact.id
      && review.reviewedArtifact.revisionId === manuscript.revision.id;
    const lengthIssues:Observation[]=findIncompleteShortFictionChapters(finalDraft,minimum).map(number=>({
      code:'SHORT_CHAPTER_CONTRACT',category:'quality',assessment:'issue',scope:`chapter:${number}`,targetHash:inputHash,
      summary:`Chapter ${number} does not satisfy the configured manuscript length or text contract.`,evidence:[projectPath(join(baseDir,'final','chapters',String(number).padStart(4,'0')+'.md'))],
    }));
    const measurements=measureShortFictionDraft(finalDraft,language);
    const {openingHookLength}=measurements;
    const contractIssues:Observation[]=[...lengthIssues];
    if(finalDraft.storyTitle!==workTitle)contractIssues.push({code:"SHORT_TITLE_MISMATCH",category:"quality",assessment:"issue",targetHash:inputHash,summary:"The manuscript title differs from the confirmed title.",evidence:[projectPath(join(baseDir,"final","short-story.json"))]});
    if(options.openingHookChars&&(openingHookLength<Math.floor(options.openingHookChars*0.75)||openingHookLength>Math.ceil(options.openingHookChars*1.25)))contractIssues.push({code:"SHORT_OPENING_HOOK_CONTRACT",category:"quality",assessment:"issue",targetHash:inputHash,summary:"The independent opening scene does not satisfy the requested length.",evidence:[projectPath(join(baseDir,"final","short-story.json"))]});
    const observations=[...contractIssues,...(verified?review.observations.filter(o=>o.assessment==='issue'||o.assessment==='unavailable'):[])];
    const status=observations.some(o=>o.assessment==='issue')?'needs_revision':verified && !observations.length?'checks_passed':'unverified';
    productionState={...productionState,delivery:{status,inputHash,observations,measurements,target:productionState.target}};
    await writeShortProductionState(root,baseDir,productionState);
  }
  try {
    options.onProgress?.("Writing full short fiction draft...");
    const writer = new ShortFictionWriterAgent(options.runtimes.writer);
    const persistDraftBatch = async (
      draft: ShortFictionBatchDraft,
      completedChapterNumbers: ReadonlyArray<number>,
    ) => {
      await writeDraftArtifacts(root, baseDir, "v001-partial", draft, language);
      await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: false });
      const saved=draft.chapters.filter(chapter=>chapter.title.trim()&&chapter.content.trim()).length;
      options.onProgress?.(language==='en'
        ? `Saved ${saved} candidate chapters; ${completedChapterNumbers.length} currently meet the text and length requirements.`
        : `已保存 ${saved} 章候选正文，${completedChapterNumbers.length} 章已满足篇幅与文本要求。`);
    };
    const reviewOrPackageOnly = stopAfter === "review" || stopAfter === "package";
    const work = await loadWorkManifest(root, storyId);
    const finalArtifact = work.artifacts.find(item => item.revisions.some(revision => revision.path === manuscriptPath));
    const useCurrentManuscript = !revisedDraft && (reviewOrPackageOnly
      || (!stopAfter && Boolean(finalArtifact?.currentRevisionId)));
    let resumedDraft: ShortFictionBatchDraft | undefined;
    if (useCurrentManuscript) {
      if (!finalArtifact?.currentRevisionId) throw Object.assign(new Error("Review and packaging require a registered current manuscript."), {
        code: "SHORT_MANUSCRIPT_REQUIRED", recovery: {action: "workspace__inspect_work", parameters: {workId: storyId}},
      });
      manuscript = await readArtifactRevision({projectRoot: root, workId: storyId, artifactId: finalArtifact.id, revisionId: finalArtifact.currentRevisionId});
      const workingBytes = await readFile(safeChildPath(root, join(baseDir, "final", "short-story.json")));
      if (!workingBytes.equals(manuscript.bytes)) throw Object.assign(new Error("The working manuscript differs from the registered current revision."), {
        code: "SHORT_MANUSCRIPT_SOURCE_CHANGED", artifactId: finalArtifact.id, revisionId: manuscript.revision.id,
        recovery: {action: "workspace__inspect_work", parameters: {workId: storyId}},
      });
      resumedDraft = ShortFictionBatchDraftSchema.parse(JSON.parse(manuscript.bytes.toString("utf8")));
    } else {
      resumedDraft = revisedDraft ?? (providedStoryId ? await tryReadShortFictionDraft(root, join(baseDir, "drafts", "v001", "draft.json")) : undefined)
        ?? await tryReadShortFictionDraft(root, join(baseDir, "drafts", "v001-partial", "draft.json"));
    }
    const preserveManuscript = reviewOrPackageOnly || revisedDraft !== undefined || (useCurrentManuscript && Boolean(options.retryStages?.length));
    const draftInput={
      direction: productionState.intent,
      maxChaptersPerCall: options.maxChaptersPerCall,
      outlineMarkdown,
      chapterCount,
      charsPerChapter,
      ...minimum,
      language,
      onProgress:options.onProgress,
      onBatchComplete:persistDraftBatch,
    };
    const candidateDraft=resumedDraft??await writer.writeDraft(draftInput);
    let draftV1=preserveManuscript?candidateDraft:await writer.continueDraft({...draftInput,draft:candidateDraft});
    let missingFromDraft = preserveManuscript ? [] : findIncompleteShortFictionChapters(draftV1, minimum);
    if (missingFromDraft.length > 0) {
      await writeDraftArtifacts(root, baseDir, "v001-partial", draftV1, language);
      for (let attempt = 1; missingFromDraft.length > 0 && attempt <= SHORT_FICTION_DRAFT_COMPLETION_ATTEMPTS; attempt += 1) {
        options.onProgress?.(`Completing missing short fiction chapters: ${missingFromDraft.join(", ")}...`);
        draftV1 = await writer.continueDraft({
          direction: productionState.intent,
          maxChaptersPerCall: options.maxChaptersPerCall,
          outlineMarkdown,
          chapterCount,
          charsPerChapter,
          ...minimum,
          language,
          draft: draftV1,
          onBatchComplete: persistDraftBatch,
        });
        missingFromDraft = findIncompleteShortFictionChapters(draftV1, minimum);
        if (missingFromDraft.length > 0) {
          await writeDraftArtifacts(root, baseDir, "v001-partial", draftV1, language);
        }
      }
    }
    validateShortFictionDraftForFinal(draftV1, { expectedChapters: chapterCount, ...minimum, ...(preserveManuscript?{minChapterLength:1,maxChapterLength:undefined,title:undefined,openingHookChars:undefined}:{}) });
    finalDraft = draftV1;
    const writesManuscript = !useCurrentManuscript || shortInputHash(finalDraft) !== shortInputHash(candidateDraft);
    if (writesManuscript) {
      await writeDraftArtifacts(root, baseDir, "v001", draftV1, language);
      const proposed = textWrite(join(baseDir, "final", "short-story.json"), JSON.stringify(finalDraft, null, 2));
      const staged = await syncWorkSourceArtifacts({projectRoot: root, workId: storyId, accept: false, candidateSnapshots: [proposed]});
      const checksum = "sha256:" + createHash("sha256").update(proposed.content).digest("hex");
      const artifact = staged.artifacts.find(item => item.revisions.some(revision => revision.path === manuscriptPath))!;
      const revision = artifact.revisions.find(item => item.checksum === checksum)!;
      manuscript = await readArtifactRevision({projectRoot: root, workId: storyId, artifactId: artifact.id, revisionId: revision.id});
    }
    const {artifact: reviewedArtifact, revision: reviewedRevision} = manuscript!;
    const reviewedHash = reviewedRevision.checksum;
    if (stopAfter === "draft") {
      await writeFinalArtifacts(root, baseDir, finalDraft, language, previousWorkTitle);
      return stageResult("draft", ["final/short-story.json", "final/full.md"]);
    }
    const inputHash = shortInputHash({ draft: draftV1, outline: outlineMarkdown, intent: productionState.intent });
    if (stopAfter !== "package") {
    options.onProgress?.("Reviewing completed short fiction...");
    const draftReviewer = new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
    const reference = await shortOutlineReference(root,storyId,options.reference,'short-fiction-review');
    const baseline = revisionBaseline ?? episodeStartManuscript(storyId);
    const requestHash = await shortReviewRequestHash({...options, ...minimum, storyId, chapterCount, charsPerChapter, language},reference,baseline);
    let reviewComparison: Omit<NonNullable<ShortFictionDraftReviewInput["comparison"]>, "draft"> | undefined;
    try {
      const baselineId = baseline?.revisionId ?? reviewedRevision.parentRevisionId;
      let comparison: ShortFictionDraftReviewInput["comparison"];
      if (baselineId) {
        const before = await readArtifactRevision({projectRoot:root,workId:storyId,artifactId:baseline?.artifactId ?? reviewedArtifact.id,revisionId:baselineId});
        comparison = {scope:baseline ? "episode_start" : "parent_revision",
          before:{artifactId:before.artifact.id,revisionId:before.revision.id,checksum:before.revision.checksum},
          after:{artifactId:reviewedArtifact.id,revisionId:reviewedRevision.id,checksum:reviewedRevision.checksum},
          draft:ShortFictionBatchDraftSchema.parse(JSON.parse(before.bytes.toString("utf8")))};
        reviewComparison = {scope:comparison.scope,before:comparison.before,after:comparison.after};
      }
      const cachedReview = productionState.stages.review;
      const reuseReview = cachedReview?.status === "completed" && cachedReview.inputHash === inputHash
        && cachedReview.reviewedArtifact?.artifactId === reviewedArtifact.id && cachedReview.reviewedArtifact.revisionId === reviewedRevision.id
        && cachedReview.requestHash === requestHash && !options.retryStages?.includes("review");
      const progressKey=shortInputHash({version:1,requestHash,inputHash,revision:reviewedRevision.checksum});
      const draftReview = reuseReview
        ? { summary: "", observations: cachedReview.observations }
        : await draftReviewer.reviewDraft({
        direction: productionState.intent,
        revisionRequest: options.revisionRequest,
        reviewScope: productionState.reviewScope,
        reviewQuestions:options.reviewQuestions,
        ...(options.reviewQuestions && options.reviewQuestions.length>1 ? {questionRecovery:{
          previous:productionState.reviewQuestionProgress?.key===progressKey?productionState.reviewQuestionProgress.groups:undefined,
          save:async groups=>{
            productionState={...productionState,reviewQuestionProgress:{key:progressKey,groups}};
            await writeShortProductionState(root,baseDir,productionState);
          },
        }}:{}),
        outlineMarkdown,
        draft: draftV1,
        reference,
        chapterCount,
        charsPerChapter,
        ...minimum,
        comparison,
        language,
      });
      draftReviewObservations = draftReview.observations.map(observation => ({ ...observation,
        category: observation.category ?? "quality", assessment: observation.assessment ?? "observation", scope: productionState.reviewScope, targetHash: reviewedHash, target: { workId: storyId, artifactId: reviewedArtifact.id, revisionId: reviewedRevision.id } }));
      if (!reuseReview) await writeText(
        root,
        join(baseDir, "reviews", "draft-v001.md"),
        renderShortFictionReview(draftReview, language),
      );
      await rm(safeChildPath(root, join(baseDir, "reviews", "draft-warning.md")), { force: true });
      productionState={...productionState,reviewQuestionProgress:undefined};
    } catch (error) {
      options.signal?.throwIfAborted();
      draftFailure = failedShortStage("review", error);
      draftReviewWarning = draftFailure.message;
      await writeText(root, join(baseDir, "reviews", "draft-warning.md"), language === "en"
        ? `# Review unavailable\n\nThe complete draft remains available.\n\n## Reason\n\n${draftReviewWarning}`
        : `# 审稿暂不可用\n\n完整正文已经保留。\n\n## 原因\n\n${draftReviewWarning}`);
    }

    productionState = { ...productionState, stages: { ...productionState.stages, review: {
      status: draftFailure ? "failed" : "completed", inputHash, requestHash, updatedAt: new Date().toISOString(),
      ...(!draftReviewWarning?{reviewedArtifact:{artifactId:reviewedArtifact.id,revisionId:reviewedRevision.id}}:{}),
      ...(!draftReviewWarning&&reference?.source?{reviewedReference:reference.source}:{}),
      comparison: reviewComparison,
      error: draftReviewWarning, errorCode: draftFailure?.code,
      observations: draftReviewWarning ? [{ code: "draft-review", category: "execution", assessment: "unavailable",
        summary: draftReviewWarning, evidence: [projectPath(join(baseDir, "reviews", "draft-warning.md"))], scope: productionState.reviewScope, targetHash: inputHash }] : [...draftReviewObservations],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
    }
    if (writesManuscript) await writeFinalArtifacts(root, baseDir, finalDraft, language, previousWorkTitle);
    if (stopAfter === "review") {
      return stageResult("review", [draftReviewWarning ? "reviews/draft-warning.md" : "reviews/draft-v001.md", "production-state.json"], draftFailure);
    }

    options.onProgress?.("Generating synopsis and cover prompt...");
    await refreshDelivery();
    const packager = new ShortFictionPackagingAgent(options.runtimes.package);
    let reviewHash: string | undefined;
    let retainedCover = productionState.stages.package?.retainedCover;
    let drawingPassages: Awaited<ReturnType<typeof readCoverPassage>>[] = [];
    let savedForReview: StageFailure['savedForReview'];
    let savedGeneration = selection?.proof ?? productionState.stages.package?.savedGeneration;
    try {
      const cachedPackage = productionState.stages.package;
      const method = await shortPackageReviewMethod(options.runtimes.draftReview);
      reviewHash = shortPackageReviewHash(productionState.delivery, options.runtimes.draftReview.model, method);
      const savedPackage = await tryReadProjectText(root, join(baseDir, "final", "sales-package.json"));
      const savedDocument = savedPackage === undefined ? undefined : JSON.parse(savedPackage);
      const packageDirection=stopAfter==="package"&&options.direction.trim()&&options.direction!==productionState.intent
        ? [productionState.intent,language==="en"?"Current packaging request:":"本次包装要求：",options.direction].join("\n\n")
        : productionState.intent;
      const priorCover = cachedPackage?.retainedCover;
      const coverStillCurrent = !priorCover || work.artifacts.some(a=>a.id===priorCover.artifactId && a.currentRevisionId===priorCover.revisionId);
      const reusePackage = !scopedPackage && coverStillCurrent && cachedPackage?.status === "completed"
        && cachedPackage.inputHash === inputHash && cachedPackage.reviewHash===reviewHash && savedDocument?.title === finalDraft.storyTitle && !options.retryStages?.includes("package");
      const manuscriptBytes = await readFile(safeChildPath(root, join(baseDir, "final", "short-story.json")));
      const packageSourceHash = 'sha256:' + createHash('sha256').update(manuscriptBytes).digest('hex');
      if (packageSourceHash !== reviewedHash) {
        throw Object.assign(new Error('The manuscript changed before packaging.'), {code:'SHORT_PACKAGE_SOURCE_CHANGED'});
      }
      let previousPackage: Omit<ShortFictionSalesPackage, "rawContent"> | undefined;
      if (!scopedPackage && packageDirection !== productionState.intent && cachedPackage?.status === "completed"
        && cachedPackage.inputHash === inputHash && savedPackage) {
        const saved = savedDocument;
        if (!Value.Check(ShortPackageToolSchema, saved)) throw Object.assign(new Error("The saved sales package is invalid."), {code:"SHORT_PACKAGE_SOURCE_INVALID"});
        const {title, intro, sellingPoints, coverPrompt} = saved;
        previousPackage = {title, intro, sellingPoints, coverPrompt};
      }
      if (scopedPackage) {
        const json = work.artifacts.find(a => a.revisions.some(r => r.id === a.currentRevisionId && r.path === 'source/final/sales-package.json'));
        if (!json) throw Object.assign(new Error('A scoped edit requires an existing registered sales package.'), { code: 'SHORT_PACKAGE_SOURCE_REQUIRED' });
        const saved = await readArtifactRevision({ projectRoot: root, workId: storyId, artifactId: json.id });
        const doc = JSON.parse(saved.bytes.toString('utf8'));
        if (!Value.Check(ShortPackageToolSchema, doc)) throw Object.assign(new Error('The registered sales package is invalid.'), { code: 'SHORT_PACKAGE_SOURCE_INVALID' });
        if (doc.title !== finalDraft.storyTitle) {
          const protectedTitle = fieldScopeFor(storyId, saved.revision.path)?.protectedFields.some(item => item.field === "title");
          const identity = { salesTitle: doc.title, manuscriptTitle: finalDraft.storyTitle, manuscriptRevisionId: reviewedRevision.id };
          if (protectedTitle) throw Object.assign(new Error("The protected sales heading differs from the registered manuscript title."), {
            code: "SHORT_PACKAGE_TITLE_PROTECTED", ...identity,
            recovery: { action: "workspace__read", parameters: {workId: storyId, artifactId: saved.artifact.id, revisionId: saved.revision.id},
              reason: "Inspect the protected existing heading alongside the current manuscript. The requested field restrictions do not permit changing it." },
          });
          if (!options.syncManuscriptTitle) throw Object.assign(new Error("The archival sales heading must be synchronized with the manuscript before this edit."), {
            code: "SHORT_PACKAGE_TITLE_MISMATCH", ...identity,
            recovery: { action: "short-fiction__package_short_fiction", parameters: { workId: storyId, syncManuscriptTitle: true },
              reason: "When a packaging write is authorized, synchronize the heading without changing the creative fields, then use the new revision for the requested operation." },
          });
          doc.title = finalDraft.storyTitle;
        }
        if (options.retainedCoverDescription) {
          const selectedCover=options.retainedCoverDescription;
          const selections = await recordedPassageSelections(root, work, "source/final");
          drawingPassages = await Promise.all(selections.map(selection => readCoverPassage(root, storyId, selection, "recorded")));
          const last=cachedPackage?.reviewedArtifact;
          const sameEdition=cachedPackage?.status==="completed" && cachedPackage.inputHash===inputHash && cachedPackage.reviewHash===reviewHash &&
            priorCover?.artifactId===selectedCover.artifactId && priorCover.revisionId===selectedCover.revisionId &&
            last && work.artifacts.some(a=>a.id===last.artifactId && a.currentRevisionId===last.revisionId);
          const priorFindings=sameEdition ? cachedPackage.observations.filter(o=>o.assessment==="issue" &&
            o.target?.artifactId===last.artifactId && o.target.revisionId===last.revisionId &&
            o.sourceRefs?.some(ref=>ref.sourceId==="cover-brief" && doc.coverPrompt.includes(ref.quote))) : undefined;
          const observed = await describeRegisteredShortCover(root, storyId, selectedCover, {
            language, authorRequest: currentExecutionAuthorRequest() ?? options.direction, previousDescription: doc.coverPrompt,
            title: doc.title, synopsis: doc.intro, drawingPassages, findings:priorFindings,
          }, options.signal);
          retainedCover = observed.source;
          const copy = options.reviseSalesCopyOnly
            ? await packager.reviseSalesCopy({direction:packageDirection,draft:finalDraft,current:makeShortSalesPackage(doc),language})
            : doc;
          salesPackage = makeShortSalesPackage({title:doc.title,intro:copy.intro,sellingPoints:copy.sellingPoints,coverPrompt:observed.description});
        } else {
          if (!coverStillCurrent) throw Object.assign(new Error('Read the changed cover before retaining its description.'), { code: 'SHORT_PACKAGE_COVER_CHANGED' });
          retainedCover = priorCover;
          const current = makeShortSalesPackage(doc);
          if (selection) {
            const {selected} = selection;
            if (selected.bytes.toString('utf8') !== textWrite(selected.revision.path, renderShortFictionSalesPackage(current, language)).content) {
              throw Object.assign(new Error('The selected revision must render the registered current sales package.'), {code:'SHORT_PACKAGE_SOURCE_MISMATCH'});
            }
            salesPackage = current;
          } else if (options.reviseSalesCopyOnly) {
            salesPackage = await packager.reviseSalesCopy({ direction: packageDirection, draft: finalDraft, current, language });
          } else {
            salesPackage = current;
          }
        }
      } else if (reusePackage) {
        retainedCover=priorCover;
        salesPackage=savedDocument as ShortFictionSalesPackage;
      } else {
        salesPackage=await packager.generatePackage({direction:packageDirection,draft:finalDraft,language,
          ...(previousPackage ? {previousPackage} : {})});
        retainedCover = undefined;
      }
      if (!options.reviewExistingPackage) salesPackage=await writePackageArtifacts(root, storyId, salesPackage, language, Boolean(options.retainedCoverDescription));
      if (reusePackage) {
        packageObservations=cachedPackage!.observations;
        packageReviewedArtifact=cachedPackage!.reviewedArtifact;
      } else {
        const reviewer=new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
        // One correction pass bounds latency and prevents review/rewrite loops.
        // Each review remains attached to the exact package it inspected.
        for (let pass=0;pass<2;pass++) {
          const work=await syncWorkSourceArtifacts({projectRoot:root,workId:storyId,accept:true,
            acceptPaths:['source/final/sales-package.json','source/final/sales-package.md','source/final/cover-prompt.md']});
          const artifact=work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path==='source/final/sales-package.md'))!;
          const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId)!;
          savedForReview={artifactId:artifact.id, revisionId:revision.id,
            ...(options.reviewExistingPackage?.generationId ? {generationId:options.reviewExistingPackage.generationId} : {})};
          const review=await reviewer.reviewPackage({draft:finalDraft,sales:salesPackage,language}, method);
          savedForReview=undefined;
          packageReviewedArtifact={artifactId:artifact.id,revisionId:revision.id};
          performedPackageReview=packageReviewedArtifact;
          packageObservations=review.observations.map(o=>({...o,category:o.category??'quality',scope:'sales-package',
            targetHash:revision.checksum,target:{workId:storyId,artifactId:artifact.id,revisionId:revision.id}}));
          await writeText(root,join(baseDir,'reviews','package-v001.md'),renderShortFictionReview(review,language,'package'));
          await syncWorkSourceArtifacts({projectRoot:root,workId:storyId,accept:true,acceptPaths:['source/reviews/package-v001.md']});
          const issues=review.observations.filter(o=>o.assessment==='issue');
          if (options.reviewExistingPackage) {
            if (options.reviewExistingPackage.generationId) generatedPackage = {...packageReviewedArtifact,
              manuscript:{artifactId:reviewedArtifact.id,revisionId:reviewedRevision.id}, ...(retainedCover ? {retainedCover} : {})};
            break;
          }
          if (pass===0 && issues.length) {
            const copyIssues=issues.filter(o=>o.sourceRefs?.some(ref=>ref.sourceId==="package"));
            const visualIssues=issues.filter(o=>o.sourceRefs?.some(ref=>ref.sourceId==="cover-brief"));
            let amended=salesPackage;
            if (!scopedPackage) {
              amended=await packager.generatePackage({direction:packageDirection,draft:finalDraft,language,
                revision:{previous:salesPackage,observations:issues}});
            } else {
              if (options.reviseSalesCopyOnly && copyIssues.length) {
                amended=await packager.reviseSalesCopy({direction:packageDirection,draft:finalDraft,current:amended,findings:copyIssues,language});
              }
              if (options.retainedCoverDescription && visualIssues.length) {
                const observed=await describeRegisteredShortCover(root,storyId,options.retainedCoverDescription,{
                  language,authorRequest:currentExecutionAuthorRequest() ?? options.direction,
                  previousDescription:amended.coverPrompt,title:amended.title,synopsis:amended.intro,drawingPassages,
                  findings:packageObservations.filter(o=>visualIssues.some(issue=>issue.code===o.code)),
                },options.signal);
                amended=makeShortSalesPackage({...amended,coverPrompt:observed.description});
              }
            }
            if (renderShortFictionSalesPackage(amended,language)!==renderShortFictionSalesPackage(salesPackage,language)) {
              salesPackage=await writePackageArtifacts(root,storyId,amended,language,Boolean(options.retainedCoverDescription));
              continue;
            }
          }
          const manuscript=work.artifacts.find(a=>a.revisions.some(r=>r.path==="source/final/short-story.json" && r.checksum===packageSourceHash));
          const inputRevision=manuscript?.revisions.find(r=>r.path==="source/final/short-story.json" && r.checksum===packageSourceHash);
          if (!manuscript || !inputRevision) throw Object.assign(new Error("The sales package input has no matching registered final manuscript revision."),{code:"SHORT_PACKAGE_SOURCE_MISSING"});
          savedGeneration=undefined;
          generatedPackage={...packageReviewedArtifact,manuscript:{artifactId:manuscript.id,revisionId:inputRevision.id},...(retainedCover?{retainedCover}:{})};
          break;
        }
      }
      await rm(safeChildPath(root, join(baseDir, "reviews", "package-warning.md")), { force: true });
    } catch (error) {
      options.signal?.throwIfAborted();
      packageFailure = failedShortStage("package", error);
      if (savedForReview) {
        if (!options.reviewExistingPackage) {
          const generationId = randomUUID();
          savedGeneration = {...savedForReview, generationId, manuscriptRevisionId:reviewedRevision.id};
          savedForReview = {...savedForReview, generationId};
        }
        packageFailure.savedForReview = savedForReview;
      }
      packageWarning = packageFailure.message;
      await writeText(root, join(baseDir, "reviews", "package-warning.md"), language === "en"
        ? `# Packaging requires retry\n\nThe complete story remains available. Synopsis and cover packaging failed without invalidating the prose.\n\n## Reason\n\n${packageWarning}`
        : `# 包装阶段需要重试\n\n完整正文已经保留。简介与封面包装失败不会再把正文标成失败。\n\n## 原因\n\n${packageWarning}`);
    }
    productionState = { ...productionState, stages: { ...productionState.stages, package: {
      status: packageFailure ? "failed" : "completed", inputHash, reviewHash,updatedAt: new Date().toISOString(), error: packageWarning, errorCode: packageFailure?.code,
      ...(packageReviewedArtifact?{reviewedArtifact:packageReviewedArtifact}:{}),
      ...(savedGeneration && savedGeneration.manuscriptRevisionId === reviewedRevision.id &&
        (packageFailure || !packageReviewedArtifact || (savedGeneration.artifactId === packageReviewedArtifact.artifactId && savedGeneration.revisionId === packageReviewedArtifact.revisionId)) ? {savedGeneration} : {}),
      ...(retainedCover?{retainedCover}:{}),
      observations: [...packageObservations,...(packageWarning ? [{ code: "package-generation", category: "execution" as const, assessment: "unavailable" as const, summary: packageWarning, evidence: [], targetHash: inputHash }] : [])],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
  } catch (error) {
    throw error;
  }

  if (stopAfter === "package") return stageResult("package", packageWarning
    ? ["reviews/package-warning.md", "production-state.json"]
    : ["final/sales-package.json", "final/sales-package.md", "final/cover-prompt.md", "reviews/package-v001.md"], packageFailure);
  const coverArtifacts: { readonly coverImagePath?: string; readonly coverError?: string; readonly coverErrorCode?: string } = options.cover === false
    ? { coverError: "disabled" }
    : packageWarning || !salesPackage?.coverPrompt.trim()
    ? {
        coverErrorCode: "SHORT_COVER_PACKAGE_REQUIRED",
        coverError: "Cover generation requires a completed sales package with a story-grounded visual brief. Retry packaging, then resume cover generation.",
      }
    : await generateCoverArtifact({
        root,
        workId: storyId,
        baseDir,
        salesPackage,
        authorRequest: currentExecutionAuthorRequest() ?? options.direction,
        language,
        coverBaseUrl: options.coverBaseUrl,
        coverEndpoint: options.coverEndpoint,
        coverModel: options.coverModel,
        coverSize: options.coverSize,
        coverApiKeyEnv: options.coverApiKeyEnv,
        signal: options.signal,
      }).catch((error: unknown) => {
        options.signal?.throwIfAborted();
        return { coverError: String(error), coverErrorCode: error instanceof Error && "code" in error && typeof error.code==="string" ? error.code : "IMAGE_GENERATION_FAILED" };
      });

  if (options.cover !== false) {
    productionState = { ...productionState, stages: { ...productionState.stages, cover: {
      status: coverArtifacts.coverError ? "failed" : "completed", inputHash: shortInputHash(salesPackage ?? null),
      updatedAt: new Date().toISOString(), error: coverArtifacts.coverError,
      observations: coverArtifacts.coverError ? [{ code: coverArtifacts.coverErrorCode ?? "cover-generation", category: "execution", assessment: "unavailable", summary: coverArtifacts.coverError, evidence: [] }] : [],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
  }
  await refreshDelivery();
  const observations = [...Object.values(productionState.stages).flatMap(stage => stage?.observations ?? []),...(productionState.delivery?.observations??[]).filter(o=>SHORT_DELIVERY_CONTRACT_CODES.has(o.code))];
  await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: true, title: finalDraft.storyTitle,
    acceptPaths: [...shortManuscriptPaths(finalDraft),...(previousWorkTitle&&shortTitlePath(previousWorkTitle)?[shortTitlePath(previousWorkTitle)!]:[]), ...await changedWorkSourcePaths(root, storyId, sourceBefore)],
  });

  return {...buildShortRunResult(storyId, baseDir, observations, { ...coverArtifacts, packageError: packageWarning, stageResults: productionState.stages,delivery:productionState.delivery }),
    ...(!packageFailure && performedPackageReview ? {reviewedPackage:performedPackageReview} : {}),
    ...(!packageFailure && generatedPackage ? {generatedPackage} : {}), ...(coverArtifacts.coverImagePath ? {generatedCover:true as const, coverPackageSource:productionState.stages.package?.reviewedArtifact} : {})};
}

interface ShortRevisionCheckpoint {
  readonly chapterDecisionFormat?: 2;
  readonly operationId?: string;
  readonly inputHash: string;
  readonly sourceHash?: string;
  readonly review?: string;
  readonly authorScope?: ShortAuthorScope;
  readonly authorRequest?: string;
  readonly authorSource?: {readonly workId:string;readonly artifactId:string;readonly revisionId:string};
  readonly request?: Pick<ShortFictionRunOptions, "direction" | "chapterCount" | "charsPerChapter" |
    "minChapterLength" | "maxChapterLength" | "openingHookChars" | "revisionChapterNumbers">;
  readonly progress?: ShortRevisionProgress;
  readonly proposalReview?: ShortFictionDraftReview;
  readonly proposalReviewKey?: string;
  readonly rejectedProposal?: ShortFictionDraftInput["rejectedProposal"];
  readonly stagedSource?: {
    parentOperationId:string; completedChapters:number[];
    before:{artifactId:string;revisionId:string;checksum:string}; after:{artifactId:string;revisionId:string;checksum:string};
  };
  readonly stagedReview?:ShortFictionDraftReview;
  readonly reviewQuestions?:readonly string[];
  readonly sourceReads?: RepairSourceRead[];
  readonly finalization?: {
    readonly baseline: { readonly draft: ShortFictionBatchDraft; readonly outlineMarkdown: string };
    readonly result: { readonly draft: ShortFictionBatchDraft; readonly outlineMarkdown: string };
  };
}

function ownsShortRevisionSource(checkpoint:Pick<ShortRevisionCheckpoint,"sourceHash"|"finalization">,currentHash:string){
  if(checkpoint.sourceHash===currentHash)return true;
  const final=checkpoint.finalization;
  return !!final && (shortInputHash({draft:final.baseline.draft,outlineMarkdown:final.result.outlineMarkdown})===currentHash
    || shortInputHash(final.result)===currentHash);
}

const revisionEdition=z.object({draft:ShortFictionBatchDraftSchema,outlineMarkdown:z.string()});
const retryCheckpoint=z.object({
  authorRequest:z.string().optional(),operationId:z.string().min(1).optional(),sourceHash:z.string().optional(),
  request:z.object({direction:z.string()}).optional(),chapterDecisionFormat:z.literal(2).optional(),
  authorScope:z.object({wholeManuscript:z.boolean(),outline:z.boolean(),storyTitle:z.boolean().optional()}).optional(),
  proposalReview:z.object({observations:z.array(z.object({assessment:z.string().optional()}))}).optional(),
  progress:z.object({completed:z.array(z.number().int().positive()),
    plan:z.object({chapters:z.array(z.object({number:z.number().int().positive(),instruction:z.string().optional(),bodyLines:z.array(z.number().int().positive()).optional()}))})}).optional(),
  finalization:z.object({baseline:revisionEdition,result:revisionEdition}).optional(),
});

const retainedBoundary=z.object({
  identity:z.object({kind:z.literal("chapter"),chapterNumber:z.number().int().positive()}),
  decisions:z.array(z.object({line:z.number().int().positive(),disposition:z.literal("retain"),fragments:z.array(z.never()),
    authorWords:z.string().min(1),instructionWords:z.string().min(1)})).min(1),
});

/** A linked retry can discover work saved by another session on the same author request.
 * The write action rechecks the operation ID and source while holding the Work lock. */
export async function inspectMatchingShortRevision(projectRoot:string,workId:string,authorRequest:string,episodes:Pick<CreativeEpisodeStore,"lastOperationRecovery">){
  const base=shortWorkBaseDir(workId);
  const raw=await tryReadProjectText(projectRoot,join(".inkos","short-revisions",safeSegment(workId)+".json"));
  if(raw===undefined)return;
  let value:unknown;
  try{value=JSON.parse(raw);}catch(cause){
    return {status:"unavailable",workId,code:"SHORT_REVISION_CHECKPOINT_INVALID",reason:cause instanceof Error?cause.name:"parse_error"} as const;
  }
  const decoded=retryCheckpoint.safeParse(value);
  if(!decoded.success)return {status:"unavailable",workId,code:"SHORT_REVISION_CHECKPOINT_INVALID"} as const;
  const saved=decoded.data;
  if(saved.authorRequest!==authorRequest || !saved.request || !saved.operationId || !saved.sourceHash)return;
  const receipt=episodes.lastOperationRecovery(workId,"short-fiction","revise_short_fiction",saved.operationId);
  if(!receipt)return;
  const draft=await tryReadShortFictionDraft(projectRoot,join(base,"final","short-story.json"));
  const outlineMarkdown=await tryReadProjectText(projectRoot,join(base,"outline","v001.md"));
  if(!draft || outlineMarkdown===undefined || !ownsShortRevisionSource(saved,shortInputHash({draft,outlineMarkdown}))){
    return {status:"source_changed",workId,code:"SHORT_REVISION_SOURCE_CHANGED"} as const;
  }
  const legacy=receipt.failureCode==="ARTIFACT_EDIT_OPERATION_BOUNDARY" && !receipt.resumable ? retainedBoundary.safeParse(receipt.bounds) : undefined;
  const pending=saved.progress?.plan.chapters.find(ch=>!saved.progress!.completed.includes(ch.number));
  const recheckRetention=legacy?.success && pending && pending.number===legacy.data.identity.chapterNumber
    && pending.bodyLines?.length===legacy.data.decisions.length && legacy.data.decisions.every((d,i)=>
      d.line===pending.bodyLines![i] && authorRequest.includes(d.authorWords) && pending.instruction?.includes(d.instructionWords));
  if(receipt.replanOperationId===saved.operationId && canReplanWrittenChapters(saved)){
    return {status:"replan_staged",workId,action:"short-fiction__revise_short_fiction",parameters:{replanOperationId:saved.operationId},
      completedChapters:saved.progress!.completed,failureReceipt:{episodeId:receipt.episodeId,seq:receipt.seq,code:receipt.failureCode}} as const;
  }
  if((!receipt.resumable && !recheckRetention) || saved.proposalReview?.observations.some(i=>i.assessment==="issue") || (!saved.finalization && !saved.chapterDecisionFormat
    && saved.progress?.plan.chapters.some(c=>c.instruction?.trim()==="null"))){
    return {status:"needs_replan",workId,operationId:saved.operationId} as const;
  }
  const planned=saved.progress?.plan.chapters.map(chapter=>chapter.number)??[];
  const completed=saved.finalization?planned:saved.progress?.completed??[];
  if(completed.some(number=>!planned.includes(number)))return {status:"unavailable",workId,code:"SHORT_REVISION_CHECKPOINT_INVALID"} as const;
  return {status:"resumable",workId,phase:recheckRetention?"verify_retention":saved.finalization?"finalize":saved.progress?"write":"plan",
    action:"short-fiction__revise_short_fiction",parameters:{resumeOperationId:saved.operationId},
    failureReceipt:{episodeId:receipt.episodeId,seq:receipt.seq,code:receipt.failureCode},completedChapters:completed,pendingChapters:planned.filter(number=>!completed.includes(number))} as const;
}

export async function reviseShortFictionProduction(options: ShortFictionRunOptions & { readonly storyId: string }): Promise<ShortFictionRevisionResult> {
  await loadWorkManifest(options.projectRoot, options.storyId);
  const release=await new StateManager(options.projectRoot).acquireBookLock(options.storyId);
  try { return await reviseShortFictionWithLock(options); }
  finally { await release(); }
}

function canReplanWrittenChapters(saved:ShortRevisionCheckpoint | z.infer<typeof retryCheckpoint>){
  return Boolean(saved.operationId && !saved.finalization && saved.progress?.completed.length && saved.authorScope &&
    !saved.authorScope.wholeManuscript && !saved.authorScope.outline && !saved.authorScope.storyTitle &&
    saved.proposalReview?.observations.some(item=>item.assessment==="issue"));
}

async function readStagedDraft(projectRoot:string,workId:string,source:NonNullable<ShortRevisionCheckpoint["stagedSource"]>){
  const entry=await readArtifactRevision({projectRoot,workId,artifactId:source.after.artifactId,revisionId:source.after.revisionId});
  if(source.after.artifactId!==source.before.artifactId || entry.revision.checksum!==source.after.checksum || entry.revision.path!=="source/final/short-story.json")
    throw Object.assign(new Error("The saved candidate edition does not match its manuscript reference."),{code:"SHORT_REVISION_EVIDENCE_MISMATCH"});
  return ShortFictionBatchDraftSchema.parse(JSON.parse(entry.bytes.toString("utf8")));
}

async function stageCompletedChapters(projectRoot:string,workId:string,saved:ShortRevisionCheckpoint,baseline:ShortFictionBatchDraft,outline:string){
  const progress=saved.progress!;
  const partial=ShortFictionBatchDraftSchema.parse(progress.draft);
  const plan=Value.Parse(ShortRevisionPlanSchema,progress.plan);
  if(partial.chapters.length!==baseline.chapters.length || partial.chapters.some((ch,i)=>ch.number!==baseline.chapters[i]!.number) || progress.completed.some(n=>!plan.chapters.some(ch=>ch.number===n))){
    throw Object.assign(new Error("The staged chapters are not part of the saved fixed-layout plan."),{code:"SHORT_REVISION_CHECKPOINT_INVALID"});
  }
  const manifest=await loadWorkManifest(projectRoot,workId);
  const path="source/final/short-story.json";
  const artifact=manifest.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId && r.path===path));
  if(!artifact?.currentRevisionId)throw Object.assign(new Error("The current manuscript has no registered edition."),{code:"SHORT_MANUSCRIPT_NOT_READY"});
  const original=await readArtifactRevision({projectRoot,workId,artifactId:artifact.id,revisionId:artifact.currentRevisionId});
  const originalDraft=ShortFictionBatchDraftSchema.parse(JSON.parse(original.bytes.toString('utf8')));
  if(shortInputHash(originalDraft)!==shortInputHash(baseline))throw Object.assign(new Error("The working manuscript differs from its registered edition."),{code:"SHORT_REVISION_SOURCE_CHANGED"});
  const completed=new Set([...(saved.stagedSource?.completedChapters??[]),...progress.completed]);
  const previous=saved.stagedSource;
  if(previous && (previous.before.artifactId!==artifact.id || previous.before.revisionId!==original.revision.id || previous.before.checksum!==original.revision.checksum))
    throw Object.assign(new Error("The prior candidate was staged against another manuscript edition."),{code:"SHORT_REVISION_SOURCE_CHANGED"});
  const lastEdition=previous?await readStagedDraft(projectRoot,workId,previous):baseline;
  const carried={...lastEdition,chapters:lastEdition.chapters.map((chapter,i)=>
    progress.completed.includes(chapter.number)?partial.chapters[i]!:chapter)};
  if(!carried.chapters.some((ch,i)=>ch.content!==baseline.chapters[i]!.content || ch.title!==baseline.chapters[i]!.title))
    throw Object.assign(new Error("The completed steps contain no manuscript edits to carry into a new plan."),{code:"SHORT_STAGED_REPLAN_NO_CHANGES"});
  assertShortAuthorScope(saved.authorScope!,baseline,carried,outline,outline);
  carried.rawContent=renderShortFictionDraftMarkdown(carried,manifest.language==='en'?'en':'zh');
  const proposed=textWrite(join(shortWorkBaseDir(workId),'final','short-story.json'),JSON.stringify(carried,null,2));
  const staged=await syncWorkSourceArtifacts({projectRoot,workId,accept:false,candidateSnapshots:[proposed]});
  const checksum='sha256:'+createHash('sha256').update(proposed.content).digest('hex');
  const after=staged.artifacts.find(a=>a.id===artifact.id)!.revisions.find(r=>r.checksum===checksum)!;
  return {parentOperationId:saved.operationId!,completedChapters:[...completed].sort((a,b)=>a-b),
    before:{artifactId:artifact.id,revisionId:original.revision.id,checksum:original.revision.checksum},
    after:{artifactId:artifact.id,revisionId:after.id,checksum:after.checksum}};
}

async function reviseShortFictionWithLock(options: ShortFictionRunOptions & { readonly storyId: string }): Promise<ShortFictionRevisionResult> {
  const work = await loadWorkManifest(options.projectRoot, options.storyId);
  if(!createBuiltInWorkProfileRegistry(options.projectRoot).require(work.profileId).capabilityIds.includes("short-fiction")) throw new Error("Short revision requires a short-fiction Work");
  const base = shortWorkBaseDir(options.storyId);
  let draft = await tryReadShortFictionDraft(options.projectRoot,join(base,"final","short-story.json"));
  if(!draft) throw Object.assign(new Error("Complete the saved draft before revising the accepted manuscript."),{
    code:"SHORT_MANUSCRIPT_NOT_READY",
    recovery:{action:"short-fiction__draft_short_fiction",parameters:{workId:work.id,minChapterLength:null,maxChapterLength:null,openingHookChars:null,coverRequired:null},
      reason:"The saved draft checkpoint is not an accepted manuscript. Complete and repair it through the draft stage while preserving the existing Work contract."},
  });
  const language = work.language === "en" ? "en" : "zh";
  const state=await readShortProductionState(options.projectRoot,base);
  const checkpointPath = join(".inkos", "short-revisions", `${work.id}.json`);
  const savedText = await tryReadProjectText(options.projectRoot, checkpointPath);
  const saved = savedText ? JSON.parse(savedText) as ShortRevisionCheckpoint : undefined;
  if(options.resumeOperationId && options.replanOperationId)throw Object.assign(new Error("Select a single recovery operation."),{code:"SHORT_REVISION_RESUME_CONFLICT"});
  const repeatReplan=options.replanOperationId!==undefined && saved?.stagedSource?.parentOperationId===options.replanOperationId;
  const replan=options.replanOperationId!==undefined && !repeatReplan;
  const recoveringId=repeatReplan?saved!.operationId:options.resumeOperationId??options.replanOperationId;
  let outlineMarkdown = await readFile(safeChildPath(options.projectRoot, join(base, "outline", "v001.md")), "utf8");
  let sourceHash = shortInputHash({ draft, outlineMarkdown });
  let review = await tryReadProjectText(options.projectRoot, join(base, "reviews", "draft-v001.md")) ?? "";
  // Permission is derived from the episode's original source and author request,
  // never from a coordinator's chapter list or a later review suggestion.
  const authorRequest=currentExecutionAuthorRequest();
  const originalEdition=episodeStartManuscript(work.id);
  let authorScope=recoveringId===saved?.operationId&&recoveringId?saved?.authorScope:undefined;
  const scopeAuthorRequest=authorScope?saved?.authorRequest:authorRequest;
  const authorSourceRef=recoveringId===saved?.operationId&&saved?.authorSource?saved.authorSource
    :originalEdition?{workId:work.id,...originalEdition}:undefined;
  const authorOriginal=authorSourceRef&&scopeAuthorRequest?await readArtifactRevision({projectRoot:options.projectRoot,...authorSourceRef}):undefined;
  const authorSource=authorOriginal&&authorSourceRef&&scopeAuthorRequest?{...authorSourceRef,request:scopeAuthorRequest,
    draft:ShortFictionBatchDraftSchema.parse(JSON.parse(authorOriginal.bytes.toString('utf8')))}:undefined;
  if(!authorScope&&authorRequest?.trim()&&originalEdition){
    const original=authorOriginal!;
    const scopeKey=shortInputHash({version:4,authorRequest,baseline:original.revision.checksum}).slice('sha256:'.length);
    const scopePath=join('.inkos','short-author-scopes',work.id,`${scopeKey}.json`);
    const savedScope=await tryReadProjectText(options.projectRoot,scopePath);
    authorScope=savedScope?Value.Parse(ShortAuthorScopeSchema,JSON.parse(savedScope)):
      await new ShortFictionWriterAgent(options.runtimes.writer).selectAuthorScope(ShortFictionBatchDraftSchema.parse(JSON.parse(original.bytes.toString('utf8'))),authorRequest);
    if(!savedScope)await commitAtomicFileSet({rootDir:options.projectRoot,writes:[textWrite(scopePath,JSON.stringify(authorScope,null,2))]});
    recordExecutionEvidence('edit-scope-selected',{workId:work.id,artifactId:originalEdition.artifactId,revisionId:original.revision.id,authority:'author_request',scope:authorScope});
  }
  function recovery(checkpoint: ShortRevisionCheckpoint, awaitingProposal=false, forceRestart=false) {
    const issues = checkpoint.proposalReview?.observations.filter(item=>item.assessment==="issue");
    if(!forceRestart && canReplanWrittenChapters(checkpoint))return {action:"short-fiction__revise_short_fiction",workId:work.id,stage:"replan_staged",
      parameters:{replanOperationId:checkpoint.operationId},checkpointPath,operationId:checkpoint.operationId,issues,
      completedChapterNumbers:checkpoint.progress!.completed,reason:"Review the saved completed chapters as a candidate and replan the outstanding correction from that edition."};
    if (issues?.length && checkpoint.request) return {
      action:"short-fiction__revise_short_fiction", workId:work.id,operationId:checkpoint.operationId, stage:"plan",
      parameters:{instruction:checkpoint.request.direction, restartPendingRevision:true,
        chapterNumbers:checkpoint.request.revisionChapterNumbers, chapterCount:checkpoint.request.chapterCount,
        charsPerChapter:checkpoint.request.charsPerChapter, maxChapterLength:checkpoint.request.maxChapterLength},
      checkpointPath, issues, reason:"Replace the rejected proposal. Recheck its cited conflicts against the author request and original text.",
    };
    return {
      action: "short-fiction__revise_short_fiction",
      parameters: checkpoint.operationId ? { resumeOperationId: checkpoint.operationId } : undefined,
      workId: work.id, checkpointPath,
      stage: checkpoint.finalization ? "finalize" : awaitingProposal ? "review_plan" : "write",
      completedChapterNumbers: (checkpoint.finalization ? checkpoint.progress?.plan.chapters.map(chapter => chapter.number) : checkpoint.progress?.completed) ?? [],
      pendingChapterNumbers: checkpoint.finalization ? [] : checkpoint.progress?.plan.chapters.map(chapter => chapter.number)
        .filter(number => !checkpoint.progress?.completed.includes(number)) ?? [],
      reason: checkpoint.finalization
        ? "Resume this operation by ID to finish validating and reviewing the saved manuscript. Its writing is already complete."
        : awaitingProposal ? "Resume this operation to check the saved proposal before writing any further chapters."
        : "Continue the saved revision by its operation ID. To replace its instructions or scope, start an explicit new revision with restartPendingRevision=true; the previous checkpoint will be archived.",
    };
  }
  if (recoveringId) {
    if (options.direction.trim() || options.restartPendingRevision || [options.chapterCount, options.charsPerChapter,
      options.maxChapterLength, options.minChapterLength, options.minChapterLengthRatio,
      options.openingHookChars, options.revisionChapterNumbers].some(value => value !== undefined)) {
      throw Object.assign(new Error("A revision resume accepts only its operation ID, not new instructions or constraints."), { code: "SHORT_REVISION_RESUME_CONFLICT" });
    }
    if (!saved?.request || saved.operationId !== recoveringId) {
      throw Object.assign(new Error("The requested revision operation is not the pending operation for this Work."), { code: "SHORT_REVISION_NOT_FOUND" });
    }
    if(replan && !canReplanWrittenChapters(saved))throw Object.assign(new Error("A staged replan needs completed fixed-layout chapters and a rejected proposal."),{code:"SHORT_STAGED_REPLAN_NOT_AVAILABLE"});
    const finalization = saved.finalization;
    if (!ownsShortRevisionSource(saved,sourceHash)) {
      throw Object.assign(new Error("The manuscript or outline changed after this revision began. Start an explicit new revision from the current source."), { code: "SHORT_REVISION_SOURCE_CHANGED" });
    }
    if (finalization) {
      // Completing review must not rewrite chapters or reset the change baseline.
      draft = ShortFictionBatchDraftSchema.parse(finalization.baseline.draft);
      outlineMarkdown = finalization.baseline.outlineMarkdown;
      sourceHash = shortInputHash({ draft, outlineMarkdown });
    }
    // Persist only creative inputs. Runtime contexts can contain credentials and are never serialized.
    options = { ...options, ...saved.request };
    review = saved.review ?? "";
  } else if (!options.direction.trim()) {
    throw Object.assign(new Error("Supply a new revision instruction or the pending operation ID."), { code: "SHORT_REVISION_REQUEST_REQUIRED" });
  }
  let rejectedProposal: ShortFictionDraftInput["rejectedProposal"];
  if (options.restartPendingRevision && saved?.sourceHash===sourceHash && saved.authorRequest===scopeAuthorRequest && saved.proposalReview && saved.progress) {
    const issues=saved.proposalReview.observations.filter(item=>item.assessment==="issue");
    if (issues.length) rejectedProposal={plan:saved.progress.plan,issues};
  }
  const chapterCount=options.chapterCount===undefined?draft.chapters.length:positiveInteger(options.chapterCount,draft.chapters.length,"chapterCount");
  if(authorScope&&!authorScope.wholeManuscript){
    const allowed=[...new Set([...authorScope.chapterNumbers,...(authorScope.chapterTitleNumbers??[])])];
    const requested=options.revisionChapterNumbers??allowed;
    if(chapterCount!==draft.chapters.length||requested.some(number=>!allowed.includes(number)))throw Object.assign(new Error('The requested chapters exceed the original author permission. Review findings do not expand revision scope.'),{
      code:'SHORT_REVISION_OUT_OF_SCOPE',allowedChapterNumbers:allowed,
    });
    options={...options,revisionChapterNumbers:requested};
  }
  if(options.revisionChapterNumbers&&chapterCount!==draft.chapters.length)throw Object.assign(new Error("A chapter-count change requires whole-manuscript scope; describe which source chapters to retain in the instruction."),{code:"SHORT_REVISION_SCOPE_CONFLICT"});
  const revisionOptions: ShortFictionRunOptions = {...options,revisionRequest:scopeAuthorRequest ?? options.direction,language,chapterCount,
    title:state?.target?.title??draft.storyTitle,minChapterLength:options.minChapterLength??state?.target?.minChapterLength,openingHookChars:options.openingHookChars??state?.target?.openingHookChars,
    charsPerChapter:options.charsPerChapter ?? (options.maxChapterLength!==undefined?Math.min(state?.target?.charsPerChapter??options.maxChapterLength,options.maxChapterLength):state?.target?.charsPerChapter),
    minChapterLengthRatio:options.minChapterLengthRatio??createBuiltInWorkProfileRegistry(options.projectRoot).require(work.profileId).production.minChapterLengthRatio,
    maxChapterLength:options.maxChapterLength ?? state?.target?.maxChapterLength,cover:false};
  const minimum = shortDraftMinimum(revisionOptions);
  const chapterNumbers=options.revisionChapterNumbers;
  if(chapterNumbers?.some(number=>!Number.isInteger(number)||number<1||number>draft.chapters.length)) throw new Error("Invalid revision chapter scope");
  const inputHash=createHash("sha256").update(JSON.stringify({revisionPlanVersion:10,draft,outlineMarkdown,review,direction:options.direction,target:revisionOptions.charsPerChapter,chapterCount,chapterNumbers,minimum})).digest("hex");
  const reuse = saved && !replan && !options.restartPendingRevision && (recoveringId || saved.inputHash === inputHash);
  if (saved && !reuse && !replan && !options.restartPendingRevision) {
    throw Object.assign(new Error("A revision is already pending. Resume it by ID or explicitly replace it; changed retry wording does not discard its progress."), {
      code: "SHORT_REVISION_PENDING", recovery: recovery(saved),
    });
  }
  let stagedSource=reuse?saved.stagedSource:undefined;
  if(replan){
    try{stagedSource=await stageCompletedChapters(options.projectRoot,work.id,saved!,draft,outlineMarkdown);}
    catch(error){
      if(error instanceof Error && "code" in error && error.code==="SHORT_STAGED_REPLAN_NO_CHANGES")throw Object.assign(error,{recovery:recovery(saved!,false,true)});
      throw error;
    }
  }
  const workingDraft=stagedSource?await readStagedDraft(options.projectRoot,work.id,stagedSource):draft;
  let resume: ShortRevisionProgress | undefined;
  if (reuse && saved.progress) {
    const plan = Value.Parse(ShortRevisionPlanSchema, saved.progress.plan);
    if (!saved.finalization && saved.chapterDecisionFormat === undefined) {
      const ambiguous = plan.chapters.filter(chapter => chapter.instruction?.trim() === 'null').map(chapter => chapter.number);
      if (ambiguous.length) throw Object.assign(new Error('This earlier plan stored a quoted null as an instruction. Start a new revision with the original scope to replace the ambiguous decisions.'), {
        code: 'SHORT_REVISION_PLAN_AMBIGUOUS', operationId: saved.operationId, chapterNumbers: ambiguous,
        recovery: {action:'short-fiction__revise_short_fiction', workId:work.id,
          parameters: {instruction:options.direction,restartPendingRevision:true,chapterNumbers:options.revisionChapterNumbers,
            chapterCount:options.chapterCount,charsPerChapter:options.charsPerChapter,maxChapterLength:options.maxChapterLength}},
      });
    }
    const checkpointDraft = ShortFictionBatchDraftSchema.parse(saved.progress.draft);
    const completed: unknown = saved.progress.completed;
    if (!Array.isArray(completed) || completed.some(number => !Number.isInteger(number) || !plan.chapters.some(chapter => chapter.number === number))) throw new Error("Invalid short revision checkpoint");
    resume = { plan, draft: checkpointDraft, completed: completed as number[] };
  }
  const reviewed = state?.stages.review;
  const edition = reviewed?.reviewedArtifact;
  const reviewIsCurrent = reviewed?.status==="completed" && edition &&
    work.artifacts.some(a=>a.id===edition.artifactId && a.currentRevisionId===edition.revisionId) &&
    reviewed.inputHash===shortInputHash({draft,outline:outlineMarkdown,intent:state!.intent});
  const editableParts = new Set((chapterNumbers??draft.chapters.map(c=>c.number)).map(n=>`manuscript-chapter-${n}`));
  if(authorScope?.opening || (!authorScope && !chapterNumbers))editableParts.add("manuscript-opening");
  if(authorScope?.storyTitle)editableParts.add("manuscript-title");
  const citesEditablePart=(item:Observation)=>item.sourceRefs?.some(ref=>editableParts.has(ref.sourceId));
  const currentIssues=reviewIsCurrent?reviewed.observations.filter(item=>{
    if(item.assessment!=="issue" || !citesEditablePart(item))return false;
    const passages=item.sourceRefs!.filter(ref=>ref.sourceId.startsWith("manuscript-"));
    return !!item.reviewQuestion || new Set(passages.map(ref=>JSON.stringify([ref.sourceId,ref.quote]))).size>1;
  }):[];
  const priorQuestions=reuse || replan ? saved!.reviewQuestions : undefined;
  // A rewrite may invalidate a previously compatible answer about the edited scene.
  // Unlocated evidence gaps still matter when the whole manuscript is under review.
  const wholeReview=draft.chapters.every(ch=>editableParts.has(`manuscript-chapter-${ch.number}`));
  const reviewQuestions=priorQuestions ?? (reviewIsCurrent?reviewed.observations.flatMap(item=>
    item.reviewQuestion && (citesEditablePart(item) || (wholeReview && item.assessment==="unavailable"))?[item.reviewQuestion]:[]):[]);
  let checkpoint: ShortRevisionCheckpoint = {
    chapterDecisionFormat: 2,
    operationId: reuse && saved.operationId ? saved.operationId : randomUUID(), inputHash, sourceHash, review,
    authorScope,authorRequest:scopeAuthorRequest,authorSource:authorSourceRef,
    request: {
      direction: revisionOptions.direction, chapterCount, charsPerChapter: revisionOptions.charsPerChapter,
      minChapterLength: minimum.minChapterLength, maxChapterLength: minimum.maxChapterLength,
      openingHookChars: minimum.openingHookChars, revisionChapterNumbers: chapterNumbers,
    },
    progress: resume,
    proposalReview: reuse ? saved.proposalReview : undefined,
    proposalReviewKey: reuse ? saved.proposalReviewKey : undefined,
    rejectedProposal: reuse ? saved.rejectedProposal : rejectedProposal,
    stagedSource,stagedReview:reuse?saved.stagedReview:undefined,
    ...(reviewQuestions.length?{reviewQuestions}:{}),
    sourceReads: reuse && saved.sourceReads!==undefined ? restoreRepairReads(saved.sourceReads,workingDraft.chapters,workingDraft.openingHook) : undefined,
    finalization: reuse ? saved.finalization : undefined,
  };
  await commitAtomicFileSet({ rootDir: options.projectRoot, writes: [
    ...(savedText && (options.restartPendingRevision || replan) ? [{relativePath:join(".inkos", "short-revisions", "archive", `${randomUUID()}.json`), content:savedText}] : []),
    textWrite(checkpointPath, JSON.stringify(checkpoint, null, 2)),
  ] });
  const saveCheckpoint = () => commitAtomicFileSet({rootDir:options.projectRoot,
    writes:[textWrite(checkpointPath,JSON.stringify(checkpoint,null,2))]});
  if(stagedSource && !checkpoint.finalization && (!checkpoint.stagedReview || checkpoint.stagedReview.observations.some(i=>i.assessment==="unavailable"))){
    try{
      const reviewer=new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
      const reference=await shortOutlineReference(options.projectRoot,work.id,options.reference,'short-fiction-review');
      const stagedReview=await reviewer.reviewDraft({draft:workingDraft,reference,reviewQuestions:checkpoint.reviewQuestions,title:workingDraft.storyTitle,language,chapterCount,minChapterLength:minimum.minChapterLength,maxChapterLength:minimum.maxChapterLength,
        charsPerChapter:revisionOptions.charsPerChapter??(language==="en"?SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER:SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER),outlineMarkdown,direction:scopeAuthorRequest!,revisionRequest:scopeAuthorRequest!,reviewScope:scopeAuthorRequest!,
        comparison:{scope:"episode_start",before:stagedSource.before,after:stagedSource.after,draft}});
      checkpoint={...checkpoint,stagedReview};
      await saveCheckpoint();
      recordExecutionEvidence("short-staged-manuscript-reviewed",{workId:work.id,operationId:checkpoint.operationId,stagedSource,observations:stagedReview.observations});
      if(stagedReview.observations.some(i=>i.assessment==="unavailable"))throw Object.assign(new Error("The staged manuscript review lacks required evidence."),{code:"SHORT_STAGED_REVIEW_INCOMPLETE"});
    }catch(error){
      if(!(error instanceof Error))throw error;
      throw Object.assign(error,{recovery:{...recovery(checkpoint),stage:"review_staged",source:stagedSource.after}});
    }
  }
  const issuesForPlan=stagedSource?checkpoint.stagedReview!.observations.filter(i=>i.assessment==="issue"):currentIssues;
  if(stagedSource)review=renderShortFictionReview(checkpoint.stagedReview!,language,"draft");
  const needsProposalReview = issuesForPlan.length>0;
  if((checkpoint.rejectedProposal || stagedSource) && needsProposalReview && !resume && !checkpoint.finalization){
    const reader=new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
    const reads=checkpoint.sourceReads??[];
    const batchSize=4;
    for(let i=reads.reduce((n,batch)=>n+batch.chapterNumbers.length,0);i<workingDraft.chapters.length;i+=batchSize){
      const chapters=workingDraft.chapters.slice(i,i+batchSize);
      const completedBatches=reads.length;
      try{
        const facts=await reader.readRepairEvidence(scopeAuthorRequest??options.direction,chapters,i===0?workingDraft.openingHook:undefined);
        reads.push({chapterNumbers:chapters.map(c=>c.number),model:options.runtimes.draftReview.model,facts});
        checkpoint={...checkpoint,sourceReads:reads};
        await saveCheckpoint();
        recordExecutionEvidence("short-repair-sources-read",{workId:work.id,source:stagedSource?.after??edition,
          operationId:checkpoint.operationId,chapterNumbers:chapters.map(c=>c.number),facts});
      }catch(error){
        if(!(error instanceof Error))throw error;
        throw Object.assign(error,{recovery:{...recovery(checkpoint),stage:"read_evidence",completedSourceBatches:completedBatches,
          reason:"Resume this revision to read the remaining source passages before planning."}});
      }
    }
  }
  let awaitingProposal=false;
  const reviewedStaged=stagedSource && !issuesForPlan.length ? {draft:workingDraft,outlineMarkdown} : undefined;
  const revised = checkpoint.finalization?.result ?? reviewedStaged ?? await new ShortFictionWriterAgent(options.runtimes.writer,options.runtimes.planner).reviseDraft({
    direction:authorScope?JSON.stringify({authorRequest:scopeAuthorRequest,revisionInstruction:options.direction,permission:authorScope}):options.direction,language,chapterCount,
    charsPerChapter: revisionOptions.charsPerChapter ?? (language==="en"?SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER:SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER),
    minChapterLength:minimum.minChapterLength,maxChapterLength:minimum.maxChapterLength,openingHookChars:minimum.openingHookChars,draft:workingDraft,chapterNumbers,authorScope,authorSource,
    outlineMarkdown,review,resume,permissionReader:options.runtimes.draftReview,currentFindings:issuesForPlan,rejectedProposal:checkpoint.rejectedProposal,sourceFacts:checkpoint.sourceReads?.flatMap(batch=>batch.facts),
    beforeChapterWrites: needsProposalReview ? async ({plan,completed,draft:partial}) => {
      awaitingProposal=true;
      const request=scopeAuthorRequest ?? options.direction;
      const proposedEdits=plan.openingInstruction ? {...plan,openingHook:undefined} : plan;
      const key=shortInputHash({version:1,request,sourceHash,plan:proposedEdits,sourceEdition:stagedSource?.after,issues:issuesForPlan,model:options.runtimes.draftReview.model});
      let assessment = key===checkpoint.proposalReviewKey ? checkpoint.proposalReview : undefined;
      if (!assessment || (!assessment.observations.some(item=>item.assessment==="issue") && assessment.observations.some(item=>item.assessment==="unavailable"))) {
        const reader = new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
        assessment = await reader.reviewRevisionPlan({request,draft:workingDraft,outline:outlineMarkdown,plan,issues:issuesForPlan,written:partial.chapters.filter(c=>completed.includes(c.number))});
        checkpoint = {...checkpoint,proposalReview:assessment,proposalReviewKey:key};
        await saveCheckpoint();
        recordExecutionEvidence("short-revision-proposal-reviewed", {workId:work.id,operationId:checkpoint.operationId,
          source:stagedSource?.after??edition,proposalReview:assessment});
      }
      const issues=assessment.observations.filter(item=>item.assessment==="issue");
      if (issues.length) throw Object.assign(new Error("Replan before writing. The proposal conflicts with the author request and cited manuscript."), {
        code:"SHORT_REVISION_PLAN_UNRESOLVED", issues,
      });
      if (assessment.observations.some(item=>item.assessment==="unavailable")) throw Object.assign(
        new Error("The proposal review could not assess the requested correction against its sources."),{code:"SHORT_PROPOSAL_REVIEW_INCOMPLETE"});
      awaitingProposal=false;
      if(stagedSource)return "reviewed_staged_edition";
    } : undefined,
    onRevisionProgress:async(progress)=>{
      checkpoint = { ...checkpoint, progress };
      await saveCheckpoint();
      options.onProgress?.(`Short revision progress: ${progress.completed.length}/${progress.plan.chapters.length} chapters`);
    },
  }).catch(error => {
    const failure = error instanceof Error ? error : new Error(String(error));
    if ("code" in failure && failure.code==="ARTIFACT_EDIT_OPERATION_BOUNDARY" && checkpoint.progress?.plan.chapters.some(c=>c.bodyLines)) {
      const bounds="recovery" in failure ? failure.recovery : undefined;
      const request=checkpoint.request!;
      const chapter=checkpoint.progress.plan.chapters.find(c=>!checkpoint.progress!.completed.includes(c.number))!;
      const instruction=request.direction+"\n"+JSON.stringify({failedOperation:{chapter:chapter.number,
        attemptedBodyLines:chapter.bodyLines,authority:"original_author_request",bounds}});
      throw Object.assign(failure,{recovery:{action:"short-fiction__revise_short_fiction",stage:"plan",workId:work.id,
        checkpointPath,operationId:checkpoint.operationId,completedChapterNumbers:checkpoint.progress.completed,bounds,
        parameters:{instruction,restartPendingRevision:true,chapterNumbers:request.revisionChapterNumbers,
          chapterCount:request.chapterCount,charsPerChapter:request.charsPerChapter,maxChapterLength:request.maxChapterLength},
        reason:"A requested source line has no author-permitted text. Replan against the allowed passages before writing."}});
    }
    throw Object.assign(failure, { recovery: recovery(checkpoint,awaitingProposal) });
  });
  if(authorScope)assertShortAuthorScope(authorScope,draft,revised.draft,outlineMarkdown,revised.outlineMarkdown);
  if(revised.draft.storyTitle!==draft.storyTitle&&!authorScope?.storyTitle)throw Object.assign(new Error('Changing the book title requires original author permission.'),{code:'SHORT_REVISION_OUT_OF_SCOPE',changedParts:['title']});
  const outlineWrite = revised.outlineMarkdown===outlineMarkdown?undefined:textWrite(join(base, "outline", "v001.md"), revised.outlineMarkdown);
  checkpoint = { ...checkpoint, finalization: {
    baseline: { draft, outlineMarkdown },
    result: { draft: revised.draft, outlineMarkdown: outlineWrite?String(outlineWrite.content):outlineMarkdown },
  } };
  await commitAtomicFileSet({rootDir:options.projectRoot,writes:[
    ...(outlineWrite?[outlineWrite]:[]),
    textWrite(join(base,"drafts","v001","draft.json"),JSON.stringify(revised.draft,null,2)),
    textWrite(checkpointPath, JSON.stringify(checkpoint, null, 2)),
  ]});
  try {
    const result=await produceShort({...revisionOptions,reviewQuestions:checkpoint.reviewQuestions,title:revised.draft.storyTitle},options.projectRoot,options.storyId,revised.draft,'review',authorSourceRef);
    if (result.stageStatus === 'failed') throw result.failure;
    const committedDraft=ShortFictionBatchDraftSchema.parse(JSON.parse(await readFile(safeChildPath(options.projectRoot,join(base,"final","short-story.json")),"utf8")));
    const beforeChapters=new Map(draft.chapters.map(chapter=>[chapter.number,chapter]));
    const afterChapters=new Map(committedDraft.chapters.map(chapter=>[chapter.number,chapter]));
    const changedChapterNumbers=[...new Set([...beforeChapters.keys(),...afterChapters.keys()])].filter(number=>{
      const before=beforeChapters.get(number),after=afterChapters.get(number);
      return before?.title!==after?.title||before?.content!==after?.content;
    }).sort((a,b)=>a-b);
    const revisionChanges={chapterNumbers:changedChapterNumbers,
      openingChanged:(draft.openingHook??"")!==(committedDraft.openingHook??""),
      titleChanged:draft.storyTitle!==committedDraft.storyTitle,
      outlineChanged:outlineMarkdown!==await readFile(safeChildPath(options.projectRoot,join(base,"outline","v001.md")),"utf8"),
    };
    await rm(safeChildPath(options.projectRoot,checkpointPath),{force:true});
    return {storyId:result.storyId,delivery:result.delivery,reviewedArtifact:result.reviewedArtifact,observations:result.observations,revisionChanges,
      outlinePath:projectPath(join(base,'outline','v001.md')),draftReviewPath:projectPath(join(base,'reviews','draft-v001.md')),
      finalMarkdownPath:projectPath(join(base,'final','full.md')),finalJsonPath:projectPath(join(base,'final','short-story.json'))};
  }
  catch(error) {
    const resume = recovery(checkpoint);
    try {
      await syncWorkSourceArtifacts({projectRoot:options.projectRoot,workId:options.storyId,accept:false});
    } catch (syncError) {
      throw Object.assign(new AggregateError([error, syncError], "Could not register the partial revision after finalization failed.", {cause:error}), {
        code: "SHORT_REVISION_SYNC_FAILED", recovery: resume,
      });
    }
    throw Object.assign(error instanceof Error ? error : new Error(String(error), {cause:error}), {recovery: resume});
  }
}

function renderShortFictionReview(
  review: ShortFictionDraftReview,
  language: ShortFictionLanguage,
  kind: 'draft' | 'package' = 'draft',
): string {
  const observations = review.observations.length > 0
    ? review.observations.flatMap((observation) => [
        `### ${observation.reviewQuestion ?? observation.code}`,
        observation.summary,
        ...(observation.evidence.length > 0
          ? [
              "",
              language === "en" ? "Evidence:" : "证据：",
              ...observation.evidence.map((item) => `- ${item}`),
            ]
          : []),
        ...(observation.sourceRefs?.length ? ["",language==='en'?'Sources:':'来源：',
          ...observation.sourceRefs.map(source=>`${source.sourceId}\n\n> ${source.quote.replace(/\n/g,'\n> ')}`)] : []),
        "",
      ])
    : [language === "en" ? "No evidence-backed observations." : "没有有证据的审稿观察。"];
  return [
    kind==='package' ? (language==='en'?'# Sales package review':'# 销售包装审查') : (language === "en" ? "# Draft review" : "# 成稿审查"),
    "",
    review.summary,
    "",
    language === "en" ? "## Observations" : "## 审稿观察",
    "",
    ...observations,
  ].join("\n").trim();
}

function buildShortRunResult(
  storyId: string,
  baseDir: string,
  observations: ReadonlyArray<Observation>,
  coverArtifacts: {
    readonly coverImagePath?: string;
    readonly coverError?: string;
    readonly packageError?: string;
    readonly stageResults?: ShortProductionState["stages"];
    readonly delivery?: ShortProductionState['delivery'];
  },
): ShortFictionRunResult {
  return {
    storyId,
    stageResults: coverArtifacts.stageResults,
    ...(coverArtifacts.stageResults?.review?.status==='completed'
      &&coverArtifacts.stageResults.review.inputHash===coverArtifacts.delivery?.inputHash
      ?{reviewedArtifact:coverArtifacts.stageResults.review.reviewedArtifact}:{}),
    delivery:coverArtifacts.delivery,
    observations,
    outlinePath: projectPath(join(baseDir, "outline", "v001.md")),
    draftReviewPath: projectPath(join(baseDir, "reviews", "draft-v001.md")),
    finalMarkdownPath: projectPath(join(baseDir, "final", "full.md")),
    finalJsonPath: projectPath(join(baseDir, "final", "short-story.json")),
    salesPackagePath: projectPath(join(baseDir, "final", "sales-package.md")),
    coverPromptPath: projectPath(join(baseDir, "final", "cover-prompt.md")),
    coverImagePath: coverArtifacts.coverImagePath,
    coverError: coverArtifacts.coverError,
    packageError: coverArtifacts.packageError,
  };
}

async function projectFileExists(root: string, path: string): Promise<boolean> {
  try {
    await access(safeChildPath(root, path));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function tryReadProjectText(root: string, path: string): Promise<string | undefined> {
  try {
    return await readFile(safeChildPath(root, path), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function tryReadShortFictionDraft(
  root: string,
  path: string,
): Promise<ShortFictionBatchDraft | undefined> {
  const raw = await tryReadProjectText(root, path);
  if (!raw) return undefined;
  return ShortFictionBatchDraftSchema.parse(JSON.parse(raw));
}

export async function generateShortFictionCover(
  options: ShortFictionCoverOptions,
): Promise<ShortFictionCoverResult> {
  options.signal?.throwIfAborted();
  const title = options.title.trim();
  if (!title) {
    throw new Error("title is required for cover generation.");
  }

  const requestedDir = options.outputDir ? projectPath(isAbsolute(options.outputDir) ? relative(options.projectRoot, options.outputDir) : options.outputDir).replace(/\/+$/u, "") : undefined;
  const canonical = requestedDir?.match(/^works\/([^/]+)(?:\/(source(?:\/final)?))?$/u);
  if (requestedDir?.startsWith("works/") && !canonical) throw Object.assign(new Error("Cover output must be a Work source or source/final directory"), {code:"COVER_OUTPUT_INVALID"});
  const requestedWorkId = canonical?.[1] ?? (requestedDir ? safeSegment(basename(requestedDir)) : undefined);
  if (options.workId && requestedWorkId && options.workId !== requestedWorkId) throw Object.assign(new Error("Cover output must target the active Work"), {code:"COVER_WORK_MISMATCH"});
  const workId = options.workId ?? requestedWorkId ?? `cover-${safeSegment(slugify(title))}`;
  if ([".",".."].includes(workId) || /[\\/]/u.test(workId)) throw Object.assign(new Error("Invalid cover Work ID"), {code:"COVER_OUTPUT_INVALID"});
  await ensureVisualWork(options.projectRoot, workId, title, options.language ?? "zh");
  const work=await loadWorkManifest(options.projectRoot,workId);
  const packageArtifact=work.artifacts.find(artifact=>artifact.revisions.some(revision=>revision.id===artifact.currentRevisionId&&revision.path==='source/final/sales-package.json'));
  let persistedPackage:ShortFictionSalesPackage|undefined;
  let coverPackageSource: ShortFictionCoverResult['coverPackageSource'];
  if(packageArtifact){
    const {bytes,revision}=await readArtifactRevision({projectRoot:options.projectRoot,workId,artifactId:packageArtifact.id,revisionId:packageArtifact.currentRevisionId!});
    coverPackageSource={artifactId:packageArtifact.id,revisionId:revision.id};
    const document:unknown=JSON.parse(bytes.toString('utf8'));
    if(!Value.Check(ShortPackageToolSchema,document))throw Object.assign(new Error('The current sales package is invalid'),{code:'COVER_PACKAGE_INVALID'});
    persistedPackage={...document,rawContent:''};
  }
  const sourceDir=canonical?.[2]??(persistedPackage?'source/final':'source');
  const outputDir = join("works", workId, sourceDir);
  let previousRequest: string | undefined;
  const previousPrompt = work.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === `${sourceDir}/cover-prompt.md`));
  if (!persistedPackage && previousPrompt) {
    const {bytes} = await readArtifactRevision({projectRoot: options.projectRoot, workId, artifactId: previousPrompt.id});
    previousRequest = bytes.toString('utf8');
  }
  const storySources: CoverStorySource[] = [];
  const selectedExcerpts = [];
  let selections=options.storyExcerpts;
  if(selections===undefined && !options.newComposition){
    selections = await recordedPassageSelections(options.projectRoot, work, sourceDir);
  }
  if (options.requiredStorySourceQuote && !selections?.length) {
    const sourcePath = persistedPackage ? "source/final/full.md" : "source/source-material.md";
    const source = work.artifacts.find(artifact => artifact.revisions.some(revision =>
      revision.id === artifact.currentRevisionId && revision.path === sourcePath));
    const recovery = source
      ? {action: "workspace__read", parameters: {workId, artifactId: source.id, revisionId: source.currentRevisionId},
         reason: "Select the exact lines establishing the requested image details and supply their addresses as storyExcerpts."}
      : {action: "workspace__inspect_work", parameters: {workId}, reason: "Select a registered text source for the requested drawing."};
    throw Object.assign(new Error("The author requested registered passages for this drawing."), {
      code: "COVER_STORY_SOURCE_REQUIRED", authorQuote: options.requiredStorySourceQuote, recovery,
    });
  }
  for (const selection of selections ?? []) {
    const passage = await readCoverPassage(options.projectRoot, workId, selection, "current");
    selectedExcerpts.push(passage.reference);
    storySources.push({ ...passage.reference, content: passage.content });
  }
  const sourceMaterial = work.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === 'source/source-material.md'));
  // A packaged Work already describes its current story. Its imported source
  // material may instead contain examples or parent stories used during writing.
  if (sourceMaterial && !persistedPackage && !selectedExcerpts.length) {
    const {bytes, revision} = await readArtifactRevision({projectRoot: options.projectRoot, workId, artifactId: sourceMaterial.id});
    storySources.push({artifactId: sourceMaterial.id, revisionId: revision.id, checksum: revision.checksum, content: bytes.toString('utf8')});
  }
  const persistedContext = persistedPackage ?? (previousRequest ? coverContextFromRequest(previousRequest, storySources) : undefined);
  const direction = options.coverPrompt?.trim();
  const replacesBrief = options.visualBriefMode === "replace";
  if (replacesBrief && !direction) throw Object.assign(new Error("A replacement visual brief requires a new drawing direction."), {
    code: "COVER_REPLACEMENT_BRIEF_REQUIRED",
  });
  const salesPackage: ShortFictionSalesPackage = {
    title,
    intro: options.intro?.trim() ?? persistedContext?.intro ?? "",
    sellingPoints: normalizeSellingPoints(options.sellingPoints ?? persistedContext?.sellingPoints),
    coverPrompt: replacesBrief ? direction! : persistedPackage?.coverPrompt ?? direction ?? persistedContext?.coverPrompt ?? "",
    rawContent: "",
  };
  const promptPath = join(outputDir, "cover-prompt.md");
  const authorRequest = currentExecutionAuthorRequest() ?? options.authorRequest ?? options.coverPrompt;
  const drawingDirection = persistedPackage && !replacesBrief ? direction : undefined;
  const styleReferences = await Promise.all((options.styleReferences ?? []).map(async source => {
    const {bytes, revision} = await readArtifactRevision({projectRoot: options.projectRoot, ...source});
    return {source: {...source, checksum: revision.checksum}, image: parseImageReference(bytes)};
  }));
  const selectedScene = Boolean(persistedPackage && replacesBrief && selectedExcerpts.length);
  const imagePrompt = await buildCoverImagePrompt(options.projectRoot, salesPackage, options.language, options.includeTitle, authorRequest,
    storySources, drawingDirection, styleReferences.map(reference => reference.source), selectedScene,options.drawingMethod);

  const artifact = await generateCoverImageArtifact({
    root: options.projectRoot,
    workId,
    outputDir,
    coverPrompt: sourceDir === "source/final" && persistedPackage ? persistedPackage.coverPrompt : imagePrompt,
    prompt: imagePrompt,
    coverBaseUrl: options.coverBaseUrl,
    coverEndpoint: options.coverEndpoint,
    coverModel: options.coverModel,
    coverSize: options.coverSize,
    newComposition: options.newComposition,
    styleReferences: styleReferences.map(reference => reference.image),
    coverApiKeyEnv: options.coverApiKeyEnv,
    signal: options.signal,
  });

  return {
    title,
    workId,
    outputDir: projectPath(outputDir),
    coverPromptPath: projectPath(promptPath),
    coverImagePath: artifact.coverImagePath,
    ...(selectedExcerpts.length?{storyExcerpts:selectedExcerpts}:{}),
    ...(coverPackageSource ? {coverPackageSource} : {}),
  };
}

async function writeDraftArtifacts(
  root: string,
  baseDir: string,
  version: string,
  draft: ShortFictionBatchDraft,
  language: ShortFictionLanguage = "zh",
): Promise<void> {
  const draftDir = join(baseDir, "drafts", version);
  const completedChapters = draft.chapters.filter((chapter) => chapter.title.trim() && chapter.content.trim());
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(draftDir, "full.md"), renderShortFictionDraftMarkdown(draft, language)),
      textWrite(join(draftDir, "draft.json"), JSON.stringify(draft, null, 2)),
      ...completedChapters.map((chapter) => textWrite(
        join(draftDir, "chapters", `${String(chapter.number).padStart(4, "0")}.md`),
        [
      `# ${formatShortFictionChapterHeading(chapter.number, chapter.title, language)}`,
      "",
      chapter.content,
        ].join("\n"),
      )),
    ],
    deletes:await obsoleteChapterFiles(root,join(draftDir,"chapters"),completedChapters),
  });
}

async function writeFinalArtifacts(
  root: string,
  baseDir: string,
  draft: ShortFictionBatchDraft,
  language: ShortFictionLanguage = "zh",
  previousTitle?: string,
): Promise<void> {
  const finalDir = join(baseDir, "final");
  const markdown = renderShortFictionDraftMarkdown(draft, language);
  const namedPath=shortTitlePath(draft.storyTitle);
  const previousPath=previousTitle?shortTitlePath(previousTitle):undefined;
  const relativeAlias=(path:string)=>join(baseDir,path.slice('source/'.length));
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(finalDir, "full.md"), markdown),
      ...(namedPath?[textWrite(relativeAlias(namedPath),markdown)]:[]),
      textWrite(join(finalDir, "short-story.json"), JSON.stringify(draft, null, 2)),
      ...draft.chapters.map((chapter) => textWrite(
        join(finalDir, "chapters", `${String(chapter.number).padStart(4, "0")}.md`),
        [
          `# ${formatShortFictionChapterHeading(chapter.number, chapter.title, language)}`,
          "",
          chapter.content,
        ].join("\n"),
      )),
    ],
    deletes:[...await obsoleteChapterFiles(root,join(finalDir,"chapters"),draft.chapters),
      ...(previousPath&&previousPath!==namedPath?[relativeAlias(previousPath)]:[])],
  });
}


function shortManuscriptPaths(draft: ShortFictionBatchDraft): string[] {
  return ["source/outline/v001.md", "source/final/full.md", "source/final/short-story.json",
    ...(shortTitlePath(draft.storyTitle)?[shortTitlePath(draft.storyTitle)!]:[]),
    ...draft.chapters.map(chapter => `source/final/chapters/${String(chapter.number).padStart(4, "0")}.md`),
  ];
}

async function obsoleteChapterFiles(root:string,directory:string,chapters:ReadonlyArray<{number:number}>):Promise<string[]>{
  const current=new Set(chapters.map(chapter=>`${String(chapter.number).padStart(4,"0")}.md`));
  let files:string[];
  try{files=await readdir(safeChildPath(root,directory));}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
  return files.filter(file=>/^\d+\.md$/.test(file)&&!current.has(file)).map(file=>join(directory,file));
}

async function writePackageArtifacts(
  root: string,
  workId: string,
  salesPackage: ShortFictionSalesPackage,
  language: ShortFictionLanguage,
  describedRegisteredCover: boolean,
): Promise<ShortFictionSalesPackage> {
  const path="source/final/sales-package.json";
  if(fieldScopeFor(workId,path)){
    await assertFieldBaselineCurrent(root,workId,path);
    const {title,intro,sellingPoints,coverPrompt}=salesPackage;
    const fields=projectArtifactFields(workId,path,{title,intro,sellingPoints,coverPrompt});
    if (fields.title !== title) throw Object.assign(new Error("The protected sales heading differs from the registered manuscript title."), {
      code: "SHORT_PACKAGE_TITLE_PROTECTED", salesTitle: fields.title, manuscriptTitle: title,
    });
    assertProposedFieldSources(workId,path,fields,describedRegisteredCover?["coverPrompt"]:[]);
    salesPackage=makeShortSalesPackage(fields);
  }
  const finalDir = join(shortWorkBaseDir(workId), "final");
  const packageMarkdown = renderShortFictionSalesPackage(salesPackage, language);
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(finalDir, "sales-package.json"), JSON.stringify(salesPackage, null, 2)),
      textWrite(join(finalDir, "sales-package.md"), packageMarkdown),
      textWrite(join(finalDir, "cover-prompt.md"), salesPackage.coverPrompt),
    ],
  });
  return salesPackage;
}

async function generateCoverArtifact(input: {
  readonly root: string;
  readonly workId: string;
  readonly baseDir: string;
  readonly salesPackage: ShortFictionSalesPackage;
  readonly authorRequest?: string;
  readonly language?: ShortFictionLanguage;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly coverImagePath: string }> {
  return generateCoverImageArtifact({
    ...input,
    outputDir: join(input.baseDir, "final"),
    coverPrompt: input.salesPackage.coverPrompt,
    prompt: await buildCoverImagePrompt(input.root, input.salesPackage, input.language, true, input.authorRequest),
  });
}

async function generateCoverImageArtifact(input: {
  readonly styleReferences?: ReadonlyArray<ImageReference>;
  readonly newComposition?: boolean;
  readonly root: string;
  readonly workId: string;
  readonly outputDir: string;
  readonly prompt: string;
  readonly coverPrompt: string;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly coverImagePath: string }> {
  const request = await resolveCoverGenerationRequest({
    root: input.root,
    coverBaseUrl: input.coverBaseUrl,
    coverEndpoint: input.coverEndpoint,
    coverModel: input.coverModel,
    coverApiKeyEnv: input.coverApiKeyEnv,
  });
  const size = input.coverSize || process.env.INKOS_COVER_SIZE || SHORT_FICTION_DEFAULT_COVER_SIZE;
  // The renderer consumes a picture request. Agent instructions about tool
  // selection, later inspection or hypothetical post-processing stay with the
  // orchestrator; they cannot be executed by an image generator.
  const prompt = input.prompt;
  const reference = input.newComposition ? undefined : await loadImageReference(input.root, join(input.outputDir, "cover.png"))
    ?? await loadImageReference(input.root, join(input.outputDir, "cover.jpg"));
  const { buffer, extension } = await generateImageFromPrompt(
    request,
    prompt,
    size,
    input.signal,
    reference,
    input.styleReferences,
  );
  const coverPath = join(input.outputDir, extension === "jpg" ? "cover.jpg" : "cover.png");
  await syncWorkSourceArtifacts({
    projectRoot: input.root, workId: input.workId, accept: true,
    writes: [
      textWrite(join(input.outputDir, "cover-prompt.md"), input.coverPrompt),
      textWrite(join(input.outputDir, "cover-request.md"), prompt),
      {relativePath: coverPath, content: buffer},
    ],
    deletes: [join(input.outputDir, extension === "jpg" ? "cover.png" : "cover.jpg")],
  });
  return { coverImagePath: projectPath(coverPath) };
}

/**
 * Generate one image from a free-text prompt via whichever image API the cover
 * config resolves to (gemini / images / responses). Shared by cover generation
 * and the interactive-world (Play) illustration feature so both go through the
 * same provider plumbing.
 */
export interface ImageReference {
  readonly buffer: Buffer;
  readonly mimeType: RasterMimeType;
}

/** Only saved image bytes inside this project may become a provider reference. */
export async function loadImageReference(root: string, path: string): Promise<ImageReference | undefined> {
  const canonicalRoot = await realpath(root);
  let canonicalPath: string;
  try { canonicalPath = await realpath(safeChildPath(root, path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const child = relative(canonicalRoot, canonicalPath);
  if (child === ".." || child.startsWith("../") || isAbsolute(child)) throw Object.assign(new Error("Image reference must remain inside the project."), {code:"IMAGE_REFERENCE_OUTSIDE_PROJECT"});
  return parseImageReference(await readFile(canonicalPath));
}

function parseImageReference(buffer: Buffer): ImageReference {
  const mimeType = rasterMimeType(buffer);
  if (!mimeType) throw Object.assign(new Error("A visual reference must contain PNG, JPEG or WebP image bytes."), {code:"IMAGE_REFERENCE_INVALID"});
  return {buffer, mimeType};
}

export async function generateImageFromPrompt(
  request: ShortFictionCoverRequest,
  prompt: string,
  size: string,
  signal?: AbortSignal,
  reference?: ImageReference,
  styleReferences: ReadonlyArray<ImageReference> = [],
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const trace = beginAgentModelCall();
  recordExecutionEvidence("model-call-started", { trace, model: request.model, modality: "image", prompt, size,
    ...(styleReferences.length ? {styleReferences:styleReferences.map(image => ({
      mimeType: image.mimeType, byteLength: image.buffer.length,
      checksum: "sha256:" + createHash("sha256").update(image.buffer).digest("hex"),
    }))} : {}),
    ...(reference ? {reference:{mimeType:reference.mimeType,byteLength:reference.buffer.length,checksum:`sha256:${createHash("sha256").update(reference.buffer).digest("hex")}`}} : {}),
  });
  try {
    const received = await generateImageFromPromptImpl({ ...request, trace }, prompt, size, signal, reference ? [reference, ...styleReferences] : styleReferences);
    const sourceFormat = rasterMimeType(received.buffer);
    if (!sourceFormat) throw Object.assign(new Error("The image provider returned an unsupported raster format."), {code:"IMAGE_PROVIDER_FORMAT_UNSUPPORTED"});
    let buffer = received.buffer;
    if (sourceFormat === "image/webp") {
      try {
        const {default: sharp} = await import("sharp");
        buffer = await sharp(buffer).png().toBuffer();
      } catch (cause) {
        throw Object.assign(new Error("The provider WebP could not be decoded into a delivery PNG.", {cause}), {code:"IMAGE_DECODE_FAILED"});
      }
    }
    const image = {buffer, extension: sourceFormat === "image/jpeg" ? "jpg" as const : "png" as const};
    recordExecutionEvidence("model-call-completed", { modelCallId: trace?.modelCallId, status: "done", modality: "image", sourceFormat, sourceChecksum: "sha256:"+createHash("sha256").update(received.buffer).digest("hex"), byteLength: image.buffer.length, checksum: `sha256:${createHash("sha256").update(image.buffer).digest("hex")}` });
    return image;
  } catch (error) {
    recordExecutionEvidence("model-call-completed", { modelCallId: trace?.modelCallId, status: "error", modality: "image", error: String(error) });
    throw error;
  }
}

function imageProviderHttpError(status: number, responseText: string) {
  return Object.assign(new Error(`Image generation failed: HTTP ${status} ${responseText}`), {
    code: status === 503 ? "IMAGE_PROVIDER_UNAVAILABLE" : "IMAGE_PROVIDER_HTTP_ERROR",
    status,
  });
}

async function generateImageFromPromptImpl(request: ShortFictionCoverRequest, prompt: string, size: string, signal: AbortSignal | undefined, references: ReadonlyArray<ImageReference>): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  if (request.api === "gemini") {
    const payload = await generateGeminiCover(request, prompt, signal, references);
    return { buffer: Buffer.from(payload.base64, "base64"), extension: payload.extension };
  }
  if (request.api === "images") {
    return generateImagesCover(request, prompt, size, signal, references);
  }
  if (request.api === "minimax") {
    if (reference) throw new Error("MiniMax cover generation currently accepts text prompts only.");
    return generateMiniMaxCover(request, prompt, size, signal);
  }

  const endpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/u, "")}/responses`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${request.apiKey}`,
      ...agentTrajectoryHeaders(request.endpoint ?? request.baseUrl, request.trace, 1, { effort: "disabled" }),
    },
    body: JSON.stringify({
      model: request.model,
      input: references.length ? [{role:"user",content:[{type:"input_text",text:prompt}, ...references.map(image => ({type:"input_image",image_url:`data:${image.mimeType};base64,${image.buffer.toString("base64")}`}))]}] : prompt,
      tools: [{ type: "image_generation", size }],
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw imageProviderHttpError(response.status,text);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`image generation returned non-JSON response: ${String(error)}`);
  }

  const imageBase64 = extractResponsesImageBase64(payload);
  if (!imageBase64) {
    throw new Error("image generation response did not include image_generation_call result.");
  }
  return { buffer: Buffer.from(imageBase64, "base64"), extension: "png" };
}

export interface ShortFictionCoverRequest {
  readonly api: CoverProviderPreset["api"];
  readonly trace?: AgentModelCallTrace;
  readonly baseUrl: string;
  readonly endpoint?: string;
  readonly model: string;
  readonly apiKey: string;
}

export async function resolveCoverGenerationRequest(input: {
  readonly root: string;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverApiKeyEnv?: string;
}): Promise<ShortFictionCoverRequest> {
  if (input.coverEndpoint || input.coverBaseUrl || process.env.INKOS_COVER_ENDPOINT || process.env.INKOS_COVER_BASE_URL) {
    const endpoint = resolveCoverEndpoint(input.coverEndpoint, input.coverBaseUrl);
    const baseUrl = input.coverBaseUrl || process.env.INKOS_COVER_BASE_URL || endpoint
      .replace(/\/responses\/?$/u, "")
      .replace(/\/images\/generations\/?$/u, "")
      .replace(/\/image_generation\/?$/u, "");
    const requestedModel = input.coverModel || process.env.INKOS_COVER_MODEL;
    const isMiniMax = /\/image_generation\/?$/u.test(endpoint);
    const preset = isMiniMax ? resolveCoverProviderPreset("minimax") : ["kkaiapi", "openai", "google"].map(resolveCoverProviderPreset)
      .find(provider => provider && normalizeCoverBaseUrl(baseUrl) === provider.baseUrl);
    return {
      api: isMiniMax ? "minimax" : endpoint.includes("/responses") ? "responses" : "images",
      baseUrl,
      endpoint,
      model: preset ? normalizeCoverModelReference(requestedModel, preset) : requestedModel || "gpt-image-2",
      apiKey: resolveCoverApiKey(input.coverApiKeyEnv || "INKOS_COVER_API_KEY"),
    };
  }

  const projectCover = await readProjectCoverConfig(input.root);
  if (!projectCover) {
    throw new Error("cover endpoint is required. Configure cover generation in Studio or set INKOS_COVER_BASE_URL.");
  }

  const preset = resolveCoverProviderPreset(projectCover.service);
  if (!preset) {
    throw new Error(`Unsupported cover service: ${projectCover.service}`);
  }
  const apiKey = await resolveProjectCoverApiKey(input.root, projectCover.service);
  if (!apiKey) {
    throw new Error(`Cover API key is required. Configure a cover key for ${preset.label}.`);
  }

  return {
    api: preset.api,
    baseUrl: projectCover.baseUrl || preset.baseUrl,
    model: normalizeCoverModelReference(input.coverModel, preset, projectCover.model),
    apiKey,
  };
}

async function readProjectCoverConfig(root: string): Promise<{
  readonly service: string;
  readonly model?: string;
  readonly baseUrl?: string;
} | undefined> {
  const parsed = ProjectConfigSchema.parse(JSON.parse(await readFile(join(root, "inkos.json"), "utf-8")));
  const cover = parsed.llm.cover;
  if (!cover) return undefined;
  const baseUrl = normalizeCoverBaseUrl(cover.baseUrl);
  return {
    service: cover.service,
    model: cover.model,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

async function resolveProjectCoverApiKey(root: string, service: string): Promise<string> {
  const secrets = await loadSecrets(root);
  return secrets.services[coverSecretKey(service)]?.apiKey
    || secrets.services[service]?.apiKey
    || process.env[`${service.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`]
    || "";
}

async function generateMiniMaxCover(
  request: ShortFictionCoverRequest,
  prompt: string,
  size: string,
  signal?: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const dimensions = /^(\d+)x(\d+)$/u.exec(size)?.slice(1).map(Number);
  if (!dimensions || dimensions.some(value => value < 512 || value > 2048 || value % 8 !== 0)) {
    throw new Error("MiniMax cover size must use dimensions from 512 to 2048, divisible by 8.");
  }
  const [width, height] = dimensions;
  const endpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/u, "")}/image_generation`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${request.apiKey}`,
      ...agentTrajectoryHeaders(endpoint, request.trace, 1, { effort: "disabled" }),
    },
    body: JSON.stringify({ model: request.model, prompt, width, height, n: 1, response_format: "url" }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`MiniMax cover generation failed: HTTP ${response.status} ${text}`);
  let payload: { data?: { image_urls?: unknown }; base_resp?: { status_code?: number; status_msg?: string } } | null;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`MiniMax cover generation returned non-JSON response: ${String(error)}`);
  }
  if (payload?.base_resp?.status_code !== undefined && payload.base_resp.status_code !== 0) {
    throw new Error(`MiniMax cover generation failed: ${payload.base_resp.status_code} ${payload.base_resp.status_msg ?? ""}`);
  }
  const urls = payload?.data?.image_urls;
  const url = Array.isArray(urls) ? urls.find((value: unknown) => typeof value === "string" && value.trim()) : undefined;
  if (typeof url !== "string") throw new Error("MiniMax cover generation response did not include an image URL.");
  return downloadGeneratedCoverImage(url.trim(), request.apiKey, endpoint, signal);
}

async function generateImagesCover(
  request: ShortFictionCoverRequest,
  prompt: string,
  size: string,
  signal: AbortSignal | undefined,
  references: ReadonlyArray<ImageReference>,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const generationEndpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/u, "")}/images/generations`;
  const endpoint = references.length ? generationEndpoint.replace(/\/images\/(?:generations|edits)\/?$/u, "/images/edits") : generationEndpoint;
  if (references.length && !endpoint.endsWith("/images/edits")) throw Object.assign(new Error("The configured image endpoint has no compatible image-edit route."), {code:"IMAGE_EDIT_ENDPOINT_REQUIRED"});
  const form = references.length ? new FormData() : undefined;
  if (form) {
    form.set("model", request.model); form.set("prompt", prompt); form.set("n", "1"); form.set("size", size);
    for (const [index, image] of references.entries()) {
      const extension = image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.slice("image/".length);
      form.append(references.length === 1 ? "image" : "image[]", new Blob([new Uint8Array(image.buffer)], {type:image.mimeType}), `reference-${index + 1}.${extension}`);
    }
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      ...(form ? {} : {"Content-Type": "application/json"}),
      Authorization: `Bearer ${request.apiKey}`,
      ...agentTrajectoryHeaders(request.endpoint ?? request.baseUrl, request.trace, 1, { effort: "disabled" }),
    },
    body: form ?? JSON.stringify({
      model: request.model,
      prompt,
      n: 1,
      size,
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw imageProviderHttpError(response.status,text);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (cause) {
    throw Object.assign(new Error("The image provider returned invalid JSON.",{cause}),{code:"IMAGE_PROVIDER_RESPONSE_INVALID"});
  }

  const data=payload && typeof payload==="object" && "data" in payload ? payload.data : undefined;
  const entries=Array.isArray(data)?data:undefined;
  const resultCount=entries?.length??null;
  const image=entries?.length===1?extractImageItem(entries[0]):undefined;
  recordExecutionEvidence('image-http-response',{
    modelCallId:request.trace?.modelCallId,status:response.status,requestId:response.headers.get('x-request-id'),
    responseBytes:Buffer.byteLength(text),responseHash:createHash('sha256').update(text).digest('hex'),
    payloadKeys:payload&&typeof payload==='object'?Object.keys(payload):[],resultCount,expectedCount:1,imagePresent:!!image,
  });
  if(resultCount!==null && resultCount!==1){
    throw Object.assign(new Error("The image provider must return one result for a single-image request."),
      {code:"IMAGE_PROVIDER_RESULT_COUNT",expectedCount:1,resultCount});
  }
  if (image?.base64) {
    return {
      buffer: Buffer.from(image.base64, "base64"),
      extension: image.extension,
    };
  }
  if (image?.url) {
    return downloadGeneratedCoverImage(image.url, request.apiKey, request.endpoint ?? request.baseUrl, signal);
  }
  throw Object.assign(new Error("The image response did not contain a usable URL or base64 image."),{code:"IMAGE_PROVIDER_RESPONSE_INVALID"});
}

function extractImageItem(item:unknown): {readonly base64:string;readonly extension:"png"|"jpg";readonly url?:undefined} | {readonly url:string;readonly base64?:undefined;readonly extension?:undefined} | undefined {
  if(!item || typeof item!=="object")return;
  if("b64_json" in item && typeof item.b64_json==="string" && item.b64_json.trim())return {base64:item.b64_json.trim(),extension:"png"};
  if("url" in item && typeof item.url==="string" && item.url.trim())return {url:item.url.trim()};
}

/** Read the first image from a general Images response. Generation with n=1 validates its result count first. */
export function extractImagesGenerationImage(payload:unknown):ReturnType<typeof extractImageItem>{
  if(!payload || typeof payload!=="object" || !("data" in payload) || !Array.isArray(payload.data))return;
  for(const item of payload.data){
    const image=extractImageItem(item);
    if(image)return image;
  }
}

async function downloadGeneratedCoverImage(
  url: string,
  apiKey: string,
  providerUrl: string,
  signal?: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const response = await fetch(url, { signal });
  const providerOrigin = new URL(providerUrl).origin;
  const trusted = new URL(url).origin === providerOrigin
    && (!response.url || new URL(response.url).origin === providerOrigin);
  const fallbackResponse = trusted && (response.status === 401 || response.status === 403)
    ? await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal })
    : response;
  if (!fallbackResponse.ok) {
    const text = await fallbackResponse.text();
    throw Object.assign(new Error(`cover image download failed: HTTP ${fallbackResponse.status} ${text}`), {code:"IMAGE_DOWNLOAD_FAILED", status:fallbackResponse.status});
  }
  const contentType = fallbackResponse.headers.get("content-type") ?? "";
  const buffer = Buffer.from(await fallbackResponse.arrayBuffer());
  return {
    buffer,
    extension: coverImageExtension(contentType, url),
  };
}

function coverImageExtension(contentType: string, url: string): "png" | "jpg" {
  const normalized = `${contentType} ${url}`.toLowerCase();
  return normalized.includes("jpeg") || normalized.includes(".jpg") || normalized.includes(".jpeg") ? "jpg" : "png";
}

async function generateGeminiCover(
  request: ShortFictionCoverRequest,
  prompt: string,
  signal: AbortSignal | undefined,
  references: ReadonlyArray<ImageReference>,
): Promise<{ readonly base64: string; readonly extension: "png" | "jpg" }> {
  const endpoint = `${request.baseUrl.replace(/\/+$/u, "")}/models/${encodeURIComponent(request.model)}:generateContent?key=${encodeURIComponent(request.apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }, ...references.map(image => ({inlineData:{mimeType:image.mimeType,data:image.buffer.toString("base64")}}))] }],
      generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw imageProviderHttpError(response.status,text);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`cover generation returned non-JSON response: ${String(error)}`);
  }

  const image = extractGeminiImageBase64(payload);
  if (!image) {
    throw new Error("cover generation response did not include Gemini inline image data.");
  }
  return image;
}

export function extractResponsesImageBase64(payload: unknown): string | undefined {
  const output = (payload as { output?: unknown }).output;
  if (!Array.isArray(output)) return undefined;

  for (const item of output) {
    const record = item as { type?: unknown; result?: unknown; content?: unknown };
    if (record.type === "image_generation_call" && typeof record.result === "string" && record.result.trim()) {
      return record.result.trim();
    }
    if (Array.isArray(record.content)) {
      for (const contentItem of record.content) {
        const contentRecord = contentItem as { result?: unknown; image_base64?: unknown };
        if (typeof contentRecord.result === "string" && contentRecord.result.trim()) return contentRecord.result.trim();
        if (typeof contentRecord.image_base64 === "string" && contentRecord.image_base64.trim()) return contentRecord.image_base64.trim();
      }
    }
  }

  return undefined;
}

export function extractGeminiImageBase64(payload: unknown): { readonly base64: string; readonly extension: "png" | "jpg" } | undefined {
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return undefined;

  for (const candidate of candidates) {
    const parts = (candidate as { content?: { parts?: unknown } }).content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inlineData = (part as { inlineData?: unknown; inline_data?: unknown }).inlineData
        ?? (part as { inlineData?: unknown; inline_data?: unknown }).inline_data;
      const record = inlineData as { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined;
      if (typeof record?.data !== "string" || !record.data.trim()) continue;
      const mimeType = String(record.mimeType ?? record.mime_type ?? "image/png").toLowerCase();
      return {
        base64: record.data.trim(),
        extension: mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : "png",
      };
    }
  }

  return undefined;
}

export function resolveCoverApiKey(apiKeyEnv: string): string {
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`Cover API key is required. Set ${apiKeyEnv} or pass coverApiKeyEnv.`);
  }
  return apiKey;
}

function resolveCoverEndpoint(coverEndpoint?: string, coverBaseUrl?: string): string {
  const endpoint = coverEndpoint || process.env.INKOS_COVER_ENDPOINT;
  if (endpoint) return endpoint;
  const baseUrl = coverBaseUrl || process.env.INKOS_COVER_BASE_URL;
  if (!baseUrl) {
    throw new Error("cover endpoint is required. Set INKOS_COVER_BASE_URL or disable cover generation.");
  }
  if (["api.minimax.io", "api.minimaxi.com"].includes(new URL(baseUrl).hostname)) {
    return `${baseUrl.replace(/\/+$/u, "")}/image_generation`;
  }
  return `${baseUrl.replace(/\/+$/u, "")}/images/generations`;
}

async function buildCoverImagePrompt(
  projectRoot:string,
  salesPackage: ShortFictionSalesPackage,
  language: ShortFictionLanguage = "zh",
  includeTitle = true,
  authorRequest?: string,
  storySources: readonly CoverStorySource[] = [],
  drawingDirection?: string,
  styleSources: ReadonlyArray<CoverStyleSource & {readonly checksum:string}> = [],
  selectedScene = false,
  suppliedMethod?: CoverDrawingMethod,
): Promise<string> {
  const renderingMethod=suppliedMethod ?? await resolveCoverDrawingMethod(projectRoot);
  recordExecutionEvidence("image-drawing-method",{worker:"cover-image",id:renderingMethod.id,status:renderingMethod.status,
    references:renderingMethod.references.map(r=>({path:r.path,hash:createHash("sha256").update(r.body).digest("hex")}))});
  const request = {
    renderingMethod,
    version: 1,
    authorRequest: authorRequest?.trim() || null,
    printedTitle: includeTitle ? salesPackage.title : null,
    visualBrief: salesPackage.coverPrompt,
    ...(styleSources.length ? {styleReferences:styleSources,referenceUse:"The last images in the given order are visual references for medium, contours, color treatment and title hierarchy. Draw this book’s own characters, setting, props and lettering."} : {}),
    ...(drawingDirection && drawingDirection !== salesPackage.coverPrompt ? {drawingDirection} : {}),
    storyReference: { title: salesPackage.title,
      ...(selectedScene ? {scope:"selected_passages"} : {synopsis:salesPackage.intro,sellingPoints:salesPackage.sellingPoints}),
      ...(storySources.length ? {sources: storySources} : {}) },
  };
  return [
    `## Cover request\n\n\`\`\`json\n${JSON.stringify(request, null, 2)}\n\`\`\``,
    language==="en"
      ? "Use renderingMethod as professional drawing guidance. The author commissions lettering, storyReference establishes what can be read on story evidence, and visualBrief and drawingDirection propose the composition. Where they differ, use the author’s lettering and the facts established for the depicted object."
      : "renderingMethod 是绘图方法。作者指定的字样和 storyReference 中对应物件的原文决定道具上能读到的内容，visualBrief 与 drawingDirection 提供构图提案；发生分歧时以作者指定及该物件的原文为准。",
    ...(selectedScene ? [language === "en"
      ? "Draw the moment or panels specified by visualBrief. The passages may recount a sequence. Show each person and object in its state and place at the selected moment; earlier and later states are context. Within any depicted recording or picture, keep the identities and relationships established in the passage."
      : "按 visualBrief 指定的瞬间或分镜绘制。原句可能叙述连续发生的事，每个人、每件物品只呈现其在所选时刻所处的位置和状态。前后的变化是理解画面的依据。画面里出现照片或其他记录时，其中的人物身份、关系和物件位置以所引原句为准。"] : []),
    language === "en"
      ? "Render printedTitle exactly and legibly when present; null means no main title. This is the finished image: perform the requested lettering now. Depict the actor responsible for each decisive action in the story. Showing an object as evidence must not assign its use to the witness. Use the full visualBrief for the illustration style, character appearance, props and layout. Apply drawingDirection within the author's request; preserve visualBrief details that the author did not change. visualBrief controls imagery only; its text prohibitions or suggestions for later typography do not override printedTitle. authorRequest is the actual request, not copy to print. Any additional lettering must be explicitly requested there. Use cited passages in storyReference as factual constraints on the depicted action, people and objects. Do not print its synopsis, selling points, evaluations or labels on the image."
      : "printedTitle 非空时，将其原样、清晰地排入本张图；为空时不呈现主标题。这是最终图片，本次完成要求的排字。画出关键动作时，手势和道具归属必须与故事中的行为人一致；人物出示证据，不等于人物亲自做了证据记录的事。按完整 visualBrief 绘制画风、人物服饰、道具和版式。drawingDirection 在作者要求范围内补充构图，保留作者未要求更改的细节。visualBrief 只决定画面，其中的禁字或后续排版建议不能覆盖 printedTitle。authorRequest 是作者实际要求，本身不是要印出的文案；其他文字只有在其中明确要求印出时才可添加。storyReference 中的正文节选约束实际画出的故事事实，包括人物、物件和它们之间的关系。不要把简介、卖点、评价或字段标签排到图上。",
  ].join("\n\n");
}

function normalizeSellingPoints(value: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (value ?? []).map((point) => point.trim()).filter(Boolean);
}

function textWrite(relativePath: string, value: string): AtomicFileWrite {
  return {
    relativePath,
    content: `${value.trimEnd()}\n`,
  };
}

async function writeText(root: string, path: string, value: string): Promise<void> {
  const resolved = safeChildPath(root, path);
  await mkdir(dirname(resolved), { recursive: true });
  await writeFile(resolved, `${value.trimEnd()}\n`, "utf-8");
}

function shortWorkBaseDir(storyId: string): string {
  return join("works", safeSegment(storyId), "source");
}

async function ensureShortWork(
  root: string,
  storyId: string,
  title: string,
  language: ShortFictionLanguage,
): Promise<void> {
  try {
    await loadWorkManifest(root, storyId);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await saveWorkManifest(root, createWorkManifest({
    id: storyId,
    title,
    profileId: "short-fiction",
    language,
  }));
}

async function ensureVisualWork(
  root: string,
  workId: string,
  title: string,
  language: ShortFictionLanguage,
): Promise<void> {
  try {
    const existing = await loadWorkManifest(root, workId);
    if (!createBuiltInWorkProfileRegistry(root).require(existing.profileId).capabilityIds.includes("visual")) {
      throw new Error(`Work "${workId}" already uses profile "${existing.profileId}".`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await saveWorkManifest(root, createWorkManifest({
    id: workId,
    title,
    profileId: "visual-asset",
    language,
  }));
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const parsed = value ?? fallback;
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || `short-${Date.now()}`;
}

function safeSegment(value: string): string {
  const cleaned = value
    .replace(/[\\/:\0*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return `short-${Date.now()}`;
  return cleaned;
}
