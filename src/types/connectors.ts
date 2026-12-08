// Connector and MCP types. Rule: discover first (local regex, 0 tokens), filter, then execute.
// A connector that doesn't match the prompt adds nothing to the LLM call.

export type ConnectorCategory = "web" | "code" | "media" | "workspace" | "mcp";

/** OpenAI-compatible function schema. */
export interface BatonToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolExecutionContext {
  workspaceId: string;
  userKeys?: Record<string, string | undefined>;
  /** Whole-call limit enforced by the manager (default 20s). */
  timeoutMs?: number;
  /** Output is cut to this many characters (default 6000, about 1,500 tokens). */
  maxOutputChars?: number;
}

export type ToolErrorCode = "INVALID_TOOL" | "INVALID_ARGS" | "TIMEOUT" | "UPSTREAM_ERROR" | "CIRCUIT_OPEN" | "BLOCKED";

export interface ToolCallResult {
  toolName: string;
  ok: boolean;
  content: string;
  errorCode?: ToolErrorCode;
  latencyMs: number;
}

/** What a connector's execute() returns; the manager adds toolName, latency and pruning. */
export type ConnectorOutput = { ok: true; content: string } | { ok: false; content: string; errorCode: ToolErrorCode };

export interface BatonConnector {
  id: string;
  name: string;
  category: ConnectorCategory;
  /** Matched locally against the user's prompt; no match means no schemas in the prompt. */
  discoveryPatterns: RegExp[];
  requiresAuth: boolean;
  tools: BatonToolDefinition[];
  /** Optional lazy setup (e.g. MCP tools/list), run only after the connector was discovered. */
  load?(): Promise<void>;
  execute(toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ConnectorOutput>;
}

export interface McpServerConfig {
  serverId: string;
  name: string;
  transport: "streamable_http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  enabled: boolean;
  discoveryPatterns: RegExp[];
}
