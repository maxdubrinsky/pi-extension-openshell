/**
 * Live test against a real OpenShell gateway.
 *
 * Skipped unless OPENSHELL_TEST_GATEWAY is set, because it creates and deletes a
 * sandbox. Point it at a throwaway gateway, for example:
 *
 *   OPENSHELL_TEST_GATEWAY=http://127.0.0.1:28080 \
 *   node --test test/live.test.ts
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import openshellExtension from "../src/index.ts";

const gateway = process.env.OPENSHELL_TEST_GATEWAY;
const image = process.env.OPENSHELL_TEST_IMAGE ?? "alpine:3.20";

interface ToolDefinition {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown; isError?: boolean }>;
}

interface Harness {
  tools: Map<string, ToolDefinition>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
}

function buildHarness(): Harness {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const api = {
    registerTool: (definition: ToolDefinition) => tools.set(definition.name, definition),
    registerCommand: (name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
      commands.set(name, definition),
    on: () => () => {},
  };
  openshellExtension(api as unknown as ExtensionAPI);
  return { tools, commands };
}

const notifications: string[] = [];
const ctx = {
  cwd: process.cwd(),
  // The bash tool exposes session details through these when it spawns.
  sessionManager: { getSessionId: () => "pi-openshell-live-test", getSessionFile: () => undefined },
  ui: {
    notify: (message: string) => notifications.push(message),
    confirm: async () => true,
  },
};

function text(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map((item) => item.text).join("\n");
}

test("openshell tools drive a real gateway", { skip: !gateway, timeout: 600_000 }, async () => {
  process.env.OPENSHELL_GATEWAY = gateway;
  delete process.env.PI_OPENSHELL_GATEWAY;
  const { tools, commands } = buildHarness();
  const call = (name: string, params: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `${name} is registered`);
    return tool.execute("t", params, undefined, undefined, ctx);
  };

  const status = await call("openshell_status");
  assert.match(text(status), /health: healthy/);

  // Remove leftovers from an interrupted run so the count assertions are exact.
  const stale = await call("openshell_list", { label_selector: "app=pi-extension-openshell" });
  for (const sandbox of (stale.details as { sandboxes: Array<{ name: string }> }).sandboxes) {
    await call("openshell_delete", { sandbox: sandbox.name, wait_secs: 120 });
  }

  const name = `pi-ext-t-${Date.now().toString(36).slice(-8)}`;
  const created = await call("openshell_create", {
    name,
    image,
    command: ["/bin/sh", "-c", "sleep 600"],
    labels: { app: "pi-extension-openshell" },
    wait_ready_secs: 300,
  });
  try {
  const createdDetails = created.details as { name: string; phase: string; workspace: string };
  assert.equal(createdDetails.name, name);
  assert.equal(createdDetails.phase, "ready");

  // bash is routed into the sandbox once /openshell use selects one.
  await commands.get("openshell")!.handler(`use ${name}`, ctx);
  const routed = await tools.get("bash")!.execute("t", { command: "echo routed-ok; pwd" }, undefined, undefined, ctx);
  assert.match(text(routed), /routed-ok/);
  assert.match(text(routed), /\/sandbox/);
  await commands.get("openshell")!.handler("use local", ctx);
  const localBash = await tools.get("bash")!.execute("t", { command: "echo local-ok" }, undefined, undefined, ctx);
  assert.match(text(localBash), /local-ok/);

  const listed = await call("openshell_list", { label_selector: "app=pi-extension-openshell", show_labels: true });
  assert.equal((listed.details as { count: number }).count, 1);
  assert.match(text(listed), new RegExp(name));

  const executed = await call("openshell_exec", { sandbox: name, command: "echo ext-ok; uname -m" });
  assert.match(text(executed), /exit code: 0/);
  assert.match(text(executed), /ext-ok/);

  const failed = await call("openshell_exec", { sandbox: name, command: "sh -c 'exit 7'" });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /exit code: 7/);

  const argv = await call("openshell_exec", { sandbox: name, command: ["echo", "argv-ok"] });
  assert.match(text(argv), /argv-ok/);

  // Background job: returns at once, keeps full output in log files. The first
  // wait returns on output, the second on the exit.
  const startedJob = await call("openshell_exec", {
    sandbox: name,
    command: "echo bg-start; sleep 1; echo bg-end; exit 4",
    background: true,
    notify: false,
  });
  const startedDetails = startedJob.details as { job: { id: string; logs: { stdout: string } } };
  assert.equal(startedDetails.job.id.startsWith("j"), true);
  assert.match(text(startedJob), /This session is woken when it exits/);
  const listedJobs = await call("openshell_jobs", { action: "list" });
  assert.match(text(listedJobs), new RegExp(startedDetails.job.id));

  const firstWait = await call("openshell_jobs", { action: "wait", id: startedDetails.job.id, timeout_secs: 60 });
  assert.match(text(firstWait), /bg-start/);
  assert.match(text(firstWait), /since your last check/);

  const waited = await call("openshell_jobs", {
    action: "wait",
    id: startedDetails.job.id,
    timeout_secs: 60,
    until: "exit",
  });
  assert.match(text(waited), /exited 4/);
  assert.match(text(waited), /bg-end/);
  assert.equal(await readFile(startedDetails.job.logs.stdout, "utf8"), "bg-start\nbg-end\n");

  // A job that goes quiet is flagged as stalled and wakes the session.
  const stalled = await call("openshell_exec", {
    sandbox: name,
    command: "sleep 30",
    background: true,
    stall_after_secs: 10,
  });
  const stalledDetails = stalled.details as { job: { id: string } };
  const stalledWait = await call("openshell_jobs", { action: "wait", id: stalledDetails.job.id, timeout_secs: 15 });
  assert.match(text(stalledWait), /looks stalled/);
  assert.match(text(await call("openshell_jobs", { action: "stop", id: stalledDetails.job.id })), /phase stopped|stopped/);

  const logs = await call("openshell_logs", { sandbox: name, tail_lines: 5, include_events: false, timeout_secs: 5 });
  assert.ok(text(logs).length > 0);

  const policy = await call("openshell_policy", { action: "get", sandbox: name });
  assert.match(text(policy), /policy version:/);

  const policyDir = await mkdtemp(join(tmpdir(), "pi-openshell-policy-"));
  const policyFile = join(policyDir, "policy.yaml");
  await writeFile(policyFile, "version: 1\nnetworkPolicies: {}\n");
  const applied = await call("openshell_policy", { action: "set", sandbox: name, policy_file: policyFile });
  assert.match(text(applied), /policy applied/);

  // Egress: default deny, then a specific allowance for the curl binary.
  const egressBefore = await call("openshell_egress", { action: "list", sandbox: name });
  assert.match(text(egressBefore), /no network rules, all egress denied/);

  const blocked = await call("openshell_exec", {
    sandbox: name,
    command: "/usr/bin/wget -q -O /dev/null --timeout=15 https://example.com/ && echo FETCH_OK",
  });
  assert.equal(blocked.isError, true);

  const allowed = await call("openshell_egress", {
    action: "allow",
    sandbox: name,
    rule: "web",
    host: "example.com",
    port: 443,
    access: "read-only",
    // The gateway matches the resolved executable, so busybox applets appear as /bin/busybox.
    binaries: ["/bin/busybox"],
  });
  assert.match(text(allowed), /allowed example\.com:443/);
  assert.match(text(await call("openshell_egress", { action: "list", sandbox: name })), /web .*example\.com:443/);

  const permitted = await call("openshell_exec", {
    sandbox: name,
    command: "/usr/bin/wget -q -O /dev/null --timeout=15 https://example.com/ && echo FETCH_OK",
  });
  assert.match(text(permitted), /FETCH_OK/);

  const decisions = await call("openshell_egress", { action: "denials", sandbox: name, tail_lines: 10, timeout_secs: 8 });
  assert.ok((decisions.details as { scanned: number }).scanned > 0);

  const denied = await call("openshell_egress", { action: "deny", sandbox: name, rule: "web", host: "example.com" });
  assert.match(text(denied), /denied example\.com:443/);

  const providers = await call("openshell_providers", { action: "list", sandbox: name });
  assert.match(text(providers), /no attached providers|provider\(s\)/);

  const templates = await call("openshell_templates", { action: "list" });
  assert.ok(Array.isArray((templates.details as { templates: string[] }).templates));
  const templateName = `tpl-${Date.now().toString(36).slice(-8)}`;
  const template = await call("openshell_templates", { action: "create", name: templateName, image });
  assert.match(text(template), new RegExp(templateName));
  await call("openshell_templates", { action: "delete", name: templateName });

  const stopped = await call("openshell_lifecycle", { sandbox: name, action: "stop" });
  assert.ok((stopped.details as { phase: string }).phase.length > 0);
  const started = await call("openshell_lifecycle", { sandbox: name, action: "start" });
  assert.ok((started.details as { phase: string }).phase.length > 0);

  const deleted = await call("openshell_delete", { sandbox: name, wait_secs: 180 });
  assert.equal((deleted.details as { settled: boolean }).settled, true);
  } finally {
    await call("openshell_delete", { sandbox: name, allow_missing: true, wait_secs: 120 }).catch(() => {});
  }

  const after = await call("openshell_list", { label_selector: "app=pi-extension-openshell" });
  assert.equal((after.details as { count: number }).count, 0);

  await commands.get("openshell")!.handler("config", ctx);
  assert.match(notifications.at(-1) ?? "", /gateway: http/);
});
