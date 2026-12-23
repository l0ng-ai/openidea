import { activateFeatures, featuresReady } from "./features";
import { interactiveFeaturesReady } from "./platform/startupReadiness";
import { queueEarlyKeys } from "./platform/earlyKeys";
import { setLocale } from "./platform/i18n";
import { isTauri } from "./platform/ipc";
import { installKeyboardDispatcher } from "./platform/keymap";
import { loadSettings, useProject } from "./platform/project";
import { holdSplash } from "./platform/splash";
import { logStartupAfterFirstPaint, markStartup } from "./platform/startupTiming";
import { releaseStartupSplash, startupLaunchHandlingWasInstalled, startupSplashHold } from "./platform/startupSplash";
import { mountWindowRoot } from "./windowBoot";
import { activateWorkbench } from "./workbench/activate";
import { Workbench } from "./workbench/Workbench";
import { setDeferredFeatures } from "./workbench/mobile/deferredFeatures";

export async function initializeWorkbenchWindow(options: { phone?: boolean } = {}) {
  markStartup("script");
  // Queue shortcuts from the moment the window starts until features are in.
  const earlyKeys = options.phone || typeof window === "undefined" ? null : queueEarlyKeys();
  if (isTauri()) {
    try {
      if (!useProject.getState().settings) await loadSettings();
      await setLocale(useProject.getState().settings?.appearance?.locale);
    } catch (error) {
      console.warn("cannot load startup settings", error);
    }
    markStartup("settings");
  }
  activateWorkbench();
  // `vite build --mode perf` is a production bundle for the performance harness (`perf/`).
  const perfBuild = import.meta.env.MODE === "perf";
  if ((import.meta.env.DEV || perfBuild) && !isTauri()) {
    const { registerDevSamples } = await import("./workbench/devSamples");
    registerDevSamples();
  }
  if (import.meta.env.DEV || perfBuild) {
    const { installPerfProbe } = await import("./workbench/perfProbe");
    installPerfProbe();
  }
  // Order matters: features (e.g. the terminal) install capture-phase key handlers
  // that must run before the global dispatcher.
  if (options.phone) {
    const { activatePhoneFeatures } = await import("./features/phone");
    setDeferredFeatures(activatePhoneFeatures().start);
    installKeyboardDispatcher();
    markStartup("features");
    return Workbench;
  }
  activateFeatures();
  // The splash stays up until the launch opens its project (or settles); app's
  // launch handling runs in a deferred feature after this hold is registered.
  holdSplash(startupSplashHold());
  void featuresReady().then(() => {
    // If launch handling never installed (e.g. a feature failed to load), don't strand the splash.
    if (!startupLaunchHandlingWasInstalled()) releaseStartupSplash();
  });
  const installDispatcher = () => {
    // Features on the interactive path registered their key handlers and claims; install
    // the global dispatcher after them so their capture-phase handlers run first. The rest
    // of the features activate in the background, after early shortcuts already replayed.
    installKeyboardDispatcher();
    earlyKeys?.release();
  };
  if (import.meta.env.DEV) {
    await featuresReady();
    installDispatcher();
    markStartup("features");
  } else {
    markStartup("features");
    void interactiveFeaturesReady().then(installDispatcher);
  }
  return Workbench;
}

export async function bootWorkbenchWindow(): Promise<void> {
  mountWindowRoot(await initializeWorkbenchWindow(), { prefetchLazy: true });
  logStartupAfterFirstPaint();
}
