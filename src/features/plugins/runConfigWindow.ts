/**
 * Plugin runtime for the standalone Run/Debug Configurations window: projects
 * plugin-contributed run configuration types (`runConfigTypes`), run targets,
 * themes, and icon themes without loading `uiPoints.tsx` or CodeMirror.
 */
import { logError } from "@/platform/errorLog";
import { pluginsBackend } from "./backend";
import { trackIconTheme } from "./iconThemes";
import { defineUiPoint } from "./projection";
import { refreshRunTargets, startRunTargets } from "./runTargets";
import { refreshPlugins, setActivePluginTheme } from "./store";
import { syncPluginProjection, trackPluginTheme } from "./themeRuntime";
import { projectRunConfigType, type RunConfigTypeDecl } from "./views/runConfigForm";

function followRunConfigPluginChanges(): () => void {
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
            void refreshPlugins().catch((e) => logError("cannot refresh run configuration plugins", e));
          }, 30);
        }
        break;
      case "themeChanged":
        setActivePluginTheme(e.theme);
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

export function activateRunConfigPlugins(): () => void {
  const disposers = [
    defineUiPoint<RunConfigTypeDecl>("runConfigTypes", {
      title: "Run Configuration Types",
      project: ({ pluginId, decl }) => projectRunConfigType(pluginId, decl),
    }),
    followRunConfigPluginChanges(),
    startRunTargets(false),
    syncPluginProjection(),
    trackPluginTheme(),
    trackIconTheme(),
  ];
  void refreshPlugins().catch((e) => logError("cannot refresh run configuration plugins", e));
  return () => disposers.reverse().forEach((d) => d());
}
