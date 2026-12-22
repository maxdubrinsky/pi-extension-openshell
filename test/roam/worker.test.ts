/** The packed Pi Roam plugin through a session's real worker and code mode. */

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { after, afterEach, before, beforeEach, it } from "node:test";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
  builtInPlugin,
  TEST_MODEL_PROVIDER,
  type TestHarness,
  type TestServer,
  testHarness,
  testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

import { OPENSHELL_SWITCHES } from "../../roam/contract.ts";
import { packedPackage } from "./packed.ts";

const liveGateway = process.env.OPENSHELL_TEST_GATEWAY;
const image = process.env.OPENSHELL_TEST_IMAGE ?? "alpine:3.20";
const TOOLS = "tools.maxdubrinsky__openshell__tools__";

let plugin: string;
let server: TestServer;
let harness: TestHarness;

before(async () => {
  plugin = await packedPackage();
});
after(() => rm(dirname(plugin), { recursive: true, force: true }));

beforeEach(async () => {
  process.env.OPENSHELL_GATEWAY = "http://127.0.0.1:1";
  server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
});
afterEach(async () => {
  try {
    await harness?.close(context);
  } finally {
    await server?.close(context);
  }
});

/** Starts the session's worker; its agents hold This device, with Work, only when the machines' plugin is loaded. */
async function start({ onThisDevice }: { onThisDevice: boolean }): Promise<void> {
  const machines = onThisDevice ? [builtInPlugin("environments")] : [];
  harness = await testHarness(server, { plugins: [plugin, ...machines] }, context);
}

async function script(code: string): Promise<string> {
  harness.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Done.")]),
  ]);
  assert.equal((await harness.ask("Go.", context)).status, "done");
  return harness.results().at(-1)!.text;
}

it("gives scripts every tool under its Pi Roam name", async () => {
  await start({ onThisDevice: true });
  const answer = await script(
    `return (await Promise.all(${JSON.stringify(OPENSHELL_SWITCHES)}.map((name) => api("maxdubrinsky__openshell__tools__" + name)))).join("\\n");`,
  );
  for (const name of OPENSHELL_SWITCHES) assert.match(answer, new RegExp(`tools__${name}\\(args`), name);
  assert.doesNotMatch(answer, /\bopenshell_[a-z]+\b/);
});

it("answers a tool's text and details", async () => {
  await start({ onThisDevice: true });
  const answer = await script(`return await ${TOOLS}jobs({ action: "list" });`);
  assert.match(answer, /"text":\s*"no background jobs"/);
  assert.match(answer, /"jobs":\s*\[\]/);
});

it("rejects with the reason when the gateway is unreachable", async () => {
  await start({ onThisDevice: true });
  const answer = await script(
    `try { await ${TOOLS}status({}); return "reached"; } catch (error) { return "failed: " + error.message; }`,
  );
  assert.match(answer, /failed: .*ECONNREFUSED/s);
});

it("refuses agents that may not work on This device", async () => {
  await start({ onThisDevice: false });
  const answer = await script(`return await ${TOOLS}jobs({ action: "list" });`);
  assert.match(answer, /may not work there/);
});

it("runs a sandbox and wakes the conversation when a job ends", { skip: !liveGateway, timeout: 600_000 }, async () => {
  process.env.OPENSHELL_GATEWAY = liveGateway;
  await start({ onThisDevice: true });
  const sandbox = `roam-t-${Date.now().toString(36).slice(-8)}`;
  try {
    const ran = await script(`
      await ${TOOLS}create({ name: "${sandbox}", image: "${image}", command: ["/bin/sh", "-c", "sleep 600"], wait_ready_secs: 300 });
      const { text, details } = await ${TOOLS}exec({ sandbox: "${sandbox}", command: "echo roam-ok; exit 3" });
      return { text, exitCode: details.exitCode };
    `);
    assert.match(ran, /roam-ok/);
    assert.match(ran, /"exitCode":\s*3/);

    const code = `return await ${TOOLS}exec({ sandbox: "${sandbox}", command: "sleep 2; echo job-ok", background: true });`;
    const woken = new Promise<string>((resolve) => {
      harness.respond([
        fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Started.")]),
        (request) => {
          resolve(JSON.stringify(request.messages.at(-1)));
          return fauxAssistantMessage([fauxText("Seen.")]);
        },
      ]);
    });
    assert.equal((await harness.ask("Start a job.", context)).status, "done");
    const news = await woken;
    assert.match(news, /exited with code 0/);
    assert.match(news, /job-ok/);
    assert.match(news, /maxdubrinsky__openshell__tools__jobs/);
  } finally {
    await script(`return await ${TOOLS}delete({ sandbox: "${sandbox}", allow_missing: true, wait_secs: 120 });`);
  }
});
