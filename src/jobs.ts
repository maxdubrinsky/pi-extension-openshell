/**
 * Background exec jobs: run a sandbox command detached from the tool call that
 * started it, keep its full output in log files for review while it runs, and
 * wake the session when it exits or goes quiet for too long.
 *
 * Jobs live in memory for the pi process, so `/reload` or a restart drops the
 * job list; the log files survive and stay readable.
 */

import { createWriteStream, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { OpenShellClient } from "@ai-openshell/sdk";

import { describeError } from "./client.ts";
import { formatBytes, oneLine } from "./format.ts";

const TAIL_CHARS = 4096;
const WAKE_TAIL_CHARS = 1500;

/** Default idle window before a still-running job is reported as stalled. */
export const STALL_AFTER_MS = 120_000;

export type JobPhase = "running" | "exited" | "failed" | "stopped";

export interface JobLogs {
  stdout: string;
  stderr: string;
}

export interface JobSnapshot {
  id: string;
  sandbox: string;
  workspace?: string;
  command: string;
  phase: JobPhase;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  exitCode?: number;
  stdoutBytes: number;
  stderrBytes: number;
  /** When the last output byte arrived; absent until the job writes something. */
  lastOutputAt?: number;
  error?: string;
  logs: JobLogs;
}

export interface StartJobOptions {
  sandbox: string;
  argv: string[];
  workspace?: string;
  workdir?: string;
  environment?: Record<string, string>;
  timeoutSecs: number;
  /** Wake the session when the job exits (default true). */
  notify: boolean;
  /** Where this job's exit or stall is announced; the manager's waker when omitted. */
  wake?: (content: string, kind: WakeKind) => void;
  /** Report a still-running job that has been silent this long (0 disables). */
  stallAfterSecs?: number;
}

export interface JobStatus {
  job: JobSnapshot;
  stdoutTail: string;
  stderrTail: string;
  /** Bytes written since the previous status or wait observation. */
  stdoutDelta: number;
  stderrDelta: number;
  /** Milliseconds since the last output, counting from the start when silent. */
  idleMs: number;
  /** Running, but silent for longer than the stall window. */
  stalled: boolean;
}

/** Why a wait returned: the job ended, produced output, stalled, ran out of time, or was interrupted. */
export type WaitReason = "exited" | "output" | "stalled" | "timeout" | "aborted";

export interface WaitOutcome {
  status: JobStatus;
  /** The job was still running when the wait returned. */
  timedOut: boolean;
  reason: WaitReason;
}

/** Why a background job woke the session. */
export type WakeKind = "exit" | "stall";

interface Job extends JobSnapshot {
  stdoutTail: string;
  stderrTail: string;
  notify: boolean;
  wake?: (content: string, kind: WakeKind) => void;
  controller: AbortController;
  done: Promise<void>;
  stallAfterMs: number;
  stallTimer?: NodeJS.Timeout;
  stallReported: boolean;
  outputWaiters: Set<() => void>;
  /** Callers blocked in wait() that want to know the job went quiet. */
  stallWaiters: Set<() => void>;
  seenStdoutBytes: number;
  seenStderrBytes: number;
}

function pushTail(current: string, chunk: string, cap = TAIL_CHARS): string {
  const next = current + chunk;
  return next.length <= cap ? next : next.slice(next.length - cap);
}

/** Last `maxChars` characters, with a marker when the tail was cut. */
export function tailText(tail: string, maxChars: number): string {
  if (tail.length <= maxChars) return tail.trimEnd();
  return `... [${tail.length - maxChars} characters omitted] ...\n${tail.slice(tail.length - maxChars).trimEnd()}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolve) => stream.end(() => resolve()));
}

/** Silence longer than the window means the job is not visibly progressing. */
function isStalled(stallAfterMs: number, idleMs: number): boolean {
  return stallAfterMs > 0 && idleMs >= stallAfterMs;
}

function snapshot(job: Job): JobSnapshot {
  const endedAt = job.endedAt;
  return {
    id: job.id,
    sandbox: job.sandbox,
    ...(job.workspace ? { workspace: job.workspace } : {}),
    command: job.command,
    phase: job.phase,
    startedAt: job.startedAt,
    ...(endedAt ? { endedAt } : {}),
    durationMs: (endedAt ?? Date.now()) - job.startedAt,
    ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    stdoutBytes: job.stdoutBytes,
    stderrBytes: job.stderrBytes,
    ...(job.lastOutputAt ? { lastOutputAt: job.lastOutputAt } : {}),
    ...(job.error ? { error: job.error } : {}),
    logs: job.logs,
  };
}

/** One-line job header shared by the list and status views. */
export function describeJob(job: JobSnapshot): string {
  const state =
    job.phase === "exited"
      ? `exited ${job.exitCode ?? "?"}`
      : job.phase === "running"
        ? "running"
        : job.phase;
  const parts = [
    `${job.id}: ${job.sandbox} ${state}`,
    formatDuration(job.durationMs),
    `${formatBytes(job.stdoutBytes)} stdout`,
    formatBytes(job.stderrBytes) + " stderr",
    job.command,
  ];
  if (job.error) parts.push(`error: ${job.error}`);
  return parts.join("  ");
}

export class JobManager {
  private jobs = new Map<string, Job>();
  private nextId = 1;
  /** Jobs whose stream or logs are still open, stopped ones included until they settle. */
  private open = 0;
  private wake: ((content: string, kind: WakeKind) => void) | undefined;
  /** The jobs tool's name as the agent calls it, for messages that point at it. */
  readonly toolName: string;
  private onRunning: (running: number) => void;

  constructor(options: { toolName?: string; onRunning?: (running: number) => void } = {}) {
    this.toolName = options.toolName ?? "openshell_jobs";
    this.onRunning = options.onRunning ?? (() => {});
  }

  /** How to reach the session from a background completion or stall. */
  setWaker(wake: (content: string, kind: WakeKind) => void): void {
    this.wake = wake;
  }

  start(client: OpenShellClient, options: StartJobOptions): JobSnapshot {
    const id = `j${this.nextId++}`;
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    const safeName = options.sandbox.replace(/[^A-Za-z0-9_-]+/g, "-");
    const base = join(this.logDir(), `${stamp}-${id}-${safeName}`);
    const job: Job = {
      id,
      sandbox: options.sandbox,
      ...(options.workspace ? { workspace: options.workspace } : {}),
      command: oneLine(options.argv.join(" "), 120),
      phase: "running",
      startedAt: Date.now(),
      durationMs: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      logs: { stdout: `${base}.stdout.log`, stderr: `${base}.stderr.log` },
      stdoutTail: "",
      stderrTail: "",
      notify: options.notify,
      ...(options.wake ? { wake: options.wake } : {}),
      controller: new AbortController(),
      done: Promise.resolve(),
      stallAfterMs: Math.round((options.stallAfterSecs ?? STALL_AFTER_MS / 1000) * 1000),
      stallReported: false,
      outputWaiters: new Set(),
      stallWaiters: new Set(),
      seenStdoutBytes: 0,
      seenStderrBytes: 0,
    };
    this.jobs.set(id, job);
    this.onRunning(++this.open);
    job.done = this.run(client, job, options).finally(() => this.onRunning(--this.open));
    this.scheduleStallCheck(job);
    return snapshot(job);
  }

  list(): JobSnapshot[] {
    return [...this.jobs.values()].map(snapshot);
  }

  /** Resolve a job by id, else by sandbox name (the most recent match wins). */
  find(reference: string): Job | undefined {
    const direct = this.jobs.get(reference);
    if (direct) return direct;
    let match: Job | undefined;
    for (const job of this.jobs.values()) {
      if (job.sandbox !== reference) continue;
      if (!match || job.startedAt >= match.startedAt) match = job;
    }
    return match;
  }

  get(reference: string): JobSnapshot | undefined {
    const job = this.find(reference);
    return job ? snapshot(job) : undefined;
  }

  /** Current state plus the retained tail of each stream. */
  status(reference: string, maxChars: number): JobStatus | undefined {
    const job = this.find(reference);
    return job ? this.view(job, maxChars) : undefined;
  }

  /**
   * Snapshot for a caller that is about to look at the output. Deltas are
   * measured against the previous call, so repeated checks show movement rather
   * than absolute sizes.
   */
  private view(job: Job, maxChars = TAIL_CHARS): JobStatus {
    const stdoutDelta = job.stdoutBytes - job.seenStdoutBytes;
    const stderrDelta = job.stderrBytes - job.seenStderrBytes;
    job.seenStdoutBytes = job.stdoutBytes;
    job.seenStderrBytes = job.stderrBytes;
    const idleMs = Date.now() - (job.lastOutputAt ?? job.startedAt);
    return {
      job: snapshot(job),
      stdoutTail: tailText(job.stdoutTail, maxChars),
      stderrTail: tailText(job.stderrTail, maxChars),
      stdoutDelta,
      stderrDelta,
      idleMs,
      stalled: job.phase === "running" && isStalled(job.stallAfterMs, idleMs),
    };
  }

  /** Abort a running job; returns the snapshot it left behind. */
  stop(reference: string): JobSnapshot {
    const job = this.find(reference);
    if (!job) throw new Error(`no job matches ${reference}`);
    if (job.phase === "running") {
      job.phase = "stopped";
      job.endedAt = Date.now();
      this.clearStall(job);
      job.controller.abort();
    }
    return snapshot(job);
  }

  stopAll(): void {
    for (const job of this.jobs.values()) {
      if (job.phase !== "running") continue;
      job.phase = "stopped";
      job.endedAt = Date.now();
      this.clearStall(job);
      job.controller.abort();
    }
  }

  private clearStall(job: Job): void {
    if (job.stallTimer) {
      clearTimeout(job.stallTimer);
      job.stallTimer = undefined;
    }
    // Keeps a late timer from reporting a job that has already been stopped.
    job.stallReported = true;
  }

  /**
   * Wait for the job to end, for it to produce output, for `timeoutMs` to pass,
   * or for the caller to abort. Waiting on output as well as completion is what
   * makes supervision responsive: a deadlocked job otherwise looks exactly like
   * a busy one until the wait burns out.
   */
  async wait(
    reference: string,
    timeoutMs: number,
    signal?: AbortSignal,
    options: { onOutput?: boolean } = {},
  ): Promise<WaitOutcome> {
    const job = this.find(reference);
    if (!job) throw new Error(`no job matches ${reference}`);
    if (job.phase !== "running") return { status: this.view(job), timedOut: false, reason: "exited" };
    if (signal?.aborted) return { status: this.view(job), timedOut: true, reason: "aborted" };
    if (job.stallReported) return { status: this.view(job), timedOut: true, reason: "stalled" };

    const output = options.onOutput === false ? undefined : this.waitForOutput(job);
    const stall = this.waitForStall(job);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const interrupted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const races: Array<Promise<"exited" | "output" | "stalled" | "timeout" | "aborted">> = [
      job.done.then(() => "exited" as const),
      stall.promise,
      timeout,
      interrupted,
    ];
    if (output) races.push(output.promise);
    const reason = await Promise.race(races);
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    output?.cancel();
    stall.cancel();
    return { status: this.view(job), timedOut: reason !== "exited", reason };
  }

  /**
   * Resolves when the job goes quiet past its stall window, so a caller blocked
   * on completion is not held there by a job that will never finish.
   */
  private waitForStall(job: Job): { promise: Promise<"stalled">; cancel: () => void } {
    let settle: (value: "stalled") => void = () => {};
    const promise = new Promise<"stalled">((resolve) => {
      settle = resolve;
    });
    const waiter = () => settle("stalled");
    job.stallWaiters.add(waiter);
    return { promise, cancel: () => job.stallWaiters.delete(waiter) };
  }

  /** Resolves on the next output byte, so a caller can react to progress. */
  private waitForOutput(job: Job): { promise: Promise<"output">; cancel: () => void } {
    let settle: (value: "output") => void = () => {};
    const promise = new Promise<"output">((resolve) => {
      settle = resolve;
    });
    const waiter = () => settle("output");
    job.outputWaiters.add(waiter);
    return { promise, cancel: () => job.outputWaiters.delete(waiter) };
  }

  /**
   * Report a job that has gone quiet without exiting. Fires once per quiet
   * stretch: the next output byte re-arms it, so a chatty build never spams.
   */
  private scheduleStallCheck(job: Job): void {
    if (job.stallTimer) {
      clearTimeout(job.stallTimer);
      job.stallTimer = undefined;
    }
    if (job.phase !== "running" || job.stallReported || job.stallAfterMs <= 0) return;
    const silence = (job.lastOutputAt ?? job.startedAt) + job.stallAfterMs - Date.now();
    const timer = setTimeout(() => {
      job.stallTimer = undefined;
      if (job.phase !== "running" || job.stallReported) return;
      const idleMs = Date.now() - (job.lastOutputAt ?? job.startedAt);
      if (!isStalled(job.stallAfterMs, idleMs)) return this.scheduleStallCheck(job);
      job.stallReported = true;
      for (const waiter of job.stallWaiters) waiter();
      job.stallWaiters.clear();
      if (job.notify) this.announceStall(job, idleMs);
    }, Math.max(0, silence));
    timer.unref?.();
    job.stallTimer = timer;
  }

  private logDir(): string {
    const base = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
    const dir = join(base, "pi-openshell", "jobs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private async run(client: OpenShellClient, job: Job, options: StartJobOptions): Promise<void> {
    const stdout = createWriteStream(job.logs.stdout);
    const stderr = createWriteStream(job.logs.stderr);
    const stream = client.sandbox.execStream(job.sandbox, options.argv, {
      ...(options.workspace ? { workspace: options.workspace } : {}),
      workdir: options.workdir,
      environment: options.environment,
      timeoutSecs: options.timeoutSecs,
      signal: job.controller.signal,
    });
    const iterator = stream[Symbol.asyncIterator]();
    // Stop pulling even if the transport never honours the abort signal, so a
    // stopped job always settles instead of hanging the job list.
    const aborted = new Promise<"aborted">((resolve) => {
      if (job.controller.signal.aborted) resolve("aborted");
      else job.controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    let exitCode: number | undefined;
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), aborted]);
        if (next === "aborted") {
          // Do not await this: a transport stuck on a pending read would keep the
          // job from ever settling.
          const closed = iterator.return?.(undefined);
          if (closed) void closed.catch(() => {});
          break;
        }
        if (next.done) break;
        const event = next.value;
        if ("type" in event) {
          exitCode = event.exitCode;
          continue;
        }
        const text = event.data.toString("utf8");
        if (event.stream === "stdout") {
          job.stdoutBytes += event.data.byteLength;
          job.stdoutTail = pushTail(job.stdoutTail, text);
          stdout.write(event.data);
        } else {
          job.stderrBytes += event.data.byteLength;
          job.stderrTail = pushTail(job.stderrTail, text);
          stderr.write(event.data);
        }
        job.lastOutputAt = Date.now();
        job.stallReported = false;
        this.scheduleStallCheck(job);
        for (const waiter of job.outputWaiters) waiter();
        job.outputWaiters.clear();
      }
      if (job.controller.signal.aborted) {
        job.phase = "stopped";
      } else {
        if (exitCode === undefined) throw new Error("the gateway closed the exec stream without an exit event");
        job.exitCode = exitCode;
        job.phase = "exited";
      }
    } catch (error) {
      if (job.controller.signal.aborted) {
        job.phase = "stopped";
      } else {
        job.phase = "failed";
        job.error = describeError(error);
      }
    } finally {
      job.endedAt = Date.now();
      job.durationMs = job.endedAt - job.startedAt;
      if (job.stallTimer) {
        clearTimeout(job.stallTimer);
        job.stallTimer = undefined;
      }
      await Promise.all([closeStream(stdout), closeStream(stderr)]);
      if (job.notify && job.phase !== "stopped") this.announce(job);
    }
  }

  private announceStall(job: Job, idleMs: number): void {
    const wake = job.wake ?? this.wake;
    if (!wake) return;
    const elapsedMs = Date.now() - job.startedAt;
    const lines = [
      `OpenShell exec ${job.id} in sandbox ${job.sandbox} has produced no output for ${formatDuration(idleMs)} and is still running after ${formatDuration(elapsedMs)} (${formatBytes(job.stdoutBytes)} stdout, ${formatBytes(job.stderrBytes)} stderr so far).`,
      `A quiet job may be working with no output, or it may be deadlocked. Check it with ${this.toolName} { action: "status" } and read the tail; stop it with { action: "stop" } if it is stuck.`,
    ];
    const tail = tailText(job.stdoutTail, WAKE_TAIL_CHARS);
    if (tail) lines.push("", "stdout tail:", tail);
    lines.push("", `Full output: ${job.logs.stdout}`, `Full stderr: ${job.logs.stderr}`);
    try {
      wake(lines.join("\n"), "stall");
    } catch {
      // The session may already be gone; the log files remain.
    }
  }

  private announce(job: Job): void {
    const wake = job.wake ?? this.wake;
    if (!wake) return;
    const lines = [
      `OpenShell exec ${job.id} ${job.phase === "exited" ? `exited with code ${job.exitCode}` : "failed"} in sandbox ${job.sandbox} after ${formatDuration(job.durationMs)} (${formatBytes(job.stdoutBytes)} stdout, ${formatBytes(job.stderrBytes)} stderr).`,
    ];
    if (job.error) lines.push(`error: ${job.error}`);
    const outTail = tailText(job.stdoutTail, WAKE_TAIL_CHARS);
    const errTail = tailText(job.stderrTail, WAKE_TAIL_CHARS);
    if (outTail) lines.push("", "stdout tail:", outTail);
    if (errTail) lines.push("", "stderr tail:", errTail);
    if (!outTail && !errTail) lines.push("", "(no output)");
    lines.push(
      "",
      `Full output: ${job.logs.stdout}`,
      `Full stderr: ${job.logs.stderr}`,
      `Read the logs directly with read, or use ${this.toolName} { action: "status", id: "${job.id}" }.`,
    );
    try {
      wake(lines.join("\n"), "exit");
    } catch {
      // The session may already be gone; the log files remain.
    }
  }
}
