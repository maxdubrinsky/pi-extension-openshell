import { defineFacet } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { OPENSHELL_SWITCHES, OpenShellToolsKind } from "./contract.ts";
import { openshellPlugin } from "./plugin.ts";

const Switches = openshellPlugin.thingValue(OpenShellToolsKind, "switches", switchesValue(OPENSHELL_SWITCHES));

export default defineFacet((host) => {
  serveToolSwitches(host, OpenShellToolsKind, OPENSHELL_SWITCHES, Switches);
});
