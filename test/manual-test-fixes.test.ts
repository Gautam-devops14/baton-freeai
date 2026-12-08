// Regression tests for the issues found in the manual test (chat export "thanks-chat-trail#1").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/index.js";
import { estimateTokens } from "../src/providers/client.js";
import { resetPacer } from "../src/providers/pacer.js";
import { gate } from "../src/services/gate.js";
import { FileHistoryStore } from "../src/services/history.js";
import { isStandaloneSnippet } from "../src/services/planner.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { patchClientWebPage } from "../src/services/webContract.js";
import { calls, installFetch } from "./helpers.js";

const server = () => buildServer({ history: new FileHistoryStore(mkdtempSync(join(tmpdir(), "baton-mt-"))), store: new InMemoryWorkspaceStore() });
const reply = (content: string, total = 15) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: total - 5, completion_tokens: 5, total_tokens: total } }));
const isPlanner = (body: any) => String(body.messages?.[0]?.content ?? "").includes("Task Architect");
const assignment = (body: any) => /Produce the full contents of `([^`]+)`/.exec(String(body.messages?.[1]?.content ?? ""))?.[1];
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

// A StatOS-like project: ~16 KB of CSS and JS (the size that cost ~4,000 planner tokens before).
const STATOS_HTML = '<!doctype html><html><head><title>StatOS</title><link rel="stylesheet" href="styles.css"></head><body><main id="app"></main><script type="module" src="script.js"></script></body></html>';
const STATOS_CSS = Array.from({ length: 200 }, (_, i) => `.card-${i} { padding: ${i % 9}px; color: #333; border-radius: 4px; }`).join("\n");
const STATOS_JS = Array.from({ length: 150 }, (_, i) => `export function stat${i}(xs) { return xs.reduce((a, b) => a + b, 0) / (xs.length || 1) + ${i}; }`).join("\n");

async function statosProject(app: ReturnType<typeof server>) {
  installFetch(({ body }) => {
    if (isPlanner(body))
      return reply('{"decisions":{"archetype":"CLIENT_WEB"},"tasks":[{"title":"page","targetArtifact":"index.html"},{"title":"styles","targetArtifact":"styles.css"},{"title":"logic","targetArtifact":"script.js"}]}');
    const file = assignment(body)!;
    return reply("```\n" + (file === "index.html" ? STATOS_HTML : file === "styles.css" ? STATOS_CSS : STATOS_JS) + "\n```");
  });
  const first = await post(app, { userPrompt: "Build StatOS, a statistics dashboard" });
  assert.equal(first.status, "success");
  return first;
}

// ---------- Bug 1: short or unclear messages never trigger a build ----------

test("bug 1: 'statos', 'thanks1', 'hii bro', 'how are yu' are answered locally with 0 tokens and 0 provider calls", async () => {
  installFetch(() => {
    throw new Error("no provider call expected");
  });
  const app = server();
  for (const p of ["statos", "thanks1", "hii bro", "how are yu", "hiii", "heyy", "yo", "sup", "bro", "hi bro", "thx", "ty"]) {
    const out = await post(app, { userPrompt: p });
    assert.equal(out.status, "gated", p);
    assert.equal(calls.length, 0, p);
  }
  const status = await post(app, { userPrompt: "statos" });
  assert.equal(status.kind, "command");
  assert.match(status.response, /Baton is ready\. Providers with keys: .*Groq ✓/);
  assert.doesNotMatch(status.response, /api\/orchestrate/);
});

test("bug 1: gate fuzzy matching follows the edit-distance rules and never touches words under 4 letters", () => {
  assert.equal(gate("statos")?.match, "status"); // 6 letters, 1 edit
  assert.equal(gate("cancle"), null, "a swap is 2 edits: too many for a 6-letter word");
  assert.equal(gate("helo")?.kind, "chit_chat"); // hello, 1 edit
  assert.equal(gate("thankyouu")?.kind, "chit_chat"); // 9 letters, <= 2 edits
  assert.equal(gate("stp"), null, "3-letter words are never fuzzy-matched");
  for (const p of ["clean the code", "stop the timer app", "make a hello page", "status page in React"]) assert.equal(gate(p), null, p);
});

test("bug 1: a 1-2 word message with no action verb gets a clarifying reply instead of a planned project (0 tokens)", async () => {
  installFetch(() => {
    throw new Error("no provider call expected");
  });
  const app = server();
  const blue = await post(app, { userPrompt: "blue" });
  assert.equal(blue.status, "gated");
  assert.equal(blue.kind, "clarify");
  assert.match(blue.response, /Tell me what to build/);
  const typo = await post(app, { userPrompt: "staus check" });
  assert.equal(typo.kind, "clarify");
  assert.match(typo.response, /Did you mean `status`\?/);
  assert.equal(calls.length, 0);
  // Short but clear requests still go to the planner.
  installFetch(({ body }) => (isPlanner(body) ? reply('{"answer":"ok"}') : reply("x")));
  for (const p of ["todo app", "snake game", "recursion?"]) assert.notEqual((await post(app, { userPrompt: p })).status, "gated", p);
});

// ---------- Bug 2: general follow-up questions don't send the project to the planner ----------

test("bug 2: a general question in a chat with a project costs under 1,500 tokens (planner gets outlines, not file text)", async () => {
  const app = server();
  const first = await statosProject(app);
  const plannerPrompts: string[] = [];
  const ANSWER = '{"answer":"A closure is a function that remembers the variables of the scope it was created in, even after that scope has returned. Example: function counter(){ let n = 0; return () => ++n; }"}';
  installFetch(({ body }) => {
    plannerPrompts.push(body.messages.map((m: any) => m.content).join("\n"));
    return new Response(JSON.stringify({ choices: [{ message: { content: ANSWER } }] })); // no usage: Baton estimates it
  });
  const out = await post(app, { userPrompt: "What is a closure in JavaScript?", continueFrom: first.historyId });
  assert.equal(out.status, "answered");
  assert.equal(plannerPrompts.length, 1, "one call: no second answer call for a general question");
  const tokens = estimateTokens(plannerPrompts[0]) + estimateTokens(ANSWER);
  assert.ok(tokens < 1500, `general question cost ${tokens} tokens`);
  assert.ok(out.usage.total.totalTokens < 1500, `reported ${out.usage.total.totalTokens} tokens`);
  assert.doesNotMatch(plannerPrompts[0], /\.card-150 \{/, "no full CSS text");
  assert.doesNotMatch(plannerPrompts[0], /stat140\(xs\) \{ return/, "no full JS text");
  assert.match(plannerPrompts[0], /- styles\.css \(\d+(\.\d)? KB\)/);
});

test("bug 2: a question about the project's own files gets them in a second, answer-only call", async () => {
  const app = server();
  const first = await statosProject(app);
  const seen: string[] = [];
  installFetch(({ body }) => {
    const text = body.messages.map((m: any) => m.content).join("\n");
    seen.push(text);
    return reply(isPlanner(body) ? '{"needFiles":["index.html"]}' : '{"answer":"Your page has no background rule, so it inherits black."}');
  });
  const out = await post(app, { userPrompt: "why is my index.html black?", continueFrom: first.historyId });
  assert.equal(out.status, "answered");
  assert.match(out.answer, /no background rule/);
  assert.equal(seen.length, 2);
  assert.ok(seen[1].includes(STATOS_HTML), "the answer call gets the full file it asked for");
  assert.ok(!seen[1].includes(".card-150 {"), "...and only that file");
});

// ---------- Bug 3: pasted code is answered on its own; a new project doesn't edit the old one ----------

test("bug 3: pasted standalone code is answered in chat and changes no project file, even if the planner tries to", async () => {
  const app = server();
  const first = await statosProject(app);
  const plannerUser: string[] = [];
  installFetch(({ body }) => {
    if (isPlanner(body)) {
      plannerUser.push(body.messages[1].content);
      // Worst case: the model still tries to merge it into script.js.
      return reply('{"tasks":[{"title":"add the fixed add function","targetArtifact":"script.js"}]}');
    }
    throw new Error("no build step expected");
  });
  const out = await post(app, { userPrompt: "Fix this: function add(a,b){ return a - b }", continueFrom: first.historyId });
  assert.equal(out.status, "answered");
  assert.deepEqual(out.artifacts, {}, "no files changed");
  assert.match(plannerUser[0], /NOT part of their current project/);
  assert.doesNotMatch(plannerUser[0], /script\.js/, "standalone: the project isn't sent at all");
  assert.equal(isStandaloneSnippet("Fix this: function add(a,b){ return a - b }", { "script.js": STATOS_JS }), true);
  assert.equal(isStandaloneSnippet("fix: function stat3(xs) { return 0 }", { "script.js": STATOS_JS }), false, "a function that exists in the project is a project edit");
  assert.equal(isStandaloneSnippet("make the header blue", { "script.js": STATOS_JS }), false, "plain requests aren't snippets");
});

test("bug 3: a clearly different new project inside a chat asks instead of editing the existing files", async () => {
  const app = server();
  const first = await statosProject(app);
  installFetch(({ body }) => {
    if (isPlanner(body)) {
      assert.match(body.messages[0].content, /clearly DIFFERENT new project/);
      return reply('{"newProject": true}');
    }
    throw new Error("no build step expected");
  });
  const out = await post(app, { userPrompt: "ek simple todo app bana do", continueFrom: first.historyId });
  assert.equal(out.status, "answered");
  assert.match(out.answer, /Start a new project, or add this to the current one\?/);
  assert.deepEqual(out.artifacts, {});
});

// ---------- Bug 4: a long pacing wait passes the baton instead of waiting ----------

test("bug 4: when Groq pacing would wait more than 3s, the call fails over to the next provider immediately", async () => {
  await withEnv({ BATON_TPM_LIMITS: "groq=5000", BATON_TPM_OUTPUT_RESERVE: "100", BATON_PACER_WINDOW_MS: "60000" }, async () => {
    resetPacer();
    const app = server();
    const PLAN = '{"tasks":[{"title":"page","targetArtifact":"index.html"}]}';
    const PAGE = "```html\n<!doctype html><html><head></head><body>hi</body></html>\n```";
    installFetch(({ url, body }) => (isPlanner(body) ? reply(PLAN) : reply(PAGE, url.includes("groq") ? 4900 : 50)));
    const order = ["groq", "google"];
    const keys = { groqApiKey: "g", geminiApiKey: "m" };
    const first = await post(app, { userPrompt: "build a hello page", keys, providerOrder: order });
    assert.equal(first.status, "success");
    const t0 = Date.now();
    const second = await post(app, { userPrompt: "build a goodbye page", keys, providerOrder: order });
    const ms = Date.now() - t0;
    assert.equal(second.status, "success");
    assert.ok(ms < 3000, `took ${ms}ms: should not wait ~60s for Groq`);
    const msgs = second.executionLogs.map((l: any) => l.message);
    assert.ok(msgs.some((m: string) => /^groq busy for \d+s → passed to (Gemini|google)/.test(m)), msgs.join("\n"));
    assert.ok(!msgs.some((m: string) => /^pacing: waiting/.test(m)));
    assert.ok(second.executionLogs.some((l: any) => l.event === "execute" && l.provider === "google" && /Generated index\.html/.test(l.message)));
    resetPacer();
  });
});

// ---------- Bug 5: the CLIENT_WEB contract is enforced on index.html ----------

test("bug 5: index.html with a classic script and a missing stylesheet is auto-patched (0 tokens) and logged", async () => {
  const app = server();
  const BAD = '<!doctype html><html><head><title>x</title></head><body><button id="go">Go</button><script src="script.js"></script></body></html>';
  let modelCalls = 0;
  installFetch(({ body }) => {
    modelCalls++;
    if (isPlanner(body))
      return reply('{"decisions":{"archetype":"CLIENT_WEB"},"tasks":[{"title":"styles","targetArtifact":"styles.css"},{"title":"logic","targetArtifact":"script.js"},{"title":"page","targetArtifact":"index.html"}]}');
    const file = assignment(body)!;
    return reply("```\n" + (file === "index.html" ? BAD : file === "styles.css" ? "body { color: red; }" : "document.getElementById('go').onclick = () => alert(1);") + "\n```");
  });
  const out = await post(app, { userPrompt: "build a button page" });
  assert.equal(out.status, "success");
  assert.equal(modelCalls, 4, "plan + 3 files: patching costs no model call");
  const html: string = out.artifacts["index.html"];
  assert.match(html, /<script type="module" src="script\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="styles\.css">\n<\/head>/);
  assert.ok(out.executionLogs.some((l: any) => l.model === "validator" && /set type="module" on script\.js; linked styles\.css|linked styles\.css; set type="module" on script\.js/.test(l.message)));
});

test("bug 5: missing script tags are added; imported modules and inline-handler globals are respected", () => {
  const files = { "app.js": 'import { x } from "./util.js";', "util.js": "export const x = 1;", "legacy.js": "function addTodo() {}" };
  const page = '<html><head></head><body><button onclick="addTodo()">+</button><script src="legacy.js"></script></body></html>';
  const p = patchClientWebPage("index.html", page, ["app.js", "util.js", "legacy.js"], files)!;
  assert.match(p.html, /<script type="module" src="app\.js"><\/script>\n<\/body>/);
  assert.doesNotMatch(p.html, /util\.js/, "util.js is loaded by app.js's import");
  assert.match(p.html, /<script src="legacy\.js">/, "kept classic: the inline onclick needs its global function");
  assert.equal(patchClientWebPage("index.html", '<html><head><link rel="stylesheet" href="./a.css"></head><body><script type="module" src="./b.js"></script></body></html>', ["a.css", "b.js"], {}), undefined, "a correct page is left alone");
});
