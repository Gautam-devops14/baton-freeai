// Stage 2: structured task planning (spec §3).
// Planning is isolated from generation (guardrail 4) so the blueprint survives
// even if a later generation call fails or runs out of tokens.

import { chatCompletion, isCancelled, isTransient, ProviderError, stepDeadlineMs } from "../providers/client.js";
import { GENERIC_CLARIFY } from "./gate.js";
import { isBehaviourQuestion, scriptView, selectRelevantFiles } from "./relevance.js";
import type { BatonTask, BatonWorkspace, ChatMessage, ProviderTarget } from "../types.js";
import { safeArtifactPath } from "./paths.js";
import { backoffRounds, countdownSleep, fullJitterDelay } from "./retry.js";
import { isAccountSkipped, splitBusy } from "../providers/memory.js";
import { contextFile, recordContext } from "./context.js";
import { outlineFile } from "./outline.js";
import { estimateTokens } from "../providers/client.js";
import { attachBreakdown, log, logBusySkips, logModelSwaps, traceFor } from "./logging.js";

/** We ask for 2-4 tasks (spec), but accept a 1-task plan rather than failing a small request. */
const PROVIDER_LABELS: Record<string, string> = { groq: "Groq", google: "Gemini", gemini: "Gemini", nvidia: "NVIDIA", openrouter: "OpenRouter", openai: "OpenAI", cerebras: "Cerebras", mistral: "Mistral", cloudflare: "Cloudflare", custom: "Custom" };

export const MIN_TASKS = 2;
/**
 * No real file limit: a plan builds every file it needs. This is only a safety guard against a broken
 * reply listing hundreds of files (which would burn the free quota). Override with BATON_MAX_FILES.
 */
export const maxTasks = (): number => {
  const n = Number(process.env.BATON_MAX_FILES);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 25;
};
export const MIN_ACCEPTED_TASKS = 1;

const PATH_KEYS = ["targetArtifact", "target_artifact", "artifact", "file", "filename", "fileName", "filePath", "file_path", "path", "target"];
const TITLE_KEYS = ["title", "name", "task", "description", "summary", "goal"];

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic)$/i;
const OTHER_BINARY_EXT = /\.(pdf|zip|gz|tgz|rar|7z|tar|exe|dll|so|dylib|bin|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|mov|avi|webm|psd|ai|sketch|docx?|xlsx?|pptx?|jar|class|wasm|sqlite|db)$/i;

/** Binary files can't come out of a text model: images become .svg, anything else is dropped. */
export function textOnlyPath(path: string): string | null {
  if (IMAGE_EXT.test(path)) return path.replace(IMAGE_EXT, ".svg");
  if (OTHER_BINARY_EXT.test(path)) return null;
  return path;
}

const firstString = (o: Record<string, unknown>, keys: string[]) =>
  keys.map((k) => o[k]).find((v): v is string => typeof v === "string" && v.trim() !== "");

const TASK_TYPE_GUIDANCE: Record<BatonWorkspace["taskType"], string> = {
  code:
    'Artifacts are source files with relative paths (e.g. "package.json", "src/auth.js"). Decide "primaryLanguage" and "framework". ' +
    "Build something that actually runs (e.g. HTML/CSS/JS that opens in a browser, or a server that starts), not requirements, " +
    "architecture or API documents, unless the user explicitly asks for documents.",
  document: 'Artifacts are Markdown chapters (e.g. "overview.md", "methodology.md"). Decide "tone" and "audience".',
  analysis:
    'Artifacts are analysis deliverables such as "data/sample.csv", "analysis.py", or "findings.md". Decide "primaryLanguage" and "methodology".',
};

/** Universal Runnable Harness Contract: every code project must start/open with no missing glue files. */
export const HARNESS_CONTRACT = [
  "UNIVERSAL RUNNABLE HARNESS CONTRACT. Before planning files, determine the project's ARCHETYPE (put it in decisions as \"archetype\") " +
    "and include its mandatory host harness files in the plan:",
  "1. CLIENT_WEB (HTML, CSS, vanilla JS, Canvas): index.html that mounts every stylesheet (<link rel=\"stylesheet\">) and every script " +
    "as <script type=\"module\" src=\"...\"> with the exact planned paths.",
  "2. NODE_BACKEND (Express, Fastify, REST APIs): package.json with every dependency and \"scripts\": {\"start\": \"node server.js\"}; " +
    "a root server.js that wires everything and calls app.listen(PORT); .env.example if database URIs or JWT secrets are used.",
  "3. PYTHON_BACKEND_OR_SCRIPT (FastAPI, Flask, CLI, automation): requirements.txt listing every external package; an executable root " +
    "main.py with an if __name__ == \"__main__\": block.",
  "4. DATABASE_DATA (SQL, schemas, migrations): schema.sql (tables and constraints) paired with seed.sql (mock data so queries can be " +
    "tested immediately).",
  "5. ANIMATION_WEB (animated explanations, visualizations of how something works, physics or math simulations, educational " +
    "explainer videos, characters moving through a scene, interactive canvas animations): set \"archetype\": \"ANIMATION_WEB\" and plan " +
    "index.html, styles.css and the scene script(s) your design needs (e.g. animation.js), shaped to what the user asked for. " +
    "Baton adds recorder.js (in-browser WebM export) itself; do not plan it. Choose this by meaning, not keywords " +
    "(\"show how a black hole bends light\" and \"animate five characters walking through a city\" are both ANIMATION_WEB; a static chart " +
    "or a dashboard is not).",
  "RULE: even if the user gives an exact list of files (e.g. \"build these 5 JS files\" or \"build me user and order models\"), ALSO plan " +
    "the archetype's harness files so the project is immediately runnable. Harness files count toward the plan; never skip them to save files.",
].join("\n");

/** Short name of the current project, from its decisions or its first request ("StatOS", "the student marks app"). */
export function projectName(ws: Pick<BatonWorkspace, "metadata" | "conversation" | "userPrompt">): string {
  const named = ["projectName", "name", "title", "appName"].map((k) => ws.metadata?.[k]).find((v) => typeof v === "string" && v.trim());
  if (named) return String(named).trim().slice(0, 40);
  const first = (ws.conversation?.[0] ?? "").split("\n")[0];
  const cleaned = first
    .replace(/^(please\s+)?(can you\s+)?(build|create|make|write|generate|design|develop|code)\s+(me\s+)?(an?\s+|the\s+)?/i, "")
    .replace(/[.!?]+$/, "")
    .trim();
  if (!cleaned) return "the current project";
  return `"${cleaned.length > 40 ? `${cleaned.slice(0, 37).replace(/\s+\S*$/, "")}...` : cleaned}"`;
}
const projectLabel = (ws: BatonWorkspace) => (ws.conversation?.length ? ` (${projectName(ws)})` : "");

export function newProjectQuestion(ws: Pick<BatonWorkspace, "metadata" | "conversation" | "userPrompt">): string {
  return (
    `That sounds like a new, separate project. Start a new project, or add this to ${projectName(ws)}? ` +
    "Click **New chat** to start it fresh, or reply \"add it to this project\" to build it here."
  );
}

/** Decisions that describe the project itself; anything else (e.g. "calculatorIntegration") belonged to one request. */
export const CORE_DECISIONS = ["archetype", "primaryLanguage", "framework", "styling", "projectName", "name", "title", "tone", "audience", "methodology"];
export const coreDecisions = (m: BatonWorkspace["metadata"] = {}) =>
  Object.fromEntries(Object.entries(m).filter(([k]) => CORE_DECISIONS.includes(k)));

/** A follow-up plan that only adds files, including a new page, and never touches the project: a separate product. */
function looksLikeNewProduct(ws: BatonWorkspace, tasks: BatonTask[]): boolean {
  const existing = Object.keys(ws.artifacts);
  if (!existing.length || !tasks.length) return false;
  if (tasks.some((t) => existing.includes(t.targetArtifact) || (t.uses ?? []).some((u) => existing.includes(u)))) return false;
  return tasks.some((t) => /\.html?$/i.test(t.targetArtifact));
}

/** Names a pasted snippet declares (or, failing that, uses). */
export function snippetNames(code: string): string[] {
  const declared = [...code.matchAll(/\b(?:function\s*\*?\s*|def\s+|class\s+|(?:const|let|var)\s+)([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  if (declared.length) return [...new Set(declared)];
  const KEYWORDS = new Set(["return", "if", "else", "for", "while", "function", "const", "let", "var", "true", "false", "null", "undefined", "this", "new", "def", "class", "import", "from", "print", "console", "log", "fix", "this"]);
  return [...new Set([...code.matchAll(/\b([A-Za-z_$][\w$]{2,})\s*\(/g)].map((m) => m[1]).filter((n) => !KEYWORDS.has(n)))];
}

const CODE_SNIPPET = /\bfunction\b[^{]*\{|=>|\bdef\s+\w+\s*\(|\bclass\s+\w+|\b(?:const|let|var)\s+\w+\s*=|```/;
const CODE_FILE = /\.(js|mjs|cjs|jsx|ts|tsx|py|html?|vue|svelte|java|go|rb|php|rs|kt|c|cc|cpp|h)$/i;

/**
 * A pasted code snippet that has nothing to do with the project: none of its names appear in the project's code files.
 * Such messages are answered in chat and never change project files.
 */
export function isStandaloneSnippet(prompt: string, artifacts: Record<string, string>): boolean {
  if (!CODE_SNIPPET.test(prompt)) return false;
  const code = Object.entries(artifacts).filter(([p]) => CODE_FILE.test(p)).map(([, c]) => c).join("\n");
  if (!code) return false;
  const names = snippetNames(prompt);
  if (!names.length) return false;
  return !names.some((n) => new RegExp(`(^|[^\\w$])${n.replace(/\$/g, "\\$")}([^\\w$]|$)`).test(code));
}

export function buildPlannerMessages(ws: BatonWorkspace): ChatMessage[] {
  return [
    {
      role: "system",
      content: [
        "You are the Task Architect for Baton, a multi-model build relay.",
        "FIRST decide what the user wants:",
        '- If the message is a question, asks for information or an opinion, or asks "can you...?" without asking you to actually ' +
          'do it now, do NOT plan any files. Reply with ONLY {"answer": "<your reply>"}. Follow any requested format exactly ' +
          '(e.g. "yes or no only" -> {"answer": "Yes."}). Match the length to the question: short for simple questions, ' +
          'a full, clear explanation (Markdown allowed) when asked to explain code or concepts. ' +
          'For follow-ups you see the project\'s file list with short outlines only. If answering needs the full text of ' +
          'specific project files (e.g. "why is my index.html black?"), reply ONLY {"needFiles": ["index.html"]} and Baton ' +
          'sends them. A general question (e.g. "what is a closure?") needs no files: answer it directly.',
        '- Pasted code: if the user pastes a snippet whose function/identifier names do not appear in the project, it is ' +
          'STANDALONE. Reply {"answer": "..."} with the corrected code in a fenced block and a short explanation. Never ' +
          'merge it into the project files.',
        '- FOLLOW-UPS: first classify the request as "intent": "EDIT_CURRENT" (change or extend THIS project), "NEW_PROJECT" ' +
          '(a different product, e.g. a calculator or a todo app inside a statistics dashboard chat; it must not touch the ' +
          'existing files) or "QUESTION". Reply {"intent": "NEW_PROJECT"} alone for a new project.',
        "- Only if the user asks you to create, build, write, fix or change something, plan files as described below.",
        "When planning, use the FEWEST files that do the job well, but EVERY file the product needs to actually work " +
          "(a simple page can be a single index.html with inline CSS and JS; a full app with a backend also needs its frontend pages). " +
          "Never leave out a part the user asked for. Each task produces exactly ONE artifact. Fewer files means fewer calls and less cost.",
        'For each task, list in "uses" the earlier files it must match (e.g. app.js uses index.html for element ids). ' +
          "Only those are sent to it in full, so keep the list short but complete.",
        TASK_TYPE_GUIDANCE[ws.taskType],
        // Follow-ups already have their archetype and harness: a one-line reminder instead of the full contract (~450 tokens).
        ...(ws.taskType !== "code"
          ? []
          : Object.keys(ws.artifacts).length
            ? [`Keep the project's archetype${ws.metadata?.archetype ? ` (${ws.metadata.archetype})` : ""} and its harness files (entry page/server, manifests) working.`]
            : [HARNESS_CONTRACT]),
        "Every artifact must be a plain-text file (source code, HTML, CSS, JSON, Markdown, CSV, SVG...). " +
          "Never plan binary files such as .png, .jpg, .gif, .ico, .pdf, .zip or fonts: a text model cannot produce them. " +
          "Draw logos, icons and illustrations as SVG (a .svg file or inline <svg> in HTML).",
        "Order tasks so that dependencies come before the artifacts that consume them.",
        "Keep files small enough to write in one reply: split a JavaScript file that would exceed ~400 lines into ES modules " +
          "(e.g. state.js, ui.js, charts.js) instead of one huge script.js.",
        "Respond with ONLY a JSON object, no prose: either {\"answer\": \"...\"} or",
        '{"decisions": {"<key>": "<string value>", ...}, "tasks": [{"title": "<what to build>", "targetArtifact": "<relative path>", "uses": ["<earlier path>"]}]}',
      ].join("\n"),
    },
    { role: "user", content: plannerUserMessage(ws) },
  ];
}

/** Planner input: the request, plus (for follow-ups) the earlier requests and a compact view of the files. */
export const MAX_PLANNER_FILE_CHARS = 16_000;
/** Follow-up planner context: per-file outline size and total outline budget (full file text is never sent to step 0). */
export const PLANNER_OUTLINE_CHARS = 200;
export const PLANNER_OUTLINE_BUDGET = 1_200;

/** Files whose outline goes to the planner (in budget order); the rest are listed by name only. */
function existingFilesForPlanner(ws: BatonWorkspace): { included: string[]; listed: string[] } {
  let budget = PLANNER_OUTLINE_BUDGET;
  const included: string[] = [];
  const listed: string[] = [];
  for (const [path, content] of Object.entries(ws.artifacts)) {
    const size = outlineFile(path, content, PLANNER_OUTLINE_CHARS).length;
    if (size <= budget) {
      included.push(path);
      budget -= size;
    } else listed.push(path);
  }
  return { included, listed };
}

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function plannerUserMessage(ws: BatonWorkspace): string {
  const files = Object.keys(ws.artifacts);
  if (ws.standalone) {
    return [
      `Task type: ${ws.taskType}`,
      "The user pasted code that is NOT part of their current project (none of its names appear in the project files). " +
        'Treat it as standalone: reply ONLY {"answer": "..."} with the corrected code in a fenced block and a one-line explanation. ' +
        "Do not plan files.",
      `## Message\n${ws.userPrompt}`,
    ].join("\n\n");
  }
  if (!ws.conversation?.length && files.length === 0) {
    return `Task type: ${ws.taskType}\nObjective: ${ws.userPrompt}`;
  }
  const { included } = existingFilesForPlanner(ws);
  return [
    `Task type: ${ws.taskType}`,
    `This is a FOLLOW-UP to an existing project${projectLabel(ws)}. Classify the new request first and include "intent":\n` +
      '- EDIT_CURRENT: change or extend this project -> {"intent": "EDIT_CURRENT", "decisions": {...}, "tasks": [...]}\n' +
      '- NEW_PROJECT: a different, unrelated product -> {"intent": "NEW_PROJECT"} (plan nothing, touch no files)\n' +
      '- QUESTION: -> {"intent": "QUESTION", "answer": "..."}, or {"intent": "QUESTION", "needFiles": ["<path>"]} if you must read a file first.',
    `## Earlier requests (oldest first)\n${(ws.conversation ?? []).map((p, i) => `${i + 1}. ${p.slice(0, 200)}`).join("\n")}`,
    `## New request\n${ws.userPrompt}`,
    `## Existing project files (outlines only; full text goes to the build step)\n${files
      .map((f) => {
        const head = `- ${f} (${kb(ws.artifacts[f].length)})`;
        return included.includes(f) ? `${head}\n${outlineFile(f, ws.artifacts[f], PLANNER_OUTLINE_CHARS).replace(/^/gm, "    ")}` : head;
      })
      .join("\n")}`,
    "## Rules for follow-ups\n" +
      "- Plan ONLY the files that must change or be added for the new request (as few as possible, but all that are needed).\n" +
      "- To change an existing file, use its exact existing path and list in \"uses\" the files it must stay consistent with.\n" +
      "- Keep the project's existing language, framework and structure.",
  ].join("\n\n");
}

/**
 * A 1-2 word message ("dashboard"): ask ONE short clarifying question with a tiny, cheap call (no planning, no files).
 * Falls back to a fixed question when no provider answers.
 */
export async function askClarifyingQuestion(ws: BatonWorkspace, targets: ProviderTarget[]): Promise<void> {
  const files = Object.keys(ws.artifacts);
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "The user sent a very short message to Baton, an app builder. Do not build or plan anything. Reply with ONE short " +
        'clarifying question (at most 20 words) offering 2-3 concrete examples, as JSON {"answer": "<question>"}. ' +
        'Example: "dashboard" -> {"answer": "A dashboard for what? e.g. sales, students, fitness"}.' +
        (files.length ? " They already have a project; if the message seems unrelated to it, ask whether to start a new project or add it to theirs." : ""),
    },
    {
      role: "user",
      content: `Message: ${JSON.stringify(ws.userPrompt.slice(0, 80))}` + (files.length ? `\nCurrent project: ${projectName(ws)} (files: ${files.slice(0, 6).join(", ")})` : ""),
    },
  ];
  for (const [i, target] of splitBusy(targets).ready.entries()) {
    try {
      const r = await chatCompletion(target, messages, { jsonMode: true, temperature: 0.3, maxTokens: 120, canPassBaton: i < targets.length - 1, ...traceFor(ws, 0) });
      let text = r.content.trim();
      try {
        text = parsePlan(text).answer ?? text;
      } catch {
        /* plain text */
      }
      ws.answer = text.slice(0, 300);
      log(ws, 0, "plan", { ...target, model: r.model }, "Short message: asked one clarifying question (no planning, no files)", r.usage);
      return;
    } catch (err) {
      if (isCancelled(err)) throw err;
    }
  }
  ws.answer = files.length ? newProjectQuestion(ws) : GENERIC_CLARIFY;
  log(ws, 0, "plan", { provider: "baton", model: "gate" }, "Short message: no provider answered, asked a fixed clarifying question");
}

/** Second, answer-only call: the question plus the full text of the files the planner asked for. */
export function buildFileAnswerMessages(ws: BatonWorkspace, paths: string[], outlines: string[] = []): ChatMessage[] {
  return [
    {
      role: "system",
      content:
        "You answer questions about the user's project. Use the files below. Reply with ONLY a JSON object " +
        '{"answer": "<your reply, Markdown allowed>"}. Do not plan or rewrite files.',
    },
    {
      role: "user",
      content:
        `## Question\n${ws.userPrompt}\n\n${paths
          .map((p) => {
            // Behaviour question about a big single-file app: its scripts in full, the markup/CSS as an outline.
            const view = isBehaviourQuestion(ws.userPrompt) ? scriptView(p, ws.artifacts[p]) : undefined;
            return view ? `=== ${p} (scripts in full, markup outlined) ===\n${view}` : `=== ${p} ===\n${ws.artifacts[p]}`;
          })
          .join("\n")}` +
        (outlines.length ? `\n\n## Other project files (outlines only)\n${outlines.map((p) => `=== ${p} ===\n${outlineFile(p, ws.artifacts[p], 400)}`).join("\n")}` : ""),
    },
  ];
}

/** Pull the first JSON object (or array) out of a reply, tolerating fences or stray prose. */
function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const obj = candidate.indexOf("{");
  const arr = candidate.indexOf("[");
  const [open, close] = arr !== -1 && (obj === -1 || arr < obj) ? ["[", "]"] : ["{", "}"];
  const start = candidate.indexOf(open);
  const end = candidate.lastIndexOf(close);
  if (start === -1 || end <= start) throw new Error("no JSON object in planner reply");
  return JSON.parse(candidate.slice(start, end + 1));
}

export interface ParsedPlan {
  metadata: BatonWorkspace["metadata"];
  tasks: BatonTask[];
  /** Set when the message was a question: the reply, and no tasks. */
  answer?: string;
  /** Question about specific project files: send these to a second, answer-only call. */
  needFiles?: string[];
  /** The follow-up asks for a different project: don't touch the current one. */
  newProject?: boolean;
  /** Follow-up classification from the planner, when it gave one. */
  intent?: "EDIT_CURRENT" | "NEW_PROJECT" | "QUESTION";
  /** Files the planner listed beyond the safety guard (not built). */
  dropped?: string[];
}

export function parsePlan(text: string): ParsedPlan {
  const parsed = extractJson(text) as Record<string, unknown> | unknown[];
  // Models don't always follow the schema exactly: accept a bare array, or tasks under a near-miss key.
  const data = (Array.isArray(parsed) ? { tasks: parsed } : parsed) as Record<string, unknown>;
  const rawTasks = ["tasks", "milestones", "steps", "artifacts", "files", "plan"].map((k) => data[k]).find(Array.isArray);
  const decisions = data.decisions ?? data.architecture ?? data.metadata;

  const metadata: BatonWorkspace["metadata"] = {};
  if (decisions && typeof decisions === "object") {
    for (const [k, v] of Object.entries(decisions as Record<string, unknown>)) {
      if (["string", "number", "boolean"].includes(typeof v)) metadata[k] = v as string | number | boolean;
    }
  }

  // A question gets an answer, not a build.
  const answer = typeof data.answer === "string" ? data.answer.trim() : "";
  if (answer && !(rawTasks && rawTasks.length)) return { metadata: {}, tasks: [], answer };
  const intent = typeof data.intent === "string" ? data.intent.toUpperCase().replace(/[^A-Z]+/g, "_") : undefined;
  if ((data.newProject === true || intent === "NEW_PROJECT") && !(answer && !rawTasks)) return { metadata: {}, tasks: [], newProject: true, intent: "NEW_PROJECT" };
  const need = data.needFiles ?? data.need_files;
  if (Array.isArray(need) && !(rawTasks && rawTasks.length)) {
    return { metadata: {}, tasks: [], needFiles: need.filter((p): p is string => typeof p === "string") };
  }
  if (!rawTasks) throw new Error("planner reply has no tasks array");
  const seen = new Set<string>();
  const tasks: BatonTask[] = [];
  const dropped: string[] = [];
  const limit = maxTasks();
  const declared = intent === "EDIT_CURRENT" || intent === "QUESTION" ? intent : undefined;
  for (const raw of rawTasks) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    const rawPath = firstString(t, PATH_KEYS);
    if (!rawPath) continue;
    const safe = safeArtifactPath(rawPath);
    const path = safe ? textOnlyPath(safe) : null;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    if (tasks.length >= limit) {
      dropped.push(path);
      continue;
    }
    const title = firstString(t, TITLE_KEYS)?.trim() ?? `Write ${path}`;
    const usesRaw = [t.uses, t.dependsOn, t.depends_on, t.dependencies].find(Array.isArray) as unknown[] | undefined;
    const uses = usesRaw
      ?.filter((u): u is string => typeof u === "string")
      .map((u) => safeArtifactPath(u))
      .filter((u): u is string => Boolean(u) && u !== path);
    tasks.push({ id: tasks.length + 1, title, targetArtifact: path, status: "pending", ...(uses?.length ? { uses } : {}) });
  }
  if (tasks.length < MIN_ACCEPTED_TASKS) {
    throw new Error("planner produced no usable tasks (each needs a file path)");
  }
  return { ...(declared ? { intent: declared } : {}),  metadata, tasks, ...(dropped.length ? { dropped } : {}) };
}

const ext = (p: string) => (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? "").toLowerCase();
const FRONT_DIR = /^(public|static|client|frontend|www|web)\//i;
const SECRET_HINT = /\b(jwt|mongo(db)?|postgres(ql)?|mysql|database url|db uri|redis|secret|api key|oauth|supabase|firebase)\b/i;
const NODE_HINT = /\b(express|fastify|koa|hapi|node\.?js|nest\.?js|socket\.io|sqlite3|mongoose|prisma)\b/i;

/**
 * Enforce the harness contract in code too (models forget): add the glue file a project can't run without.
 * Only adds files that are missing from both the plan and the existing project. Returns what was added.
 */
/** Strong local signals for an animation request (the planner's own archetype choice is the main, semantic signal). */
const ANIMATION_INTENT =
  /\b(animat\w*|simulat\w*|explainer|motion graphics?|visuali[sz]e how|visual(ly)? explain\w*|visual explanation|educational (video|animation|clip)|video (that |which )?explain\w*|canvas (animation|scene)|(walk|run|fly|move|drive)s? (through|across|around) (a|the) )/i;

/** Is this a new ANIMATION_WEB project? Follow-ups to existing projects are never converted. */
export function isAnimationProject(ws: Pick<BatonWorkspace, "tasks" | "artifacts" | "metadata"> & { userPrompt?: string }): boolean {
  if (Object.keys(ws.artifacts ?? {}).length) return false;
  if (/animation/i.test(String(ws.metadata?.archetype ?? ""))) return true;
  if (ws.metadata?.archetype && !/^(client_web|web)$/i.test(String(ws.metadata.archetype))) return false; // planner chose a backend/data archetype
  const backend = ws.tasks.some((t) => /\.(py|sql|go|java|rb|php)$|(^|\/)(server|package)\.(js|json|ts)$/i.test(t.targetArtifact));
  return !backend && ANIMATION_INTENT.test(ws.userPrompt ?? "");
}

/**
 * ANIMATION_WEB: the plan stays the model's (index.html, styles.css and scene scripts shaped to the request); Baton only makes
 * sure index.html and styles.css exist and appends recorder.js, a built-in export utility (0 tokens).
 */
function applyAnimationHarness(ws: Pick<BatonWorkspace, "tasks" | "artifacts" | "metadata">): string[] {
  const planned = new Set(ws.tasks.map((t) => t.targetArtifact));
  const kept = ws.tasks.filter((t) => t.targetArtifact !== "recorder.js");
  const missing: string[] = [];
  if (!planned.has("index.html")) missing.push("index.html");
  if (!kept.some((t) => /\.css$/i.test(t.targetArtifact))) missing.push("styles.css");
  const added: BatonTask[] = missing.map((f) => ({
    id: 0,
    title: f === "index.html" ? "Page that hosts the animation canvas, its controls and the scripts" : "Styles for the animation page",
    targetArtifact: f,
    status: "pending",
  }));
  if (!kept.some((t) => /\.js$/i.test(t.targetArtifact))) {
    added.push({ id: 0, title: "The animated scene: timeline, drawing and playback API", targetArtifact: "animation.js", status: "pending" });
    missing.push("animation.js");
  }
  // Scripts first, so index.html is written knowing their names and APIs; styles.css before index.html for its class names.
  const rank = (p: string) => (/\.js$/i.test(p) ? 0 : /\.css$/i.test(p) ? 1 : /\.html?$/i.test(p) ? 2 : 3);
  const ordered = [...kept, ...added]
    .map((t, i) => ({ t, i }))
    .sort((x, y) => rank(x.t.targetArtifact) - rank(y.t.targetArtifact) || x.i - y.i)
    .map((x) => x.t);
  ws.tasks.splice(0, ws.tasks.length, ...ordered, {
    id: 0,
    title: "In-browser WebM video export (built-in utility)",
    targetArtifact: "recorder.js",
    status: "pending",
    template: "animation:recorder.js",
  });
  ws.metadata = { ...ws.metadata, archetype: "ANIMATION_WEB" };
  return planned.has("recorder.js") ? missing : [...missing, "recorder.js"];
}

export function ensureHarness(ws: Pick<BatonWorkspace, "tasks" | "artifacts" | "metadata"> & { userPrompt?: string }): string[] {
  if (isAnimationProject(ws)) {
    const added = applyAnimationHarness(ws);
    ws.tasks.forEach((t, i) => (t.id = i + 1));
    return added;
  }
  const have = new Set([...ws.tasks.map((t) => t.targetArtifact), ...Object.keys(ws.artifacts ?? {})]);
  const all = [...have];
  const decisions = Object.values(ws.metadata ?? {}).join(" ");
  const added: string[] = [];
  const insert = (task: { title: string; targetArtifact: string; uses?: string[] }, at: number) => {
    const t: BatonTask = { id: 0, title: task.title, targetArtifact: task.targetArtifact, status: "pending", ...(task.uses?.length ? { uses: task.uses } : {}) };
    ws.tasks.splice(Math.max(0, Math.min(at, ws.tasks.length)), 0, t);
    have.add(task.targetArtifact);
    added.push(task.targetArtifact);
  };


  const jsFiles = all.filter((p) => ["js", "mjs", "cjs", "ts"].includes(ext(p)) && !FRONT_DIR.test(p));
  const pyFiles = all.filter((p) => ext(p) === "py");
  const sqlFiles = all.filter((p) => ext(p) === "sql");

  // NODE_BACKEND: package.json (start script) + an entry that listens + .env.example for secrets.
  const nodeBackend = jsFiles.length > 0 && (NODE_HINT.test(decisions) || jsFiles.some((p) => /(^|\/)server\./i.test(p)));
  if (nodeBackend) {
    if (!have.has("package.json")) insert({ title: 'package.json with every dependency and "scripts": {"start": "node server.js"}', targetArtifact: "package.json" }, 0);
    if (!have.has("server.js") && !jsFiles.some((p) => /^server\.(mjs|cjs|ts)$/i.test(p))) {
      const deps = jsFiles.filter((p) => have.has(p) && !/\.(test|spec)\./.test(p));
      insert({ title: "server.js: entry bootstrap that wires everything and calls app.listen(PORT)", targetArtifact: "server.js", uses: deps.slice(0, 6) }, ws.tasks.length);
    }
    if (SECRET_HINT.test(decisions) && !have.has(".env.example") && !have.has(".env")) {
      insert({ title: ".env.example with every environment variable (database URI, JWT secret, PORT)", targetArtifact: ".env.example" }, ws.tasks.length);
    }
  }

  // PYTHON_BACKEND_OR_SCRIPT: requirements.txt + a root entry with a __main__ block.
  if (pyFiles.length) {
    if (!have.has("requirements.txt") && !have.has("pyproject.toml")) {
      insert({ title: "requirements.txt listing every external package (a comment line if none)", targetArtifact: "requirements.txt" }, 0);
    }
    if (!have.has("main.py")) {
      insert({ title: 'main.py: root entry point with an if __name__ == "__main__": block that runs the project', targetArtifact: "main.py", uses: pyFiles.slice(0, 6) }, ws.tasks.length);
    }
  }

  // DATABASE_DATA: schema.sql paired with seed.sql.
  if (sqlFiles.length || /\bDATABASE_DATA\b/.test(decisions)) {
    if (!have.has("schema.sql")) insert({ title: "schema.sql: table definitions and constraints", targetArtifact: "schema.sql" }, 0);
    if (!have.has("seed.sql")) insert({ title: "seed.sql: sample mock data so queries can be tested immediately", targetArtifact: "seed.sql", uses: ["schema.sql"] }, ws.tasks.findIndex((t) => t.targetArtifact === "schema.sql") + 1);
  }

  // CLIENT_WEB: styles or browser scripts but no page to open.
  // Browser scripts: anything in public/, static/... and, when this isn't a Node backend or Python app, plain JS files too.
  const browserJs = (p: string) => ["js", "mjs"].includes(ext(p)) && (FRONT_DIR.test(p) || (!nodeBackend && !pyFiles.length && !/(^|\/)(server|db|database|config)\./i.test(p) && !/\.(test|spec)\./.test(p)));
  const hasCss = all.some((p) => ext(p) === "css");
  const front = all.filter((p) => ext(p) === "css" || ((hasCss || FRONT_DIR.test(p)) && browserJs(p)) || (FRONT_DIR.test(p) && ext(p) === "ts"));
  if (front.length && !all.some((p) => ["html", "htm"].includes(ext(p)))) {
    const dir = FRONT_DIR.exec(front[0])?.[0] ?? "";
    const page = `${dir}index.html`;
    const css = front.filter((p) => ext(p) === "css");
    const firstScript = ws.tasks.findIndex((t) => front.includes(t.targetArtifact) && ext(t.targetArtifact) !== "css");
    insert({ title: `${page}: the page that mounts ${front.join(", ")} (stylesheets via <link>, scripts via <script type="module">)`, targetArtifact: page, uses: css }, firstScript < 0 ? ws.tasks.length : firstScript);
    for (const t of ws.tasks) if (front.includes(t.targetArtifact) && ext(t.targetArtifact) !== "css") t.uses = [...new Set([...(t.uses ?? []), page])];
  }

  ws.tasks.forEach((t, i) => (t.id = i + 1));
  return added;
}

/**
 * Plan the workspace. `targets` is tried in order — Gemini is the designated
 * architect; any further targets are a safety net so a single rate limit
 * doesn't kill the whole request before it starts.
 */
export async function planWorkspace(ws: BatonWorkspace, allTargets: ProviderTarget[]): Promise<void> {
  const messages = buildPlannerMessages(ws);
  const { included, listed } = existingFilesForPlanner(ws);
  recordContext(
    ws,
    {
      step: 0,
      kind: "plan",
      manifest: [...included, ...listed],
      // Step 0 never gets full file text: outlines (within the budget) or just the file name.
      files: ws.standalone
        ? []
        : included.map((p) => ({ ...contextFile(ws, p), mode: "outline" as const, tokens: estimateTokens(outlineFile(p, ws.artifacts[p], PLANNER_OUTLINE_CHARS)) })),
    },
    messages,
  );
  const { ready: targets, skipped } = splitBusy(allTargets);
  logBusySkips(ws, 0, skipped);
  // Same hard time limit as a build step, across every planner, retry and wait (0 = no limit).
  const limitMs = stepDeadlineMs();
  const deadlineAt = limitMs > 0 ? Date.now() + limitMs : undefined;
  const fits = (ms: number) => deadlineAt === undefined || Date.now() + ms < deadlineAt;
  let lastError: unknown;
  const attempts: PlanAttempt[] = [];
  const transient = new Set<ProviderTarget>(); // failed with a problem that usually clears within a minute

  /** One pass over the planners in order. True once a plan (or an answer) is in. */
  const round = async (list: ProviderTarget[]): Promise<boolean> => {
    for (const [i, target] of list.entries()) {
      if (!fits(0)) {
        log(ws, 0, "failover", { provider: "baton", model: "planner" }, `planning time limit (${Math.round(limitMs / 1000)}s) reached`);
        attempts.push({ provider: target.provider, kind: "timeout", reason: "planning time limit reached" });
        return false;
      }
      // Kept outside `try` so tokens are still counted when the reply is an unusable plan.
      let result: Awaited<ReturnType<typeof chatCompletion>> | undefined;
      try {
        result = await chatCompletion(target, messages, {
          jsonMode: true,
          temperature: 0.1,
          retryOverloaded: i === list.length - 1, // nobody left to hand off to: worth a short wait
          canPassBaton: i < list.length - 1, // a long tokens/min wait: hand off to the next planner instead
          ...traceFor(ws, 0),
          deadlineAt,
        });
        logModelSwaps(ws, 0, target.provider, result.skippedModels);
        const plan = parsePlan(result.content);
        attachBreakdown(ws, 0, result.model, { understanding: result.usage.totalTokens });
        if (plan.newProject || (Object.keys(ws.artifacts).length && !plan.intent && !plan.answer && !plan.needFiles && looksLikeNewProduct(ws, plan.tasks))) {
          ws.answer = newProjectQuestion(ws);
          log(ws, 0, "plan", { ...target, model: result.model }, "Asked for a different project: left the current project unchanged", result.usage);
          return true;
        }
        if (plan.needFiles) {
          const pick = selectRelevantFiles(ws.userPrompt, ws.artifacts, plan.needFiles.filter((p) => ws.artifacts[p] !== undefined));
          log(ws, 0, "plan", { ...target, model: result.model },
            `Question about the project: sending ${pick.full.join(", ") || "no file"} in full${pick.outline.length ? `, outlines of ${pick.outline.join(", ")}` : ""}`, result.usage);
          const second = await chatCompletion({ ...target, model: result.model, fallbackModels: [] }, buildFileAnswerMessages(ws, pick.full, pick.outline), {
            jsonMode: true,
            temperature: 0.2,
            ...traceFor(ws, 0),
            deadlineAt,
          });
          let text = second.content.trim();
          try {
            const parsed = parsePlan(text);
            if (parsed.answer !== undefined) text = parsed.answer;
          } catch {
            /* plain-text answer */
          }
          ws.answer = text;
          log(ws, 0, "plan", { ...target, model: second.model }, "Answered the question from the project files", second.usage);
          return true;
        }
        if (ws.standalone && plan.tasks.length) {
          ws.answer = "That code isn't part of your current project, so I left the project unchanged. Paste it again with \"fix this\" for a standalone answer, or say \"add it to my project\".";
          log(ws, 0, "plan", { ...target, model: result.model }, "Pasted code is standalone: ignored the planned file changes", result.usage);
          return true;
        }
        if (plan.answer !== undefined) {
          ws.answer = plan.answer;
          log(ws, 0, "plan", { ...target, model: result.model }, "Answered the question directly (no files needed)", result.usage);
          return true;
        }
        ws.metadata = { ...ws.metadata, ...plan.metadata };
        ws.tasks = plan.tasks;
        const harness = ws.taskType === "code" ? ensureHarness(ws) : [];
        ws.emit?.({ type: "plan", tasks: plan.tasks.map((t) => ({ id: t.id, targetArtifact: t.targetArtifact, title: t.title })) });
        log(ws, 0, "plan", { ...target, model: result.model }, `Project decomposed into ${plan.tasks.length} milestone${plan.tasks.length === 1 ? "" : "s"}`, result.usage);
        if (harness.length) {
          log(ws, 0, "plan", { provider: "baton", model: "harness" }, `added missing harness file${harness.length === 1 ? "" : "s"} so the project runs: ${harness.join(", ")}`);
        }
        if (plan.dropped?.length) {
          log(ws, 0, "plan", { provider: "baton", model: "guard" }, `plan listed ${plan.tasks.length + plan.dropped.length} files; safety guard (BATON_MAX_FILES=${maxTasks()}) skipped: ${plan.dropped.join(", ")}. Ask for them in a follow-up.`);
        }
        return true;
      } catch (err) {
        if (isCancelled(err)) throw err; // Stop pressed
        lastError = err;
        if (err instanceof ProviderError) logModelSwaps(ws, 0, target.provider, err.skippedModels);
        // The model answered but its plan was unusable: those tokens were wasted.
        if (result && !(err instanceof ProviderError)) attachBreakdown(ws, 0, result.model, { wasted: result.usage.totalTokens });
        if (err instanceof ProviderError && isTransient(err)) transient.add(target);
        else transient.delete(target);
        const reason = err instanceof ProviderError ? err.reason : `invalid plan (${(err as Error).message})`;
        attempts.push({ provider: target.provider, kind: err instanceof ProviderError ? err.kind : "invalid_plan", reason });
        const next = list[i + 1];
        log(
          ws,
          0,
          "failover",
          {
            ...target,
            model: result?.model ?? (err instanceof ProviderError ? err.model ?? err.skippedModels.at(-1)?.model : undefined) ?? target.model,
          },
          next && err instanceof ProviderError && err.pacingWaitMs !== undefined
            ? `${target.provider} busy for ${Math.ceil(err.pacingWaitMs / 1000)}s → passed to ${PROVIDER_LABELS[next.provider] ?? next.provider}`
            : next ? `${reason}; passing planning to ${next.provider}` : `${reason}; no planners left`,
          result?.usage,
        );
      }
    }
    return false;
  };

  if (await round(targets)) return;

  // Cool-down rounds: the planners failed with problems that usually clear within a minute.
  const rounds = backoffRounds();
  for (let n = 0; n < rounds; n++) {
    const ms = fullJitterDelay(n); // random, so users don't all retry at the same moment
    const retryable = allTargets.filter((t) => (transient.has(t) || !targets.includes(t)) && !isAccountSkipped(t));
    if (!transient.size || !retryable.length || !fits(ms + 1000)) break;
    const order = retryable.map((t) => t.provider).join(" → ");
    log(ws, 0, "failover", { provider: "baton", model: "planner" },
      `all planners are busy or rate limited; backing off ${(ms / 1000).toFixed(1)}s (random, round ${n + 1}/${rounds}), then retrying ${order}`);
    await countdownSleep(ms, ws.signal, (secondsLeft) => ws.emit?.({ type: "wait", step: 0, secondsLeft, label: `retrying ${order}` }));
    if (await round(retryable)) return;
  }

  throw new PlanningError(lastError, attempts, targets.length);
}

export interface PlanAttempt {
  provider: string;
  kind: string;
  reason: string;
}

const PROVIDER_LABEL: Record<string, string> = { google: "Gemini", groq: "Groq", openai: "OpenAI", nvidia: "NVIDIA NIM", openrouter: "OpenRouter", cerebras: "Cerebras", mistral: "Mistral", cloudflare: "Cloudflare", custom: "Custom" };

const HINTS: Record<string, (provider: string) => string> = {
  overloaded: (p) => `${p}'s servers are busy right now; this is usually temporary, so try again in a minute`,
  rate_limit: (p) => `your ${p} free-tier quota is used up for now; wait for it to reset`,
  billing: (p) =>
    p === "OpenAI"
      ? "your OpenAI account has no credit; add a payment method at platform.openai.com/settings/organization/billing"
      : `your ${p} key has no quota or credit left`,
  auth: (p) => `your ${p} key is invalid; check it in Settings`,
  model_unavailable: (p) => `${p} no longer offers the configured models; update the model list in your environment`,
  invalid_plan: (p) => `${p} answered, but its plan wasn't usable; try again or rephrase the request`,
  timeout: (p) => `${p} took too long to answer; try again`,
};

export class PlanningError extends Error {
  constructor(
    readonly cause: unknown,
    readonly attempts: PlanAttempt[] = [],
    readonly providerCount = attempts.length,
  ) {
    const label = (p: string) => PROVIDER_LABEL[p] ?? p;
    const summary = attempts.map((a) => `${a.provider}: ${a.reason}`).join("; ") || String((cause as Error)?.message ?? cause);
    const hints = attempts
      .map((a) => HINTS[a.kind]?.(label(a.provider)))
      .filter((h, i, all): h is string => Boolean(h) && all.indexOf(h) === i);
    const parts = [`Planning failed (${summary}).`];
    if (hints.length) parts.push(`What to do: ${hints.join("; ")}.`);
    if (providerCount < 5) {
      const used = new Set(attempts.map((a) => a.provider));
      const missing = ["groq", "google", "nvidia", "cerebras", "mistral", "openrouter"].filter((p) => !used.has(p)).map(label);
      const names = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} or ${missing[missing.length - 1]}` : missing[0];
      if (missing.length) parts.push(`Tip: adding a ${names} key gives Baton more providers to fall back on.`);
    }
    super(parts.join(" "));
    this.name = "PlanningError";
  }
}
