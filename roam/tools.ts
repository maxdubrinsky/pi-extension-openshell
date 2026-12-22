/** The shared OpenShell tools (`../src/tools`) as Pi Roam's code-mode tools. */

import {
  agentTool,
  type Context as RoamContext,
  type JsonValue,
  obj,
  str,
  unknown,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { type CodeModeTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type { TSchema } from "typebox";

import { Context } from "../src/context.ts";
import type { ToolContext, ToolDefinition, ToolHost } from "../src/host.ts";
import { JobManager } from "../src/jobs.ts";
import { registerConfigTools } from "../src/tools/config.ts";
import { registerEgressTools } from "../src/tools/egress.ts";
import { registerExecTools } from "../src/tools/exec.ts";
import { registerSandboxTools } from "../src/tools/sandbox.ts";
import { OpenShellToolsKind } from "./contract.ts";

const READS = new Set(["openshell_status", "openshell_list", "openshell_logs"]);

/** The name scripts call a shared tool by: `openshell_exec` is `maxdubrinsky__openshell__tools__exec`. */
export function roamName(tool: string): string {
  return agentTool(OpenShellToolsKind.name, tool.replace(/^openshell_/, ""));
}

/** `value` with every shared tool's name in its strings as scripts call it here. */
function renamed<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(/\bopenshell_[a-z]+\b/g, roamName)) as T;
}

type CallApi = Pick<Parameters<CodeModeTool["execute"]>[1], "conversationId" | "env">;

export interface ToolsOptions {
  /** Throws when the session's agents may not use this machine's gateway credentials now. */
  admit(): void;
  /** Wakes `conversation` with a background job's news. */
  wake(conversation: ConversationKey, content: string): void;
  /** Jobs and port forwards open now: what has to keep the worker alive. */
  onOpen(count: number): void;
}

export interface OpenShellTools {
  readonly tools: readonly CodeModeTool[];
  close(): Promise<void>;
}

export function openShellTools(options: ToolsOptions): OpenShellTools {
  let running = 0;
  let forwarding = 0;
  const jobs = new JobManager({
    toolName: roamName("openshell_jobs"),
    onRunning: (count) => {
      running = count;
      options.onOpen(running + forwarding);
    },
  });
  const tools: CodeModeTool[] = [];
  const host: ToolHost = { registerTool: (tool) => void tools.push(adapted(tool, options)) };
  const context = new Context();
  registerSandboxTools(host, context);
  const forwards = registerExecTools(host, context, jobs, (count) => {
    forwarding = count;
    options.onOpen(running + forwarding);
  });
  registerConfigTools(host, context);
  registerEgressTools(host, context);
  return {
    tools,
    close: async () => {
      jobs.stopAll();
      await forwards.closeAll();
    },
  };
}

function adapted<T extends TSchema>(tool: ToolDefinition<T>, options: ToolsOptions): CodeModeTool {
  return defineTool({
    name: roamName(tool.name),
    description: renamed([tool.description, ...(tool.promptGuidelines ?? [])].join(" ")),
    parameters: renamed(tool.parameters) as object,
    structuredOutputSchema: obj({ text: str(), details: unknown() }),
    ...(READS.has(tool.name) ? { replay: "safe" as const } : {}),
    ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
    execute: async (args, api, context) => {
      options.admit();
      // Durable validated the arguments against `parameters`, the tool's own schema.
      const params = args as Parameters<typeof tool.execute>[1];
      const result = await tool.execute(api.callId, params, context.abortSignal, undefined, toolContext(api, context, options));
      const text = result.content.map((part) => part.text).join("\n");
      const details = JSON.parse(JSON.stringify(result.details ?? null)) as JsonValue;
      const output = [{ type: "text" as const, text }];
      const structuredOutput = { text, details };
      return result.isError
        ? { output, structuredOutput, isError: true as const }
        : { output, structuredOutput };
    },
  });
}

function toolContext(api: CallApi, context: RoamContext, options: ToolsOptions): ToolContext {
  const { env } = api;
  return {
    cwd: env?.cwd ?? process.cwd(),
    readTextFile: async (path) => {
      if (env === undefined) throw new Error(`cannot read ${path}: this conversation works on no machine`);
      const read = await env.readTextFile(path, context);
      if (!read.ok) throw read.error;
      return read.value;
    },
    wake: (content) => options.wake(conversationKey(api.conversationId), content),
  };
}
