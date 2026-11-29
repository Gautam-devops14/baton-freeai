import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileHistoryStore } from "../src/services/history.js";
import { orchestrate } from "../src/services/orchestrator.js";
import { InMemoryWorkspaceStore } from "../src/services/storage.js";
import { installFetch } from "./helpers.js";

const reply = (c: string) => new Response(JSON.stringify({ choices: [{ message: { content: c } }] }));
const isPlanner = (body: any) => body.messages?.[0]?.content?.includes("Task Architect");
const BIG_JS = Array.from({ length: 80 }, (_, i) => `function handler${i}() { return document.getElementById("item${i}"); }`).join("\n");
const BIG_HTML = `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>\n${Array.from({ length: 80 }, (_, i) => `<div id="item${i}" class="row">Row ${i}</div>`).join("\n")}\n<script type="module" src="app.js"></script></body></html>`;
const BIG_CSS = Array.from({ length: 60 }, (_, i) => `.row-${i} { color: #${(i * 4567).toString(16).padStart(6, "0").slice(0, 6)}; padding: ${i}px; }`).join("\n");

test("follow-up rewrite: only the edited file in full, other files as ~150-token outlines; bad edit blocks repaired cheaply", async () => {
  const history = new FileHistoryStore(mkdtempSync(join(tmpdir(), "baton-fp-")));
  const store = new InMemoryWorkspaceStore();
  let phase = 1;
  const editPrompts: string[] = [];
  let fullFileAsks = 0;
  installFetch(({ body }) => {
    if (isPlanner(body)) {
      return reply(phase === 1
        ? '{"tasks":[{"title":"Page","targetArtifact":"index.html"},{"title":"Styles","targetArtifact":"style.css"},{"title":"Logic","targetArtifact":"app.js"}]}'
        : '{"tasks":[{"title":"Rename two handlers","targetArtifact":"app.js"}]}');
    }
    const user = String(body.messages[1].content);
    const target = /`([^`]+)`/.exec(user.slice(user.indexOf("## Your assignment")))?.[1];
    if (phase === 1) return reply("```\n" + (target === "index.html" ? BIG_HTML : target === "style.css" ? BIG_CSS : BIG_JS) + "\n```");
    if (/Produce the full contents/.test(user)) fullFileAsks++;
    editPrompts.push(user);
    if (editPrompts.length === 1) {
      // One good block, one with a SEARCH that isn't in the file.
      return reply("<<<<<<< SEARCH\nfunction handler1() {\n=======\nfunction first() {\n>>>>>>> REPLACE\n" +
        "<<<<<<< SEARCH\nfunction totallyMissing() { nothing }\n=======\nfunction x() {}\n>>>>>>> REPLACE");
    }
    return reply("<<<<<<< SEARCH\nfunction handler2() {\n=======\nfunction second() {\n>>>>>>> REPLACE");
  });
  const first: any = await orchestrate({ userPrompt: "Build a list page", keys: { groqApiKey: "g" } }, store, history);
  assert.equal(first.status, "success");

  phase = 2;
  const second: any = await orchestrate({ userPrompt: "rename handler1 and handler2", keys: { groqApiKey: "g" }, continueFrom: first.historyId }, store, history);
  assert.equal(second.status, "success");
  const p = editPrompts[0];
  assert.ok(!p.includes('<div id="item40"'), "index.html full text is not sent");
  assert.ok(!p.includes(".row-30 {"), "style.css full text is not sent");
  assert.match(p, /=== index\.html === \(outline only/);
  const outlines = [...p.matchAll(/=== (\S+) === \(outline only[^\n]*\n([\s\S]*?)(?=\n=== |\n\n## )/g)];
  assert.equal(outlines.length, 2);
  for (const o of outlines) assert.ok(o[2].length <= 620, `${o[1]} outline is ~150 tokens (${o[2].length} chars)`);
  assert.ok(p.length / 4 < 2500, `rewrite prompt under ~2,500 tokens (${Math.round(p.length / 4)})`);
  // Repair: the good edit was kept, only the missing one was asked for, no full-file regeneration.
  assert.equal(editPrompts.length, 2);
  assert.match(editPrompts[1], /These SEARCH blocks did not match/);
  assert.equal(fullFileAsks, 0);
  assert.match(second.artifacts["app.js"], /function first\(\)/);
  assert.match(second.artifacts["app.js"], /function second\(\)/);
});
