// Cerebras, Mistral, Cloudflare Workers AI and a custom OpenAI-compatible endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTargets, normalizeOrder, providerOrder } from "../src/services/orchestrator.js";
import { chatCompletion } from "../src/providers/client.js";
import { customTarget, parseCloudflareKey, parseCustomKey } from "../src/providers/extra.js";
import { testKeys } from "../src/services/keytest.js";
import { serverKeyProviders, serverKeys } from "../src/services/serverKeys.js";
import { installFetch } from "./helpers.js";

test("each new key becomes a provider with the right endpoint", () => {
  const { relay } = buildTargets({ cerebrasApiKey: "csk-1", mistralApiKey: "m-1", cloudflareApiKey: "acc123:tok", customApiKey: "http://localhost:11434/v1 none qwen2.5-coder" }, "code", ["cerebras", "mistral", "cloudflare", "custom"]);
  assert.deepEqual(relay.map((t) => t.provider), ["cerebras", "mistral", "cloudflare", "custom"]);
  assert.equal(relay[0].baseUrl, "https://api.cerebras.ai/v1");
  assert.equal(relay[1].baseUrl, "https://api.mistral.ai/v1");
  assert.equal(relay[1].model, "codestral-latest");
  assert.equal(relay[2].baseUrl, "https://api.cloudflare.com/client/v4/accounts/acc123/ai/v1");
  assert.equal(relay[2].apiKey, "tok");
  assert.deepEqual([relay[3].baseUrl, relay[3].apiKey, relay[3].model], ["http://localhost:11434/v1", "none", "qwen2.5-coder"]);
});

test("key formats: Cloudflare needs ACCOUNT_ID:TOKEN; custom needs a URL, key and model are optional", () => {
  assert.equal(parseCloudflareKey("just-a-token"), undefined);
  assert.deepEqual(parseCloudflareKey("abc:tok"), { accountId: "abc", token: "tok" });
  assert.equal(parseCustomKey("no-url-here"), undefined);
  assert.deepEqual(parseCustomKey("http://localhost:3001/v1/chat/completions freellmapi-x"), { baseUrl: "http://localhost:3001/v1", apiKey: "freellmapi-x", model: "auto" });
  assert.equal(buildTargets({ cloudflareApiKey: "bad" }, "code").relay.length, 0, "a malformed key is ignored, not a crash");
});

test("default order: new free providers come before paid OpenAI, also when .env names the old five", () => {
  assert.deepEqual(normalizeOrder(["Cerebras", "gemini", "custom", "nope"]), ["cerebras", "google", "custom"]);
  const saved = process.env.BATON_PROVIDER_ORDER;
  const p = process.env.BATON_PLANNER_ORDER;
  delete process.env.BATON_PLANNER_ORDER;
  process.env.BATON_PROVIDER_ORDER = "nvidia,groq,google,openrouter,openai";
  try {
    assert.deepEqual(providerOrder("planner"), ["nvidia", "groq", "google", "openrouter", "cerebras", "mistral", "cloudflare", "custom", "openai"]);
  } finally {
    if (saved === undefined) delete process.env.BATON_PROVIDER_ORDER;
    else process.env.BATON_PROVIDER_ORDER = saved;
    if (p !== undefined) process.env.BATON_PLANNER_ORDER = p;
  }
});

test("Cloudflare calls ask for enough output tokens (its default is 256) and use the account URL", async () => {
  let seen: { url: string; body: any } | undefined;
  installFetch(({ url, body }) => {
    seen = { url, body };
    return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }));
  });
  const [cf] = buildTargets({ cloudflareApiKey: "acc9:tok" }, "code", ["cloudflare"]).relay;
  await chatCompletion(cf, [{ role: "user", content: "hi" }]);
  assert.equal(seen!.url, "https://api.cloudflare.com/client/v4/accounts/acc9/ai/v1/chat/completions");
  assert.equal(seen!.body.max_tokens, 8192);
  assert.equal(seen!.body.model, "@cf/openai/gpt-oss-120b");
});

test("a custom endpoint gets the same failover: a 429 there passes the file to the next provider", async () => {
  installFetch(({ url }) =>
    url.startsWith("http://local.test")
      ? new Response('{"error":{"message":"Rate limit exceeded: per minute"}}', { status: 429 })
      : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })),
  );
  const t = customTarget("http://local.test/v1 k m1")!;
  await assert.rejects(chatCompletion(t, [{ role: "user", content: "x" }]), (e: any) => e.kind === "rate_limit");
});

test("Test keys: Cloudflare is checked with its model search; a custom endpoint without /models still counts as reachable", async () => {
  installFetch(({ url }) => {
    if (url.includes("/ai/models/search")) return new Response(JSON.stringify({ result: [{ name: "@cf/openai/gpt-oss-120b" }] }));
    if (url.startsWith("http://local.test")) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ data: [{ id: "gpt-oss-120b" }] }));
  });
  const results = await testKeys({ cloudflareApiKey: "acc:tok", customApiKey: "http://local.test/v1", cerebrasApiKey: "csk" });
  const by = Object.fromEntries(results.map((r) => [r.provider, r]));
  assert.equal(by.cloudflare.ok, true);
  assert.deepEqual(by.cloudflare.configuredAvailable, ["@cf/openai/gpt-oss-120b"]);
  assert.equal(by.custom.ok, true);
  assert.equal(by.cerebras.ok, true);
});

test("server keys from .env: CEREBRAS_API_KEY, MISTRAL_API_KEY, CLOUDFLARE_API_TOKEN (+ account id), CUSTOM_BASE_URL", () => {
  const names = ["CEREBRAS_API_KEY", "MISTRAL_API_KEY", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CUSTOM_BASE_URL", "CUSTOM_MODEL"];
  const old = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  Object.assign(process.env, { CEREBRAS_API_KEY: "c", MISTRAL_API_KEY: "m", CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acc", CUSTOM_BASE_URL: "http://x.test/v1", CUSTOM_MODEL: "auto" });
  try {
    const k = serverKeys();
    assert.equal(k.customApiKey, "http://x.test/v1 none auto");
    for (const p of ["cerebras", "mistral", "cloudflare", "custom"]) assert.ok(serverKeyProviders().includes(p), p);
    const { relay } = buildTargets(k, "code", ["cloudflare"]);
    assert.equal(relay[0].baseUrl, "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1");
  } finally {
    for (const n of names) if (old[n] === undefined) delete process.env[n];
    else process.env[n] = old[n];
  }
});

test("free limits: built-in tokens/minute caps for Groq, Cerebras and Mistral; .env can override one, 'none=0' turns them off", async () => {
  const { tpmLimit } = await import("../src/providers/pacer.js");
  const old = process.env.BATON_TPM_LIMITS;
  try {
    process.env.BATON_TPM_LIMITS = "groq=8000";
    assert.deepEqual([tpmLimit("groq", "m"), tpmLimit("cerebras", "m"), tpmLimit("mistral", "m")], [8000, 60000, 500000]);
    process.env.BATON_TPM_LIMITS = "cerebras=30000";
    assert.equal(tpmLimit("cerebras", "m"), 30000);
    process.env.BATON_TPM_LIMITS = "none=0";
    assert.equal(tpmLimit("groq", "m"), undefined);
  } finally {
    if (old === undefined) delete process.env.BATON_TPM_LIMITS;
    else process.env.BATON_TPM_LIMITS = old;
  }
});

test("free limits: daily caps (Cloudflare neurons, Cerebras tokens/day) skip the provider until reset, not 'no credit'", async () => {
  const { classifyQuotaError } = await import("../src/providers/client.js");
  const cf = '{"errors":[{"code":4006,"message":"you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan if you would like to continue usage."}],"success":false}';
  assert.equal(classifyQuotaError(429, cf)?.kind, "DAILY_QUOTA");
  assert.equal(classifyQuotaError(429, '{"message":"Tokens per day limit exceeded - too many tokens processed.","type":"too_many_tokens_error"}')?.kind, "DAILY_QUOTA");
});
