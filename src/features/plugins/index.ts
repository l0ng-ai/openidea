/**
 * Plugins feature entry point: keeps the heavy plugin host bridge, webview runtime,
 * and editor contributions off cold start until at least one plugin is installed,
 * a cached plugin theme exists, Settings › Plugins opens, or a plugin action runs.
 */
import { batchActionRegistrations, executeAction, getAction, registerActions, type Action } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { lazyComponent } from "@/ui";
import { registerSettingsPage } from "@/workbench/contributions";

const SETTINGS_PAGE_ID = "plugins";
const PLUGIN_THEME_CACHE_KEY = "openidea.pluginTheme";

function hasCachedPluginTheme(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(PLUGIN_THEME_CACHE_KEY) !== null;
  } catch {
    return false;
  }
}

export function activate(): () => void {
  let disposed = false;
  let loaded = false;
  let loading: Promise<void> | null = null;
  let runtimeDisposer: (() => void) | null = null;

  const ensureRuntime = (): Promise<void> => {
    if (loaded || disposed) return Promise.resolve();
    if (loading) return loading;
    loading = import("./runtime")
      .then(({ activatePluginsRuntime }) => {
        if (disposed || loaded) return;
        loaded = true;
        batchActionRegistrations(() => {
          runtimeDisposer = activatePluginsRuntime();
        });
      })
      .catch((e) => {
        loading = null;
        console.error("plugins runtime failed to load", e);
      });
    return loading;
  };

  const stubAction = (meta: Omit<Action, "run">): Action => {
    const run: Action["run"] = async (ctx) => {
      await ensureRuntime();
      if (disposed) return;
      const real = getAction(meta.id);
      if (real && real.run !== run) await real.run(ctx);
    };
    return { ...meta, run };
  };

  const checkInstalled = () => {
    if (loaded || disposed) return;
    void call(commands.pluginList())
      .then((snap) => {
        if (!disposed && !loaded && (snap.plugins.length > 0 || snap.activeTheme !== null || snap.ui.length > 0)) {
          void ensureRuntime();
        }
      })
      .catch(() => {});
  };

  const disposers: Array<() => void> = [];

  if (useFormFactor.getState().formFactor !== "phone") {
    disposers.push(
      registerSettingsPage({
        id: SETTINGS_PAGE_ID,
        title: "Plugins",
        order: 250,
        bleed: true,
        keywords: ["plugin", "extension", "wasm", "install", "theme", "marketplace"],
        component: lazyComponent(async () => {
          await ensureRuntime();
          const m = await import("./PluginsPage");
          return m.PluginsPage;
        }),
      }),
    );
  }

  disposers.push(
    registerActions([
      {
        id: "plugins.settings",
        title: "Plugins…",
        category: "Plugins",
        icon: "plugin",
        keywords: ["extensions", "manage plugins"],
        run: () => void executeAction("file.settings", SETTINGS_PAGE_ID),
      },
      stubAction({
        id: "plugins.installFromDisk",
        title: "Install Plugin from Disk…",
        category: "Plugins",
        icon: "plugin",
        keywords: ["extension", "wasm", "plugin.toml"],
      }),
      stubAction({
        id: "plugins.installFromMarket",
        title: "Install Plugins from Marketplace",
        category: "Plugins",
        hidden: true,
      }),
      stubAction({
        id: "plugins.updateAll",
        title: "Update All Plugins",
        category: "Plugins",
        icon: "plugin",
        keywords: ["upgrade", "marketplace", "new version"],
      }),
      stubAction({
        id: "plugins.importIntellijTheme",
        title: "Import IntelliJ Theme from File…",
        category: "Plugins",
        icon: "plugin",
        keywords: ["intellij", "jetbrains", "theme", "jar", "theme.json", "color scheme"],
        when: "projectOpen",
      }),
      stubAction({
        id: "plugins.importInstalledIntellijTheme",
        title: "Import Theme from JetBrains IDE…",
        category: "Plugins",
        icon: "plugin",
        keywords: [
          "intellij",
          "jetbrains",
          "pycharm",
          "webstorm",
          "android studio",
          "theme",
          "color scheme",
          "migrate",
        ],
        when: "projectOpen",
      }),
      stubAction({
        id: "plugins.reloadAll",
        title: "Reload Plugins",
        category: "Plugins",
        icon: "refresh",
        keywords: ["dev plugin", "rebuild"],
      }),
    ]),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted) checkInstalled();
    }),
  );

  if (hasCachedPluginTheme()) void ensureRuntime();
  else checkInstalled();

  return () => {
    disposed = true;
    batchActionRegistrations(() => {
      disposers.reverse().forEach((d) => d());
      runtimeDisposer?.();
      runtimeDisposer = null;
    });
  };
}
