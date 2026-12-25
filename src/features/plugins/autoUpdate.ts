/**
 * System Settings › Updates › Plugins: what happens when the daily marketplace read finds newer
 * versions of installed plugins — announced, or, with automatic downloads on, downloaded and
 * installed the next time the IDE starts. Nothing is installed without asking except at startup,
 * and then only updates that need nothing confirmed.
 */
import type { DownloadedPluginUpdate, PluginUpdate } from "@/bindings";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { pluginsBackend } from "./backend";
import { compareVersions, installPluginFrom } from "./store";

/** The notice offering downloaded updates, until they are installed. */
const READY_NOTICE = "plugins.updates.ready";

type Offered = readonly { id: string; version: string }[];
/** What each update notice offers, until it is installed. */
const offers = new Map<string, Offered>();

export function offerUntilInstalled(key: string, updates: Offered) {
  offers.set(key, updates);
}

/** Hides each update notice whose updates are all installed in `plugins`. */
export function expireInstalledOffers(plugins: readonly { id: string; version: string }[]) {
  for (const [key, updates] of offers) {
    const installed = updates.every((u) => {
      const plugin = plugins.find((p) => p.id === u.id);
      return !!plugin && compareVersions(plugin.version, u.version) >= 0;
    });
    if (!installed) continue;
    offers.delete(key);
    notifications().expire?.(key);
  }
}

export function pluginUpdateSettings(): { check: boolean; download: boolean } {
  const general = useProject.getState().settings?.general;
  return { check: general?.autoCheckPluginUpdates !== false, download: general?.autoDownloadPluginUpdates === true };
}

const describe = (updates: readonly { name: string; version: string }[]) =>
  updates.map((u) => `${u.name} ${u.version}`).join(", ");

/** Install All: each downloaded update after the other, with its install page when it asks something. */
async function installAll(updates: readonly DownloadedPluginUpdate[]) {
  for (const u of updates) await installPluginFrom(u.dir);
}

/**
 * Downloads `updates` one after another and offers to install those downloaded (they are
 * installed at the next start otherwise). Resolves with the updates whose download failed.
 */
export async function downloadPluginUpdates(updates: readonly PluginUpdate[]): Promise<PluginUpdate[]> {
  const downloaded: DownloadedPluginUpdate[] = [];
  for (const u of updates) {
    try {
      const update = await pluginsBackend().downloadUpdate(u.id);
      if (update) downloaded.push(update);
    } catch {
      // Offered as available instead.
    }
  }
  if (downloaded.length) {
    const list = describe(downloaded);
    offerUntilInstalled(READY_NOTICE, downloaded);
    notifications().notify({
      key: READY_NOTICE,
      group: "plugins",
      level: "info",
      title: "Plugin updates are ready to install",
      body: tx`${list}. They are installed the next time OpenIDEA starts.`,
      actions: [{ label: "Install All", run: () => void installAll(downloaded) }],
    });
  }
  return updates.filter((u) => !downloaded.some((d) => d.id === u.id));
}

/**
 * At startup, installs the plugin updates downloaded ahead (the first window of the run does).
 * An update that would ask something (new permissions, another signer) is not installed: a
 * notice offers it.
 */
export async function installDownloadedPluginUpdates(): Promise<DownloadedPluginUpdate[]> {
  let pending: DownloadedPluginUpdate[];
  try {
    pending = await pluginsBackend().takeDownloadedUpdates();
  } catch {
    return [];
  }
  const installed: DownloadedPluginUpdate[] = [];
  const confirm: DownloadedPluginUpdate[] = [];
  for (const u of pending) {
    if (await installPluginFrom(u.dir, { quiet: true, onNeedsConsent: () => confirm.push(u) })) installed.push(u);
  }
  if (installed.length) {
    notifications().notify({ group: "plugins", level: "info", title: "Plugins updated", body: describe(installed) });
  }
  if (confirm.length) {
    offerUntilInstalled(READY_NOTICE, confirm);
    notifications().notify({
      key: READY_NOTICE,
      group: "plugins",
      level: "info",
      title: "Plugin updates need your confirmation",
      body: describe(confirm),
      actions: [{ label: "Review", run: () => void installAll(confirm) }],
    });
  }
  return installed;
}

/** Window start: installs what was downloaded ahead (only the first window of the run gets any). */
export function installDownloadedUpdatesAtStart(): () => void {
  void installDownloadedPluginUpdates();
  return () => {};
}
