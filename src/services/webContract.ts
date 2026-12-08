// CLIENT_WEB contract check: index.html must link every planned stylesheet and load every planned browser
// script as <script type="module">. Deterministic and free: a missing or wrong tag is patched in place,
// with no extra model call.

import { posix } from "node:path";
import type { BatonWorkspace } from "../types.js";

const SERVER_FILE = /(^|\/)(server|app\.config|vite\.config|webpack\.config|tailwind\.config|postcss\.config|db|database)\.[cm]?js$|\.(test|spec)\.[cm]?js$/i;

/** Is this a plain browser project (CLIENT_WEB)? Animations use classic scripts on purpose and are excluded. */
export function isClientWeb(ws: Pick<BatonWorkspace, "metadata" | "tasks" | "artifacts">): boolean {
  const arch = String(ws.metadata?.archetype ?? "");
  if (arch) return /client[_ ]?web/i.test(arch);
  const files = [...ws.tasks.map((t) => t.targetArtifact), ...Object.keys(ws.artifacts)];
  return files.includes("index.html") && !files.some((f) => /^(package\.json|server\.[cm]?js|requirements\.txt)$/.test(f) || /\.py$/.test(f));
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Scripts pulled in by another script's import: the page doesn't need its own tag for them. */
function importedByOthers(artifacts: Record<string, string>, scripts: string[]): Set<string> {
  const out = new Set<string>();
  for (const from of scripts) {
    const code = artifacts[from];
    if (!code) continue;
    for (const m of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
      const resolved = posix.normalize(posix.join(posix.dirname(from), m[1]));
      if (scripts.includes(resolved)) out.add(resolved);
    }
  }
  return out;
}

/** Top-level functions the page calls from inline handlers (onclick="addTodo()") that only exist as globals in a classic script. */
function needsGlobals(html: string, js: string): boolean {
  if (/^\s*(import|export)\s/m.test(js)) return false;
  const called = [...html.matchAll(/\son\w+\s*=\s*["']\s*([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
  return called.some((name) => new RegExp(`(^|\\n)\\s*(async\\s+)?function\\s+${esc(name)}\\b|(^|\\n)(var|let|const)\\s+${esc(name)}\\s*=`).test(js));
}

export interface ContractPatch {
  html: string;
  notes: string[];
}

/**
 * Check one page against the planned stylesheets and scripts and patch what's missing or wrong.
 * Returns undefined when nothing needed to change.
 */
export function patchClientWebPage(pagePath: string, html: string, planned: string[], artifacts: Record<string, string>): ContractPatch | undefined {
  const dir = posix.dirname(pagePath);
  const rel = (p: string) => (dir === "." ? p : posix.relative(dir, p));
  const css = planned.filter((p) => /\.css$/i.test(p));
  const scripts = planned.filter((p) => /\.m?js$/i.test(p) && !SERVER_FILE.test(p));
  const imported = importedByOthers(artifacts, scripts);
  const notes: string[] = [];
  let out = html;

  const insertBefore = (closing: RegExp, tag: string) => {
    const m = closing.exec(out);
    out = m ? out.slice(0, m.index) + tag + "\n" + out.slice(m.index) : out + "\n" + tag;
  };
  const refRe = (attr: string, p: string) => new RegExp(`${attr}\\s*=\\s*["']?(\\./)?${esc(rel(p))}(["'\\s>?#])`, "i");

  for (const p of css) {
    if (refRe("href", p).test(out)) continue;
    insertBefore(/<\/head>/i, `  <link rel="stylesheet" href="${rel(p)}">`);
    notes.push(`linked ${rel(p)}`);
  }
  for (const p of scripts) {
    const tagRe = new RegExp(`<script\\b[^>]*\\bsrc\\s*=\\s*["']?(\\./)?${esc(rel(p))}["'\\s>][^>]*>`, "i");
    const tag = tagRe.exec(out);
    if (!tag) {
      if (imported.has(p)) continue; // loaded through another module's import
      insertBefore(/<\/body>/i, `  <script type="module" src="${rel(p)}"></script>`);
      notes.push(`added <script type="module" src="${rel(p)}">`);
      continue;
    }
    if (/\btype\s*=\s*["']?module/i.test(tag[0])) continue;
    if (artifacts[p] !== undefined && needsGlobals(out, artifacts[p])) {
      notes.push(`kept ${rel(p)} as a classic script (inline handlers call its global functions)`);
      continue;
    }
    const fixed = tag[0].replace(/\stype\s*=\s*["'][^"']*["']/i, "").replace(/^<script\b/i, '<script type="module"').replace(/\sdefer\b/i, "");
    out = out.slice(0, tag.index) + fixed + out.slice(tag.index + tag[0].length);
    notes.push(`set type="module" on ${rel(p)}`);
  }
  return out !== html ? { html: out, notes } : undefined;
}

/** Run after each generated file: patch index.html of a CLIENT_WEB project. Returns the log notes (empty = nothing done). */
export function enforceClientWebContract(ws: BatonWorkspace): string[] {
  if (!isClientWeb(ws)) return [];
  const page = "index.html";
  const html = ws.artifacts[page];
  if (html === undefined || !/<(!doctype|html|head|body)\b/i.test(html)) return [];
  const planned = [...new Set([...ws.tasks.map((t) => t.targetArtifact), ...Object.keys(ws.artifacts)])].filter((p) => p !== page);
  const patch = patchClientWebPage(page, html, planned, ws.artifacts);
  if (!patch) return [];
  ws.artifacts[page] = patch.html;
  return patch.notes;
}
