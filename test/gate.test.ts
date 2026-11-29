import { test } from "node:test";
import assert from "node:assert/strict";
import { gate } from "../src/services/gate.js";

test("gates every chit-chat phrase from the spec", () => {
  for (const p of ["hi", "Hello!", "hey there", "greetings", "bye", "Goodbye.", "thanks", "Thank you!!", "ok", "okay", "ok thanks"]) {
    assert.equal(gate(p)?.kind, "chit_chat", p);
  }
});

test("gates every system command from the spec", () => {
  for (const p of ["cancel", "STOP", "clear", "status", "reset", "/help", " help? "]) {
    assert.equal(gate(p)?.kind, "command", p);
  }
});

test("passes actionable prompts through", () => {
  for (const p of [
    "hi, build me an Express auth service",
    "help me write a README",
    "status page in React",
    "thanks! now add tests",
    "Create an Express.js authentication service with JWT and bcrypt",
  ]) {
    assert.equal(gate(p), null, p);
  }
});

test("zero-token gate: casual phrases are answered locally with a fitting canned reply", async () => {
  const { gate } = await import("../src/services/gate.js");
  const kind = (p: string) => gate(p)?.response;
  for (const p of ["how are you", "How are you doing today?", "what's up", "whats up", "how's it going", "hi, how are you?"]) {
    assert.match(kind(p) ?? "", /ready to build/, p);
  }
  for (const p of ["who are you", "Who are you?", "what is Baton"]) assert.match(kind(p) ?? "", /I'm Baton/, p);
  for (const p of ["thanks", "Thank you!", "thank you so much", "nice job", "Nice job!!", "great work", "thanks, nice job 👍"]) {
    assert.match(kind(p) ?? "", /Glad it helped/, p);
  }
  assert.match(kind("hey there") ?? "", /Describe a project/);
  // Real requests that merely start with small talk still go to the planner.
  for (const p of ["thanks, now add a dark mode", "who are you? build me a todo app", "how are you able to build a game", "nice job, but fix the button"]) {
    assert.equal(gate(p), null, p);
  }
});

test("zero-token gate tolerates typos, punctuation and trailing numbers", async () => {
  const { gate } = await import("../src/services/gate.js");
  const r = (p: string) => gate(p)?.response ?? "NOT GATED";
  for (const p of ["how r u", "how r u??", "How are yu", "hw are you", "hru", "how are you?? 2"]) assert.match(r(p), /ready to build/, p);
  for (const p of ["thanks123", "thanks!!!1", "thnks", "thanx", "thankssss", "thx", "ty", "tysm", "thank u", "Thanks 😊 2"]) assert.match(r(p), /Glad it helped/, p);
  for (const p of ["what can you do", "What can u do?", "what you can do"]) assert.match(r(p), /Describe what you want/, p);
  for (const p of ["heyyy", "hiii!!"]) assert.match(r(p), /Describe a project/, p);
  // Requests still pass through.
  for (const p of ["thanks, now add 3 buttons", "what can you do with python? build a scraper", "how r u able to make a 2d game"]) assert.equal(gate(p), null, p);
});

test("help in casual forms is answered locally; 'help me build X' still builds", async () => {
  const { gate } = await import("../src/services/gate.js");
  for (const p of ["help", "help!", "/help", "help me", "help pls", "can you help", "I need help", "how does this work?"]) {
    assert.match(gate(p)?.response ?? "NOT GATED", /Describe what you want/, p);
  }
  assert.equal(gate("help me build a todo app"), null);
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) gate("thanks!!! 123");
  assert.ok((performance.now() - t0) / 1000 < 5, "well under 5ms per message");
});
