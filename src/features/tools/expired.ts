/**
 * "kotlin-lsp has expired — Update": JetBrains preview builds stop starting once their date
 * passes, and the backend then stops restarting them. One already running keeps its process but
 * stops serving after a short grace period; its status says so. Offer the latest release instead.
 * A managed copy comes before `PATH` (Homebrew), so installing it also replaces one found there.
 */
import { executeAction } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { installTool, refreshTools, SETTINGS_PAGE_ID, toolByName } from "./store";

export const isExpiredBuild = (message: string | null) => !!message && /This build of .+ has expired/.test(message);

export const expiredKey = (name: string) => `lsp-expired-${name}`;

/** `running`: the build expired while running, so it still serves for a short while. */
export async function promptUpdateExpired(name: string, running = false) {
  await refreshTools();
  const tool = toolByName(name);
  const display = tool?.displayName ?? name;
  const key = expiredKey(name);
  const installable = tool?.canInstall && (tool.status === "installed" || tool.status === "onPath");
  notifications().notify({
    group: "lsp",
    level: "warning",
    title: tx`${display} has expired`,
    body: running
      ? !installable
        ? tx`This build of ${display} has expired and stops working soon. Choose a newer build in Language Servers.`
        : tool.status === "installed"
          ? tx`This build of ${display} has expired and stops working soon. Update it to the latest release?`
          : tx`This build of ${display} has expired and stops working soon. Install the latest release for the IDE? It is used instead of ${tool.path ?? tool.command}.`
      : !installable
        ? tx`This build of ${display} no longer starts. Choose a newer build in Language Servers.`
        : tool.status === "installed"
          ? tx`This build of ${display} no longer starts. Update it to the latest release?`
          : tx`This build of ${display} no longer starts. Install the latest release for the IDE? It is used instead of ${tool.path ?? tool.command}.`,
    key,
    sticky: true,
    actions: [
      ...(installable
        ? [
            {
              label: tool.status === "installed" ? "Update" : "Install Latest",
              run: () => void installTool(name, { notificationKey: key }),
            },
          ]
        : []),
      { label: "Language Servers…", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) },
    ],
  });
}

export function installExpiredServerPrompts(): () => void {
  // A running instance's status repeats its message on every Ready ⇄ Busy change: ask once.
  const asked = new Set<number>();
  return onIdeEvent("languageServer", (e) => {
    if (e.status === "starting") asked.delete(e.server);
    if (!isExpiredBuild(e.message)) return;
    if (e.status === "crashed") void promptUpdateExpired(e.name);
    else if ((e.status === "ready" || e.status === "busy") && !asked.has(e.server)) {
      asked.add(e.server);
      void promptUpdateExpired(e.name, true);
    }
  });
}
