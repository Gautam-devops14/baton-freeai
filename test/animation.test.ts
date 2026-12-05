import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { ensureHarness, isAnimationProject, buildPlannerMessages } from "../src/services/planner.js";
import { orchestrate } from "../src/services/orchestrator.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { evaluateArtifact } from "../src/services/evaluator.js";
import { ANIMATION_RECORDER_JS, ANIMATION_CANVAS_RULES } from "../src/services/templates/animation.js";
import { PREVIEW_CSP } from "../src/services/preview.js";
import { installFetch } from "./helpers.js";
import type { BatonTask } from "../src/types.js";

const tasks = (...p: string[]): BatonTask[] => p.map((x, i) => ({ id: i + 1, title: x, targetArtifact: x, status: "pending" }));
const reply = (c: string) => new Response(JSON.stringify({ choices: [{ message: { content: c } }] }));
const isPlanner = (body: any) => body.messages?.[0]?.content?.includes("Task Architect");

export const GOOD_SCENE = `(function () {
  var canvas = document.getElementById("stage"), ctx = canvas.getContext("2d");
  var t = 0, speed = 1, playing = false, last = 0, durationMs = 8000;
  function frame(now) {
    try { if (playing) { t = (t + (now - last) * speed) % durationMs; } last = now; ctx.fillRect(0, 0, 10 + t / 100, 10); }
    catch (e) { console.error(e); }
    requestAnimationFrame(frame);
  }
  window.baton = { play: function () { playing = true; }, pause: function () { playing = false; },
    restart: function () { t = 0; }, setSpeed: function (x) { speed = x; }, isPlaying: function () { return playing; }, durationMs: durationMs };
  requestAnimationFrame(function (now) { last = now; playing = true; frame(now); });
})();`;

test("ANIMATION_WEB intent: the example prompts are recognised; charts, dashboards, backends and follow-ups are not", () => {
  const yes = [
    "Create an animated explanation of gravity",
    "Visualize how a black hole works",
    "Build a mathematical animation explaining integration",
    "Create a physics simulation of projectile motion",
    "Generate an educational explainer video",
    "Animate five characters walking through a city",
    "Build an interactive Canvas animation",
  ];
  for (const p of yes) assert.equal(isAnimationProject({ tasks: tasks("index.html"), artifacts: {}, metadata: {}, userPrompt: p }), true, p);
  // Semantic: the planner chose the archetype even though no keyword is present.
  assert.equal(isAnimationProject({ tasks: tasks("index.html"), artifacts: {}, metadata: { archetype: "ANIMATION_WEB" }, userPrompt: "show how the heart pumps blood" }), true);
  const no = ["Build a sales dashboard with charts", "Visualize my sales data in a bar chart", "Create a todo app"];
  for (const p of no) assert.equal(isAnimationProject({ tasks: tasks("index.html"), artifacts: {}, metadata: {}, userPrompt: p }), false, p);
  assert.equal(isAnimationProject({ tasks: tasks("server.js", "package.json"), artifacts: {}, metadata: {}, userPrompt: "simulate a bank API" }), false);
  assert.equal(isAnimationProject({ tasks: tasks("main.py"), artifacts: {}, metadata: { archetype: "PYTHON_BACKEND_OR_SCRIPT" }, userPrompt: "physics simulation in python" }), false);
  assert.equal(isAnimationProject({ tasks: tasks("app.js"), artifacts: { "index.html": "<p>x</p>" }, metadata: {}, userPrompt: "animate the logo" }), false, "follow-ups are not converted");
  assert.match(buildPlannerMessages({ taskType: "code", userPrompt: "x", artifacts: {}, tasks: [], metadata: {} } as any)[0].content, /5\. ANIMATION_WEB/);
});

const GOOD_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Moon orbit</title><link rel="stylesheet" href="styles.css"></head>
<body><canvas id="stage"></canvas><button id="exportVideo">Export</button><span id="recStatus"></span>
<script src="animation.js" defer></script><script src="recorder.js" defer></script></body></html>`;

test("ANIMATION_WEB harness: the model's own plan is kept; only recorder.js is built in (scripts, then css, then html)", () => {
  const ws = { tasks: tasks("index.html", "style.css", "physics.js", "app.js"), artifacts: {}, metadata: {}, userPrompt: "Create a physics simulation of projectile motion" };
  const added = ensureHarness(ws);
  assert.deepEqual(added, ["recorder.js"]);
  assert.deepEqual(ws.tasks.map((t) => [t.targetArtifact, t.template ?? "model"]), [
    ["physics.js", "model"],
    ["app.js", "model"],
    ["style.css", "model"],
    ["index.html", "model"],
    ["recorder.js", "animation:recorder.js"],
  ]);
  assert.deepEqual(ws.tasks.map((t) => t.id), [1, 2, 3, 4, 5]);
  assert.equal((ws.metadata as any).archetype, "ANIMATION_WEB");
});

test("ANIMATION_WEB harness: a thin plan gets index.html, styles.css and a scene script as model tasks; a planned recorder.js becomes the utility", () => {
  const ws = { tasks: tasks("index.html", "recorder.js"), artifacts: {}, metadata: { archetype: "ANIMATION_WEB" }, userPrompt: "show how the heart pumps blood" };
  assert.deepEqual(ensureHarness(ws).sort(), ["animation.js", "styles.css"]);
  assert.deepEqual(ws.tasks.map((t) => [t.targetArtifact, t.template ?? "model"]), [
    ["animation.js", "model"],
    ["styles.css", "model"],
    ["index.html", "model"],
    ["recorder.js", "animation:recorder.js"],
  ]);
});

test("canvas rules: centered coordinates and visible pacing", () => {
  assert.match(ANIMATION_CANVAS_RULES, /canvas\.width \/ 2 \+ Math\.cos\(angle\) \* r/);
  assert.match(ANIMATION_CANVAS_RULES, /canvas\.height \/ 2 \+ Math\.sin\(angle\) \* r/);
  assert.match(ANIMATION_CANVAS_RULES, /omega = \(2 \* Math\.PI\) \/ periodSeconds/);
  assert.match(ANIMATION_CANVAS_RULES, /1-2 visible revolutions/);
  assert.match(ANIMATION_CANVAS_RULES, /6\.674e-11/);
});

test("evaluator: ANIMATION_WEB pages must load recorder.js with classic scripts; scene scripts must not use import/export", () => {
  assert.equal(evaluateArtifact("index.html", GOOD_PAGE, "ANIMATION_WEB"), undefined);
  assert.match(evaluateArtifact("index.html", GOOD_PAGE.replace('<script src="recorder.js" defer></script>', ""), "ANIMATION_WEB")!, /must load recorder\.js/);
  assert.match(evaluateArtifact("index.html", GOOD_PAGE.replace('src="animation.js"', 'type="module" src="animation.js"'), "ANIMATION_WEB")!, /classic scripts/);
  assert.equal(evaluateArtifact("animation.js", GOOD_SCENE, "ANIMATION_WEB"), undefined);
  assert.match(evaluateArtifact("orbit.js", "import x from './x.js';\n" + GOOD_SCENE, "ANIMATION_WEB")!, /no import\/export/);
  assert.equal(evaluateArtifact("index.html", GOOD_PAGE.replace('<script src="recorder.js" defer></script>', ""), undefined), undefined, "other archetypes unaffected");
});

test("end to end: the model writes page, styles and scene (with the canvas rules); only recorder.js is built in; a page without recorder.js is repaired once", async () => {
  const calls: Array<{ system: string; user: string }> = [];
  let pageCalls = 0;
  installFetch(({ body }) => {
    if (isPlanner(body)) return reply('{"decisions":{"archetype":"ANIMATION_WEB"},"tasks":[{"title":"Page","targetArtifact":"index.html"},{"title":"Space styles","targetArtifact":"styles.css"},{"title":"Orbit scene","targetArtifact":"animation.js"}]}');
    const user = String(body.messages[1].content);
    calls.push({ system: String(body.messages[0].content), user });
    if (/`styles\.css`/.test(user.split("## Your assignment")[1] ?? "")) return reply("```css\nbody { background: #000; }\n```");
    if (/`animation\.js`/.test(user.split("## Your assignment")[1] ?? "")) return reply("```js\n" + GOOD_SCENE + "\n```");
    pageCalls++;
    return reply("```html\n" + (pageCalls === 1 ? GOOD_PAGE.replace('<script src="recorder.js" defer></script>', "") : GOOD_PAGE) + "\n```");
  });
  const res: any = await orchestrate({ userPrompt: "Visualize how the moon orbits the earth", keys: { groqApiKey: "g" } }, new InMemoryWorkspaceStore());
  assert.equal(res.status, "success");
  assert.deepEqual(Object.keys(res.artifacts).sort(), ["animation.js", "index.html", "recorder.js", "styles.css"]);
  assert.equal(res.artifacts["recorder.js"], ANIMATION_RECORDER_JS);
  assert.doesNotMatch(res.artifacts["index.html"], /Visualize how the moon/, "no raw prompt injected into the page");
  assert.equal(calls.length, 4, "scene + styles + page + one page repair");
  const scene = calls.find((c) => /`animation\.js`/.test(c.user.split("## Your assignment")[1] ?? ""))!;
  assert.match(scene.system, /canvas\.width \/ 2 \+ Math\.cos\(angle\) \* r/);
  assert.match(scene.user, /recorder\.js is a ready-made utility/);
  assert.doesNotMatch(calls.find((c) => /`styles\.css`/.test(c.user.split("## Your assignment")[1] ?? ""))!.system, /Canvas animation rules/);
  assert.equal(pageCalls, 2);
  assert.equal(res.executionLogs.filter((l: any) => /built-in template, 0 tokens/.test(l.message)).length, 1);
  assert.ok(res.executionLogs.some((l: any) => /added missing harness files? so the project runs: recorder\.js/.test(l.message)));
});

test("preview sandbox allows the WebM download", () => {
  assert.match(PREVIEW_CSP, /allow-downloads/);
  assert.doesNotMatch(PREVIEW_CSP, /allow-same-origin/, "still can't read Baton's keys");
});

// ---- recorder.js, run for real in a VM with fake browser APIs ----
function browser(opts: { captureStream?: boolean; mediaRecorder?: boolean; supported?: string[]; failStart?: boolean; emptyData?: boolean } = {}) {
  const log: string[] = [];
  const tracks = [{ stop: () => log.push("track.stop") }];
  const canvas: any = { getAttribute: () => null };
  if (opts.captureStream !== false) canvas.captureStream = (fps: number) => { log.push(`captureStream(${fps})`); return { getTracks: () => tracks }; };
  class FakeRecorder {
    state = "inactive";
    ondataavailable: any; onstop: any; onerror: any;
    static isTypeSupported = (t: string) => (opts.supported ?? ["video/webm;codecs=vp9", "video/webm"]).includes(t);
    constructor(_s: unknown, o: any) { if (opts.failStart) throw new Error("NotSupportedError"); log.push(`MediaRecorder(${o.mimeType})`); }
    start(ms: number) { this.state = "recording"; log.push(`start(${ms})`); }
    stop() { this.state = "inactive"; if (!opts.emptyData) this.ondataavailable?.({ data: { size: 3 } }); this.onstop?.(); }
  }
  const els: Record<string, any> = {
    stage: canvas,
    exportVideo: { disabled: false, dataset: {}, addEventListener: (_e: string, fn: any) => (els.exportVideo.click = fn) },
    recStatus: { textContent: "" },
  };
  const g: any = {
    console,
    setTimeout: (fn: any, ms: number) => setTimeout(fn, Math.min(ms, 30)),
    clearTimeout, setInterval: (fn: any) => setInterval(fn, 5), clearInterval,
    Blob: class { size: number; type: string; constructor(parts: any[], o: any) { this.size = parts.reduce((n, p) => n + p.size, 0); this.type = o.type; } },
    URL: { createObjectURL: () => { log.push("createObjectURL"); return "blob:x"; }, revokeObjectURL: () => log.push("revokeObjectURL") },
    document: {
      title: "Orbit demo", readyState: "complete",
      getElementById: (id: string) => els[id] ?? null,
      querySelector: () => canvas,
      createElement: () => ({ style: {}, click: () => log.push("a.click"), remove: () => {} }),
      body: { appendChild: () => {} },
      addEventListener: () => {},
    },
  };
  if (opts.mediaRecorder !== false) g.MediaRecorder = FakeRecorder;
  g.window = g;
  vm.runInNewContext(ANIMATION_RECORDER_JS, g);
  return { g, log, els };
}

test("recorder.js: records the canvas at 60 fps as WebM, downloads it via a blob URL, and cleans up", async () => {
  const { g, log, els } = browser();
  g.baton = { durationMs: 40, restart: () => log.push("restart"), play: () => log.push("play") };
  const blob = await els.exportVideo.click();
  assert.ok(blob && blob.size === 3);
  assert.equal(blob.type, "video/webm");
  assert.deepEqual(log.slice(0, 5), ["restart", "play", "captureStream(60)", "MediaRecorder(video/webm;codecs=vp9)", "start(250)"]);
  for (const step of ["track.stop", "createObjectURL", "a.click"]) assert.ok(log.includes(step), step);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(log.includes("revokeObjectURL"), "blob URL released");
  assert.match(els.recStatus.textContent, /^Saved orbit-demo\.webm/);
  assert.equal(els.exportVideo.disabled, false);
  assert.equal(g.BatonRecorder.isBusy(), false);
});

test("recorder.js: picks a supported MIME type, refuses duplicate sessions, and explains unsupported browsers", async () => {
  const vp8 = browser({ supported: ["video/webm;codecs=vp8"] });
  assert.equal(vp8.g.BatonRecorder.pickMime(), "video/webm;codecs=vp8");

  const { g } = browser();
  const first = g.BatonRecorder.record({ durationMs: 40 });
  await assert.rejects(g.BatonRecorder.record({ durationMs: 40 }), /already in progress/);
  await first;
  assert.equal(g.BatonRecorder.isBusy(), false);

  await assert.rejects(browser({ captureStream: false }).g.BatonRecorder.record({}), /captureStream is not supported/);
  await assert.rejects(browser({ mediaRecorder: false }).g.BatonRecorder.record({}), /MediaRecorder is not supported/);
  await assert.rejects(browser({ supported: ["video/mp4"] }).g.BatonRecorder.record({}), /can't record WebM/);
  const failing = browser({ failStart: true });
  await assert.rejects(failing.g.BatonRecorder.record({ durationMs: 40 }), /Could not start recording: NotSupportedError/);
  assert.equal(failing.g.BatonRecorder.isBusy(), false, "a failed start doesn't leave the recorder locked");
  await assert.rejects(browser({ emptyData: true }).g.BatonRecorder.record({ durationMs: 40 }), /recording is empty/);

  const unsupported = browser({ captureStream: false });
  await unsupported.els.exportVideo.click();
  assert.match(unsupported.els.recStatus.textContent, /captureStream is not supported/, "shown to the user");
});
