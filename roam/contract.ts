import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { openshellPlugin } from "./plugin.ts";

/** One switch per tool: `openshell_<switch>` in the pi CLI, `maxdubrinsky__openshell__tools__<switch>` here. */
export const OPENSHELL_SWITCHES = [
  "status",
  "list",
  "create",
  "exec",
  "jobs",
  "logs",
  "lifecycle",
  "delete",
  "forward",
  "policy",
  "providers",
  "templates",
  "egress",
] as const;

export const OpenShellToolsKind = openshellPlugin.thing("tools", toolSwitches(OPENSHELL_SWITCHES, "OpenShell"));
