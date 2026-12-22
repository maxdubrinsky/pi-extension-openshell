import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, TerminalIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { OPENSHELL_SWITCHES, OpenShellToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  switchesPage(self, OpenShellToolsKind, {
    makeRow: CheckRow,
    title: messages.message("kindTitle"),
    icon: TerminalIcon,
    switches: OPENSHELL_SWITCHES,
    note: messages.message("toolsNote"),
    hiddenLine: messages.message("toolsHidden"),
    labels: {
      status: { label: messages.message("toolStatus") },
      list: { label: messages.message("toolList") },
      create: { label: messages.message("toolCreate") },
      exec: { label: messages.message("toolExec") },
      jobs: { label: messages.message("toolJobs") },
      logs: { label: messages.message("toolLogs") },
      lifecycle: { label: messages.message("toolLifecycle") },
      delete: { label: messages.message("toolDelete") },
      forward: { label: messages.message("toolForward") },
      policy: { label: messages.message("toolPolicy") },
      providers: { label: messages.message("toolProviders") },
      templates: { label: messages.message("toolTemplates") },
      egress: { label: messages.message("toolEgress") },
    },
  });
});
