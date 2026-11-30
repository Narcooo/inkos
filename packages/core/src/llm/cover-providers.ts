export type CoverProviderId = "kkaiapi" | "openai" | "google" | "minimax";

export interface CoverProviderPreset {
  readonly service: CoverProviderId;
  readonly label: string;
  readonly baseUrl: string;
  readonly api: "responses" | "images" | "gemini" | "minimax";
  readonly defaultModel: string;
  readonly models: readonly string[];
}

export const COVER_PROVIDER_PRESETS: readonly CoverProviderPreset[] = [
  {
    service: "kkaiapi",
    label: "kkaiapi",
    baseUrl: "https://api.kkaiapi.com/v1",
    api: "images",
    defaultModel: "gpt-image-2",
    models: ["gpt-image-2"],
  },
  {
    service: "openai",
    label: "OpenAI Images",
    baseUrl: "https://api.openai.com/v1",
    api: "images",
    defaultModel: "gpt-image-2",
    models: ["gpt-image-2"],
  },
  {
    service: "google",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "gemini",
    defaultModel: "gemini-3.1-flash-image-preview",
    models: ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"],
  },
  {
    service: "minimax",
    label: "MiniMax",
    baseUrl: "https://api.minimax.io/v1",
    api: "minimax",
    defaultModel: "image-01",
    models: ["image-01"],
  },
];

export function resolveCoverProviderPreset(service: string | undefined): CoverProviderPreset | undefined {
  return COVER_PROVIDER_PRESETS.find((provider) => provider.service === service);
}

/** Resolve UI-qualified references only against this provider's known model IDs. */
export function normalizeCoverModelReference(requested: string | undefined, preset: CoverProviderPreset, configured?: string): string {
  const matches = (value:string, model:string) => [preset.service,preset.label].some(label =>
    [`${label} ${model}`, `${label}/${model}`, `${label} · ${model}`, `${label}:${model}`].includes(value));
  const configuredValue=configured?.trim() || preset.defaultModel;
  const configuredId=preset.models.find(model=>matches(configuredValue,model)) ?? configuredValue;
  const value=requested?.trim() || configuredId;
  const known=[configuredId,...preset.models];
  if(known.includes(value))return value;
  return known.find(model=>matches(value,model)) ?? value;
}

export function normalizeCoverBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) return undefined;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    return trimmed.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

export function coverSecretKey(service: string): string {
  return `cover:${service}`;
}
