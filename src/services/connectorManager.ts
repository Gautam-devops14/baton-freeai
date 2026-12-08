// Connector Manager: "discover first, filter, then execute".
//   discover(prompt)        local regex match, 0 LLM tokens; connectors with an OPEN circuit are skipped
//   getOpenAITools(matched) schemas for the matched connectors only (dormant connectors cost 0 tokens)
//   executeToolCall(...)    validates tool + JSON args, enforces a timeout, prunes output, runs the circuit breaker

import type { BatonConnector, BatonToolDefinition, ToolCallResult, ToolExecutionContext, ToolErrorCode } from "../types/connectors.js";

/** Max tool-call retries the model gets per step (bounds tool loops). */
export const MAX_RETRIES_PER_STEP = 2;
export const DEFAULT_MAX_OUTPUT_CHARS = 6000;
export const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
export const CIRCUIT_FAILS = 3;
export const CIRCUIT_OPEN_MS = 45_000;

export interface OpenAITool {
  type: "function";
  function: BatonToolDefinition;
}

type Circuit = { failures: number; openUntil: number };

/** Cut long output, keeping the start, with a notice saying how much was dropped. */
export function pruneOutput(content: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  if (content.length <= maxChars) return content;
  const notice = `\n\n[truncated: showing ${maxChars} of ${content.length} characters]`;
  return content.slice(0, Math.max(0, maxChars - notice.length)) + notice;
}

export class ConnectorManager {
  private connectors = new Map<string, BatonConnector>();
  private circuits = new Map<string, Circuit>();

  constructor(private now: () => number = Date.now) {}

  register(connector: BatonConnector): this {
    this.connectors.set(connector.id, connector);
    return this;
  }

  list(): BatonConnector[] {
    return [...this.connectors.values()];
  }

  /** Connectors whose patterns match the prompt (and whose circuit is not open). */
  discover(userPrompt: string): BatonConnector[] {
    return this.list().filter((c) => !this.isOpen(c.id) && c.discoveryPatterns.some((p) => (p.lastIndex = 0, p.test(userPrompt))));
  }

  /** Run lazy setup (e.g. MCP tools/list) for discovered connectors only. A failing load drops that connector. */
  async load(matched: BatonConnector[]): Promise<BatonConnector[]> {
    const ok: BatonConnector[] = [];
    for (const c of matched) {
      try {
        await c.load?.();
        ok.push(c);
      } catch {
        this.fail(c.id);
      }
    }
    return ok;
  }

  getOpenAITools(matched: BatonConnector[]): OpenAITool[] {
    return matched.flatMap((c) => c.tools.map((tool) => ({ type: "function" as const, function: tool })));
  }

  /** Circuit state for a connector. */
  circuit(id: string): { state: "CLOSED" | "OPEN"; failures: number; retryInMs: number } {
    const c = this.circuits.get(id);
    const retryInMs = c ? Math.max(0, c.openUntil - this.now()) : 0;
    return { state: retryInMs > 0 ? "OPEN" : "CLOSED", failures: c?.failures ?? 0, retryInMs };
  }

  async executeToolCall(toolName: string, rawArgs: string | Record<string, unknown> | undefined, ctx: ToolExecutionContext, allowed?: BatonConnector[]): Promise<ToolCallResult> {
    const start = this.now();
    const done = (ok: boolean, content: string, errorCode?: ToolErrorCode): ToolCallResult => ({
      toolName,
      ok,
      content: pruneOutput(content, ctx.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS),
      ...(errorCode ? { errorCode } : {}),
      latencyMs: this.now() - start,
    });

    const pool = allowed ?? this.list();
    const connector = pool.find((c) => c.tools.some((t) => t.name === toolName));
    if (!connector) {
      const valid = pool.flatMap((c) => c.tools.map((t) => t.name));
      return done(false, `Unknown tool "${toolName}". Valid tools: ${valid.join(", ") || "(none)"}. Call one of these by its exact name.`, "INVALID_TOOL");
    }

    let args: Record<string, unknown>;
    if (rawArgs === undefined || rawArgs === "") args = {};
    else if (typeof rawArgs === "string") {
      try {
        args = JSON.parse(rawArgs);
      } catch (e) {
        return done(false, `Arguments for ${toolName} are not valid JSON (${(e as Error).message}). Send a single JSON object, e.g. {"url": "https://example.com"}.`, "INVALID_ARGS");
      }
    } else args = rawArgs;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return done(false, `Arguments for ${toolName} must be a JSON object, e.g. {"url": "https://example.com"}.`, "INVALID_ARGS");
    }
    const tool = connector.tools.find((t) => t.name === toolName)!;
    const required = ((tool.parameters as { required?: string[] }).required ?? []).filter((k) => args[k] === undefined || args[k] === "");
    if (required.length) return done(false, `${toolName} is missing required argument(s): ${required.join(", ")}.`, "INVALID_ARGS");

    const circuit = this.circuit(connector.id);
    if (circuit.state === "OPEN") {
      return { toolName, ok: false, content: `${connector.name} is temporarily disabled after ${circuit.failures} failures in a row; retry in ${Math.ceil(circuit.retryInMs / 1000)}s.`, errorCode: "CIRCUIT_OPEN", latencyMs: 0 };
    }

    const timeoutMs = ctx.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        connector.execute(toolName, args, ctx),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new ToolTimeout()), timeoutMs))),
      ]);
      if (out.ok) this.circuits.delete(connector.id);
      else if (out.errorCode === "TIMEOUT" || out.errorCode === "UPSTREAM_ERROR") this.fail(connector.id);
      return out.ok ? done(true, out.content) : done(false, out.content, out.errorCode);
    } catch (e) {
      this.fail(connector.id);
      return e instanceof ToolTimeout
        ? done(false, `${toolName} timed out after ${Math.round(timeoutMs / 1000)}s.`, "TIMEOUT")
        : done(false, `${toolName} failed: ${(e as Error).message}`, "UPSTREAM_ERROR");
    } finally {
      clearTimeout(timer);
    }
  }

  private isOpen(id: string): boolean {
    return this.circuit(id).state === "OPEN";
  }

  private fail(id: string): void {
    const c = this.circuits.get(id) ?? { failures: 0, openUntil: 0 };
    c.failures++;
    if (c.failures >= CIRCUIT_FAILS) c.openUntil = this.now() + CIRCUIT_OPEN_MS;
    this.circuits.set(id, c);
  }
}

class ToolTimeout extends Error {}
