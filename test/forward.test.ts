import assert from "node:assert/strict";
import { test } from "node:test";

import { forwardOptions } from "../src/tools/exec.ts";

test("forward options include the target port, local port, and workspace", () => {
  const options = forwardOptions({ target_port: 8080, local_port: 9000 }, "default");
  assert.equal(options.targetPort, 8080);
  assert.equal(options.localPort, 9000);
  assert.equal(options.workspace, "default");
});

test("forward options omit the half-close idle timeout unless it is set", () => {
  const absent = forwardOptions({ target_port: 8080 }, undefined);
  assert.equal(absent.halfCloseIdleTimeoutSecs, undefined);

  const present = forwardOptions({ target_port: 8080, half_close_idle_secs: 60 }, "ws");
  assert.equal(present.halfCloseIdleTimeoutSecs, 60);
});
