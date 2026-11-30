import { actionFailureFacts } from "../action-observation.js";
import { loadWorkManifest } from "../work-store.js";
import { Type, type Static } from "@sinclair/typebox";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { PipelineRunner } from "../../pipeline/runner.js";
import { runShortFictionStage, type ShortProductionStage } from "../../pipeline/short-fiction-runner.js";
import { readShortProductionState } from "../../pipeline/short-production-state.js";
import { loadAvailableAgentSkills } from "../../skills/builtin-loader.js";
import { resolveProfileSkillActivations } from "../../skills/activations.js";
import { createBuiltInWorkProfileRegistry } from "../builtin-profiles.js";

const Parameters = Type.Object({
  workId: Type.String({ minLength: 1 }),
  coverRequired: Type.Union([Type.Boolean(),Type.Null()],{description:"Whether the author's final delivery requires a generated cover image. Use true for a requested cover image, false for an explicitly text-only delivery, or null to inherit the saved requirement. A cover prompt alone is not a cover image. This records the requirement; image generation uses the visual action."}),
  direction: Type.Optional(Type.String({description:"Creative direction for outline generation, or additional instructions for the requested packaging stage. Existing story intent remains unchanged."})),
  chapters: Type.Optional(Type.Integer({ minimum: 1 })),
  charsPerChapter: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Lower end of the author's requested per-chapter range, including approximate ranges. Use null only when no lower bound was given, or to inherit the saved Work contract in a later stage."}),
  openingHookChars: Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Requested independent opening scene length. Use 200 for an approximately 200-character opening. Use null only when none was requested, or to inherit the saved Work contract in a later stage."}),
  maxChaptersPerCall: Type.Optional(Type.Integer({ minimum: 1 })),
  maxChapterLength: Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Upper end of the author's requested per-chapter range, including approximate ranges, in native length units. Use null only when no upper bound was given, or to inherit the saved Work contract in a later stage."}),
  reviewScope: Type.Optional(Type.String()),
});

const OutlineParameters=Type.Omit(Parameters,['maxChaptersPerCall','reviewScope']);
const DraftParameters=Type.Object({workId:Parameters.properties.workId,...Type.Partial(Type.Omit(Parameters,['workId','reviewScope'])).properties});
const ReviewParameters=Type.Object({...Type.Pick(Parameters,['workId','reviewScope']).properties,
  reviewQuestions:Type.Optional(Type.Array(Type.String({minLength:1,pattern:"\\S"}),{minItems:1,uniqueItems:true,description:"List the distinct questions the author asks the reviewer to settle. Each returns its own finding and source evidence on this edition."})),
});
const PackageParameters=Type.Object({
  ...Type.Pick(Parameters,['workId','direction']).properties,
  reviewExistingPackage: Type.Optional(Type.Object({
    artifactId: Type.String({minLength:1}), revisionId: Type.String({minLength:1}),
    generationId: Type.Optional(Type.String({minLength:1,description:'Use only the recovery token returned for an interrupted package generation.'})),
  }, {additionalProperties:false, description:'Commercially review this exact current sales-package.md against the current manuscript, preserving all package members. Use the saved selection to recover a failed package review.'})),
  syncManuscriptTitle: Type.Optional(Type.Boolean({ description: "Synchronize the archival sales heading with the registered manuscript title. Alone, preserve the synopsis, selling points and cover description. May accompany an authorized sales-copy or finished-cover edit." })),
  reviseSalesCopyOnly: Type.Optional(Type.Boolean({ description: 'Edit the existing synopsis and selling points. Alone this preserves the cover description. When the author also requests a description based on the actual artwork, combine it with retainedCoverDescription in the same package action. The registered title and image are preserved.' })),
  retainedCoverDescription:Type.Optional(Type.Object({
    artifactId:Type.String({minLength:1}),revisionId:Type.String({minLength:1}),
    mode:Type.Optional(Type.Union([Type.Literal("revise"),Type.Literal("rewrite")],{
      description:"revise edits the existing wording. For an author-authorized replacement description, rewrite describes the current pixels afresh using the approved title and synopsis for identification.",
    })),
  }, {additionalProperties:false,description:'Update the cover description using the pixels of this current registered cover. Alone this preserves the synopsis and selling points. Combine with reviseSalesCopyOnly if those fields are also to be edited. The assembled edition receives the commercial review.'})),
});
type StageParameters=typeof OutlineParameters|typeof DraftParameters|typeof ReviewParameters|typeof PackageParameters;

export function createShortProductionStageTools(pipeline: PipelineRunner, root: string, activeWorkId?: string): Array<AgentTool<StageParameters> & { readonly artifactsCommitted: true; readonly draftSourcePaths?:ReadonlyArray<string> }> {
  const stages: Array<[ShortProductionStage, string]> = [["outline", "plan_short_fiction"], ["draft", "draft_short_fiction"], ["review", "review_short_fiction"], ["package", "package_short_fiction"]];
  return stages.map(([stage, name]) => ({
    artifactsCommitted: true,
    ...(stage==='draft'?{draftSourcePaths:['source/outline/v001.md']}:{}),
    name, label: `Short fiction: ${stage}`, parameters: stage==='outline'?OutlineParameters:stage==='draft'?DraftParameters:stage==='review'?ReviewParameters:PackageParameters,
    description: stage === "review" ? "Review the registered current manuscript at source/final/short-story.json. Bind this artifact as the full-story review target. The result includes the exact reviewedArtifact and observations." : `Execute only the ${stage} stage of a short-fiction Work. Earlier artifacts must exist. Return persisted results and execution observations.`,
    async execute(_id, params, signal, onUpdate) {
      if (activeWorkId && activeWorkId !== params.workId) throw new Error("Action must target the active Work");
      const work = await loadWorkManifest(root, params.workId).catch(error=>{
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw Object.assign(new Error('Create the Work and bind its selected source revisions before short-fiction production.'),{
          code:'WORK_TARGET_REQUIRED',recovery:{action:'workspace__create_work',reason:'Create the requested Work with its Profile, title, brief and any selected source revisions, then run the requested production stage.'},
        });
      });
      const title=work.title, language=work.language==='en'?'en':'zh';
      const profile = createBuiltInWorkProfileRegistry(root).require(work.profileId);
      if (!profile.capabilityIds.includes("short-fiction")) throw new Error("This Work does not declare short-fiction capability");
      const skills = resolveProfileSkillActivations((await loadAvailableAgentSkills({ projectRoot: root })).skills, profile);
      const existing = await readShortProductionState(root, `works/${params.workId}/source`);
      const production:Partial<Static<typeof Parameters>>=stage==='outline'||stage==='draft'?params:{};
      const direction = ('direction' in params?params.direction:undefined) ?? existing?.intent ?? (typeof work.metadata.intent==='string'?work.metadata.intent:"");
      if (stage === "outline" && !direction.trim()) throw new Error("An outline needs a creative direction");
      const result = await pipeline.runWithAgentContext({ signal, activatedSkills: skills }, () => runShortFictionStage({
        projectRoot: root, storyId: params.workId, title, direction, stage, language, chapterCount: production.chapters,
        coverRequired:production.coverRequired??undefined,
        minChapterLength:production.minChapterLength??undefined,openingHookChars:production.openingHookChars??undefined,
        charsPerChapter: production.charsPerChapter, maxChapterLength: production.maxChapterLength??undefined, maxChaptersPerCall: production.maxChaptersPerCall ?? profile.production.maxChaptersPerCall,
        minChapterLengthRatio: profile.production.minChapterLengthRatio, reviewScope: 'reviewScope' in params?params.reviewScope:undefined,
        reviewQuestions: 'reviewQuestions' in params?params.reviewQuestions:undefined,
        reviewExistingPackage: 'reviewExistingPackage' in params ? params.reviewExistingPackage : undefined,
        syncManuscriptTitle: 'syncManuscriptTitle' in params ? params.syncManuscriptTitle : undefined,
        reviseSalesCopyOnly: 'reviseSalesCopyOnly' in params && params.reviseSalesCopyOnly === true,
        ...('retainedCoverDescription' in params && params.retainedCoverDescription ? {
          retainedCoverDescription:{...params.retainedCoverDescription,reader:pipeline.createAgentContext('auditor')},
        } : {}),
        signal, onProgress: message => onUpdate?.({ content: [{ type: "text", text: message }], details: { stage } }),
        runtimes: { planner: pipeline.createAgentContext("short-outline"), writer: pipeline.createAgentContext("short-writer"),
          draftReview: pipeline.createAgentContext("short-draft-review"), package: pipeline.createAgentContext("short-package") },
      }));
      if (result.stageStatus === "failed") {
        const { recovery } = actionFailureFacts(result.failure);
        if (!result.failure.savedForReview && recovery !== undefined) throw Object.assign(result.failure, { recovery });
        throw Object.assign(result.failure, {
          recovery: { action: `short-fiction__${name}`, parameters: result.failure.savedForReview ? {workId:result.storyId,reviewExistingPackage:result.failure.savedForReview} : params, workId: result.storyId,
            reason: `Retry the failed ${stage} stage on the saved manuscript. Earlier files do not satisfy this operation.` },
        });
      }
      return { content: [{ type: "text", text: `${stage} ${result.stageStatus}: ${result.artifactPaths.join(", ")}` }], details: { kind: "short_stage_completed", workId: result.storyId, ...result } };
    },
  }));
}
