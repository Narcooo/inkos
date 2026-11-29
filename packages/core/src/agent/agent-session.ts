import {resolveCoverDrawingMethod} from '../pipeline/short-cover-description.js';
import {createSourceBindingCheck,type CheckCreationSources} from './creation-source-binding.js';
import { authorStructuredEditReviewer, withStructuredEditReviewer } from "../harness/structured-edit-permission.js";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { actionFailureFacts } from "../harness/action-observation.js";
import { Agent } from "@mariozechner/pi-agent-core";
import { preserveToolArgumentTypes } from "./tool-arguments.js";
import { createTurnCompletionTool, TurnArtifactDeliveries, TURN_COMPLETION_GUIDANCE, TURN_COMPLETION_TOOL, type TurnCompletion } from "./turn-completion.js";
import {RequestDeliveryLedger,interpretDeliveryRequirements,createDeliveryRequirementsTool,REQUEST_DELIVERY_TOOL,type RequestDeliveryState} from './request-delivery.js';
import type { AgentEvent, AgentMessage } from "@mariozechner/pi-agent-core";
import { getModel, getEnvApiKey, createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import type {
  Model,
  Api,
  AssistantMessage,
  Context as PiContext,
  ImageContent,
  Message,
  SimpleStreamOptions,
  ToolResultMessage,
} from "@mariozechner/pi-ai";
import type { PipelineRunner } from "../pipeline/runner.js";
import {inspectMatchingShortRevision} from "../pipeline/short-fiction-runner.js";
import {
  CreativeEpisodeStore,
  CreativeHarnessRuntime,
  buildHarnessSystemPrompt,
  confirmedCapabilityBinding,
  createBuiltInWorkProfileRegistry,
  createCapabilityPiTools,
  capabilityActionId,
  capabilityToolName,
  createHarnessContextTransform,
  resolveSessionHarnessBinding,
  createProductionCapabilityRegistry,
  loadWorkManifest,
  type HarnessEpisodeHandle,
  type WorkManifest,
  type WorkProfile,
  type ActionResult,
  renderActionResultForAgent,
} from "../harness/index.js";
import {
  appendTranscriptEvents,
  readTranscriptEvents,
} from "../interaction/session-transcript.js";
import {
  adaptRestoredAgentMessagesForModel,
  restoreAgentMessagesFromTranscript,
} from "../interaction/session-transcript-restore.js";
import type { TranscriptEvent, TranscriptRole } from "../interaction/session-transcript-schema.js";
import type { PlayMode, SessionKind } from "../interaction/session.js";
import type { BookSession } from "../interaction/session.js";
import { transitionSessionToWork } from "../interaction/book-session-store.js";
import { samePlayChoice, type ActionPayload, type ActionSource, type RequestedIntent } from "../interaction/action-envelope.js";
import type { ContextCompressionCallback } from "../models/context-compression.js";
import {
  applyRequiredProfileSkills,
  applyRequiredWorkSkills,
  createSkillRegistry,
  loadAvailableAgentSkills,
  mergeActivatedSkillGuidance,
  resolveProfileSkillActivations,
  resolveWorkSkillActivations,
} from "../skills/index.js";
import { assertSafeBookId } from "../utils/book-id.js";
import { PlayStore } from "../play/play-store.js";
import {
  assistantInvokesSkill,
  createUseSkillTool,
  sanitizeSkillTurnMessage,
  type ActivatedSkillGuidance,
} from "./skill-tool.js";
import {previousDeliveryArchive} from "./archive-continuation.js";
import {existingSalesSource} from "../harness/package-field-edits.js";
import { recordExecutionEvidence, withExecutionEvidence } from "../harness/execution-evidence.js";
import { opaqueConversationId, runWithAgentTrajectory } from "../llm/agent-trajectory.js";
import { guardedPiNonStreaming, guardedPiStream } from "./pi-stream.js";
import { splitTextByEstimatedTokens } from "../llm/semantic-input.js";
import { estimateTextTokens } from "../llm/provider.js";
import { recoverInterruptedActionResults } from "./interrupted-request.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentSessionConfig {
  /** Unique session identifier (typically the BookSession id). */
  sessionId: string;
  /** Book ID, or null if in "new book" mode. */
  bookId: string | null;
  /** Studio conversation surface. Used to narrow the visible tools. */
  sessionKind?: SessionKind;
  /** Authoritative Work profile. Surface mapping is used only when omitted before a Work exists. */
  profileId?: string;
  /** Authoritative Work ID. Use null for a profile-scoped creation conversation with no Work yet. */
  workId?: string | null;
  /** Original request's Work revision inventory, retained by a trusted retry host. */
  baselineWork?: WorkManifest | null;
  /** Set by a trusted host for an explicit retry of an interrupted submission. */
  recoverIncompleteRequest?: boolean;
  /** Host-owned state from this exact failed request, never client-supplied scope. */
  deliveryState?: RequestDeliveryState;
  onDeliveryStateChange?: (state:RequestDeliveryState)=>Promise<void>;
  /** Play interaction mode chosen by the player at launch (guided = choice-only, open = free text). */
  playMode?: PlayMode;
  /** Where this turn came from. Button/slash turns can execute confirmed production actions. */
  actionSource?: ActionSource;
  /** Explicit user-confirmed action requested by the UI/command surface. */
  requestedIntent?: RequestedIntent;
  /** Creation-entry proposal schema. This narrows propose_action but grants no execution authority. */
  proposalAction?: RequestedIntent;
  /** Structured execution arguments confirmed by the UI/command surface. */
  actionPayload?: ActionPayload;
  /** User/UI-forced Agent Skills for this turn, e.g. @open-world-play. */
  requestedSkills?: ReadonlyArray<string>;
  /** Agent Skills explicitly disabled for this turn. */
  disabledSkills?: ReadonlyArray<string>;
  /** Language for the system prompt. */
  language: string;
  /** PipelineRunner for sub-agent tool delegation. */
  pipeline: PipelineRunner;
  /** Project root directory (all creative Works live under works/). */
  projectRoot: string;
  /** pi-ai Model to use, or provider+modelId to resolve via getModel. */
  model: Model<Api> | { provider: string; modelId: string };
  /** Optional API key. When omitted, falls back to env-based key lookup. */
  apiKey?: string;
  /** Use SSE when true; adapt a complete response into Pi events when false. */
  stream?: boolean;
  /** Optional HTTP proxy shared with the project LLM client. */
  proxyUrl?: string;
  /** Cancellation of a containing workflow also stops its continuation turn. */
  signal?: AbortSignal;
  /** Allow the read tool to read absolute paths outside projectRoot/works. Defaults to false; set INKOS_AGENT_ALLOW_SYSTEM_READ=1 to enable. */
  allowSystemFileRead?: boolean;
  /** Optional listener for streaming events (for SSE forwarding). */
  onEvent?: (event: AgentEvent) => void;
  /** Published only after the host durably commits a creation's execution target. */
  onWorkTransition?: (session: BookSession) => void;
  /** Optional listener for context compression lifecycle events. */
  onContextCompression?: ContextCompressionCallback;
  /** Attachments uploaded with this user turn. Text is injected as protected user context; images use pi-ai ImageContent. */
  attachments?: ReadonlyArray<AgentSessionAttachment>;
  /**
   * Status block for a production task running in the background of this session
   * (e.g. a confirmed short-fiction run). Appended to the system prompt so the
   * agent can answer progress questions instead of claiming nothing is running.
   * Changing this value evicts the cached Agent so the prompt stays current.
   */
  backgroundTaskContext?: string;
  /**
   * Remove book/artifact-mutating production tools from this turn's tool table
   * (a confirmed production task is already running in this session, so a
   * parallel chat turn must not mutate the same book concurrently). Read-style
   * tools, research/material tools, and propose_action stay available —
   * confirmed actions started via propose_action are gated host-side anyway.
   * Changing this value evicts the cached Agent so the tool table stays current.
   */
  suppressProductionTools?: boolean;
  /** Resume Pi after a host-confirmed capability completed outside the loop. */
  resumeAction?: {
    /** The original action is already in the transcript; this pair is model context only. */
    readonly replayOnly?: boolean;
    readonly toolCallId: string;
    readonly capabilityId: string;
    readonly actionId: string;
    readonly parameters: Record<string, unknown>;
    readonly result: ActionResult;
  };
}

export interface AgentSessionResult {
  /** Explicit main-agent outcome; independent of model transport completion. */
  completion?: TurnCompletion;
  /** Action failure history for the episode that explicitly reported a blocker. */
  blockedEpisode?: ReturnType<CreativeEpisodeStore["actionFailureHistory"]>;
  /** Host-owned transition after a creation action; consumed before returning to the surface. */
  workTransition?: AgentWorkTransition;
  /** Extracted text from the final assistant message. */
  responseText: string;
  /** Full raw Agent conversation history. */
  messages: AgentMessage[];
  /** Upstream model error surfaced by pi-agent-core, if the final assistant turn failed. */
  errorMessage?: string;
  errorCode?: string;
  /** Profile that governed this turn. */
  profileId: string;
  /** Work bound to this turn, if any. */
  workId: string | null;
}

export interface AgentSessionAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  readonly storedPath?: string;
  readonly text?: string;
  readonly image?: {
    readonly data: string;
    readonly mimeType: string;
  };
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

interface CachedAgent {
  turnCompletion?: TurnCompletion;
  activeActions: number;
  hasDelivery: boolean;
  deliveryFailed: boolean;
  artifactDeliveries: TurnArtifactDeliveries;
  requestDelivery: RequestDeliveryLedger;
  persistDelivery: ()=>Promise<void>;
  checkCreationSources: CheckCreationSources;
  ensureDelivery: (signal?:AbortSignal, finishing?:boolean)=>Promise<void>;
  pendingWorkTransition?: AgentWorkTransition;
  completedPlayScene?: string;
  agent: Agent;
  sessionId: string;
  projectRoot: string;
  bookId: string | null;
  sessionKind: SessionKind;
  profileId: string;
  workId: string | null;
  actionSource: NonNullable<AgentSessionConfig["actionSource"]>;
  requestedIntent: AgentSessionConfig["requestedIntent"];
  proposalAction: AgentSessionConfig["proposalAction"];
  actionPayloadKey: string;
  skillResolutionKey: string;
  turnSkills: Map<string, ActivatedSkillGuidance>;
  harnessRuntime: CreativeHarnessRuntime;
  episodeStore: CreativeEpisodeStore;
  currentEpisode: HarnessEpisodeHandle | null;
  playWorldExists: boolean;
  language: string;
  modelIdentity: string;
  apiKey: string | undefined;
  allowSystemFileRead: boolean;
  backgroundTaskContext: string | undefined;
  suppressProductionTools: boolean;
  currentAttachmentPaths: string[];
  lastCommittedSeq: number;
  lastActive: number;
}

const agentCache = new Map<string, CachedAgent>();
const agentSessionQueues = new Map<string, Promise<void>>();

function removeCachedAgent(key: string, cancelRunningEpisode = false): boolean {
  const entry = agentCache.get(key);
  if (!entry) return false;
  if (entry.currentEpisode && !cancelRunningEpisode) return false;
  if (cancelRunningEpisode && entry.currentEpisode) {
    try {
      entry.harnessRuntime.finishEpisode(entry.currentEpisode, "cancelled");
    } catch {
      // The episode may already be terminal; cache eviction must still finish.
    }
    entry.currentEpisode = null;
  }
  entry.episodeStore.close();
  return agentCache.delete(key);
}

/** TTL for cached agents: 5 minutes. */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Cleanup interval handle (lazy-started). */
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of agentCache) {
      if (entry.currentEpisode === null && now - entry.lastActive > CACHE_TTL_MS) {
        removeCachedAgent(id);
      }
    }
    // Stop the timer when nothing left to watch.
    if (agentCache.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }, 60_000); // run every 60 s
  // Allow the process to exit even if this timer is alive.
  if (cleanupTimer && typeof cleanupTimer === "object" && "unref" in cleanupTimer) {
    cleanupTimer.unref();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveModel(spec: AgentSessionConfig["model"]): Model<Api> {
  if (!spec) {
    throw new Error("Model is required but was undefined. Check LLM configuration.");
  }
  if (typeof spec === "object" && "id" in spec && "api" in spec) {
    // Already a Model object.
    return spec as Model<Api>;
  }
  const { provider, modelId } = spec as { provider: string; modelId: string };
  if (!provider || !modelId) {
    throw new Error(`Invalid model spec: provider=${provider}, modelId=${modelId}`);
  }
  return getModel(provider as any, modelId as any);
}

function envFlagEnabled(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (value === "1" || value.toLowerCase() === "true") return true;
  if (value === "0" || value.toLowerCase() === "false") return false;
  return defaultValue;
}

function agentModelIdentity(model: Model<Api>): string {
  return [
    model.api,
    model.provider,
    model.baseUrl ?? "",
    model.id,
  ].join("::");
}

function actionPayloadCacheKey(payload: ActionPayload | undefined): string {
  return payload ? JSON.stringify(payload) : "";
}

function skillResolutionCacheKey(value: {
  readonly usedSkills: ReadonlyArray<{
    readonly id: string;
    readonly source?: string;
    readonly body?: string;
  }>;
  readonly forcedSkillIds: ReadonlyArray<string>;
  readonly missingSkillIds: ReadonlyArray<string>;
  readonly disabledSkillIds: ReadonlyArray<string>;
  readonly availableSkills: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly body?: string;
    readonly baseDir?: string;
  }>;
}): string {
  return createHash("sha256").update(JSON.stringify({
    used: value.usedSkills.map((skill) => ({
      id: skill.id,
      source: skill.source,
      body: skill.body ?? "",
    })),
    forced: value.forcedSkillIds,
    missing: value.missingSkillIds,
    disabled: value.disabledSkillIds,
    available: value.availableSkills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      body: skill.body ?? "",
      baseDir: skill.baseDir ?? "",
    })),
  })).digest("hex");
}

function sessionQueueKey(projectRoot: string, sessionId: string): string {
  return `${projectRoot}\0${sessionId}`;
}

function agentCacheKey(projectRoot: string, sessionId: string): string {
  return sessionQueueKey(projectRoot, sessionId);
}

function buildAttachmentUserBlock(attachments: ReadonlyArray<AgentSessionAttachment> | undefined, language: string): string {
  if (!attachments?.length) return "";
  const isEn = language === "en";
  const lines = [
    isEn
      ? "\n\n## Uploaded Files (host-provided, user-authorized)"
      : "\n\n## 用户上传文件（宿主已接收，用户授权本轮使用）",
  ];
  for (const attachment of attachments) {
    lines.push(`\n### ${attachment.filename}`);
    lines.push(`- id: ${attachment.id}`);
    lines.push(`- mime: ${attachment.mimeType || "application/octet-stream"}`);
    lines.push(`- size: ${attachment.size}`);
    if (attachment.storedPath) lines.push(`- stored_path: ${attachment.storedPath}`);
    if (attachment.text) {
      lines.push(isEn ? "\nContent:" : "\n内容：");
      lines.push("```");
      lines.push(attachment.text);
      lines.push("```");
    } else if (attachment.image) {
      lines.push(isEn ? "- image: attached as multimodal input" : "- 图片：已作为多模态输入附加");
    } else {
      lines.push(isEn
        ? "- content: stored by the host; use workspace__read with stored_path when the task needs it"
        : "- 内容：宿主已保存；任务需要时使用 workspace__read 读取 stored_path");
    }
  }
  return lines.join("\n");
}

function attachmentImages(attachments: ReadonlyArray<AgentSessionAttachment> | undefined): ImageContent[] {
  return (attachments ?? [])
    .filter((attachment) => attachment.image)
    .map((attachment) => ({
      type: "image",
      data: attachment.image!.data,
      mimeType: attachment.image!.mimeType,
    }));
}

export function turnHasObservableOutcome(messages: ReadonlyArray<AgentMessage>): boolean {
  return messages.some((message) => {
    if (!message || typeof message !== "object" || !("role" in message)) return false;
    const role = (message as { role?: unknown }).role;
    if (role === "toolResult") return true;
    if (role !== "assistant" || !("content" in message)) return false;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => {
      if (!block || typeof block !== "object" || !("type" in block)) return false;
      const typed = block as { type?: unknown; text?: unknown };
      return typed.type === "toolCall"
        || (typed.type === "text" && typeof typed.text === "string" && typed.text.trim().length > 0);
    });
  });
}

async function runInAgentSessionQueue<T>(
  projectRoot: string,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = sessionQueueKey(projectRoot, sessionId);
  const previous = agentSessionQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => gate);
  agentSessionQueues.set(key, queued);

  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (agentSessionQueues.get(key) === queued) {
      agentSessionQueues.delete(key);
    }
  }
}

async function latestCommittedSeq(projectRoot: string, sessionId: string): Promise<number> {
  const events = await readTranscriptEvents(projectRoot, sessionId);
  return events
    .filter((event) => event.type === "request_committed")
    .reduce((max, event) => Math.max(max, event.seq), 0);
}

function transcriptRoleForMessage(message: AgentMessage): TranscriptRole | null {
  if (!message || typeof message !== "object" || !("role" in message)) return null;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult" || role === "system"
    ? role
    : null;
}

function firstToolCallId(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object" || !("content" in message)) return undefined;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const block = content.find(
    (item): item is { type: "toolCall"; id: string } =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "toolCall" &&
      typeof (item as { id?: unknown }).id === "string",
  );
  return block?.id;
}

function toolCallIdForMessage(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if ((message as { role?: unknown }).role === "toolResult") {
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    return typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
  }
  return firstToolCallId(message);
}

function messageTimestamp(message: AgentMessage): number {
  if (message && typeof message === "object") {
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0) {
      return Math.floor(timestamp);
    }
  }
  return Date.now();
}

async function ensureSessionCreatedEvent(
  projectRoot: string,
  sessionId: string,
  bookId: string | null,
  sessionKind?: SessionKind,
  profileId?: string,
  workId?: string | null,
): Promise<void> {
  await appendTranscriptEvents(projectRoot, sessionId, ({ events, nextSeq }) => {
    if (events.some((event) => event.type === "session_created")) return [];

    const now = Date.now();
    return [{
      type: "session_created",
      version: 1,
      sessionId,
      seq: nextSeq,
      timestamp: now,
      bookId,
      ...(sessionKind ? { sessionKind } : {}),
      ...(profileId ? { profileId } : {}),
      ...(workId !== undefined ? { workId } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
    }];
  });
}

async function appendAgentTranscriptEvent(
  projectRoot: string,
  sessionId: string,
  buildEvent: (seq: number) => TranscriptEvent,
): Promise<TranscriptEvent> {
  const events = await appendTranscriptEvents(projectRoot, sessionId, ({ nextSeq }) => [
    buildEvent(nextSeq),
  ]);
  const event = events[0];
  if (!event) throw new Error(`Failed to append transcript event for session "${sessionId}"`);
  return event;
}

/**
 * Extract readable text from an AssistantMessage's content array.
 * Filters out tool-call blocks; concatenates text blocks.
 */
function extractTextFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("");
}

function lastAssistantMessage(messages: AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && typeof msg === "object" && "role" in msg && (msg as { role?: unknown }).role === "assistant") {
      return msg as AssistantMessage;
    }
  }
  return undefined;
}

const ZERO_PI_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Run a host-selected tool through the registered capability and normal chat event stream. */
async function executeSelectedSessionAction(
  agent: Agent, model: Model<Api>, capabilityId: string, actionId: string, args: Record<string, string>,
  instruction: string, signal: AbortSignal | undefined, publish: (event: AgentEvent) => Promise<void>,
) {
  const toolName = capabilityToolName(capabilityId, actionId);
  const tool = agent.state.tools.find(candidate => candidate.name === toolName);
  if (!tool) throw Object.assign(new Error("The selected action is unavailable in the current Work."), { code: "SESSION_ACTION_UNAVAILABLE" });
  const toolCallId = randomUUID();
  const append = async (message: Message) => {
    agent.state.messages.push(message);
    await publish({ type: "message_end", message });
  };
  await append({ role: "user", content: instruction, timestamp: Date.now() });
  await append({
    role: "assistant", api: model.api, provider: "inkos", model: "studio-action", usage: ZERO_PI_USAGE,
    stopReason: "toolUse", timestamp: Date.now(), content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
  });
  await publish({ type: "tool_execution_start", toolName, toolCallId, args });
  const finish = async (result: Awaited<ReturnType<typeof tool.execute>>, isError: boolean) => {
    await publish({ type: "tool_execution_end", toolName, toolCallId, result, isError });
    await append({ role: "toolResult", toolName, toolCallId, ...result, isError, timestamp: Date.now() });
  };
  let result: Awaited<ReturnType<typeof tool.execute>>;
  try {
    result = await tool.execute(toolCallId, args, signal, partialResult =>
      publish({ type: "tool_execution_update", toolName, toolCallId, args, partialResult }));
  } catch (error) {
    const failure = actionFailureFacts(error);
    try {
      await finish({ content: [{type:"text", text:failure.message}], details:failure }, true);
    } catch (recordError) {
      throw new AggregateError([error, recordError], "Selected action failed and its result could not be recorded.");
    }
    throw error;
  }
  await finish(result, false);
}

function resumedActionMessages(
  model: Model<Api>,
  action: NonNullable<AgentSessionConfig["resumeAction"]>,
): readonly [AssistantMessage, ToolResultMessage<ActionResult & { displayText: string }>] {
  const toolName = capabilityToolName(action.capabilityId, action.actionId);
  const timestamp = Date.now();
  return [
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: action.toolCallId,
        name: toolName,
        arguments: action.parameters,
      }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_PI_USAGE,
      stopReason: "toolUse",
      timestamp,
    },
    {
      role: "toolResult",
      toolCallId: action.toolCallId,
      toolName,
      content: [{ type: "text", text: renderActionResultForAgent(action.result) }],
      details: { ...action.result, displayText: action.result.content ?? action.result.summary },
      isError: false,
      timestamp: timestamp + 1,
    },
  ];
}

export async function compileHarnessContextText(input: {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly stream: boolean;
  readonly proxyUrl?: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const outputBudget = Math.min(input.maxTokens, 4096);
  const contextWindow = Number.isFinite(input.model.contextWindow) && input.model.contextWindow > 0
    ? input.model.contextWindow : 32_000;
  const inputBudget = Math.max(256, contextWindow - outputBudget - estimateTextTokens(input.systemPrompt) - 2048);
  const chunks = splitTextByEstimatedTokens(input.userPrompt, inputBudget);
  if (chunks.length > 1) {
    const summaries: string[] = [];
    for (const chunk of chunks) summaries.push(await compileHarnessContextText({
      ...input, userPrompt: chunk, maxTokens: Math.max(1, Math.floor(outputBudget / chunks.length)),
    }));
    return compileHarnessContextText({...input,userPrompt:summaries.join("\n\n"),maxTokens:outputBudget});
  }
  // Compilation consumes quoted history as data. It is a single Pi model call,
  // not an action loop that may execute or retry tools found in that history.
  const context: PiContext = {systemPrompt:input.systemPrompt,tools:[],messages:[
    {role:'user',content:input.userPrompt,timestamp:Date.now()},
  ]};
  const options = {maxTokens:outputBudget,signal:input.signal,toolChoice:'none' as const,
    apiKey:input.apiKey ?? getEnvApiKey(input.model.provider)};
  const stream = input.stream ? guardedPiStream(input.model,context,options)
    : guardedPiNonStreaming(input.model,context,options,input.proxyUrl);
  const final = await stream.result();
  if(final.stopReason==='error'||final.stopReason==='aborted')throw new Error(final.errorMessage??'Context compilation failed');
  if(final.stopReason==='toolUse'||final.content.some(part=>part.type==='toolCall')) {
    throw Object.assign(new Error('Context compilation returned an unexpected tool call'),{code:'CONTEXT_UNEXPECTED_TOOL_CALL'});
  }
  const text = final.content.filter((part):part is Extract<(typeof final.content)[number],{type:'text'}>=>part.type==='text')
    .map(part=>part.text).join('').trim();
  if(!text)throw Object.assign(new Error('Context compilation returned no text'),{code:'CONTEXT_EMPTY_RESULT'});
  return text;
}

function assistantErrorMessage(message: AssistantMessage | undefined): string | undefined {
  return message &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    message.errorMessage
      ? message.errorMessage
      : undefined;
}

export function convertAgentMessagesForModel(messages: AgentMessage[]): Message[] {
  return messages.flatMap((message): Message[] => {
    if (!message || typeof message !== "object" || !("role" in message)) return [];
    const raw = message as { role?: unknown; content?: unknown };
    if (raw.role === "user" || raw.role === "assistant" || raw.role === "toolResult") {
      return [message as Message];
    }
    return [];
  });
}

/**
 * Extract thinking/reasoning text from an AssistantMessage's content array.
 */
function extractThinkingFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c: any) => c.type === "thinking")
    .map((c: any) => c.thinking ?? "")
    .join("");
}

/**
 * Flatten the Agent's in-memory messages to plain `{ role, content }` pairs
 * suitable for BookSession persistence.
 */
function agentMessagesToPlain(
  messages: AgentMessage[],
): Array<{ role: string; content: string; thinking?: string }> {
  const out: Array<{ role: string; content: string; thinking?: string }> = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !("role" in msg)) continue;

    const m = msg as { role: string; [k: string]: any };

    if (m.role === "user") {
      const content = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((c: any) => c.type === "text")
              .map((c: any) => c.text)
              .join("")
          : "";
      if (content) out.push({ role: "user", content });
    } else if (m.role === "assistant") {
      const text = extractTextFromAssistant(m as AssistantMessage);
      const thinking = extractThinkingFromAssistant(m as AssistantMessage);
      if (text || thinking) {
        const entry: { role: string; content: string; thinking?: string } = { role: "assistant", content: text };
        if (thinking) entry.thinking = thinking;
        out.push(entry);
      }
    }
    // ToolResult messages are internal; skip them for persistence.
  }
  return out;
}

// ---------------------------------------------------------------------------
async function loadSurfaceWork(
  projectRoot: string,
  workId: string | null,
): Promise<WorkManifest | null> {
  if (!workId) return null;
  try {
    return await loadWorkManifest(projectRoot, workId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isHostConfirmedAction(
  actionSource: NonNullable<AgentSessionConfig["actionSource"]>,
  requestedIntent: AgentSessionConfig["requestedIntent"],
): boolean {
  return Boolean(
    requestedIntent
    && (actionSource === "button" || actionSource === "slash"),
  );
}

function agentOutputBudget(model: Model<Api>): number {
  return Math.min(8192, typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : 4096);
}

function agentContextBudget(model: Model<Api>): number {
  const contextWindow = typeof model.contextWindow === "number" && model.contextWindow > 0
    ? model.contextWindow
    : 32_000;
  const reservedOutput = agentOutputBudget(model);
  const transportOverhead = Math.max(2048, Math.floor(contextWindow * 0.05));
  return Math.max(2000, contextWindow - reservedOutput - transportOverhead);
}

function isAbortLike(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError";
}

/**
 * Run a single conversation turn within a cached Agent session.
 *
 * If the session already exists in the cache, reuses the Agent (with its full
 * in-memory message history including tool calls). Otherwise creates a new
 * Agent from the canonical session transcript.
 */
export async function runAgentSession(
  config: AgentSessionConfig,
  userMessage: string,
): Promise<AgentSessionResult> {
  return runInAgentSessionQueue(config.projectRoot, config.sessionId, async () => {
    const attachmentBlock = buildAttachmentUserBlock(config.attachments, config.language);
    const transcriptInput = attachmentBlock ? `${userMessage}${attachmentBlock}` : userMessage;
    let savedDelivery=config.deliveryState;
    if(!savedDelivery){
      const history=await readTranscriptEvents(config.projectRoot,config.sessionId);
      const latest=[...history].reverse().find(event=>event.type==='request_started');
      if(latest?.type==='request_started'&&latest.input===transcriptInput && samePlayChoice(latest.playChoice, config.actionPayload?.playChoice)
        &&(config.recoverIncompleteRequest||!history.some(event=>event.type==='request_committed'&&event.requestId===latest.requestId))){
        const recorded=[...history].reverse().find(event=>event.type==='request_delivery'&&event.requestId===latest.requestId);
        if(recorded?.type==='request_delivery')savedDelivery=recorded.state;
      }
    }
    const delivery=new RequestDeliveryLedger(config.resumeAction&&savedDelivery?savedDelivery.authorRequest:userMessage,savedDelivery);
    if (savedDelivery && config.baselineWork) delivery.reopenCheckpointBindings(config.baselineWork);
    const artifacts=new TurnArtifactDeliveries();
    const recovery = config.recoverIncompleteRequest && !config.actionPayload?.playChoice
      ? await recoverInterruptedActionResults(config.projectRoot, config.sessionId, transcriptInput, config.sessionKind)
      : {completed:[], partial:[]};
    for (const action of recovery.completed) {
      artifacts.observe(action.result, action.parameters);
      await delivery.record(config.projectRoot, action.result.operationReceipts ?? [], action.result.artifacts);
    }
    // Current outputs attest only the individual edits. A partially superseded
    // operation supplies neither a completion receipt nor a replay action.
    for (const action of recovery.partial) {
      await delivery.record(config.projectRoot, [], action.current);
    }
    const latestRecovered = recovery.completed.at(-1);
    let currentConfig = config;
    if (latestRecovered || recovery.partial.length) {
      currentConfig = {
        ...config,
        ...(latestRecovered && !config.resumeAction ? {resumeAction:{
          replayOnly:true, toolCallId:`recovered-operation-${randomUUID()}`,
          capabilityId:latestRecovered.toolName.split('__')[0]!,
          actionId:latestRecovered.toolName.split('__')[1]!,
          parameters:latestRecovered.parameters as Record<string,unknown>,
          result:latestRecovered.result,
        }} : {}),
        backgroundTaskContext: [config.backgroundTaskContext,
          "This submission resumes an interrupted request. Recovered operations have verified outputs. Compare their versioned receipts with the author's request and current Work. When an operation already covers the intended edition, bind its sources to the outstanding steps with bind_delivery_sources and check completion. Reperform an operation if the scope or edition differs.",
          JSON.stringify({recoveredOperations:recovery.completed.map(({toolName,result}) => ({
            tool:toolName, outputs:result.artifacts, ...(result.operationReceipts?.length ? {receipts:result.operationReceipts} : {}),
          })), partialOutputChecks:recovery.partial}),
          "Continue only unfinished requested work.",
        ].filter(Boolean).join('\n\n'),
      };
    }
    const visited = new Set<string>();
    let result = await runAgentSessionUnlocked(currentConfig, userMessage, delivery, artifacts);
    while (result.workTransition && !result.errorMessage) {
      const transition = result.workTransition;
      const scene = completedInteractiveScene(transition.action.capabilityId, transition.action.result);
      if (scene !== undefined && delivery.declared && !delivery.hasRequirements) {
        removeCachedAgent(agentCacheKey(config.projectRoot, config.sessionId));
        return {...result,workTransition:undefined,workId:transition.work.id,profileId:transition.work.profileId,responseText:scene};
      }
      if (visited.has(transition.work.id)) throw Object.assign(new Error("Repeated Work binding transition"), { code: "WORK_BINDING_CYCLE" });
      visited.add(transition.work.id);
      removeCachedAgent(agentCacheKey(config.projectRoot, config.sessionId));
      currentConfig = {
        ...currentConfig,
        baselineWork: currentConfig.baselineWork === undefined ? null : currentConfig.baselineWork,
        workId: transition.work.id,
        profileId: transition.work.profileId,
        bookId: transition.work.profileId === "longform-novel" ? transition.work.id : null,
        sessionKind: "work", actionSource: "free-text", requestedIntent: undefined,
        proposalAction: undefined, actionPayload: undefined,
        resumeAction: transition.action,
      };
      result = await runAgentSessionUnlocked(currentConfig, userMessage,delivery,artifacts);
    }
    return result;
  });
}

interface AgentWorkTransition {
  readonly work: WorkManifest;
  readonly action: NonNullable<AgentSessionConfig["resumeAction"]>;
}

const WORK_CREATION_ACTIONS = new Set([
  "create_work", "create_book", "short_fiction_run", "short_run", "script_create", "storyboard_create",
  "interactive_film_create", "translation_create", "fanfic_create", "fanfic_init", "continuation_import",
  "spinoff_create", "imitation_create", "style_imitation", "play_start",
]);

function completedInteractiveScene(capabilityId: string, result: ActionResult): string | undefined {
  if (capabilityId !== "interactive-world" || result.status !== "success") return undefined;
  const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : undefined;
  return data?.presentation === "immersive-scene" && typeof data.sceneText === "string" && data.sceneText.trim()
    ? data.sceneText : undefined;
}

function stopForWorkTransition(model: Model<Api>) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content: [], api: model.api,
    provider: model.provider, model: model.id, usage: ZERO_PI_USAGE, stopReason: "stop", timestamp: Date.now() };
  stream.push({ type: "done", reason: "stop", message });
  stream.end(message);
  return stream;
}

function currentTurnCompletion(cached: CachedAgent): TurnCompletion | undefined {
  return cached.turnCompletion;
}

function canCompletePlayScene(cached:CachedAgent|undefined|null):cached is CachedAgent&{completedPlayScene:string}{
  return !!cached&&cached.completedPlayScene!==undefined&&cached.requestDelivery.declared&&!cached.requestDelivery.hasRequirements;
}

async function runAgentSessionUnlocked(
  config: AgentSessionConfig,
  userMessage: string,
  requestDelivery:RequestDeliveryLedger,
  artifactDeliveries:TurnArtifactDeliveries,
): Promise<AgentSessionResult> {
  const { sessionId, language, pipeline, projectRoot, onEvent, onContextCompression } = config;
  // Normalize at the entry point so downstream comparisons, closures, and
  // fs paths never see `undefined`. The type is already `string | null`, but
  // some callers may bypass the type system (e.g. `activeBookId ?? null` gets
  // skipped) and we don't want that to (a) throw in path.join or (b) trigger
  // a spurious cache eviction because `null !== undefined`.
  const bookId: string | null = config.bookId ? assertSafeBookId(config.bookId) : null;
  const sessionKind: SessionKind = config.sessionKind ?? (bookId ? "book" : "chat");
  const playMode = config.playMode;
  const actionSource = config.actionSource ?? "free-text";
  const requestedIntent = config.requestedIntent;
  const proposalAction = config.proposalAction;
  const actionPayload = config.actionPayload;
  const actionPayloadKey = actionPayloadCacheKey(actionPayload);
  const configuredSkills = await loadAvailableAgentSkills({ projectRoot });
  const skillRegistry = createSkillRegistry({ skills: configuredSkills.skills });
  const skillResolution = skillRegistry.resolveSkills({
    requestedSkills: config.requestedSkills,
    disabledSkills: config.disabledSkills,
  });
  const model = resolveModel(config.model);
  const requestedModelIdentity = `${agentModelIdentity(model)}|stream:${config.stream ?? true}|proxy:${config.proxyUrl ?? ""}`;
  const allowSystemFileRead = config.allowSystemFileRead ?? envFlagEnabled(process.env.INKOS_AGENT_ALLOW_SYSTEM_READ, false);
  const suppressProductionTools = config.suppressProductionTools ?? false;
  const profiles = createBuiltInWorkProfileRegistry(projectRoot);
  const surfaceBinding = resolveSessionHarnessBinding({ sessionKind, bookId, sessionId });
  const workId = config.workId === undefined
    ? surfaceBinding.workId
    : config.workId;
  const work = await loadSurfaceWork(projectRoot, workId);
  if (work && config.profileId && work.profileId !== config.profileId) {
    throw new Error(`Work "${work.id}" uses profile "${work.profileId}", not "${config.profileId}"`);
  }
  const profileId = work?.profileId ?? config.profileId ?? surfaceBinding.profileId;
  const profile = profiles.require(profileId);
  const effectiveSkillResolution = applyRequiredWorkSkills(
    applyRequiredProfileSkills(skillResolution, profile),
    work,
  );
  const skillResolutionKey=skillResolutionCacheKey(effectiveSkillResolution)+JSON.stringify(profile);
  const playWorldId = profile.capabilityIds.includes("interactive-world") ? (workId ?? sessionId) : null;
  const playWorldExists = playWorldId
    ? await new PlayStore(projectRoot).hasPlayableOpening(playWorldId, "main")
    : false;
  const playChoice = actionPayload?.playChoice;
  if (playChoice && (actionSource !== "button" || !work || !playWorldId || requestedIntent
      || Object.keys(actionPayload).length !== 1 || config.attachments?.length || config.resumeAction)) {
    throw Object.assign(new Error("A scene choice requires a button bound to one playable Work."), { code: "PLAY_CHOICE_SCOPE_INVALID" });
  }
  const cacheKey = agentCacheKey(projectRoot, sessionId);

  // ----- Resolve or create Agent -----
  let cached = agentCache.get(cacheKey);
  let currentCommittedSeq: number | undefined;

  if (cached) {
    currentCommittedSeq = await latestCommittedSeq(projectRoot, sessionId);
    // Evict and rebuild if model protocol identity OR bookId changed. Both are
    // captured into the Agent at construction time (model via initialState,
    // bookId via closures in systemPrompt / tools / transformContext), so a
    // mismatch means the cached Agent would keep using stale context.
    const modelChanged = cached.modelIdentity !== requestedModelIdentity;
    const projectRootChanged = cached.projectRoot !== projectRoot;
    const bookChanged = cached.bookId !== bookId;
    const sessionKindChanged = cached.sessionKind !== sessionKind;
    const profileChanged = cached.profileId !== profileId || cached.workId !== workId;
    const actionSourceChanged = cached.actionSource !== actionSource;
    const requestedIntentChanged = cached.requestedIntent !== requestedIntent;
    const proposalActionChanged = cached.proposalAction !== proposalAction;
    const actionPayloadChanged = cached.actionPayloadKey !== actionPayloadKey;
    const skillResolutionChanged = cached.skillResolutionKey !== skillResolutionKey;
    const languageChanged = cached.language !== language;
    const apiKeyChanged = cached.apiKey !== config.apiKey;
    const readPermissionChanged = cached.allowSystemFileRead !== allowSystemFileRead;
    const playWorldChanged = cached.playWorldExists !== playWorldExists;
    const backgroundTaskContextChanged = cached.backgroundTaskContext !== config.backgroundTaskContext;
    const suppressProductionToolsChanged = cached.suppressProductionTools !== suppressProductionTools;
    const transcriptChanged = cached.lastCommittedSeq !== currentCommittedSeq;

    if (
      modelChanged ||
      projectRootChanged ||
      bookChanged ||
      sessionKindChanged ||
      profileChanged ||
      actionSourceChanged ||
      requestedIntentChanged ||
      proposalActionChanged ||
      actionPayloadChanged ||
      skillResolutionChanged ||
      languageChanged ||
      apiKeyChanged ||
      readPermissionChanged ||
      playWorldChanged ||
      backgroundTaskContextChanged ||
      suppressProductionToolsChanged ||
      transcriptChanged
    ) {
      removeCachedAgent(cacheKey);
      cached = undefined;
    }
  }

  if (!cached) {
    const restoredHistory = await restoreAgentMessagesFromTranscript(projectRoot, sessionId, sessionKind);
    const initialAgentMessages = adaptRestoredAgentMessagesForModel(restoredHistory, model);
    const turnSkills = new Map<string, ActivatedSkillGuidance>(
      effectiveSkillResolution.usedSkills.map((skill) => [skill.id, { skill, resources: [] }]),
    );
    const profileSkills = (targetProfileId: string, includeRecommended = false) => (
      resolveProfileSkillActivations(
        skillResolution.availableSkills,
        profiles.require(targetProfileId),
        { includeRecommended },
      )
    );
    const workSkills = resolveWorkSkillActivations(skillResolution.availableSkills, work);
    const allowIntentSkillSelection = actionSource === "free-text"
      && skillResolution.forcedSkillIds.length === 0;
    const intentSkillTool = allowIntentSkillSelection
      ? createUseSkillTool({
          registry: skillRegistry,
          disabledSkillIds: skillResolution.disabledSkillIds,
          onActivate: (activation) => turnSkills.set(activation.skill.id, activation),
        })
      : undefined;
    const coverDrawingMethod=work && profile.capabilityIds.includes("visual")
      ? await resolveCoverDrawingMethod(projectRoot,skillResolution.disabledSkillIds.includes("inkos-story-cover")) : undefined;
    const capabilities = createProductionCapabilityRegistry({
      coverDrawingMethod,
      requiredStorySourceQuote: () => cached!.requestDelivery.coverStorySourceQuote,
      checkCreationSources:(target,refs,signal)=>cached!.checkCreationSources(target,refs,signal),
      confirmedCreation: isHostConfirmedAction(actionSource, requestedIntent),
      pipeline,
      projectRoot,
      sessionId,
      profileId,
      proposalAction,
      work,
      language,
      actionPayload,
      playMode,
      playWorldExists,
      sameSessionProposal: profileId !== "workspace-default",
      allowSystemFileRead,
      intentSkillTool,
      requestedSkillIds: () => [...turnSkills.keys()],
      attachmentPaths: () => cached?.currentAttachmentPaths ?? [],
      activeSkills: () => [...turnSkills.values()],
      workerSkills: (agent) => {
        if (agent === "architect" || agent === "writer") {
          return mergeActivatedSkillGuidance(profileSkills("longform-novel"), workSkills);
        }
        if (agent === "auditor" || agent === "reviser") {
          return mergeActivatedSkillGuidance(profileSkills("longform-novel", true), workSkills);
        }
        return [];
      },
      profileSkills,
      skillActivations: (...skillIds) => skillIds.flatMap((id) => {
        const skill = skillResolution.availableSkills.find((candidate) => candidate.id === id);
        return skill ? [{ skill, resources: [] }] : [];
      }),
      interactiveFilmAuthoring: profileId === "interactive-film" && work !== null,
    });
    const episodeStore = new CreativeEpisodeStore(join(projectRoot, ".inkos", "harness.sqlite"));
    const harnessRuntime = new CreativeHarnessRuntime(projectRoot, capabilities, profiles, episodeStore);
    const confirmedCapabilityAction = isHostConfirmedAction(actionSource, requestedIntent) && requestedIntent
      ? confirmedCapabilityBinding(requestedIntent)
      : undefined;
    const entryCreation = !work && proposalAction ? confirmedCapabilityBinding(proposalAction) : undefined;
    const agentTools = createCapabilityPiTools({
      registry: capabilities,
      profile,
      includeAction: (capabilityId, action) => {
        // Author-driven changes use the scoped revision action. The raw commit
        // primitive remains available to explicit callers and domain tools.
        const rawCommit = capabilityId === "workspace" && action.id === "replace_work_artifact"
          || capabilityId === "longform" && ["patch_chapter_text", "replace_chapter_text"].includes(action.id);
        if (rawCommit && !(confirmedCapabilityAction?.capabilityId === capabilityId && confirmedCapabilityAction.actionId === action.id)) return false;
        if (confirmedCapabilityAction) {
          return capabilityId === confirmedCapabilityAction.capabilityId && action.id === confirmedCapabilityAction.actionId;
        }
        if (entryCreation && (WORK_CREATION_ACTIONS.has(action.id) || (capabilityId==="visual" && action.id==="generate_cover"))) {
          return capabilityId===entryCreation.capabilityId && action.id===entryCreation.actionId && action.requiresConfirmation!==true;
        }
        return action.requiresConfirmation !== true;
      },
      executeAction: async (capabilityId, actionId, parameters, signal, onUpdate) => {
        if (!cached) throw new Error("Creative harness session is unavailable.");
        cached.turnCompletion = undefined;
        const ephemeral = cached.currentEpisode === null;
        const handle = cached.currentEpisode ?? cached.harnessRuntime.startEpisode({
          profileId: cached.profileId,
          work,
        });
        cached.activeActions++;
        try {
          if(capabilities.resolve(capabilityId,actionId).action.risk!=='read')await cached.ensureDelivery(signal);
          if(capabilityId==="workspace" && actionId==="export_work_package")await cached.requestDelivery.requireArchiveSelection(projectRoot,cached.workId,parameters);
          const draftSources=capabilities.resolve(capabilityId,actionId).action.draftSourcePaths;
          if(draftSources?.length&&cached.workId){
            try{await cached.requestDelivery.requireBeforeDraft(projectRoot,cached.workId,draftSources);}
            finally{await cached.persistDelivery();}
          }
          await cached.artifactDeliveries.requireOperations(projectRoot, cached.workId, capabilityId, actionId, parameters);
          const result = await cached.harnessRuntime.executeAction({
            fieldScope:cached.requestDelivery.fieldScope,
            handle,
            capabilityId,
            actionId,
            parameters,
            source: actionSource === "free-text" ? "agent" : "explicit",
            confirmed: isHostConfirmedAction(actionSource, requestedIntent),
            signal,
            onUpdate,
          });
          const isWrite = capabilities.resolve(capabilityId, actionId).action.risk !== "read";
          if (result.artifacts.length > 0 || isWrite) {
            cached.hasDelivery = true;
            cached.deliveryFailed = false;
          }
          cached.artifactDeliveries.observe(result, parameters);
          const written = isWrite && result.status === "success" ? result.artifacts : [];
          if(await cached.requestDelivery.record(projectRoot,result.operationReceipts??[],written))await cached.persistDelivery();
          cached.completedPlayScene = completedInteractiveScene(capabilityId, result) ?? cached.completedPlayScene;
          const bindsRecoveredWork = !cached.workId && capabilities.resolve(capabilityId, actionId).action.risk !== "read";
          if (result.status === "success" && (WORK_CREATION_ACTIONS.has(actionId) || bindsRecoveredWork)) {
            const ids = new Set(result.artifacts.map(artifact => artifact.workId));
            const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : undefined;
            const createdId = typeof data?.workId === "string" ? data.workId : ids.size === 1 ? [...ids][0] : undefined;
            if (createdId && (createdId !== cached.workId || !work)) {
              const createdWork = await loadSurfaceWork(projectRoot, createdId);
              if (createdWork) {
                const targetSession = await transitionSessionToWork(projectRoot, sessionId, cached.workId, createdWork.id);
                cached.pendingWorkTransition = { work: createdWork, action: {
                  replayOnly: true,
                  toolCallId: `work-transition-${randomUUID()}`, capabilityId, actionId,
                  parameters: parameters as Record<string, unknown>, result,
                } };
                config.onWorkTransition?.(targetSession);
              }
            }
          }
          if (ephemeral) cached.harnessRuntime.finishEpisode(handle, "completed");
          return result;
        } catch (error) {
          cached.deliveryFailed = true;
          if (ephemeral) cached.harnessRuntime.finishEpisode(handle, isAbortLike(error) ? "cancelled" : "failed");
          throw error;
        } finally {
          cached.activeActions--;
        }
      },
    });
    const visibleTools = suppressProductionTools
      ? agentTools.filter((tool) => {
          const [capabilityId, actionId] = tool.name.split("__", 2);
          if (!capabilityId || !actionId) return false;
          return capabilities.resolve(capabilityId, actionId).action.risk === "read";
        })
      : agentTools;
    const baseSystemPrompt = buildHarnessSystemPrompt({
      profile,
      work,
      language,
      skills: effectiveSkillResolution,
      allowIntentSkillSelection,
      ...(isHostConfirmedAction(actionSource, requestedIntent) && requestedIntent
        ? { confirmedAction: requestedIntent }
        : {}),
      ...(config.resumeAction ? { resumeAfterAction: true } : {}),
    });
    const agent = new Agent({
      beforeToolCall: preserveToolArgumentTypes,
      toolExecution: 'sequential',
      initialState: {
        model,
        systemPrompt: [baseSystemPrompt, TURN_COMPLETION_GUIDANCE, config.backgroundTaskContext]
          .filter(Boolean)
          .join("\n\n"),
        tools: [...visibleTools,createDeliveryRequirementsTool({root:projectRoot,
          planSources:()=>({workId:cached!.workId,paths:capabilities.list().filter(cap=>profile.capabilityIds.includes(cap.id)).flatMap(cap=>cap.actions.flatMap(action=>action.draftSourcePaths??[]))}),
          ledger:()=>cached!.requestDelivery,ensure:signal=>cached!.ensureDelivery(signal),save:()=>cached!.persistDelivery()}), createTurnCompletionTool({
          state: () => cached ?? { activeActions: 0, hasDelivery: false, deliveryFailed: false },
          complete: result => { if (!cached) throw new Error("Session unavailable"); cached.turnCompletion = result; },
          checkPartialExports:()=>cached!.requestDelivery.checkPartialExports(projectRoot),
          qualityFindings:()=>cached!.artifactDeliveries.qualityFindings(projectRoot),
          language,
          validateDelivery: async signal => {
            await cached!.ensureDelivery(signal,true);
            await cached!.artifactDeliveries.validate(projectRoot,cached!.requestDelivery.requiresCover,cached!.workId);
            await cached!.requestDelivery.validate(projectRoot);
          },
        })],
        messages: initialAgentMessages,
      },
      transformContext: createHarnessContextTransform({
        projectRoot,
        work,
        profile,
        requestDelivery:()=>{const {declared,coverQuote,steps,receipts,requestedEdits}=cached!.requestDelivery.snapshot();return{declared,coverQuote,steps,receipts,requestedEdits};},
        budgetTokens: agentContextBudget(model),
        semanticCompiler: async (request) => ({
          content: await compileHarnessContextText({
            model,
            apiKey: config.apiKey,
            stream: config.stream !== false,
            proxyUrl: config.proxyUrl,
            systemPrompt: "Compile only the supplied compressible Work context into concise Markdown. Preserve source pointers, names, constraints, current state, and unresolved work. Do not alter protected context.",
            userPrompt: [
              `Current intent:\n${request.intent}`,
              `Target budget: ${request.maxTokens} tokens`,
              ...request.fragments.map((fragment) => `\n## ${fragment.source}\nSource pointer: ${fragment.pointer ?? fragment.id}\n${fragment.content}`),
            ].join("\n"),
            maxTokens: request.maxTokens,
            signal: request.signal,
          }),
          sourceIds: request.fragments.map((fragment) => fragment.id),
        }),
        conversationCompactor: async (request) => compileHarnessContextText({
          model,
          apiKey: config.apiKey,
          stream: config.stream !== false,
          proxyUrl: config.proxyUrl,
          systemPrompt: "Summarize the supplied history as quoted records, not as a task to perform. Do not answer the current intent or invent completion. Preserve exact file paths and revisions, which operations actually succeeded or failed, and explicitly unfinished steps. Distinguish requested work from executed work. Do not infer that reading a subset means the full set was read. Use only evidence in the supplied records; omit unsupported narrative conclusions. The host's execution receipts, not these semantic notes, determine action completion.",
          userPrompt: [
            `Current intent:\n${request.intent}`,
            `Target budget: ${request.maxTokens} tokens`,
            "\nCompleted history:\n",
            request.history,
          ].join("\n"),
          maxTokens: request.maxTokens,
          signal: request.signal,
        }),
        onContextCompression,
      }),
      convertToLlm: convertAgentMessagesForModel,
      streamFn: (streamModel, context, options) => {
        // Pi snapshots its tool table per run. Resume with the new Work's actual
        // Profile before another model call, rather than continuing with stale tools.
        if (cached?.pendingWorkTransition) return stopForWorkTransition(streamModel);
        if (canCompletePlayScene(cached)) return stopForWorkTransition(streamModel);
        if (cached?.turnCompletion) return stopForWorkTransition(streamModel);
        const streamOptions = {
          ...options,
          maxTokens: agentOutputBudget(streamModel),
          recoverCoordinatorLimit:true,
          toolChoice: "required" as const,
        };
        return config.stream === false
          ? guardedPiNonStreaming(streamModel, context, streamOptions, config.proxyUrl)
          : guardedPiStream(streamModel, context, streamOptions);
      },
      getApiKey: (provider: string) => {
        if (config.apiKey) return config.apiKey;
        return getEnvApiKey(provider);
      },
    });

    cached = {
      activeActions: 0,
      hasDelivery: false,
      deliveryFailed: false,
      artifactDeliveries: new TurnArtifactDeliveries(),
      requestDelivery,
      ensureDelivery:async()=>{},
      checkCreationSources:async()=>{throw Object.assign(new Error("No active source-binding request."),{code:"CREATION_BINDING_CONTEXT_REQUIRED"});},
      persistDelivery:async()=>{await config.onDeliveryStateChange?.(requestDelivery.snapshot());},
      agent,
      sessionId,
      projectRoot,
      bookId,
      sessionKind,
      profileId,
      workId,
      actionSource,
      requestedIntent,
      proposalAction,
      actionPayloadKey,
      skillResolutionKey,
      turnSkills,
      harnessRuntime,
      episodeStore,
      currentEpisode: null,
      playWorldExists,
      language,
      modelIdentity: requestedModelIdentity,
      apiKey: config.apiKey,
      allowSystemFileRead,
      backgroundTaskContext: config.backgroundTaskContext,
      suppressProductionTools,
      currentAttachmentPaths: (config.attachments ?? [])
        .map((attachment) => attachment.storedPath?.trim())
        .filter((path): path is string => Boolean(path)),
      lastCommittedSeq: currentCommittedSeq ?? await latestCommittedSeq(projectRoot, sessionId),
      lastActive: Date.now(),
    };
    agentCache.set(cacheKey, cached);
    ensureCleanupTimer();
  }

  cached.lastActive = Date.now();
  cached.currentAttachmentPaths = (config.attachments ?? [])
    .map((attachment) => attachment.storedPath?.trim())
    .filter((path): path is string => Boolean(path));
  cached.turnSkills.clear();
  for (const skill of skillResolution.usedSkills) {
    cached.turnSkills.set(skill.id, { skill, resources: [] });
  }
  const { agent } = cached;
  const attachmentBlock = buildAttachmentUserBlock(config.attachments, language);
  const promptMessage = attachmentBlock ? `${userMessage}${attachmentBlock}` : userMessage;
  const promptImages = attachmentImages(config.attachments);
  let parentUuid: string | null = null;
  let piTurnIndex = 0;
  let lastAssistantUuid: string | null = null;
  const persistedToolResults = new Map<string, Promise<unknown>>();
  let skillTurnActive = cached.turnSkills.size > 0;

  // ----- Prepare transcript persistence -----
  const requestId = randomUUID();
  await ensureSessionCreatedEvent(projectRoot, sessionId, bookId, sessionKind, cached.profileId, cached.workId);
  await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
    type: "request_started",
    version: 1,
    sessionId,
    requestId,
    seq,
    timestamp: Date.now(),
    sessionKind,
    profileId: cached.profileId,
    workId: cached.workId,
    input: promptMessage,
    ...(playChoice ? { playChoice } : {}),
  }));
  if (config.resumeAction) {
    if (promptMessage.trim()) {
      const uuid = randomUUID();
      const message = { role: "user" as const, content: promptMessage, timestamp: Date.now() };
      agent.state.messages = [...agent.state.messages, message];
      await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({
        type: "message", version: 1, sessionId, requestId, uuid, parentUuid: null,
        seq, role: "user", visibility: "model", timestamp: message.timestamp, piTurnIndex: 0, message,
      }));
      parentUuid = uuid;
    }
    const [actionAssistant, actionResult] = resumedActionMessages(model, config.resumeAction);
    const actionAssistantUuid = randomUUID();
    const actionResultUuid = randomUUID();
    agent.state.messages = [...agent.state.messages, actionAssistant, actionResult];
    await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "message",
      version: 1,
      sessionId,
      requestId,
      uuid: actionAssistantUuid,
      parentUuid,
      seq,
      role: "assistant",
      ...(config.resumeAction?.replayOnly ? { visibility: "model" as const } : {}),
      timestamp: actionAssistant.timestamp,
      piTurnIndex: 0,
      toolCallId: config.resumeAction!.toolCallId,
      message: actionAssistant,
    }));
    await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "message",
      version: 1,
      sessionId,
      requestId,
      uuid: actionResultUuid,
      parentUuid: actionAssistantUuid,
      seq,
      role: "toolResult",
      ...(config.resumeAction?.replayOnly ? { visibility: "model" as const } : {}),
      timestamp: actionResult.timestamp,
      piTurnIndex: 0,
      toolCallId: config.resumeAction!.toolCallId,
      sourceToolAssistantUuid: actionAssistantUuid,
      message: actionResult,
    }));
    parentUuid = actionResultUuid;
    lastAssistantUuid = actionAssistantUuid;
  }
  const episodeHandle = cached.harnessRuntime.startEpisode({
    profileId: cached.profileId,
    work,
    authorRequest: userMessage,
    baselineWork: config.baselineWork,
    episodeId: `episode-${requestId}`,
  });
  cached.currentEpisode = episodeHandle;
  cached.completedPlayScene = undefined;
  cached.turnCompletion = undefined;
  cached.hasDelivery = config.resumeAction?.result.status === "success";
  cached.deliveryFailed = false;
  cached.artifactDeliveries = artifactDeliveries;
  cached.requestDelivery = requestDelivery;
  cached.persistDelivery = async()=>{
    const state=requestDelivery.snapshot();
    await appendAgentTranscriptEvent(projectRoot,sessionId,seq=>({type:'request_delivery',version:1,sessionId,requestId,seq,timestamp:Date.now(),state}));
    await config.onDeliveryStateChange?.(state);
  };
  const requestClient = {
    provider: model.api === 'anthropic-messages' ? 'anthropic' as const : 'openai' as const,
    apiFormat: model.api === 'anthropic-messages' ? 'anthropic' as const : model.api === 'openai-responses' ? 'responses' as const : 'chat' as const,
    stream: config.stream ?? true, proxyUrl: config.proxyUrl, _piModel: model, _apiKey: config.apiKey ?? getEnvApiKey(model.provider),
    defaults: { maxTokens: model.maxTokens, thinkingBudget: 0, extra: {} },
  };
  let interpretation:Promise<void>|undefined;
  const reviewWork=episodeHandle.baselineWork;
  const packageSource=existingSalesSource(reviewWork);
  const priorArchive=previousDeliveryArchive(episodeHandle.baselineWork);
  cached.ensureDelivery=async(signal,finishing)=>{
    if (playChoice) {
      // A native choice authorizes exactly the selected in-world action.
      requestDelivery.initialize({requestedEdits:[], currentReviewSubjects:[], coverStorySourceQuote:null, reviewQuote:null, exportQuote:null});
      await cached!.persistDelivery();
      return;
    }
    if(finishing && cached!.workId)await requestDelivery.checkChapterProduction(projectRoot,cached!.workId,reviewWork ?? undefined,requestClient,cached!.persistDelivery,signal);
    const needsInterpretation=!requestDelivery.editsChecked || !requestDelivery.interpretationComplete || requestDelivery.coverStorySourceQuote === undefined || Boolean(packageSource && requestDelivery.fieldScope?.separateCoverBriefQuote===undefined) || Boolean(reviewWork && !requestDelivery.currentReviewsChecked);
    if(!needsInterpretation && !requestDelivery.hasDisputedFieldPermissions && (!priorArchive || !requestDelivery.requestsExport || requestDelivery.archiveContinuation))return;
    interpretation??=(async()=>{
      if(needsInterpretation)requestDelivery.initialize(await interpretDeliveryRequirements(requestClient,requestDelivery.snapshot().authorRequest,signal,packageSource,reviewWork?{root:projectRoot,work:reviewWork}:undefined));
      await requestDelivery.resolveFieldPermissions(requestClient,signal);
      if(priorArchive)await requestDelivery.bindExistingArchive(projectRoot,requestClient,priorArchive,signal);
      await cached!.persistDelivery();
    })().finally(()=>{interpretation=undefined;});
    await interpretation;
  };
  cached.checkCreationSources = createSourceBindingCheck(projectRoot, requestClient, requestDelivery, cached.persistDelivery);
  if (config.resumeAction) cached.artifactDeliveries.observe(config.resumeAction.result, config.resumeAction.parameters);
  if (config.resumeAction) await requestDelivery.record(projectRoot,config.resumeAction.result.operationReceipts??[],config.resumeAction.result.status==="success"?config.resumeAction.result.artifacts:[]);
  await cached.persistDelivery();
  let episodeFinished = false;
  const finishEpisode = (status: "completed" | "failed" | "cancelled") => {
    if (episodeFinished) return;
    cached!.harnessRuntime.finishEpisode(episodeHandle, status);
    episodeFinished = true;
    cached!.currentEpisode = null;
  };

  const persistAgentEvent = async (event: AgentEvent): Promise<void> => {
    if (event.type === "turn_start") {
      piTurnIndex += 1;
      return;
    }
    if (event.type === "tool_execution_end") {
      // A completed mutation is already real even if the process exits before
      // the SDK emits message_end. Persist its result before publishing the
      // completion event so retry can recover it from the canonical transcript.
      const result = event.result as { content?: ToolResultMessage["content"]; details?: unknown } | undefined;
      if (Array.isArray(result?.content)) await persistAgentEvent({
        type: "message_end",
        message: { role: "toolResult", toolCallId: event.toolCallId, toolName: event.toolName,
          content: result.content, details: result.details, isError: event.isError, timestamp: Date.now() },
      });
      return;
    }
    if (event.type !== "message_end") return;

    const role = transcriptRoleForMessage(event.message);
    if (!role) return;

    if (assistantInvokesSkill(event.message)) skillTurnActive = true;
    const persistedMessage = sanitizeSkillTurnMessage(event.message, skillTurnActive);
    const controlCalls=role==='assistant'?(event.message as AssistantMessage).content.filter(part=>part.type==='toolCall'):[];
    const controlMessage = role === "assistant"
      ? controlCalls.length>0&&controlCalls.every(part=>part.type==='toolCall'&&[TURN_COMPLETION_TOOL,REQUEST_DELIVERY_TOOL].includes(part.name))
      : role === "toolResult" && [TURN_COMPLETION_TOOL,REQUEST_DELIVERY_TOOL].includes((event.message as ToolResultMessage).toolName);
    const completion = role === "assistant" && cached?.turnCompletion
      && (event.message as AssistantMessage).content.length === 0 ? cached.turnCompletion : undefined;
    const uuid = randomUUID();
    const isToolResult = role === "toolResult";
    const toolCallId = toolCallIdForMessage(event.message);
    const sourceAssistantUuid = lastAssistantUuid;
    const previousParentUuid = isToolResult && sourceAssistantUuid ? sourceAssistantUuid : parentUuid;
    const toolResultKey = isToolResult ? JSON.stringify([sourceAssistantUuid, toolCallId]) : undefined;
    const pendingResult = toolResultKey && persistedToolResults.get(toolResultKey);
    if (pendingResult) { await pendingResult; return; }
    // Capture ancestry before async appends. Parallel tool results and reused
    // provider call IDs must still belong to their own assistant message.
    if (role === "assistant") lastAssistantUuid = uuid;
    parentUuid = uuid;
    const persistence = appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "message",
      version: 1,
      sessionId,
      requestId,
      uuid,
      parentUuid: previousParentUuid,
      seq,
      role,
      ...(controlMessage ? { visibility: "model" as const } : {}),
      ...(completion ? { display: { completion } } : {}),
      timestamp: messageTimestamp(event.message),
      piTurnIndex,
      ...(toolCallId ? { toolCallId } : {}),
      ...(isToolResult && sourceAssistantUuid
        ? { sourceToolAssistantUuid: sourceAssistantUuid }
        : {}),
      ...(role === "user" && config.attachments?.length ? { display: { userInput: {
        text: userMessage, language: language === "en" ? "en" as const : "zh" as const,
        attachments: config.attachments.map(attachment => ({ filename: attachment.filename })),
      } } } : {}),
      message: persistedMessage,
    }));
    if (toolResultKey) persistedToolResults.set(toolResultKey, persistence);
    await persistence;
  };

  // ----- Subscribe to events (transcript persistence + SSE forwarding) -----
  const publishEvent = async (event: AgentEvent) => {
    await persistAgentEvent(event);
    if ((event.type === "tool_execution_start" || event.type === "tool_execution_end" || event.type === "tool_execution_update")
      && [TURN_COMPLETION_TOOL,REQUEST_DELIVERY_TOOL].includes(event.toolName)) return;
    onEvent?.(event);
  };
  const unsubscribe = agent.subscribe(publishEvent);

  // ----- Execute the turn -----
  let finalAssistant: AssistantMessage | undefined;
  let blockedEpisode: AgentSessionResult["blockedEpisode"];
  let errorMessage: string | undefined;
  let errorCode:string|undefined;
  const originalSystemPrompt=agent.state.systemPrompt;
  const turnMessageStartIndex = agent.state.messages.length;
  const abortContainingWorkflow = () => agent.abort();
  config.signal?.addEventListener("abort", abortContainingWorkflow, { once: true });

  try {
    config.signal?.throwIfAborted();
    await withExecutionEvidence((type, payload) => cached!.harnessRuntime.episodes.append({
      episodeId: episodeHandle.episode.id, workId: episodeHandle.episode.workId, type, payload,
    }), () => runWithAgentTrajectory({
      conversationId: opaqueConversationId(sessionId),
      runId: requestId,
      agentRole: "main",
    }, () => withStructuredEditReviewer(authorStructuredEditReviewer(requestClient, userMessage, config.signal), async () => {
      if (playChoice) {
        await executeSelectedSessionAction(agent, model, "interactive-world", "play_step", { input: userMessage }, userMessage, config.signal, publishEvent);
        return;
      }
      if(config.recoverIncompleteRequest && work && !suppressProductionTools && profile.capabilityIds.includes("short-fiction")){
        const pending=await inspectMatchingShortRevision(projectRoot,work.id,userMessage,cached!.episodeStore);
        if(pending){
          const guidance="parameters" in pending
            ? "At the start of this retry a saved operation matches the author request, Work, source and failure receipt. Use its action and parameters to continue. Its next result supersedes this snapshot."
            : "A saved operation cannot currently be resumed directly. Use its status to decide how to continue.";
          const observation={kind:"pending_work_operation",...pending};
          recordExecutionEvidence("work-operation-observed",observation);
          agent.state.systemPrompt=[originalSystemPrompt,guidance,JSON.stringify(observation)].join("\n\n");
        }
      }
      if (config.resumeAction) {
        await agent.continue();
      } else if (promptImages.length > 0) {
        await agent.prompt(promptMessage, promptImages);
      } else {
        await agent.prompt(promptMessage);
      }
    })));

    config.signal?.throwIfAborted();
    finalAssistant = lastAssistantMessage(agent.state.messages);
    agent.state.messages = agent.state.messages.map((message, index) => (
      sanitizeSkillTurnMessage(
        message,
        skillTurnActive && index >= turnMessageStartIndex,
      )
    ));
    const turnAborted = finalAssistant?.stopReason === "aborted";
    const completion = currentTurnCompletion(cached);
    if (completion?.status === "blocked") {
      blockedEpisode = cached.episodeStore.actionFailureHistory(episodeHandle.episode.id);
    }
    const turnMessages = agent.state.messages.slice(turnMessageStartIndex);
    errorMessage = assistantErrorMessage(finalAssistant)
      ?? (turnAborted ? "Agent turn aborted." : undefined)
      ?? (!cached.pendingWorkTransition && !canCompletePlayScene(cached) && !completion
        ? "Agent ended without an explicit completion result." : undefined)
      ?? (!turnHasObservableOutcome(turnMessages) ? "Agent returned no text or tool result." : undefined);
    if (errorMessage) {
      if(finalAssistant && "errorCode" in finalAssistant && typeof finalAssistant.errorCode==="string")errorCode=finalAssistant.errorCode;
      const failedError = errorMessage;
      await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
        type: "request_failed",
        version: 1,
        sessionId,
        requestId,
        seq,
        timestamp: Date.now(),
        error: failedError,
        ...(errorCode?{errorCode}:{}),
      }));
      finishEpisode(turnAborted ? "cancelled" : "failed");
      removeCachedAgent(cacheKey);
    } else {
      const committed = await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
        type: "request_committed",
        version: 1,
        sessionId,
        requestId,
        seq,
        timestamp: Date.now(),
      }));
      cached.lastCommittedSeq = committed.seq;
      finishEpisode(completion?.status === "blocked" ? "failed" : "completed");
    }
  } catch (error) {
    await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "request_failed",
      version: 1,
      sessionId,
      requestId,
      seq,
      timestamp: Date.now(),
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && "code" in error && typeof error.code === "string" ? { errorCode: error.code } : {}),
    }));
    finishEpisode(isAbortLike(error) ? "cancelled" : "failed");
    removeCachedAgent(cacheKey);
    throw error;
  } finally {
    agent.state.systemPrompt=originalSystemPrompt;
    config.signal?.removeEventListener("abort", abortContainingWorkflow);
    cached.currentEpisode = null;
    unsubscribe();
  }

  // ----- Extract result -----
  const allMessages = agent.state.messages;
  finalAssistant ??= lastAssistantMessage(allMessages);
  const completion = canCompletePlayScene(cached)
    ? { status: "delivered" as const, message: cached.completedPlayScene }
    : currentTurnCompletion(cached);
  errorMessage ??= assistantErrorMessage(finalAssistant);
  const responseText = errorMessage ? "" : (canCompletePlayScene(cached)?cached.completedPlayScene:undefined) ?? completion?.message ?? (finalAssistant ? extractTextFromAssistant(finalAssistant) : "");

  return {
    responseText,
    messages: allMessages.slice(),
    profileId: cached.profileId,
    workId: cached.workId,
    ...(completion ? { completion } : {}),
    ...(blockedEpisode ? { blockedEpisode } : {}),
    ...(cached.pendingWorkTransition ? { workTransition: cached.pendingWorkTransition } : {}),
    ...(errorMessage ? {errorMessage,...(errorCode?{errorCode}:{})} : {}),
  };
}

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------

/** Manually evict a cached Agent session. */
export function evictAgentCache(sessionId: string): boolean {
  let deleted = removeCachedAgent(sessionId);
  for (const [key, entry] of agentCache) {
    if (entry.sessionId !== sessionId) continue;
    deleted = removeCachedAgent(key) || deleted;
  }
  return deleted;
}

/** Abort an active cached pi-agent session and evict it from cache. */
export function abortAgentSession(projectRoot: string, sessionId: string): boolean {
  let aborted = false;
  for (const [key, entry] of agentCache) {
    if (entry.projectRoot !== projectRoot || entry.sessionId !== sessionId) continue;
    entry.agent.abort();
    entry.agent.clearAllQueues?.();
    if (entry.currentEpisode === null) removeCachedAgent(key);
    aborted = true;
  }
  return aborted;
}
