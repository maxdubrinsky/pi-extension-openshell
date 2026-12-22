import { randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT, contribute, defineFacet, forbidden, untilAborted, withTicks } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { WorkerBusy } from "@earendil-works/pi-roam/v1/worker";
import {
  HeldThings,
  type HeldThing,
  type Holding,
  SessionHarness,
  switchedTools,
  switchesTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { OPENSHELL_SWITCHES, OpenShellToolsKind } from "./contract.ts";
import { openshellPlugin } from "./plugin.ts";
import { openShellTools } from "./tools.ts";

const DESCRIPTION =
  "OpenShell sandboxes: isolated environments under a filesystem and network policy, to run commands and agents in.";

const INSTRUCTIONS = [
  "Every tool answers `{ text, details }`: `text` reads like command output, `details` holds its values. A command that exits nonzero answers too: check `details.exitCode`.",
  "The gateway is the one configured on the machine Pi's server runs on (This device), and your session's agents need Work there.",
  "A `policy_file` is read where your conversation works. Background job logs and forwarded ports are on This device: when you work on another machine, read a job's output with the jobs tool.",
  "Your own bash is not routed into a sandbox: run sandboxed commands with the exec tool.",
  "Jobs and forwards end when this session's worker restarts.",
].join("\n");

export default defineFacet((host, self) => {
  switchesTools(self, OpenShellToolsKind, {
    description: DESCRIPTION,
    instructions: INSTRUCTIONS,
    names: OPENSHELL_SWITCHES,
    seed: "OpenShell",
  });
  contribute(host, openshellPlugin.id("agent"), (self) => {
    const held = self.registry(HeldThings);
    const harness = self.registry(SessionHarness);
    const open = self.writable(0);
    self.contribute(WorkerBusy, open);
    let live = true;
    const { tools, close } = openShellTools({
      admit: () => {
        if (!mayWorkOnThisDevice(held.value)) {
          throw forbidden("openshell: the gateway's credentials are This device's, and your session's agents may not work there");
        }
      },
      wake: (conversation, text) => {
        const input = {
          text,
          requestId: randomUUID(),
          author: { kind: "plugin", plugin: openshellPlugin.name, name: "OpenShell" },
          whenBusy: "followUp",
        } as const;
        harness.value
          ?.submit(conversation, input, BACKGROUND_CONTEXT)
          .catch((error: unknown) => console.error("openshell: a job's news did not reach its conversation", error));
      },
      onOpen: (count) => {
        if (live) open.set(count);
      },
    });
    switchedTools(self, OpenShellToolsKind, tools);
    self.onLive(async (ctx) => {
      try {
        await untilAborted(ctx);
      } finally {
        live = false;
        await close();
      }
    });
  });
});

/** Decided by the references as they are at the call, not by the grants the holding was published with. */
function mayWorkOnThisDevice(holding: Holding | undefined | null): boolean {
  if (!holding) return false;
  for (const things of holding.things.values()) {
    for (const thing of things) {
      if (thing.kind !== ThisDevice.name || thing.ref.state.value.kind !== "live") continue;
      if (withTicks((thing as HeldThing<typeof ThisDevice>).ref, "work") !== undefined) return true;
    }
  }
  return false;
}
