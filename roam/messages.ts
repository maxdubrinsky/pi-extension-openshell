import { openshellPlugin } from "./plugin.ts";

export const messages = openshellPlugin.messages({
  en: {
    kindTitle: "OpenShell",
    toolsNote:
      "Agents that may work on This device can run work in OpenShell sandboxes, through the gateway configured on it.",
    toolsHidden: "Disabled here: agents here and below get no OpenShell tools.",
    toolStatus: "Check the gateway",
    toolList: "List sandboxes",
    toolCreate: "Create sandboxes",
    toolExec: "Run commands in sandboxes",
    toolJobs: "Follow and stop background jobs",
    toolLogs: "Read sandbox logs",
    toolLifecycle: "Stop, start, suspend and resume sandboxes",
    toolDelete: "Delete sandboxes",
    toolForward: "Forward sandbox ports",
    toolPolicy: "Read and change sandbox policies",
    toolProviders: "Attach and detach credential providers",
    toolTemplates: "Manage sandbox templates",
    toolEgress: "Read and change network access",
  },
});
