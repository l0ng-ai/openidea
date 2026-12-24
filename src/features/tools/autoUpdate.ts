/**
 * System Settings › Updates › Language Servers: looks for newer versions of the tools the IDE
 * installed once a day while it runs, and announces each new version once — as available, or,
 * with automatic downloads on, as downloaded and installed the next time the IDE starts. Nothing
 * is installed without asking except at startup, which installs what was downloaded.
 */
import type { ToolUpdate } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { backgroundRequestsBlocked } from "@/platform/backgroundRequests";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import {
  describeUpdates,
  downloadToolUpdate,
  installDownloadedToolUpdates,
  installTool,
  loadToolUpdates,
  refreshTools,
  SETTINGS_PAGE_ID,
  toolByName,
  useTools,
} from "./store";

/** After startup has settled: a lookup goes to every tool's registry. */
export const FIRST_LOOK_MS = 60_000;
/** How often a window asks whether the last lookup is a day old (`UPDATES_EVERY_MS` decides). */
export const LOOK_EVERY_MS = 60 * 60 * 1000;

/** The version of each tool announced last, shared by the windows: each one is announced once. */
const ANNOUNCED_KEY = "openidea.tools.updates.announced.v1";

function announced(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(ANNOUNCED_KEY) ?? "{}") as unknown;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function markAnnounced(updates: readonly ToolUpdate[]) {
  try {
    const seen = announced();
    for (const u of updates) seen[u.name] = u.latest;
    localStorage.setItem(ANNOUNCED_KEY, JSON.stringify(seen));
  } catch {
    // Storage unavailable: the update may be announced again.
  }
}

/** `toolDownloads.autoCheckUpdates` (on unless switched off) and `toolDownloads.autoDownloadUpdates`. */
export function toolUpdateSettings(): { check: boolean; download: boolean } {
  const downloads = useProject.getState().settings?.toolDownloads;
  return { check: downloads?.autoCheckUpdates !== false, download: downloads?.autoDownloadUpdates === true };
}

const installAll = (updates: readonly ToolUpdate[]) => {
  for (const u of updates) void installTool(u.name);
};

function notifyAvailable(available: readonly ToolUpdate[]) {
  notifications().notify({
    group: "tools",
    level: "info",
    title: "Language server updates are available",
    body: describeUpdates(available, "available"),
    key: "tools-updates-available",
    actions: [
      { label: "Update", run: () => installAll(available) },
      { label: "Language Servers…", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) },
    ],
  });
}

/**
 * Downloads `updates` one after another, then offers to install those downloaded (they are
 * installed at the next start otherwise). npm and failed downloads stay available on request.
 */
async function downloadAndOffer(updates: readonly ToolUpdate[]): Promise<ToolUpdate[]> {
  const downloaded: ToolUpdate[] = [];
  for (const u of updates) {
    // oxlint-disable-next-line no-await-in-loop -- downloads take turns in the download queue anyway
    const done = await downloadToolUpdate(u.name);
    if (done) downloaded.push(done);
  }
  if (downloaded.length) {
    const list = describeUpdates(downloaded, "available");
    notifications().notify({
      group: "tools",
      level: "info",
      title: "Language server updates are ready to install",
      body: tx`${list}. They are installed the next time OpenIDEA starts.`,
      key: "tools-updates-downloaded",
      actions: [{ label: "Install All", run: () => installAll(downloaded) }],
    });
  }
  const available = updates.filter((u) => !downloaded.some((d) => d.name === u.name));
  if (available.length) notifyAvailable(available);
  return downloaded;
}

/** Announces the updates not announced yet: downloaded first when automatic downloads are on. */
export async function announceToolUpdates(found: readonly ToolUpdate[]): Promise<void> {
  const seen = announced();
  const fresh = found.filter((u) => seen[u.name] !== u.latest);
  if (!fresh.length) return;
  markAnnounced(fresh);
  if (!useTools.getState().loaded) await refreshTools();
  if (toolUpdateSettings().download) await downloadAndOffer(fresh);
  else notifyAvailable(fresh);
}

/**
 * Language Servers › Download Release Updates: downloads release archives regardless of the automatic
 * download setting, then offers to install them all.
 */
export function downloadAllToolUpdates(): Promise<ToolUpdate[]> {
  const updates = Object.values(useTools.getState().updates).filter((u) => toolByName(u.name)?.installMethod !== "npm");
  markAnnounced(updates);
  return downloadAndOffer(updates);
}

/** One look: a lookup when the last one is a day old and checking is on, then its announcement. */
export async function lookForToolUpdates(now = Date.now()): Promise<void> {
  if (!toolUpdateSettings().check || backgroundRequestsBlocked()) return;
  const found = await loadToolUpdates(now);
  if (found) await announceToolUpdates(found);
}

/**
 * At startup, installs the updates downloaded ahead; then looks for updates a minute later and
 * every hour after, which looks up again once the last lookup is a day old.
 */
export function installToolUpdates(): () => void {
  void installDownloadedToolUpdates();
  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void lookForToolUpdates();
    interval = setInterval(() => void lookForToolUpdates(), LOOK_EVERY_MS);
  }, FIRST_LOOK_MS);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
