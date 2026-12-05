import { test } from "node:test";
import assert from "node:assert/strict";
import { imageUrl, mediaRule } from "../src/services/media.js";
import { buildTaskPrompt } from "../src/services/relay.js";

test("media rule: web files get the Pollinations image rule with URL-encoding guidance; other files don't", () => {
  assert.equal(imageUrl("cartoon astronaut & moon"), "https://image.pollinations.ai/prompt/cartoon%20astronaut%20%26%20moon");
  const rule = mediaRule("index.html");
  assert.match(rule, /https:\/\/image\.pollinations\.ai\/prompt\/\{prompt\}/);
  assert.match(rule, /encodeURIComponent/);
  assert.match(rule, /onerror fallback/);
  assert.match(rule, /crossOrigin="anonymous"/);
  assert.match(rule, /Prefer CSS, SVG or canvas/);
  assert.match(rule, /may be slow or unavailable/);
  assert.equal(mediaRule("main.py"), "");
  assert.equal(mediaRule("package.json"), "");
});

test("media rule: provider is configurable and can be switched off", () => {
  process.env.BATON_IMAGE_URL = "https://images.example.com/gen?q={prompt}";
  try {
    assert.match(mediaRule("app.jsx"), /images\.example\.com\/gen\?q=\{prompt\}/);
    assert.equal(imageUrl("a cat"), "https://images.example.com/gen?q=a%20cat");
    process.env.BATON_IMAGE_URL = "off";
    assert.equal(mediaRule("index.html"), "");
  } finally {
    delete process.env.BATON_IMAGE_URL;
  }
});

test("media rule reaches the build prompt for front-end files only", () => {
  const ws: any = { workspaceId: "w", userPrompt: "a profile page", taskType: "code", artifacts: {}, metadata: {}, tasks: [] };
  const page = { id: 1, title: "Page", targetArtifact: "index.html", status: "pending" as const };
  const api = { id: 2, title: "API", targetArtifact: "server.py", status: "pending" as const };
  ws.tasks = [page, api];
  assert.match(buildTaskPrompt(ws, page).messages[0].content, /image\.pollinations\.ai/);
  assert.doesNotMatch(buildTaskPrompt(ws, api).messages[0].content, /pollinations/);
});
