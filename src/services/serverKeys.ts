// Optional server-side API keys from .env (never sent to the browser, never committed: .env is git-ignored).
// A key typed in the browser always wins; a server key fills in any provider the browser left empty.

import type { OrchestrateRequest } from "../types.js";

type Keys = OrchestrateRequest["keys"];

const ENV_NAMES: Record<keyof Keys, string> = {
  groqApiKey: "GROQ_API_KEY",
  geminiApiKey: "GEMINI_API_KEY",
  nvidiaApiKey: "NVIDIA_API_KEY",
  openrouterApiKey: "OPENROUTER_API_KEY",
  openaiApiKey: "OPENAI_API_KEY",
  cerebrasApiKey: "CEREBRAS_API_KEY",
  mistralApiKey: "MISTRAL_API_KEY",
  cloudflareApiKey: "CLOUDFLARE_API_TOKEN",
} as Record<keyof Keys, string>;

export function serverKeys(): Keys {
  const out: Record<string, string> = {};
  for (const [field, env] of Object.entries(ENV_NAMES)) {
    const v = process.env[env]?.trim();
    if (v) out[field] = v;
  }
  // Custom endpoint: CUSTOM_BASE_URL (+ optional CUSTOM_API_KEY / CUSTOM_MODEL).
  const url = process.env.CUSTOM_BASE_URL?.trim();
  if (url) out.customApiKey = [url, process.env.CUSTOM_API_KEY?.trim() || "none", process.env.CUSTOM_MODEL?.trim() || "auto"].join(" ");
  return out as Keys;
}

/** Browser keys first; server keys only for providers the browser didn't fill in. */
export function withServerKeys(keys: Keys | undefined): Keys {
  const merged: Record<string, string | undefined> = { ...serverKeys() };
  for (const [k, v] of Object.entries(keys ?? {})) if (typeof v === "string" && v.trim()) merged[k] = v.trim();
  return merged as Keys;
}

/** Which providers have a server key (names only, for the UI). */
export function serverKeyProviders(): string[] {
  const names: Record<string, string> = { groqApiKey: "groq", geminiApiKey: "gemini", nvidiaApiKey: "nvidia", openrouterApiKey: "openrouter", openaiApiKey: "openai", cerebrasApiKey: "cerebras", mistralApiKey: "mistral", cloudflareApiKey: "cloudflare", customApiKey: "custom" };
  return Object.keys(serverKeys()).map((k) => names[k]);
}
