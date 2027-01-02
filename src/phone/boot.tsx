import { useEffect, useRef, useState, type ComponentType } from "react";
import { mountWindowRoot } from "../windowBoot";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";
import { registerWorkbenchBanner } from "@/workbench/contributions";
import { applyThemeAttributes, prefersLight, STARTUP_THEME_KEY, subscribeScheme } from "@/workbench/theme";
import { PhoneRecoveryBanner } from "./PhoneRecoveryBanner";
import { PhoneGate } from "./PhoneGate";
import { installPhoneViewport } from "./viewport";
import { installAndroidSystemBars } from "./systemBars";
import { setCommandsRunElsewhere } from "@/platform/choosePath";
import { applyPhoneZoom, loadPhoneZoom } from "@/platform/zoom";

function hasSavedStartupTheme(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(STARTUP_THEME_KEY) ?? "null");
    if (saved?.theme === "light" || saved?.theme === "dark") return true;
    const plugin = JSON.parse(localStorage.getItem("openidea.pluginTheme") ?? "null");
    return typeof plugin?.id === "string";
  } catch {
    return false;
  }
}

export function bootPhone(): void {
  installPhoneViewport();
  document.documentElement.style.setProperty("--phone-hit", navigator.userAgent.includes("Android") ? "48px" : "44px");
  if (!useProject.getState().project && !hasSavedStartupTheme())
    applyThemeAttributes(prefersLight() ? "light" : "dark");
  installAndroidSystemBars();
  setCommandsRunElsewhere(true);
  applyPhoneZoom(loadPhoneZoom());
  if (import.meta.env.DEV) void import("./devEval").then((m) => m.installPhoneEval());
  registerWorkbenchBanner({ id: "phone.recovery", component: PhoneRecoveryBanner });
  mountWindowRoot(PhoneApp);
}

function PhoneApp() {
  const [Workbench, setWorkbench] = useState<ComponentType | null>(null);
  const hasProject = useProject((s) => s.project !== null);
  const startup = useRef<Promise<ComponentType> | null>(null);
  useEffect(() => {
    if (hasProject || hasSavedStartupTheme()) return;
    const apply = () => applyThemeAttributes(prefersLight() ? "light" : "dark");
    apply();
    return subscribeScheme(apply);
  }, [hasProject]);
  useEffect(() => {
    if (hasProject) return;
    // Defer workbench chunk preloading until after initial UI settles so cold launch and
    // first taps on the project picker stay responsive at 60fps on Android WebView.
    let cancelled = false;
    let idle: number | undefined;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const preload = () => {
        if (!cancelled)
          void import("../workbenchBoot").catch((e: unknown) => console.warn("Cannot preload workbench", e));
      };
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(preload, { timeout: 2000 });
      } else {
        preload();
      }
    }, 2500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idle !== undefined && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
    };
  }, [hasProject]);

  const opened = async (project: ProjectInfo) => {
    useProject.setState({ project, settings: project.settings, lightEdit: false });
    startup.current ??= import("../workbenchBoot")
      .then((m) => m.initializeWorkbenchWindow({ phone: true }))
      .catch((error) => {
        startup.current = null;
        throw error;
      });
    const view = await startup.current;
    setWorkbench(() => view);
  };
  return (
    <PhoneGate visible={!hasProject || !Workbench} onOpened={opened}>
      {Workbench && hasProject && <Workbench />}
    </PhoneGate>
  );
}
