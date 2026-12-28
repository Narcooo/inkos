/**
 * TrustedRouter
 *
 * - 官网：https://trustedrouter.com/
 * - 控制台 / API key：https://trustedrouter.com/console/api-keys
 * - 模型列表 JSON：https://api.trustedrouter.com/v1/models（公开，不需要 key）
 *
 * OpenAI 兼容的聚合入口，模型 id 与 OpenRouter 同为 vendor/model 形式。
 * bank 只列常用模型，上限取自上面的清单；完整清单走 live 探测。
 */
import type { InkosEndpoint } from "../types.js";

export const TRUSTEDROUTER: InkosEndpoint = {
  id: "trustedrouter",
  label: "TrustedRouter",
  group: "aggregator",
  api: "openai-completions",
  baseUrl: "https://api.trustedrouter.com/v1",
  publicModelsUrl: "https://api.trustedrouter.com/v1/models?output_modalities=text&view=compact",
  keyCheckUrl: "https://api.trustedrouter.com/v1/key",
  headers: { "X-Title": "InkOS" },
  // trustedrouter/auto 是自动路由入口，不随单个上游模型下架。
  checkModel: "trustedrouter/auto",
  temperatureRange: [0, 2],
  defaultTemperature: 0.7,
  writingTemperature: 1,
  models: [
    // 清单没有给自动路由标输出上限，这里取未知模型的默认预算（8192 * 3）。
    { id: "trustedrouter/auto", maxOutput: 24576, contextWindowTokens: 1050000, enabled: true, supportsSampling: false },
    { id: "anthropic/claude-opus-5.6", maxOutput: 128000, contextWindowTokens: 1000000, supportsSampling: false },
    { id: "anthropic/claude-sonnet-5.6", maxOutput: 128000, contextWindowTokens: 1000000, supportsSampling: false },
    { id: "openai/gpt-6.3-astra", maxOutput: 128000, contextWindowTokens: 1050000, supportsSampling: false },
    { id: "google/gemini-3.8-flash", maxOutput: 65536, contextWindowTokens: 1048576 },
    { id: "google/gemini-3.1-pro-preview", maxOutput: 65536, contextWindowTokens: 1048576 },
    { id: "deepseek/deepseek-v4-pro", maxOutput: 393216, contextWindowTokens: 1048576 },
    { id: "deepseek/deepseek-v4-flash", maxOutput: 393216, contextWindowTokens: 1048576 },
    { id: "z-ai/glm-5.4", maxOutput: 131072, contextWindowTokens: 1048576 },
    { id: "minimax/minimax-m4", maxOutput: 262144, contextWindowTokens: 1048576 },
    { id: "qwen/qwen3.6-27b", maxOutput: 32768, contextWindowTokens: 262144 },
  ],
};
