// Project-level Evaluator: deterministic checks that the built files work together (no model calls),
// plus the orchestrator's repair loop and how a failed check is reported.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProject, fixRange, mergeChecks, type CheckOptions, type RegistryLookup } from "../src/services/projectCheck.js";
import { checkSyntax, stripHeaderLeak } from "../src/services/syntax.js";
import { evaluateArtifact } from "../src/services/evaluator.js";
import { applyFileOps, ensureHarness, explicitFiles, missingExplicitFiles, parsePlan } from "../src/services/planner.js";
import { isDataFile } from "../src/services/relay.js";
import { fileFromStack, pickApiRoute } from "../src/services/smoke.js";
import { buildServer } from "../src/index.js";
import { completion, installFetch } from "./helpers.js";

const REG: Record<string, { versions: string[]; latest: string }> = {
  express: { versions: ["4.18.2", "4.19.2", "5.0.0"], latest: "5.0.0" },
  "better-sqlite3": { versions: ["11.0.0", "11.3.0"], latest: "11.3.0" },
  bcrypt: { versions: ["5.0.0", "5.1.1", "6.0.0"], latest: "6.0.0" },
};
const registry: RegistryLookup = async (n) => REG[n] ?? null;
const OPTS: CheckOptions = { registry, smoke: null };
const item = (c: { items: Array<{ id: string }> }, id: string) => c.items.find((i) => i.id === id) as any;

/** A small NODE_BACKEND + SQLite project that works. Tests break one thing at a time. */
function project(): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "campus", type: "module", scripts: { start: "node server.js" }, dependencies: { express: "^4.19.2", "better-sqlite3": "^11.0.0" } }, null, 2),
    "db/schema.sql": "CREATE TABLE IF NOT EXISTS students (\n  id INTEGER PRIMARY KEY,\n  name TEXT NOT NULL,\n  grade INTEGER\n);\n",
    "db/seed.sql": "INSERT INTO students (name, grade) VALUES ('Ana', 90), ('Ben', 82);\n",
    "db/database.js": [
      'import Database from "better-sqlite3";',
      'import fs from "node:fs";',
      'const fresh = !fs.existsSync("app.db");',
      'const db = new Database("app.db");',
      'if (fresh) {',
      '  db.exec(fs.readFileSync("db/schema.sql", "utf8"));',
      '  db.exec(fs.readFileSync("db/seed.sql", "utf8"));',
      "}",
      "export default db;",
    ].join("\n"),
    "routes/students.js": [
      'import db from "../db/database.js";',
      "export function listStudents() {",
      '  return db.prepare("SELECT id, name, grade FROM students").all();',
      "}",
    ].join("\n"),
    "server.js": [
      'import express from "express";',
      'import { listStudents } from "./routes/students.js";',
      "const app = express();",
      'app.use(express.static("public"));',
      'app.get("/api/students", (req, res) => res.json(listStudents()));',
      "app.listen(process.env.PORT || 3000);",
    ].join("\n"),
    "public/index.html": '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><script type="module" src="app.js"></script></body></html>',
    "public/styles.css": "body { margin: 0; }",
    "public/app.js": 'fetch("/api/students").then((r) => r.json()).then(console.log);',
  };
}

test("a working project passes every check, and the summary reads like '✅ files parse, ✅ imports match exports, ...'", async () => {
  const c = await checkProject(project(), OPTS);
  assert.equal(c.ok, true, c.summary);
  for (const id of ["syntax", "links", "imports", "deps", "db", "queries", "dbinit"]) assert.equal(item(c, id)?.status, "pass", `${id}: ${c.summary}`);
  assert.match(c.summary, /^✅ files parse/);
  assert.match(c.summary, /✅ DB seeds/);
  assert.deepEqual(c.problems, []);
});

test("1. registry: a range with no published version is fixed to the newest in the same major; an unknown package fails", async () => {
  assert.equal(fixRange("^5.3.1", ["5.0.0", "5.1.1", "6.0.0"], "6.0.0"), "^5.1.1");
  assert.equal(fixRange("^9.0.0", ["5.1.1", "6.0.0"], "6.0.0"), "^6.0.0", "no version in that major: use latest");
  const files = project();
  const pkg = JSON.parse(files["package.json"]);
  pkg.dependencies.bcrypt = "^5.3.1";
  pkg.dependencies["express-validatorz"] = "^1.0.0";
  files["package.json"] = JSON.stringify(pkg);
  const c = await checkProject(files, OPTS);
  assert.equal(JSON.parse(files["package.json"]).dependencies.bcrypt, "^5.1.1", "auto-fixed in place");
  assert.ok(c.fixes.some((f) => /bcrypt/.test(f)), c.fixes.join("; "));
  assert.equal(item(c, "deps").status, "fail");
  assert.ok(c.problems.some((p) => p.file === "package.json" && /express-validatorz/.test(p.problem)));
});

test("1b. registry: a package the code requires but package.json forgot is added at ^latest; registry down = skipped, not failed", async () => {
  const files = project();
  files["routes/students.js"] = 'import cors from "cors";\n' + files["routes/students.js"];
  const c = await checkProject(files, { registry: async (n) => (n === "cors" ? { versions: ["2.8.5"], latest: "2.8.5" } : REG[n] ?? null), smoke: null });
  assert.equal(JSON.parse(files["package.json"]).dependencies.cors, "^2.8.5");
  const down = await checkProject(project(), { registry: async () => undefined, smoke: null });
  assert.equal(item(down, "deps").status, "skipped");
  assert.equal(down.ok, true);
});

test("2. leaked first lines (the file's path, '// File: x', a stray ```js) are stripped; real code and shebangs are kept", async () => {
  assert.equal(stripHeaderLeak("server.js", "server.js\nconst a = 1;\n"), "const a = 1;\n");
  assert.equal(stripHeaderLeak("routes/a.js", "// File: routes/a.js\nconst a = 1;"), "const a = 1;");
  assert.equal(stripHeaderLeak("a.js", "```js\nconst a = 1;"), "const a = 1;");
  assert.equal(stripHeaderLeak("cli.js", "#!/usr/bin/env node\ncli.js\nrun();"), "#!/usr/bin/env node\nrun();");
  assert.equal(stripHeaderLeak("a.js", "const server = 1;"), "const server = 1;");
  assert.equal(stripHeaderLeak("README.md", "```bash\nnpm start\n```"), "```bash\nnpm start\n```", "fences are content in Markdown");
  const files = project();
  files["server.js"] = "server.js\n" + files["server.js"];
  const c = await checkProject(files, OPTS);
  assert.ok(!files["server.js"].startsWith("server.js"));
  assert.ok(c.fixes.some((f) => /header/.test(f)));
  assert.equal(c.ok, true);
});

test("3. real parse: acorn catches 'missing ) after argument list', JSON.parse checks .json, inline <script> in HTML is parsed", () => {
  assert.match(checkSyntax("a.js", 'app.get("/x", (req, res) => {\n  res.send("hi");\n};\n')!, /JavaScript syntax error: .* at line 3/);
  assert.equal(checkSyntax("a.js", "const ok = (1 + 2);\n"), undefined);
  assert.equal(checkSyntax("a.cjs", "module.exports = { a: 1 };"), undefined);
  assert.match(checkSyntax("package.json", '{"name": "x",}')!, /invalid JSON/);
  assert.match(checkSyntax("index.html", "<p>hi</p>\n<script>\nconst x = ;\n</script>")!, /inline <script> \(page line 3\)/);
  assert.equal(checkSyntax("index.html", '<script type="text/babel">const x = <div/>;</script>'), undefined, "non-JS script types are left alone");
});

test("3b. a broken write is never saved: evaluateArtifact rejects it, also for an edit that broke the file", () => {
  const before = "function total(a, b) {\n  return a + b;\n}\n";
  const spliced = before.replace("return a + b;\n}", "return a + b;\n"); // an edit block that dropped the closing brace
  assert.equal(evaluateArtifact("calc.js", before), undefined);
  assert.match(evaluateArtifact("calc.js", spliced) ?? "", /syntax error/i);
});

test("3c. orchestrate: a model that keeps sending broken JS does not leave a broken file in the project", async () => {
  installFetch(({ url, body }) => {
    if (url.endsWith("/models")) return new Response('{"data":[]}');
    if (body.messages?.[0]?.content?.includes("Task Architect")) return completion(JSON.stringify({ tasks: [{ title: "Logic", targetArtifact: "calc.js" }] }));
    return completion("```js\nfunction total(a, b {\n  return a + b;\n}\n```");
  });
  const out = (await buildServer().inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "Build calc.js with a total function", keys: { groqApiKey: "g" } } })).json();
  assert.notEqual(out.status, "success");
  assert.equal(out.artifacts["calc.js"], undefined, "rejected, not saved");
});

test("4. SQL: a cut-off seed.sql fails the parse; a seed that doesn't fit the schema fails in in-memory SQLite", async () => {
  const cut = project();
  cut["db/seed.sql"] = "INSERT INTO students (name, grade) VALUES ('Ana', 90), ('Be";
  const c1 = await checkProject(cut, OPTS);
  assert.equal(item(c1, "syntax").status, "fail");
  assert.ok(c1.problems.some((p) => p.file === "db/seed.sql" && /cut off/.test(p.problem)));

  const bad = project();
  bad["db/seed.sql"] = "INSERT INTO students (name, grade, email) VALUES ('Ana', 90, 'a@x.io');\n";
  const c2 = await checkProject(bad, OPTS);
  assert.equal(item(c2, "db").status, "fail");
  assert.ok(c2.problems.some((p) => p.file === "db/seed.sql" && /email/.test(p.problem)), JSON.stringify(c2.problems));
  assert.match(c2.summary, /❌ DB doesn't seed/);
});

test("4b. big data files get 3x the step time limit", () => {
  assert.equal(isDataFile("db/seed.sql"), true);
  assert.equal(isDataFile("data/students.csv"), true);
  assert.equal(isDataFile("fixtures/users.json"), true);
  assert.equal(isDataFile("db/schema.sql"), false);
  assert.equal(isDataFile("package.json"), false);
});

test("5. auth: a hard-coded bcrypt hash in SQL fails; a README without the demo login fails", async () => {
  const files = project();
  const pkg = JSON.parse(files["package.json"]);
  pkg.dependencies.bcrypt = "^5.1.1";
  files["package.json"] = JSON.stringify(pkg);
  files["db/schema.sql"] += "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password_hash TEXT);\n";
  files["db/seed.sql"] += `INSERT INTO users (email, password_hash) VALUES ('admin@campus.edu', '$2b$10$${"a".repeat(53)}');\n`;
  files["README.md"] = "# CampusHub\n\nRun npm install && npm start.\n";
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "login").status, "fail");
  assert.ok(c.problems.some((p) => p.file === "db/seed.sql" && /hard-coded bcrypt/.test(p.problem)));
  assert.ok(c.problems.some((p) => p.file === "README.md" && /demo login/.test(p.problem)));
});

test("5b. planner rules: no hard-coded hashes, DB created and seeded at runtime, README states the demo login", async () => {
  const { HARNESS_CONTRACT } = await import("../src/services/planner.js");
  assert.match(HARNESS_CONTRACT, /NEVER hard-code password hashes/);
  assert.match(HARNESS_CONTRACT, /README must state the demo/);
  assert.match(HARNESS_CONTRACT, /db\/database\.js/);
});

test("6. import/export map: a route using db.prepare on a module that exports { db, transaction, close } goes back with the export signature", async () => {
  const files = project();
  files["db/database.js"] = files["db/database.js"].replace("export default db;", "function transaction(fn) { return db.transaction(fn); }\nfunction close() { db.close(); }\nexport { db, transaction, close };");
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "imports").status, "fail");
  const p = c.problems.find((x) => x.file === "routes/students.js")!;
  assert.ok(p, JSON.stringify(c.problems));
  assert.deepEqual(p.uses, ["db/database.js"]);
  assert.match(p.problem, /db\/database\.js exports/);
  assert.match(p.problem, /transaction/);
});

test("6b. CommonJS: require('./db') then db.prepare, when db.js does module.exports = { db }", async () => {
  const files: Record<string, string> = {
    "db.js": "const Database = require('better-sqlite3');\nconst db = new Database(':memory:');\nmodule.exports = { db };\n",
    "routes.js": "const db = require('./db');\nmodule.exports = () => db.prepare('SELECT 1').get();\n",
  };
  const c = await checkProject(files, OPTS);
  assert.ok(c.problems.some((p) => p.file === "routes.js" && /exports/.test(p.problem)), JSON.stringify(c.problems));
});

test("7. queries are checked against the schema: a missing column is reported with file and line", async () => {
  const files = project();
  files["routes/students.js"] = files["routes/students.js"].replace("SELECT id, name, grade FROM students", "SELECT id, name, email FROM students");
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "queries").status, "fail");
  const p = c.problems.find((x) => x.file === "routes/students.js")!;
  assert.match(p.problem, /^line 3: .*email/);
  const t = project();
  t["routes/students.js"] = t["routes/students.js"].replace("FROM students", "FROM pupils");
  assert.ok((await checkProject(t, OPTS)).problems.some((x) => /no such table: pupils/.test(x.problem)));
});

test("8. explicit file list: files the user named but the plan left out are found (library names like chart.js are not files)", () => {
  assert.deepEqual(explicitFiles("Build server.js, routes/students.js and public/index.html using Chart.js and node.js"), ["server.js", "routes/students.js", "public/index.html"]);
  const ws = { tasks: [{ id: 1, title: "", targetArtifact: "server.js", status: "pending" as const }, { id: 2, title: "", targetArtifact: "src/routes/students.js", status: "pending" as const }], artifacts: {} };
  assert.deepEqual(missingExplicitFiles("Build server.js, routes/students.js, db/seed.sql and README.md", ws), ["db/seed.sql", "README.md"]);
  assert.deepEqual(missingExplicitFiles("delete old.js and add new.js", ws, ["old.js"]), ["new.js"]);
});

test("8b. every local src/href in HTML must exist: a missing script becomes a 'create' repair using the page", async () => {
  const files = project();
  files["public/index.html"] = files["public/index.html"].replace("</body>", '<script src="charts.js"></script><a href="about.html">About</a></body>');
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "links").status, "fail");
  const p = c.problems.find((x) => x.file === "public/charts.js")!;
  assert.ok(p, JSON.stringify(c.problems));
  assert.equal(p.create, true);
  assert.deepEqual(p.uses, ["public/index.html"]);
  assert.ok(c.problems.some((x) => x.file === "public/about.html"));
});

test("9. plans can rename and delete: Baton moves files (no new copy), drops deleted ones, and keeps a plan with only file ops", () => {
  const plan = parsePlan(JSON.stringify({ intent: "EDIT_CURRENT", rename: [{ from: "js/app.js", to: "src/app.js" }], delete: ["old.css"] }));
  assert.deepEqual(plan.tasks, []);
  assert.deepEqual(plan.renames, [{ from: "js/app.js", to: "src/app.js" }]);
  assert.deepEqual(plan.deletes, ["old.css"]);
  const ws = {
    artifacts: { "js/app.js": "x", "old.css": "y", "index.html": "<script src=js/app.js></script>" } as Record<string, string>,
    artifactOrigins: { "js/app.js": { provider: "groq", model: "m", runId: "r", step: 1 } } as any,
    tasks: [{ id: 1, title: "point the page at src/app.js", targetArtifact: "index.html", status: "pending" as const, uses: ["js/app.js"] }],
  };
  const notes = applyFileOps(ws, plan);
  assert.deepEqual(Object.keys(ws.artifacts).sort(), ["index.html", "src/app.js"]);
  assert.equal(ws.artifactOrigins["src/app.js"].provider, "groq");
  assert.deepEqual(ws.tasks[0].uses, ["src/app.js"]);
  assert.deepEqual(notes, ["renamed js/app.js → src/app.js", "deleted old.css"]);
});

test("9b. the same file name in two folders is flagged (stale copy after a rename)", async () => {
  const files = project();
  files["students.js"] = files["routes/students.js"].replace("../db/database.js", "./db/database.js");
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "dups").status, "warn");
  assert.match(item(c, "dups").details[0], /routes\/students\.js and students\.js|students\.js and routes\/students\.js/);
});

test("10. harness contract: a SQLite backend whose code never creates or seeds the DB fails; the planner adds db/database.js", async () => {
  const files = project();
  files["db/database.js"] = 'import Database from "better-sqlite3";\nconst db = new Database("app.db");\nexport default db;\n';
  const c = await checkProject(files, OPTS);
  assert.equal(item(c, "dbinit").status, "fail");
  assert.ok(c.problems.some((p) => p.file === "db/database.js" && /schema/.test(p.problem)), JSON.stringify(c.problems));

  const ws = { tasks: ["db/schema.sql", "server.js", "routes/students.js"].map((p, i) => ({ id: i + 1, title: p, targetArtifact: p, status: "pending" as const })), artifacts: {}, metadata: { framework: "Express", database: "SQLite" } };
  const added = ensureHarness(ws);
  assert.ok(added.includes("db/seed.sql"), "seed next to the schema, not at the root");
  assert.ok(added.includes("db/database.js"));
  assert.deepEqual(ws.tasks.find((t) => t.targetArtifact === "db/database.js")!.uses, ["db/schema.sql", "db/seed.sql"]);
});

test("11. smoke test result: install/start items; a crash points the repair at the file in the stack trace", async () => {
  const ok = await checkProject(project(), { registry, smoke: async () => ({ install: { ok: true, detail: "npm install ok" }, start: { ok: true, detail: "GET / → 200, GET /api/students → 200" } }) });
  assert.match(ok.summary, /✅ installs, ✅ starts/);
  const crash = await checkProject(project(), { registry, smoke: async () => ({ install: { ok: true, detail: "ok" }, start: { ok: false, detail: "it exited: TypeError: db.prepare is not a function", file: "routes/students.js" } }) });
  assert.equal(crash.ok, false);
  assert.ok(crash.problems.some((p) => p.file === "routes/students.js" && /fails when started/.test(p.problem)));
  const skipped = await checkProject(project(), { registry, smoke: async () => ({ install: "skipped", skippedReason: "no network for npm" }) });
  assert.equal(item(skipped, "install").status, "skipped");
  assert.equal(skipped.ok, true);
  assert.equal(fileFromStack("at list (/tmp/baton-smoke-1/routes/students.js:5:12)", "/tmp/baton-smoke-1", ["routes/students.js"]), "routes/students.js");
  assert.equal(pickApiRoute(project()), "/api/students");
});

test("mergeChecks: a check that failed and passes after repair shows as '(fixed)'", async () => {
  const files = project();
  files["routes/students.js"] = files["routes/students.js"].replace("grade FROM", "email FROM");
  const first = await checkProject(files, OPTS);
  const second = await checkProject(project(), OPTS);
  const m = mergeChecks(first, second);
  assert.equal(m.ok, true);
  assert.match(m.summary, /✅ 1 query doesn't match the schema \(fixed\)/);
});

// ---------- Orchestrator: check after the build, repair re-ask, honest status ----------

const PLAN = JSON.stringify({ tasks: [{ title: "Math helpers", targetArtifact: "lib.js" }, { title: "Entry that prints a sum", targetArtifact: "main.js", uses: ["lib.js"] }] });
const LIB = "export function add(a, b) {\n  return a + b;\n}\n";
const BAD_MAIN = 'import { sum } from "./lib.js";\nconsole.log(sum(1, 2));\n';
const GOOD_MAIN = 'import { add } from "./lib.js";\nconsole.log(add(1, 2));\n';

function fakeModels(fixes: boolean) {
  const seen: string[] = [];
  installFetch(({ url, body }) => {
    if (url.endsWith("/models")) return new Response('{"data":[]}');
    if (body.messages?.[0]?.content?.includes("Task Architect")) return completion(PLAN);
    const user: string = body.messages[1].content;
    if (/Fix main\.js: /.test(user)) {
      seen.push("repair");
      assert.match(user, /lib\.js exports/, "the repair prompt carries the target's export signature");
      return completion("```js\n" + (fixes ? GOOD_MAIN : BAD_MAIN) + "```");
    }
    if (user.includes("contents of `lib.js`")) return completion("```js\n" + LIB + "```");
    return completion("```js\n" + BAD_MAIN + "```");
  });
  return seen;
}

async function run() {
  const saved = { ...process.env };
  Object.assign(process.env, { BATON_PROJECT_CHECK: "1", BATON_SMOKE_TEST: "0", BATON_REGISTRY_CHECK: "0" });
  try {
    return (await buildServer().inject({ method: "POST", url: "/api/orchestrate", payload: { userPrompt: "Build lib.js and main.js that prints a sum", keys: { groqApiKey: "g" } } })).json();
  } finally {
    for (const k of ["BATON_PROJECT_CHECK", "BATON_SMOKE_TEST", "BATON_REGISTRY_CHECK"]) process.env[k] = saved[k];
  }
}

test("orchestrate: an import mismatch is sent back to the model with the export signature, re-checked, and shown as fixed", async () => {
  const seen = fakeModels(true);
  const out = await run();
  assert.deepEqual(seen, ["repair"]);
  assert.equal(out.status, "success");
  assert.equal(out.artifacts["main.js"], GOOD_MAIN);
  assert.equal(out.check.ok, true);
  assert.match(out.check.summary, /✅ 1 import mismatch \(fixed\)/);
  assert.equal(out.summary.totalTasks, 2, "repair steps don't change the planned file count");
  assert.ok(out.executionLogs.some((l: any) => l.model === "project-check" && /Project check after repairs/.test(l.message)));
});

test("orchestrate: when the repair doesn't fix it, the run is 'partial' with the check summary, never plain success", async () => {
  fakeModels(false);
  const out = await run();
  assert.equal(out.status, "partial");
  assert.equal(out.check.ok, false);
  assert.match(out.message, /^All 2 files built, but the project check found problems: .*❌ 1 import mismatch/);
  const hist = (await buildServer().inject({ method: "GET", url: `/api/history/${out.historyId}` })).json();
  assert.equal(hist.check.ok, false, "the check is saved with the run");
});
