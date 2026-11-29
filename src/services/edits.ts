// Edit blocks: for follow-ups, the model returns only what changes instead of
// rewriting a whole file (far fewer output tokens).
//
//   <<<<<<< SEARCH
//   exact lines from the current file
//   =======
//   replacement lines
//   >>>>>>> REPLACE
//
// Models rarely copy the SEARCH text perfectly, so matching is forgiving, in this order:
//   1. exact
//   2. ignoring trailing whitespace and \r\n vs \n
//   3. ignoring indentation (each line trimmed); the replacement is re-indented to fit the file
//   4. fuzzy: the most similar block of lines (>= 85% similar, and clearly the best match)
// Blocks are applied one by one: a block that still can't be placed is reported, the others are kept.

const BLOCK = /<<<<<<< SEARCH[ \t]*\n([\s\S]*?)\n?=======[ \t]*\n([\s\S]*?)\n?>>>>>>> REPLACE/g;

export interface EditResult {
  /** True when every block applied. */
  ok: boolean;
  /** The file with every block that could be placed (also set when some failed). */
  content?: string;
  edits: number;
  /** Characters of replacement text (what the model actually wrote). */
  writtenChars: number;
  error?: string;
  /** 1-based numbers of blocks that could not be placed, with their SEARCH text. */
  failed?: Array<{ index: number; search: string }>;
  /** How each applied block was matched (for logs). */
  matches?: Array<"exact" | "whitespace" | "indent" | "fuzzy">;
}

const lf = (s: string) => s.replace(/\r\n?/g, "\n");
const trimEnd = (l: string) => l.replace(/\s+$/, "");
const indentOf = (l: string) => /^[ \t]*/.exec(l)![0];
/** Drop blank lines at the start and end of a block. */
const trimBlank = (lines: string[]) => {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
};

/** Similarity of two strings, 0..1: Dice coefficient over character pairs, on whitespace-collapsed text (linear time). */
function similarity(a: string, b: string): number {
  a = a.replace(/\s+/g, " ").trim();
  b = b.replace(/\s+/g, " ").trim();
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  if (Math.abs(a.length - b.length) / Math.max(a.length, b.length) > 0.3) return 0;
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
  return (2 * common) / (a.length - 1 + b.length - 1);
}

/** Re-indent replacement lines by the difference between where SEARCH was written and where it was found. */
function reindent(replace: string[], searchFirst: string, foundFirst: string): string[] {
  const from = indentOf(searchFirst);
  const to = indentOf(foundFirst);
  if (from === to) return replace;
  return replace.map((l) => (!l.trim() ? l : l.startsWith(from) ? to + l.slice(from.length) : to + l.trimStart()));
}

type Placed = { content: string; how: "exact" | "whitespace" | "indent" | "fuzzy" } | undefined;

/** Place one SEARCH/REPLACE block into `content`, or return undefined. */
function place(content: string, searchRaw: string, replaceRaw: string): Placed {
  // 1. exact
  if (content.includes(searchRaw)) return { content: content.replace(searchRaw, () => replaceRaw), how: "exact" };

  const lines = content.split("\n");
  const search = trimBlank(searchRaw.split("\n"));
  const replace = replaceRaw.split("\n");
  if (!search.length) return undefined;
  const n = search.length;
  const splice = (start: number, newLines: string[]) => [...lines.slice(0, start), ...newLines, ...lines.slice(start + n)].join("\n");

  // 2. trailing whitespace, 3. indentation (trimmed lines). Must be a unique match.
  for (const [how, norm] of [["whitespace", trimEnd], ["indent", (l: string) => l.trim()]] as const) {
    const target = search.map(norm);
    const hits: number[] = [];
    for (let i = 0; i + n <= lines.length && hits.length < 2; i++) {
      let ok = true;
      for (let j = 0; j < n && ok; j++) ok = norm(lines[i + j]) === target[j];
      if (ok) hits.push(i);
    }
    if (hits.length === 1) {
      const at = hits[0];
      const newLines = how === "indent" ? reindent(replace, search[0], lines[at]) : replace;
      return { content: splice(at, newLines), how };
    }
  }

  // 4. fuzzy: best window of the same number of lines, >= 85% similar and clearly ahead of the runner-up.
  if (lines.length > 4000 || n > 200) return undefined; // keep it fast
  const want = search.join("\n");
  let best = { score: 0, at: -1 };
  let second = 0;
  for (let i = 0; i + n <= lines.length; i++) {
    const score = similarity(want, lines.slice(i, i + n).join("\n"));
    if (score > best.score) {
      second = best.score;
      best = { score, at: i };
    } else if (score > second) second = score;
  }
  if (best.at >= 0 && best.score >= 0.85 && best.score - second >= 0.05) {
    return { content: splice(best.at, reindent(replace, search[0], lines[best.at])), how: "fuzzy" };
  }
  return undefined;
}

/** Apply SEARCH/REPLACE blocks to `current`, one by one. */
export function applyEdits(currentRaw: string, replyRaw: string): EditResult {
  const current = lf(currentRaw);
  const reply = lf(replyRaw);
  const blocks = [...reply.matchAll(BLOCK)].map((m) => ({ search: m[1], replace: m[2] }));
  if (!blocks.length) return { ok: false, edits: 0, writtenChars: 0, error: "no edit blocks in the reply" };
  let content = current;
  const failed: Array<{ index: number; search: string }> = [];
  const matches: NonNullable<EditResult["matches"]> = [];
  let written = 0;
  for (const [i, b] of blocks.entries()) {
    if (b.search.trim() === "") {
      failed.push({ index: i + 1, search: b.search });
      continue;
    }
    const placed = place(content, b.search, b.replace);
    if (!placed) {
      failed.push({ index: i + 1, search: b.search });
      continue;
    }
    content = placed.content;
    matches.push(placed.how);
    written += b.replace.length;
  }
  const applied = blocks.length - failed.length;
  if (!failed.length) return { ok: true, content, edits: applied, writtenChars: written, matches };
  const error = `${failed.length} of ${blocks.length} edit block${blocks.length === 1 ? "" : "s"} could not be placed (edit ${failed.map((f) => f.index).join(", ")}: SEARCH text not found in the current file)`;
  return applied
    ? { ok: false, content, edits: applied, writtenChars: written, error, failed, matches }
    : { ok: false, edits: 0, writtenChars: 0, error, failed };
}
