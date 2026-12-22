/**
 * What a tool needs from the agent it runs in. The pi CLI's ExtensionAPI satisfies
 * this as it is; the Pi Roam plugin (`roam/`) implements it over its own tools.
 */

import type { Static, TSchema } from "typebox";

import type { WakeKind } from "./jobs.ts";

export interface ToolContext {
  /** Directory relative file arguments are resolved against. */
  cwd: string;
  /** Reads a file argument where the session works; the local filesystem when omitted. */
  readTextFile?: (path: string) => Promise<string>;
  /** Wakes the calling conversation; the job manager's own waker when omitted. */
  wake?: (content: string, kind: WakeKind) => void;
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
}

export interface ToolDefinition<TParams extends TSchema = TSchema> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TParams;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: ToolResult) => void) | undefined,
    ctx: ToolContext,
  ): Promise<ToolResult>;
}

export interface ToolHost {
  registerTool<TParams extends TSchema>(tool: ToolDefinition<TParams>): void;
}
