// Edit blocks: for follow-ups, the model returns only what changes instead of
// rewriting a whole file (far fewer output tokens).
//
//   <<<<<<< SEARCH
//   exact lines from the current file
//   =======
//   replacement lines
//   >>>>>>> REPLACE
//
// Models rarely copy the SEARCH text perfectly, so each block is placed with three tiers:
//   Tier 1  exact      verbatim text, and it must occur exactly once
//   Tier 2  normalized \r\n vs \n, trailing whitespace, indentation (tabs vs spaces) ignored;
//                      the replacement is re-indented to the file's indentation
//   Tier 3  fuzzy      first/last lines used as anchors (window may be +-2 lines), body compared
//                      by similarity; must reach BATON_FUZZY_THRESHOLD (default 0.85) and beat the
//                      runner-up by BATON_FUZZY_MARGIN (default 0.05), or it is refused as ambiguous
// Only the matched lines change; everything else in the file is kept byte for byte. Blocks are
// applied one by one: a block that can't be placed is reported with diagnostics, the others are kept.

const BLOCK = /<<<<<<< SEARCH[ \t]*\n([\s\S]*?)\n?=======[ \t]*\n([\s\S]*?)\n?>>>>>>> REPLACE/g;

export type MatchTier = "exact" | "normalized" | "fuzzy";

/** Why a block could not be placed, tier by tier. */
export interface EditDiagnostic {
  /** 1-based block number. */
  index: number;
  search: string;
  /** One line per tier tried, e.g. "exact: not found", "fuzzy: best 0.72 < 0.85". */
  tiers: string[];
  /** The intended block was probably found but not confidently enough (or more than once). */
  partial: boolean;
  /** Several places matched about equally well. */
  ambiguous: boolean;
  /** Best fuzzy score seen (0..1). */
  bestScore: number;
}

export interface EditResult {
  /** True when every block applied. */
  ok: boolean;
  /** The file with every block that could be placed (also set when some, but not all, failed). */
  content?: string;
  edits: number;
  /** Characters of replacement text (what the model actually wrote). */
  writtenChars: number;
  error?: string;
  /** Blocks that could not be placed. */
  failed?: EditDiagnostic[];
  /** Tier used for each applied block, in order. */
  matches?: MatchTier[];
}

const envNum = (name: string, dflt: number) => {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isFinite(n) ? n : dflt;
};
export const fuzzyThreshold = () => envNum("BATON_FUZZY_THRESHOLD", 0.85);
export const fuzzyMargin = () => envNum("BATON_FUZZY_MARGIN", 0.05);

const lf = (s: string) => s.replace(/\r\n?/g, "\n");
const indentOf = (l: string) => /^[ \t]*/.exec(l)![0];
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
/** Drop blank lines at the start and end of a block. */
const trimBlank = (lines: string[]) => {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
};

/** Similarity 0..1: Dice coefficient over character pairs, whitespace-collapsed (linear time). */
export function similarity(a: string, b: string): number {
  a = collapse(a);
  b = collapse(b);
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  if (Math.abs(a.length - b.length) / Math.max(a.length, b.length) > 0.4) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const k = a.slice(i, i + 2);
    pairs.set(k, (pairs.get(k) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const k = b.slice(i, i + 2);
    const c = pairs.get(k) ?? 0;
    if (c > 0) {
      common++;
      pairs.set(k, c - 1);
    }
  }
  return (2 * common) / (a.length + b.length - 2);
}

/** Visual width of an indent (a tab counts as 4), so tabs and spaces compare fairly. */
const width = (indent: string) => indent.replace(/\t/g, "    ").length;

/** Re-indent replacement lines so the block sits at the indentation where SEARCH was found. */
function reindent(replace: string[], searchFirst: string, foundFirst: string): string[] {
  const from = width(indentOf(searchFirst));
  const toIndent = indentOf(foundFirst);
  const to = width(toIndent);
  if (from === to && indentOf(searchFirst) === toIndent) return replace;
  const unit = toIndent.includes("\t") ? "\t" : " ";
  const make = (w: number) => (unit === "\t" ? "\t".repeat(Math.round(w / 4)) : " ".repeat(Math.max(0, w)));
  return replace.map((l) => (l.trim() ? make(width(indentOf(l)) - from + to) + l.trimStart() : l));
}

type Placed = { content: string; tier: MatchTier };

/** Place one SEARCH/REPLACE block into `content`, or explain why not. */
function place(content: string, searchRaw: string, replaceRaw: string, index: number): Placed | EditDiagnostic {
  const diag: EditDiagnostic = { index, search: searchRaw, tiers: [], partial: false, ambiguous: false, bestScore: 0 };
  if (!searchRaw.trim()) {
    diag.tiers.push("empty SEARCH block");
    return diag;
  }

  // Tier 1: exact, exactly once.
  const first = content.indexOf(searchRaw);
  if (first >= 0) {
    if (content.indexOf(searchRaw, first + 1) < 0) return { content: content.replace(searchRaw, () => replaceRaw), tier: "exact" };
    diag.tiers.push("exact: found more than once (ambiguous)");
    diag.ambiguous = diag.partial = true;
    return diag; // looser tiers would be ambiguous too
  }
  diag.tiers.push("exact: not found");

  const lines = content.split("\n");
  const search = trimBlank(searchRaw.split("\n"));
  const replace = replaceRaw.split("\n");
  const n = search.length;
  const splice = (start: number, len: number, newLines: string[]) =>
    [...lines.slice(0, start), ...newLines, ...lines.slice(start + len)].join("\n");

  // Tier 2: normalized (trailing whitespace, indentation, tabs vs spaces), exactly once.
  const norm = (l: string) => l.trim().replace(/[ \t]+/g, " ");
  const target = search.map(norm);
  const hits: number[] = [];
  for (let i = 0; i + n <= lines.length && hits.length < 2; i++) {
    let ok = true;
    for (let j = 0; j < n && ok; j++) ok = norm(lines[i + j]) === target[j];
    if (ok) hits.push(i);
  }
  if (hits.length === 1) return { content: splice(hits[0], n, reindent(replace, search[0], lines[hits[0]])), tier: "normalized" };
  if (hits.length > 1) {
    diag.tiers.push("normalized: found more than once (ambiguous)");
    diag.ambiguous = diag.partial = true;
    return diag;
  }
  diag.tiers.push("normalized: not found");

  // Tier 3: fuzzy with first/last-line anchors. Windows of n-2..n+2 lines tolerate added/removed lines.
  if (lines.length > 5000 || n > 300) {
    diag.tiers.push("fuzzy: skipped (file or block too large)");
    return diag;
  }
  const want = search.join("\n");
  const firstLine = search[0];
  const lastLine = search[n - 1];
  const scored: Array<{ at: number; len: number; score: number }> = [];
  for (let len = Math.max(1, n - 2); len <= n + 2; len++) {
    for (let i = 0; i + len <= lines.length; i++) {
      const block = lines.slice(i, i + len);
      const anchorA = similarity(firstLine, block[0]);
      const anchorB = n === 1 ? anchorA : similarity(lastLine, block[len - 1]);
      if (Math.min(anchorA, anchorB) < 0.6) continue; // anchors must roughly match
      const body = similarity(want, block.join("\n"));
      const score = 0.6 * body + 0.2 * anchorA + 0.2 * anchorB - (len === n ? 0 : 0.01 * Math.abs(len - n));
      scored.push({ at: i, len, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  // The runner-up must be a different place (not the same spot with a window one line longer).
  const rival = scored.find((s) => best && Math.abs(s.at - best.at) >= Math.max(1, Math.ceil(n / 2)));
  diag.bestScore = best ? Math.round(best.score * 100) / 100 : 0;
  const threshold = fuzzyThreshold();
  if (!best) {
    diag.tiers.push("fuzzy: no block with matching first/last lines");
    return diag;
  }
  if (best.score < threshold) {
    diag.tiers.push(`fuzzy: best match ${diag.bestScore} below threshold ${threshold}`);
    diag.partial = best.score >= 0.6;
    return diag;
  }
  if (rival && best.score - rival.score < fuzzyMargin()) {
    diag.tiers.push(`fuzzy: ${diag.bestScore} vs ${Math.round(rival.score * 100) / 100} at another place (ambiguous)`);
    diag.ambiguous = diag.partial = true;
    return diag;
  }
  return { content: splice(best.at, best.len, reindent(replace, search[0], lines[best.at])), tier: "fuzzy" };
}

/** Short, human-readable summary of failed blocks (for logs and the repair prompt). */
export function describeFailures(failed: EditDiagnostic[]): string {
  return failed
    .map((f) => `edit ${f.index}: ${f.tiers.join("; ")}${f.partial && !f.ambiguous ? " (target partly identified)" : ""}`)
    .join(" | ");
}

/** Apply SEARCH/REPLACE blocks to `current`, one by one. */
export function applyEdits(currentRaw: string, replyRaw: string): EditResult {
  const current = lf(currentRaw);
  const reply = lf(replyRaw);
  const blocks = [...reply.matchAll(BLOCK)].map((m) => ({ search: m[1], replace: m[2] }));
  if (!blocks.length) return { ok: false, edits: 0, writtenChars: 0, error: "no edit blocks in the reply" };
  let content = current;
  const failed: EditDiagnostic[] = [];
  const matches: MatchTier[] = [];
  let written = 0;
  for (const [i, b] of blocks.entries()) {
    const placed = place(content, b.search, b.replace, i + 1);
    if ("tier" in placed) {
      content = placed.content;
      matches.push(placed.tier);
      written += b.replace.length;
    } else failed.push(placed);
  }
  const applied = blocks.length - failed.length;
  if (!failed.length) return { ok: true, content, edits: applied, writtenChars: written, matches };
  const error = `${failed.length} of ${blocks.length} edit block${blocks.length === 1 ? "" : "s"} could not be placed (${describeFailures(failed)})`;
  return applied
    ? { ok: false, content, edits: applied, writtenChars: written, error, failed, matches }
    : { ok: false, edits: 0, writtenChars: 0, error, failed };
}
