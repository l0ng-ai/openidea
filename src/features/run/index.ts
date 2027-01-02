/**
 * Run configurations, the title bar run widget, the Run tool window (console +
 * test runner) and run/debug/stop actions.
 */
import { registerEditorContribution } from "@/editor/api";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { executeAction, executeActionOrThrow, getAction, registerActions } from "@/platform/actions";
import { initAndroidModules } from "@/platform/android";
import { useBuildModel } from "@/platform/buildModel";
import { getContext, setContext, useContextKeys } from "@/platform/context";
import { call, commands, isTauri, onIdeEvent, type RunConfig } from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import { watchSavesForAutoRerun } from "./autoRerun";
import { parseRemoteLocation, projectLocation } from "@/platform/remote";
import { isSameOrInside } from "@/platform/paths";
import { agentRunSettings, onWorkflowSettingsChange } from "@/platform/workflowSettings";
import { showContextMenu, lazyComponent, lazyWhen, type MenuItem } from "@/ui";
import {
  SERVICES_WINDOW,
  maybeServicesActionService,
  menuGroupItems,
  parsePluginJavaDebug,
  useDebugRunSessions,
  notifications,
  provideRunConfigurationChecks,
  provideRunConfigurationLookup,
  provideRunOutput,
  registerDebugSessionExtension,
  registerMenuGroup,
  registerMenuSlotItem,
  registerOverlay,
  registerRunAnythingProvider,
  registerRunConfigType,
  registerRunningProcessesProvider,
  registerServiceProvider,
  registerServiceSelectionItems,
  registerTitleItem,
  registerToolWindow,
  toolWindowService,
  onBuildCompleted,
  onRunConfigurationsChanged,
} from "@/workbench/contributions";
import { useFlutterRunApps } from "@/workbench/flutterRunApps";
import {
  onFlutterDevice,
  restartFlutterDaemon,
  selectFlutterDevice,
  useFlutterDevices,
} from "@/workbench/flutterDevices";
import { chooserJustClosed } from "./chooserClosed";
import {
  discover,
  resetUnitTests,
  runUnitTests,
  stopDiscovery,
  UNIT_TESTS,
  unitTestsSelection,
  useUnitTests,
  watchTestRuns,
} from "./unitTests";
import {
  compiledDebugPlan,
  contextMenuItems,
  executeContext,
  debugBinary,
  modifyContext,
  prepareMenu,
  runContextAction,
  runPoints,
  type RunPoint,
} from "./contextRun";
import { runWithExecutor } from "./executors";
import { notifyMacroError, withExpandedRunMacros } from "./cwdMacros";
import { debugPluginJava, debugWithAgent, jdwpLaunch } from "./javaDebug";
import { debugDotnetTest } from "./dotnetDebug";
import { debugXcodeApp } from "./xcodeDebug";
import { androidDebugRefused, debugAndroidRun } from "./androidDebug";
import { ANDROID_KIND } from "./androidType";
import { attachesToChild, debugAttachingToChild } from "./pluginAttach";
import { RunDialogsOverlay } from "./dialogs";
import { registerExternalTools } from "./externalTools";
import { openImport } from "./importConfigs";
import { watchJetbrainsImportOffer } from "./importOffer";
import { registerUnlinkedProject } from "./unlinkedProject";
import { registerComposerInstall } from "./composerInstall";
import { registerNpmInstall } from "./npmInstall";
import { registerInstallDependencies } from "./installDependencies";
import { registerXcodeFiles } from "./xcodeFiles";
import { registerPubspecCommands } from "./pubspec";
import { registerGoActions } from "./goActions";
import { registerSwiftPackageActions } from "./swiftpmActions";
import { registerCocoaPodsActions } from "./cocoapodsActions";
import { registerRunTabActions } from "./runTabs";
import { invalidateCargoTargets } from "./cargoTargets";
import { invalidateGoModules } from "./goModules";
import { invalidatePythonPackages } from "./pythonPackages";
import { RunWidget } from "./RunWidget";
import { packageBinsRunAnything, watchPackageBinsChanges } from "./packageBins";
import { runConfigsRunAnything } from "./runAnything";
import { commandLinesRunAnything } from "./commandLines";
import { runDirectory } from "./navigate";
import {
  cleanupRemovedProject,
  registerRunServiceActions,
  runServiceProvider,
  runServiceSelection,
  watchServiceRunningCount,
} from "./services";
import { tomcatDebugExtension } from "./tomcatDebug";
import { liveServiceSession, serviceSessions, withoutAttachedDebug } from "./serviceSessions";
import { ServiceImportHost } from "./serviceImport";
import { selectedBuildTarget } from "./buildTarget";
import { configurationChecks } from "./configurationChecks";
import { runBeforeLaunch } from "./beforeLaunch";
import { compoundChildren, configLabel, createdConfigs } from "./configs";
import { targetDebuggable, remoteDebugBlocked } from "./remote";
import { debugOnTarget } from "./targetDebug";
import { isDebugOnly, registerBuiltinTypes, typeForConfig } from "./types";
import { isZigBuildStep, zigDebugTarget } from "./zigDebug";
import { junitType } from "./junitType";
import {
  installBuildTomcatSync,
  listenForApplicationDeactivation,
  showApplicationUpdate,
  updateClasses,
  updateTargetConfigId,
  updatableSessions,
} from "./applicationUpdate";
import { hotReload, hotReloadSession, hotRestart, syncFlutterRunApps } from "./flutterHotReload";
import { registerAndroidBuildActions } from "./androidBuild";
import { registerFlutterBuildActions } from "./flutterBuild";
import { selectAndroidVariant, toggleAndroidVariants } from "./AndroidVariantChooser";
import {
  avdOf,
  chosenAndroidDevice,
  initAndroidDeviceProvider,
  launchAvd,
  refreshAndroidDevices,
  stopEmulator,
} from "./androidDevices";
import { openAndroidPairDialog } from "./AndroidPairDialog";
import { selectCMakeProfile, toggleCMakeProfiles } from "./CMakeProfileChooser";
import { selectUnrealTarget, toggleUnrealTargets, type UnrealChoice } from "./UnrealTargetChooser";
import { cmakeConfigureConfigs, cmakeDebugUnavailable, reloadCMakeProject, reloadCMakeProjects } from "./cmake";
import { registerXcodeCleanActions } from "./xcodeClean";
import { makeGutter } from "./makeGutter";
import { npmGutter } from "./npmGutter";
import { syncClangdDatabase } from "./clangdDatabase";
import { launchSettingsGutter } from "./launchSettingsGutter";
import { terraformGutter } from "./terraformGutter";
import { runGutter } from "./runGutter";
import { previewBlockCommands } from "@/platform/markdownCommands";
import { commandMenuItems, markdownCommandGutter, type CommandEntry } from "./markdownCommands";
import { gradleDelegation } from "./gradleRun";
import { activateStackTrace, useStackTraces } from "./stackTrace";
import { watchCopiedTraces } from "./clipboardTraces";
import { activateTestImport } from "./importedTests";
import { activateThreadDumps } from "./threadDump/actions";
import { activateDotnetDiagnostics } from "./dotnetDiagnostics/actions";
import { clearRuntimeCache } from "./runtimes";
import {
  openRunConfigsWindow,
  RUN_CONFIGS_CHANGED,
  RUN_CONFIGS_CLOSED,
  type RunConfigsChangedPayload,
  type RunConfigsClosedPayload,
} from "./runConfigsWindow";
import {
  adoptTemporary,
  applyConsoleSettings,
  CURRENT_FILE,
  currentFileSelected,
  prepareLaunch,
  rescheduleConsoleFlushes,
  settlePendingModify,
  setBeforeLaunchRunner,
  loadConfigs,
  failedTests,
  baseConfigOf,
  onRunExited,
  rerunFailed,
  rerunConfig,
  rerunSession,
  resetRuns,
  ownsRunTab,
  runningSessions,
  saveUserConfigs,
  dropStaleContextConfigs,
  selectConfig,
  selectedConfig,
  startRun,
  debugSingleInstance,
  startSampleOutput,
  stopSession,
  subscribeOutput,
  trackRecentConfigurations,
  useRun,
  isLive,
  type SessionStatus,
  whenStopped,
} from "./store";
import { rerunFailedConfigs } from "./testing/rerun";
import { recentTests, useRecentTests } from "./recentTests";
import { TEST_TREE_FOCUS, testTree } from "./testTree";
import { startAgentRun, trimAgentArchive, type AgentRunRequest } from "./agentRuns";
import { withChosenVariant } from "./androidVariantRun";
import { loadDeviceProviders, onDevice } from "./devices";
import { tx } from "@/platform/i18n";
import { UNITY_CONFIG_KIND, UNITY_TEST_KIND, showUnityAttach } from "./unity";
import { registerUnityTestActions } from "./unityActions";

const ConfigChooserOverlay = lazyWhen(
  () => useRun((s) => s.chooserOpen),
  () => import("./ConfigChooser").then((m) => m.ConfigChooserOverlay),
);

const RecentTestsOverlay = lazyWhen(
  () => useRecentTests((s) => s.open),
  () => import("./RecentTestsPopup").then((m) => m.RecentTestsOverlay),
);

function trackFailedTestSelection(): () => void {
  let signature = "";
  let generation = 0;
  const EMPTY: string[][] = [];
  let lastId: string | null | undefined;
  let lastStatus: SessionStatus | undefined;
  let lastBase: RunConfig | undefined;
  let lastPaths: string[][] = EMPTY;
  const update = () => {
    const state = useRun.getState();
    let id: string | null = null;
    let paths: string[][] = EMPTY;
    if (state.activeSession) {
      const activePaths = failedTests(state.activeSession);
      if (activePaths.length) {
        id = state.activeSession;
        paths = activePaths;
      }
    }
    if (!id) {
      for (const s of [...state.sessions].reverse()) {
        const p = failedTests(s.id);
        if (p.length) {
          id = s.id;
          paths = p;
          break;
        }
      }
    }
    const session = state.sessions.find((s) => s.id === id);
    const base = session && baseConfigOf(session);
    const status = session?.status;
    // Fast path for output flushes: the cached paths array changes whenever the tree's version does.
    if (id === lastId && status === lastStatus && base === lastBase && paths === lastPaths) return;
    const next = JSON.stringify([id, status, base, paths]);
    lastId = id;
    lastStatus = status;
    lastBase = base;
    lastPaths = paths;
    if (next === signature) return;
    signature = next;
    const request = ++generation;
    setContext("run.canRerunFailed", false);
    if (!session || isLive(session) || !base) return;
    const selection = rerunFailedConfigs(base, paths);
    if (selection instanceof Promise) {
      void selection.then((configs) => {
        if (request === generation) setContext("run.canRerunFailed", configs.length > 0);
      });
    } else setContext("run.canRerunFailed", selection.length > 0);
  };
  const stop = useRun.subscribe(update);
  update();
  return () => {
    generation++;
    stop();
    setContext("run.canRerunFailed", false);
  };
}

function hasProject() {
  return !!useProject.getState().project;
}

async function ensureConfigs() {
  if (!useRun.getState().loaded) await loadConfigs();
}

function triggerFocusedServices(ids: readonly string[], options?: { onlyEnabled?: boolean }): boolean {
  const ctx = getContext();
  if (!ctx.toolWindowFocus || ctx.activeToolWindow !== SERVICES_WINDOW) return false;
  return maybeServicesActionService()?.trigger(ids, options) ?? false;
}

async function runSelected(arg?: unknown) {
  if (arg !== "widget" && triggerFocusedServices(["run", "run-all", "start"])) return;
  await ensureConfigs();
  if (currentFileSelected()) return runCurrentFile(false);
  const config = selectedConfig();
  if (!config) {
    useRun.setState({ chooserOpen: true, chooserMode: "run" });
    return;
  }
  await startRun(config);
}

async function debugConfig(config: RunConfig, chain: readonly string[] = [], show?: boolean) {
  if (cmakeDebugUnavailable(config)) return;
  if (config.kind === "compound") {
    if (!(await prepareLaunch(config, chain, show))) return;
    const children = compoundChildren(config, useRun.getState().configs);
    await Promise.all(children.map((c) => debugConfig(c, [...chain, config.id], show)));
    return;
  }
  if (remoteDebugBlocked(config)) return;
  config = onFlutterDevice(config);
  await debugSingleInstance(config, () => debugLaunch(config, chain, show));
}

async function debugLaunch(config: RunConfig, chain: readonly string[], show?: boolean): Promise<void> {
  // An Android App is refused (remote development, no debugger) before an emulator is started for it.
  const android = config.kind === ANDROID_KIND;
  if (android && (await androidDebugRefused(config, show))) return;
  config = await withChosenVariant(config);
  try {
    config = await withExpandedRunMacros(config);
  } catch (e) {
    return notifyMacroError(config, e);
  }
  try {
    // An Android App's run gets the device ready itself, where Stop can end the wait for an emulator.
    if (!android) config = await onDevice(config, "debug");
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      title: tx`Cannot prepare the device for '${config.name}'`,
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  if (!(await prepareLaunch(config, chain, show))) return;
  const originalConfig = config;
  const typePrepare = typeForConfig(config)?.prepareLaunch;
  let typePrepared = false;
  if (typePrepare && (config.kind.startsWith("plugin:") || typeForConfig(config)?.matches)) {
    try {
      config = await typePrepare(config, { mode: "debug" });
      typePrepared = true;
    } catch (error) {
      notifications().notify({
        group: "run",
        level: "error",
        title: `Cannot run '${config.name}'`,
        body: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  const debugArg = typePrepared
    ? { config, origin: originalConfig, ...(show === false ? { show: false } : {}) }
    : show === false
      ? { config, show: false }
      : config;
  if (config.kind === UNITY_CONFIG_KIND || config.kind === UNITY_TEST_KIND) return showUnityAttach(config);
  // Python on an SSH / Docker / Compose target: debugpy there, the debugger attaches.
  if (targetDebuggable(config) && getAction("debug.attach")) {
    await debugOnTarget(config);
    return;
  }
  // A plugin configuration declaring a loopback JDWP attach target (API 1.21).
  if (parsePluginJavaDebug(config) && getAction("debug.attach")) {
    await debugPluginJava(config, { origin: originalConfig, show, prepared: true, typePrepared });
    return;
  }
  // A plugin configuration whose debugger attaches to a process the run starts.
  if (attachesToChild(config) && getAction("debug.attach")) {
    await debugAttachingToChild(config, { show, prepared: true, typePrepared });
    return;
  }
  // An Android App: started with `am start -D` on the chosen device, the JDWP debugger attaches to it.
  if (android && getAction("debug.androidApp")) {
    await debugAndroidRun(config, show);
    return;
  }
  // An Xcode scheme: the app is launched suspended on the simulator and lldb-dap attaches to it.
  if (config.kind === "xcode" && getAction("debug.attach")) {
    await debugXcodeApp(config, show);
    return;
  }
  // .NET tests: vstest pauses testhost (`VSTEST_HOST_DEBUG=1`) and MTP pauses with `--debug`;
  // netcoredbg attaches to each test host pid while the test tree stays in the Run tab.
  if (config.kind === "dotnet-test" && getAction("debug.attach")) {
    await debugDotnetTest(config, show);
    return;
  }
  // Remote JVM Debug, Go Remote…: the debugger attaches, nothing is launched here.
  if (isDebugOnly(config) && getAction("debug.startConfig")) {
    await executeAction("debug.startConfig", debugArg);
    return;
  }
  // A single compiled file (rustc / clang / zig): build with debug info, then debug the binary.
  const compiled = await compiledDebugPlan(config);
  if (compiled?.debug) {
    await debugBinary(compiled.debug, config, show);
    return;
  }
  // "Build and run using: Gradle": the JavaExec JVM gets the agent, the debugger attaches to it.
  let delegated: RunConfig | null;
  try {
    delegated = getAction("debug.attach") ? await gradleDelegation(config) : null;
  } catch (error) {
    notifications().notify({
      group: "run",
      level: "error",
      title: `Cannot run '${config.name}'`,
      body: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (delegated) {
    await debugWithAgent(delegated, show);
    return;
  }
  // Maven / Gradle: the build tool starts the JVM with a debug agent, the debugger attaches.
  if (jdwpLaunch(config) && getAction("debug.attach")) {
    await debugWithAgent(config, show);
    return;
  }
  // `zig build run` (and other steps that run an executable) have no adapter of their own: debug
  // through the executable config, which builds the binary first and launches it under CodeLLDB.
  if (isZigBuildStep(config)) {
    const target = zigDebugTarget(config, useRun.getState().configs);
    if (target && getAction("debug.startConfig")) {
      // Run the executable's before-launch build, then keep the clicked step as the session's
      // origin so the Run widget, tab identity, rerun and stop follow what the user asked to debug.
      if (!(await prepareLaunch(target, [config.id], show))) return;
      await executeAction(
        "debug.startConfig",
        show === false ? { config: target, origin: config, show: false } : { config: target, origin: config },
      );
      return;
    }
  }
  if (getAction("debug.startConfig")) {
    await executeAction("debug.startConfig", debugArg);
    return;
  }
  notifications().notify({
    group: "run",
    level: "warning",
    title: "Debugger is not available",
    body: tx`Running '${config.name}' without the debugger.`,
    key: "run-no-debugger",
  });
  await startRun(config, undefined, undefined, { prepared: true, typePrepared, show });
}

async function debugSelected(arg?: unknown) {
  if (arg !== "widget" && triggerFocusedServices(["debug", "debug-all"])) return;
  await ensureConfigs();
  if (currentFileSelected()) return runCurrentFile(true);
  const config = selectedConfig();
  if (!config) {
    useRun.setState({ chooserOpen: true, chooserMode: "debug" });
    return;
  }
  await debugConfig(config);
}

async function runContext(debug: boolean, arg?: unknown) {
  if (!(await runContextAction(debug, arg))) nothingToRun();
}

/** "Current File" stays selected after running the file's context (which adopts a temporary configuration). */
async function runCurrentFile(debug: boolean) {
  await runContext(debug, CURRENT_FILE);
  selectConfig(CURRENT_FILE);
}

/** Flutter Attach: `flutter attach` with the selected Flutter configuration, to an app started elsewhere. */
async function flutterAttachSelected() {
  await ensureConfigs();
  const config = selectedConfig();
  if (config?.kind !== "flutter") {
    notifications().notify({
      group: "run",
      level: "info",
      title: "Select a Flutter run configuration to attach with",
      key: "run-flutter-attach",
    });
    return;
  }
  await executeAction("debug.startConfig", { ...config, params: { ...config.params, request: "attach" } });
}

/** The native Build menu's CMake submenu (`ide_host::menu::DYNAMIC_CMAKE_BUILD`). */
const CMAKE_BUILD_SLOT = "cmakeBuild";

/**
 * Lists Install, Reload CMake Project, Reset Cache and Reload and CMake Settings in Build › CMake while the
 * project has CMake configure configurations: the title-bar switcher only shows with a profile.
 */
function syncCMakeBuildMenu(): () => void {
  let inMenu: (() => void)[] = [];
  const sync = () => {
    const cmake = cmakeConfigureConfigs(useRun.getState().configs).length > 0;
    if (cmake === inMenu.length > 0) return;
    inMenu.forEach((d) => d());
    inMenu = cmake
      ? [
          registerMenuSlotItem(CMAKE_BUILD_SLOT, { action: "run.cmakeInstall", label: "Install" }),
          registerMenuSlotItem(CMAKE_BUILD_SLOT, { action: "run.cmakeReload", label: "Reload CMake Project" }),
          registerMenuSlotItem(CMAKE_BUILD_SLOT, {
            action: "run.cmakeResetCache",
            label: "Reset Cache and Reload CMake Project",
          }),
          registerMenuSlotItem(CMAKE_BUILD_SLOT, { action: "run.cmakeSettings", label: "CMake Settings…" }),
        ]
      : [];
  };
  sync();
  const off = useRun.subscribe((s, old) => {
    if (s.configs !== old.configs) sync();
  });
  return () => {
    off();
    inMenu.forEach((d) => d());
  };
}

/** Reload CMake Project / Reset Cache and Reload: configure the active profile again, in the Run window. */
async function reloadCMake(resetCache: boolean) {
  const root = useProject.getState().project?.root;
  if (!root) return;
  await ensureConfigs();
  try {
    const count = await reloadCMakeProject(
      root,
      useRun.getState().configs,
      (config) => startRun(config),
      (buildDir) => call(commands.cmakeResetCache(buildDir)),
      resetCache,
    );
    if (!count)
      notifications().notify({
        group: "run",
        level: "info",
        title: "No CMake project",
        body: "This project has no CMakeLists.txt to configure, or its CMake profiles are all disabled.",
        key: "cmake-reload",
      });
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot reload the CMake project", body: String(e) });
  }
}

function nothingToRun() {
  notifications().notify({
    group: "run",
    level: "info",
    title: "Nothing to run here",
    body: "The active file has no runnable element, test or run configuration.",
    key: "run-context",
  });
}

/**
 * The configuration an action argument names: a config id, a `RunConfig`, or
 * `{ config, temporary: true }` (Maven / Gradle tool windows: becomes a temporary configuration, like IDEA).
 */
function configFromArg(arg: unknown): RunConfig | undefined {
  if (typeof arg === "string") return useRun.getState().configs.find((c) => c.id === arg);
  if (!arg || typeof arg !== "object") return undefined;
  if ("config" in arg) {
    const { config, temporary, saved, select, mavenGoal } = arg as {
      config: RunConfig;
      temporary?: boolean;
      saved?: boolean;
      select?: boolean;
      mavenGoal?: boolean;
    };
    // Maven reruns keep the arguments chosen at launch, including a tool-window goal's profiles.
    if (saved) return rerunConfig({ config });
    // `select: false` (a tool-window goal run): the temporary configuration doesn't become selected.
    return temporary ? adoptTemporary(config, select, mavenGoal) : config;
  }
  return arg as RunConfig;
}

/**
 * Stop. In the Run tool window: its active tab. Elsewhere (the run widget, shortcut, menu, Find
 * Action), like IDEA's Stop: the only stoppable process, or a list of them with Stop All when
 * there are several (under the widget's Stop when it was clicked).
 */
function stopAction(arg?: unknown) {
  const ctx = getContext();
  if (ctx.toolWindowFocus && ctx.activeToolWindow === "debug" && getAction("debug.stop")) {
    void executeAction("debug.stop");
    return;
  }
  if (arg !== "widget" && triggerFocusedServices(["stop", "stop-all"], { onlyEnabled: true })) return;
  const running = runningSessions();
  if (ctx.toolWindowFocus && ctx.activeToolWindow === "run") {
    const active = running.find((s) => s.id === useRun.getState().activeSession);
    if (active) {
      void stopSession(active.id);
      return;
    }
  }
  const debug = useDebugRunSessions.getState().sessions;
  const items = [
    ...runningItems((id) => void stopSession(id)),
    ...menuGroupItems("stopProcess", { paths: [] }),
    // The build running in the Build window (Build Project, a CMake build configuration).
    ...(ctx["build.running"] && getAction("build.stop")
      ? [{ label: "Build", icon: "build-project", run: () => void executeAction("build.stop") }]
      : []),
  ].filter((i): i is MenuItem & { run: () => void } => "run" in i && !!i.run);
  // A Debug launch has no Run process: with nothing else to stop, the title-bar Stop reaches
  // the debug session itself (the Debug window need not be focused).
  if (items.length === 0) {
    if (debug.length === 0) return;
    if (debug.length === 1) {
      debug[0]!.stop();
      return;
    }
    const at = stopMenuAt(arg === "widget");
    showContextMenu(at, [
      { kind: "header", label: "Stop Process" },
      ...debug.map((s): MenuItem => ({ label: s.name, verbatim: true, icon: "debug", run: () => s.stop() })),
    ]);
    return;
  }
  if (items.length === 1) {
    items[0]!.run();
    return;
  }
  const at = stopMenuAt(arg === "widget");
  showContextMenu(at, [
    { kind: "header", label: "Stop Process" },
    ...items,
    { kind: "separator" },
    { label: "Stop All", icon: "stop", danger: true, run: () => items.forEach((i) => i.run()) },
  ]);
}

/** Live runs not already listed through their debugger, by the name their tab shows. */
function runningItems(run: (sessionId: string) => void): MenuItem[] {
  const { configs } = useRun.getState();
  return withoutAttachedDebug(runningSessions(), useDebugRunSessions.getState().serviceSessions).map((s) => ({
    label: configLabel(s.config, configs),
    verbatim: true,
    icon: "run",
    run: () => run(s.id),
  }));
}

/** IDEA's Show Running List: the live Run and Debug sessions; a chosen one comes to the front. */
function showRunningList() {
  const items = [
    ...runningItems((id) => {
      if (!useRun.getState().sessions.some((s) => s.id === id)) return;
      useRun.setState({ activeSession: id });
      toolWindowService().show("run", true);
    }),
    ...useDebugRunSessions.getState().sessions.map((s): MenuItem => ({
      label: s.config ? configLabel(s.config, useRun.getState().configs) : s.name,
      verbatim: true,
      icon: "debug",
      run: () => s.show(),
    })),
  ];
  if (items.length) showContextMenu(stopMenuAt(false), [{ kind: "header", label: "Running" }, ...items]);
}

/** Under the run widget's Stop when it was clicked, else under the configuration chooser. */
function stopMenuAt(fromWidget: boolean) {
  const anchor =
    (fromWidget && document.querySelector("[data-run-stop]")) || document.querySelector("[data-run-chooser]");
  const box = anchor?.getBoundingClientRect();
  return box ? { x: box.left, y: box.bottom + 4 } : { x: window.innerWidth / 2 - 120, y: 44 };
}

/** IDEA's Rerun (⌘R / Ctrl+F5 in Run or Services): restarts the active tab or selected service. */
function rerunActive() {
  if (getContext().activeToolWindow === SERVICES_WINDOW) {
    maybeServicesActionService()?.trigger(["run", "restart-all", "restart"]);
    return;
  }
  const { activeSession, sessions } = useRun.getState();
  const id = activeSession ?? sessions[sessions.length - 1]?.id;
  if (id) rerunSession(id);
}

function useRunningCount(): number | null {
  return useRun((s) => s.sessions.filter(isLive).length || null);
}

const CONFIG_FILES =
  /(?:^|\/)(?:\.openidea\/run(?:\.local)?\.toml|package\.json|deno\.jsonc?|Cargo\.toml|gleam\.toml|build\.gradle(?:\.kts)?|pom\.xml|go\.(?:mod|work)|pyproject\.toml|setup\.cfg|pytest\.ini|manage\.py|Makefile|justfile|CMakeLists\.txt|CMakeCache\.txt|[^/]+\.uproject|[^/]+\.Target\.cs|index-[^/]+\.json)$/;

const RELOAD_DEBOUNCE_MS = 300;
const RELOAD_MAX_WAIT_MS = 1000;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let reloadFirstAt: number | undefined;
function scheduleReload() {
  clearTimeout(reloadTimer);
  const now = Date.now();
  reloadFirstAt ??= now;
  const remaining = Math.max(0, RELOAD_MAX_WAIT_MS - (now - reloadFirstAt));
  const delay = Math.min(RELOAD_DEBOUNCE_MS, remaining);
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    reloadFirstAt = undefined;
    void loadConfigs();
  }, delay);
}

const useEditConfigsOpen = () => useRun((s) => s.editorOpen);

function listenForRunConfigsWindow(): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  const unlisteners: Array<() => void> = [];
  const win = getCurrentWebviewWindow();
  void win
    .listen<RunConfigsChangedPayload>(RUN_CONFIGS_CHANGED, async ({ payload }) => {
      settlePendingModify(true);
      await loadConfigs();
      if (payload.selectedId) selectConfig(payload.selectedId);
      if (payload.launch) {
        void executeAction(payload.launch.debug ? "run.debugConfig" : "run.runConfig", payload.launch.id);
      }
    })
    .then((u) => (disposed ? u() : unlisteners.push(u)));
  void win
    .listen<RunConfigsClosedPayload>(RUN_CONFIGS_CLOSED, ({ payload }) => {
      settlePendingModify(payload.saved);
    })
    .then((u) => (disposed ? u() : unlisteners.push(u)));
  return () => {
    disposed = true;
    unlisteners.forEach((u) => u());
  };
}

export function activate(): () => void {
  const disposers: Array<() => void> = [
    listenForRunConfigsWindow(),
    // The performance harness (`perf/`): a console streaming generated output.
    import.meta.env.DEV || import.meta.env.MODE === "perf"
      ? registerActions([
          {
            id: "run.sampleOutput",
            title: "Stream Sample Output",
            category: "Run",
            hidden: true,
            run: async ({ arg }) => {
              const { lines = 20_000, perFrame = 200 } = (arg ?? {}) as { lines?: number; perFrame?: number };
              await startSampleOutput(lines, perFrame);
            },
          },
        ])
      : () => {},
    registerToolWindow({
      id: UNIT_TESTS,
      title: "Unit Tests",
      icon: "toolwindow-unit-tests",
      anchor: "bottom",
      // Listed under the stripe's "…" until first opened: most projects are not .NET ones.
      stripe: "onUse",
      order: 7,
      component: lazyComponent(() => import("./UnitTestsView").then((m) => m.UnitTestsView)),
    }),
    // The Debug tool window's console toolbar shows the Update button for debugged application
    // configurations; the Run view has its own button. `ContributedToolbar` passes the session's
    // `defaultArg` ({ id, configId, kind, running, debug }) to `run.updateApplication`.
    registerMenuSlotItem("runConsole.toolbar", {
      action: "run.updateApplication",
      label: "Update Application",
      icon: "refresh",
      when: 'runDebug && runActive && (runConfigKind == "tomcat" || runConfigKind == "spring-boot")',
    }),
    registerActions([
      {
        id: "unitTests.run",
        title: "Run Unit Tests",
        description: "Runs the tests selected in the Unit Tests window, or all of them.",
        category: "Run",
        icon: "run",
        when: "projectOpen",
        run: () => runUnitTests(unitTestsSelection.ids, "run"),
      },
      {
        id: "unitTests.debug",
        title: "Debug Unit Tests",
        description: "Debugs the tests selected in the Unit Tests window, or all of them.",
        category: "Run",
        icon: "debug",
        when: "projectOpen",
        run: () => runUnitTests(unitTestsSelection.ids, "debug"),
      },
      {
        id: "unitTests.runWithCoverage",
        title: "Run Unit Tests with Coverage",
        description: "Runs the tests selected in the Unit Tests window, or all of them, with coverage.",
        category: "Run",
        icon: "run-coverage",
        when: "projectOpen",
        run: () => runUnitTests(unitTestsSelection.ids, "coverage"),
      },
      {
        id: "unitTests.refresh",
        title: "Refresh Unit Tests",
        description: "Builds the .NET test projects and lists their tests again.",
        category: "Run",
        icon: "refresh",
        when: "projectOpen",
        run: () => discover(true),
      },
      {
        id: "unitTests.stopDiscovery",
        title: "Stop Test Discovery",
        category: "Run",
        icon: "stop",
        when: "projectOpen",
        run: () => stopDiscovery(),
      },
    ]),
    watchTestRuns(),
    // A build refreshes the window once it has listed the tests.
    onBuildCompleted((e) => {
      if (useUnitTests.getState().loaded && e.system === "dotnet") void discover();
    }),
    useProject.subscribe((s, prev) => {
      if (prev.project?.root && s.project?.root !== prev.project.root) resetUnitTests();
    }),
    registerToolWindow({
      id: "run",
      title: "Run",
      icon: "toolwindow-run",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 5,
      component: lazyComponent(() => import("./RunView").then((m) => m.RunView)),
      headerContent: lazyComponent(() => import("./RunView").then((m) => m.RunTabs)),
      useBadge: useRunningCount,
    }),
    registerTitleItem({
      id: "run.widget",
      title: "Run Widget",
      icon: "run",
      align: "right",
      priority: 0,
      component: RunWidget,
    }),
    registerRunAnythingProvider(runConfigsRunAnything),
    registerRunAnythingProvider(packageBinsRunAnything),
    registerRunAnythingProvider(commandLinesRunAnything),
    watchPackageBinsChanges(),
    registerBuiltinTypes(),
    registerRunConfigType(junitType),
    registerUnityTestActions(),
    registerGoActions(),
    registerSwiftPackageActions(),
    registerAndroidBuildActions(),
    registerFlutterBuildActions(),
    registerXcodeCleanActions(),
    syncCMakeBuildMenu(),
    registerCocoaPodsActions(),
    registerRunTabActions(),
    registerComposerInstall(),
    registerUnlinkedProject(),
    registerNpmInstall(),
    registerInstallDependencies(),
    syncClangdDatabase(),
    registerXcodeFiles(),
    registerPubspecCommands(),
    registerOverlay({ id: "run.chooser", component: ConfigChooserOverlay }),
    registerOverlay({ id: "run.recentTests", component: RecentTestsOverlay }),
    registerOverlay({
      id: "run.editConfigs",
      component: lazyWhen(useEditConfigsOpen, () => import("./EditConfigsDialog").then((m) => m.EditConfigsOverlay)),
    }),
    registerOverlay({ id: "run.dialogs", component: RunDialogsOverlay }),
    registerOverlay({ id: "run.serviceImport", component: ServiceImportHost }),
    registerOverlay({ id: "run.serviceImport", component: ServiceImportHost }),
    registerServiceProvider(runServiceProvider),
    registerServiceSelectionItems(runServiceSelection),
    registerDebugSessionExtension("tomcat", tomcatDebugExtension),
    registerRunServiceActions(),
    watchServiceRunningCount(),
    registerRunningProcessesProvider({
      id: "run",
      running: () =>
        serviceSessions(useRun.getState().sessions, useDebugRunSessions.getState().serviceSessions)
          .filter(liveServiceSession)
          .map((s) => ({ name: s.config.name })),
      // A closing window asks first, then shows the progress while these shut down; `kill`
      // is the second Stop that SIGKILLs instead of waiting.
      stop: (kill) => {
        // The first call asks to stop; with `kill` the second one reaches the backend while
        // the session is already stopping, which turns it into SIGKILL.
        for (const s of useRun.getState().sessions.filter(isLive)) {
          void stopSession(s.id);
          if (kill) void stopSession(s.id);
        }
        for (const d of useDebugRunSessions.getState().sessions) {
          d.stop();
          if (kill) d.stop();
        }
      },
    }),
    onWorkflowSettingsChange((w) => w.console, applyConsoleSettings),
    onWorkflowSettingsChange((w) => [w.run.autoDetectConfigurations, w.run.excludedConfigurationTypes], scheduleReload),
    registerExternalTools(),
    activateStackTrace(),
    watchCopiedTraces(),
    activateTestImport(),
    activateThreadDumps(),
    activateDotnetDiagnostics(),
    listenForApplicationDeactivation(),
    installBuildTomcatSync(),
    trackRecentConfigurations(),
    trackFailedTestSelection(),
    useDebugRunSessions.subscribe(() => setContext("run.updatableRunning", updatableSessions().length > 0)),
    // A removed workspace member (or a closed project) takes its sessions,
    // temporary configurations and Services groups with it.
    // Only while the same project stays open: closing it tears its runs down separately.
    useProject.subscribe((s, prev) => {
      if (!s.project || s.project.root !== prev.project?.root) return;
      const before = prev.project.workspace?.projects ?? [prev.project.root];
      const after = s.project.workspace?.projects ?? [s.project.root];
      for (const root of before) if (!after.includes(root)) void cleanupRemovedProject(root);
    }),
    registerEditorContribution({ id: "run.targets", order: 55, extensions: runGutter }),
    registerEditorContribution({ id: "run.makeTargets", order: 58, extensions: makeGutter }),
    registerEditorContribution({ id: "run.npmScripts", order: 58, extensions: npmGutter }),
    registerEditorContribution({ id: "run.markdownCommands", order: 58, extensions: markdownCommandGutter }),
    registerEditorContribution({ id: "run.launchSettings", order: 58, extensions: launchSettingsGutter }),
    registerEditorContribution({ id: "run.terraform", order: 58, extensions: terraformGutter }),
    registerMenuGroup({
      id: "run.context",
      menus: ["editor", "projectView", "editorTab"],
      items: contextMenuItems,
      prepare: prepareMenu,
    }),
    registerActions([
      {
        id: "run.markdownBlock",
        title: "Run Markdown Code Block",
        category: "Run",
        hidden: true,
        run: async ({ arg }) => {
          if (!arg || typeof arg !== "object") return;
          const { language, source, path, x, y } = arg as {
            language?: string | null;
            source?: string;
            path?: string;
            x?: number;
            y?: number;
          };
          if (!path || typeof source !== "string") return;
          const commands = previewBlockCommands(typeof language === "string" ? language : null, source);
          if (!commands.length) return;
          const entry: CommandEntry = { kind: "block", name: "preview", line: 0, lines: commands };
          const items = await commandMenuItems(entry, path);
          const first = items.length === 1 ? items[0] : undefined;
          if (first && "run" in first) first.run?.();
          else if (items.length > 1)
            showContextMenu({ clientX: typeof x === "number" ? x : 0, clientY: typeof y === "number" ? y : 0 }, items);
        },
      },
      {
        id: "run.updateApplication",
        title: "Update Application",
        category: "Run",
        icon: "refresh",
        when: "run.updatableRunning",
        run: ({ arg }) => showApplicationUpdate(updateTargetConfigId(arg)),
      },
      {
        id: "run.updateClasses",
        title: "Update classes and resources",
        category: "Run",
        hidden: true,
        run: ({ arg }) =>
          updateClasses(arg && typeof arg === "object" && "configId" in arg ? String(arg.configId) : ""),
      },
      {
        id: "run.run",
        title: "Run",
        category: "Run",
        icon: "run",
        when: "projectOpen",
        run: ({ arg }) => runSelected(arg),
      },
      {
        id: "run.debug",
        title: "Debug",
        category: "Run",
        icon: "debug",
        when: "projectOpen",
        run: ({ arg }) => debugSelected(arg),
      },
      {
        id: "run.attachUnity",
        title: "Attach to Unity Process",
        category: "Run",
        icon: "debug",
        when: "projectOpen",
        run: () => showUnityAttach(),
      },
      {
        id: "run.runContext",
        title: "Run Context Configuration",
        description: "Run the test or program in the active file",
        category: "Run",
        icon: "run",
        when: "projectOpen",
        keywords: ["run file", "run test"],
        run: ({ arg }) => runContext(false, arg),
      },
      {
        id: "run.debugContext",
        title: "Debug Context Configuration",
        category: "Run",
        icon: "debug",
        when: "projectOpen",
        run: ({ arg }) => runContext(true, arg),
      },
      {
        id: "run.modifyContext",
        title: "Modify Run Configuration…",
        description: "Edit the configuration that would run the context before saving it",
        category: "Run",
        icon: "edit",
        when: "projectOpen",
        run: ({ arg }) => modifyContext(arg),
      },
      {
        id: "run.stop",
        title: "Stop",
        category: "Run",
        icon: "stop",
        when: "projectOpen",
        run: ({ arg }) => stopAction(arg),
      },
      {
        id: "run.showRunningList",
        title: "Show Running List",
        category: "Run",
        when: "projectOpen",
        enabled: () => runningSessions().length > 0 || useDebugRunSessions.getState().sessions.length > 0,
        run: showRunningList,
      },
      {
        id: "run.stopProcess",
        title: "Stop",
        category: "Run",
        hidden: true,
        run: async ({ arg }) => {
          if (typeof arg !== "number") return;
          const session = useRun.getState().sessions.find((s) => s.runId === arg);
          if (session) await stopSession(session.id);
          else await call(commands.runStop(arg));
        },
      },
      {
        id: "run.whenStopped",
        title: "Wait for a Stopping Process",
        category: "Run",
        hidden: true,
        run: ({ arg }) => (typeof arg === "number" ? whenStopped(arg) : undefined),
      },
      {
        id: "run.rerun",
        title: "Rerun",
        category: "Run",
        icon: "rerun",
        when: "projectOpen && (activeToolWindow == 'run' || activeToolWindow == 'services')",
        run: () => rerunActive(),
      },
      {
        id: "run.cmakeChooseProfile",
        title: "Select CMake Profile…",
        category: "Run",
        keywords: ["cmake", "profile", "preset", "build type"],
        run: () => void toggleCMakeProfiles(),
      },
      {
        id: "run.cmakeSelectProfile",
        title: "Use CMake Profile",
        category: "Run",
        hidden: true,
        run: async ({ arg }) => {
          if (typeof arg !== "string" || !arg) return;
          try {
            await selectCMakeProfile(arg);
          } catch (e) {
            notifications().notify({ level: "error", title: "Cannot select the CMake profile", body: String(e) });
          }
        },
      },
      {
        id: "run.unrealChooseTarget",
        title: "Select Unreal Target…",
        description: "Chooses the target, configuration and platform that are built and run",
        category: "Build",
        keywords: ["unreal", "target", "configuration", "platform", "development", "shipping", "debuggame"],
        when: "projectOpen && unrealProject",
        run: () => void toggleUnrealTargets(),
      },
      {
        id: "run.unrealSelectTarget",
        title: "Use Unreal Target",
        category: "Build",
        hidden: true,
        run: async ({ arg }) => {
          try {
            await selectUnrealTarget(arg as UnrealChoice);
          } catch (e) {
            notifications().notify({ level: "error", title: tx("Cannot select the Unreal target"), body: String(e) });
          }
        },
      },
      {
        id: "run.androidChooseVariant",
        title: "Select Build Variant…",
        category: "Build",
        keywords: ["android", "build variant", "flavor", "build type", "debug", "release"],
        when: "projectOpen && androidProject",
        run: () => toggleAndroidVariants(),
      },
      {
        id: "run.androidSelectVariant",
        title: "Use Build Variant",
        category: "Build",
        hidden: true,
        run: async ({ arg }) => {
          const { module, variant } = (arg ?? {}) as { module?: string | null; variant?: string };
          if (typeof variant !== "string" || !variant) return;
          try {
            await selectAndroidVariant(module ?? null, variant);
          } catch (e) {
            notifications().notify({ level: "error", title: tx("Cannot select the build variant"), body: String(e) });
          }
        },
      },
      {
        id: "run.androidLaunchAvd",
        title: "Launch Emulator",
        category: "Run",
        keywords: ["android", "avd", "emulator", "virtual device", "start"],
        when: "projectOpen && androidProject",
        run: ({ arg }) => void startAvd(arg, false),
      },
      {
        id: "run.androidColdBootAvd",
        title: "Cold Boot Emulator",
        category: "Run",
        keywords: ["android", "avd", "emulator", "snapshot", "no-snapshot-load"],
        when: "projectOpen && androidProject",
        run: ({ arg }) => void startAvd(arg, true),
      },
      {
        id: "run.androidStopEmulator",
        title: "Stop Emulator",
        category: "Run",
        keywords: ["android", "avd", "emulator", "kill", "shut down"],
        when: "projectOpen && androidProject",
        run: async ({ arg }) => {
          const id = typeof arg === "string" && arg ? arg : chosenAndroidDevice()?.id;
          if (!id) return;
          try {
            await stopEmulator(id);
          } catch (e) {
            notifications().notify({ level: "error", title: tx("Cannot stop the emulator"), body: String(e) });
          }
        },
      },
      {
        id: "run.androidPairWifi",
        title: "Pair Devices Using Wi-Fi…",
        category: "Run",
        keywords: ["android", "adb", "wireless", "wifi", "pair", "connect"],
        when: "projectOpen && androidProject",
        run: () => openAndroidPairDialog(() => void refreshAndroidDevices()),
      },
      {
        id: "run.androidSdkSettings",
        title: "Android SDK Settings…",
        category: "Build",
        keywords: ["android", "sdk", "android_home", "sdkmanager"],
        run: () => void executeAction("file.settings", "languages.android"),
      },
      {
        id: "run.cmakeSettings",
        title: "CMake Settings…",
        category: "Run",
        run: () => void executeAction("file.settings", "build.cmake"),
      },
      {
        id: "run.cmakeReload",
        title: "Reload CMake Project",
        category: "Build",
        icon: "refresh",
        keywords: ["cmake", "configure", "reload", "compile_commands"],
        run: () => void reloadCMake(false),
      },
      {
        id: "run.cmakeInstall",
        title: "Install",
        description: "Installs the CMake project (cmake --install) after building it",
        category: "Build",
        keywords: ["cmake", "install", "make install"],
        when: "projectOpen && run.cmakeBuild",
        run: () => {
          const build = getContext()["run.cmakeBuild"];
          const configs = useRun.getState().configs;
          // The selected profile's install, else the first one detected.
          const install =
            (typeof build === "string" && configs.find((c) => c.id === build.replace(/:build$/, ":install"))) ||
            configs.find((c) => c.kind === "cmake" && c.args[0] === "--install");
          if (install) void startRun(install);
        },
      },
      {
        id: "run.cmakeResetCache",
        title: "Reset Cache and Reload CMake Project",
        category: "Build",
        keywords: ["cmake", "cache", "CMakeCache.txt", "clean", "reconfigure"],
        run: () => void reloadCMake(true),
      },
      {
        id: "run.flutterChooseDevice",
        title: "Select Flutter Device…",
        category: "Run",
        when: "flutterProject",
        run: () => {
          const chooserOpen = !useFlutterDevices.getState().chooserOpen;
          useFlutterDevices.setState({ chooserOpen });
          if (chooserOpen) void call(commands.flutterDevicesRefresh()).catch(() => undefined);
        },
      },
      {
        id: "run.flutterSelectDevice",
        title: "Use Flutter Device",
        category: "Run",
        hidden: true,
        when: "flutterProject",
        run: ({ arg }) => {
          if (typeof arg === "string") selectFlutterDevice(arg);
        },
      },
      {
        id: "run.flutterRestartDaemon",
        title: "Restart Flutter Daemon",
        category: "Run",
        when: "flutterProject",
        run: () => restartFlutterDaemon(),
      },
      {
        id: "run.flutterAttach",
        title: "Flutter Attach",
        category: "Run",
        icon: "debug",
        description: "Attach the debugger to the app of the selected Flutter configuration, started elsewhere",
        when: "flutterProject",
        run: () => flutterAttachSelected(),
      },
      {
        id: "run.flutterHotReload",
        title: "Hot Reload",
        category: "Run",
        icon: "hot-reload",
        description: "Flutter: inject the changed sources into the running app",
        when: "run.flutterHotReloadable",
        run: () => {
          const session = hotReloadSession();
          if (session) hotReload(session.id);
        },
      },
      {
        id: "run.flutterHotRestart",
        title: "Hot Restart",
        category: "Run",
        icon: "refresh",
        description: "Flutter: restart the app, discarding its state",
        when: "run.flutterHotReloadable",
        run: () => {
          const session = hotReloadSession();
          if (session) hotRestart(session.id);
        },
      },
      {
        id: "run.chooseConfig",
        title: "Select Run/Debug Configuration…",
        description:
          'Run a configuration (hold Shift to debug); the title bar widget passes "select" to only select one',
        category: "Run",
        when: "projectOpen",
        run: async ({ arg }) => {
          if (useRun.getState().chooserOpen || chooserJustClosed()) {
            useRun.setState({ chooserOpen: false });
            return;
          }
          await ensureConfigs();
          useRun.setState({ chooserOpen: true, chooserMode: arg === "select" ? "select" : "run" });
        },
      },
      {
        id: "run.chooseDebugConfig",
        title: "Debug…",
        description: "Choose a run/debug configuration and debug it",
        category: "Run",
        keywords: ["choose and debug configuration"],
        when: "projectOpen",
        run: async () => {
          if (useRun.getState().chooserOpen || chooserJustClosed()) {
            useRun.setState({ chooserOpen: false });
            return;
          }
          await ensureConfigs();
          useRun.setState({ chooserOpen: true, chooserMode: "debug" });
        },
      },
      {
        id: "run.editConfigs",
        title: "Edit Configurations…",
        category: "Run",
        icon: "settings",
        when: "projectOpen",
        keywords: ["run configuration", "launch"],
        run: async ({ arg }) => {
          await ensureConfigs();
          const target = typeof arg === "string" ? arg : null;
          useRun.setState({ chooserOpen: false });
          if (await openRunConfigsWindow({ target })) return;
          useRun.setState({
            editorOpen: true,
            chooserOpen: false,
            editTarget: target,
          });
        },
      },
      {
        id: "run.importVscodeLaunch",
        title: "Import Run Configurations from .vscode/launch.json",
        category: "Run",
        when: "projectOpen",
        keywords: ["launch.json", "vscode", "visual studio code", "debug configuration"],
        run: () => openImport("vscode"),
      },
      {
        id: "run.importJetbrains",
        title: "Import Run Configurations from JetBrains (.run, .idea)",
        category: "Run",
        when: "projectOpen",
        keywords: ["pycharm", "webstorm", "intellij", "run.xml", "workspace.xml", "run configuration"],
        run: () => openImport("jetbrains"),
      },
      {
        id: "run.debugConfig",
        title: "Debug Configuration",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          await ensureConfigs();
          const config = configFromArg(arg);
          const show = arg && typeof arg === "object" && "show" in arg ? (arg as { show?: boolean }).show : undefined;
          if (config) await debugConfig(config, [], show);
        },
      },
      {
        id: "run.rerunFailed",
        title: "Rerun Failed Tests",
        category: "Run",
        icon: "rerun",
        when: "projectOpen && run.canRerunFailed",
        keywords: ["failed tests", "rerun"],
        run: async () => {
          const s = useRun.getState();
          const id =
            (s.activeSession && failedTests(s.activeSession).length ? s.activeSession : null) ??
            [...s.sessions].reverse().find((x) => failedTests(x.id).length > 0)?.id;
          if (!id || !(await rerunFailed(id)))
            notifications().notify({
              group: "run",
              level: "info",
              title: "No failed tests to rerun",
              key: "run-rerun-failed",
            });
        },
      },
      {
        id: "run.recentTests",
        title: "Recent Tests",
        description: "Rerun a test that failed lately, or tests that passed",
        category: "Run",
        when: "projectOpen",
        keywords: ["rerun", "failed tests"],
        enabled: () => recentTests().length > 0,
        run: () => useRecentTests.setState({ open: true }),
      },
      {
        id: "run.expandAllTests",
        title: "Expand All",
        category: "Run",
        icon: "expand-all",
        when: "projectOpen && activeToolWindow == 'run'",
        keyWhen: TEST_TREE_FOCUS,
        run: () => testTree.expandAll?.(),
      },
      {
        id: "run.collapseAllTests",
        title: "Collapse All",
        category: "Run",
        icon: "collapse-all",
        when: "projectOpen && activeToolWindow == 'run'",
        keyWhen: TEST_TREE_FOCUS,
        run: () => testTree.collapseAll?.(),
      },
      {
        id: "run.exportTestResults",
        title: "Export Test Results…",
        description: "Save the test results as an HTML report or IDEA's XML",
        category: "Run",
        icon: "export",
        when: "projectOpen && activeToolWindow == 'run'",
        keywords: ["test", "results", "report", "html", "xml", "save"],
        enabled: () => testTree.exportResults !== null,
        run: () => testTree.exportResults?.(),
      },
      {
        id: "run.toggleTestDurations",
        title: "Show Test Durations",
        category: "Run",
        when: "projectOpen",
        enabled: () => testTree.toggleDurations !== null,
        toggled: () => testTree.showDurations === true,
        run: () => testTree.toggleDurations?.(),
      },
      {
        id: "run.toggleTrackRunningTest",
        title: "Track Running Test",
        category: "Run",
        when: "projectOpen",
        enabled: () => testTree.toggleTrackRunning !== null,
        toggled: () => testTree.trackRunning === true,
        run: () => testTree.toggleTrackRunning?.(),
      },
      {
        id: "run.toggleSelectFirstFailedTest",
        title: "Select First Failed Test When Finished",
        category: "Run",
        when: "projectOpen",
        enabled: () => testTree.toggleSelectFirstFailed !== null,
        toggled: () => testTree.selectFirstFailed === true,
        run: () => testTree.toggleSelectFirstFailed?.(),
      },
      {
        id: "run.toggleNavigateWithSingleClick",
        title: "Navigate with Single Click",
        category: "Run",
        when: "projectOpen",
        enabled: () => testTree.toggleNavigateOnClick !== null,
        toggled: () => testTree.navigateOnClick === true,
        run: () => testTree.toggleNavigateOnClick?.(),
      },
      {
        id: "run.reloadConfigs",
        title: "Reload Run Configurations",
        category: "Run",
        icon: "refresh",
        when: "projectOpen",
        run: () => {
          clearRuntimeCache();
          invalidateCargoTargets();
          return loadConfigs();
        },
      },
      {
        id: "run.agentStart",
        title: "Run Agent Command",
        description:
          "Runs `{ name, command, cwd, env }` from the MCP server's `run_command` in the agent tab `name`; throws when it did not start.",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: ({ arg }) => startAgentRun(arg as AgentRunRequest),
      },
      {
        id: "run.mcpStart",
        title: "Run Configuration for an Agent",
        description:
          "Starts the configuration the MCP server's `execute_run_configuration` prepared (before launch tasks done) in a Run tool window tab; throws when it did not start.",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const session = await startRun(arg as import("@/bindings").RunConfig, undefined, undefined, {
            prepared: true,
          });
          if (!session || session.status === "failed") throw new Error("The run did not start");
        },
      },
      {
        id: "run.mcpPoints",
        title: "Find Run Points for an Agent",
        description:
          "Reports the run points of `{ path, text, line }` to the MCP server's `get_run_configurations`: all of the file's, or the one at `line`.",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const { path, text, line, onFound } = arg as {
            path: string;
            text: string;
            line: number | null;
            onFound: (points: RunPoint[]) => void;
          };
          onFound(await runPoints(path, text, line));
        },
      },
      {
        id: "run.pluginBuildBeforeDebug",
        title: "Build Plugin Configuration",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const { config, show, onBuilt } = arg as {
            config: RunConfig;
            show?: boolean;
            onBuilt: (id: import("@/bindings").RunId) => void;
          };
          const build = JSON.parse(config.params?.["plugin.launchBuilt"] ?? "{}") as {
            program: string;
            args: string[];
          };
          if (!build.program || !Array.isArray(build.args)) throw new Error("Missing plugin build command");
          const buildConfig: RunConfig = {
            id: `${config.id}:launch-built-build`,
            name: config.name,
            kind: "plugin",
            command: build.program,
            args: build.args,
            cwd: config.cwd,
            env: config.env,
            detected: false,
            isTest: false,
            debugAdapter: null,
            allowParallel: false,
          };
          let finish!: (success: boolean) => void;
          const exited = new Promise<boolean>((resolve) => (finish = resolve));
          const session = await startRun(buildConfig, undefined, undefined, {
            show,
            prepared: true,
            noDevice: true,
            onExit: (code, stopped) => finish(code === 0 && !stopped),
          });
          if (session?.status === "finished") finish(session.exitCode === 0 && !session.stopped);
          if (!session || session.status === "failed" || session.runId === null || !(await exited)) {
            throw new Error("Plugin build failed");
          }
          onBuilt(session.runId);
        },
      },
      {
        id: "run.pluginStart",
        title: "Run Plugin Configuration",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const a = arg as {
            config: import("@/bindings").RunConfig;
            debug: boolean;
            onExit: (code: number | null, stopped: boolean) => void;
          };
          if (a.debug && parsePluginJavaDebug(a.config)) {
            if (!getAction("debug.attach")) throw new Error("Debugger unavailable");
            const session = await debugPluginJava(a.config, { onExit: a.onExit });
            if (!session || session.status === "failed") throw new Error("Run did not start");
            if (session.runId === null && session.status === "finished") a.onExit(session.exitCode, !!session.stopped);
            return;
          }
          if (a.debug && attachesToChild(a.config)) {
            if (!getAction("debug.attach")) throw new Error("Debugger unavailable");
            const session = await debugAttachingToChild(a.config, { onExit: a.onExit });
            if (!session || session.status === "failed") throw new Error("Run did not start");
            if (session.runId === null && session.status === "finished") a.onExit(session.exitCode, !!session.stopped);
            return;
          }
          if (a.debug) {
            if (!getAction("debug.pluginStart")) throw new Error("Debugger unavailable");
            await executeActionOrThrow("debug.pluginStart", a);
            return;
          }
          const session = await startRun(a.config, undefined, undefined, { onExit: a.onExit });
          if (!session || session.status === "failed") throw new Error("Run did not start");
          if (session.runId === null && session.status === "finished") a.onExit(session.exitCode, !!session.stopped);
        },
      },
      {
        id: "run.pluginStop",
        title: "Stop Plugin Run",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const { id } = (arg ?? {}) as { id?: string };
          if (!id) throw new Error("Missing run id");
          const runSession = useRun
            .getState()
            .sessions.find((s) => String(s.runId) === id || s.config.params?.["plugin.operation"] === id);
          if (runSession) {
            await stopSession(runSession.id);
            return;
          }
          const dbg = useDebugRunSessions
            .getState()
            .serviceSessions.find((d) => String(d.processId) === id && d.status !== "terminated");
          if (dbg) {
            await dbg.stop();
            return;
          }
          throw new Error(`No active run '${id}'`);
        },
      },
      {
        id: "run.pluginUpsert",
        title: "Save Plugin Run Configuration",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const a = (arg ?? {}) as {
            pluginId?: string;
            draft?: {
              id: string | null;
              typeId: string;
              name: string;
              command: string | null;
              args: string[];
              cwd: string | null;
              env: [string, string][];
              params: [string, string][];
              allowParallel: boolean;
            };
            onSaved?: (id: string) => void;
          };
          if (!a.pluginId || !a.draft) throw new Error("Missing run configuration draft");
          await ensureConfigs();
          const kind = `plugin:${a.pluginId}:${a.draft.typeId}`;
          const existingAll = useRun.getState().configs;
          const userConfigs = existingAll.filter((c) => !c.detected);
          let id = a.draft.id?.trim() || "";
          if (id) {
            const match = existingAll.find((c) => c.id === id);
            if (match && match.kind !== kind) {
              throw new Error(`Configuration '${id}' belongs to '${match.kind}', not '${kind}'`);
            }
          } else {
            id = `${kind}:${crypto.randomUUID().slice(0, 8)}`;
          }
          const base = existingAll.find((c) => c.id === id);
          const nextConfig: RunConfig = {
            ...(base ?? {
              id,
              name: a.draft.name,
              kind,
              command: "",
              args: [],
              cwd: null,
              env: {},
              detected: false,
              isTest: false,
              debugAdapter: null,
              allowParallel: false,
              emulateTerminal: false,
              params: {},
            }),
            id,
            kind,
            name: a.draft.name,
            command: a.draft.command ?? base?.command ?? "",
            args: [...a.draft.args],
            cwd: a.draft.cwd,
            env: Object.fromEntries(a.draft.env),
            params: { ...(base?.params ?? {}), ...Object.fromEntries(a.draft.params) },
            allowParallel: a.draft.allowParallel,
            detected: false,
          };
          const updated = userConfigs.some((c) => c.id === id)
            ? userConfigs.map((c) => (c.id === id ? nextConfig : c))
            : [...userConfigs, nextConfig];
          const { saveUserConfigs } = await import("./store");
          await saveUserConfigs(updated, []);
          useRun.setState({ selectedId: id });
          a.onSaved?.(id);
        },
      },
      {
        id: "run.runConfig",
        title: "Run Configuration",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          await ensureConfigs();
          const config = configFromArg(arg);
          if (!config) return;
          // `{ config, onExit }`: told when the process exits, or right away when it didn't start.
          // With it, `show: false` leaves the Run window closed, aborting `signal` stops the process, and
          // runs with the same `launch` keep each other's tabs.
          const { onExit, show, signal, launch } = (typeof arg === "object" && arg !== null ? arg : {}) as {
            onExit?: (code: number | null, stopped: boolean) => void;
            show?: boolean;
            signal?: AbortSignal;
            launch?: string;
          };
          if (typeof onExit !== "function") {
            await startRun(config);
            return;
          }
          let ended = false;
          const end = (code: number | null, stopped: boolean) => {
            if (ended) return;
            ended = true;
            onExit(code, stopped);
          };
          const session = await startRun(config, undefined, undefined, {
            onExit: end,
            show,
            chain: launch ? [launch] : undefined,
          });
          if (!session || session.status === "failed") return end(null, false);
          if (session.runId === null && session.status === "finished") return end(session.exitCode, !!session.stopped);
          const { id } = session;
          // A tab closed or rerun meanwhile takes its exit listener with it.
          const watch = () => {
            if (!ended && !ownsRunTab(id, end)) end(null, true);
            if (ended) unsubscribe();
          };
          const unsubscribe = useRun.subscribe(watch);
          watch();
          const stop = () => {
            if (!ended && ownsRunTab(id, end)) void stopSession(id);
          };
          if (signal?.aborted) stop();
          else signal?.addEventListener("abort", stop, { once: true });
        },
      },
      {
        id: "run.withExecutor",
        title: "Run with Executor",
        description:
          "Runs with a contributed executor (`{ executor, config? }` or `{ executor, context }`): the given or selected configuration, or the context.",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          if (!arg || typeof arg !== "object" || typeof (arg as { executor?: unknown }).executor !== "string") return;
          const { executor, config, context } = arg as { executor: string; config?: unknown; context?: unknown };
          if (context !== undefined) {
            if (!(await executeContext(executor, context === true ? undefined : context))) nothingToRun();
            return;
          }
          await ensureConfigs();
          if (config === undefined && currentFileSelected()) {
            if (!(await executeContext(executor, CURRENT_FILE))) nothingToRun();
            return;
          }
          const target = config !== undefined ? configFromArg(config) : selectedConfig();
          if (!target) {
            useRun.setState({ chooserOpen: true, chooserMode: "run" });
            return;
          }
          await runWithExecutor(target, executor);
        },
      },
      {
        id: "run.createConfig",
        title: "Create Run Configuration",
        description:
          "Saves the given `RunConfig` as a user configuration and opens it in Edit Configurations; a saved one with its id opens unchanged.",
        category: "Run",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          if (!arg || typeof arg !== "object") return;
          await ensureConfigs();
          const config = arg as RunConfig;
          const { configs, temporary } = useRun.getState();
          const created = createdConfigs(configs, temporary, config);
          if (created) await saveUserConfigs(created);
          selectConfig(config.id);
          useRun.setState({ editorOpen: true, chooserOpen: false, editTarget: config.id });
        },
      },
    ]),
    onIdeEvent("runExited", (e) => onRunExited(e.run, e.code)),
    onIdeEvent("projectRootsChanged", () => {
      invalidateCargoTargets();
      scheduleReload();
    }),
    // Lets other title items follow the selected configuration (e.g. Build targets the selected run configuration).
    (() => {
      const syncBuildTarget = () => {
        const s = useRun.getState();
        const selected = s.configs.find((c) => c.id === s.selectedId);
        const projectRoot = useProject.getState().project?.root ?? null;
        const gradle = useBuildModel.getState().model?.gradle ?? [];
        const build = selectedBuildTarget(selected, s.configs, projectRoot, gradle);
        setContext("run.selectedKind", selected?.kind ?? "");
        setContext("run.cmakeBuild", build.cmake);
        setContext("run.buildTarget", build.target);
        setContext("run.buildTargetName", build.name);
      };
      syncBuildTarget();
      const unsubRun = useRun.subscribe((s) => {
        syncBuildTarget();
        setContext("run.updatableRunning", updatableSessions().length > 0);
        syncFlutterRunApps(s.sessions);
        setContext("run.flutterHotReloadable", !!hotReloadSession());
      });
      const unsubModel = useBuildModel.subscribe(syncBuildTarget);
      const unsubProject = useProject.subscribe((s, prev) => {
        if (s.project?.root !== prev.project?.root) syncBuildTarget();
      });
      return () => {
        unsubRun();
        unsubModel();
        unsubProject();
        setContext("run.selectedKind", "");
        setContext("run.cmakeBuild", null);
        setContext("run.buildTarget", null);
        setContext("run.buildTargetName", null);
      };
    })(),
    useFlutterRunApps.subscribe(() => setContext("run.flutterHotReloadable", !!hotReloadSession())),
    // Agent tabs (`run_command`): the archive keeps at most Settings' number of them.
    useRun.subscribe((s, prev) => {
      if (s.sessions !== prev.sessions) trimAgentArchive();
    }),
    onWorkflowSettingsChange(() => agentRunSettings(), trimAgentArchive),
    (() => {
      let prevLocation = projectLocation(useProject.getState().project?.root);
      return useProject.subscribe((s, prev) => {
        const nextLocation = projectLocation(s.project?.root);
        if (nextLocation === prevLocation && s.project?.trusted === prev.project?.trusted) return;
        const wasRemote = !!prevLocation && parseRemoteLocation(prevLocation) !== null;
        prevLocation = nextLocation;
        resetRuns(!wasRemote);
        invalidateCargoTargets();
        useStackTraces.setState({ tabs: [], dialog: null });
        void loadDeviceProviders();
        if (s.project) void loadConfigs();
      });
    })(),
    // Here, not in the title bar: runs use the chosen device with the toolbar hidden too.
    initAndroidModules(),
    initAndroidDeviceProvider(),
  ];

  setBeforeLaunchRunner(runBeforeLaunch);
  disposers.push(() => setBeforeLaunchRunner(null));
  provideRunConfigurationChecks(configurationChecks);
  disposers.push(() => provideRunConfigurationChecks(undefined));
  provideRunOutput({ subscribe: subscribeOutput });
  disposers.push(() => provideRunOutput(undefined));
  provideRunConfigurationLookup((kind, directory) => {
    const { project } = useProject.getState();
    if (!project?.trusted) return false;
    const owner = projectFolder(project, directory);
    if (!owner || !isSameOrInside(directory, owner.root)) return false;
    return useRun.getState().configs.some((config) => {
      if (config.kind !== kind) return false;
      const path = runDirectory(config.module ?? config.cwd);
      return isSameOrInside(path, owner.root) && projectFolder(project, path)?.root === owner.root;
    });
  });
  disposers.push(() => provideRunConfigurationLookup(undefined));
  void loadDeviceProviders();
  if (hasProject()) void loadConfigs();

  disposers.push(watchSavesForAutoRerun());
  disposers.push(watchJetbrainsImportOffer());

  // Reload when run.toml or build files change on disk (cheap; detection is fast).
  disposers.push(
    onIdeEvent("fsChanged", (e) => {
      const paths = [...e.created, ...e.modified, ...e.removed];
      // A file that moved or was deleted leaves its context configuration behind.
      dropStaleContextConfigs(e.removed);
      if (
        paths.some((p) => /(?:^|\/)(?:Cargo\.toml|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/.test(p)) ||
        [...e.created, ...e.removed].some((p) => p.endsWith(".rs"))
      )
        invalidateCargoTargets();
      if (paths.some((p) => /(?:^|\/)go\.(?:mod|work)$/.test(p))) invalidateGoModules();
      if (paths.some((p) => p.endsWith("/__init__.py"))) invalidatePythonPackages();
      if (paths.some((p) => CONFIG_FILES.test(p))) scheduleReload();
    }),
    onRunConfigurationsChanged(() => scheduleReload()),
    useContextKeys.subscribe((s, prev) => {
      if (prev["build.running"] && !s["build.running"]) scheduleReload();
    }),
    // CMake build directories never described by CMake are configured once, so their targets show up.
    useRun.subscribe((s, prev) => {
      const root = useProject.getState().project?.root;
      if (root && s.configs !== prev.configs) {
        reloadCMakeProjects(root, s.configs, (config) => startRun(config, undefined, undefined, { show: false }));
      }
    }),
    onIdeEvent("runExited", (e) => {
      if (useRun.getState().sessions.some((s) => s.runId === e.run && s.config.kind === "cmake")) scheduleReload();
    }),
    // Detected configs carry the selected toolchains (interpreter, JDK, Maven home and options).
    onIdeEvent("settingsChanged", (e) => {
      if (
        !e.key ||
        // `run.local.toml` was edited; Git ignores it, so `fsChanged` leaves it out.
        e.key === "run.local" ||
        e.key === "languages" ||
        e.key.startsWith("languages.") ||
        e.key === "cmake" ||
        e.key.startsWith("cmake.") ||
        e.key === "unreal" ||
        e.key.startsWith("unreal.") ||
        e.key === "toolchains" ||
        e.key.startsWith("toolchains.")
      )
        scheduleReload();
    }),
  );

  // Hidden tabs pause rAF: move pending console flushes to timeouts (and back on
  // return) so output keeps draining while a run continues in the background.
  const onVisibility = () => rescheduleConsoleFlushes();
  document.addEventListener("visibilitychange", onVisibility);
  disposers.push(() => document.removeEventListener("visibilitychange", onVisibility));

  return () => {
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
    reloadFirstAt = undefined;
    disposers.reverse().forEach((d) => d());
    resetRuns();
  };
}

/** Starts AVD `arg` (else the chosen one) and chooses it once it is online. */
async function startAvd(arg: unknown, cold: boolean): Promise<void> {
  const name = typeof arg === "string" && arg ? arg : avdOf(chosenAndroidDevice()?.id ?? "");
  if (!name) return;
  try {
    await launchAvd(name, cold);
  } catch (e) {
    notifications().notify({ level: "error", title: tx`Cannot start ${name}`, body: String(e) });
  }
}
