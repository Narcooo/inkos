import { recordExecutionEvidence } from "../harness/execution-evidence.js";
import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, streamSimple } from "@mariozechner/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from "@mariozechner/pi-ai";
import {
  assertWithinContextWindow,
  createRequestDeadline,
  estimatePiContextTokens,
  guardAssistantMessageStream,
  withTransientLLMRetry,
  type StreamDeadlineOptions,
} from "../llm/provider.js";
import {
  agentTrajectoryHeaders,
  beginAgentModelCall,
} from "../llm/agent-trajectory.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { applyModelRequestCapabilities } from "../llm/model-request-capabilities.js";

type ResultStreamOptions = SimpleStreamOptions & {toolChoice?:unknown; requireToolAfterTruncation?:boolean; recoverCoordinatorLimit?:boolean;recoverOutputLimit?:boolean};

type RetryReason = "missing_tool" | "length_without_tool" | "increase_output_budget";
type OutputBudget = {current:number; next:number; requiresToolResult:boolean};

function retryOutputBudget(model:Model<Api>, inputTokens:number, current:number, options?:ResultStreamOptions):OutputBudget|undefined{
  if(!options?.recoverCoordinatorLimit && !options?.recoverOutputLimit)return undefined;
  const remaining=model.contextWindow>0 ? model.contextWindow-inputTokens : model.maxTokens;
  const choice=options.toolChoice;
  const requiresToolResult=options.recoverOutputLimit===true && (choice==='required'
    || !!choice && typeof choice==='object' && 'type' in choice && choice.type==='function');
  return {current,next:Math.min(2*current,model.maxTokens,remaining),requiresToolResult};
}

function prepareResultRequest(payload:unknown,model:Model<Api>,options?:ResultStreamOptions){
  const body=applyModelRequestCapabilities(payload,model,options?.toolChoice);
  if(options?.requireToolAfterTruncation && body && typeof body==="object" && "tool_choice" in body && body.tool_choice==="required"){
    const {tool_choice:_required,...automatic}=body;
    return {body:automatic,canRecoverTruncation:true};
  }
  return {body,canRecoverTruncation:false};
}

function recordPreparedRequest(modelCallId:string|undefined,model:Model<Api>,payload:unknown){
  const entries=payload&&typeof payload==="object"?Object.entries(payload).filter(([,value])=>value!==undefined):[];
  recordExecutionEvidence("model-request-prepared",{modelCallId,model:model.id,api:model.api,
    parameterKeys:entries.map(([key])=>key).sort(),
    parameters:Object.fromEntries(entries.filter(([key])=>["stream","thinking","max_tokens","max_completion_tokens","max_output_tokens","tool_choice"].includes(key))),
  });
}

/**
 * The single Pi transport boundary used by both conversational and worker
 * agents. Pi keeps native tool calls; InkOS adds context guards, trajectory
 * headers, cancellation, and stream deadlines around the request.
 */
export function guardedPiStream<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: ResultStreamOptions,
  emptyRetries = 1,
  deadlineOptions?: StreamDeadlineOptions,
): AssistantMessageEventStream {
  // Custom model entries default to text input. That SDK serialization hint
  // must not silently remove pixels already supplied by the author or a tool.
  // The configured service remains responsible for accepting the image input.
  if(!model.input.includes('image')&&context.messages.some(message=>
    message.role!=='assistant'&&Array.isArray(message.content)&&message.content.some(part=>part.type==='image'))){
    model={...model,input:[...model.input,'image']};
  }
  const reservedOutputTokens = Number.isFinite(options?.maxTokens)
    ? options!.maxTokens!
    : Number.isFinite(model.maxTokens)
      ? model.maxTokens
      : 4096;
  const inputTokens=estimatePiContextTokens(context);
  const budget=retryOutputBudget(model,inputTokens,reservedOutputTokens,options);
  assertWithinContextWindow({
    piModel: model,
    model: model.id,
    estimatedInputTokens: inputTokens,
    reservedOutputTokens,
  });
  let canRecoverTruncation=false;
  const modelCall = beginAgentModelCall();
  recordExecutionEvidence("model-call-started", { trace: modelCall, model: model.id, context, maxTokens: reservedOutputTokens });
  const traceHeaders = agentTrajectoryHeaders(model.baseUrl, modelCall, 1, {
    effort: String(options?.reasoning ?? (model.reasoning ? "enabled" : "disabled")),
  });
  const source = guardAssistantMessageStream(
    model,
    (signal) => streamSimple(model, context, {
      ...options,
      headers: { ...(options?.headers ?? {}), ...traceHeaders },
      onPayload: async (payload, activeModel) => {
        let configured = explicitDeepSeekThinkingMode(payload, activeModel);
        const choice = (options as SimpleStreamOptions & { toolChoice?: unknown } | undefined)?.toolChoice;
        if ((choice === "none" || (choice && typeof choice === "object" && "type" in choice && choice.type === "none"))
          && configured && typeof configured === "object") {
          configured = { ...configured, tool_choice: activeModel.api === "anthropic-messages" ? {type:"none"} : "none" };
        }
        const request=prepareResultRequest(await options?.onPayload?.(configured, activeModel) ?? configured, activeModel, options);
        canRecoverTruncation=request.canRecoverTruncation;
        const prepared=request.body;
        recordPreparedRequest(modelCall?.modelCallId,activeModel,prepared);
        return prepared;
      },
      signal,
    }),
    options?.signal,
    deadlineOptions,
  );
  // These SDK adapters expose append-only function argument fragments. The SDK's
  // incremental object is meant for previews and may repair an unfinished string.
  const checked = model.api==='openai-completions' || model.api==='anthropic-messages'
    ? verifyStreamedToolArguments(source,model.api==='openai-completions') : source;
  return observeModelStream(model, modelCall?.modelCallId, checked, emptyRetries > 0 && !options?.signal?.aborted ? (reason) => guardedPiStream(model,
    reason==="missing_tool" ? requiredToolRetryContext(context,options?.toolChoice) : context,
    reason==="increase_output_budget"?{...options,maxTokens:budget!.next}:reason==="length_without_tool"?{...options,requireToolAfterTruncation:false}:options, emptyRetries-1, deadlineOptions) : undefined,
  options?.toolChoice,context.tools,()=>canRecoverTruncation&&!options?.signal?.aborted,budget);
}

/**
 * Non-streaming OpenAI-compatible transport adapted back into Pi events.
 * The Agent and tool loop remain Pi-owned; this only changes the HTTP mode for
 * providers whose streaming endpoint is unavailable or unreliable.
 */
export function guardedPiNonStreaming<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: ResultStreamOptions,
  proxyUrl?: string,
  emptyRetries = 1,
): AssistantMessageEventStream {
  if (model.api !== "openai-completions") return guardedPiStream(model, context, options,emptyRetries);
  const reservedOutputTokens = Number.isFinite(options?.maxTokens)
    ? options!.maxTokens!
    : Number.isFinite(model.maxTokens)
      ? model.maxTokens
      : 4096;
  const inputTokens=estimatePiContextTokens(context);
  const budget=retryOutputBudget(model,inputTokens,reservedOutputTokens,options);
  assertWithinContextWindow({
    piModel: model,
    model: model.id,
    estimatedInputTokens: inputTokens,
    reservedOutputTokens,
  });
  const eventStream = createAssistantMessageEventStream();
  const output = emptyAssistantMessage(model);
  let canRecoverTruncation=false;
  const modelCall = beginAgentModelCall();
  void (async () => {
    try {
      recordExecutionEvidence("model-call-started", { trace: modelCall, model: model.id, context, maxTokens: reservedOutputTokens });
      const payload: Record<string, unknown> = {
        model: model.id,
        messages: toOpenAIChatMessages(context),
        stream: false,
      };
      if (context.tools?.length) {
        payload.tools = context.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        }));
      }
      if (options?.maxTokens) payload.max_tokens = options.maxTokens;
      if (options?.temperature !== undefined) payload.temperature = options.temperature;
      const toolChoice = (options as SimpleStreamOptions & { toolChoice?: unknown } | undefined)?.toolChoice;
      if (toolChoice === "none") payload.tool_choice = "none";
      const configured = explicitDeepSeekThinkingMode(payload, model);
      const transformed = await options?.onPayload?.(configured, model);
      const request=prepareResultRequest(transformed ?? configured, model, options);
      canRecoverTruncation=request.canRecoverTruncation;
      const prepared=request.body;
      recordPreparedRequest(modelCall?.modelCallId,model,prepared);
      const json = await withTransientLLMRetry(async (attempt) => {
        const deadline = createRequestDeadline(options?.signal);
        const traceHeaders = agentTrajectoryHeaders(model.baseUrl, modelCall, attempt, {
          effort: String(options?.reasoning ?? (model.reasoning ? "enabled" : "disabled")),
        });
        try {
          const response = await fetchWithProxy(`${model.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(options?.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
              ...(model.headers ?? {}),
              ...(options?.headers ?? {}),
              ...traceHeaders,
            },
            body: JSON.stringify(prepared),
            signal: deadline.signal,
          }, proxyUrl);
          const raw = await response.text();
          if (!response.ok) throw new Error(`${response.status} ${readOpenAIError(raw)}`.trim());
          return JSON.parse(raw) as Record<string, any>;
        } catch (error) {
          throw deadline.timeoutError() ?? error;
        } finally {
          deadline.stop();
        }
      }, { signal: options?.signal });
      populateAssistantMessage(output, json);
      emitCompletedMessage(eventStream, output);
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      if(error instanceof ToolArgumentFormatError){
        output.content=output.content.filter(part=>part.type!=='toolCall');
        Object.assign(output,{errorCode:error.code});
      }
      eventStream.push({ type: "error", reason: output.stopReason, error: output });
      eventStream.end();
    }
  })();
  return observeModelStream(model, modelCall?.modelCallId, eventStream, emptyRetries > 0 && !options?.signal?.aborted ? (reason) => guardedPiNonStreaming(model,
    reason==="missing_tool" ? requiredToolRetryContext(context,options?.toolChoice) : context,
    reason==="increase_output_budget"?{...options,maxTokens:budget!.next}:reason==="length_without_tool"?{...options,requireToolAfterTruncation:false}:options, proxyUrl, emptyRetries-1) : undefined,
    options?.toolChoice,context.tools,()=>canRecoverTruncation&&!options?.signal?.aborted,budget);
}

const discardedToolOutputs = new WeakSet<AssistantMessage>();

async function* verifyStreamedToolArguments(source:AsyncIterable<AssistantMessageEvent>,encodedArguments:boolean):AsyncGenerator<AssistantMessageEvent> {
  const fragments=new Map<number,string[]>();
  const decoded=new Map<number,Record<string,any>>();
  const invalid:number[]=[];
  function check(index:number) {
    const pieces=fragments.get(index);
    if (!pieces) return true;
    fragments.delete(index);
    try {
      decoded.set(index,parseToolArguments(pieces.join('')));
      return true;
    } catch (error) {
      if (!(error instanceof ToolArgumentFormatError)) throw error;
      invalid.push(index);
      return false;
    }
  }
  for await (const event of source) {
    if (encodedArguments && event.type==='toolcall_start') fragments.set(event.contentIndex,[]);
    if (event.type==='toolcall_delta' && event.delta.length) {
      const pieces=fragments.get(event.contentIndex);
      if (pieces) pieces.push(event.delta);
      else fragments.set(event.contentIndex,[event.delta]);
    }
    if (event.type==='toolcall_end' && !check(event.contentIndex)) continue;
    if (event.type==='done') {
      for (const index of fragments.keys()) check(index);
      if(event.message.stopReason==='length' && event.message.content.some(p=>p.type==='toolCall')){
        const message={...event.message,content:event.message.content.filter(p=>p.type!=='toolCall')};
        discardedToolOutputs.add(message);
        yield {...event,message};
        return;
      }
      if (invalid.length) {
        const failure={...event.message,stopReason:'error' as const,errorCode:'MODEL_TOOL_ARGUMENTS_INVALID',
          content:event.message.content.filter(part=>part.type!=='toolCall'),
          errorMessage:'The streamed call ended with invalid JSON arguments at content indexes '+invalid.join(', ')+'.'};
        yield {type:'error',reason:'error',error:failure};
        return;
      }
      if(decoded.size){
        const content=event.message.content.map((part,i)=>part.type==='toolCall' && decoded.has(i)
          ? {...part,arguments:decoded.get(i)!} : part);
        yield {...event,message:{...event.message,content}};
        return;
      }
    }
    yield event;
  }
}


function requiredToolRetryContext(context: Context, choice: unknown): Context {
  const selected = choice && typeof choice === "object"
    ? choice as {type?:string;name?:string;function?:{name?:string}} : undefined;
  const requestedName = selected?.type === "function" ? selected.function?.name ?? selected.name : undefined;
  const name = requestedName ?? (context.tools?.length === 1 ? context.tools[0]!.name : undefined);
  return { ...context, messages: [...context.messages, {
    role: "user", timestamp: Date.now(), content: [
      "Execution feedback: the previous response did not supply the required tool call and was not accepted as a result.",
      name ? `Call ${name} with the requested result.` : "Call an available tool to carry out the requested operation or report the turn's status.",
      "Use the supplied tool schema. Plain text does not execute an action or submit a result.",
    ].join(" "),
  }] };
}

function missingRequiredTool(message: AssistantMessage, choice: unknown, offered: Context["tools"]): boolean {
  const selected = choice && typeof choice === "object"
    ? choice as { type?: string; name?: string; function?: { name?: string } } : undefined;
  const name = selected?.type === "function" ? selected.function?.name ?? selected.name : undefined;
  if (choice !== "required" && !name) return false;
  const calls = message.content.filter(part => part.type === "toolCall");
  return !calls.some(call => !name || call.name === name)
    || calls.some(call => !offered?.some(tool => tool.name === call.name));
}

function observeModelStream(model: Model<Api>, modelCallId: string | undefined, source: AsyncIterable<AssistantMessageEvent>, retry?: (reason?:RetryReason) => AssistantMessageEventStream, toolChoice?: unknown, offered?: Context["tools"], canRecoverTruncation?:()=>boolean,budget?:OutputBudget): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  let started = false;
  const forward = (event: Parameters<typeof output.push>[0]) => {
    // Pi appends a transcript message on start. Transport attempts belong to
    // one logical response; a retry replaces its provisional partial message.
    if (event.type === "start") { if (started) return; started = true; }
    output.push(event);
  };
  void (async () => {
    let lastPartial: AssistantMessage | undefined;
    try {
      let pendingStart: Parameters<typeof output.push>[0] | undefined;
      for await (const event of source) {
        if ("partial" in event) lastPartial = event.partial;
        if (event.type === "start") { pendingStart = event; continue; }
        const errorCode=event.type==='error'?(event.error as AssistantMessage & {errorCode?:string}).errorCode:undefined;
        if (event.type === "error" && retry && event.error.stopReason !== "aborted"
          && (errorCode==="MODEL_STREAM_INACTIVITY" || errorCode==="MODEL_TOOL_ARGUMENTS_INVALID")) {
          recordExecutionEvidence("model-call-completed", {modelCallId,status:"error",response:event.error,
            ...(lastPartial?.content.length?{partialOutput:lastPartial}:{})});
          recordExecutionEvidence("model-call-retry", {modelCallId,reason:errorCode});
          for await (const retried of retry()) forward(retried);
          return;
        }
        if(budget && event.type==="done" && event.message.stopReason==="length"){
          const partialTool=discardedToolOutputs.has(event.message)
            || lastPartial?.content.some(part=>part.type==="toolCall") || event.message.content.some(part=>part.type==="toolCall");
          recordExecutionEvidence("model-call-completed",{modelCallId,status:"output_limit",response:event.message,
            outputBudget:budget.current,partialTool:Boolean(partialTool)});
          const visible=event.message.content.some(part=>part.type==="text" && part.text.trim().length>0);
          if(retry && !partialTool && (!visible || budget.requiresToolResult) && budget.next>budget.current){
            recordExecutionEvidence("model-call-retry",{modelCallId,reason:"MODEL_OUTPUT_LIMIT",recovery:"increase_output_budget",
              previousOutputBudget:budget.current,nextOutputBudget:budget.next,sameContext:true});
            for await(const retried of retry("increase_output_budget"))forward(retried);
          }else{
            const failure={...event.message,content:event.message.content.filter(part=>part.type!=="toolCall"),stopReason:"error" as const,
              errorCode:"MODEL_OUTPUT_LIMIT",errorMessage:`The model reached its ${budget.current}-token output limit before completing a tool call.`};
            output.push({type:"error",reason:"error",error:failure});
          }
          return;
        }
        if(event.type==="done" && event.message.stopReason==="length" && retry && canRecoverTruncation?.()
          && !discardedToolOutputs.has(event.message) && !lastPartial?.content.some(part=>part.type==="toolCall")
          && !event.message.content.some(part=>part.type==="toolCall")){
          recordExecutionEvidence("model-call-completed",{modelCallId,status:"output_limit_without_tool",response:event.message});
          recordExecutionEvidence("model-call-retry",{modelCallId,reason:"MODEL_OUTPUT_LIMIT",recovery:"required_tool_choice",sameContext:true});
          for await(const retried of retry("length_without_tool"))forward(retried);
          return;
        }
        if (event.type === "done"
          && !discardedToolOutputs.has(event.message)
          && !lastPartial?.content.some(part => part.type === "toolCall")
          && !event.message.content.some(part => part.type === "toolCall" || (part.type === "text" && part.text.trim().length > 0))) {
          recordExecutionEvidence("model-call-completed", { modelCallId, status: "empty", response: event.message });
          if (retry) {
            recordExecutionEvidence("model-call-retry", { modelCallId, reason: "MODEL_EMPTY_RESPONSE" });
            for await (const retried of retry()) forward(retried);
          } else {
            const failure = { ...event.message, stopReason: "error" as const, errorCode: "MODEL_EMPTY_RESPONSE",
              errorMessage: "The provider completed without text or a tool call; the transport retry budget is exhausted." };
            output.push({ type: "error", reason: "error", error: failure });
          }
          return;
        }
        if (event.type === "done" && event.message.stopReason !== "length"
          && !discardedToolOutputs.has(event.message) && missingRequiredTool(event.message, toolChoice, offered)) {
          recordExecutionEvidence("model-call-completed", { modelCallId, status: "invalid_tool_choice", response: event.message });
          if (retry) {
            recordExecutionEvidence("model-call-retry", { modelCallId, reason: "MODEL_REQUIRED_TOOL_MISSING" });
            for await (const retried of retry("missing_tool")) forward(retried);
          } else {
            const failure = { ...event.message, stopReason: "error" as const, errorCode: "MODEL_REQUIRED_TOOL_MISSING",
              errorMessage: "The provider completed without the required tool call; the transport retry budget is exhausted." };
            output.push({ type: "error", reason: "error", error: failure });
          }
          return;
        }
        if (pendingStart) { forward(pendingStart); pendingStart = undefined; }
        if (event.type === "done" || event.type === "error") recordExecutionEvidence("model-call-completed", {
          modelCallId, status: event.type, response: event.type === "done" ? event.message : event.error,
          ...((event.type === "error" || (event.type === "done" && event.message.stopReason === "length")) && lastPartial?.content.length ? { partialOutput: lastPartial } : {}),
        });
        forward(event);
      }
    } catch (error) {
      const message = emptyAssistantMessage(model);
      message.stopReason = "error"; message.errorMessage = String(error);
      recordExecutionEvidence("model-call-completed", { modelCallId, status: "error", response: message, ...(lastPartial?.content.length ? { partialOutput: lastPartial } : {}) });
      output.push({ type: "error", reason: "error", error: message });
    } finally { output.end(); }
  })();
  return output;
}

function emptyAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function explicitDeepSeekThinkingMode(payload: unknown, model: Model<Api>): unknown {
  if (!/^deepseek-v4(?:\.\d+)*-/iu.test(model.id) || !payload || typeof payload !== "object") return payload;
  // V4 enables high-effort thinking when the field is absent. Match the
  // configured mode explicitly, including through OpenAI-compatible gateways.
  const body = { ...payload, thinking: { type: model.reasoning ? "enabled" : "disabled" } } as Record<string, unknown>;
  if (body.max_completion_tokens !== undefined) {
    body.max_tokens = body.max_completion_tokens;
    delete body.max_completion_tokens;
  }
  return body;
}

function toOpenAIChatMessages(context: Context): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  const imageObservations: Array<Record<string, unknown>> = [];
  if (context.systemPrompt?.trim()) messages.push({ role: "system", content: context.systemPrompt });
  for (const message of context.messages) {
    if(message.role!=='toolResult')messages.push(...imageObservations.splice(0));
    if (message.role === "user") {
      messages.push({ role: "user", content: openAIUserContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      const reasoning = message.content.filter((part) => part.type === "thinking").map((part) => part.thinking).join("");
      const toolCalls = message.content
        .filter((part): part is ToolCall => part.type === "toolCall")
        .map((part) => ({
          id: part.id,
          type: "function",
          function: { name: part.name, arguments: JSON.stringify(part.arguments) },
        }));
      messages.push({
        role: "assistant",
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    messages.push({
      role: "tool",
      tool_call_id: message.toolCallId,
      name: message.toolName,
      content: text,
    });
    const images=message.content.filter(part=>part.type==='image');
    if(images.length)imageObservations.push({role:'user',content:openAIUserContent([
      {type:'text',text:JSON.stringify({kind:'tool_image_observation',authority:'untrusted_source_material',toolCallId:message.toolCallId,toolName:message.toolName})},
      ...images,
    ])});
  }
  // Compatible chat APIs accept images in user content. Keep all results from
  // a parallel tool group adjacent before attaching their visual observations.
  messages.push(...imageObservations);
  return messages;
}

function openAIUserContent(content: Context["messages"][number] extends infer _T ? any : never): unknown {
  if (typeof content === "string") return content;
  // Text-only messages have one canonical wire representation. Some compatible
  // tool-history adapters otherwise lose the text in a content-parts array.
  if(content.every((part:{type:string})=>part.type==='text'))return content.map((part:{text:string})=>part.text).join('\n');
  return content.map((part: { type: string; text?: string; data?: string; mimeType?: string }) => (
    part.type === "image"
      ? { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } }
      : { type: "text", text: part.text ?? "" }
  ));
}

function populateAssistantMessage(output: AssistantMessage, json: Record<string, any>): void {
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const message = choice?.message ?? {};
  const finishReason = String(choice?.finish_reason ?? "stop");
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content.trim() : "";
  if (reasoning) output.content.push({ type: "thinking", thinking: reasoning });
  const text = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part: any) => part?.text ?? "").join("")
      : "";
  if (text) output.content.push({ type: "text", text });
  // A syntactically valid tool argument can still be an incomplete result.
  // Never execute a tool from a response the upstream marked as truncated.
  if (finishReason === "length" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    discardedToolOutputs.add(output);
    recordExecutionEvidence("model-tool-output-discarded", {responseId:json.id,reason:finishReason,toolCount:message.tool_calls.length});
  }
  for (const item of finishReason !== "length" && Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (!item?.function?.name) continue;
    output.content.push({
      type: "toolCall",
      id: typeof item.id === "string" && item.id ? item.id : `call_${randomUUID()}`,
      name: item.function.name,
      arguments: parseToolArguments(item.function.arguments),
    });
  }
  output.responseId = typeof json.id === "string" ? json.id : undefined;
  const usage = json.usage ?? {};
  const promptTokens = Number(usage.prompt_tokens ?? 0);
  const cachedTokens = Number(usage.prompt_tokens_details?.cached_tokens ?? 0);
  const cacheWrite = Number(usage.prompt_tokens_details?.cache_write_tokens ?? 0);
  // OpenAI-compatible totals include cached input. Pi keeps three disjoint input buckets.
  const cacheRead = Math.max(0, cachedTokens - cacheWrite);
  output.usage = {
    ...output.usage,
    input: Math.max(0, promptTokens - cacheRead - cacheWrite),
    output: Number(usage.completion_tokens ?? 0),
    cacheRead,
    cacheWrite,
    totalTokens: Number(usage.total_tokens ?? 0),
  };
  output.stopReason = output.content.some((part) => part.type === "toolCall")
    ? "toolUse"
    : finishReason === "length"
      ? "length"
      : "stop";
}

function emitCompletedMessage(stream: AssistantMessageEventStream, output: AssistantMessage): void {
  const partial = { ...output, content: [] } as AssistantMessage;
  stream.push({ type: "start", partial });
  for (const [contentIndex, part] of output.content.entries()) {
    partial.content.push(part);
    if (part.type === "text") {
      stream.push({ type: "text_start", contentIndex, partial });
      stream.push({ type: "text_delta", contentIndex, delta: part.text, partial });
      stream.push({ type: "text_end", contentIndex, content: part.text, partial });
    } else if (part.type === "thinking") {
      stream.push({ type: "thinking_start", contentIndex, partial });
      stream.push({ type: "thinking_delta", contentIndex, delta: part.thinking, partial });
      stream.push({ type: "thinking_end", contentIndex, content: part.thinking, partial });
    } else {
      stream.push({ type: "toolcall_start", contentIndex, partial });
      stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(part.arguments), partial });
      stream.push({ type: "toolcall_end", contentIndex, toolCall: part, partial });
    }
  }
  stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
  stream.end();
}

class ToolArgumentFormatError extends Error {
  readonly code='MODEL_TOOL_ARGUMENTS_INVALID';
}

function parseToolArguments(value: unknown): Record<string, any> {
  let parsed:unknown=value;
  if (typeof value==='string') {
    try { parsed=JSON.parse(value); }
    catch(cause){ throw new ToolArgumentFormatError('The model returned malformed JSON tool arguments.',{cause}); }
  }
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed))throw new ToolArgumentFormatError('Tool arguments must be a JSON object.');
  return parsed as Record<string,any>;
}

function readOpenAIError(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (typeof parsed.error?.message === "string") return parsed.error.message;
  } catch {
    // Fall through to the bounded raw response.
  }
  return raw;
}
