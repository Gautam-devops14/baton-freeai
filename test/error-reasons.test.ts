// Provider errors are classified by their body (per-minute vs per-day vs no credit vs bad key), and a failed run
// always tells the user why.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/index.js";
import { chatCompletion, classifyQuotaError, ProviderError } from "../src/providers/client.js";
import { busyUntilFor } from "../src/providers/memory.js";
import { FileHistoryStore } from "../src/services/history.js";
import { scriptView } from "../src/services/relevance.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { installFetch } from "./helpers.js";

// ---------- sample error bodies, as each provider sends them ----------
const GEMINI_PER_MINUTE = JSON.stringify({
  error: {
    code: 429,
    message: "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", quotaValue: "15" }] },
      { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Learn more about Gemini API quotas", url: "https://ai.google.dev/gemini-api/docs/rate-limits" }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" },
    ],
  },
});
const GEMINI_PER_DAY = GEMINI_PER_MINUTE.replace("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "GenerateRequestsPerDayPerProjectPerModel-FreeTier").replace('"15"', '"1500"').replace('"45s"', '"21s"');
const GEMINI_BAD_KEY = JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } });
const GROQ_PER_MINUTE = JSON.stringify({ error: { message: "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7100, Requested 1600. Please try again in 5.25s.", type: "tokens", code: "rate_limit_exceeded" } });
const GROQ_PER_DAY = JSON.stringify({ error: { message: "Rate limit reached for model `llama-3.3-70b-versatile` in organization `org_x` service tier `on_demand` on requests per day (RPD): Limit 1000, Used 1000, Requested 1. Please try again in 1h12m4s.", type: "requests", code: "rate_limit_exceeded" } });
const GROQ_BAD_KEY = JSON.stringify({ error: { message: "Invalid API Key", type: "invalid_request_error", code: "invalid_api_key" } });
const OPENROUTER_PER_MINUTE = JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-min. ", code: 429 } });
const OPENROUTER_PER_DAY = JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day", code: 429 } });
const OPENROUTER_NO_CREDIT = JSON.stringify({ error: { message: "Insufficient credits. Add more using https://openrouter.ai/settings/credits", code: 402 } });
const OPENAI_NO_CREDIT = JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", param: null, code: "insufficient_quota" } });
const OPENAI_PER_MINUTE = JSON.stringify({ error: { message: "Rate limit reached for gpt-4o-mini in organization org-x on requests per min (RPM): Limit 3, Used 3, Requested 1. Please try again in 20s.", type: "requests", code: "rate_limit_exceeded" } });
const OPENAI_BAD_KEY = JSON.stringify({ error: { message: "Incorrect API key provided: sk-abc. You can find your API key at https://platform.openai.com/account/api-keys.", type: "invalid_request_error", code: "invalid_api_key" } });
const NVIDIA_PLAIN_429 = JSON.stringify({ status: 429, title: "Too Many Requests" });
const NVIDIA_NO_CREDIT = JSON.stringify({ status: 402, title: "Payment Required", detail: "Account credits exhausted" });
const NVIDIA_FORBIDDEN = JSON.stringify({ status: 403, title: "Forbidden", detail: "Authorization failed" });

test("classifier: per-minute 429s from every provider are RATE_LIMIT with their retry delay (Gemini's 'billing details' text included)", () => {
  assert.deepEqual(classifyQuotaError(429, GEMINI_PER_MINUTE), { kind: "RATE_LIMIT", retryAfterMs: 45_000 });
  assert.deepEqual(classifyQuotaError(429, GROQ_PER_MINUTE), { kind: "RATE_LIMIT", retryAfterMs: 5250 });
  assert.deepEqual(classifyQuotaError(429, OPENAI_PER_MINUTE), { kind: "RATE_LIMIT", retryAfterMs: 20_000 });
  assert.deepEqual(classifyQuotaError(429, OPENROUTER_PER_MINUTE), { kind: "RATE_LIMIT", retryAfterMs: 60_000 }, "no delay given: 60s fallback");
  assert.equal(classifyQuotaError(429, NVIDIA_PLAIN_429), undefined, "a plain 429 stays a short, ordinary rate limit");
});

test("classifier: per-day quotas are DAILY_QUOTA (even when a short retryDelay is present)", () => {
  assert.equal(classifyQuotaError(429, GEMINI_PER_DAY)?.kind, "DAILY_QUOTA");
  assert.equal(classifyQuotaError(429, GROQ_PER_DAY)?.kind, "DAILY_QUOTA");
  assert.equal(classifyQuotaError(429, OPENROUTER_PER_DAY)?.kind, "DAILY_QUOTA");
});

test("classifier: billing errors are NO_CREDIT and 401/403 or 'key not valid' are INVALID_KEY", () => {
  assert.equal(classifyQuotaError(429, OPENAI_NO_CREDIT)?.kind, "NO_CREDIT");
  assert.equal(classifyQuotaError(402, OPENROUTER_NO_CREDIT)?.kind, "NO_CREDIT");
  assert.equal(classifyQuotaError(402, NVIDIA_NO_CREDIT)?.kind, "NO_CREDIT");
  assert.equal(classifyQuotaError(400, GEMINI_BAD_KEY)?.kind, "INVALID_KEY");
  assert.equal(classifyQuotaError(401, GROQ_BAD_KEY)?.kind, "INVALID_KEY");
  assert.equal(classifyQuotaError(401, OPENAI_BAD_KEY)?.kind, "INVALID_KEY");
  assert.equal(classifyQuotaError(403, NVIDIA_FORBIDDEN)?.kind, "INVALID_KEY");
  assert.equal(classifyQuotaError(500, '{"error":"oops"}'), undefined);
});

const gemini = () => ({ provider: "google", model: "g1", fallbackModels: [] as string[], baseUrl: "https://gemini.test/v1", apiKey: "m" });
const failWith = async (status: number, body: string) => {
  installFetch(() => new Response(body, { status }));
  const t = gemini();
  const err = await chatCompletion(t, [{ role: "user", content: "hi" }]).then(() => undefined, (e) => e as ProviderError);
  return { err: err!, busyMs: (busyUntilFor(t) ?? Date.now()) - Date.now() };
};

test("Gemini per-minute 429: a short rate limit for the retry delay, not 'no credit', and Gemini is not skipped for long", async () => {
  const { err, busyMs } = await failWith(429, GEMINI_PER_MINUTE);
  assert.equal(err.kind, "rate_limit");
  assert.equal(err.retryAfterMs, 45_000);
  assert.ok(busyMs <= 0, "not marked busy for an hour");
});

test("per-day quota skips the provider until it resets; no credit and bad keys skip it with a clear reason", async () => {
  const day = await failWith(429, GEMINI_PER_DAY);
  assert.equal(day.err.kind, "rate_limit");
  assert.ok(day.busyMs > 30 * 60_000, "skipped for the daily-limit period");
  const broke = await failWith(429, OPENAI_NO_CREDIT);
  assert.equal(broke.err.kind, "billing");
  assert.ok(broke.busyMs > 30 * 60_000);
  const bad = await failWith(400, GEMINI_BAD_KEY);
  assert.equal(bad.err.kind, "auth");
  assert.ok(bad.busyMs > 60_000);
});

// ---------- 2. a failed run always carries a reason ----------

const server = () => buildServer({ history: new FileHistoryStore(mkdtempSync(join(tmpdir(), "baton-er-"))), store: new InMemoryWorkspaceStore() });
const isPlanner = (body: any) => String(body.messages?.[0]?.content ?? "").includes("Task Architect");
const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
const PLAN = '{"tasks":[{"title":"page","targetArtifact":"index.html"}]}';

test("a run where every provider fails is 'failed' with a non-empty message naming when a provider is free again", async () => {
  const app = server();
  installFetch(({ url, body }) => {
    if (isPlanner(body)) return ok(PLAN);
    return url.includes("groq") ? new Response(GROQ_PER_MINUTE, { status: 429 }) : new Response(GEMINI_PER_MINUTE, { status: 429 });
  });
  const out = (await app.inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "make the background dark blue on a page", keys: { groqApiKey: "g", geminiApiKey: "m" }, providerOrder: ["groq", "google"] } })).json();
  assert.equal(out.status, "failed");
  assert.ok(out.message && out.message.length > 20, `message: ${out.message}`);
  assert.match(out.message, /^Couldn't build index\.html\. All providers are rate-limited or busy right now\. (Groq|Gemini) is free again in \d+s\.$/);
  const rec = (await app.inject({ method: "GET", url: `/api/history/${out.historyId}` })).json();
  assert.equal(rec.message ?? rec.record?.message, out.message, "saved with the run, so the UI shows it later too");
});

test("a failed run with a key problem says which key and what is wrong", async () => {
  const app = server();
  installFetch(({ url, body }) => {
    if (isPlanner(body)) return ok(PLAN);
    return url.includes("groq") ? new Response(GROQ_PER_MINUTE, { status: 429 }) : new Response(GEMINI_BAD_KEY, { status: 400 });
  });
  const out = (await app.inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "build a hello page", keys: { groqApiKey: "g", geminiApiKey: "m" }, providerOrder: ["groq", "google"] } })).json();
  assert.equal(out.status, "failed");
  assert.match(out.message, /Groq: rate-limited \(free again in \d+s\)/);
  assert.match(out.message, /Gemini: your Gemini key is invalid \(check it in Settings\)/);
});

// ---------- 3. behaviour questions about a single-file app ----------

test("a behaviour question about a big single HTML file sends its scripts in full and only an outline of markup/CSS", async () => {
  const css = Array.from({ length: 120 }, (_, i) => `.item-${i} { margin: ${i}px; color: #123; }`).join("\n");
  const script = "<script>\nconst todos = JSON.parse(localStorage.getItem('todos') || '[]');\nfunction save(){ /* forgot localStorage.setItem */ }\n</script>";
  const html = `<!doctype html><html><head><title>Todos</title><style>\n${css}\n</style></head><body><h1>Todos</h1><ul id="list"></ul>${script}</body></html>`;
  const view = scriptView("index.html", html)!;
  assert.ok(view.includes("function save(){ /* forgot localStorage.setItem */ }"));
  assert.ok(!view.includes(".item-100 {"), "CSS not sent in full");
  assert.equal(scriptView("index.html", "<html><script>x()</script></html>"), undefined, "small files are sent whole");

  const app = server();
  installFetch(({ body }) => (isPlanner(body) ? ok('{"tasks":[{"title":"todo app","targetArtifact":"index.html"}]}') : ok("```html\n" + html + "\n```")));
  const first = (await app.inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "build a todo app", keys: { groqApiKey: "g" }, providerOrder: ["groq"] } })).json();
  const sent: string[] = [];
  installFetch(({ body }) => {
    sent.push(String(body.messages[1].content));
    return ok(isPlanner(body) ? '{"intent":"QUESTION","needFiles":["index.html"]}' : '{"answer":"save() never calls localStorage.setItem."}');
  });
  const out = (await app.inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "Why are my todos not saving after refresh?", keys: { groqApiKey: "g" }, providerOrder: ["groq"], continueFrom: first.historyId } })).json();
  assert.equal(out.status, "answered");
  assert.match(sent[1], /index\.html \(scripts in full, markup outlined\)/);
  assert.ok(sent[1].includes("function save()") && !sent[1].includes(".item-100 {"));
});
