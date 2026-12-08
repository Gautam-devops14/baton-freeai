// More free tiers, all speaking the OpenAI chat format: Cerebras, Mistral, Cloudflare Workers AI, and a
// "custom" slot for any OpenAI-compatible endpoint (a local Ollama/LM Studio, LiteLLM, FreeLLMAPI, ...).
// Model IDs change often; when the configured ones are gone, Baton discovers a current one from /models.
import type { ProviderTarget, TaskType } from "../types.js";

const list = (env: string | undefined, fallback: string[]) => {
  const parsed = env?.split(",").map((m) => m.trim()).filter(Boolean);
  return parsed?.length ? parsed : fallback;
};
const pick = (models: { code: string[]; general: string[] }, taskType: TaskType) => {
  const [model, ...fallbackModels] = taskType === "code" ? models.code : models.general;
  return { model, fallbackModels };
};

// ---------- Cerebras: very fast, generous free tier ----------
export const CEREBRAS_BASE_URL = process.env.CEREBRAS_BASE_URL ?? "https://api.cerebras.ai/v1";
const CEREBRAS_DEFAULT = ["gpt-oss-120b", "qwen-3-235b-a22b-instruct-2507", "llama-3.3-70b", "llama3.1-8b"];
export const CEREBRAS_MODELS = {
  code: list(process.env.CEREBRAS_CODE_MODELS, CEREBRAS_DEFAULT),
  general: list(process.env.CEREBRAS_GENERAL_MODELS, CEREBRAS_DEFAULT),
};
export function cerebrasTarget(apiKey: string, taskType: TaskType): ProviderTarget {
  return {
    provider: "cerebras",
    ...pick(CEREBRAS_MODELS, taskType),
    baseUrl: CEREBRAS_BASE_URL,
    apiKey,
    modelHints: ["gpt-oss-120b", "qwen-3-coder", "qwen-3-235b", "llama-3.3-70b", "70b", "qwen", "llama"],
  };
}

// ---------- Mistral: free "Experiment" plan; Codestral for code ----------
export const MISTRAL_BASE_URL = process.env.MISTRAL_BASE_URL ?? "https://api.mistral.ai/v1";
export const MISTRAL_MODELS = {
  code: list(process.env.MISTRAL_CODE_MODELS, ["codestral-latest", "mistral-medium-latest", "mistral-small-latest"]),
  general: list(process.env.MISTRAL_GENERAL_MODELS, ["mistral-medium-latest", "mistral-small-latest", "mistral-large-latest"]),
};
export function mistralTarget(apiKey: string, taskType: TaskType): ProviderTarget {
  return {
    provider: "mistral",
    ...pick(MISTRAL_MODELS, taskType),
    baseUrl: MISTRAL_BASE_URL,
    apiKey,
    modelHints: taskType === "code" ? ["codestral", "devstral", "mistral-medium", "mistral-large", "mistral-small"] : ["mistral-medium", "mistral-large", "mistral-small"],
  };
}

// ---------- Cloudflare Workers AI: free daily allowance; needs the account id ----------
export const CLOUDFLARE_MODELS = {
  code: list(process.env.CLOUDFLARE_CODE_MODELS, ["@cf/openai/gpt-oss-120b", "@cf/qwen/qwen2.5-coder-32b-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"]),
  general: list(process.env.CLOUDFLARE_GENERAL_MODELS, ["@cf/openai/gpt-oss-120b", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"]),
};
/** The key field holds "ACCOUNT_ID:API_TOKEN" (the account id is part of the URL). */
export function parseCloudflareKey(raw: string): { accountId: string; token: string } | undefined {
  const i = raw.indexOf(":");
  const accountId = i > 0 ? raw.slice(0, i).trim() : (process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const token = (i > 0 ? raw.slice(i + 1) : raw).trim();
  return accountId && token ? { accountId, token } : undefined;
}
export const cloudflareBaseUrl = (accountId: string) =>
  process.env.CLOUDFLARE_BASE_URL ?? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
export function cloudflareTarget(raw: string, taskType: TaskType): ProviderTarget | undefined {
  const k = parseCloudflareKey(raw);
  if (!k) return undefined;
  return {
    provider: "cloudflare",
    ...pick(CLOUDFLARE_MODELS, taskType),
    baseUrl: cloudflareBaseUrl(k.accountId),
    apiKey: k.token,
    // Workers AI replies with only 256 tokens unless asked for more.
    defaultMaxTokens: 8192,
    supportsJsonMode: false,
    modelHints: ["gpt-oss-120b", "qwen2.5-coder", "llama-3.3-70b", "70b", "qwen", "llama"],
  };
}

// ---------- Custom: any OpenAI-compatible endpoint ----------
/**
 * The key field holds "BASE_URL [API_KEY] [MODEL]", separated by spaces, e.g.
 * "http://localhost:3001/v1 freellmapi-abc auto" or "http://localhost:11434/v1 none qwen2.5-coder".
 * CUSTOM_BASE_URL / CUSTOM_MODEL in .env fill in what the field leaves out.
 */
export function parseCustomKey(raw: string): { baseUrl: string; apiKey: string; model: string } | undefined {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const url = parts.find((p) => /^https?:\/\//i.test(p)) ?? process.env.CUSTOM_BASE_URL;
  const rest = parts.filter((p) => !/^https?:\/\//i.test(p));
  if (!url) return undefined;
  const apiKey = rest[0] && rest[0].toLowerCase() !== "none" ? rest[0] : "none";
  const model = rest[1] ?? process.env.CUSTOM_MODEL ?? "auto";
  return { baseUrl: url.replace(/\/+$/, "").replace(/\/chat\/completions$/, ""), apiKey, model };
}
export function customTarget(raw: string): ProviderTarget | undefined {
  const c = parseCustomKey(raw);
  if (!c) return undefined;
  return {
    provider: "custom",
    model: c.model,
    fallbackModels: [],
    baseUrl: c.baseUrl,
    apiKey: c.apiKey,
    supportsJsonMode: false,
    streamUsage: false,
    modelHints: ["coder", "gpt-oss", "qwen", "llama", "deepseek", "mistral", "gemma", "instruct", /./],
  };
}
