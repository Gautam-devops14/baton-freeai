// Wires the four pipeline stages together (spec §3).

import { userReason } from "../providers/client.js";
import { randomBytes } from "node:crypto";
import { geminiTarget } from "../providers/gemini.js";
import { groqTarget } from "../providers/groq.js";
import { nvidiaTarget } from "../providers/nvidia.js";
import { openaiTarget } from "../providers/openai.js";
import { openrouterTarget } from "../providers/openrouter.js";
import { cerebrasTarget, cloudflareTarget, customTarget, mistralTarget } from "../providers/extra.js";
import type {
  BatonWorkspace,
  GatedResponse,
  OrchestrateRequest,
  OrchestrateResponse,
  ProviderTarget,
  TaskType,
} from "../types.js";
import { clarify, gate, isShortUnclear, stripGreeting } from "./gate.js";
import { isCancelled } from "../providers/client.js";
import { originsFromLogs } from "./context.js";
import { CLIENT_RUN_ID_RE, progressEmitter } from "./progress.js";
import { log, sumBreakdown, sumUsage } from "./logging.js";
import { askClarifyingQuestion, coreDecisions, isStandaloneSnippet, planWorkspace } from "./planner.js";
import { linkedToProject } from "./relevance.js";
import { runRelay } from "./relay.js";
import { checkProject, mergeChecks, type FileProblem, type ProjectCheck } from "./projectCheck.js";
import type { HistoryRecord, HistoryStore } from "./history.js";
import type { WorkspaceStore } from "./storage.js";

/** Provider names as the user sees them. */
const PROVIDER_LABELS: Record<string, string> = { groq: "Groq", google: "Gemini", nvidia: "NVIDIA", openrouter: "OpenRouter", openai: "OpenAI", cerebras: "Cerebras", mistral: "Mistral", cloudflare: "Cloudflare", custom: "Custom" };

/** continueFrom names a run that doesn't exist or has no files to build on. */
export class FollowUpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FollowUpError";
  }
}

export class MissingKeysError extends Error {
  constructor(message?: string) {
    super(message ?? "Provide at least one API key: keys.groqApiKey, keys.geminiApiKey, keys.nvidiaApiKey, keys.openrouterApiKey, keys.cerebrasApiKey, keys.mistralApiKey, keys.cloudflareApiKey, keys.customApiKey or keys.openaiApiKey (BYOK).");
    this.name = "MissingKeysError";
  }
}

/** The id doubles as the download token, so it must not be guessable. */
export function newWorkspaceId(now = Date.now()): string {
  return `ws_${now}_${randomBytes(8).toString("hex")}`;
}

/**
 * Build each provider target ONCE per request and share it between planner and
 * relay, so a model Google reports as retired during planning is skipped
 * straight away for every artifact instead of costing an extra 404 each time.
 */
export function buildTargets(
  keys: OrchestrateRequest["keys"],
  taskType: TaskType,
  /** Per-request order from the UI. Providers not listed are not used. Overrides BATON_*_ORDER. */
  order?: string[],
): { planner: ProviderTarget[]; relay: ProviderTarget[] } {
  const gemini = keys.geminiApiKey ? geminiTarget(keys.geminiApiKey) : undefined;
  const groq = keys.groqApiKey ? groqTarget(keys.groqApiKey, taskType) : undefined;
  const nvidia = keys.nvidiaApiKey ? nvidiaTarget(keys.nvidiaApiKey, taskType) : undefined;
  const openai = keys.openaiApiKey ? openaiTarget(keys.openaiApiKey) : undefined;
  const openrouter = keys.openrouterApiKey ? openrouterTarget(keys.openrouterApiKey, taskType) : undefined;
  // NVIDIA plans with Ultra (quality) but builds code files with Lightning first (no 12s stalls).
  const nvidiaPlan = keys.nvidiaApiKey ? nvidiaTarget(keys.nvidiaApiKey, taskType, "plan") : undefined;
  const cerebras = keys.cerebrasApiKey ? cerebrasTarget(keys.cerebrasApiKey, taskType) : undefined;
  const mistral = keys.mistralApiKey ? mistralTarget(keys.mistralApiKey, taskType) : undefined;
  const cloudflare = keys.cloudflareApiKey ? cloudflareTarget(keys.cloudflareApiKey, taskType) : undefined;
  const custom = keys.customApiKey ? customTarget(keys.customApiKey) : undefined;
  const byName: Record<string, ProviderTarget | undefined> = { nvidia, groq, google: gemini, cerebras, mistral, cloudflare, openrouter, custom, openai };
  const ordered = (order: string[], role: "plan" | "build") =>
    order.map((name) => (name === "nvidia" && role === "plan" ? nvidiaPlan : byName[name])).filter((x): x is ProviderTarget => Boolean(x));
  if (order) {
    const chosen = normalizeOrder(order);
    return { planner: ordered(chosen, "plan"), relay: ordered(chosen, "build") };
  }
  return { planner: ordered(providerOrder("planner"), "plan"), relay: ordered(providerOrder("relay"), "build") };
}

/** Lowercase, accept "gemini" for "google", drop unknown names and duplicates. */
export function normalizeOrder(order: string[]): string[] {
  return [...new Set(order.map((s) => String(s).trim().toLowerCase().replace(/^gemini$/, "google")).filter((s) => KNOWN_PROVIDERS.includes(s)))];
}

/**
 * Default waterfall: NVIDIA, Groq, Gemini (often overloaded), Cerebras, Mistral, Cloudflare, OpenRouter
 * (free, ~50 requests/day), your custom endpoint, then paid OpenAI last.
 */
export const DEFAULT_PROVIDER_ORDER = ["nvidia", "groq", "google", "cerebras", "mistral", "cloudflare", "openrouter", "custom", "openai"];
const KNOWN_PROVIDERS = DEFAULT_PROVIDER_ORDER;

/**
 * Provider order from BATON_PROVIDER_ORDER (both stages) or BATON_PLANNER_ORDER /
 * BATON_RELAY_ORDER, e.g. "groq,nvidia,google,openai". "gemini" is accepted for
 * "google". Providers left out are appended in default order so a key is never ignored.
 */
export function providerOrder(stage: "planner" | "relay"): string[] {
  const raw = (stage === "planner" ? process.env.BATON_PLANNER_ORDER : process.env.BATON_RELAY_ORDER) ?? process.env.BATON_PROVIDER_ORDER;
  const named = (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^gemini$/, "google"))
    .filter((s) => KNOWN_PROVIDERS.includes(s));
  // Providers left out go in default order; paid OpenAI stays last unless it was named.
  const rest = DEFAULT_PROVIDER_ORDER.filter((p) => !named.includes(p));
  const paidLast = named.includes("openai") && named[named.length - 1] === "openai" ? [...named.slice(0, -1), ...rest, "openai"] : [...named, ...rest];
  return [...new Set(paidLast)];
}

/** Errors raised by orchestrate carry the history record id and any relay log so far. */
export interface OrchestrationErrorInfo {
  historyId?: string;
  executionLogs?: BatonWorkspace["executionLogs"];
}

export interface OrchestrateOptions {
  /** Aborted when the user presses Stop or the browser disconnects. */
  signal?: AbortSignal;
}

export async function orchestrate(
  req: OrchestrateRequest,
  store: WorkspaceStore,
  history?: HistoryStore,
  options: OrchestrateOptions = {},
): Promise<OrchestrateResponse | GatedResponse> {
  const startedAt = Date.now();
  const taskType = req.taskType ?? "code";
  const keys = {
    groqApiKey: req.keys?.groqApiKey?.trim() || undefined,
    geminiApiKey: req.keys?.geminiApiKey?.trim() || undefined,
    openaiApiKey: req.keys?.openaiApiKey?.trim() || undefined,
    nvidiaApiKey: req.keys?.nvidiaApiKey?.trim() || undefined,
    openrouterApiKey: req.keys?.openrouterApiKey?.trim() || undefined,
    cerebrasApiKey: req.keys?.cerebrasApiKey?.trim() || undefined,
    mistralApiKey: req.keys?.mistralApiKey?.trim() || undefined,
    cloudflareApiKey: req.keys?.cloudflareApiKey?.trim() || undefined,
    customApiKey: req.keys?.customApiKey?.trim() || undefined,
  };
  const keyed = [
    keys.groqApiKey && "groq",
    keys.geminiApiKey && "google",
    keys.nvidiaApiKey && "nvidia",
    keys.cerebrasApiKey && "cerebras",
    keys.mistralApiKey && "mistral",
    keys.cloudflareApiKey && "cloudflare",
    keys.openrouterApiKey && "openrouter",
    keys.customApiKey && "custom",
    keys.openaiApiKey && "openai",
  ].filter((p): p is string => Boolean(p));
  // A provider order from the UI also switches providers off: only listed ones are used.
  const order = req.providerOrder ? normalizeOrder(req.providerOrder) : undefined;
  const providers = order ? order.filter((p) => keyed.includes(p)) : keyed;
  const effectiveOrder = (order ?? providerOrder("relay")).filter((p) => keyed.includes(p));

  // Live progress for the browser (optional), and the chat thread this run belongs to.
  const emit = req.clientRunId && CLIENT_RUN_ID_RE.test(req.clientRunId) ? progressEmitter(req.clientRunId) : undefined;
  let chatId: string | undefined = req.chatId;

  /** Persist this prompt and its outcome. History must never break a run, so failures are swallowed. */
  const record = async (
    r: Pick<HistoryRecord, "id" | "status"> & Partial<HistoryRecord>,
  ): Promise<string | undefined> => {
    if (!history) return undefined;
    try {
      await history.add({
        createdAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        userPrompt: req.userPrompt.trim(),
        taskType,
        providers,
        executionLogs: [],
        artifacts: {},
        providerOrder: effectiveOrder,
        ...r,
        chatId: r.chatId ?? chatId ?? r.id,
      });
      return r.id;
    } catch {
      return undefined;
    }
  };
  const runId = () => `run_${Date.now()}_${randomBytes(6).toString("hex")}`;

  // Stage 1 — zero-token gate, before any state or network.
  // A 1-2 word message that names nothing to build ("statos") is answered with a question, not a planned project.
  const unclear = req.resumeFrom || req.continueFrom ? undefined : clarify(req.userPrompt);
  const gated: GatedResponse | null = req.resumeFrom
    ? null
    : gate(req.userPrompt, { providers: keyed }) ?? (unclear ? { status: "gated", kind: "clarify", match: req.userPrompt.trim(), response: unclear } : null);
  if (gated) {
    const historyId = await record({ id: runId(), status: "gated", message: gated.response });
    emit?.({ type: "done", status: "gated", historyId, message: gated.response });
    return { ...gated, historyId };
  }

  if (providers.length === 0) {
    const err = new MissingKeysError(
      keyed.length ? "Every provider that has a key is switched off in the provider order. Turn at least one on." : undefined,
    );
    const historyId = await record({ id: runId(), status: "error", message: err.message });
    Object.assign(err, { historyId });
    emit?.({ type: "done", status: "error", historyId, message: err.message });
    throw err;
  }

  // Follow-up: start from the earlier run's files, decisions and request chain.
  // Resume: same, but also reuse its plan and build only the files it didn't finish.
  let parent: HistoryRecord | undefined;
  const fromId = req.resumeFrom ?? req.continueFrom;
  if (fromId) {
    parent = history ? await history.get(fromId) : undefined;
    const unfinished = parent?.plan?.tasks?.filter((t) => t.status !== "completed") ?? [];
    const problem = !parent
      ? `The run you are ${req.resumeFrom ? "resuming" : "continuing"} was not found in history (it may have been deleted).`
      : req.resumeFrom
        ? !parent.plan?.tasks?.length
          ? "That run has no plan to resume (it stopped before planning). Send the request again instead."
          : !unfinished.length
            ? "Every file of that run is already built: nothing to resume."
            : undefined
        : Object.keys(parent.artifacts).length === 0
          ? "The run you are continuing has no files to build on. Start a new project instead."
          : undefined;
    if (problem) {
      const err = new FollowUpError(problem);
      const historyId = await record({ id: runId(), status: "error", message: problem, parentId: fromId });
      Object.assign(err, { historyId });
      emit?.({ type: "done", status: "error", historyId, message: problem });
      throw err;
    }
    chatId = parent!.chatId ?? parent!.id; // a follow-up always lives in its parent's chat
  }

  const resuming = Boolean(req.resumeFrom && parent);
  const ws: BatonWorkspace = {
    workspaceId: newWorkspaceId(),
    // Models get the request without a leading greeting; a resume keeps the original request.
    userPrompt: resuming ? (parent!.goal ?? parent!.userPrompt) : stripGreeting(req.userPrompt.trim()),
    taskType: parent && (!req.taskType || resuming) ? parent.taskType : taskType,
    // A resume keeps every decision; a follow-up keeps only what describes the project (archetype, language...),
    // never one-off decisions from an earlier, unrelated request.
    metadata: resuming ? { ...(parent!.plan?.metadata ?? {}) } : coreDecisions(parent?.plan?.metadata),
    tasks: resuming
      ? parent!.plan!.tasks.map((t) => (t.status === "completed" ? { ...t } : { ...t, status: "pending" as const, assignedProvider: undefined, assignedModel: undefined }))
      : [],
    artifacts: { ...(parent?.artifacts ?? {}) },
    executionLogs: [],
    ...(parent && resuming
      ? {
          parentId: parent.id,
          conversation: parent.conversation,
          artifactOrigins: { ...(parent.artifactOrigins ?? originsFromLogs(parent.id, parent.executionLogs)) },
        }
      : parent
      ? {
          parentId: parent.id,
          conversation: [...(parent.conversation ?? []), parent.goal ?? parent.userPrompt],
          artifactOrigins: { ...(parent.artifactOrigins ?? originsFromLogs(parent.id, parent.executionLogs)) },
        }
      : {}),
  };
  chatId ??= ws.workspaceId;
  ws.chatId = chatId;
  ws.emit = emit;
  ws.signal = options.signal;
  emit?.({ type: "start", runId: ws.workspaceId, chatId, followUpOf: parent?.id });
  if (ws.userPrompt !== req.userPrompt.trim() && !resuming) {
    log(ws, 0, "plan", { provider: "baton", model: "gate" }, `greeting removed before planning: "${ws.userPrompt.slice(0, 80)}"`);
  }
  if (parent && !resuming && isStandaloneSnippet(ws.userPrompt, ws.artifacts)) {
    ws.standalone = true;
    log(ws, 0, "plan", { provider: "baton", model: "gate" }, "pasted code doesn't match any project file: answering it on its own, project unchanged");
  }
  const before = new Set(Object.keys(ws.artifacts));
  let check: ProjectCheck | undefined;
  const repaired = new Set<string>();
  // Files finished in an earlier (stopped) run count as that run's work, not this one's.
  const doneBefore = new Set(ws.tasks.filter((t) => t.status === "completed").map((t) => t.id));
  /** Fields every record of this run shares. */
  const runFields = () => ({
    parentId: ws.parentId,
    conversation: ws.conversation,
    contexts: ws.contexts,
    artifactOrigins: ws.artifactOrigins,
    plan: { metadata: ws.metadata, tasks: ws.tasks },
    calls: ws.calls,
    chatId: ws.chatId,
    goal: ws.userPrompt,
    breakdown: sumBreakdown(ws.calls),
  });

  try {
    const targets = buildTargets(keys, taskType, order);

    // Stage 2 — planning (skipped when resuming: the earlier plan is reused).
    if (resuming) {
      const left = ws.tasks.filter((t) => t.status !== "completed");
      log(ws, 0, "plan", { provider: "baton", model: "resume" },
        `Resuming from step ${left[0].id}: reusing the earlier plan, ${ws.tasks.length - left.length}/${ws.tasks.length} files already built (no planning call)`);
      ws.emit?.({ type: "plan", tasks: ws.tasks.map((t) => ({ id: t.id, targetArtifact: t.targetArtifact, title: t.title })) });
    } else if (isShortUnclear(ws.userPrompt) && (!parent || !linkedToProject(ws.userPrompt, ws.artifacts))) {
      // "dashboard", "calculater": one cheap call for a single clarifying question; no planning, no files.
      await askClarifyingQuestion(ws, targets.planner);
    } else {
      await planWorkspace(ws, targets.planner);
    }

    // A question: the planner already answered it. Nothing to build.
    if (ws.answer !== undefined) {
      const usage = sumUsage(ws.executionLogs);
      const summary = { totalTasks: 0, completedTasks: 0, artifactsGenerated: [] as string[] };
      const historyId = await record({
        id: ws.workspaceId,
        status: "answered",
        message: ws.answer,
        summary,
        usage,
        ...runFields(),
        executionLogs: ws.executionLogs,
        artifacts: {}, // an answer changes no files; the project stays as it was
      });
      emit?.({ type: "done", status: "answered", historyId, message: ws.answer });
      return {
        status: "answered",
        answer: ws.answer,
        workspaceId: ws.workspaceId,
        historyId,
        taskType: ws.taskType,
        summary,
        artifacts: {},
        executionLogs: ws.executionLogs,
        usage,
        parentId: ws.parentId,
        chatId: ws.chatId,
        calls: ws.calls,
        contexts: ws.contexts,
        breakdown: sumBreakdown(ws.calls),
        downloadUrl: "",
      };
    }

    // Stage 3 — relay execution with failover.
    const allDone = await runRelay(ws, { targets: targets.relay });
    const completed = ws.tasks.filter((t) => t.status === "completed");
    // Stage 3b — project check: do the files work together? A failed check is never reported as plain success.
    if (allDone && ws.taskType === "code" && process.env.BATON_PROJECT_CHECK !== "0") {
      check = await evaluateProject(targets.relay);
      if (!check.ok) {
        return await finishBuild("partial", `All ${ws.tasks.length} files built, but the project check found problems: ${check.summary}`);
      }
    }
    const status = allDone ? "success" : completed.length > 0 ? "partial" : "failed";
    return await finishBuild(status, status === "success" ? undefined : failureMessage(ws));
  } catch (err) {
    // Stop pressed: keep every file finished so far, like a partial run, so it can be downloaded or resumed.
    if (isCancelled(err)) {
      for (const t of ws.tasks) if (t.status === "in_progress") t.status = "pending";
      log(ws, ws.tasks.length + 1, "failover", { provider: "baton", model: "relay" }, "stopped by the user; finished files are kept");
      return await finishBuild("stopped", "Stopped by you.");
    }
    const message = (err as Error)?.message ?? String(err);
    const historyId = await record({
      id: ws.workspaceId,
      status: "error",
      message,
      usage: sumUsage(ws.executionLogs), // a failed run can still have spent tokens (e.g. an unusable plan)
      ...runFields(),
      executionLogs: ws.executionLogs,
      // A follow-up that failed before changing anything shouldn't look like it produced the old files.
      artifacts: ws.tasks.some((t) => t.status === "completed") ? ws.artifacts : parent ? {} : ws.artifacts,
    });
    if (err && typeof err === "object") {
      Object.assign(err, { historyId, executionLogs: ws.executionLogs } satisfies OrchestrationErrorInfo);
    }
    emit?.({ type: "done", status: "error", historyId, message });
    throw err;
  }

  /** A failed or partial run always says why, in plain words. */
  function failureMessage(w: BatonWorkspace): string {
    const failedFiles = w.tasks.filter((t) => t.status !== "completed");
    const done = w.tasks.length - failedFiles.length;
    const label = (p: string) => PROVIDER_LABELS[p] ?? p;
    const steps = new Set(failedFiles.map((t) => t.id));
    const recent = (w.failures ?? []).filter((f) => steps.has(f.step));
    const latest = new Map<string, NonNullable<BatonWorkspace["failures"]>[number]>();
    for (const f of recent.length ? recent : (w.failures ?? [])) latest.set(f.provider, f); // newest per provider
    const names = failedFiles.map((t) => t.targetArtifact);
    const what = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
    const head = done ? `Built ${done} of ${w.tasks.length} files; ${what} didn't build.` : `Couldn't build ${what || "the project"}.`;
    const list = [...latest.values()];
    if (!list.length) return `${head} No provider gave a usable reply; open the run details for the log.`;
    const temporary = ["rate_limit", "overloaded", "server", "timeout", "network"];
    if (list.every((f) => temporary.includes(f.kind))) {
      const waits = list.filter((f) => f.readyAt !== undefined).sort((a, b) => a.readyAt! - b.readyAt!);
      const soon = waits[0];
      const secs = soon ? Math.max(1, Math.ceil((soon.readyAt! - Date.now()) / 1000)) : 0;
      return `${head} All providers are rate-limited or busy right now.${soon ? ` ${label(soon.provider)} is free again in ${secs}s.` : " Try again in a minute."}`;
    }
    return `${head} ${list.map((f) => `${label(f.provider)}: ${userReason(label(f.provider), f.kind, f.readyAt !== undefined ? f.readyAt - Date.now() : undefined)}`).join("; ")}.`;
  }

  /**
   * Deterministic project check (no model call). Problems it can't fix itself go back to the model as targeted
   * repair steps (at most BATON_REPAIR_FILES files, default 5), then the project is checked again.
   */
  async function evaluateProject(relayTargets: ProviderTarget[]): Promise<ProjectCheck> {
    const step = ws.tasks.length + 1;
    const who = { provider: "baton", model: "project-check" };
    const opts = { registry: process.env.BATON_REGISTRY_CHECK === "0" ? null : undefined };
    const snapshot = { ...ws.artifacts };
    const first = await checkProject(ws.artifacts, opts);
    for (const f of first.fixes) log(ws, step, "execute", who, `Project check fixed: ${f}`);
    log(ws, step, first.ok ? "complete" : "failover", who, `Project check: ${first.summary}`);
    let result = first;
    if (!first.ok && first.problems.length) {
      const byFile = new Map<string, FileProblem[]>();
      for (const p of first.problems) byFile.set(p.file, [...(byFile.get(p.file) ?? []), p]);
      const max = Number(process.env.BATON_REPAIR_FILES ?? 5);
      const files = [...byFile.keys()].slice(0, max);
      const keep = ws.tasks.length;
      let id = Math.max(0, ...ws.tasks.map((t) => t.id)) + 1;
      for (const file of files) {
        const ps = byFile.get(file)!;
        const create = ps.some((p) => p.create) && ws.artifacts[file] === undefined;
        const what = ps.map((p) => p.problem).join("; ").slice(0, 1200);
        ws.tasks.push({
          id: id++,
          title: `${create ? "Create" : "Fix"} ${file}: ${what}`,
          targetArtifact: file,
          status: "pending",
          uses: [...new Set(ps.flatMap((p) => p.uses ?? []))].filter((u) => u !== file && ws.artifacts[u] !== undefined),
        });
      }
      log(ws, step, "plan", who, `Sending ${files.length} file(s) back to fix: ${files.join(", ")}`);
      await runRelay(ws, { targets: relayTargets });
      for (const t of ws.tasks.slice(keep)) if (t.status === "completed") repaired.add(t.targetArtifact);
      ws.tasks.splice(keep); // repair steps aren't part of the plan (summary counts and resume stay as planned)
      const second = await checkProject(ws.artifacts, opts);
      for (const f of second.fixes) log(ws, step, "execute", who, `Project check fixed: ${f}`);
      result = mergeChecks(first, second);
      log(ws, step, result.ok ? "complete" : "failover", who, `Project check after repairs: ${result.summary}`);
    }
    for (const [p, c] of Object.entries(ws.artifacts)) if (snapshot[p] !== c) repaired.add(p);
    return result;
  }

  async function finishBuild(status: OrchestrateResponse["status"], message?: string): Promise<OrchestrateResponse> {
    const completed = ws.tasks.filter((t) => t.status === "completed");
    log(
      ws,
      ws.tasks.length + 1,
      "complete",
      { provider: "baton", model: "relay" },
      `${completed.length}/${ws.tasks.length} milestones completed`,
    );

    // Stage 4 — persist so the archive can be streamed on demand.
    await store.set(ws);

    const summary = {
      totalTasks: ws.tasks.length,
      completedTasks: completed.length,
      artifactsGenerated: completed.map((t) => t.targetArtifact),
    };
    const usage = sumUsage(ws.executionLogs);
    const builtNow = completed.filter((t) => !doneBefore.has(t.id)).map((t) => t.targetArtifact);
    const touched = [...new Set([...builtNow, ...repaired])];
    const removed = [...before].filter((p) => ws.artifacts[p] === undefined);
    const changes = {
      modified: touched.filter((p) => before.has(p) && ws.artifacts[p] !== undefined),
      added: [...new Set([...touched, ...Object.keys(ws.artifacts)])].filter((p) => !before.has(p) && ws.artifacts[p] !== undefined),
      ...(removed.length ? { removed } : {}),
    };
    const runCheck = check ? { ok: check.ok, summary: check.summary, items: check.items, fixes: check.fixes } : undefined;
    const historyId = await record({
      id: ws.workspaceId,
      status,
      message,
      summary,
      usage,
      changes,
      ...(runCheck ? { check: runCheck } : {}),
      ...runFields(),
      executionLogs: ws.executionLogs,
      artifacts: ws.artifacts,
    });

    emit?.({ type: "done", status, historyId, message, ...(runCheck ? { check: runCheck } : {}) });
    return {
      status,
      ...(message ? { message } : {}),
      workspaceId: ws.workspaceId,
      historyId,
      taskType,
      summary,
      artifacts: ws.artifacts,
      executionLogs: ws.executionLogs,
      usage,
      parentId: ws.parentId,
      changes,
      ...(runCheck ? { check: runCheck } : {}),
      contexts: ws.contexts,
      artifactOrigins: ws.artifactOrigins,
      chatId: ws.chatId,
      calls: ws.calls,
      breakdown: sumBreakdown(ws.calls),
      downloadUrl: `/api/download/${ws.workspaceId}`,
    };
  }
}
