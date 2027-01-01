/**
 * Settings › Plugins for the standalone Settings window: registers the Plugins
 * page, projects plugin commands/keymaps/settings/themes/snippets/templates,
 * and follows plugin updates without pulling in CodeMirror editor extensions.
 */
import type { PluginEvent } from "@/bindings";
import type { DialogDecl } from "./views/dialog";
import { deliverViewMessage } from "./views/viewStore";
import { useFormFactor } from "@/platform/formFactor";
import { isMacHost, registerExtensionBindings } from "@/platform/keymap";
import { languageListChanged } from "@/platform/languageList";
import { lazyComponent, lazyWhen } from "@/ui";
import { registerOverlay, registerSettingsPage } from "@/workbench/contributions";
import { pluginsBackend } from "./backend";
import { provideConsentDialog, usePending } from "./consentQueue";
import { usePluginIssueReport } from "./reportIssueStore";
import { defineCoreUiPoints, pluginActionId } from "./corePoints";
import { trackIconTheme } from "./iconThemes";
import { useIntellijThemesDialog } from "./intellijThemesDialogStore";
import { defineUiPoint } from "./projection";
import { refreshRunTargets, startRunTargets } from "./runTargets";
import { projectSettings, type SettingsDecl } from "./settings";
import { refreshPlugins, setActivePluginTheme, SETTINGS_PAGE_ID } from "./store";
import { defineTemplateUiPoints } from "./templatePoints";
import { providePluginThemePreviews, syncPluginProjection, trackPluginTheme } from "./themeRuntime";

const ConsentDialogHost = lazyWhen(
  () => usePending((s) => s.queue.length > 0),
  () => import("./consent").then((m) => m.ConsentDialogHost),
);

const ReportPluginIssueDialogHost = lazyWhen(
  () => usePluginIssueReport((s) => s.draft !== null),
  () => import("./ReportPluginIssueDialog").then((m) => m.ReportPluginIssueDialogHost),
);

export function registerPluginsPage(): () => void {
  // Plugins are installed and managed on the desktop a phone is paired with.
  if (useFormFactor.getState().formFactor === "phone") return () => {};
  return registerSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: "Plugins",
    // After Editor, as in IntelliJ IDEA.
    order: 250,
    bleed: true,
    keywords: ["plugin", "extension", "wasm", "install", "theme", "marketplace"],
    component: lazyComponent(() => import("./PluginsPage").then((m) => m.PluginsPage)),
  });
}

const useIntellijThemesOpen = () => useIntellijThemesDialog((s) => s.open);
export const IntellijThemesDialogHost = lazyWhen(useIntellijThemesOpen, () =>
  import("./IntellijThemesDialog").then((m) => m.IntellijThemesDialogHost),
);

interface KeymapDecl {
  command: string;
  key: string;
  mac?: string | null;
  when?: string | null;
}

const VIEW_ONLY_POINTS: ReadonlyArray<[string, string]> = [
  ["menus", "Menus"],
  ["statusBar", "Status Bar Items"],
  ["views", "Tool Windows"],
  ["customEditors", "Editors"],
  ["editorPanels", "Editor Panels"],
  ["overlays", "Overlays"],
  ["progressBar", "Progress Bars"],
  ["caretEffects", "Caret Effects"],
  ["runConfigTypes", "Run Configuration Types"],
  ["runAnything", "Run Anything"],
  ["markerIcons", "Marker Icons"],
  ["fileIcons", "File Icons"],
  ["commitChecks", "Commit Checks"],
  ["urlHandlers", "URL Handlers"],
];

/** Keep the webview runtime out of Settings until a page action opens a dialog. */
export function projectSettingsDialog(pluginId: string, decl: DialogDecl): () => void {
  let disposed = false;
  let remove: (() => void) | undefined;
  const off = pluginsBackend().onEvent((e) => {
    if ((e.type !== "revealView" && e.type !== "viewMessage") || e.pluginId !== pluginId || e.view !== decl.id) return;
    if (e.type === "viewMessage") {
      deliverViewMessage(pluginId, decl.id, e.message);
      return;
    }
    void import("./views/dialog").then(({ projectDialog, openPluginDialog }) => {
      if (disposed) return;
      remove ??= projectDialog(pluginId, decl);
      openPluginDialog(pluginId, decl.id, e.anchor ?? null);
    });
  });
  return () => {
    disposed = true;
    off();
    remove?.();
  };
}

function defineSettingsUiPoints(): () => void {
  const disposers = [
    defineCoreUiPoints(),
    defineTemplateUiPoints(),
    defineUiPoint<KeymapDecl>("keymaps", {
      title: "Shortcuts",
      project: ({ pluginId, decl }) =>
        decl.key === "Escape" && decl.when
          ? undefined
          : registerExtensionBindings(pluginActionId(pluginId, decl.command), [
              isMacHost() ? (decl.mac ?? decl.key) : decl.key,
            ]),
    }),
    defineUiPoint<SettingsDecl>("settings", {
      title: "Settings",
      project: ({ pluginId, decl }) => projectSettings(pluginId, decl),
    }),
    defineUiPoint<DialogDecl>("dialogs", {
      title: "Dialogs",
      project: ({ pluginId, decl }) => projectSettingsDialog(pluginId, decl),
    }),
    ...VIEW_ONLY_POINTS.map(([point, title]) => defineUiPoint(point, { title })),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

function followSettingsPluginChanges(): () => void {
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  const off = pluginsBackend().onEvent((e) => {
    switch (e.type) {
      case "runTargetsChanged":
        void refreshRunTargets(false).catch(() => {});
        break;
      case "commandsChanged":
        if (!refreshTimer) {
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            void refreshPlugins();
          }, 30);
        }
        break;
      case "themeChanged":
        setActivePluginTheme(e.theme);
        break;
      case "languagesChanged":
        languageListChanged();
        break;
      default:
        break;
    }
  });
  return () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    off();
  };
}

/** What a settings-page action can raise here: its questions and its result balloon. */
const ACTION_REQUESTS = new Set(["notification", "failureNotice", "promptRequested", "promptClosed", "promptWaiting"]);

/**
 * A page action asks the user and reports its result in this window, which has no plugin
 * bridge: answer those with the runtime UI, pulled in when the first request arrives.
 */
function startPluginActionRequests(): () => void {
  const queued: PluginEvent[] = [];
  let handle: ((e: PluginEvent) => boolean) | undefined;
  return pluginsBackend().onEvent((e) => {
    if (!ACTION_REQUESTS.has(e.type)) return;
    if (handle) return void handle(e);
    queued.push(e);
    void import("./runtimeUi").then(({ handlePluginRequest }) => {
      handle = handlePluginRequest;
      queued.splice(0).forEach((q) => handle?.(q));
    });
  });
}

export function activateSettingsPages(): () => void {
  const disposers = [
    registerPluginsPage(),
    registerOverlay({ id: "plugins.consent", component: ConsentDialogHost }),
    registerOverlay({ id: "plugins.reportIssue", component: ReportPluginIssueDialogHost }),
    registerOverlay({ id: "plugins.intellijThemes", component: IntellijThemesDialogHost }),
    provideConsentDialog(),
    defineSettingsUiPoints(),
    followSettingsPluginChanges(),
    startRunTargets(false),
    startPluginActionRequests(),
    syncPluginProjection(),
    trackPluginTheme(),
    providePluginThemePreviews(),
    trackIconTheme(),
  ];
  void refreshPlugins();
  return () => disposers.reverse().forEach((d) => d());
}
