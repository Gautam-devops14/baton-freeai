#!/usr/bin/env node
// Baton prompt test: sends a fixed set of prompts to a running Baton server (real providers),
// checks each result against its budget, and prints a pass/fail table.
//
//   npm run dev                     (in one terminal: Baton on http://localhost:3000, keys in .env)
//   npm run eval                    (in another: run every scenario)
//   npm run eval -- --only dashboard,closure
//   npm run eval -- --base http://localhost:3000 --order groq,google
//
// Keys come from the server's .env (nothing is sent from here). A report is written to eval-results/.

import { mkdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const BASE = opt("base", process.env.BATON_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ONLY = opt("only", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ORDER = opt("order", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const TIMEOUT_MS = Number(opt("timeout", "300")) * 1000;

// ---------------------------------------------------------------------------------------------
// Scenarios. `after` = run as a follow-up of that scenario's project. Checks get the response.
// ---------------------------------------------------------------------------------------------
const tokens = (r) => r.usage?.total?.totalTokens ?? 0;
const files = (r) => Object.keys(r.artifacts ?? {});
const changed = (r) => [...(r.changes?.modified ?? []), ...(r.changes?.added ?? [])];

const check = {
  status: (...want) => (r) => (want.includes(r.status) ? null : `status ${r.status}, expected ${want.join(" or ")}`),
  maxTokens: (n) => (r) => (tokens(r) <= n ? null : `${tokens(r).toLocaleString()} tokens > ${n.toLocaleString()}`),
  zeroTokens: () => (r) => (tokens(r) === 0 ? null : `${tokens(r)} tokens, expected 0`),
  noFiles: () => (r) => (changed(r).length === 0 && (r.status !== "success" || files(r).length === 0) ? null : `files changed: ${changed(r).join(", ") || files(r).join(", ")}`),
  hasFile: (re) => (r) => (files(r).some((f) => re.test(f)) ? null : `no file matching ${re} (got ${files(r).join(", ") || "none"})`),
  onlyModifies: () => (r) => ((r.changes?.added ?? []).length === 0 && (r.changes?.modified ?? []).length > 0 ? null : `added ${JSON.stringify(r.changes?.added)}, modified ${JSON.stringify(r.changes?.modified)}`),
  replyMatches: (re) => (r) => (re.test(r.answer ?? r.response ?? r.message ?? "") ? null : `reply doesn't match ${re}: "${String(r.answer ?? r.response ?? r.message ?? "").slice(0, 80)}"`),
  maxSeconds: (s) => (r) => (r._ms <= s * 1000 ? null : `took ${(r._ms / 1000).toFixed(0)}s > ${s}s`),
};

const SCENARIOS = [
  // Gate: answered locally, 0 tokens
  { name: "typo-status", prompt: "statos", checks: [check.status("gated"), check.zeroTokens(), check.replyMatches(/ready|status/i)] },
  { name: "greeting", prompt: "hii bro", checks: [check.status("gated"), check.zeroTokens()] },
  { name: "thanks", prompt: "thanks1", checks: [check.status("gated"), check.zeroTokens()] },
  { name: "smalltalk", prompt: "how are yu", checks: [check.status("gated"), check.zeroTokens()] },
  // Short prompts: one clarifying question, no build
  { name: "dashboard", prompt: "dashboard", checks: [check.status("answered"), check.maxTokens(1500), check.noFiles(), check.replyMatches(/\?/)] },
  // A real build
  { name: "todo-build", prompt: "Build a simple todo list app in one HTML file that saves todos in localStorage", checks: [check.status("success"), check.hasFile(/\.html$/), check.maxTokens(20000), check.maxSeconds(180)] },
  // Follow-ups on the todo project
  { name: "closure", after: "todo-build", prompt: "What is a closure in JavaScript?", checks: [check.status("answered"), check.maxTokens(1500), check.noFiles()] },
  { name: "project-question", after: "todo-build", prompt: "Why would my todos not be saved after a refresh?", checks: [check.status("answered"), check.maxTokens(6000), check.noFiles()] },
  { name: "pasted-code", after: "todo-build", prompt: "Fix this: function add(a,b){ return a - b }", checks: [check.status("answered"), check.noFiles(), check.replyMatches(/a \+ b/)] },
  { name: "new-project", after: "todo-build", prompt: "Build a calculator app", checks: [check.status("answered"), check.noFiles(), check.replyMatches(/new project/i)] },
  { name: "short-unrelated", after: "todo-build", prompt: "calculater", checks: [check.status("answered", "gated"), check.noFiles()] },
  { name: "edit", after: "todo-build", prompt: "Make the page background dark blue", checks: [check.status("success"), check.onlyModifies(), check.maxTokens(12000)] },
];

// ---------------------------------------------------------------------------------------------

async function send(prompt, continueFrom) {
  const t0 = Date.now();
  const body = { userPrompt: prompt, keys: {}, ...(continueFrom ? { continueFrom } : {}), ...(ORDER.length ? { providerOrder: ORDER } : {}) };
  const res = await fetch(`${BASE}/api/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({ status: `http_${res.status}` }));
  return { ...json, _http: res.status, _ms: Date.now() - t0 };
}

const route = (r) => [...new Set((r.executionLogs ?? []).filter((l) => l.provider && !["baton"].includes(l.provider)).map((l) => l.provider))].join("→");
const pad = (s, n) => String(s).padEnd(n).slice(0, n);

async function main() {
  try {
    await fetch(`${BASE}/api/server-keys`, { signal: AbortSignal.timeout(5000) });
  } catch {
    console.error(`Baton isn't reachable at ${BASE}. Start it first: npm run dev`);
    process.exit(2);
  }
  const selected = SCENARIOS.filter((s) => !ONLY.length || ONLY.includes(s.name));
  // Follow-ups need their project: pull it in even if not selected.
  const needed = new Set(selected.map((s) => s.name));
  for (const s of selected) if (s.after) needed.add(s.after);
  const run = SCENARIOS.filter((s) => needed.has(s.name));

  console.log(`Baton prompt test against ${BASE}${ORDER.length ? ` (order ${ORDER.join(",")})` : ""}: ${run.length} prompts\n`);
  console.log(`${pad("", 3)}${pad("scenario", 18)}${pad("status", 10)}${pad("tokens", 9)}${pad("time", 7)}${pad("route", 22)}problem`);
  const results = [];
  const projectIds = {};
  for (const s of run) {
    let r;
    let problems;
    if (s.after && !projectIds[s.after]) {
      r = { status: "skipped", _ms: 0 };
      problems = [`needs ${s.after}, which didn't build`];
    } else {
      try {
        r = await send(s.prompt, s.after ? projectIds[s.after] : undefined);
        problems = s.checks.map((c) => c(r)).filter(Boolean);
        if (["error", "failed"].includes(r.status) || r._http >= 400) problems.unshift(`Baton said: ${String(r.message ?? r.error ?? "").slice(0, 160)}`);
      } catch (e) {
        r = { status: "error", _ms: 0 };
        problems = [String(e.message ?? e)];
      }
    }
    if (r.status === "success" && r.historyId) projectIds[s.name] = r.historyId;
    const ok = problems.length === 0;
    results.push({ name: s.name, prompt: s.prompt, ok, problems, status: r.status, tokens: tokens(r), ms: r._ms, route: route(r), files: changed(r), reply: String(r.answer ?? r.response ?? r.message ?? "").slice(0, 300), historyId: r.historyId });
    console.log(`${ok ? "✅ " : "❌ "}${pad(s.name, 18)}${pad(r.status, 10)}${pad(tokens(r).toLocaleString(), 9)}${pad(`${(r._ms / 1000).toFixed(1)}s`, 7)}${pad(route(r) || "-", 22)}${problems.join("; ")}`);
  }

  const passed = results.filter((r) => r.ok).length;
  const total = results.reduce((s, r) => s + r.tokens, 0);
  console.log(`\n${passed}/${results.length} passed · ${total.toLocaleString()} tokens in total`);

  mkdirSync("eval-results", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const file = `eval-results/eval-${stamp}.json`;
  writeFileSync(file, JSON.stringify({ base: BASE, order: ORDER, at: new Date().toISOString(), passed, total: results.length, tokens: total, results }, null, 2));
  console.log(`Report: ${file} (open a run in Baton's history by its historyId)`);
  process.exit(passed === results.length ? 0 : 1);
}

main();
