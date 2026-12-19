/**
 * Full plugin host runtime: loaded on demand once at least one plugin is installed,
 * a cached plugin theme is active, Settings › Plugins is opened, or a plugin action runs.
 */
import { registerEditorContribution } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { editorService, registerOverlay } from "@/workbench/contributions";
import { providePluginThemePreviews, startPluginBridge } from "./bridge";
import { ConsentDialogHost, provideConsentDialog } from "./consent";
import { syncPluginExecutors } from "./executors";
import { startIndexedMarkers } from "./indexedMarkers";
import { showInstalledIntellijThemes } from "./intellijThemesDialogStore";
import { pluginLanguageVisuals } from "./languageVisuals";
import { pluginLineMarkerGutter } from "./lineMarkerGutter";
import { startPluginNavigation } from "./navigation";
import { startOneDarkNotice } from "./oneDarkNotice";
import { IntellijThemesDialogHost } from "./settingsPages";
import {
  installAllFromMarket,
  installFromDisk,
  refreshPlugins,
  reloadPlugin,
  updateAllPlugins,
  usePlugins,
} from "./store";
import { startPluginConsoleRules } from "./consoleRules";
import { startPluginDecorations } from "./decorations";
import { startPluginSyntaxDecorations } from "./syntaxDecorations";
import { reviewActions } from "./views/reviewActions";
import { startWorkspaceContains } from "./workspaceContains";

export function activatePluginsRuntime(): () => void {
  const disposers = [
    registerOverlay({ id: "plugins.consent", component: ConsentDialogHost }),
    registerOverlay({ id: "plugins.intellijThemes", component: IntellijThemesDialogHost }),
    provideConsentDialog(),
    providePluginThemePreviews(),
    registerActions([
      ...reviewActions,
      {
        id: "plugins.installFromDisk",
        title: "Install Plugin from Disk…",
        category: "Plugins",
        icon: "plugin",
        keywords: ["extension", "wasm", "plugin.toml"],
        run: async ({ arg }) => {
          await installFromDisk(typeof arg === "string" ? arg : undefined);
        },
      },
      {
        id: "plugins.installFromMarket",
        title: "Install Plugins from Marketplace",
        category: "Plugins",
        hidden: true,
        run: async ({ arg }) => {
          await installAllFromMarket(arg);
        },
      },
      {
        id: "plugins.updateAll",
        title: "Update All Plugins",
        category: "Plugins",
        icon: "plugin",
        keywords: ["upgrade", "marketplace", "new version"],
        run: async () => {
          await updateAllPlugins();
        },
      },
      {
        id: "plugins.importIntellijTheme",
        title: "Import IntelliJ Theme from File…",
        category: "Plugins",
        icon: "plugin",
        keywords: ["intellij", "jetbrains", "theme", "jar", "theme.json", "color scheme"],
        when: "projectOpen",
        run: async ({ arg }) => {
          await (await import("./intellijImport")).importIntellijTheme(typeof arg === "string" ? arg : undefined);
        },
      },
      {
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
        run: () => showInstalledIntellijThemes(),
      },
      {
        id: "plugins.reloadAll",
        title: "Reload Plugins",
        category: "Plugins",
        icon: "refresh",
        keywords: ["dev plugin", "rebuild"],
        run: async () => {
          const ids = usePlugins.getState().plugins.map((p) => p.id);
          for (const id of ids) await reloadPlugin(id);
        },
      },
    ]),
    startPluginBridge(),
    startPluginNavigation(),
    startOneDarkNotice(),
    startIndexedMarkers(),
    startPluginDecorations(),
    startPluginSyntaxDecorations(),
    startPluginConsoleRules(),
    // Plugin custom editors (tab kind) and context menu entries: only load the view
    // runtime once at least one plugin is installed and enabled.
    (() => {
      let alive = true;
      let started = false;
      let stopViewUi: (() => void) | null = null;
      const maybeStart = () => {
        if (started || !usePlugins.getState().plugins.some((p) => p.enabled)) return;
        started = true;
        void import("./uiPoints").then(({ startViewUi }) => {
          if (!alive) return;
          stopViewUi = startViewUi((input) => void editorService().openInput(input));
        });
      };
      const off = usePlugins.subscribe(maybeStart);
      maybeStart();
      return () => {
        alive = false;
        off();
        stopViewUi?.();
      };
    })(),
    // "Run/Debug with <title>" of plugins whose Java agent is bound to an executor.
    syncPluginExecutors(),
    startWorkspaceContains(),
    registerEditorContribution({ id: "plugins.languageFeatures", order: 58, extensions: pluginLanguageVisuals }),
    registerEditorContribution({ id: "plugins.lineMarkers", order: 57, extensions: pluginLineMarkerGutter }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted) void refreshPlugins();
    }),
  ];
  void refreshPlugins();
  return () => disposers.reverse().forEach((d) => d());
}
