// Pick the project files a question is about, so only those are sent in full (the rest as outlines).
// Deterministic and free: filename/keyword match against the question, plus the files that load or import them.

import { posix } from "node:path";

const STOP = new Set(
  ("why what how when where who which is are was were my the a an not after before does do doesn don dont can cant i it its " +
    "this that with from for and or to of in on at be by me you your we our there here still just only get got make made file " +
    "files code page app work working works anything something please help show tell explain").split(" "),
);

/** Lowercase word stems: "saving" -> "sav", "lists" -> "list". */
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, "") || w;

export function questionKeywords(question: string): string[] {
  const words = question.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
  return [...new Set(words.filter((w) => !STOP.has(w)).map(stem).filter((w) => w.length >= 3))];
}

/** Files that reference `path` (a page loading the script, a module importing it). */
function referencers(path: string, artifacts: Record<string, string>): string[] {
  const base = posix.basename(path);
  const re = new RegExp(`["'(/]${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["')?#]`);
  return Object.keys(artifacts).filter((p) => p !== path && re.test(artifacts[p]));
}

export interface RelevantFiles {
  full: string[];
  outline: string[];
}

/**
 * Rank files for a question: an explicit filename mention, then filename stems, then keyword hits in the content.
 * `preferred` (e.g. the planner's own pick) gets a boost. The best files, plus their referencers, are sent in full
 * while they fit in `budgetChars`; everything else becomes an outline.
 */
export function selectRelevantFiles(question: string, artifacts: Record<string, string>, preferred: string[] = [], budgetChars = 12_000): RelevantFiles {
  const paths = Object.keys(artifacts);
  const q = question.toLowerCase();
  const keys = questionKeywords(question);
  const score = new Map<string, number>();
  for (const p of paths) {
    const name = posix.basename(p).toLowerCase();
    const stemName = name.replace(/\.[^.]+$/, "");
    const content = artifacts[p].toLowerCase();
    let s = q.includes(name) ? 30 : 0;
    for (const k of keys) {
      if (stemName.includes(k) || k.includes(stemName)) s += 10;
      const hits = content.split(k).length - 1;
      s += Math.min(4, hits);
    }
    if (preferred.includes(p)) s += 6;
    score.set(p, s);
  }
  const ranked = paths.filter((p) => score.get(p)! > 0).sort((a, b) => score.get(b)! - score.get(a)!);
  const best = ranked.length ? score.get(ranked[0])! : 0;
  const top = ranked.filter((p) => score.get(p)! >= best * 0.5).slice(0, 2);
  const wanted = [...top, ...top.flatMap((p) => referencers(p, artifacts))];
  if (!wanted.length) wanted.push(...(preferred.length ? preferred : paths.filter((p) => /(^|\/)index\.html?$/i.test(p))));
  const full: string[] = [];
  let used = 0;
  for (const p of [...new Set(wanted)]) {
    if (artifacts[p] === undefined) continue;
    if (full.length && used + artifacts[p].length > budgetChars) continue;
    full.push(p);
    used += artifacts[p].length;
  }
  return { full, outline: paths.filter((p) => !full.includes(p)) };
}

/** Does a short message mention anything in the project (a file name or a word that appears in its files)? */
export function linkedToProject(message: string, artifacts: Record<string, string>): boolean {
  const words = (message.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []).filter((w) => !STOP.has(w));
  if (!words.length) return false;
  const text = Object.entries(artifacts).map(([p, c]) => `${p}\n${c}`).join("\n").toLowerCase();
  return words.some((w) => text.includes(stem(w)));
}
