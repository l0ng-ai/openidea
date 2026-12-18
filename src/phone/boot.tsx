import { useEffect, useRef, useState, type ComponentType } from "react";
import { mountWindowRoot } from "../windowBoot";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";
import { registerWorkbenchBanner } from "@/workbench/contributions";
import { applyThemeAttributes, prefersLight, subscribeScheme } from "@/workbench/theme";
import { PhoneRecoveryBanner } from "./PhoneRecoveryBanner";
import { PhoneGate } from "./PhoneGate";
import { installPhoneViewport } from "./viewport";
import { installAndroidSystemBars } from "./systemBars";
import { setCommandsRunElsewhere } from "@/platform/choosePath";

export function bootPhone(): void {
  installPhoneViewport();
  document.documentElement.style.setProperty("--phone-hit", navigator.userAgent.includes("Android") ? "48px" : "44px");
  const appearance = () => {
    if (!useProject.getState().project) applyThemeAttributes(prefersLight() ? "light" : "dark");
  };
  appearance();
  subscribeScheme(appearance);
  useProject.subscribe((s, prev) => {
    if (!s.project && prev.project) appearance();
  });
  installAndroidSystemBars();
  setCommandsRunElsewhere(true);
  if (import.meta.env.DEV) void import("./devEval").then((m) => m.installPhoneEval());
  registerWorkbenchBanner({ id: "phone.recovery", component: PhoneRecoveryBanner });
  mountWindowRoot(PhoneApp);
}

function PhoneApp() {
  const [Workbench, setWorkbench] = useState<ComponentType | null>(null);
  const hasProject = useProject((s) => s.project !== null);
  const startup = useRef<Promise<ComponentType> | null>(null);
  useEffect(() => {
    void import("../workbenchBoot").catch((e: unknown) => console.warn("Cannot preload workbench", e));
  }, []);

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
