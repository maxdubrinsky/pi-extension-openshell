# OpenShell

Gives the agents of a Pi Roam tools for [OpenShell](https://github.com/ai-openshell/openshell) sandboxes: create them, run commands in them, manage their network egress and read their logs, through an OpenShell gateway.

## Configure

The gateway, workspace and certificates come from `~/.config/pi-openshell/config.json` or the `OPENSHELL_*` environment variables on the machine Pi's server runs on, as for the pi CLI. The package's [README](https://github.com/maxdubrinsky/pi-extension-openshell#configure) lists them.

## For agents

The tools are behind code mode, in the namespace `maxdubrinsky__openshell__tools`. The pi CLI's `openshell_exec` is `maxdubrinsky__openshell__tools__exec` here, and so on for each tool. Each answers `{ text, details }`; a command that exits nonzero answers too, with its `details.exitCode`.

```js
const { details } = await tools.maxdubrinsky__openshell__tools__exec({ sandbox: "demo", command: "npm test" });
return details.exitCode;
```

A background job wakes the conversation that started it when it exits or stalls. Running jobs and open port forwards keep the session's worker alive; both end when it restarts.

## For people

The plugin puts one "OpenShell" thing at Global, with a switch per tool in its Settings. Override or disable it at a place as any other agent tools.

## Rules

- The gateway's credentials are This device's, so every call is refused unless the session's agents may work on This device.
- A policy file is read on the machine the conversation works on. Job logs and forwarded ports are on This device.
- The agents' own `bash` is never routed into a sandbox, and there is no `/openshell` command: both are the pi CLI's.
