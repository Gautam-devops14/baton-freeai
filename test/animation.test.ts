import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { ensureHarness, isAnimationProject, buildPlannerMessages } from "../src/services/planner.js";
import { orchestrate } from "../src/services/orchestrator.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { evaluateArtifact } from "../src/services/evaluator.js";
import { ANIMATION_RECORDER_JS, animationIndexHtml, animationTitle } from "../src/services/templates/animation.js";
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

test("ANIMATION_WEB harness: 3 built-in template files + animation.js from the model; extra scripts kept and mounted", () => {
  const ws = { tasks: tasks("index.html", "style.css", "physics.js", "app.js"), artifacts: {}, metadata: {}, userPrompt: "Create a physics simulation of projectile motion" };
  const added = ensureHarness(ws);
  assert.deepEqual(added.sort(), ["animation.js", "recorder.js", "styles.css"]);
  assert.deepEqual(ws.tasks.map((t) => [t.targetArtifact, t.template ?? "model"]), [
    ["styles.css", "animation:styles.css"],
    ["index.html", "animation:index.html"],
    ["physics.js", "model"],
    ["app.js", "model"],
    ["animation.js", "model"],
    ["recorder.js", "animation:recorder.js"],
  ]);
  assert.deepEqual(ws.tasks.map((t) => t.id), [1, 2, 3, 4, 5, 6]);
  assert.equal((ws.metadata as any).archetype, "ANIMATION_WEB");
  assert.deepEqual(ws.tasks[4].uses, ["index.html", "physics.js", "app.js"]);
  const html = animationIndexHtml("Create a physics simulation of projectile motion", ["physics.js", "app.js"]);
  assert.ok(html.indexOf('src="physics.js"') < html.indexOf('src="animation.js"') && html.indexOf('src="animation.js"') < html.indexOf('src="recorder.js"'));
});

test("index.html template: canvas, every control, stylesheet, scripts; title from the request; valid structure", () => {
  const html = animationIndexHtml('Create an animated explanation of <gravity> & "orbits"');
  for (const id of ["stage", "play", "pause", "restart", "speed", "exportVideo", "recStatus", "caption"]) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /<link rel="stylesheet" href="styles\.css">/);
  assert.match(html, /Export WebM\/Video/);
  assert.match(html, /<title>Animated explanation of &lt;gravity&gt; &amp; &quot;orbits&quot;<\/title>/, "escaped");
  assert.equal(evaluateArtifact("index.html", html), undefined);
  assert.equal(animationTitle("Please build me an interactive Canvas animation."), "Interactive Canvas animation");
});

test("evaluator enforces the animation.js contract only for ANIMATION_WEB", () => {
  assert.equal(evaluateArtifact("animation.js", GOOD_SCENE, "ANIMATION_WEB"), undefined);
  assert.match(evaluateArtifact("animation.js", "setInterval(draw, 16);", "ANIMATION_WEB")!, /requestAnimationFrame/);
  assert.match(evaluateArtifact("animation.js", "requestAnimationFrame(f);", "ANIMATION_WEB")!, /window\.baton/);
  assert.match(evaluateArtifact("animation.js", "requestAnimationFrame(f); window.baton = { play, pause };", "ANIMATION_WEB")!, /missing restart, setSpeed, durationMs/);
  assert.match(evaluateArtifact("animation.js", "import x from './x.js';\n" + GOOD_SCENE, "ANIMATION_WEB")!, /no import\/export/);
  assert.equal(evaluateArtifact("animation.js", "requestAnimationFrame(f);", undefined), undefined, "other archetypes unaffected");
});

test("end to end: an animation request costs 2 model calls (plan + scene); a scene that breaks the contract is repaired once", async () => {
  const sceneCalls: string[] = [];
  installFetch(({ body }) => {
    if (isPlanner(body)) return reply('{"decisions":{"archetype":"ANIMATION_WEB"},"tasks":[{"title":"Page","targetArtifact":"index.html"},{"title":"Orbit scene","targetArtifact":"animation.js"}]}');
    const user = String(body.messages[1].content);
    sceneCalls.push(user);
    return reply(sceneCalls.length === 1 ? "```js\nsetInterval(draw, 16);\n```" : "```js\n" + GOOD_SCENE + "\n```");
  });
  const res: any = await orchestrate({ userPrompt: "Visualize how the moon orbits the earth", keys: { groqApiKey: "g" } }, new InMemoryWorkspaceStore());
  assert.equal(res.status, "success");
  assert.deepEqual(Object.keys(res.artifacts).sort(), ["animation.js", "index.html", "recorder.js", "styles.css"]);
  assert.equal(res.artifacts["recorder.js"], ANIMATION_RECORDER_JS);
  assert.match(res.artifacts["index.html"], /id="exportVideo"/);
  assert.equal(sceneCalls.length, 2, "scene + one repair; template files cost nothing");
  assert.match(sceneCalls[0], /animation\.js contract/);
  assert.match(sceneCalls[1], /requestAnimationFrame loop/);
  const templateLogs = res.executionLogs.filter((l: any) => /built-in template, 0 tokens/.test(l.message));
  assert.equal(templateLogs.length, 3);
  assert.ok(res.executionLogs.some((l: any) => /added missing harness files? so the project runs: .*recorder\.js/.test(l.message)));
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
