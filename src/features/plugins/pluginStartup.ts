import type { PluginEvent } from "@/bindings";
import { pluginsBackend } from "./backend";
import { clearUiContributions, syncUiContributions } from "./projection";
import { refreshPlugins, setActivePluginTheme, usePlugins } from "./store";
import { defineProgressBarUiPoint } from "./views/progressBar";
import { deliverViewMessage } from "./views/viewStore";

let runtime: ReturnType<typeof startPluginStartup> | undefined;

function startPluginStartup() {
  const undefine = defineProgressBarUiPoint();
  const apply = ({ ui, plugins }: ReturnType<typeof usePlugins.getState>) =>
    syncUiContributions(
      ui.filter((item) => item.point === "progressBar"),
      plugins,
    );
  apply(usePlugins.getState());
  let stopProjection = usePlugins.subscribe((state, prev) => {
    if (state.ui !== prev.ui || state.plugins !== prev.plugins) apply(state);
  });
  let onEvent: ((event: PluginEvent) => void) | undefined;
  let afterRefresh: (() => void) | undefined;
  let refreshTimer: number | undefined;
  const scheduleRefresh = () => {
    refreshTimer ??= window.setTimeout(() => {
      refreshTimer = undefined;
      void refreshPlugins();
      afterRefresh?.();
    }, 30);
  };
  const stopEvents = pluginsBackend().onEvent((event) => {
    switch (event.type) {
      case "commandsChanged":
        scheduleRefresh();
        break;
      case "themeChanged":
        setActivePluginTheme(event.theme);
        break;
      case "viewMessage":
        deliverViewMessage(event.pluginId, event.view, event.message);
        break;
      default:
        onEvent?.(event);
    }
  });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    runtime = undefined;
    window.removeEventListener("pagehide", dispose);
    window.clearTimeout(refreshTimer);
    stopEvents();
    stopProjection();
    clearUiContributions();
    undefine();
  };
  window.addEventListener("pagehide", dispose, { once: true });
  void refreshPlugins();

  return {
    scheduleRefresh,
    disposeIfEarly: () => {
      if (!onEvent) dispose();
    },
    extend: (project: () => () => void, handler: (event: PluginEvent) => void, refreshed?: () => void) => {
      // Keep existing registrations live while the full projection takes over.
      stopProjection();
      stopProjection = project();
      onEvent = handler;
      afterRefresh = refreshed;
      return dispose;
    },
  };
}

export function pluginStartup() {
  return (runtime ??= startPluginStartup());
}

export function schedulePluginRefresh() {
  runtime?.scheduleRefresh();
}
