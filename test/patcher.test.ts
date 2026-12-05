// Three-tier SEARCH/REPLACE patching: exact -> normalized -> fuzzy, never ambiguous, never corrupting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEdits } from "../src/services/edits.js";

const block = (search: string, replace: string) => `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;
const SRC = [
  "import { a } from './a.js';",
  "",
  "export function total(items) {",
  "    let sum = 0;",
  "    for (const it of items) {",
  "        sum += it.price * it.qty;",
  "    }",
  "    return sum;",
  "}",
  "",
  "export function label(n) {",
  "    return `Total: ${n}`;",
  "}",
  "",
].join("\n");

test("1. exact match: applied verbatim (tier: exact)", () => {
  const r = applyEdits(SRC, block("    return sum;", "    return Math.round(sum);"));
  assert.equal(r.ok, true);
  assert.deepEqual(r.matches, ["exact"]);
  assert.match(r.content!, /return Math\.round\(sum\);/);
});

test("2. CRLF file vs LF SEARCH (and the reverse) both apply", () => {
  const crlf = SRC.replace(/\n/g, "\r\n");
  const r = applyEdits(crlf, block("    let sum = 0;\n    for (const it of items) {", "    let sum = 0;\n    for (const it of items ?? []) {"));
  assert.equal(r.ok, true);
  assert.match(r.content!, /items \?\? \[\]/);
  const r2 = applyEdits(SRC, block("    let sum = 0;\r\n    for (const it of items) {", "    let sum = 1;\r\n    for (const it of items) {"));
  assert.equal(r2.ok, true);
  assert.match(r2.content!, /let sum = 1;/);
});

test("3. tabs vs spaces: matched (tier: normalized) and re-indented to the file's style", () => {
  const r = applyEdits(SRC, block("\tlet sum = 0;\n\tfor (const it of items) {", "\tlet sum = 0, count = 0;\n\tfor (const it of items) {"));
  assert.equal(r.ok, true);
  assert.deepEqual(r.matches, ["normalized"]);
  assert.match(r.content!, /\n    let sum = 0, count = 0;\n    for \(const it of items\) \{\n/, "file keeps its 4-space indent");
  const tabbed = SRC.replace(/^ {4}/gm, "\t").replace(/^\t {4}/gm, "\t\t");
  const r2 = applyEdits(tabbed, block("    return sum;", "    return sum * 2;"));
  assert.equal(r2.ok, true);
  assert.match(r2.content!, /\n\treturn sum \* 2;\n/, "tab-indented file stays tab-indented");
});

test("4. trailing whitespace differences are ignored", () => {
  const r = applyEdits(SRC.replace("let sum = 0;", "let sum = 0;   \t"), block("    let sum = 0;\n    for (const it of items) {", "    let sum = 10;\n    for (const it of items) {"));
  assert.equal(r.ok, true);
  assert.match(r.content!, /let sum = 10;/);
});

test("5. minor internal formatting changes are matched fuzzily (tier: fuzzy)", () => {
  // The model reformatted spacing and dropped a semicolon inside the block.
  const r = applyEdits(SRC, block("    for (const it of items){\n        sum += it.price*it.qty\n    }", "    for (const it of items) {\n        sum += it.price * it.qty * (1 - (it.discount ?? 0));\n    }"));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.matches, ["fuzzy"]);
  assert.match(r.content!, /it\.discount \?\? 0/);
  assert.doesNotMatch(r.content!, /sum \+= it\.price \* it\.qty;\n/, "the old line was replaced, not duplicated");
});

test("6. multiple identical matching blocks are rejected, not guessed", () => {
  const twice = "function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n";
  const r = applyEdits(twice, block("  return 1;", "  return 2;"));
  assert.equal(r.ok, false);
  assert.equal(r.failed![0].ambiguous, true);
  assert.match(r.error!, /found more than once \(ambiguous\)/);
  assert.equal(r.content, undefined, "nothing changed");
  // Near-identical places for a fuzzy match are refused too.
  const r2 = applyEdits(twice, block("  retrun 1;", "  return 2;"));
  assert.equal(r2.ok, false);
});

test("7. an incorrect SEARCH block fails with tier-by-tier diagnostics", () => {
  const r = applyEdits(SRC, block("const nothing = require('like-this');\nmodule.exports = nothing;", "x"));
  assert.equal(r.ok, false);
  const d = r.failed![0];
  assert.deepEqual(d.tiers.slice(0, 2), ["exact: not found", "normalized: not found"]);
  assert.match(d.tiers[2], /^fuzzy: /);
  assert.equal(d.ambiguous, false);
  assert.match(r.error!, /edit 1: exact: not found; normalized: not found; fuzzy:/);
});

test("8. an empty SEARCH block is refused", () => {
  const r = applyEdits(SRC, block("   ", "new code"));
  assert.equal(r.ok, false);
  assert.deepEqual(r.failed![0].tiers, ["empty SEARCH block"]);
});

test("9. unrelated source code is preserved byte for byte", () => {
  const crlfMixed = SRC.replace("export function label", "// keep  me\r\nexport function label");
  const r = applyEdits(crlfMixed, block("\treturn sum;", "\treturn sum + 1;"));
  assert.equal(r.ok, true);
  const before = crlfMixed.replace(/\r\n?/g, "\n").split("\n");
  const after = r.content!.split("\n");
  assert.equal(after.length, before.length);
  const changed = before.map((l, i) => (l === after[i] ? -1 : i)).filter((i) => i >= 0);
  assert.deepEqual(changed, [7], "only the target line changed");
  assert.equal(after[10], "// keep  me");
  assert.equal(after[12], "    return `Total: ${n}`;");
});

test("10. a good fuzzy block + a bad block: the good one applies, the bad one is reported (no full-file regeneration needed)", () => {
  const r = applyEdits(SRC, block("export function label(n){\n  return `Total: ${n}`\n}", "export function label(n) {\n    return `Total: ${n.toFixed(2)}`;\n}") + "\n" + block("not here at all, nothing like it", "x"));
  assert.equal(r.ok, false);
  assert.equal(r.edits, 1);
  assert.deepEqual(r.matches, ["fuzzy"]);
  assert.match(r.content!, /n\.toFixed\(2\)/);
  assert.equal(r.failed!.length, 1);
  assert.equal(r.failed![0].index, 2);
});

test("fuzzy threshold is configurable", () => {
  const typo = block("    for (const it of items){\n        sum += it.price*it.qty\n    }", "X");
  process.env.BATON_FUZZY_THRESHOLD = "0.99";
  try {
    const r = applyEdits(SRC, typo);
    assert.equal(r.ok, false);
    assert.match(r.error!, /below threshold 0\.99/);
    assert.equal(r.failed![0].partial, true, "target partly identified");
  } finally {
    delete process.env.BATON_FUZZY_THRESHOLD;
  }
});
