import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateArtifact } from "../src/services/evaluator.js";
import { orchestrate } from "../src/services/orchestrator.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { installFetch } from "./helpers.js";

test("evaluator: JSON.parse, HTML tag matching, and good files pass", () => {
  assert.equal(evaluateArtifact("package.json", '{"name": "x"}'), undefined);
  assert.equal(evaluateArtifact("package.json", '{"name": "x",}'), "invalid JSON");
  const page = '<!doctype html><html><head><style>a{}</style></head><body><div><p>hi</p></div><script type="module" src="app.js"></script></body></html>';
  assert.equal(evaluateArtifact("index.html", page), undefined);
  assert.match(evaluateArtifact("index.html", page.replace("</style>", ""))!, /unmatched <style>/);
  assert.match(evaluateArtifact("index.html", page.replace("</body>", ""))!, /unmatched <body>/);
  assert.match(evaluateArtifact("index.html", "<body><div><div><div>cut off</body>")!, /unclosed <div>/);
  assert.equal(evaluateArtifact("index.html", "<body><div>one forgiven</body>"), undefined, "one stray div is tolerated");
  assert.equal(evaluateArtifact("index.html", '<body><script>const s = "<div><div><div>";</script></body>'), undefined, "tags inside scripts are ignored");
  assert.equal(evaluateArtifact("index.html", "<body><!-- <div><div> --></body>"), undefined, "comments are ignored");
});

test("1-shot repair: a cut-off page is sent back once with the problem, and the fixed page is saved", async () => {
  let n = 0;
  const repairNotes: string[] = [];
  installFetch(({ body }) => {
    const sys = body.messages?.[0]?.content ?? "";
    const reply = (c: string) => new Response(JSON.stringify({ choices: [{ message: { content: c } }] }));
    if (sys.includes("Task Architect")) return reply('{"tasks":[{"title":"Page","targetArtifact":"index.html"}]}');
    const user = String(body.messages[1].content);
    if (/had a problem/.test(user)) repairNotes.push(user);
    return reply(++n === 1 ? "```html\n<body><style>p{}\n<p>cut</p></body>\n```" : "```html\n<body><style>p{}</style><p>ok</p></body>\n```");
  });
  const res: any = await orchestrate({ userPrompt: "Build a page", keys: { groqApiKey: "g" } }, new InMemoryWorkspaceStore());
  assert.equal(res.status, "success");
  assert.equal(res.artifacts["index.html"], "<body><style>p{}</style><p>ok</p></body>\n");
  assert.equal(repairNotes.length, 1);
  assert.match(repairNotes[0], /unmatched <style> tags/);
});
