// Regression tests for the re-test (chat export "dashboard-chat-export-2026-12-08-05-26").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/index.js";
import { chatCompletion, estimateTokens } from "../src/providers/client.js";
import { circuitAllows, resetCircuits } from "../src/providers/circuitBreaker.js";
import { FileHistoryStore } from "../src/services/history.js";
import { routeFullRewrite } from "../src/services/relay.js";
import { selectRelevantFiles } from "../src/services/relevance.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { calls, installFetch } from "./helpers.js";

const server = () => buildServer({ history: new FileHistoryStore(mkdtempSync(join(tmpdir(), "baton-rt-"))), store: new InMemoryWorkspaceStore() });
const reply = (content: string, total = 15) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: total - 5, completion_tokens: 5, total_tokens: total } }));
const overloaded = () => new Response('{"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}', { status: 503 });
const tooLarge = () =>
  new Response('{"error":{"message":"Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 13665","type":"tokens","code":"rate_limit_exceeded"}}', { status: 413 });
const isPlanner = (body: any) => String(body.messages?.[0]?.content ?? "").includes("Task Architect");
const userText = (body: any) => String(body.messages?.[1]?.content ?? "");
const assignment = (body: any) => /(?:Produce the full contents of|Change) `([^`]+)`/.exec(userText(body))?.[1];
const isGroq = (url: string) => url.includes("groq");
const post = async (app: ReturnType<typeof server>, payload: Record<string, unknown>) =>
  (await app.inject({ method: "POST", url: "/api/orchestrate", payload: { keys: { groqApiKey: "g" }, providerOrder: ["groq"], ...payload } })).json();

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

/** Build a project from fixed files (one plan call + one call per file). */
async function project(app: ReturnType<typeof server>, files: Record<string, string>, decisions: Record<string, string> = { archetype: "CLIENT_WEB" }, prompt = "Build a sales dashboard") {
  const plan = JSON.stringify({ decisions, tasks: Object.keys(files).map((f) => ({ title: f, targetArtifact: f })) });
  installFetch(({ body }) => (isPlanner(body) ? reply(plan) : reply("```\n" + files[assignment(body)!] + "\n```")));
  const out = await post(app, { userPrompt: prompt });
  assert.equal(out.status, "success", JSON.stringify(out.executionLogs?.map((l: any) => l.message)));
  return out;
}

const DASH_HTML = '<!doctype html><html><head><title>Sales</title><link rel="stylesheet" href="styles.css"></head><body><canvas id="chart"></canvas><script type="module" src="dashboard.js"></script></body></html>';
const DASH_CSS = "body { background: #fff; color: #222; }\n.card { padding: 8px; }";
// ~16 KB, like the script.js that came back cut off.
const BIG_JS = Array.from({ length: 220 }, (_, i) => `export function metric${i}(rows) {\n  return rows.filter((r) => r.month === ${i % 12}).length;\n}`).join("\n");

// ---------- 1. one-word prompts ask instead of building ----------

test("1: 'dashboard' asks one clarifying question with a single cheap call (<= 1,500 tokens, no plan, no files)", async () => {
  const app = server();
  const seen: any[] = [];
  installFetch(({ body }) => {
    seen.push(body);
    return reply('{"answer":"A dashboard for what? e.g. sales, students, fitness"}', 140);
  });
  const out = await post(app, { userPrompt: "dashboard" });
  assert.equal(out.status, "answered");
  assert.equal(out.answer, "A dashboard for what? e.g. sales, students, fitness");
  assert.equal(seen.length, 1, "one call");
  assert.ok(!isPlanner(seen[0]), "not a planning call");
  assert.ok(seen[0].max_tokens <= 150, "reply capped small");
  const tokens = estimateTokens(seen[0].messages.map((m: any) => m.content).join("\n")) + 30;
  assert.ok(tokens <= 1500 && out.usage.total.totalTokens <= 1500, `cost ${tokens} / ${out.usage.total.totalTokens}`);
  assert.deepEqual(out.artifacts, {});
});

test("1: in a chat with a project, an unrelated short message ('calculater') asks; a linked one ('darker colors') goes to the planner", async () => {
  const app = server();
  const first = await project(app, { "index.html": DASH_HTML, "styles.css": DASH_CSS, "dashboard.js": "export const x = 1;" });
  const seen: any[] = [];
  installFetch(({ body }) => {
    seen.push(body);
    return reply(isPlanner(body) ? '{"intent":"QUESTION","answer":"ok"}' : '{"answer":"A new calculator project, or add one to your sales dashboard?"}');
  });
  const calc = await post(app, { userPrompt: "calculater", continueFrom: first.historyId });
  assert.equal(calc.status, "answered");
  assert.deepEqual(calc.artifacts, {}, "no files changed");
  assert.ok(!isPlanner(seen[0]) && seen.length === 1);
  assert.match(userText(seen[0]), /Current project: "sales dashboard"/);
  seen.length = 0;
  await post(app, { userPrompt: "darker colors", continueFrom: first.historyId });
  assert.ok(isPlanner(seen[0]), "'color' appears in styles.css: a real follow-up");
});

// ---------- 2. a different project never merges into the current one ----------

test("2: a new-project request inside an existing chat changes no existing file (planner says NEW_PROJECT, or plans only a new page)", async () => {
  const app = server();
  const first = await project(app, { "index.html": DASH_HTML, "styles.css": DASH_CSS, "dashboard.js": "export const x = 1;" });
  for (const planReply of ['{"intent":"NEW_PROJECT"}', '{"decisions":{"calculatorIntegration":"yes"},"tasks":[{"title":"todo app","targetArtifact":"todo.html"}]}']) {
    let builds = 0;
    installFetch(({ body }) => {
      if (isPlanner(body)) return reply(planReply);
      builds++;
      return reply("```html\n<html></html>\n```");
    });
    const out = await post(app, { userPrompt: "Todo list app in one HTML file", continueFrom: first.historyId });
    assert.equal(out.status, "answered", planReply);
    assert.match(out.answer, /Start a new project, or add this to "sales dashboard"\?/);
    assert.deepEqual(out.artifacts, {}, "existing files untouched");
    assert.equal(builds, 0, "nothing built");
  }
});

test("2: decisions from an earlier request are not carried into a later plan (only project-level ones are)", async () => {
  const app = server();
  const first = await project(app, { "index.html": DASH_HTML, "styles.css": DASH_CSS }, { archetype: "CLIENT_WEB", calculatorIntegration: "embed a calculator widget" });
  const prompts: string[] = [];
  installFetch(({ body }) => {
    if (isPlanner(body)) return reply('{"intent":"EDIT_CURRENT","tasks":[{"title":"darker theme","targetArtifact":"styles.css"}]}');
    prompts.push(userText(body));
    return reply("```css\nbody { background: #111; color: #eee; }\n```");
  });
  const out = await post(app, { userPrompt: "make the theme darker", continueFrom: first.historyId });
  assert.equal(out.status, "success");
  assert.doesNotMatch(prompts[0], /calculatorIntegration/);
  assert.match(prompts[0], /archetype: CLIENT_WEB/);
});

// ---------- 3. big files are edited with edit blocks, never cut-off rewrites ----------

test("3: editing a >6 KB file asks for edit blocks only and applies them (whitespace-normalized match), no truncation", async () => {
  const app = server();
  const first = await project(app, { "index.html": DASH_HTML, "dashboard.js": BIG_JS });
  assert.ok(BIG_JS.length > 6000);
  const asks: string[] = [];
  installFetch(({ body }) => {
    if (isPlanner(body)) return reply('{"intent":"EDIT_CURRENT","tasks":[{"title":"count only paid rows in metric5","targetArtifact":"dashboard.js"}]}');
    asks.push(userText(body));
    // SEARCH copied with different indentation: placed by the normalized tier.
    return reply("<<<<<<< SEARCH\nexport function metric5(rows) {\n    return rows.filter((r) => r.month === 5).length;\n=======\nexport function metric5(rows) {\n  return rows.filter((r) => r.month === 5 && r.paid).length;\n>>>>>>> REPLACE");
  });
  const out = await post(app, { userPrompt: "count only paid rows in metric5", continueFrom: first.historyId });
  assert.equal(out.status, "success");
  assert.equal(asks.length, 1, "one call: no full-file retry");
  assert.match(asks[0], /NEVER send the whole file/);
  const js: string = out.artifacts["dashboard.js"];
  assert.match(js, /r\.month === 5 && r\.paid/);
  assert.equal(js, first.artifacts["dashboard.js"].replace("r.month === 5).length", "r.month === 5 && r.paid).length"), "rest of the file kept byte for byte");
  assert.ok(!out.executionLogs.some((l: any) => /reply cut off|unbalanced/.test(l.message)));
});

test("3: a cut-off whole-file reply for a big file is rejected, and the full rewrite goes to a model that can fit it", async () => {
  await withEnv({ BATON_TPM_LIMITS: "groq=8000" }, async () => {
    const app = server();
    const keys = { groqApiKey: "g", geminiApiKey: "m" };
    const order = ["groq", "google"];
    const plan = '{"decisions":{"archetype":"CLIENT_WEB"},"tasks":[{"title":"page","targetArtifact":"index.html"},{"title":"logic","targetArtifact":"dashboard.js"}]}';
    installFetch(({ body }) => (isPlanner(body) ? reply(plan) : reply("```\n" + (assignment(body) === "index.html" ? DASH_HTML : BIG_JS) + "\n```")));
    const first = await post(app, { userPrompt: "Build a sales dashboard", keys, providerOrder: order });
    assert.equal(first.status, "success");
    const hits: Array<{ groq: boolean; max?: number; full: boolean }> = [];
    installFetch(({ url, body }) => {
      if (isPlanner(body)) return reply('{"intent":"EDIT_CURRENT","tasks":[{"title":"rename metric5","targetArtifact":"dashboard.js"}]}');
      const full = /Produce the full contents of/.test(userText(body));
      hits.push({ groq: isGroq(url), max: body.max_tokens, full });
      // Groq: a whole file that stops mid-way (the bug). Gemini: the complete file.
      return isGroq(url) ? reply("```js\n" + BIG_JS.slice(0, 9000) + "\n```") : reply("```js\n" + BIG_JS.replace("metric5(", "salesMetric5(") + "\n```");
    });
    const out = await post(app, { userPrompt: "rename metric5 to salesMetric5", keys, providerOrder: order, continueFrom: first.historyId });
    assert.equal(out.status, "success", JSON.stringify(out.executionLogs.map((l: any) => l.message)));
    assert.match(out.artifacts["dashboard.js"], /salesMetric5\(/);
    assert.ok(!out.artifacts["dashboard.js"].endsWith(BIG_JS.slice(8990, 9000)), "the cut-off reply was never saved");
    const rewrite = hits.find((h) => h.full)!;
    assert.equal(rewrite.groq, false, "full rewrite routed away from Groq (input + output won't fit its 8,000 tokens/min)");
    assert.ok(rewrite.max! >= 5000, "max_tokens set high enough for the whole file");
    assert.ok(out.executionLogs.some((l: any) => /won't fit groq's output limit; routed to google/.test(l.message)));
  });
});

test("3: routeFullRewrite keeps small rewrites where they are and picks a provider whose limits fit big ones", async () => {
  await withEnv({ BATON_TPM_LIMITS: "groq=8000" }, async () => {
    const groq = { provider: "groq", model: "openai/gpt-oss-120b", baseUrl: "x", apiKey: "g" };
    const google = { provider: "google", model: "gemini", baseUrl: "y", apiKey: "m" };
    assert.equal(routeFullRewrite(4000, 1000, groq, [groq, google]).target, groq);
    const big = routeFullRewrite(16_000, 5000, groq, [groq, google]);
    assert.equal(big.target, google);
    assert.ok(big.fits && big.rerouted);
  });
});

// ---------- 4. project questions send only the relevant files ----------

test("4: a project question with 4 files sends only the relevant file in full (others as outlines)", async () => {
  const app = server();
  const TODO = '<!doctype html><html><body><ul id="todos"></ul><script>const todos = []; function addTodo(t){ todos.push(t); render(); } function render(){}</script></body></html>';
  const first = await project(app, { "index.html": DASH_HTML, "styles.css": DASH_CSS, "dashboard.js": BIG_JS, "todo.html": TODO });
  const bodies: any[] = [];
  installFetch(({ body }) => {
    bodies.push(body);
    // Worst case: the planner asks for every file.
    return reply(isPlanner(body) ? '{"intent":"QUESTION","needFiles":["index.html","styles.css","dashboard.js","todo.html"]}' : '{"answer":"You never write todos to localStorage."}');
  });
  const out = await post(app, { userPrompt: "Why is my todo list not saving after refresh?", continueFrom: first.historyId });
  assert.equal(out.status, "answered");
  assert.equal(bodies.length, 2);
  const answerCall = userText(bodies[1]);
  assert.ok(answerCall.includes(TODO), "todo.html in full");
  assert.ok(!answerCall.includes(BIG_JS.slice(5000, 5200)), "dashboard.js not in full");
  assert.ok(!answerCall.includes(DASH_HTML), "index.html not in full");
  assert.match(answerCall, /## Other project files \(outlines only\)\n=== index\.html ===/);
  assert.ok(estimateTokens(answerCall) < 1500, `answer call is ${estimateTokens(answerCall)} tokens, not ~13,000`);
  assert.deepEqual(selectRelevantFiles("why is index.html black?", { "index.html": DASH_HTML, "styles.css": DASH_CSS, "dashboard.js": BIG_JS }).full, ["index.html"]);
});

test("4: HTTP 413 skips the provider's other models for that payload (one Groq call per step), then passes on", async () => {
  const app = server();
  installFetch(({ url, body }) => {
    if (isGroq(url)) return tooLarge();
    return reply(isPlanner(body) ? '{"tasks":[{"title":"page","targetArtifact":"index.html"}]}' : "```html\n<!doctype html><html><head></head><body>ok</body></html>\n```");
  });
  const out = await post(app, { userPrompt: "build a hello page", keys: { groqApiKey: "g", geminiApiKey: "m" }, providerOrder: ["groq", "google"] });
  assert.equal(out.status, "success");
  const groqCalls = calls.filter((c) => isGroq(c.url));
  assert.equal(groqCalls.length, 2, `plan + 1 file: one Groq call each, got models ${groqCalls.map((c) => c.model).join(", ")}`);
  assert.ok(out.executionLogs.some((l: any) => /request too large for this provider; skipped its other models/.test(l.message)));
});

// ---------- Bonus: 2 overloaded replies in a row open the circuit for 60s ----------

test("bonus: after 2 consecutive 503s a provider is skipped for 60s instead of trying every model", async () => {
  await withEnv({ BATON_OVERLOAD_TRIP: "2", BATON_OVERLOAD_OPEN_MS: "60000" }, async () => {
    let clock = 1_000_000;
    installFetch(() => overloaded()); // resets provider memory (and the circuit clock), so set the fake clock after it
    resetCircuits(() => clock);
    const gemini = { provider: "google", model: "g1", fallbackModels: ["g2", "g3", "g4"], baseUrl: "https://gemini.test/v1", apiKey: "m" };
    await assert.rejects(chatCompletion(gemini, [{ role: "user", content: "hi" }], { canPassBaton: true }), /overloaded replies in a row/);
    assert.deepEqual(calls.map((c) => c.model), ["g1", "g2"], "stopped after 2, didn't walk g3 and g4");
    assert.equal(circuitAllows(gemini).ok, false, "skipped instantly for the next 60s");
    clock += 61_000;
    assert.equal(circuitAllows(gemini).ok, true, "tried again after 60s");
    // The last provider in the order (nobody to pass to) still tries every model.
    installFetch(() => overloaded());
    resetCircuits(() => clock);
    await assert.rejects(chatCompletion(gemini, [{ role: "user", content: "hi" }], { canPassBaton: false }));
    assert.deepEqual(calls.map((c) => c.model), ["g1", "g2", "g3", "g4"]);
    resetCircuits();
  });
});
