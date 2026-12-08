// Project-level evaluator: runs after a build or edit run, before Baton reports success. Every check is
// deterministic (no model calls). Auto-fixes what it safely can (dependency ranges, leaked header lines);
// anything else becomes a targeted problem for one file, which the orchestrator sends back to a model once.
//
//   files parse          acorn / JSON.parse / inline <script> / SQL completeness, every file
//   links                every local <script src>, <link href>, <a href="*.html"> and relative require/import exists
//   imports              names a file imports (default vs named, obj.member) match what the target exports
//   dependencies         every package.json range resolves on the npm registry; bare requires are declared
//   DB seeds             schema.sql then seed.sql run in an in-memory SQLite database
//   queries              every SQL string in db.prepare()/all()/get()/run() compiles against that schema
//   DB auto-setup        NODE_BACKEND + SQLite: the code creates and seeds the database on first start
//   demo login           no hard-coded password hashes; README states the demo credentials
//   duplicate files      same file name in two folders (stale copies after a rename or a re-plan)
//   installs / starts    optional smoke test: npm install, start on a random port, request / and one API route

import { builtinModules } from "node:module";
import { posix } from "node:path";
import semver from "semver";
import type { Node } from "acorn";
import { checkSyntax, JS_EXT, parseJs, stripHeaderLeak } from "./syntax.js";

const ext = (p: string) => (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? "").toLowerCase();
const FRONT_DIR = /^(public|static|client|frontend|www|web)\//i;

export type CheckStatus = "pass" | "fail" | "fixed" | "warn" | "skipped";

export interface CheckItem {
  id: string;
  /** Short text for the summary line, e.g. "installs" or "2 import mismatches". */
  label: string;
  status: CheckStatus;
  details: string[];
  /** How many problems were found (for "2 import mismatches"). */
  count?: number;
}

/** A problem a model must fix in one file (or create, when the file is missing). */
export interface FileProblem {
  file: string;
  problem: string;
  /** Files whose text the fixer needs (e.g. the module whose exports must match). */
  uses?: string[];
  create?: boolean;
}

export interface ProjectCheck {
  ok: boolean;
  summary: string;
  items: CheckItem[];
  problems: FileProblem[];
  /** Fixes Baton applied itself (no model call). */
  fixes: string[];
}

/** npm registry lookup: versions + latest tag; null = no such package; undefined = registry unreachable. */
export type RegistryLookup = (name: string) => Promise<{ versions: string[]; latest?: string } | null | undefined>;

export interface SmokeResult {
  install: { ok: boolean; detail: string } | "skipped";
  start?: { ok: boolean; detail: string; file?: string };
  skippedReason?: string;
}
export type SmokeRunner = (artifacts: Record<string, string>) => Promise<SmokeResult>;

export interface CheckOptions {
  /** Registry lookup (default: registry.npmjs.org). null = don't check dependencies. */
  registry?: RegistryLookup | null;
  /** Smoke test runner (default: real npm install + start when BATON_SMOKE_TEST isn't "0"). null = skip. */
  smoke?: SmokeRunner | null;
}

// ---------------------------------------------------------------------------------------------
// Small AST helpers
// ---------------------------------------------------------------------------------------------

type AnyNode = Node & Record<string, any>;

function walk(node: unknown, visit: (n: AnyNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const c of node) walk(c, visit);
    return;
  }
  const n = node as AnyNode;
  if (typeof n.type === "string") visit(n);
  for (const k of Object.keys(n)) {
    if (k === "loc" || k === "start" || k === "end" || k === "type") continue;
    const v = n[k];
    if (v && typeof v === "object") walk(v, visit);
  }
}

const strOf = (n: AnyNode | undefined): string | undefined => {
  if (!n) return undefined;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis.map((q: AnyNode) => q.value.cooked).join("");
  return undefined;
};
const keyName = (k: AnyNode) => (k.type === "Identifier" ? k.name : typeof k.value === "string" ? k.value : undefined);
const isRequire = (n: AnyNode | undefined) => n?.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "require" && strOf(n.arguments[0]) !== undefined;

interface ModuleInfo {
  path: string;
  module: boolean;
  /** "esm" | "cjs-object" (module.exports = {...} / exports.x) | "cjs-value" (module.exports = something else) | "none" */
  exportKind: "esm" | "cjs-object" | "cjs-value" | "none";
  names: Set<string>;
  hasDefault: boolean;
  /** export * from ...: named exports can't be listed. */
  openNames: boolean;
  imports: Array<{ spec: string; line: number; style: "whole" | "destructure" | "default" | "named" | "namespace"; names: string[]; local?: string }>;
  /** local identifier -> members used as local.member */
  members: Map<string, Set<string>>;
  sql: Array<{ text: string; line: number }>;
  sqlCreate: string[];
  bareRequires: Set<string>;
  readsFiles: string[];
  callsExec: boolean;
}

function analyse(path: string, code: string): ModuleInfo | undefined {
  let parsed;
  try {
    parsed = parseJs(code, ext(path) === "mjs" ? "module" : ext(path) === "cjs" ? "script" : undefined);
  } catch {
    return undefined;
  }
  const info: ModuleInfo = {
    path,
    module: parsed.module,
    exportKind: "none",
    names: new Set(),
    hasDefault: false,
    openNames: false,
    imports: [],
    members: new Map(),
    sql: [],
    sqlCreate: [],
    bareRequires: new Set(),
    readsFiles: [],
    callsExec: false,
  };
  const addName = (n: string | undefined) => n && info.names.add(n);
  walk(parsed.ast, (n) => {
    switch (n.type) {
      case "ImportDeclaration": {
        const spec = String(n.source.value);
        const line = (n.loc?.start.line ?? 0);
        if (!n.specifiers.length) info.imports.push({ spec, line, style: "namespace", names: [] });
        for (const s of n.specifiers) {
          if (s.type === "ImportDefaultSpecifier") info.imports.push({ spec, line, style: "default", names: [], local: s.local.name });
          else if (s.type === "ImportNamespaceSpecifier") info.imports.push({ spec, line, style: "namespace", names: [], local: s.local.name });
          else info.imports.push({ spec, line, style: "named", names: [keyName(s.imported) ?? ""] });
        }
        if (!spec.startsWith(".") && !spec.startsWith("/")) info.bareRequires.add(spec);
        break;
      }
      case "ExportNamedDeclaration":
        info.exportKind = "esm";
        if (n.declaration) {
          if (n.declaration.id) addName(n.declaration.id.name);
          for (const d of n.declaration.declarations ?? []) if (d.id.type === "Identifier") addName(d.id.name);
        }
        for (const s of n.specifiers ?? []) {
          const name = keyName(s.exported);
          if (name === "default") info.hasDefault = true;
          else addName(name);
        }
        break;
      case "ExportDefaultDeclaration":
        info.exportKind = "esm";
        info.hasDefault = true;
        break;
      case "ExportAllDeclaration":
        info.exportKind = "esm";
        if (n.exported) addName(keyName(n.exported));
        else info.openNames = true;
        break;
      case "AssignmentExpression": {
        const l = n.left;
        if (l.type !== "MemberExpression") break;
        const isModuleExports = (m: AnyNode) => m.type === "MemberExpression" && m.object.type === "Identifier" && m.object.name === "module" && keyName(m.property) === "exports";
        if (isModuleExports(l)) {
          if (n.right.type === "ObjectExpression") {
            info.exportKind = "cjs-object";
            for (const p of n.right.properties) {
              if (p.type === "SpreadElement") info.openNames = true;
              else addName(keyName(p.key));
            }
          } else if (info.exportKind !== "cjs-object") info.exportKind = "cjs-value";
        } else if ((l.object.type === "Identifier" && l.object.name === "exports") || isModuleExports(l.object)) {
          if (info.exportKind !== "cjs-value") info.exportKind = "cjs-object";
          addName(keyName(l.property));
        }
        break;
      }
      case "VariableDeclarator":
        if (isRequire(n.init)) {
          const spec = strOf(n.init.arguments[0])!;
          const line = (n.loc?.start.line ?? 0);
          if (n.id.type === "Identifier") info.imports.push({ spec, line, style: "whole", names: [], local: n.id.name });
          else if (n.id.type === "ObjectPattern") {
            const names = n.id.properties.filter((p: AnyNode) => p.type === "Property").map((p: AnyNode) => keyName(p.key)).filter(Boolean);
            info.imports.push({ spec, line, style: "destructure", names });
          }
        }
        break;
      case "CallExpression": {
        if (isRequire(n)) {
          const spec = strOf(n.arguments[0])!;
          if (!spec.startsWith(".") && !spec.startsWith("/")) info.bareRequires.add(spec);
          else if (!info.imports.some((i) => i.spec === spec)) info.imports.push({ spec, line: (n.loc?.start.line ?? 0), style: "namespace", names: [] });
        }
        const c = n.callee;
        if (c.type === "MemberExpression") {
          const method = keyName(c.property);
          const first = n.arguments[0];
          const text = strOf(first);
          if (method === "exec") info.callsExec = true;
          if (text && ["prepare", "all", "get", "run", "each", "query"].includes(method ?? "") && /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/i.test(text)) {
            info.sql.push({ text, line: (n.loc?.start.line ?? 0) });
          }
          if (method && /^readFile(Sync)?$/.test(method)) {
            walk(n.arguments, (a) => {
              const s = strOf(a);
              if (s && /\.sql$/i.test(s)) info.readsFiles.push(s);
            });
          }
        }
        break;
      }
      case "MemberExpression":
        if (n.object.type === "Identifier" && !n.computed && n.property.type === "Identifier") {
          const set = info.members.get(n.object.name) ?? new Set<string>();
          set.add(n.property.name);
          info.members.set(n.object.name, set);
        }
        break;
      case "Literal":
      case "TemplateLiteral": {
        const s = strOf(n);
        if (s && /\bCREATE\s+TABLE\b/i.test(s)) info.sqlCreate.push(s);
        break;
      }
    }
  });
  return info;
}

/** Resolve a relative/absolute local module or asset reference to a project path, or undefined. */
function resolveLocal(from: string, spec: string, artifacts: Record<string, string>, exts = ["", ".js", ".mjs", ".cjs", ".json", "/index.js"]): string | undefined {
  const clean = spec.split(/[?#]/)[0];
  let base: string;
  if (clean.startsWith("/")) {
    const root = FRONT_DIR.exec(from)?.[0] ?? "";
    base = posix.normalize(root + clean.slice(1));
  } else base = posix.normalize(posix.join(posix.dirname(from), clean));
  for (const e of exts) if (artifacts[base + e] !== undefined) return base + e;
  return undefined;
}

const sigOf = (m: ModuleInfo) => {
  const names = [...m.names];
  if (m.exportKind === "cjs-object") return `module.exports = { ${names.join(", ")} } (CommonJS object)`;
  if (m.exportKind === "cjs-value") return "module.exports = <a single value> (CommonJS)";
  if (m.exportKind === "esm") return `${m.hasDefault ? "export default …; " : ""}${names.length ? `export { ${names.join(", ")} }` : "no named exports"} (ES module)`;
  return "nothing (no exports)";
};
const OBJECT_PROTO = new Set(["toString", "valueOf", "hasOwnProperty", "constructor", "then"]);

// ---------------------------------------------------------------------------------------------
// npm registry
// ---------------------------------------------------------------------------------------------

const registryCache = new Map<string, { at: number; value: { versions: string[]; latest?: string } | null }>();

export const npmRegistry: RegistryLookup = async (name) => {
  const hit = registryCache.get(name);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.value;
  const base = (process.env.BATON_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/${name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`, {
      headers: { Accept: "application/vnd.npm.install-v1+json" },
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 404) {
      registryCache.set(name, { at: Date.now(), value: null });
      return null;
    }
    if (!res.ok) return undefined;
    const body = (await res.json()) as { versions?: Record<string, unknown>; "dist-tags"?: { latest?: string } };
    const value = { versions: Object.keys(body.versions ?? {}), latest: body["dist-tags"]?.latest };
    registryCache.set(name, { at: Date.now(), value });
    return value;
  } catch {
    return undefined;
  }
};

const NON_REGISTRY = /^(file:|link:|git|github:|https?:|workspace:|npm:|\.|\/)|\//;
const BUILTIN = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const pkgName = (spec: string) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

/** A range that matches no published version -> the newest release in the same major, else the latest. */
export function fixRange(range: string, versions: string[], latest?: string): string | undefined {
  if (semver.maxSatisfying(versions, range)) return undefined;
  const min = semver.minVersion(range);
  const sameMajor = min ? semver.maxSatisfying(versions, `>=${min.major}.0.0 <${min.major + 1}.0.0`) : null;
  const pick = sameMajor ?? latest ?? semver.maxSatisfying(versions, "*");
  return pick ? `^${pick}` : undefined;
}

// ---------------------------------------------------------------------------------------------
// SQLite (node:sqlite, built into Node 22.5+)
// ---------------------------------------------------------------------------------------------

type SqliteDb = { exec(sql: string): void; prepare(sql: string): unknown; close(): void };
let sqliteCtor: (new (path: string) => SqliteDb) | null | undefined;

async function openMemoryDb(): Promise<SqliteDb | undefined> {
  if (sqliteCtor === undefined) {
    const emit = process.emitWarning;
    try {
      // node:sqlite prints an "experimental" warning once; keep the server log clean.
      process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
        if (String((w as Error)?.message ?? w).includes("SQLite")) return;
        return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
      }) as typeof process.emitWarning;
      const mod = (await import("node:sqlite")) as unknown as { DatabaseSync: new (p: string) => SqliteDb };
      sqliteCtor = mod.DatabaseSync;
    } catch {
      sqliteCtor = null;
    } finally {
      process.emitWarning = emit;
    }
  }
  return sqliteCtor ? new sqliteCtor(":memory:") : undefined;
}

const sqlError = (e: unknown) => String((e as Error).message ?? e).replace(/^.*?:\s*(?=no such|near|table|duplicate|UNIQUE|NOT NULL|FOREIGN|CHECK)/, "");

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

const BCRYPT_HASH = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/;
const AUTH_DEPS = ["bcrypt", "bcryptjs", "jsonwebtoken", "express-session", "passport", "argon2"];

export async function checkProject(artifacts: Record<string, string>, opts: CheckOptions = {}): Promise<ProjectCheck> {
  const items: CheckItem[] = [];
  const problems: FileProblem[] = [];
  const fixes: string[] = [];
  const add = (item: CheckItem) => items.push(item);
  const paths = Object.keys(artifacts);

  // 0. Leaked header lines ("server.js" on line 1): fixed in place.
  for (const p of paths) {
    const cleaned = stripHeaderLeak(p, artifacts[p]);
    if (cleaned !== artifacts[p]) {
      artifacts[p] = cleaned;
      fixes.push(`removed a leaked header line from ${p}`);
    }
  }

  // 1. Every file parses.
  const syntax: string[] = [];
  for (const p of paths) {
    const err = checkSyntax(p, artifacts[p]);
    if (err) {
      syntax.push(`${p}: ${err}`);
      problems.push({ file: p, problem: err });
    }
  }
  add({ id: "syntax", label: syntax.length ? `${syntax.length} file${syntax.length === 1 ? "" : "s"} with syntax errors` : "files parse", status: syntax.length ? "fail" : "pass", details: syntax, count: syntax.length });

  const jsPaths = paths.filter((p) => JS_EXT.includes(ext(p)));
  const mods = new Map<string, ModuleInfo>();
  for (const p of jsPaths) {
    const m = analyse(p, artifacts[p]);
    if (m) mods.set(p, m);
  }
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> } | undefined;
  try {
    if (artifacts["package.json"] !== undefined) pkg = JSON.parse(artifacts["package.json"]);
  } catch {
    /* reported by the syntax check */
  }
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const nodeBackend = Boolean(pkg) || jsPaths.some((p) => !FRONT_DIR.test(p) && /require\(|from\s+["']express/.test(artifacts[p]));

  // 2. Local links: HTML assets + relative requires/imports.
  const links: string[] = [];
  for (const p of paths.filter((x) => ["html", "htm"].includes(ext(x)))) {
    const html = artifacts[p].replace(/<!--[\s\S]*?-->/g, "");
    const refs = [
      ...[...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
      ...[...html.matchAll(/<link\b[^>]*\brel\s*=\s*["']?stylesheet[^>]*>/gi)].map((m) => /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1]).filter((x): x is string => Boolean(x)),
      ...[...html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#?]+\.html?)["']/gi)].map((m) => m[1]),
    ];
    for (const ref of new Set(refs)) {
      if (/^([a-z]+:|\/\/|#|data:)|\$\{|\{\{/i.test(ref)) continue;
      if (resolveLocal(p, ref, artifacts, [""])) continue;
      const target = ref.startsWith("/") ? posix.normalize((FRONT_DIR.exec(p)?.[0] ?? "") + ref.slice(1)) : posix.normalize(posix.join(posix.dirname(p), ref.split(/[?#]/)[0]));
      links.push(`${p} loads ${ref}, which doesn't exist`);
      if (!problems.some((x) => x.file === target)) problems.push({ file: target, create: true, problem: `${p} loads it (${ref}) but the file doesn't exist; write it so it works with ${p}`, uses: [p] });
    }
  }
  for (const m of mods.values()) {
    for (const imp of m.imports) {
      if (!imp.spec.startsWith(".") && !imp.spec.startsWith("/")) continue;
      if (resolveLocal(m.path, imp.spec, artifacts)) continue;
      links.push(`${m.path} line ${imp.line}: ${imp.spec} doesn't exist`);
      problems.push({ file: m.path, problem: `line ${imp.line} imports ${imp.spec}, which isn't in the project. Project files: ${jsPaths.join(", ")}` });
    }
  }
  add({ id: "links", label: links.length ? `${links.length} missing file${links.length === 1 ? "" : "s"}` : "links resolve", status: links.length ? "fail" : "pass", details: links, count: links.length });

  // 3. Import/export map.
  const mismatches: string[] = [];
  for (const m of mods.values()) {
    for (const imp of m.imports) {
      const target = imp.spec.startsWith(".") || imp.spec.startsWith("/") ? resolveLocal(m.path, imp.spec, artifacts) : undefined;
      const t = target ? mods.get(target) : undefined;
      if (!t || t.openNames) continue;
      let issue: string | undefined;
      if (imp.style === "whole" && t.exportKind === "cjs-object" && imp.local) {
        const used = [...(m.members.get(imp.local) ?? [])].filter((x) => !t.names.has(x) && !OBJECT_PROTO.has(x));
        if (used.length) issue = `uses ${used.map((u) => `${imp.local}.${u}`).join(", ")}`;
      } else if (imp.style === "whole" && t.exportKind === "esm" && !t.hasDefault && m.members.get(imp.local ?? "")?.size) {
        issue = `requires an ES module as if it were CommonJS`;
      } else if (imp.style === "destructure" && t.exportKind === "cjs-object") {
        const missing = imp.names.filter((x) => !t.names.has(x));
        if (missing.length) issue = `takes { ${missing.join(", ")} }`;
      } else if (imp.style === "default" && t.exportKind === "esm" && !t.hasDefault) {
        issue = "imports a default export";
      } else if (imp.style === "named" && (t.exportKind === "esm" || t.exportKind === "cjs-object")) {
        const missing = imp.names.filter((x) => !t.names.has(x));
        if (missing.length) issue = `imports { ${missing.join(", ")} }`;
      }
      if (issue) {
        mismatches.push(`${m.path} line ${imp.line}: ${issue}, but ${target} exports ${sigOf(t)}`);
        problems.push({ file: m.path, uses: [target!], problem: `line ${imp.line} ${issue} from ${imp.spec}, but ${target} exports ${sigOf(t)}. Change the import/usage in ${m.path} to match exactly what ${target} exports.` });
      }
    }
  }
  if (mods.size > 1) add({ id: "imports", label: mismatches.length ? `${mismatches.length} import mismatch${mismatches.length === 1 ? "" : "es"}` : "imports match exports", status: mismatches.length ? "fail" : "pass", details: mismatches, count: mismatches.length });

  // 4. Dependencies exist on npm (auto-fix ranges), and every bare require is declared.
  if (pkg && opts.registry !== null) {
    const lookup = opts.registry ?? npmRegistry;
    const details: string[] = [];
    let unreachable = 0;
    let failed = 0;
    let fixedCount = 0;
    const used = new Set<string>();
    for (const m of mods.values()) if (!FRONT_DIR.test(m.path)) for (const r of m.bareRequires) if (!BUILTIN.has(r) && !BUILTIN.has(pkgName(r))) used.add(pkgName(r));
    const names = [...new Set([...Object.keys(deps), ...used])];
    const results = await Promise.all(names.map(async (n) => [n, await lookup(n)] as const));
    for (const [name, info] of results) {
      const range = deps[name];
      if (info === undefined) {
        unreachable++;
        continue;
      }
      if (info === null) {
        failed++;
        details.push(`"${name}" is not a package on npm`);
        problems.push({ file: range !== undefined ? "package.json" : [...mods.values()].find((m) => m.bareRequires.has(name))?.path ?? "package.json", problem: `"${name}" doesn't exist on npm; use a real package (or remove it)` });
        continue;
      }
      const section = pkg.dependencies && name in pkg.dependencies ? pkg.dependencies : pkg.devDependencies && name in pkg.devDependencies ? pkg.devDependencies : undefined;
      if (range === undefined) {
        const latest = info.latest ?? semver.maxSatisfying(info.versions, "*");
        if (latest) {
          (pkg.dependencies ??= {})[name] = `^${latest}`;
          fixedCount++;
          details.push(`added missing dependency ${name}@^${latest}`);
        }
        continue;
      }
      if (NON_REGISTRY.test(range) || !semver.validRange(range)) continue;
      const fixed = fixRange(range, info.versions, info.latest);
      if (fixed && section) {
        section[name] = fixed;
        fixedCount++;
        details.push(`${name}@${range} doesn't exist → ${fixed}`);
      }
    }
    if (fixedCount) {
      artifacts["package.json"] = `${JSON.stringify(pkg, null, 2)}\n`;
      fixes.push(...details.filter((d) => d.includes("→") || d.startsWith("added")).map((d) => `package.json: ${d}`));
    }
    if (unreachable === names.length && names.length) add({ id: "deps", label: "dependencies (registry unreachable)", status: "skipped", details: [] });
    else add({ id: "deps", label: failed ? `${failed} unknown package${failed === 1 ? "" : "s"}` : "dependencies exist", status: failed ? "fail" : fixedCount ? "fixed" : "pass", details, count: failed || fixedCount });
  }

  // 5-7. SQLite: schema + seed run, queries compile, database is created on first start.
  const usesOtherDb = ["pg", "mysql", "mysql2", "mongoose", "mongodb", "mssql", "oracledb"].some((d) => d in deps);
  const usesSqlite = ["better-sqlite3", "sqlite3", "sqlite"].some((d) => d in deps) || jsPaths.some((p) => /node:sqlite|better-sqlite3|sqlite3/.test(artifacts[p]));
  const sqlFiles = paths.filter((p) => ext(p) === "sql");
  const schemaFiles = sqlFiles.filter((p) => /schema|init|create|tables|migration/i.test(posix.basename(p)));
  const seedFiles = sqlFiles.filter((p) => /seed|data|sample|fixture/i.test(posix.basename(p)));
  const backendMods = [...mods.values()].filter((m) => !FRONT_DIR.test(m.path));
  const jsCreates = backendMods.flatMap((m) => m.sqlCreate);
  if ((usesSqlite || (sqlFiles.length && !usesOtherDb)) && (schemaFiles.length || jsCreates.length)) {
    const db = await openMemoryDb();
    if (!db) {
      add({ id: "db", label: "DB seeds (SQLite not available here)", status: "skipped", details: [] });
    } else {
      try {
        const dbIssues: string[] = [];
        // The schema the app really applies: files its code reads, CREATE TABLE strings in its code, else schema files.
        const read = new Set(backendMods.flatMap((m) => m.readsFiles.map((f) => posix.basename(f))));
        const appliedSchema = schemaFiles.filter((f) => read.has(posix.basename(f)));
        const schemaSources: Array<{ file: string; sql: string }> = [
          ...(appliedSchema.length ? appliedSchema : jsCreates.length ? [] : schemaFiles.slice(0, 1)).map((f) => ({ file: f, sql: artifacts[f] })),
          ...backendMods.flatMap((m) => m.sqlCreate.map((sql) => ({ file: m.path, sql }))),
        ];
        let schemaOk = true;
        for (const s of schemaSources) {
          try {
            db.exec(s.sql);
          } catch (e) {
            if (/already exists/i.test(String((e as Error).message))) continue; // same table in file and code
            schemaOk = false;
            dbIssues.push(`${s.file}: ${sqlError(e)}`);
            problems.push({ file: s.file, problem: `the schema fails in SQLite: ${sqlError(e)}` });
          }
        }
        for (const f of seedFiles.filter((x) => !schemaFiles.includes(x))) {
          try {
            db.exec(artifacts[f]);
          } catch (e) {
            dbIssues.push(`${f}: ${sqlError(e)}`);
            problems.push({ file: f, uses: schemaSources.map((s) => s.file).filter((x) => x.endsWith(".sql")), problem: `the seed data fails after the schema in SQLite: ${sqlError(e)}` });
          }
        }
        add({ id: "db", label: dbIssues.length ? "DB doesn't seed" : seedFiles.length ? "DB seeds" : "schema loads", status: dbIssues.length ? "fail" : "pass", details: dbIssues, count: dbIssues.length });

        if (schemaOk) {
          const bad: string[] = [];
          for (const m of backendMods) {
            for (const q of m.sql) {
              try {
                db.prepare(q.text);
              } catch (e) {
                const msg = sqlError(e);
                if (/no such (table|column)|has no column/i.test(msg)) {
                  bad.push(`${m.path} line ${q.line}: ${msg}`);
                  problems.push({ file: m.path, uses: schemaSources.map((s) => s.file), problem: `line ${q.line}: the query "${q.text.replace(/\s+/g, " ").trim().slice(0, 120)}" fails against the schema: ${msg}. Use only tables and columns the schema defines.` });
                }
              }
            }
          }
          if (backendMods.some((m) => m.sql.length)) add({ id: "queries", label: bad.length ? `${bad.length} quer${bad.length === 1 ? "y doesn't" : "ies don't"} match the schema` : "queries match the schema", status: bad.length ? "fail" : "pass", details: bad, count: bad.length });
        }
      } finally {
        db.close();
      }
    }
    // Database created + seeded automatically on first start (npm install && npm start, nothing else).
    if (nodeBackend) {
      const appliesSchema = backendMods.some((m) => m.callsExec && (m.sqlCreate.length > 0 || m.readsFiles.some((f) => /schema|init|create/i.test(f))));
      const appliesSeed = !seedFiles.length || backendMods.some((m) => m.readsFiles.some((f) => /seed|data|sample/i.test(f))) || backendMods.some((m) => m.sql.some((q) => /^\s*INSERT/i.test(q.text)));
      const dbFile = backendMods.find((m) => /new\s+(Database|sqlite3\.Database|DatabaseSync)\b|open\(\{/.test(artifacts[m.path]))?.path ?? backendMods.find((m) => /(^|\/)(db|database)\.(c|m)?js$/.test(m.path))?.path ?? "db/database.js";
      const ok = appliesSchema && appliesSeed;
      if (!ok) {
        problems.push({
          file: dbFile,
          uses: [...schemaFiles, ...seedFiles].slice(0, 3),
          problem: `the database is never set up automatically. On start, if the database file doesn't exist yet, read ${[...schemaFiles, ...seedFiles].join(" and ") || "the schema"} with fs.readFileSync and run them with db.exec(), so "npm install && npm start" works with nothing else (no sqlite3 command line).`,
        });
      }
      add({ id: "dbinit", label: ok ? "DB sets itself up" : "DB is never set up", status: ok ? "pass" : "fail", details: ok ? [] : [`${dbFile} doesn't create/seed the database on first start`] });
    }
  }

  // 8. Demo login: no hard-coded hashes; README states the credentials.
  const auth = AUTH_DEPS.some((d) => d in deps);
  if (auth) {
    const login: string[] = [];
    for (const p of paths.filter((x) => ext(x) === "sql")) {
      if (BCRYPT_HASH.test(artifacts[p])) {
        login.push(`${p} has a hard-coded password hash`);
        problems.push({ file: p, problem: "it contains a hard-coded bcrypt password hash, which won't match the documented password. Remove the user rows with password hashes from SQL; users are created at startup by code that hashes the demo password (bcrypt.hashSync)." });
      }
    }
    const readme = paths.find((p) => /^readme\.md$/i.test(posix.basename(p)) && !p.includes("/"));
    if (readme && !/password/i.test(artifacts[readme])) {
      login.push(`${readme} doesn't state the demo login`);
      problems.push({ file: readme, problem: "state the demo login (username/email and password) that the seed creates, so people can sign in." });
    }
    add({ id: "login", label: login.length ? "demo login broken" : "demo login documented", status: login.length ? "fail" : "pass", details: login, count: login.length });
  }

  // 9. Duplicate files: the same name in two folders (stale copies after a rename or re-plan).
  const byName = new Map<string, string[]>();
  for (const p of paths) {
    const b = posix.basename(p).toLowerCase();
    if (/^(index\.(html?|js|ts)|readme\.md|style\.css|styles\.css|\.gitkeep|main\.js|app\.js|utils\.js)$/.test(b)) continue;
    byName.set(b, [...(byName.get(b) ?? []), p]);
  }
  const dups = [...byName.values()].filter((v) => v.length > 1).map((v) => v.join(" and "));
  if (dups.length) add({ id: "dups", label: `${dups.length} duplicate file name${dups.length === 1 ? "" : "s"}`, status: "warn", details: dups, count: dups.length });

  // 10. Smoke test: npm install + start + request / and one API route.
  const smoke = opts.smoke === undefined ? (process.env.BATON_SMOKE_TEST === "0" ? null : defaultSmoke) : opts.smoke;
  if (smoke && pkg && nodeBackend && !problems.some((p) => p.file === "package.json")) {
    const r = await smoke(artifacts);
    if (r.install === "skipped") add({ id: "install", label: `installs (skipped${r.skippedReason ? `: ${r.skippedReason}` : ""})`, status: "skipped", details: [] });
    else {
      add({ id: "install", label: r.install.ok ? "installs" : "npm install fails", status: r.install.ok ? "pass" : "fail", details: [r.install.detail] });
      if (!r.install.ok) problems.push({ file: "package.json", problem: `npm install fails: ${r.install.detail}` });
    }
    if (r.start) {
      add({ id: "start", label: r.start.ok ? "starts" : "doesn't start", status: r.start.ok ? "pass" : "fail", details: [r.start.detail] });
      if (!r.start.ok) problems.push({ file: r.start.file && artifacts[r.start.file] !== undefined ? r.start.file : "server.js", problem: `the server fails when started: ${r.start.detail}` });
    }
  }

  const ok = !items.some((i) => i.status === "fail");
  return { ok, summary: summarize(items), items, problems: dedupeProblems(problems), fixes };
}

function dedupeProblems(list: FileProblem[]): FileProblem[] {
  const byFile = new Map<string, FileProblem>();
  for (const p of list) {
    const have = byFile.get(p.file);
    if (!have) byFile.set(p.file, { ...p, uses: p.uses ? [...new Set(p.uses)] : undefined });
    else {
      if (!have.problem.includes(p.problem)) have.problem += `\n- ${p.problem}`;
      have.uses = [...new Set([...(have.uses ?? []), ...(p.uses ?? [])])];
      have.create = have.create && p.create;
    }
  }
  return [...byFile.values()].map((p) => (p.problem.includes("\n- ") ? { ...p, problem: `- ${p.problem}` } : p));
}

const ICON: Record<CheckStatus, string> = { pass: "✅", fixed: "✅", fail: "❌", warn: "⚠️", skipped: "⏭" };

export function summarize(items: CheckItem[]): string {
  return items.map((i) => `${ICON[i.status]} ${i.label}${i.status === "fixed" && !/\(fixed\)$/.test(i.label) ? " (fixed)" : ""}`).join(", ");
}

/** Combine the first check with the re-check after repairs: a problem that went away shows as "(fixed)". */
export function mergeChecks(first: ProjectCheck, second: ProjectCheck): ProjectCheck {
  const items = second.items.map((now) => {
    const before = first.items.find((i) => i.id === now.id);
    if (before?.status === "fail" && (now.status === "pass" || now.status === "fixed")) return { ...now, status: "fixed" as const, label: `${before.label} (fixed)`, details: before.details };
    return now;
  });
  return { ok: second.ok, summary: summarize(items), items, problems: second.problems, fixes: [...first.fixes, ...second.fixes] };
}

// ---------------------------------------------------------------------------------------------
// Real smoke test (npm install + start). Generated code runs locally with a minimal environment (no API keys).
// ---------------------------------------------------------------------------------------------

export const defaultSmoke: SmokeRunner = async (artifacts) => {
  const { runSmokeTest } = await import("./smoke.js");
  return runSmokeTest(artifacts);
};
