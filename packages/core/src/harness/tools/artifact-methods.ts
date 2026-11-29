import {authorTextScopeContract,authorEditPermission} from '../../agents/author-edit-scope.js';
import {SourceLocatorAgent,type SourceIdentity} from '../../agents/source-locator.js';
import {resolveAuthorTextPermission,narrowAuthorTextPermission,type AuthorScopeStep} from '../author-text-permission.js';
import {scriptDialogueScopeRequest,locateScriptExchange,scriptDialogueEditContract,scriptSubjectRequest} from '../../agents/script-edit-scope.js';
import {checkDialogueNotation} from '../../agents/script-notation.js';
import { numberReviewSource } from "../../models/observation.js";
import { Type, type Static } from "@sinclair/typebox";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import {reviewImageArtifact} from "./image-review.js";
import {persistArtifactReview} from "./review-report.js";
import type { PipelineRunner } from "../../pipeline/runner.js";
import { BaseAgent } from "../../agents/base.js";
import type { ActivatedSkillGuidance } from "../../agent/skill-tool.js";
import { loadWorkManifest } from "../work-store.js";
import { createBuiltInWorkProfileRegistry } from "../builtin-profiles.js";
import { loadAvailableAgentSkills } from "../../skills/builtin-loader.js";
import { resolveProfileSkillActivations } from "../../skills/activations.js";
import { syncWorkSourceArtifacts } from "../source-sync.js";
import { createReplaceWorkArtifactTool, createExportWorkTool } from "./work-artifacts.js";
import { validatedArtifactWrites } from "../artifact-validation.js";
import {hasStoryboardPrompts,loadStoryboardPrompts,storyboardPath,type StoryboardPrompts,type StoryboardPromptUpdate} from "../storyboard-prompts.js";
import {assertGenericArtifactEditable} from '../artifact-edit-policy.js';
import {shortManuscriptReviewTarget} from '../review-subjects.js';
import { changedSourceRegion, measureSourceText, priorReviewLines } from "../../utils/source-text.js";
import {textOffsetSelectionEditContract,textRangeEditContract,textScopedSelectionEditContract,TextEditRangeSchema,type TextEditRange} from '../../utils/text-range-edits.js';
import { readArtifactRevision } from "../artifact-reader.js";
import { recordExecutionEvidence, currentExecutionBaselineWork, currentExecutionAuthorRequest, updateExecutionWork } from "../execution-evidence.js";
import {inspectFilmGraph} from './film-delivery.js';
import {StoryGraphSchema} from '../../interactive-film/graph-schema.js';
import {FilmRequirementsSchema,type FilmRequirements} from '../../interactive-film/delivery-requirements.js';
import {Value} from '@sinclair/typebox/value';

interface ReviewComparison {
  scope: 'episode_start' | 'parent_revision';
  sourceId: string;
  before: {revisionId: string; checksum: string};
  after: {revisionId: string; checksum: string};
  changedRegion: ReturnType<typeof changedSourceRegion>;
}

const LineRange = TextEditRangeSchema;
const Parameters = Type.Object({ artifactId: Type.String(), revisionId: Type.Optional(Type.String({description:"For review, an exact candidate or historical revision from inspect_work. Omit to review the current revision."})), referenceArtifactIds: Type.Optional(Type.Array(Type.String(), {description:"Current comparison sources from this Work. A text or JSON subject accepts text and JSON references. To compare artwork with other images or text, choose the image as the review subject and list the comparison IDs here."})), instruction: Type.String({ minLength: 1 }), editRanges:Type.Optional(Type.Array(LineRange,{minItems:1,description:"For localized Markdown revision, specify exact inclusive 1-based source line ranges. The host preserves every byte outside these ranges. Read the current artifact first; include associated prompt lines only when authorized."})) });
const Replacement = Type.Object({ content: Type.String({ minLength: 1 }) });
const DeliveryParameters = Type.Object({
  ...Type.Omit(Parameters, ['editRanges']).properties,
}, {additionalProperties: false});

/** A requested review/export pair shares one pinned revision and one action receipt. */
export function createDeliverWorkArtifactTool(pipeline: PipelineRunner, root: string, workId: string): AgentTool<typeof DeliveryParameters> & { readonly artifactsCommitted: true } {
  const reviewTool = createArtifactMethodTools(pipeline, root, workId)[0]!;
  const exportTool = createExportWorkTool(root, workId);
  return {
    artifactsCommitted: true,
    name: 'review_and_export_work_artifact', label: 'Review and export artifact', parameters: DeliveryParameters,
    description: "Review and export a current standalone source Markdown artifact, such as a script or storyboard. Persist the professional review, then export exactly that revision. For a domain-generated collection such as a novel, first refresh it with the domain export action, then call review_work_artifact on the resulting export revision. Findings are separate from execution: an exported draft may still need revision. Never edits the manuscript.",
    async execute(id, params, signal, onUpdate) {
      const {artifact, revision} = await readArtifactRevision({projectRoot: root, workId, artifactId: params.artifactId, revisionId: params.revisionId});
      if (revision.id !== artifact!.currentRevisionId || !revision.path.endsWith('.md') || revision.path.startsWith('source/exports/')) {
        throw Object.assign(new Error('Select the current source Markdown revision for delivery.'), {
          code:'ARTIFACT_DELIVERY_TARGET_INVALID',
          recovery:{action:'workspace__review_work_artifact',parameters:{...params,revisionId:revision.id},
            reason:'This target cannot be exported by the generic source exporter. For a domain collection, refresh it using the domain export action before reviewing its resulting revision. Review alone can inspect this exact existing revision.'},
        });
      }
      const review = await reviewTool.execute(id, {...params, revisionId: revision.id}, signal, onUpdate);
      const reviewed = review.details as {path: string; observations: Array<{assessment?: string; category?: string}>; reviewedReferences: unknown[]; measurements: unknown; comparison?: ReviewComparison};
      // A review failure propagates before any export; a concurrent edit cannot
      // silently turn the reviewed version into a different exported version.
      signal?.throwIfAborted();
      const exported = await exportTool.execute(id, {artifactId: params.artifactId, expectedRevisionId: revision.id}, signal, onUpdate);
      const output = exported.details as {path: string; sourceRevisionId: string; exportOutput:{path:string;checksum:string}};
      const observations = reviewed.observations.filter(item => item.category !== 'execution');
      const reviewExecutionObservations = reviewed.observations.filter(item => item.category === 'execution');
      const delivery = {
        status: observations.some(item => item.assessment === 'issue') ? 'needs_revision'
          : observations.some(item => item.assessment === 'unavailable') ? 'unverified' : 'passed',
        requested: 'review_and_export',
        review: {status: 'completed', path: reviewed.path, revisionId: revision.id},
        export: {status: 'completed', path: output.path, revisionId: output.sourceRevisionId},
      };
      return {
        content: [{type: 'text', text: `Reviewed ${params.artifactId}@${revision.id} and exported ${output.path}. Content checks: ${delivery.status}. Review report: ${reviewed.path}.`}],
        details: {kind: 'artifact_delivered', workId, artifactId: params.artifactId, revisionId: revision.id,
          targetHash: revision.checksum, path: output.path, exportOutput:output.exportOutput, delivery,
          reviewedReferences: reviewed.reviewedReferences, measurements: reviewed.measurements,
          ...(reviewed.comparison ? {comparison: reviewed.comparison} : {}), observations, reviewExecutionObservations},
      };
    },
  };
}
type EditRange=TextEditRange;
class ArtifactWorker extends BaseAgent {
  get name() { return "artifact-method"; }
  async selectAuthorScope(content:string,authorRequest:string,script:boolean,identity:SourceIdentity,step:AuthorScopeStep) {
    const subjects=script?scriptSubjectRequest(content,authorRequest):undefined;
    if(subjects){
      const focus=await step(subjects.tool.name,data=>subjects.tool.validate(Value.Parse(subjects.tool.parameters,data)),
        async()=>(await this.submitStructured(subjects.messages,subjects.tool,{maxTokens:Math.min(1024,this.ctx.client.defaults.maxTokens),professionalGuidance:false})).result);
      if(focus.wholeExchange){
        return locateScriptExchange(content,focus.wholeExchange,focus.focusSpeakerIds,async(messages,tool)=>
          (await this.submitStructured(messages,tool,{maxTokens:Math.min(8192,this.ctx.client.defaults.maxTokens),professionalGuidance:false})).result);
      }
      const dialogue=scriptDialogueScopeRequest(content,authorRequest,focus.focusSpeakerIds)!;
      const selected=await this.submitStructured(dialogue.messages,dialogue.tool,{maxTokens:Math.min(4096,this.ctx.client.defaults.maxTokens),professionalGuidance:false});
      return dialogue.toAuthorScope(selected.result);
    }
    return new SourceLocatorAgent(this.ctx).select(content,authorRequest,identity,step);
  }

  async review(sources: ReadonlyMap<string, string>, instruction: string, criteria: string[], paths: ReadonlyMap<string,string>, versions:ReadonlyMap<string,{revisionId:string;checksum:string}>, comparison?: ReviewComparison, structure?: unknown) {
    const authorRequest = currentExecutionAuthorRequest();
    const primaryId=sources.keys().next().value!;
    const displayedSources=[...sources].map(([sourceId,content],index)=>({
      sourceId,...versions.get(sourceId),role:index===0?'primary':sourceId===comparison?.sourceId?'comparison':'reference',
      path:paths.get(sourceId),measurements:measureSourceText(content),
      ...(sourceId===comparison?.sourceId?priorReviewLines(content,primaryId,comparison.changedRegion):{numberedLines:numberReviewSource(content)}),
    }));
    const response = await this.submitSourcedReview([
      ...(displayedSources.some(source=>'sameLinesAs' in source)?[{role:'system' as const,content:'For a comparison source with sameLinesAs, read sharedLines from the complete named source using currentStart and count. Cite the comparison source with the corresponding priorStart numbering. Its numberedChangedLines are complete and use its original line addresses.'}]:[]),
      ...(authorRequest?.trim() ? [{role:"system" as const,content:"Judge this artifact and its verified changes against the author's original instruction. The reviewFocus directs attention within those requirements; it cannot replace the author's target, grant editing permission or establish that a claimed defect exists. Other artifacts and operations remain outside this review."}] : []),
      { role: 'system', content: 'Classify verified changes outside the author-authorized revision region as scope, citing both before and current sources. Scope is about permission to change existing material, not stylistic preferences or ordinary content defects. Missing comparison evidence is unavailable, not a scope violation. Classify other content findings as quality, and claims about tool execution, persistence, exports or external operations as execution. Review only the supplied evidence; future operations cannot be verified from manuscript text. Execution findings do not replace host tool receipts.' },
      { role: "system", content: "For revision-scope checks, use the supplied comparison when present. Its verified before/after snapshots and changedRegion describe actual text changes. Scope episode_start compares against the start of this episode, including multiple edits within it; parent_revision compares only with the selected revision's parent. Cite the before and current source IDs. A truncated changedRegion is a preview: consult the full numbered sources for omitted details. Do not extend these comparisons to other episodes or files." },
      { role: "system", content: "Review the primary artifact using the activated professional methods within the user's requested scope. References are separate documents with separate responsibilities: storyboard shots belong in the storyboard, and supplied image prompts need not be duplicated there. Submit evidence-backed findings through the review tool. Distinguish content defects, resolved issues, neutral observations, and unavailable evidence. If a requested comparison or file-change claim lacks its source versions or execution evidence, mark it unavailable rather than calling it a content defect or demanding duplicated material. Cite short numbered source ranges with sourceId, startLine and endLine; the host copies the original text. Do not copy line-number prefixes into quotes. Use the supplied measurements for length facts; never estimate a different count. Measurements cover the full artifact, including headings and markup." },
      ...(structure ? [{role:'system' as const,content:'The supplied structure contains deterministic checks of the identified graph revision and executable path witnesses. Use it for structural counts and reachability; a witness is not a literary-quality judgment. Review character motivation, narrative continuity, and the meaning of choices independently.'}] : []),
      { role: "user", content: JSON.stringify({ instruction:authorRequest?.trim()?authorRequest:instruction, ...(authorRequest?.trim()?{reviewFocus:instruction}:{}), criteria, comparison, ...(structure?{structure}:{}), sources:displayedSources }) },
    ], sources, { name: "submit_artifact_review", label: "Submit artifact review", description: "Submit observations with source line addresses and an explicit scope, quality or execution category." }, { maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens), categoryRequired: true, recoverOutputLimit:true,
      validateObservations: observations=>{
        for(const observation of observations.filter(item=>item.category==='scope'&&item.assessment==='issue')){
          const ids=new Set(observation.sourceRefs?.map(ref=>ref.sourceId));
          if(!comparison||comparison.before.revisionId===comparison.after.revisionId||!ids.has(comparison.sourceId)||!ids.has(sources.keys().next().value!))throw Object.assign(new Error('A scope violation requires distinct verified before/current revisions and citations to both. Classify ordinary content defects as quality and missing comparison evidence as unavailable.'),{code:'REVIEW_SCOPE_EVIDENCE_REQUIRED'});
        }
      },
    });
    return response.result;
  }
  async reviseLinkedPrompts(sources:StoryboardPrompts,before:string,after:string,authorRequest:string):Promise<StoryboardPromptUpdate>{
    const change=changedSourceRegion(before,after);
    const input={authorRequest,before,after,change,prompts:sources.slots.map(({shotId,text})=>({shotId,text}))};
    const selectionSchema=Type.Object({
      shotId:Type.String(), text:Type.String({minLength:1,description:"An exact unique fragment in the selected shot prompt."}),
      placement:Type.Union([Type.Literal("replace"),Type.Literal("insert_before"),Type.Literal("insert_after")]),
      authorQuote:Type.String({minLength:1}),
    },{additionalProperties:false});
    const schema=Type.Object({disposition:Type.Union([Type.Literal("aligned"),Type.Literal("update"),Type.Literal("protected_conflict")]),
      selections:Type.Array(selectionSchema),reason:Type.String({minLength:1})},{additionalProperties:false});
    const contractFor=(selections:Array<Static<typeof selectionSchema>>)=>{
      const spans=selections.map(selection=>{
        const slot=sources.slots.find(slot=>slot.shotId===selection.shotId);
        const match=slot?.text.indexOf(selection.text)??-1;
        if(!slot||match<0||slot.text.indexOf(selection.text,match+1)>=0||!authorRequest.includes(selection.authorQuote)){
          throw Object.assign(new Error("Select an existing shot, a unique exact part of its prompt and an exact quote from the author request."),{code:"STORYBOARD_PROMPT_SELECTION_INVALID"});
        }
        const start = slot.start + match;
        const end = start + selection.text.length;
        return {startOffset: selection.placement === "insert_after" ? end : start,
          endOffset: selection.placement === "insert_before" ? start : end, singleLine: !selection.text.includes("\n")};
      });
      return textOffsetSelectionEditContract(sources.prompts.content,spans.sort((a,b)=>a.startOffset-b.startOffset));
    };
    const {result}=await this.submitStructured([
      {role:"system",content:"Locate the smallest exact phrases in the existing shot prompts that the actual change to the storyboard makes inaccurate. Use the original author request as the boundary. Select only the corresponding shots and only the affected visual details. Compare the before/after boards, not a proposed edit. For an existing statement contradicted by the change, replace only the contradicted words. If the changed board adds a detail missing from the prompt, insert before or after an exact anchor and keep that anchor intact. An existing description of a subject, place or object remains true when the new detail can coexist with it. Use aligned if the prompts still fit. Use protected_conflict if they conflict but the author explicitly requires retaining them. These dispositions have no selections. Use update for authorized corrections. For each selection quote the original author instruction authorizing the changed shot. Do not draft replacement prose."},
      {role:"user",content:JSON.stringify(input)},
    ],{name:"locate_storyboard_prompt_changes",label:"Locate affected shot prompts",description:"Select exact prompt fragments affected by this authorized storyboard change.",parameters:schema,
      validate:value=>{
        if((value.disposition==="update")!==Boolean(value.selections.length))throw Object.assign(new Error("An update requires selections. An aligned or protected prompt has none."),{code:"STORYBOARD_PROMPT_SELECTION_INVALID"});
        if(value.selections.length)contractFor(value.selections);
        return value;
      }},
    {maxTokens:Math.min(4096,this.ctx.client.defaults.maxTokens)});
    recordExecutionEvidence("storyboard-prompt-scope",{sourceRevisionId:sources.prompts.revisionId,selections:result.selections,reason:result.reason});
    if(result.disposition!=="update")return {sources,markdown:sources.prompts.content,disposition:result.disposition,reason:result.reason};
    const revised=await this.revise(sources.prompts.content,
      "Bring only the selected shot-prompt fragments into agreement with the revised storyboard. An empty selection is an insertion: write just the new detail and its joining space or punctuation. The existing surrounding words stay in place. Use the actual board change and preserve the prompt language.",
      new Map([["original-author-request",authorRequest],["prior-storyboard",before],["revised-storyboard",after]]),undefined,contractFor(result.selections));
    if(revised.content===sources.prompts.content)throw Object.assign(new Error("The selected conflicting prompt text was not revised."),{code:"STORYBOARD_PROMPT_UNCHANGED"});
    return {sources,markdown:revised.content,disposition:"updated",reason:result.reason};
  }
  async revise(content: string, instruction: string, references: ReadonlyMap<string, string>, ranges?:EditRange[],authorScope?:ReturnType<typeof textScopedSelectionEditContract>|ReturnType<typeof textRangeEditContract>,authorRequest?:string,local?:{method?:ActivatedSkillGuidance;check?:(values:Record<string,string>)=>Promise<void>}) {
    if(authorScope||ranges){
      const contract=authorScope??textRangeEditContract(content,ranges!);
      const textSelections='startOffset' in contract.ranges[0]!;
      const guidance=authorScope&&textSelections&&local?.method ? {method:local.method}
        : this.ctx.activatedSkills?.some(method=>method.skill.id==="inkos-storyboard")||!(authorScope&&textSelections);
      const response=await this.submitStructured([
        ...(authorRequest?[{role:'system' as const,content:'The selections refer to the original authorized source even when the current revision changed paragraph lengths. Improve the current prose within those same selections.'}]:[]),
        {role:"system",content:textSelections
          ? 'Revise only each exact selected text fragment. A selection may be part of a source line. The full document and protectedPrefix/protectedSuffix are read-only context and will remain around your replacement. Return only replacement characters for each content value in its named selection_N_text field. When an editable selection is empty after a named speaker cue, only spoken words may be inserted there; its stage direction is protected. Do not repeat the protected prefix/suffix or add surrounding labels, annotations, formatting or line breaks that are outside the selection.'
          : "Revise only the numbered editable ranges using the user's instruction and professional methods. The full document is context. Return each range's replacement in its named range_N_content field, retaining the original trailing newline when present. Do not repeat or modify surrounding text."},
        {role:"user",content:JSON.stringify({instruction:authorRequest??instruction,
          ...('focus' in contract&&Array.isArray(contract.focus)&&contract.focus.length?{authorFocus:contract.focus}:{}),
          ...(authorRequest&&!textSelections&&instruction.trim()!==authorRequest.trim()?{revisionGuidance:{source:'coordinator',instruction,authority:'advice_within_author_scope'}}:{}),
          measurements:measureSourceText(content),document:numberReviewSource(content),...(textSelections?{editableSelections:contract.ranges}:{editableRanges:contract.ranges}),references:[...references].map(([sourceId,content])=>({sourceId,content}))})},
      ],{name:"submit_artifact_revision",label:"Submit scoped artifact revision",description:"Submit only replacement text for each authorized range.",parameters:contract.parameters,
        validate:result=>{
          contract.apply(result);
          return result;
        }},{maxTokens:this.ctx.client.defaults.maxTokens,professionalGuidance:guidance});
      if(local?.check)await local.check(response.result);
      return{content:contract.apply(response.result)};
    }
    return (await this.submitStructured([
      { role: "system", content: "Apply the user's revision request using the activated professional methods. Submit the complete replacement document through the tool. Preserve the document's data format and all material outside the requested scope." },
      { role: "user", content: JSON.stringify({ instruction, measurements: measureSourceText(content), artifact: content, references: [...references].map(([sourceId, content]) => ({sourceId, content})) }) },
    ], { name: "submit_artifact_revision", label: "Submit artifact revision", description: "Submit the complete replacement document.", parameters: Replacement }, { maxTokens: this.ctx.client.defaults.maxTokens })).result;
  }
}

export function createArtifactMethodTools(pipeline: PipelineRunner, root: string, workId: string): Array<AgentTool<typeof Parameters> & { readonly artifactsCommitted: true }> {
  return (["review", "revise"] as const).map(mode => ({
    artifactsCommitted: true,
    name: `${mode}_work_artifact`, label: `${mode} work artifact`, parameters: Parameters,
    description: mode === 'review'
      ? "Review a registered text, JSON or raster image revision. For image review, provide the actual manuscript or visual brief as referenceArtifactIds when comparing story facts. The reviewer can inspect native-pixel details. For a standalone Markdown review and export, use review_and_export_work_artifact. An explicit candidate/history revisionId records evidence without adopting it."
      : "Revise a current artifact using this Work's professional Skills. For a localized Markdown edit, first read and supply exact editRanges; the host preserves surrounding bytes. Inspect the returned changedRegion before claiming the requested edit succeeded: it shows actual changes, which may differ from the request.",
    async execute(id, params, signal, onUpdate) {
      const work = await loadWorkManifest(root, workId);
      const profile = createBuiltInWorkProfileRegistry(root).require(work.profileId);
      const artifact = work.artifacts.find(artifact => artifact.id === params.artifactId);
      const revision = artifact?.revisions.find(revision => revision.id === (params.revisionId ?? artifact.currentRevisionId));
      if (!artifact || !revision) throw Object.assign(new Error("Select a current artifact or supply its exact candidate revisionId"), {code:"ARTIFACT_REVISION_REQUIRED"});
      if (mode === "revise" && revision.id !== artifact.currentRevisionId) throw Object.assign(new Error("Revision requires the current artifact version"), {code:"ARTIFACT_REVISION_CONFLICT"});
      if (mode === "review" && revision.contentType.startsWith("image/")) {
        const pinned = await readArtifactRevision({projectRoot:root,workId,artifactId:artifact.id,revisionId:revision.id});
        const skills = resolveProfileSkillActivations((await loadAvailableAgentSkills({projectRoot:root})).skills,profile,{includeRecommended:true});
        return pipeline.runWithAgentContext({signal,activatedSkills:skills},() => reviewImageArtifact(root,
          pipeline.createAgentContext("auditor",workId),pinned,params.referenceArtifactIds ?? [],params.instruction,signal));
      }
      if (!revision.contentType.startsWith("text/") && revision.contentType !== "application/json") throw Object.assign(
        new Error("This operation requires a supported artifact format."),{code:"ARTIFACT_METHOD_FORMAT_UNSUPPORTED"});
      const { bytes } = await readArtifactRevision({ projectRoot: root, workId, artifactId: artifact.id, revisionId: revision.id });
      const content = bytes.toString("utf8");
      const baselineWork = currentExecutionBaselineWork();
      updateExecutionWork(work);
      if (mode === "revise") {
        assertGenericArtifactEditable(work,revision.path,profile,'generated-revision');
        validatedArtifactWrites(work, revision.path, content, profile);
      }
      const sources = new Map([[artifact.id, content]]);
      const paths = new Map([[artifact.id, revision.path]]);
      const versions=new Map([[artifact.id,{revisionId:revision.id,checksum:revision.checksum}]]);
      const references: Array<{ artifactId: string; revisionId: string; checksum: string }> = [];
      let comparison: ReviewComparison | undefined;
      if (mode === 'review') {
        const baselineId = baselineWork === undefined ? revision.parentRevisionId
          : baselineWork?.id === workId ? baselineWork.artifacts.find(item => item.id === artifact.id)?.currentRevisionId : undefined;
        if (baselineId) {
          const before = await readArtifactRevision({projectRoot: root, workId, artifactId: artifact.id, revisionId: baselineId});
          const beforeText = before.bytes.toString('utf8');
          const sourceId = baselineId === revision.id ? artifact.id : `${artifact.id}@${baselineId}`;
          if (sourceId !== artifact.id) {
            sources.set(sourceId, beforeText); paths.set(sourceId, before.revision.path);
            versions.set(sourceId,{revisionId:before.revision.id,checksum:before.revision.checksum});
            references.push({artifactId: artifact.id, revisionId: baselineId, checksum: before.revision.checksum});
          }
          comparison = {scope: baselineWork === undefined ? 'parent_revision' : 'episode_start', sourceId,
            before: {revisionId: baselineId, checksum: before.revision.checksum},
            after: {revisionId: revision.id, checksum: revision.checksum}, changedRegion: changedSourceRegion(beforeText, content)};
        }
      }
      const manuscript = mode === 'review' ? shortManuscriptReviewTarget(work,profile,revision.path) : undefined;
      const relatedPaths = ['source/storyboard.md','source/image-prompts.md','source/script.md'].includes(revision.path)
        && profile.capabilityIds.some(id=>['script','storyboard','interactive-film'].includes(id))
        ? ['source/source-material.md','source/interactive-spec.md',revision.path==='source/script.md'?'source/script-spec.md':'source/storyboard-spec.md',
          ...(revision.path==='source/storyboard.md'?['source/image-prompts.md']:revision.path==='source/image-prompts.md'?['source/storyboard.md']:[])]
        : manuscript?.kind === 'chapter' && artifact.currentRevisionId === revision.id && !params.referenceArtifactIds?.length
          ? [manuscript.collectionPath]
        : profile.capabilityIds.includes('short-fiction')&&['source/final/sales-package.md','source/final/sales-package.json','source/final/cover-prompt.md'].includes(revision.path)
          ? ['source/final/full.md']
          : mode==='review'&&profile.capabilityIds.includes('short-fiction')&&['source/outline/v001.md','source/final/full.md','source/final/short-story.json'].includes(revision.path)
            ? ['source/source-material.md']
          : profile.capabilityIds.includes('interactive-film')&&revision.path==='source/story-graph.json'
            ? ['source/delivery-requirements.json'] : [];
      const relatedIds = work.artifacts.filter(item=>item.revisions.some(version=>version.id===item.currentRevisionId&&relatedPaths.includes(version.path))).map(item=>item.id);
      for (const referenceId of new Set([...(params.referenceArtifactIds ?? []),...relatedIds])) {
        if (referenceId === artifact.id) continue;
        const reference = work.artifacts.find(item => item.id === referenceId);
        const version = reference?.revisions.find(item => item.id === reference.currentRevisionId);
        if (!reference || !version) throw Object.assign(new Error("The comparison source has no registered current revision."), {
          code: "ARTIFACT_NOT_FOUND", workId, artifactId: referenceId,
        });
        if (!version.contentType.startsWith("text/") && version.contentType !== "application/json") {
          const imageComparison = mode === "review" && version.contentType.startsWith("image/") && revision.id === artifact.currentRevisionId;
          const comparisonSources = new Set([artifact.id, ...(params.referenceArtifactIds ?? [])]);
          comparisonSources.delete(referenceId);
          throw Object.assign(new Error("A text or JSON subject requires text or JSON comparison sources."), {
            code: mode === "review" ? "ARTIFACT_REVIEW_REFERENCE_UNSUPPORTED" : "ARTIFACT_REVISION_REFERENCE_UNSUPPORTED",
            artifactId: referenceId, revisionId: version.id, contentType: version.contentType,
            ...(imageComparison ? {recovery: {
              action: "workspace__review_work_artifact",
              parameters: {workId, artifactId: referenceId, revisionId: version.id, referenceArtifactIds: [...comparisonSources], instruction: params.instruction},
              reason: "Review the image against these current sources. For a separate review of the text itself, use it as the subject with text or JSON references.",
            }} : {}),
          });
        }
        const { bytes: referenceBytes } = await readArtifactRevision({ projectRoot: root, workId, artifactId: reference.id, revisionId: version.id });
        const text = referenceBytes.toString("utf8");
        sources.set(reference.id, text); paths.set(reference.id,version.path); versions.set(reference.id,{revisionId:version.id,checksum:version.checksum}); references.push({ artifactId: reference.id, revisionId: version.id, checksum: version.checksum });
      }
      const skills = resolveProfileSkillActivations((await loadAvailableAgentSkills({ projectRoot: root })).skills, profile, { includeRecommended: true });
      return pipeline.runWithAgentContext({ signal, activatedSkills: skills }, async () => {
        const role = mode === 'revise' ? 'reviser' : manuscript ? 'short-draft-review' : 'auditor';
        const workerContext=pipeline.createAgentContext(role,workId);
        const worker = new ArtifactWorker(workerContext);
        if (mode === "revise") {
          if(params.editRanges&&!revision.path.endsWith('.md'))throw Object.assign(new Error("Line-range revision requires a Markdown artifact"),{code:"ARTIFACT_EDIT_RANGE_FORMAT"});
          const authorRequest=currentExecutionAuthorRequest();
          const originalArtifact=baselineWork?.id===workId?baselineWork.artifacts.find(item=>item.id===artifact.id&&item.currentRevisionId):undefined;
          let authorScope:ReturnType<typeof authorTextScopeContract>|undefined;
          let checkNotation:((values:Record<string,string>)=>Promise<void>)|undefined;
          if(originalArtifact?.currentRevisionId&&authorRequest?.trim()&&revision.path.endsWith('.md')){
            const original=await readArtifactRevision({projectRoot:root,workId,artifactId:artifact.id,revisionId:originalArtifact.currentRevisionId});
            const selector=new ArtifactWorker(pipeline.createAgentContext('auditor',workId));
            const originalContent=original.bytes.toString('utf8');
            authorScope=await resolveAuthorTextPermission({projectRoot:root,workId,artifactId:artifact.id,revisionId:original.revision.id,originalContent,currentContent:content,authorRequest,selectorVersion:artifact.kind==='script'?18:8,select:(source,request,step)=>selector.selectAuthorScope(source,request,artifact.kind==='script',{kind:'artifact',title:work.title,path:original.revision.path},step)});
            if(params.editRanges)authorScope=narrowAuthorTextPermission(content,authorScope,params.editRanges,{workId,artifactId:artifact.id,revisionId:revision.id});
            if(artifact.kind==='script'&&'startOffset' in authorScope.ranges[0]!){
              const selections=authorScope as ReturnType<typeof textScopedSelectionEditContract>;
              const dialogue=scriptDialogueEditContract(content,selections);
              authorScope={...authorScope,...dialogue};
              checkNotation=values=>checkDialogueNotation(workerContext.client,authorRequest,{workId,artifactId:artifact.id,revisionId:revision.id,path:revision.path},dialogue.ranges,values,signal);
            }
          }
          const linkedPrompts=revision.path===storyboardPath&&hasStoryboardPrompts(work,profile)
            ? await loadStoryboardPrompts(root,work) : undefined;
          let result: { content: string };
          try {
            const localMethod=artifact.kind==='script'?skills.find(method=>method.skill.id==='inkos-script-writing'):undefined;
            result = await worker.revise(content,params.instruction,new Map([...sources].filter(([id])=>id!==artifact.id)),params.editRanges,authorScope,authorScope?authorRequest:undefined,{method:localMethod,check:checkNotation});
          } catch (error) {
            if ((error as {code?:string}).code === "ARTIFACT_EDIT_RANGE_INVALID") {
              Object.assign(error as object, { recovery: { action: "workspace__read",
                parameters: { artifactId: artifact.id, workId, revisionId: revision.id },
                reason: "Select non-overlapping ranges from this revision's numbered source; do not exceed totalLines." } });
            }
            throw error;
          }
          const storyboardUpdate=linkedPrompts&&result.content!==content
            ? await worker.reviseLinkedPrompts(linkedPrompts,content,result.content,authorRequest??params.instruction)
            : undefined;
          signal?.throwIfAborted();
          const saved=await createReplaceWorkArtifactTool(root, workId,storyboardUpdate).execute(id, { path: revision.path, content: result.content, expectedRevisionId: revision.id }, signal, onUpdate);
          const editPermission=authorRequest?authorEditPermission(authorScope):undefined;
          return editPermission?{...saved,details:{...saved.details,editPermission}}:saved;
        }
        const authorRequest = currentExecutionAuthorRequest();
        const scope = authorRequest?.trim() ? authorRequest : params.instruction;
        let structure: (ReturnType<typeof inspectFilmGraph> & {revisionId:string;targetHash:string}) | undefined;
        if(profile.capabilityIds.includes('interactive-film')&&revision.path==='source/story-graph.json'){
          const requirementId=[...paths].find(([,path])=>path==='source/delivery-requirements.json')?.[0];
          const requirements=requirementId?Value.Parse(FilmRequirementsSchema,JSON.parse(sources.get(requirementId)!)) as FilmRequirements:undefined;
          structure={revisionId:revision.id,targetHash:revision.checksum,...inspectFilmGraph(StoryGraphSchema.parse(JSON.parse(content)),requirements)};
        }
        const review = await worker.review(sources, params.instruction, profile.qualityCriteria, paths, versions, comparison, structure);
        const observations = review.observations.map(observation => ({ ...observation,
          assessment: observation.assessment ?? "observation", scope, targetHash: revision.checksum, target: { workId, artifactId: artifact.id, revisionId: revision.id } }));
        const path = await persistArtifactReview(root,workId,{artifactId:artifact.id,revisionId:revision.id,targetHash:revision.checksum,
          measurements:measureSourceText(content),reviewer:{role,model:workerContext.model},scope,...(authorRequest?.trim()?{coordinatorInstruction:params.instruction,reviewBasis:"author_request"}:{}),
          references,comparison,...(structure?{structure}:{}),summary:review.summary,observations});
        return { content: [{ type: "text", text: review.summary }], details: { kind: "artifact_reviewed", workId, artifactId: artifact.id, revisionId: revision.id, targetHash: revision.checksum, measurements: measureSourceText(content), reviewedReferences: references, ...(comparison ? {comparison} : {}), ...(structure?{structure}:{}), path, observations } };
      });
    },
  }));
}
