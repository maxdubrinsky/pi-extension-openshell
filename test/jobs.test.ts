/** Background job bookkeeping, driven by a fake gateway stream. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { OpenShellClient, ExecStreamEvent } from "@ai-openshell/sdk";

import { JobManager } from "../src/jobs.ts";

/** An exec stream the test drives chunk by chunk. */
class Channel {
  private queue: ExecStreamEvent[] = [];
  private waiter: (() => void) | undefined;
  private done = false;
  private failure: unknown;

  push(event: ExecStreamEvent): void {
    this.queue.push(event);
    this.waiter?.();
  }

  close(): void {
    this.done = true;
    this.waiter?.();
  }

  fail(error: unknown): void {
    this.failure = error;
    this.done = true;
    this.waiter?.();
  }

  async *events(): AsyncGenerator<ExecStreamEvent> {
    for (;;) {
      while (this.queue.length === 0) {
        if (this.done) {
          if (this.failure) throw this.failure;
          return;
        }
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
        this.waiter = undefined;
      }
      const event = this.queue.shift();
      if (event) yield event;
    }
  }
}

interface Harness {
  jobs: JobManager;
  channel: Channel;
  wakes: string[];
  kinds: string[];
  start: (notify?: boolean, stallAfterSecs?: number) => ReturnType<JobManager["start"]>;
}

function harness(): Harness {
  process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "pi-openshell-jobs-"));
  const channel = new Channel();
  const client = {
    sandbox: {
      execStream: () => channel.events(),
    },
  } as unknown as OpenShellClient;
  const jobs = new JobManager();
  const wakes: string[] = [];
  const kinds: string[] = [];
  jobs.setWaker((content, kind) => {
    wakes.push(content);
    kinds.push(kind);
  });
  const start = (notify = true, stallAfterSecs?: number) =>
    jobs.start(client, {
      sandbox: "demo",
      argv: ["/bin/sh", "-lc", "echo hi"],
      timeoutSecs: 30,
      notify,
      ...(stallAfterSecs !== undefined ? { stallAfterSecs } : {}),
    });
  return { jobs, channel, wakes, kinds, start };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a background job records output and wakes the session when it exits", async () => {
  const { jobs, channel, wakes, start } = harness();
  const job = start();
  assert.equal(job.phase, "running");

  // Output arrives while the caller is waiting: the wait returns immediately
  // with the delta instead of blocking out the full timeout.
  const firstWait = jobs.wait(job.id, 5000);
  channel.push({ stream: "stdout", data: Buffer.from("draft one\n") });
  const first = await firstWait;
  assert.equal(first.reason, "output");
  assert.equal(first.timedOut, true);
  assert.equal(first.status.stdoutDelta, 10);
  assert.match(first.status.stdoutTail, /draft one/);

  channel.push({ stream: "stderr", data: Buffer.from("warn\n") });
  channel.push({ stream: "stdout", data: Buffer.from("draft two\n") });
  const finalWait = jobs.wait(job.id, 5000, undefined, { onOutput: false });
  channel.push({ type: "exit", exitCode: 0 });
  channel.close();

  const { status, reason, timedOut } = await finalWait;
  assert.equal(reason, "exited");
  assert.equal(timedOut, false);
  assert.equal(status.job.phase, "exited");
  assert.equal(status.job.exitCode, 0);
  assert.match(status.stdoutTail, /draft two/);
  assert.match(status.stderrTail, /warn/);

  assert.equal(readFileSync(job.logs.stdout, "utf8"), "draft one\ndraft two\n");
  assert.equal(readFileSync(job.logs.stderr, "utf8"), "warn\n");

  assert.equal(wakes.length, 1);
  assert.match(wakes[0] ?? "", /exited with code 0/);
  assert.match(wakes[0] ?? "", /draft two/);
  assert.match(wakes[0] ?? "", new RegExp(job.logs.stdout.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("a non-zero exit is still a completion, and notify false stays silent", async () => {
  const { jobs, channel, wakes, start } = harness();
  const job = start(false);
  channel.push({ stream: "stdout", data: Buffer.from("boom\n") });
  channel.push({ type: "exit", exitCode: 3 });
  channel.close();

  // until: exit ignores the output that arrives before completion.
  const { status, reason } = await jobs.wait(job.id, 5000, undefined, { onOutput: false });
  assert.equal(reason, "exited");
  assert.equal(status.job.phase, "exited");
  assert.equal(status.job.exitCode, 3);
  assert.deepEqual(wakes, []);
});

test("a job that goes quiet is reported as stalled, once per quiet stretch", async () => {
  const { jobs, channel, wakes, kinds, start } = harness();
  const job = start(true, 0.05);
  channel.push({ stream: "stdout", data: Buffer.from("starting\n") });

  await delay(150);
  assert.equal(wakes.length, 1);
  assert.deepEqual(kinds, ["stall"]);
  assert.match(wakes[0] ?? "", /no output for/);
  assert.match(wakes[0] ?? "", /still running/);

  const status = jobs.status(job.id, 1000);
  assert.equal(status?.stalled, true);
  assert.ok((status?.idleMs ?? 0) >= 50);

  // New output clears the flag and re-arms the check for the next quiet stretch.
  channel.push({ stream: "stdout", data: Buffer.from("more\n") });
  await delay(20);
  assert.equal(jobs.status(job.id, 1000)?.stalled, false);
  await delay(150);
  assert.equal(wakes.length, 2);
  jobs.stop(job.id);
});

test("a wait blocked on completion returns when the job stalls", async () => {
  const { jobs, channel, start } = harness();
  const job = start(false, 0.05);
  channel.push({ stream: "stdout", data: Buffer.from("starting\n") });

  // until: exit would otherwise block for the full timeout on a hung job.
  const startedAt = Date.now();
  const { status, reason } = await jobs.wait(job.id, 10_000, undefined, { onOutput: false });
  assert.equal(reason, "stalled");
  assert.equal(status.job.phase, "running");
  assert.equal(status.stalled, true);
  assert.ok(Date.now() - startedAt < 2000);

  // An already-quiet job returns straight away rather than blocking at all.
  const again = await jobs.wait(job.id, 10_000, undefined, { onOutput: false });
  assert.equal(again.reason, "stalled");
  jobs.stop(job.id);
});

test("the stall check is off when the window is zero, and stops with the job", async () => {
  const { jobs, channel, wakes, start } = harness();
  const quiet = start(true, 0);
  channel.push({ stream: "stdout", data: Buffer.from("hi\n") });
  await delay(80);
  assert.deepEqual(wakes, []);
  assert.equal(jobs.status(quiet.id, 1000)?.stalled, false);
  jobs.stop(quiet.id);

  const { jobs: jobs2, channel: channel2, wakes: wakes2, start: start2 } = harness();
  const job = start2(true, 0.05);
  channel2.push({ stream: "stdout", data: Buffer.from("hi\n") });
  jobs2.stop(job.id);
  await delay(120);
  assert.deepEqual(wakes2, []);
  assert.equal(jobs2.status(job.id, 1000)?.job.phase, "stopped");
  assert.equal(jobs2.list().length, 1);
});

test("stopping a running job aborts it without waking the session", async () => {
  process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "pi-openshell-jobs-"));
  const jobs = new JobManager();
  const wakes: string[] = [];
  jobs.setWaker((content) => wakes.push(content));
  const client = {
    sandbox: {
      // A transport that ignores the abort signal: the job must still settle.
      execStream: async function* () {
        yield { stream: "stdout" as const, data: Buffer.from("partial\n") };
        await new Promise<void>(() => {});
      },
    },
  } as unknown as OpenShellClient;

  const job = jobs.start(client, { sandbox: "demo", argv: ["sleep", "600"], timeoutSecs: 3600, notify: true });
  while ((jobs.get(job.id)?.stdoutBytes ?? 0) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const stopped = jobs.stop(job.id);
  assert.equal(stopped.phase, "stopped");
  const { status } = await jobs.wait(job.id, 5000);
  assert.equal(status.job.phase, "stopped");
  // The run loop closes its streams after the abort, so wait for the write to land.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (readFileSync(job.logs.stdout, "utf8") === "partial\n") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(readFileSync(job.logs.stdout, "utf8"), "partial\n");
  assert.deepEqual(wakes, []);
});

test("wait reports a timeout while the job keeps running, and lookups fall back to the sandbox", async () => {
  const { jobs, channel, start } = harness();
  const job = start(false);
  const waiting = await jobs.wait("demo", 20);
  assert.equal(waiting.timedOut, true);
  assert.equal(waiting.reason, "timeout");
  assert.equal(waiting.status.job.phase, "running");
  assert.equal(jobs.find("demo")?.id, job.id);
  assert.equal(jobs.get("nope"), undefined);

  channel.push({ type: "exit", exitCode: 1 });
  channel.close();
  const { status, timedOut, reason } = await jobs.wait(job.id, 5000);
  assert.equal(timedOut, false);
  assert.equal(reason, "exited");
  assert.equal(status.job.exitCode, 1);
  assert.equal(jobs.list().length, 1);
});

test("wait returns early when the caller is aborted", async () => {
  const { jobs, start } = harness();
  const job = start(false);
  const controller = new AbortController();
  controller.abort();
  const { status, timedOut, reason } = await jobs.wait(job.id, 5000, controller.signal);
  assert.equal(timedOut, true);
  assert.equal(reason, "aborted");
  assert.equal(status.job.phase, "running");
  jobs.stop(job.id);
});

test("a job's own waker wins over the manager's, and open jobs are counted until they settle", async () => {
  process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "pi-openshell-jobs-"));
  const channel = new Channel();
  const client = { sandbox: { execStream: () => channel.events() } } as unknown as OpenShellClient;
  const counts: number[] = [];
  const jobs = new JobManager({ toolName: "roam__jobs", onRunning: (running) => counts.push(running) });
  const shared: string[] = [];
  jobs.setWaker((content) => shared.push(content));
  const news = new Promise<string>((resolve) => {
    jobs.start(client, { sandbox: "demo", argv: ["true"], timeoutSecs: 30, notify: true, wake: resolve });
  });
  assert.deepEqual(counts, [1]);
  channel.push({ type: "exit", exitCode: 0 });
  channel.close();
  assert.match(await news, /use roam__jobs \{ action: "status"/);
  await delay(0);
  assert.deepEqual(counts, [1, 0]);
  assert.deepEqual(shared, []);
});
