import { fetchWithProxy } from "../../utils/proxy-fetch.js";
import { getAllEndpoints } from "./index.js";

/**
 * 通用 OpenAI 兼容 /models 探针。
 * 任何失败（网络错、超时、非 JSON、非 2xx）一律返回空数组，不抛异常。
 */

export interface ProbedModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
}

/** 某个 baseUrl 的模型清单请求。清单公开的服务用自己的地址，并且不带 apikey。 */
export function resolveModelsRequest(baseUrl: string): { readonly url: string; readonly sendKey: boolean } {
  const base = baseUrl.replace(/\/$/, "");
  const publicUrl = getAllEndpoints().find((ep) => ep.publicModelsUrl && ep.baseUrl === base)?.publicModelsUrl;
  return publicUrl ? { url: publicUrl, sendKey: false } : { url: `${base}/models`, sendKey: true };
}

export async function probeModelsFromUpstream(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 10_000,
): Promise<ReadonlyArray<ProbedModel>> {
  if (!baseUrl) return [];
  try {
    const request = resolveModelsRequest(baseUrl);
    const res = await fetchWithProxy(request.url, {
      headers: apiKey && request.sendKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { data?: Array<{ id: unknown }> };
    if (!Array.isArray(json.data)) return [];
    return json.data
      .filter((m): m is { id: string } => typeof m.id === "string" && m.id.length > 0)
      .map((m) => ({ id: m.id, name: m.id, contextWindow: 0 }));
  } catch {
    return [];
  }
}
