/**
 * Settings › Settings Sync › Sync Now: sends the IDE state kept in localStorage and the installed
 * plugins along with the sync, writes back what the merge changed, and offers the plugins other
 * computers have (`plugins.installFromMarket` installs them, asking for each).
 */
import { executeAction, type Action } from "@/platform/actions";
import { call, commands, isTauri, onIdeEvent, type SettingsSyncMode } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import { pickItems } from "@/workbench/inputDialogs";
import { exportedStorage, isExported } from "./projectActions";

/** localStorage keys by sync category; everything else exported with the settings is `ui`. */
const TEMPLATES = ["openidea.emmet.", "openidea.liveTemplates.", "openidea.fileTemplates.", "openidea.postfix."];
const MACROS = "openidea.macros.";

function storageCategory(key: string): "templates" | "macros" | "ui" {
  if (TEMPLATES.some((p) => key.startsWith(p))) return "templates";
  return key.startsWith(MACROS) ? "macros" : "ui";
}

/** The entries of each category; project-scoped ones (`…:<path>`) stay on this machine. */
export function syncedStorage(storage: Record<string, string> = exportedStorage()) {
  const out: Record<"templates" | "macros" | "ui", Record<string, string>> = { templates: {}, macros: {}, ui: {} };
  for (const [key, value] of Object.entries(storage)) if (!key.includes(":")) out[storageCategory(key)][key] = value;
  return out;
}

type Entries = Partial<Record<string, Record<string, string>>>;

/**
 * Replaces the entries of the categories the sync changed, except those changed here since
 * `sent` was read for the sync: the next sync takes those.
 */
export function writeSyncedStorage(changed: Entries, sent: Entries, storage: Storage) {
  const untouched = (key: string) => storage.getItem(key) === (sent[storageCategory(key)]?.[key] ?? null);
  for (const key of Object.keys(exportedStorage(storage)))
    if (
      !key.includes(":") &&
      changed[storageCategory(key)] &&
      !(key in changed[storageCategory(key)]!) &&
      untouched(key)
    )
      storage.removeItem(key);
  for (const entries of Object.values(changed))
    for (const [key, value] of Object.entries(entries ?? {}))
      if (isExported(key) && !key.includes(":") && untouched(key))
        try {
          storage.setItem(key, value);
        } catch {
          /* storage full */
        }
}

async function chooseMode(): Promise<SettingsSyncMode | null> {
  const { button } = await ask({
    title: tx("Settings Sync"),
    body: tx("The repository already holds settings. What should happen to the settings on this computer?"),
    buttons: [
      { id: "merge", label: tx("Merge"), primary: true },
      { id: "replaceLocal", label: tx("Use the Repository's") },
      { id: "replaceRemote", label: tx("Use This Computer's") },
    ],
  });
  return button === "merge" || button === "replaceLocal" || button === "replaceRemote" ? button : null;
}

/**
 * Settings Sync's overwrite entries: confirm what the overwrite drops, then sync in that mode.
 * `confirmed` skips the prompt when the caller already asked in its own window (the Settings
 * window confirms locally so the dialog is not hidden behind it in the project window).
 */
async function overwriteSettings(mode: SettingsSyncMode, confirmed = false) {
  const local = mode === "replaceLocal";
  if (!confirmed) {
    const { button } = await ask({
      title: tx("Settings Sync"),
      body: local
        ? tx(
            "Replace the settings on this computer with the ones in the repository? Changes made here since the last sync are lost. Passwords, paths and other machine-specific settings stay on this computer.",
          )
        : tx(
            "Replace the settings in the repository with this computer's? Settings only other computers have are removed from the repository. Those computers keep their values and may push them back on their next sync.",
          ),
      buttons: [{ id: "ok", label: local ? tx("Overwrite This Computer") : tx("Overwrite Repository"), primary: true }],
      focusCancel: true,
    });
    if (button !== "ok") return;
  }
  await syncSettings({ auto: false, mode });
}

/** The plugins installed here (`id → name`), not development or linked ones. */
async function installedPlugins(): Promise<Record<string, string>> {
  const { plugins } = await call(commands.pluginList());
  return Object.fromEntries(plugins.filter((p) => p.source === "installed").map((p) => [p.id, p.name]));
}

async function syncRequest() {
  const plugins = await installedPlugins();
  markPluginsHandled(Object.keys(plugins));
  return { ...syncedStorage(), plugins };
}

/** Plugins the user answered an offer for, or had installed here: never offered again. */
const HANDLED_PLUGINS = "openidea.settingsSync.handledPlugins";

function handledPlugins(storage: Storage): string[] {
  try {
    const saved: unknown = JSON.parse(storage.getItem(HANDLED_PLUGINS) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function pendingPlugins(ids: string[], storage: Storage = localStorage): string[] {
  const handled = handledPlugins(storage);
  return ids.filter((id) => !handled.includes(id));
}

export function markPluginsHandled(ids: string[], storage: Storage = localStorage) {
  const fresh = pendingPlugins(ids, storage);
  if (fresh.length) storage.setItem(HANDLED_PLUGINS, JSON.stringify([...handledPlugins(storage), ...fresh]));
}

/** What the last offer of this run listed, so automatic syncs don't repeat it. */
let lastOffer = "";

/**
 * Offers every pending plugin of `elsewhere` that the marketplace can install here, named as
 * the marketplace names it (the repository's names are not trusted). One stays pending until
 * the user answers: closing the notification, or losing it, does not count.
 */
export async function offerPlugins(elsewhere: string[], auto: boolean) {
  const pending = pendingPlugins(elsewhere);
  if (!pending.length) return;
  let listing;
  try {
    listing = await call(commands.pluginMarket(true)).catch(() => call(commands.pluginMarket(false)));
  } catch {
    return;
  }
  const available = listing.filter((p) => pending.includes(p.id) && p.compatible && !p.installed);
  // What can't be installed now (a stale or empty listing, another version) stays pending.
  const ids = available.map((p) => p.id).sort();
  if (!ids.length || (auto && ids.join() === lastOffer)) return;
  lastOffer = ids.join();
  const install = async () => {
    const picked = await pickItems({
      title: tx("Install Plugins from Other Computers"),
      items: available.map((p) => ({ key: p.id, label: `${p.name} (${p.id})` })),
      multiple: true,
    });
    if (!picked) return;
    // The unpicked are declined; a picked one stays pending until it is installed.
    markPluginsHandled(ids.filter((id) => !picked.includes(id)));
    if (picked.length) void executeAction("plugins.installFromMarket", picked);
  };
  const pluginNames = available.map((p) => p.name).join(", ");
  notifications().notify({
    level: "info",
    title: "Plugins from your other computers",
    body: tx`Not installed here: ${pluginNames}`,
    key: "app.settingsSyncPlugins",
    sticky: true,
    actions: [
      { label: tx("Install…"), run: () => void install() },
      {
        label: tx("Ignore These Plugins"),
        run: () => {
          markPluginsHandled(ids);
          notifications().expire?.("app.settingsSyncPlugins");
        },
      },
    ],
  });
}

let running = false;
/** A change came in while a sync ran: sync again after it. */
let changedWhileRunning = false;

const syncNowAction = () => ({ label: tx("Sync Now"), run: () => void executeAction("file.syncSettings") });

/** Sync Now, or an automatic sync: that one never asks and stays quiet when nothing changed. */
async function syncSettings({ auto, mode }: { auto: boolean; mode?: SettingsSyncMode }) {
  if (running) return;
  running = true;
  try {
    let sent = await syncRequest();
    // Only Sync Now may ask for credentials; automatic syncs use saved ones.
    let outcome = await call(commands.settingsSyncNow(sent, mode ? { mode, target: "" } : null, !auto));
    if (outcome.result.needsChoice) {
      if (auto) {
        notifications().notify({
          level: "info",
          title: "Settings Sync is waiting for you",
          body: tx("The repository already holds settings. Sync Now to choose what happens to this computer's."),
          key: "app.settingsSync",
          sticky: true,
          actions: [syncNowAction()],
        });
        return;
      }
      const mode = await chooseMode();
      if (!mode) return;
      sent = await syncRequest();
      const answer = { mode, target: outcome.result.target ?? "" };
      outcome = await call(commands.settingsSyncNow(sent, answer, true));
    }
    const { result, settings } = outcome;
    if (settings) useProject.setState({ settings });
    const storageChanged = Object.keys(result.storage).length > 0;
    if (storageChanged) writeSyncedStorage(result.storage, sent, localStorage);
    void offerPlugins(Object.keys(result.pluginsElsewhere), auto);
    if (auto && !settings && !storageChanged && !result.overwritten.length) return;
    const settingsList = result.overwritten.join(", ");
    const notes = [
      settingsList && tx`Changed on both computers, kept this computer's value: ${settingsList}`,
      storageChanged && tx("Restart to apply synced templates, macros, layouts and view options."),
    ].filter(Boolean);
    notifications().notify({
      level: "info",
      title: "Settings synced",
      body: notes.length ? notes.join(" ") : undefined,
      key: "app.settingsSync",
      sticky: storageChanged,
      actions: storageChanged ? [{ label: tx("Restart"), run: () => void executeAction("app.restart") }] : undefined,
    });
  } catch (e) {
    notifications().notify({
      level: auto ? "warning" : "error",
      title: "Cannot sync settings",
      body: e instanceof Error ? e.message : String(e),
      key: "app.settingsSync",
      actions: auto ? [syncNowAction()] : undefined,
    });
  } finally {
    running = false;
    if (changedWhileRunning) {
      changedWhileRunning = false;
      void autoSync(CHANGE_WINDOW, true);
    }
  }
}

const LAST_AUTO_SYNC = "openidea.settingsSync.lastAuto";
/** Startup syncs of windows opened within this time of each other run once. */
const STARTUP_WINDOW = 60_000;
/** Every window hears a settings change; one of them syncs. */
const CHANGE_WINDOW = 5_000;
const CHANGE_DELAY = 30_000;

/** Whether this window runs the automatic sync, claiming it from the other windows if so. */
export function claimAutoSync(within: number, now = Date.now(), storage: Storage = localStorage): boolean {
  const last = Number(storage.getItem(LAST_AUTO_SYNC) ?? 0);
  // A time ahead of now (the clock went back) has expired too.
  if (last <= now && now - last < within) return false;
  storage.setItem(LAST_AUTO_SYNC, String(now));
  return true;
}

const autoSyncOn = () => {
  const sync = useProject.getState().settings?.settingsSync;
  const target = sync?.backend === "webdav" ? sync.webdavUrl : sync?.repository;
  return !!sync?.auto && !!target?.trim();
};

/**
 * An automatic sync, unless another window just ran one. After a change (`changedOnly`) it
 * first asks, without the network, whether anything that syncs changed.
 */
async function autoSync(within: number, changedOnly: boolean) {
  if (!autoSyncOn()) return;
  if (running) {
    changedWhileRunning ||= changedOnly;
    return;
  }
  const changed = async () => call(commands.settingsSyncHasLocalChanges(await syncRequest()));
  if (changedOnly && !(await changed().catch(() => true))) return;
  if (running) {
    changedWhileRunning ||= changedOnly;
    return;
  }
  if (claimAutoSync(within)) await syncSettings({ auto: true });
}

/** Syncs on startup and after the settings change, while Sync automatically is on. */
export function installAutoSync(): () => void {
  if (!isTauri()) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  const startup = () => {
    if (started || !useProject.getState().settings) return;
    started = true;
    void autoSync(STARTUP_WINDOW, false);
  };
  const unsubscribe = useProject.subscribe(startup);
  startup();
  const off = onIdeEvent("settingsChanged", () => {
    clearTimeout(timer);
    timer = setTimeout(() => void autoSync(CHANGE_WINDOW, true), CHANGE_DELAY);
  });
  return () => {
    unsubscribe();
    off();
    clearTimeout(timer);
  };
}

export function settingsSyncActions(): Action[] {
  return [
    {
      id: "file.syncSettings",
      title: "Sync Settings Now",
      category: "File",
      keywords: ["settings sync", "settings repository", "gist", "manage ide settings"],
      run: () =>
        isTauri()
          ? syncSettings({ auto: false })
          : notifications().notify({ level: "warning", title: "This needs the desktop app" }),
    },
    {
      id: "file.syncSettingsReplaceLocal",
      title: "Overwrite This Computer's Settings…",
      category: "File",
      icon: "download",
      keywords: ["settings sync", "force fetch", "overwrite", "repository"],
      run: ({ arg }) =>
        isTauri()
          ? overwriteSettings("replaceLocal", arg === true)
          : notifications().notify({ level: "warning", title: "This needs the desktop app" }),
    },
    {
      id: "file.syncSettingsReplaceRemote",
      title: "Overwrite Repository Settings…",
      category: "File",
      icon: "export",
      keywords: ["settings sync", "force push", "overwrite", "repository"],
      run: ({ arg }) =>
        isTauri()
          ? overwriteSettings("replaceRemote", arg === true)
          : notifications().notify({ level: "warning", title: "This needs the desktop app" }),
    },
  ];
}
