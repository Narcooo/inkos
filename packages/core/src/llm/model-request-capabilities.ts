import type { Api, Model } from "@mariozechner/pi-ai";
import { getAllEndpoints } from "./providers/index.js";
import { lookupModel } from "./providers/lookup.js";
import type { ProviderCompat } from "./providers/types.js";

/** Chat requests use the same optional-field policy in Studio and workers. */
export function resolveChatCompat(configured?: ProviderCompat): ProviderCompat {
  return { supportsStore: false, ...configured };
}

/** Shape every final request body using the selected model's wire constraints. */
export function applyModelRequestCapabilities(payload: unknown, model: Model<Api>, requestedToolChoice?: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const card = lookupModel(model.provider, model.id);
  const body = { ...payload } as Record<string, unknown>;
  if (card?.supportsSampling === false) {
    delete body.temperature;
    delete body.top_p;
    delete body.top_k;
  }
  const choice = body.tool_choice ?? requestedToolChoice;
  if (choice !== undefined) {
    const disabled = choice === "none" || (choice && typeof choice === "object" && "type" in choice && choice.type === "none");
    const thinking = body.thinking as {type?:string} | undefined;
    if (disabled) body.tool_choice = model.api === "anthropic-messages" ? {type:"none"} : "none";
    else if (choice === "required" && model.api === "openai-completions" && thinking?.type === "disabled"
      && Array.isArray(body.tools) && body.tools.length && getAllEndpoints().some(endpoint =>
        endpoint.baseUrl === model.baseUrl.replace(/\/$/, "") && endpoint.requiredToolChoiceModels?.includes(model.id))) {
      body.tool_choice = "required";
    } else delete body.tool_choice;
  }
  return body;
}
