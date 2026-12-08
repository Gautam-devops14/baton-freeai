// Real syntax checks (no heuristics): JavaScript is parsed with acorn, JSON with JSON.parse, inline <script>
// blocks in HTML with acorn too, and SQL is checked for statements that were cut off. Deterministic, no model call.
// Also strips header lines that leak into a file ("server.js", "// File: server.js", "```js").

import { parse, type Node, type Options } from "acorn";
import { posix } from "node:path";

const ext = (p: string) => (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? "").toLowerCase();
export const JS_EXT = ["js", "mjs", "cjs"];

export interface ParsedJs {
  ast: Node;
  module: boolean;
}

const BASE: Options = { ecmaVersion: "latest", allowHashBang: true, locations: true };
const HAS_ESM = /^\s*(import\s*[\w{*'"]|export\s+(default|const|let|var|function|class|async|\{|\*))/m;

/** Parse JavaScript as an ES module or a classic/CommonJS script, whichever fits. Throws the most useful error. */
export function parseJs(code: string, hint?: "module" | "script"): ParsedJs {
  const first: "module" | "script" = hint ?? (HAS_ESM.test(code) ? "module" : "script");
  const other = first === "module" ? "script" : "module";
  try {
    return { ast: parse(code, { ...BASE, sourceType: first, allowAwaitOutsideFunction: true }), module: first === "module" };
  } catch (e) {
    if (hint) throw e;
    try {
      return { ast: parse(code, { ...BASE, sourceType: other, allowAwaitOutsideFunction: true }), module: other === "module" };
    } catch {
      throw e; // the first guess's error points at the real problem
    }
  }
}

const jsError = (e: unknown) => {
  const err = e as { message?: string; loc?: { line: number; column: number } };
  return `${String(err.message ?? e).replace(/\s*\(\d+:\d+\)$/, "")}${err.loc ? ` at line ${err.loc.line}` : ""}`;
};

/** JavaScript syntax error, or undefined. */
export function checkJs(code: string, hint?: "module" | "script"): string | undefined {
  try {
    parseJs(code, hint);
    return undefined;
  } catch (e) {
    return `JavaScript syntax error: ${jsError(e)}`;
  }
}

/** Inline <script> blocks must parse; JSON script blocks (importmap, ld+json) must be valid JSON. */
export function checkHtmlScripts(html: string): string | undefined {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = m[1];
    const body = m[2];
    if (/\bsrc\s*=/i.test(attrs) || !body.trim()) continue;
    const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? "").toLowerCase();
    const line = html.slice(0, m.index).split("\n").length;
    if (["importmap", "application/json", "application/ld+json", "speculationrules"].includes(type)) {
      try {
        JSON.parse(body);
      } catch {
        return `invalid JSON in the <script type="${type}"> block starting at line ${line}`;
      }
      continue;
    }
    if (type && !["module", "text/javascript", "application/javascript", "javascript"].includes(type)) continue; // text/babel, templates...
    try {
      parseJs(body, type === "module" ? "module" : undefined);
    } catch (e) {
      const err = e as { loc?: { line: number } };
      const at = err.loc ? line + err.loc.line - 1 : line;
      return `JavaScript syntax error in the inline <script> (page line ${at}): ${jsError(e).replace(/ at line \d+$/, "")}`;
    }
  }
  return undefined;
}

/** Remove SQL comments and string contents, keeping quotes so their balance can be checked. */
function sqlSkeleton(sql: string): { text: string; openQuote: boolean } {
  let out = "";
  let i = 0;
  let openQuote = false;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        const k = sql.indexOf(c, j);
        if (k < 0) {
          openQuote = true;
          j = sql.length;
          break;
        }
        if (sql[k + 1] === c) {
          j = k + 2; // '' escape
          continue;
        }
        j = k + 1;
        break;
      }
      out += c + c;
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return { text: out, openQuote };
}

/** A SQL file that was cut off (open quote, unclosed parenthesis, last statement without ";"). */
export function checkSqlComplete(sql: string): string | undefined {
  const { text, openQuote } = sqlSkeleton(sql);
  if (openQuote) return "SQL ends inside a quoted string (cut off?)";
  const open = (text.match(/\(/g) ?? []).length;
  const close = (text.match(/\)/g) ?? []).length;
  if (open > close) return `SQL has ${open - close} unclosed parenthesis (cut off?)`;
  const body = text.trim();
  if (body && !body.endsWith(";") && !/\b(END|COMMIT)$/i.test(body)) return "the last SQL statement has no closing ; (cut off?)";
  return undefined;
}

/** Real syntax check for a file, by type. Undefined = fine (or a type we don't parse). */
export function checkSyntax(path: string, content: string): string | undefined {
  const e = ext(path);
  if (JS_EXT.includes(e)) return checkJs(content, e === "mjs" ? "module" : e === "cjs" ? "script" : undefined);
  if (e === "json") {
    try {
      JSON.parse(content);
      return undefined;
    } catch (err) {
      return `invalid JSON: ${(err as Error).message}`;
    }
  }
  if (e === "html" || e === "htm") return checkHtmlScripts(content);
  if (e === "sql") return checkSqlComplete(content);
  return undefined;
}

const FENCE_LINE = /^\s*(`{3,}|~{3,})[\w.+-]*\s*$/;

/**
 * Drop header lines a model leaked into the file: a line that is just the file's own path or name
 * ("server.js"), a "// File: server.js" style comment, or a stray fence ("```js"). Keeps a #! line.
 */
export function stripHeaderLeak(path: string, content: string): string {
  const base = posix.basename(path);
  const md = ["md", "markdown", "mdx"].includes(ext(path));
  const isHeader = (line: string) => {
    const t = line.trim();
    if (!t) return false;
    if (FENCE_LINE.test(t)) return !md;
    const bare = (md ? t : t.replace(/^(\/\/+|#+|--|\/\*+|<!--)\s*/, "").replace(/\s*(\*+\/|-->)$/, ""))
      .replace(/^(file(name)?|path)\s*:\s*/i, "")
      .replace(/^[`'"*]+|[`'"*:]+$/g, "")
      .trim();
    return bare === path || bare === base || bare === `./${path}` || bare === `/${path}`;
  };
  const lines = content.split("\n");
  const shebang = lines[0]?.startsWith("#!") ? lines.shift()! : undefined;
  let dropped = 0;
  while (lines.length > 1 && dropped < 3 && (isHeader(lines[0]) || (dropped > 0 && !lines[0].trim()))) {
    if (lines[0].trim()) dropped++;
    lines.shift();
  }
  if (!dropped) return content;
  return [...(shebang !== undefined ? [shebang] : []), ...lines].join("\n");
}
