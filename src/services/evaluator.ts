// Deterministic evaluator: runs before any generated file is saved to workspace.artifacts.
// Pure code checks, no model call. A failure triggers the relay's 1-shot repair (same model, problem
// spelled out); a second failure is rejected and never saved, and the next provider is asked.

import { checkArtifact } from "./sanitize.js";
import { checkSyntax } from "./syntax.js";

const ext = (p: string) => (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? "").toLowerCase();

/** Tags whose open/close counts must match exactly (structure breaks visibly when they don't). */
const STRICT_TAGS = ["html", "head", "body", "script", "style", "template", "textarea"];
/** Common container tags: flagged only when clearly unbalanced (2+ unclosed), since browsers forgive one. */
const LOOSE_TAGS = ["div", "section", "main", "form", "ul", "ol", "table", "nav", "header", "footer"];

/** Count opening and closing tags, ignoring comments and the contents of <script>/<style>. */
function tagCounts(html: string, tag: string): { open: number; close: number } {
  let text = html.replace(/<!--[\s\S]*?-->/g, "");
  if (tag !== "script" && tag !== "style") text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const open = (text.match(new RegExp(`<${tag}(\\s[^>]*)?>`, "gi")) ?? []).filter((t) => !t.endsWith("/>")).length;
  const close = (text.match(new RegExp(`</${tag}\\s*>`, "gi")) ?? []).length;
  return { open, close };
}

export function checkHtmlStructure(html: string): string | undefined {
  for (const tag of STRICT_TAGS) {
    const { open, close } = tagCounts(html, tag);
    if (open !== close) return `unmatched <${tag}> tags (${open} opened, ${close} closed)`;
  }
  for (const tag of LOOSE_TAGS) {
    const { open, close } = tagCounts(html, tag);
    if (open - close >= 2) return `unclosed <${tag}> tags (${open} opened, ${close} closed; reply cut off?)`;
    if (close - open >= 2) return `extra </${tag}> closing tags (${open} opened, ${close} closed)`;
  }
  return undefined;
}

/** ANIMATION_WEB: the model's own files must still work with recorder.js and from file://. */
export function checkAnimationFile(path: string, content: string): string | undefined {
  const e = ext(path);
  if (e === "html" || e === "htm") {
    if (!/<script[^>]*\bsrc\s*=\s*["']?(\.\/)?recorder\.js/i.test(content)) return `${path} must load recorder.js (<script src="recorder.js" defer>) for video export`;
    if (/<script[^>]*type\s*=\s*["']?module/i.test(content)) return `${path} must use classic scripts (no type="module"), so the page also works when opened from disk`;
  }
  if (e === "js" && path !== "recorder.js" && /^\s*(import|export)\s/m.test(content))
    return `${path} must be a plain script (no import/export): index.html loads it with <script defer>`;
  return undefined;
}

/** Returns a short problem description, or undefined when the file passes. */
export function evaluateArtifact(path: string, content: string, archetype?: string): string | undefined {
  const basic = checkArtifact(path, content); // empty, JSON.parse, fences, chatter, braces, svg, </html>
  if (basic) return basic;
  // Real parse (acorn / JSON.parse / inline scripts / SQL cut-off), after every write including edit splices.
  const syntax = checkSyntax(path, content);
  if (syntax) return syntax;
  const e = ext(path);
  const structure = e === "html" || e === "htm" ? checkHtmlStructure(content) : undefined;
  if (structure) return structure;
  if (archetype === "ANIMATION_WEB") return checkAnimationFile(path, content);
  return undefined;
}
