// Stage 3: the resilient relay loop (spec §3).
// Explicit and imperative by design (guardrail 5): every prompt is built here,
// from the shared workspace, so any model can pick up where another stopped.

import { evaluateArtifact } from "./evaluator.js";
import { mediaRule } from "./media.js";
import { enforceClientWebContract } from "./webContract.js";
import { ANIMATION_CANVAS_RULES, ANIMATION_CONTRACT, ANIMATION_RECORDER_JS } from "./templates/animation.js";
import { chatCompletion, isCancelled, isTransient, ProviderError, sleepUnlessCancelled, stepDeadlineMs } from "../providers/client.js";
import type { BatonTask, BatonWorkspace, ChatMessage, ProviderTarget } from "../types.js";
import { backoffRounds, countdownSleep, fullJitterDelay } from "./retry.js";
import { busyUntilFor, isAccountSkipped, splitBusy } from "../providers/memory.js";
import { attachBreakdown, buildCallBreakdown, log, logBusySkips, logModelSwaps, markWasted, traceFor } from "./logging.js";
import { extractArtifactBody } from "./sanitize.js";
import { outlineFile } from "./outline.js";
import { applyEdits } from "./edits.js";
import { directDependencies } from "./deps.js";
import { estimateTokens, fitsOutput, maxOutputTokens } from "../providers/client.js";
import { contextFile, originLabel, recordContext } from "./context.js";

const DEFAULT_COOLDOWN_MS = 60_000;
/** Assumed reset time when a 429 gives no Retry-After hint. */
const UNKNOWN_RATE_RESET_MS = 10_000;
/** Longest Baton will wait for a rate limit before giving up on a file (second chance). */
const maxRateWaitMs = () => Number(process.env.BATON_MAX_RATE_WAIT_MS ?? 20_000);
/** Rate limits resetting within this are waited out immediately, before trying other providers. */
const shortRateWaitMs = () => Number(process.env.BATON_SHORT_RATE_WAIT_MS ?? 8_000);

const PROVIDER_NAMES: Record<string, string> = {
  google: "Google AI Studio",
  groq: "Groq",
  nvidia: "NVIDIA NIM",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  cerebras: "Cerebras",
  mistral: "Mistral",
  cloudflare: "Cloudflare Workers AI",
  custom: "your custom endpoint",
};

const ROLE_BY_TYPE: Record<BatonWorkspace["taskType"], string> = {
  code: "a senior software engineer. Write complete, runnable source code",
  document: "a meticulous technical writer. Write complete, well-structured Markdown prose",
  analysis: "a rigorous data analyst. Write complete, reproducible analysis artifacts",
};

/** Follow-up edits: files at least this big are changed with edit blocks instead of being rewritten in full. */
const editMinChars = () => Number(process.env.BATON_EDIT_MIN_CHARS ?? 1500);

/** Should this step ask for edit blocks (only what changes) rather than the whole file? */
/** Files that are mostly data (seed SQL, CSV, JSON fixtures): slow to write, so they get a longer step limit. */
export const isDataFile = (p: string) => /\.(csv|tsv)$/i.test(p) || (/\.(sql|json)$/i.test(p) && /seed|data|fixture|sample|mock/i.test(p));

export function useEditMode(ws: BatonWorkspace, task: BatonTask): boolean {
  const current = ws.artifacts[task.targetArtifact];
  return process.env.BATON_EDIT_MODE !== "off" && current !== undefined && current.length >= editMinChars();
}

/** Files at least this big are only ever changed with edit blocks (a full rewrite risks a cut-off reply). */
export const largeFileChars = () => Number(process.env.BATON_LARGE_FILE_CHARS ?? 6000);

const EDIT_BLOCKS =
  "Reply ONLY with one or more edit blocks in exactly this format, and nothing else:\n" +
  "<<<<<<< SEARCH\n(exact lines copied from the current file)\n=======\n(the new lines)\n>>>>>>> REPLACE\n" +
  "SEARCH must match the current file exactly, including indentation. Keep each block small: include only the lines " +
  "that change plus a line or two around them so the match is unique.";
const EDIT_FORMAT = `${EDIT_BLOCKS} If the change rewrites most of the file, reply with the complete new file in a single fenced code block instead.`;
const EDIT_FORMAT_LARGE =
  `${EDIT_BLOCKS} This file is large: NEVER send the whole file (it would be cut off). Use as many edit blocks as the change needs.`;

/**
 * Where to send a full rewrite of a big file: the current model if it can write that many tokens (output cap and
 * tokens/minute cap), else the first other provider that can, else the one with the biggest output cap.
 */
export function routeFullRewrite(
  fileChars: number,
  inputTokens: number,
  current: ProviderTarget,
  all: ProviderTarget[],
): { target: ProviderTarget; maxTokens: number; rerouted: boolean; fits: boolean } {
  const needed = Math.ceil((fileChars / 3.5) * 1.25) + 256;
  const options = [current, ...all.filter((t) => t.provider !== current.provider)];
  const fit = options.find((t) => fitsOutput(t.provider, t.model, inputTokens, needed));
  const pick = fit ?? [...options].sort((a, b) => maxOutputTokens(b.provider, b.model) - maxOutputTokens(a.provider, a.model))[0];
  return { target: pick, maxTokens: Math.min(maxOutputTokens(pick.provider, pick.model), Math.ceil(needed * 1.3)), rerouted: pick !== current, fits: Boolean(fit) };
}

export function buildTaskPrompt(
  ws: BatonWorkspace,
  task: BatonTask,
  mode: "full" | "edit" = "full",
): { messages: ChatMessage[]; sections: TaskPromptSections } {
  const decisions = Object.entries(ws.metadata)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

  const planned = new Set(ws.tasks.map((t) => t.targetArtifact));
  const untouched = Object.keys(ws.artifacts).filter((p) => !planned.has(p));
  const manifest = [
    ...ws.tasks.map((t) => `- [${t.status === "completed" ? "x" : t.id === task.id ? ">" : " "}] ${t.targetArtifact} — ${t.title}`),
    ...untouched.map((p) => `- [=] ${p} — existing file, unchanged`),
  ].join("\n");

  // Shared files, labelled with who wrote them: in full where this step needs them, as outlines otherwise.
  const pick = selectContext(ws, task);
  const shared = [
    ...pick.full.map((p) => {
      const by = originLabel(ws, p);
      return `=== ${p} ===${by ? ` (written by ${by})` : ""}\n${ws.artifacts[p]}`;
    }),
    ...pick.outline.map((p) => {
      const by = originLabel(ws, p);
      return `=== ${p} === (outline only${by ? `, written by ${by}` : ""}; full text not needed for this step)\n${outlineFile(p, ws.artifacts[p], pick.outlineChars)}`;
    }),
  ].join("\n");
  const current = ws.artifacts[task.targetArtifact];
  const isFollowUp = Boolean(ws.conversation?.length);

  // Each section is tagged with its purpose so token use can be broken down later.
  const parts: Array<[keyof TaskPromptSections, string | false]> = [
    [
      "request",
      isFollowUp
        ? `## Earlier requests (oldest first)\n${ws.conversation!.map((p, i) => `${i + 1}. ${p}`).join("\n")}\n\n## Current request\n${ws.userPrompt}`
        : `## Project goal\n${ws.userPrompt}`,
    ],
    ["context", Boolean(decisions) && `## Architectural decisions (binding)\n${decisions}`],
    ["context", `## Artifact manifest ([x] done, [>] current, [=] existing)\n${manifest}`],
    ["context", Boolean(shared) && `## Project files so far (stay consistent with these)\n${shared}`],
    [
      "context",
      current !== undefined &&
        `## Current contents of \`${task.targetArtifact}\` (rewrite the WHOLE file, applying the change)\n${current}`,
    ],
    [
      "instructions",
      mode === "edit"
        ? `## Your assignment\nChange \`${task.targetArtifact}\`: ${task.title}\n\n${(ws.artifacts[task.targetArtifact]?.length ?? 0) >= largeFileChars() ? EDIT_FORMAT_LARGE : EDIT_FORMAT}`
        : `## Your assignment\nProduce the full contents of \`${task.targetArtifact}\`: ${task.title}` +
          (isAnimationCode(ws, task) ? `\n\n${ANIMATION_CONTRACT}` : ""),
    ],
  ];
  const system =
    `You are ${ROLE_BY_TYPE[ws.taskType]}. You are one stage in a relay: earlier artifacts were written by other ` +
    "models and are authoritative. " +
    (mode === "edit"
      ? "Output ONLY edit blocks that change the current file (or, for a near-total rewrite, the complete file in one " +
        "fenced code block). No explanations."
      : "Output ONLY the complete contents of the requested artifact inside a single fenced code block. No " +
        "explanations before or after it, no placeholders, no ellipses.") +
    (ws.taskType === "code" && mediaRule(task.targetArtifact) ? ` ${mediaRule(task.targetArtifact)}` : "") +
    (isAnimationCode(ws, task) ? ` ${ANIMATION_CANVAS_RULES}` : "");
  const used = parts.filter((p): p is [keyof TaskPromptSections, string] => Boolean(p[1]));
  const sections: TaskPromptSections = { instructions: system.length, request: 0, context: 0 };
  for (const [kind, text] of used) sections[kind] += text.length;
  return {
    messages: [
      { role: "system", content: system },
      { role: "user", content: used.map((p) => p[1]).join("\n\n") },
    ],
    sections,
  };
}

/** Characters of each kind of text in a build prompt (for the token breakdown). */
export interface TaskPromptSections {
  instructions: number;
  request: number;
  context: number;
}

export function buildTaskMessages(ws: BatonWorkspace, task: BatonTask): ChatMessage[] {
  return buildTaskPrompt(ws, task).messages;
}

/** Every file in the workspace except the one being written. */
function sharedFiles(ws: BatonWorkspace, task: BatonTask): string[] {
  return Object.keys(ws.artifacts).filter((p) => p !== task.targetArtifact);
}

/** Size cap for full file text in a step's prompt when the plan doesn't say which files a step uses. */
const contextFullChars = () => Number(process.env.BATON_CONTEXT_FULL_CHARS ?? 12_000);

/**
 * Which shared files go in full and which as outlines, to keep context (and cost) down:
 *  - direct dependencies (planner "uses" + imports/requires/src/href detected in the code,
 *    files that reference the target, package.json for JS) -> in full
 *  - everything else -> outline
 *  - nothing detected -> full text, newest first, up to BATON_CONTEXT_FULL_CHARS; the rest as outlines
 */
/** A model-written html/js file of an ANIMATION_WEB project (gets the recorder contract and the canvas rules). */
function isAnimationCode(ws: BatonWorkspace, task: BatonTask): boolean {
  return ws.metadata?.archetype === "ANIMATION_WEB" && !task.template && /\.(html?|js)$/i.test(task.targetArtifact);
}

/** Content of a built-in template task, or undefined if the id is unknown. */
export function renderTemplate(id: string, _ws?: BatonWorkspace): string | undefined {
  return id === "animation:recorder.js" ? ANIMATION_RECORDER_JS : undefined;
}

/** Outline size for other files in a follow-up rewrite step: ~100 tokens each. */
export const FOLLOW_UP_OUTLINE_CHARS = 400;

export function selectContext(ws: BatonWorkspace, task: BatonTask): { full: string[]; outline: string[]; outlineChars?: number } {
  const all = sharedFiles(ws, task);
  // Follow-up that rewrites an existing file: only that file goes in full (as "Current contents");
  // every other file is a short interface outline, so rewrite steps stay small (under ~2,000 input tokens).
  if (ws.conversation?.length && ws.artifacts[task.targetArtifact] !== undefined) {
    return { full: [], outline: all, outlineChars: FOLLOW_UP_OUTLINE_CHARS };
  }
  const deps = new Set(directDependencies(task.targetArtifact, ws.artifacts, task.uses ?? []));
  if (deps.size) return { full: all.filter((p) => deps.has(p)), outline: all.filter((p) => !deps.has(p)) };
  const order = [...all].reverse(); // most recently written first
  const full: string[] = [];
  let budget = contextFullChars();
  for (const p of order) {
    const n = ws.artifacts[p].length;
    if (n <= budget) {
      full.push(p);
      budget -= n;
    }
  }
  return { full: all.filter((p) => full.includes(p)), outline: all.filter((p) => !full.includes(p)) };
}

export interface RelayOptions {
  /** Ordered waterfall: index 0 is the sprint tier, later entries are fallbacks. */
  targets: ProviderTarget[];
  /** Shared across one orchestration so a rate-limited tier isn't hammered on every task. */
  cooldowns?: Map<string, number>;
  now?: () => number;
}

/** Runs every pending task. Returns true when all tasks completed. */
export async function runRelay(ws: BatonWorkspace, opts: RelayOptions): Promise<boolean> {
  const cooldowns = opts.cooldowns ?? new Map<string, number>();
  const now = opts.now ?? Date.now;
  const keyOf = (t: ProviderTarget) => `${t.provider}:${t.model}`;
  const busyLogged = new Set<string>(); // log each busy-skip once per run, not once per task

  for (const task of ws.tasks) {
    if (task.status === "completed") continue;
    task.status = "in_progress";
    // Harness files Baton writes itself from a built-in template: no model call, 0 tokens.
    if (task.template) {
      const content = renderTemplate(task.template, ws);
      if (content !== undefined) {
        ws.artifacts[task.targetArtifact] = content;
        task.status = "completed";
        task.assignedProvider = "baton";
        task.assignedModel = "template";
        (ws.artifactOrigins ??= {})[task.targetArtifact] = { provider: "baton", model: "template", runId: ws.workspaceId, step: task.id };
        log(ws, task.id, "execute", { provider: "baton", model: "template" }, `Generated ${task.targetArtifact} successfully (built-in template, 0 tokens)`);
        continue;
      }
    }
    // Hard limit for this milestone across every provider, retry and wait (0 = no limit).
    // Big data files (seed.sql, CSV, fixtures) take longer to write: 3x the step time limit.
    const limitMs = stepDeadlineMs() * (isDataFile(task.targetArtifact) ? 3 : 1);
    const deadlineAt = limitMs > 0 ? Date.now() + limitMs : undefined;
    const fits = (ms: number) => deadlineAt === undefined || Date.now() + ms < deadlineAt;
    let deadlineLogged = false;
    /** True (and logged once) when the milestone's time is up. */
    const outOfTime = (): boolean => {
      if (deadlineAt === undefined || Date.now() < deadlineAt) return false;
      if (!deadlineLogged) {
        deadlineLogged = true;
        log(ws, task.id, "failover", { provider: "baton", model: "relay" },
          `step time limit (${Math.round(limitMs / 1000)}s) reached for ${task.targetArtifact}; stopping here so finished files are kept (resume to try again)`);
      }
      return true;
    };
    const sleep = (ms: number) => sleepUnlessCancelled(ms, ws.signal);
    /** A full rewrite of a big file goes to a model that can write it in one reply (small files: unchanged). */
    const bigRewrite = (fileChars: number, messages: ChatMessage[], current: ProviderTarget): { target: ProviderTarget; maxTokens?: number } => {
      if (fileChars < largeFileChars()) return { target: current };
      const r = routeFullRewrite(fileChars, estimateTokens(messages.map((m) => m.content).join("\n")), current, opts.targets);
      if (r.rerouted || !r.fits) {
        log(ws, task.id, "failover", { provider: r.target.provider, model: r.target.model },
          r.fits
            ? `full rewrite of ${task.targetArtifact} (${Math.round(fileChars / 1024)} KB) won't fit ${current.provider}'s output limit; routed to ${r.target.provider}`
            : `no model can surely fit a full rewrite of ${task.targetArtifact} (${Math.round(fileChars / 1024)} KB); trying ${r.target.provider}, the largest output limit`);
      }
      return { target: r.target, maxTokens: r.maxTokens };
    };
    const editMode = useEditMode(ws, task);
    const original = ws.artifacts[task.targetArtifact]; // restored before any retry
    const { messages, sections } = buildTaskPrompt(ws, task, editMode ? "edit" : "full");
    recordContext(
      ws,
      {
        step: task.id,
        kind: "task",
        target: task.targetArtifact,
        targetExisted: ws.artifacts[task.targetArtifact] !== undefined,
        manifest: [...new Set([...ws.tasks.map((t) => t.targetArtifact), ...Object.keys(ws.artifacts)])],
        files: (() => {
          const pick = selectContext(ws, task);
          return [
            ...pick.full.map((p) => contextFile(ws, p)),
            ...pick.outline.map((p) => ({ ...contextFile(ws, p), mode: "outline" as const, tokens: estimateTokens(outlineFile(p, ws.artifacts[p], pick.outlineChars)) })),
          ];
        })(),
      },
      messages,
    );

    // Respect cooldowns, but never leave a task with zero candidates: if every
    // tier is cooling down, try them all anyway in waterfall order.
    const ready = opts.targets.filter((t) => (cooldowns.get(keyOf(t)) ?? 0) <= now());
    // Also skip providers that were busy (503) moments ago, in this run or an earlier one.
    const { ready: notBusy, skipped } = splitBusy(ready.length > 0 ? ready : opts.targets);
    const newlySkipped = skipped.filter((s) => !busyLogged.has(keyOf(s.target)));
    newlySkipped.forEach((s) => busyLogged.add(keyOf(s.target)));
    logBusySkips(ws, task.id, newlySkipped);
    const candidates = notBusy;

    /** One attempt on one provider. Returns the error on failure, undefined on success. */
    const attempt = async (target: ProviderTarget, isLast: boolean, nextLabel: string | undefined, mayWaitShort = false) => {
      try {
        const result = await chatCompletion(target, messages, {
          retryOverloaded: isLast, // last resort: a short wait beats failing the task
          canPassBaton: !isLast, // a long tokens/min wait: hand off to the next provider instead
          ...traceFor(ws, task.id),
          deadlineAt,
        });
        logModelSwaps(ws, task.id, target.provider, result.skippedModels);
        let note = "";
        if (editMode) {
          const current = ws.artifacts[task.targetArtifact];
          const applied = applyEdits(current, result.content);
          const asFile = extractArtifactBody(result.content, task.targetArtifact);
          const fuzzyNote = (m?: string[]) => (m?.some((x) => x !== "exact") ? `; ${m.filter((x) => x !== "exact").length} matched loosely` : "");
          if (applied.ok) {
            ws.artifacts[task.targetArtifact] = applied.content!;
            note = ` (edited in place: ${applied.edits} change${applied.edits === 1 ? "" : "s"}${fuzzyNote(applied.matches)})`;
            attachBreakdown(ws, task.id, result.model, buildCallBreakdown(result.usage, sections, applied.writtenChars, result.content.length));
          } else if (
            !/<<<<<<< SEARCH/.test(result.content) &&
            asFile.length >= current.length * 0.6 &&
            (current.length < largeFileChars() || !evaluateArtifact(task.targetArtifact, asFile, ws.metadata?.archetype as string | undefined))
          ) {
            // The model chose to send the whole new file (allowed for big changes).
            ws.artifacts[task.targetArtifact] = asFile;
            attachBreakdown(ws, task.id, result.model, buildCallBreakdown(result.usage, sections, asFile.length, result.content.length));
          } else {
            let done = false;
            // Some blocks couldn't be placed: keep the ones that applied and ask only for the missing ones
            // (small reply), instead of throwing the call away and regenerating the whole file.
            if (applied.failed?.length) {
              const kept = applied.content ?? current;
              ws.artifacts[task.targetArtifact] = kept;
              attachBreakdown(ws, task.id, result.model, buildCallBreakdown(result.usage, sections, applied.writtenChars, result.content.length));
              log(ws, task.id, "failover", { ...target, model: result.model },
                `${applied.error}; kept ${applied.edits} applied, asking only for the missing edit${applied.failed.length === 1 ? "" : "s"}`, result.usage);
              const again = buildTaskPrompt(ws, task, "edit");
              const missing = applied.failed
                .map((f) => `Edit ${f.index} (${f.ambiguous ? "matches more than one place: include more surrounding lines so it is unique" : f.tiers[f.tiers.length - 1]}):\n${f.search}`)
                .join("\n\n");
              const fixMessages = [
                again.messages[0],
                {
                  role: "user" as const,
                  content:
                    `${again.messages[1].content}\n\n## Note\n${applied.edits ? `${applied.edits} of your edits are already applied (the current contents above include them). ` : ""}` +
                    `These SEARCH blocks did not match the file:\n${missing}\n\nSend SEARCH/REPLACE blocks ONLY for the change(s) still missing, ` +
                    "copying the SEARCH lines exactly from the current contents.",
                },
              ];
              try {
                const fix = await chatCompletion({ ...target, model: result.model, fallbackModels: [] }, fixMessages, { ...traceFor(ws, task.id) });
                const second = applyEdits(kept, fix.content);
                if (second.ok) {
                  ws.artifacts[task.targetArtifact] = second.content!;
                  attachBreakdown(ws, task.id, fix.model, buildCallBreakdown(fix.usage, again.sections, second.writtenChars, fix.content.length));
                  note = ` (edited in place: ${applied.edits + second.edits} changes, ${second.edits} after a small repair)`;
                  result.usage = fix.usage;
                  done = true;
                } else {
                  attachBreakdown(ws, task.id, fix.model, { wasted: fix.usage.totalTokens });
                }
              } catch (e) {
                if (isCancelled(e)) throw e;
              }
              if (!done) ws.artifacts[task.targetArtifact] = current; // full rewrite starts from the original
            }
            if (!done) {
              // Edits still didn't apply: ask the same model for the full file once (safe fallback).
              log(ws, task.id, "failover", { ...target, model: result.model }, `edit blocks didn't apply (${applied.error}); asking for the full file instead`, result.usage);
              if (!applied.failed?.length) attachBreakdown(ws, task.id, result.model, { wasted: result.usage.totalTokens });
              const full = buildTaskPrompt(ws, task, "full");
              const route = bigRewrite(current.length, full.messages, { ...target, model: result.model, fallbackModels: [] });
              const retry = await chatCompletion(route.target, full.messages, { ...traceFor(ws, task.id), ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}) });
              ws.artifacts[task.targetArtifact] = extractArtifactBody(retry.content, task.targetArtifact);
              attachBreakdown(ws, task.id, retry.model, buildCallBreakdown(retry.usage, full.sections, ws.artifacts[task.targetArtifact].length, retry.content.length));
              result.usage = retry.usage;
            }
          }
        } else {
          ws.artifacts[task.targetArtifact] = extractArtifactBody(result.content, task.targetArtifact);
          attachBreakdown(ws, task.id, result.model, buildCallBreakdown(result.usage, sections, ws.artifacts[task.targetArtifact].length, result.content.length));
        }
        // File check: a broken reply (invalid JSON, cut-off HTML, leftover fences, chatter, unclosed braces)
        // gets one more try with the problem spelled out. A second failure is kept with a warning.
        const problem = evaluateArtifact(task.targetArtifact, ws.artifacts[task.targetArtifact], ws.metadata?.archetype as string | undefined);
        let servedBy = result.model;
        if (problem) {
          log(ws, task.id, "failover", { ...target, model: result.model }, `file check failed for ${task.targetArtifact} (${problem}); asking again`);
          markWasted(ws, task.id, result.model);
          if (original === undefined) delete ws.artifacts[task.targetArtifact];
          else ws.artifacts[task.targetArtifact] = original;
          const full = buildTaskPrompt(ws, task, "full");
          const fixMessages = [
            full.messages[0],
            {
              role: "user" as const,
              content: `${full.messages[1].content}\n\n## Note\nA previous reply for this file had a problem: ${problem}. Output ONLY the complete file in a single fenced code block.`,
            },
          ];
          const route = bigRewrite((original ?? ws.artifacts[task.targetArtifact] ?? "").length, fixMessages, target);
          const retry = await chatCompletion(route.target, fixMessages, { ...traceFor(ws, task.id), ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}) });
          ws.artifacts[task.targetArtifact] = extractArtifactBody(retry.content, task.targetArtifact);
          attachBreakdown(ws, task.id, retry.model, buildCallBreakdown(retry.usage, full.sections, ws.artifacts[task.targetArtifact].length, retry.content.length));
          result.usage = retry.usage;
          servedBy = retry.model;
          const still = evaluateArtifact(task.targetArtifact, ws.artifacts[task.targetArtifact], ws.metadata?.archetype as string | undefined);
          if (still) {
            // Strict memory boundary: unverified text never enters the shared project files.
            markWasted(ws, task.id, retry.model);
            if (original === undefined) delete ws.artifacts[task.targetArtifact];
            else ws.artifacts[task.targetArtifact] = original;
            throw new ProviderError(`${target.provider}: reply failed the file check twice`, "bad_response", undefined, undefined, [], `rejected, not saved: ${still}`);
          }
          note = " (fixed after a file check)";
        }
        task.status = "completed";
        task.assignedProvider = target.provider;
        task.assignedModel = servedBy;
        (ws.artifactOrigins ??= {})[task.targetArtifact] = {
          provider: target.provider,
          model: servedBy,
          runId: ws.workspaceId,
          step: task.id,
        };
        log(ws, task.id, "execute", { ...target, model: servedBy }, `Generated ${task.targetArtifact} successfully${note}`, result.usage);
        const patched = enforceClientWebContract(ws);
        if (patched.length) log(ws, task.id, "execute", { provider: "baton", model: "validator" }, `patched index.html to meet the CLIENT_WEB contract (0 tokens): ${patched.join("; ")}`);
        return undefined;
      } catch (err) {
        if (isCancelled(err)) throw err; // Stop pressed: not a provider failure
        const pe =
          err instanceof ProviderError ? err : new ProviderError((err as Error).message ?? String(err), "network");
        logModelSwaps(ws, task.id, target.provider, pe.skippedModels);
        (ws.failures ??= []).push({
          step: task.id,
          file: task.targetArtifact,
          provider: target.provider,
          kind: pe.kind,
          reason: pe.reason,
          ...(["rate_limit", "overloaded", "server"].includes(pe.kind) ? { readyAt: Date.now() + (pe.retryAfterMs ?? DEFAULT_COOLDOWN_MS) } : {}),
        });
        if (pe.kind === "rate_limit" || pe.kind === "server" || pe.kind === "overloaded") {
          cooldowns.set(keyOf(target), now() + (pe.retryAfterMs ?? DEFAULT_COOLDOWN_MS));
        } else if (pe.kind === "billing" || pe.kind === "auth" || pe.kind === "model_unavailable") {
          // Won't fix itself mid-run: stop asking this provider for the rest of the request.
          cooldowns.set(keyOf(target), Number.POSITIVE_INFINITY);
        }
        // A rate limit that resets within seconds (e.g. Groq "try again in 2s") is cheaper to wait out
        // than a detour through slower, less reliable providers.
        const shortWait =
          mayWaitShort && pe.kind === "rate_limit" && pe.pacingWaitMs === undefined && pe.retryAfterMs !== undefined && pe.retryAfterMs <= shortRateWaitMs() && busyUntilFor(target) === undefined && fits(pe.retryAfterMs + 1000)
            ? pe.retryAfterMs + 250
            : undefined;
        log(
          ws,
          task.id,
          "failover",
          { ...target, model: pe.model ?? pe.skippedModels.at(-1)?.model ?? target.model },
          shortWait !== undefined
            ? `${pe.reason}; waiting ${(shortWait / 1000).toFixed(1)}s for ${target.provider}'s rate limit to reset, then retrying`
            : pe.pacingWaitMs !== undefined && nextLabel
              ? `${target.provider} busy for ${Math.ceil(pe.pacingWaitMs / 1000)}s → passed to ${nextLabel}`
              : nextLabel ? `${pe.reason}; passing baton to ${nextLabel}` : `${pe.reason}; no providers left for ${task.targetArtifact}`,
        );
        return { pe, at: now(), shortWait };
      }
    };

    const done = (): boolean => task.status === "completed"; // read fresh: attempt() mutates it
    const rateLimited: Array<{ target: ProviderTarget; readyAt: number }> = [];
    let sawTransient = false;
    for (const [i, target] of candidates.entries()) {
      if (outOfTime()) break;
      const next = candidates[i + 1];
      const nextLabel = next && (PROVIDER_NAMES[next.provider] ?? next.provider);
      let failure = await attempt(target, i === candidates.length - 1, nextLabel, true);
      if (failure?.shortWait !== undefined) {
        await sleep(failure.shortWait);
        cooldowns.delete(keyOf(target));
        failure = await attempt(target, i === candidates.length - 1, nextLabel);
      }
      if (!failure) break;
      if (isTransient(failure.pe)) sawTransient = true;
      if (failure.pe.kind === "rate_limit" && busyUntilFor(target) === undefined) {
        rateLimited.push({ target, readyAt: failure.at + (failure.pe.retryAfterMs ?? UNKNOWN_RATE_RESET_MS) });
      }
    }

    // Second chance: every provider failed, but some were only briefly rate limited
    // (e.g. Groq's per-minute token cap). Waiting a few seconds beats failing the file.
    if (!done() && !outOfTime()) {
      const maxWait = maxRateWaitMs();
      for (const { target, readyAt } of rateLimited.sort((a, b) => a.readyAt - b.readyAt)) {
        const wait = Math.max(0, readyAt - now()) + 250;
        if (wait > maxWait || !fits(wait + 1000)) continue;
        log(ws, task.id, "failover", target, `waiting ${(wait / 1000).toFixed(1)}s for ${target.provider}'s rate limit to reset, then retrying`);
        await sleep(wait);
        cooldowns.delete(keyOf(target));
        if (!(await attempt(target, true, undefined))) break;
      }
    }

    // Cool-down rounds: every provider failed with problems that usually clear within a minute
    // (rate limits, 503 blips, timeouts). Wait, then retry the whole order, before giving up.
    if (!done() && sawTransient && !outOfTime()) {
      const rounds = backoffRounds();
      for (let round = 0; round < rounds; round++) {
        const ms = fullJitterDelay(round); // random, so users don't all retry at the same moment
        if (!fits(ms + 1000)) break; // waiting would blow the step's time limit
        const retryable = opts.targets.filter((t) => cooldowns.get(keyOf(t)) !== Number.POSITIVE_INFINITY && !isAccountSkipped(t));
        if (!retryable.length) break;
        const order = retryable.map((t) => PROVIDER_NAMES[t.provider] ?? t.provider).join(" → ");
        log(ws, task.id, "failover", { provider: "baton", model: "relay" },
          `all providers are busy or rate limited; backing off ${(ms / 1000).toFixed(1)}s (random, round ${round + 1}/${rounds}), then retrying ${order}`);
        await countdownSleep(ms, ws.signal, (secondsLeft) => ws.emit?.({ type: "wait", step: task.id, secondsLeft, label: `retrying ${order}` }));
        for (const [i, target] of retryable.entries()) {
          if (outOfTime()) break;
          cooldowns.delete(keyOf(target));
          const next = retryable[i + 1];
          const failure = await attempt(target, i === retryable.length - 1, next && (PROVIDER_NAMES[next.provider] ?? next.provider));
          if (!failure) break;
        }
        if (done()) break;
      }
    }

    if (!done()) task.status = "failed";
  }

  return ws.tasks.every((t) => t.status === "completed");
}
