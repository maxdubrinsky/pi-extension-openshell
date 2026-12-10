# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). In the `0.x` series a semantics change is a minor bump.

## [Unreleased]

## [0.2.0]

Background jobs become observable while they run, instead of only when they finish.

### Added

- `openshell_exec { background: true, stall_after_secs: N }` wakes the session when a still-running job has produced no output for N seconds (default 120, `0` disables). The wake reports the silence, the byte counts so far, and the stdout tail, and it is delivered as its own message type: `openshell-job-stall`, distinct from the `openshell-job` completion wake.
- `openshell_jobs { action: "wait", until: "output" | "exit" }`. `output` (the default) returns on the next output byte as well as on exit; `exit` reproduces the pre-0.2 behavior of blocking until the job ends.
- Status and wait output report `+N stdout, +N stderr since your last check` and `no output for <duration>`, measured from the caller's previous check rather than as absolute totals.
- A running job that is silent past its stall window is flagged in status output as `looks stalled`, with the tail and the stop action named.

### Changed

- `openshell_jobs { action: "wait" }` can now return before `timeout_secs` elapses, and the returned text says which of five things ended it: `exited`, `output`, `stalled`, `timeout`, or `aborted`. Previously a wait ended only at completion, at the timeout, or on an interrupt, so an agent supervising a hung job could only guess a duration and re-wait.
- A wait blocked on completion also returns when the job stalls, so even `until: "exit"` cannot be held by a job that will never finish.
- A wait's timeout message no longer suggests waiting again: it now distinguishes "progressed but unfinished" from "silent, waiting again is unlikely to help".

Compatibility notes for 0.2.0: the `timedOut` field keeps its old meaning ("the job had not exited when the wait returned"), so callers that check it and re-wait on a running job still converge on the same end state. `JobStatus` gained `stdoutDelta`, `stderrDelta`, `idleMs`, and `stalled`; `wait` gained a `reason` field and an optional fourth argument. There is no legacy mode: a caller that needs the old blocking behavior passes `until: "exit"`.

## [0.1.2] - 2026-12-10

### Changed

- Updated `@ai-openshell/sdk` from `^0.1.10` to `^0.1.12`.

## [0.1.1] - 2026-11-25

### Added

- Background exec jobs: `openshell_exec { background: true }` returns a job id immediately, streams full output to per-job log files, and wakes the session with the exit code, duration, byte counts, and the tail of both streams when the command exits. Pass `notify: false` to start a job quietly.
- `openshell_jobs` with `list`, `status`, `wait`, and `stop` for background jobs, including bounded waits that stream progress and aborts that leave the job running.

### Changed

- `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `typebox` are declared as optional host-provided peers rather than installed dependencies.

## [0.1.0] - 2026-11-24

### Added

- Initial release: typed tools for the OpenShell sandbox lifecycle, exec, logs, policy, providers, templates, port forwards, and network egress, driven through `@ai-openshell/sdk` with no CLI shelling out.
- `/openshell` command for gateway health, bash routing, resolved config, and per-session gateway and workspace overrides.
- Routing of pi's built-in `bash` tool into a selected sandbox (or `OPENSHELL_SANDBOX` for headless runs), leaving rendering and truncation to pi.
- Network egress management with per-binary rules, deny inspection from the gateway's own decision log, and waits for the supervisor to report the applied revision.
- `pi install npm:pi-extension-openshell` packaging, with the SDK and `yaml` as runtime dependencies.
