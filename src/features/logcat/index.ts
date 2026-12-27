/**
 * Logcat tool window: what an Android device prints, via `adb logcat`, with the
 * level and text filters of IDEA's Android plugin.
 */
import { registerAction } from "@/platform/actions";
import { androidDeviceKey } from "@/platform/android";
import { registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { projectHasFiles } from "@/workbench/toolwindows/availability";
import { lazyComponent } from "@/ui";
import { withMine } from "./query";
import { resetLogcat, useLogcat } from "./store";

/**
 * Shows device `serial`'s log filtered to the project's app (`package:mine`): what an Android
 * App run offers after starting the app (`arg`: `{ serial }`).
 */
export function showAppLog(arg: unknown) {
  const a = (arg as { serial?: unknown; source?: unknown } | null) ?? {};
  const serial = typeof a.serial === "string" && a.serial ? a.serial : null;
  const source = typeof a.source === "string" ? a.source : null;
  useLogcat.setState((s) => ({
    ...(serial ? { serial: androidDeviceKey(source, serial) } : {}),
    query: withMine(s.query),
    applied: s.applied + 1,
  }));
  toolWindowService().show("logcat", true);
}

export function activate(): () => void {
  const dispose = registerToolWindow({
    id: "logcat",
    title: "Logcat",
    icon: "toolwindow-logcat",
    anchor: "bottom",
    // Listed under the stripe's "…" until first opened: most projects are not Android ones.
    stripe: "onUse",
    // Android projects only; a device can still be watched from its action.
    appliesToProject: () => projectHasFiles({ names: ["AndroidManifest.xml"] }),
    order: 26,
    component: lazyComponent(() => import("./LogcatView").then((m) => m.LogcatView)),
    // A device can be watched without a project open.
    requiresProject: false,
  });
  const disposeAction = registerAction({
    id: "logcat.showAppLog",
    title: "Show Logcat for the App",
    category: "View",
    hidden: true,
    run: ({ arg }) => showAppLog(arg),
  });
  return () => {
    dispose();
    disposeAction();
    resetLogcat();
  };
}
