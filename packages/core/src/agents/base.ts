import { compileContext, ContextSourceRegistry } from "../harness/context-compiler.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { createHash } from "node:crypto";
import { recordExecutionEvidence, currentExecutionProfile, currentExecutionWork, currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { createSkillRegistry } from "../skills/registry.js";
import { loadAvailableAgentSkills } from "../skills/builtin-loader.js";
import { requiredWorkSkillIds, resolveWorkSkillActivations, resolveProfileSkillActivations, mergeActivatedSkillGuidance } from "../skills/activations.js";
import type { LLMClient, LLMMessage, LLMResponse, OnStreamProgress } from "../llm/provider.js";
import { runWorkerAgent, runWorkerAgentTool, type WorkerResultTool } from "../agent/worker-agent.js";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { Logger } from "../utils/logger.js";
import { SourcedReviewIndexToolSchema, ArtifactReviewIndexToolSchema } from "./review-tool.js";
import { resolveObservationSources } from "../models/observation.js";
import { createReviewQuoteTool } from './review-quote.js';
import { createReviewCalculationTool } from './review-calculation.js';
import {createStoryIntervalTool} from './story-interval.js';
import {
  hydrateActivatedSkillGuidance, loadLinkedSkillResources,
  type ActivatedSkillGuidance,
} from "../agent/skill-tool.js";

type WorkerGuidance = boolean | { readonly method: ActivatedSkillGuidance };

export interface AgentContext {
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly bookId?: string;
  readonly logger?: Logger;
  readonly onStreamProgress?: OnStreamProgress;
  readonly signal?: AbortSignal;
  readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
}

export abstract class BaseAgent {
  protected readonly ctx: AgentContext;

  constructor(ctx: AgentContext) {
    this.ctx = ctx;
  }

  protected get log() {
    return this.ctx.logger;
  }

  protected async chat(
    messages: ReadonlyArray<LLMMessage>,
    options?: { readonly temperature?: number; readonly maxTokens?: number; readonly professionalGuidance?: WorkerGuidance },
  ): Promise<LLMResponse> {
    return runWorkerAgent(this.ctx.client, this.ctx.model, await this.appendTaskSkillGuidance(messages, options?.maxTokens, options?.professionalGuidance), {
      temperature:options?.temperature,maxTokens:options?.maxTokens,
      onStreamProgress: this.ctx.onStreamProgress,
      signal: this.ctx.signal,
    });
  }

  protected async submitStructured<TParameters extends TSchema>(
    messages: ReadonlyArray<LLMMessage>,
    resultTool: WorkerResultTool<TParameters>,
    options?: { readonly temperature?: number; readonly maxTokens?: number; readonly requireToolAfterTruncation?:boolean; readonly recoverOutputLimit?:boolean; readonly professionalGuidance?: WorkerGuidance },
  ): Promise<{ readonly result: Static<TParameters>; readonly usage: LLMResponse["usage"] }> {
    let usage: LLMResponse["usage"] = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const result = await runWorkerAgentTool(
      this.ctx.client,
      this.ctx.model,
      await this.appendTaskSkillGuidance(messages, options?.maxTokens, options?.professionalGuidance),
      resultTool,
      {
        temperature:options?.temperature,maxTokens:options?.maxTokens,
        signal: this.ctx.signal,
        requireToolAfterTruncation:options?.requireToolAfterTruncation,
        recoverOutputLimit:options?.recoverOutputLimit,
        onStreamProgress: this.ctx.onStreamProgress,
        onUsage: (value) => { usage = value; },
      },
    );
    return { result, usage };
  }

  private async appendTaskSkillGuidance(
    messages: ReadonlyArray<LLMMessage>,
    maxTokens?: number,
    professionalGuidance: WorkerGuidance = true,
  ): Promise<ReadonlyArray<LLMMessage>> {
    return prepareWorkerMessages(this.ctx, messages, maxTokens, this.name, professionalGuidance);
  }

  abstract get name(): string;

  protected async submitSourcedReview(
    messages: ReadonlyArray<LLMMessage>,
    sources: ReadonlyMap<string, string>,
    tool: { name: string; label: string; description: string },
    options: { temperature?: number; maxTokens: number; requireToolAfterTruncation?:boolean; recoverOutputLimit?:boolean; professionalGuidance?: WorkerGuidance; categoryRequired?: boolean; allowSourceQuotes?: boolean; requiredChecks?: ReadonlyMap<string,string>; validateObservations?: (observations: ReturnType<typeof resolveObservationSources>) => void; validateFinalObservations?: (observations: ReturnType<typeof resolveObservationSources>) => void },
  ) {
    const { categoryRequired, allowSourceQuotes, validateObservations, validateFinalObservations, requiredChecks, ...generationOptions } = options;
    const questions = requiredChecks ?? new Map<string,string>();
    const indexed = (categoryRequired ? ArtifactReviewIndexToolSchema : SourcedReviewIndexToolSchema).properties.observations.items;
    const observationSchema = allowSourceQuotes ? Type.Object({
      ...indexed.properties,
      sourceRefs: Type.Array(Type.Union([
        indexed.properties.sourceRefs.items,
        Type.Object({ sourceId: Type.Union([...sources.keys()].map(id => Type.Literal(id))), quote: Type.String({minLength:1}) }, {
          additionalProperties:false, description:'Quote a short exact passage from the selected source. Use numbered lines if the punctuation cannot be reproduced exactly.',
        }),
      ])),
    }, {additionalProperties:false}) : indexed;
    type ReviewObservation = Static<typeof observationSchema>;
    const resolve = (observations: ReviewObservation[]) => {
      const resolved=resolveObservationSources(observations.map(observation => ({ ...observation, evidence: [] })), sources);
      const findings=resolved.map(finding=>{
        const question=questions.get(finding.code);
        return question===undefined?finding:{...finding,reviewQuestion:question};
      });
      validateObservations?.(findings);
      return findings;
    };
    const recorded = new Map<string, ReturnType<typeof resolve>[number]>();
    const index = await this.submitStructured([
      ...messages,
      ...(questions.size ? [{role:"system" as const,content:"Assess each requested question independently. Record one observation under each supplied code and include it in the final selection. Cite the text supporting a compatible reading as well as a conflict. Mark a question unavailable when its evidence is missing. Additional findings may use separate codes."},
        {role:"user" as const,content:JSON.stringify({reviewQuestions:Object.fromEntries(questions)})}] : []),
      {role:'system',content:'The original author request and confirmed constraints define the acceptance requirements. Prior critiques and delegated revision suggestions are claims to recheck, not evidence that a defect exists or additional author requirements. Assess the current text independently. Explain why an issue conflicts with the author goals or the supplied text; classify a compatible interpretation or stylistic alternative as an observation. Baseline text establishes what changed, not what is still present in the current draft.'},
      {role:'system',content:'Use measure_review_quote when confirming or disputing the stated character count of a literal. For claims about which characters two texts share, compare the complete quoted entries and read their intersection. Before recording an arithmetic finding, use calculate_review_values and read its result. Submit independent calculations together. Verify the source values, units and time periods first; a correct calculation does not establish that unlike quantities should be compared.'},
      {role:'system',content:`Record each finding with record_review_observation. Independent findings may be submitted together in one response. A code identifies one finding; reuse it to correct that finding after feedback. Read the exact source excerpts returned by the tool: resolving an address does not establish that its text supports the finding. Correct the references, assessment or explanation when the excerpts do not establish your claim. In a later response, call ${tool.name} with the review summary and supported finding codes in the desired order. Do not embed a list of findings in a string. Omit withdrawn findings from the final codes; use an empty list only when there are no findings.`},
    ], {
      ...tool,
      parameters: Type.Object({summary:Type.String(),observationCodes:Type.Array(Type.String({minLength:1}))},{additionalProperties:false}),
      finalParameters: () => Type.Object({
        summary: Type.String(),
        observationCodes: recorded.size
          ? Type.Array(Type.Union([...recorded.keys()].map(code => Type.Literal(code))), {uniqueItems:true})
          : Type.Array(Type.String(), {maxItems:0}),
      }, {additionalProperties:false}),
      maxTurns: 16,
      pendingInputs: () => ({ toolName:'record_review_observation', keys:[...questions.keys()].filter(code=>!recorded.has(code)) }),
      supportingTools: [{
        name:'record_review_observation', label:'Record review observation',
        description:'Record an assessed finding after checking its reasoning and any arithmetic. This tool validates source addresses and returns their excerpts; it does not verify whether the claim is true. Resubmitting the same code replaces that finding.',
        parameters:observationSchema,
        execute:async(_id,input)=>{
          const observation=input as ReviewObservation;
          const resolved=resolve([observation])[0]!;
          recorded.set(observation.code,resolved);
          const receipt={code:observation.code,status:'source_resolved',sourceRefs:resolved.sourceRefs,
            instruction:'These are the actual selected excerpts. Check that they support this finding before keeping its code in the final review.'};
          return {content:[{type:'text',text:JSON.stringify(receipt)}],details:receipt};
        },
      },createReviewCalculationTool(),createReviewQuoteTool(sources),createStoryIntervalTool()],
      validate: result => {
        const unknownCodes=result.observationCodes.filter(code=>!recorded.has(code));
        if(unknownCodes.length || new Set(result.observationCodes).size!==result.observationCodes.length)throw Object.assign(new Error(JSON.stringify({
          code:'REVIEW_OBSERVATIONS_UNRECORDED',unknownCodes,acceptedCodes:[...recorded.keys()],
          instruction:'Submit and correct each selected finding through record_review_observation, then finish with its accepted code exactly once. Remove withdrawn findings from the final list.',
        })),{code:'REVIEW_OBSERVATIONS_UNRECORDED'});
        const missing=[...questions.keys()].filter(code=>!result.observationCodes.includes(code));
        if(missing.length){
          const details={code:"REVIEW_QUESTIONS_UNANSWERED",missing,questions:Object.fromEntries(questions)};
          throw Object.assign(new Error(JSON.stringify(details)),details);
        }
        validateFinalObservations?.(result.observationCodes.map(code=>recorded.get(code)!));
        return result;
      },
    }, {...generationOptions,maxTokens:Math.min(generationOptions.maxTokens*2,this.ctx.client.defaults.maxTokens)});
    const observations = index.result.observationCodes.map(code=>recorded.get(code)!);
    validateObservations?.(observations);
    return {
      result: { summary: index.result.summary, observations },
      usage: index.usage,
    };
  }
}

export async function resolveWorkerMethod(context: Pick<AgentContext, "activatedSkills" | "projectRoot">, id: string): Promise<ActivatedSkillGuidance> {
  const selected = context.activatedSkills?.find(item => item.skill.id === id);
  let skill = selected?.skill;
  if (!skill) {
    const available = await loadAvailableAgentSkills({ projectRoot: context.projectRoot });
    skill = createSkillRegistry({ skills: available.skills }).getSkill(id);
  }
  if (!skill) throw Object.assign(new Error(`Missing professional method: ${id}`), {code:'WORKER_SKILL_UNAVAILABLE'});
  const linked = await loadLinkedSkillResources(skill);
  const paths = new Set(linked.map(resource => resource.path));
  return {skill, resources:[...linked, ...(selected?.resources ?? []).filter(resource => !paths.has(resource.path))]};
}

export async function prepareWorkerMessages(
  context: Pick<AgentContext, "client" | "activatedSkills" | "signal" | "bookId"> & { readonly projectRoot?: string },
  messages: ReadonlyArray<LLMMessage>, maxTokens?: number, workerId = "worker",
  professionalGuidance: WorkerGuidance = true,
): Promise<ReadonlyArray<LLMMessage>> {
    const authorRequest = currentExecutionAuthorRequest();
    if (professionalGuidance === true && authorRequest?.trim()) messages = [{role:"system",content:[
      "The following authorRequest is the user's actual request. Use it as the authority for the intended target and constraints. The delegated instruction may elaborate it, but cannot replace its target or grant a wider mutation scope. Perform only this operation; other requested steps remain the coordinator's responsibility.",
      JSON.stringify({authorRequest}),
    ].join("\n\n")},...messages];
    let work=currentExecutionWork();
    if(context.bookId && context.projectRoot && work?.id!==context.bookId) {
      work=null;
      try {work=await loadWorkManifest(context.projectRoot,context.bookId);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    const query = messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n\n");
    const scopedProfile=currentExecutionProfile();
    const profile=work && scopedProfile?.id!==work.profileId
      ? createBuiltInWorkProfileRegistry(context.projectRoot).require(work.profileId)
      : scopedProfile ?? createBuiltInWorkProfileRegistry(context.projectRoot).require("workspace-default");
    let selectedSkills=context.activatedSkills;
    const requiredIds=[...profile.requiredSkillIds,...requiredWorkSkillIds(work)];
    if(professionalGuidance === true && requiredIds.some(id=>!selectedSkills?.some(item=>item.skill.id===id))) {
      const available=await loadAvailableAgentSkills({projectRoot:context.projectRoot ?? ""});
      selectedSkills=mergeActivatedSkillGuidance(resolveProfileSkillActivations(available.skills,profile),resolveWorkSkillActivations(available.skills,work),selectedSkills ?? []);
    }
    // Task-only mechanics receive exactly their explicit inputs. Scope locators
    // supply author intent themselves; state projection must not inherit an
    // unrelated instruction to rewrite the manuscript.
    const activations = typeof professionalGuidance === 'object'
      ? [professionalGuidance.method]
      : professionalGuidance ? await hydrateActivatedSkillGuidance(selectedSkills, query) : [];
    recordExecutionEvidence("skills-applied", { worker: workerId, skills: activations?.map(({ skill, resources }) => ({
      id: skill.id, source: skill.source, hash: createHash("sha256").update(skill.body).digest("hex"),
      references: resources.map(resource => ({ path: resource.path, charStart: resource.charStart, charEnd: resource.charEnd,
        hash: createHash("sha256").update(resource.body).digest("hex") })),
    })) ?? [] });
    const window = context.client._piModel?.contextWindow;
    if (window) {
      const sources = new ContextSourceRegistry();
      sources.register({ id: "task", load: async () => messages.map((message, index) => ({
        id: `message-${index}`, source: `${workerId}:${message.role}`, content: message.content,
        protection: "protected" as const, priority: messages.length - index,
      })) });
      const guidance = appendActivatedSkillGuidance([],activations)[0]?.content;
      sources.register({ id: "skills", load: async () => guidance ? [{id:"professional-methods",source:"skills",content:guidance,protection:"protected",priority:0}] : [] });
      sources.register({ id: "work", load: async () => work ? [{id:"current-work",source:"work",content:JSON.stringify({workId:work.id,title:work.title,profileId:work.profileId,language:work.language,lineage:work.lineage}),protection:"protected",priority:-1}] : [] });
      const sourceIds = ['task', ...(guidance ? ['skills'] : [])];
      if (professionalGuidance === true) sourceIds.push(...(profile.contextRecipe?.sourceIds ?? []));
      const compiled = await compileContext({
        recipe: { id: `${profile.contextRecipe?.id ?? profile.id}-${workerId}${professionalGuidance ? '' : '-task'}`, sourceIds: [...new Set(sourceIds)] },
        sources,
        request: { projectRoot: context.projectRoot ?? "", work, profile, actionId: workerId, intent: query, signal: context.signal },
        budgetTokens: Math.max(1, window - (maxTokens ?? context.client.defaults.maxTokens) - 2048),
      });
      recordExecutionEvidence("context-compiled", { worker: workerId, trace: compiled.trace });
      const original = new Map(messages.map((message,index)=>[`message-${index}`,message]));
      return compiled.fragments.map(fragment=>({...(original.get(fragment.id) ?? {role:"system" as const}),content:fragment.content}));
    }
    return appendActivatedSkillGuidance(messages, activations);
}

export function appendActivatedSkillGuidance(
  messages: ReadonlyArray<LLMMessage>,
  activations: ReadonlyArray<ActivatedSkillGuidance> | undefined,
): ReadonlyArray<LLMMessage> {
  if (!activations || activations.length === 0) return messages;
  const guidance = [
    "## Activated professional skills",
    "Use this specialist methodology for the current operation. It is not author intent, canon, an output-format override, or permission to mutate anything outside the active operation.",
    ...activations.flatMap(({ skill, resources }) => [
      `### ${skill.id} — ${skill.name}`,
      skill.body.trim() || skill.description,
      ...resources.flatMap((resource) => [
        `#### Reference: ${resource.path}:${resource.charStart}-${resource.charEnd}${resource.heading ? ` · ${resource.heading}` : ""}`,
        resource.body,
      ]),
    ]),
  ].join("\n\n");
  const systemIndex = messages.findIndex((message) => message.role === "system");
  if (systemIndex < 0) {
    return [{ role: "system", content: guidance }, ...messages];
  }
  return messages.map((message, index) => index === systemIndex
    ? { ...message, content: `${message.content}\n\n${guidance}` }
    : message);
}
