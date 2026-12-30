/**
 * Run state: configurations, the selected configuration and run sessions
 * (one Run tool window tab each). Output streams through a Channel into a
 * per-session `ConsoleModel`, batched per animation frame.
 */
import { withGradleTestRun, withMavenRunnerToggles } from "@/platform/buildModel";
import { withRunTarget } from "@/platform/runTargetSelection";
import { onFlutterDevice, sameRunInstance } from "@/workbench/flutterDevices";
import { notifyMacroError, withExpandedRunMacros } from "./cwdMacros";
import { chosenDevice, onDevice } from "./devices";
import { ANDROID_KIND, androidRecovery, offerLogcat } from "./androidType";
import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import {
  call,
  commands,
  isTauri,
  isCancelled,
  nextRequestId,
  onIdeEvent,
  type RequestId,
  type OutputChunk,
  type RunConfig,
  type RunId,
  type RunImportSource,
  type TestCaseReport,
  type UnityTestRun,
} from "@/platform/ipc";
import {
  findJavaModule,
  isJvmApplication,
  JavaBuildFailedError,
  parseJavaArgs,
  prepareJavaLaunch,
  remoteJavaAgentNote,
} from "@/platform/javaLaunch";
import { downloadJdkActions } from "@/platform/jdk";
import { buildToolRecovery, goSdkRecovery, goSettingsAction } from "@/platform/buildToolRecovery";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { canUseCocosPreview } from "@/platform/cocosPreview";
import creatorDebug from "@/platform/cocosDebug.json";
import { executeAction } from "@/platform/actions";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  maybeEditorService,
  notifications,
  stripTransientPluginParams,
  toolWindowService,
  useDebugRunSessions,
} from "@/workbench/contributions";
import { expireAspireDashboard, watchAspireDashboard } from "@/workbench/aspireDashboard";
import { applyBuildPolicyToCommand } from "./buildCommand";
import { ConsoleModel } from "./console";
import { jvmFrameTarget } from "./links";
import { confirmRerun, confirmTerminate } from "./dialogs";
import {
  createTestParser,
  frameworkFor,
  TestResults,
  withTestReporting,
  type TestEvent,
  type TestNode,
  type TestOutputParser,
  nodeStatus,
} from "./testing";
import { PluginTestOutput } from "./testing/plugin";
import { GoTestOutput } from "./testing/go";
import { RecordsOutput } from "./testing/records";
import { SwiftTestOutput } from "./testing/swift";
import { DotnetReports } from "./testing/dotnet";
import { XcodeReports, xcresultEvents } from "./testing/xcode";
import { testResultsXml } from "./testing/export";
import { moveToReportedClasses } from "./testing/jvm";
import { RubyTestOutput } from "./testing/ruby";
import { TeamcityOutput } from "./testing/teamcity";
import type { TestLocation, TestStdout } from "./testing/types";
import { flutterMachineOutput, isFlutterMachineRun } from "./flutterMachine";
import { recordTestStates } from "./testing/states";
import { clearRecentTests, noteTestSelection, recordRecentTests } from "./recentTests";
import { packageScript, watchLaunch } from "./testing/watch";
import { escapeRegExp, failedTestPaths, leafTestPaths, rerunFailedConfigs, testsConfigs } from "./testing/rerun";
import { testsBySubproject } from "./testing/gradleSubprojects";
import { followsVariant, withChosenVariant } from "./androidVariantRun";
import {
  snapshotFailures,
  snapshotRunner,
  snapshotTestConfigs,
  snapshotUpdateArgs,
  targetNodes,
} from "./testing/snapshots";
import type { StateQuery } from "./testing/states";
import {
  buildCMake,
  cmakeChooserConfigs,
  cmakeCompanionBuilds,
  isCMakeBuild,
  isCMakeProjectConfig,
  isCMakeTargetBuild,
} from "./cmake";
import { compoundChildren, uniqueName } from "./configs";
import { remoteLabel, startWithRemedies } from "./remote";
import { TerminalOutput } from "./terminalOutput";
import { typeFor, typeForConfig } from "./types";
import { agentName } from "./agentConfig";
import { loadRunTemplates } from "./runTemplates";
import { springBootStartupEvent, startedServer, type StartupState } from "@/platform/serverPort";
import { isTomcatStartupLine, tomcatBrowserUrl } from "./tomcat";
import {
  disposeTomcatSession,
  initTomcatSession,
  onTomcatOutputLine,
  onTomcatSessionExit,
  resetTomcatSessions,
} from "./tomcatSession";
import { gradleBootLaunch, gradleDelegation, gradleTestLaunch } from "./gradleRun";
import { configuredBrowserFor } from "./browserField";
import { openUrl, runDirectory } from "./navigate";
import { tx, txPart } from "@/platform/i18n";
import { needsSudoPassword, promptSudoPassword } from "@/workbench/elevation";
import { followLaunchBuild } from "@/workbench/contributions";
import { UnityTestRunEvents } from "./testing/unity";
import { unityConsoleLines } from "./unityConsole";
import {
  UNITY_CONFIG_KIND,
  UNITY_CONSOLE_ID,
  UNITY_CONSOLE_KIND,
  UNITY_TEST_KIND,
  unityConsoleConfig,
  unityTestConfig,
  unityTestConfigId,
  unityTestFilter,
  unityTestMode,
} from "./unity";

/** The permanent "Current File" pseudo-configuration of the chooser (runs the active file's context). */
export const CURRENT_FILE = "current-file";

export type SessionStatus = "starting" | "running" | "stopping" | "finished" | "failed";

/** Whether the process is alive: starting, running, or shutting down after Stop. */
export function isLive(s: { status: SessionStatus }): boolean {
  return s.status === "starting" || s.status === "running" || s.status === "stopping";
}

export interface RunSession {
  id: string;
  config: RunConfig;
  runId: RunId | null;
  status: SessionStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  stdinClosed: boolean;
  /** Stopped by the user; a non-zero exit code then isn't a failure. */
  stopped?: boolean;
  /** The unfiltered configuration when this run was started by "Rerun Failed Tests". */
  baseConfig?: RunConfig;
  /** "Emulate terminal in output console": the output is a terminal. */
  terminal?: boolean;
  /** The HTTP port the application's embedded web server reported it started on. */
  httpPort?: number;
  /** Its servlet context path on that port, when the server reported one. */
  httpPath?: string;
  /** Application startup phase for long-booting services (Spring Boot / Tomcat). */
  startupState?: StartupState;
  /** The configuration whose launch this run is part of: its own, or the one it runs before (`launchOf`). */
  launch?: string;
  /** Pinned tab: once finished, a later run opens a new tab instead of taking its place. */
  pinned?: boolean;
  /** Commit checks own these tabs so their output stays available for review. */
  backgroundCheck?: boolean;
  /** Jest / Vitest watch mode: the process reruns the tests after each edit. */
  watching?: boolean;
  /** "Rerun Automatically": the tests run again after saves (`autoRerun.ts`). */
  autoRerun?: boolean;
}

interface SessionRuntime {
  dotnetReports?: DotnetReports;
  xcodeReports?: XcodeReports;
  resolveRequest?: { id: RequestId; controller: AbortController };
  console: ConsoleModel;
  tests: TestResults | null;
  parser: TestOutputParser | null;
  pluginTests: PluginTestOutput | null;
  /** Machine-readable stdout (`go test -json`, `--teamcity`, the Ruby reporter): fed to the parser, shown decoded. */
  stdout: TestStdout | null;
  /** "Show console when a message is printed to stderr", for stderr decoded from `stdout` (`testStdErr`). */
  onDecodedStderr?: () => void;
  queue: OutputChunk[];
  /**
   * rAF id while the page is visible, timeout id while hidden (rAF pauses in
   * background tabs) or while waiting out `FLUSH_INTERVAL`.
   */
  flushHandle: { raf: number } | { timeout: number } | null;
  /** When output was last shown (`performance.now()`). */
  flushedAt: number;
  /** Bumped per start so output from a previous run in the same tab is ignored. */
  generation: number;
  /** Called with every complete output line (e.g. waiting for a JDWP agent). */
  lineListeners: Array<(text: string) => void>;
  /** Called with every line the IDE printed itself (`OutputChunk::System`). */
  systemListeners: Array<(text: string) => void>;
  /** Called with output as shown (the Debug console of a debugger attached to this process). */
  outputListeners: Set<OutputListener>;
  /** Called once the process exited (run executors: collect a coverage report…). */
  onExit?: (exitCode: number | null, stopped: boolean) => void;
  /** Run executors: acts before the stop signal (see `ExecutorLaunch.beforeStop`). */
  beforeStop?: (runId: RunId) => Promise<void>;
  /** A first Stop is waiting for `beforeStop`. */
  hookPending?: boolean;
  /**
   * `runStop` was sent. Every later one is the backend's "kill" (a second `runStop` on a stopping
   * process becomes SIGKILL, which writes no profile), so the first Stop's continuation checks it.
   */
  stopSent?: boolean;
  /** The output being shown was printed before this window attached: its watch cycles aren't new runs. */
  replaying?: boolean;
  /** The exit is known and being applied; a second report of it changes nothing. */
  exiting?: boolean;
  /** User input typed into the console, not yet sent (IDEA: Enter sends the line). */
  input: string;
  /** Output of a run that emulates a terminal (instead of `console`). */
  terminal: TerminalOutput | null;
  /** Last size the terminal console reported (sent once the process has an id). */
  terminalSize: { cols: number; rows: number } | null;
  /** An in-host Unity test run: snapshots from `unityTests` are folded into the session's results. */
  unityTests?: { events: UnityTestRunEvents };
  /** Stops an in-host live console session (the Unity Editor Console) when the user clicks Stop. */
  stopHandler?: () => void;
  /** Removes subscriptions when the runtime is replaced, closed or cleared. */
  dispose?: () => void;
}

interface RunState {
  configs: RunConfig[];
  loaded: boolean;
  loadError: string | null;
  selectedId: string | null;
  /** Ids of temporary configurations (created by gutter / context runs, not saved; last in `configs`). */
  temporary: string[];
  /** Ids of configurations pinned to the top of the chooser, in pin order. */
  pinned: string[];
  /** Ids of the configurations started last, newest first (at most `MAX_RECENT`). */
  recent: string[];
  /** The chooser's "All Configurations" group is expanded (kept per project). */
  allExpanded: boolean;
  /** Chooser groups (kinds, plus "pinned" and "recent") listed collapsed (kept per project). */
  collapsedGroups: string[];
  sessions: RunSession[];
  activeSession: string | null;
  /** Output version per session (re-render trigger for the console). */
  versions: Record<string, number>;
  chooserOpen: boolean;
  /**
   * What the chooser does with a configuration: `select` it (title bar widget), or `run` /
   * `debug` it (⌃⌥R; holding Shift swaps the executor, as IDEA).
   */
  chooserMode: "select" | "run" | "debug";
  editorOpen: boolean;
  /** Config to preselect when the edit dialog opens. */
  editTarget: string | null;
  /** The edit dialog opens with unsaved changes (a temporary configuration to make permanent on OK). */
  editDirty: boolean;
  /** The edit dialog opens by importing from this project file ("Import Run Configurations from…"). */
  editImport: RunImportSource | null;
}

export const useRun = create<RunState>(() => ({
  configs: [],
  loaded: false,
  loadError: null,
  selectedId: null,
  temporary: [],
  pinned: [],
  recent: [],
  allExpanded: false,
  collapsedGroups: [],
  sessions: [],
  activeSession: null,
  versions: {},
  chooserOpen: false,
  chooserMode: "select",
  editorOpen: false,
  editTarget: null,
  editDirty: false,
  editImport: null,
}));

const runtimes = new Map<string, SessionRuntime>();
/** The Unity test session whose `unityTests` snapshots the Editor's single run belongs to. */
let activeUnityRun: { sessionId: string; events: UnityTestRunEvents } | null = null;
let sessionSeq = 0;

export function runtime(sessionId: string): SessionRuntime | undefined {
  return runtimes.get(sessionId);
}

// ---------------------------------------------------------------------------
// Configurations

const SELECTED_KEY = "openidea.run.selected:";

/** The configuration the IDE selected because none was chosen; null once one is. */
let autoSelected: string | null = null;

function readSelected(root: string): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY + root);
  } catch {
    return null;
  }
}

function writeSelected(root: string, id: string | null) {
  try {
    if (id) localStorage.setItem(SELECTED_KEY + root, id);
    else localStorage.removeItem(SELECTED_KEY + root);
  } catch {
    /* storage unavailable */
  }
}

let loadConfigsSeq = 0;
let retainedConfigsVersion = 0;

export async function loadConfigs(): Promise<void> {
  if (useProject.getState().project?.trusted === false) return;
  const seq = ++loadConfigsSeq;
  const root = useProject.getState().project?.root;
  if (!root) {
    useRun.setState({ configs: [], loaded: false, selectedId: null });
    return;
  }
  if (!isTauri()) {
    useRun.setState({ configs: [], loaded: true, loadError: null });
    return;
  }
  try {
    const version = retainedConfigsVersion;
    // Keep references, not copies of detected commands or their environment.
    const retained = new Set([...readIds(RECENT_KEY, root), ...readIds(PINNED_KEY, root)]);
    const keepDependencies = (c: RunConfig) => {
      for (const id of c.compound ?? []) retained.add(id);
      for (const task of c.beforeLaunch ?? []) {
        if ((task.kind === "run" || task.kind === "build") && task.target) retained.add(task.target);
      }
    };
    const temporary = readTemporary(root);
    temporary.forEach(keepDependencies);
    const [saved] = await Promise.all([call(commands.runConfigs([...retained])), loadRunTemplates()]);
    if (seq !== loadConfigsSeq || useProject.getState().project?.root !== root) return;
    // Temporary configs survive reloads (and restarts) until saved or evicted; a saved one wins.
    // They are kept without what settings derived: today's toolchains apply to them, as to the others.
    const kept = temporary.filter((t) => !saved.some((c) => c.id === t.id));
    const temps = kept.length ? await call(commands.runApplySettings(kept)).catch(() => kept) : kept;
    if (seq !== loadConfigsSeq || useProject.getState().project?.root !== root) return;
    // A context run, a deletion or a pin may have changed what the pending request should keep.
    if (version !== retainedConfigsVersion) return loadConfigs();
    const configs = [...saved, ...temps];
    const project = useProject.getState().project;
    const creator = canUseCocosPreview(project);
    const { autoDetectConfigurations, excludedConfigurationTypes } = workflowSettings().run;
    if (creator || project?.unity) saved.forEach(keepDependencies);
    const suggest = (kind: string, id: string) =>
      retained.has(id) || (autoDetectConfigurations && !excludedConfigurationTypes.includes(kind));
    if (creator) {
      for (const preview of [creatorDebug.debugConfiguration, creatorDebug.gameViewConfiguration]) {
        if (configs.some((config) => config.kind === preview.id)) continue;
        let id = preview.id;
        while (configs.some((config) => config.id === id)) id += "-attach";
        if (!suggest(preview.id, id)) continue;
        configs.push({
          id,
          name: tx(preview.label),
          kind: preview.id,
          command: "",
          args: [],
          cwd: null,
          env: {},
          detected: true,
          isTest: false,
          debugAdapter: null,
        });
      }
    }
    if (project?.unity) {
      if (suggest(UNITY_CONFIG_KIND, "unity-editor") && !configs.some((config) => config.kind === UNITY_CONFIG_KIND)) {
        let id = "unity-editor";
        while (configs.some((config) => config.id === id)) id += "-attach";
        configs.push({
          id,
          name: "Unity Editor",
          kind: UNITY_CONFIG_KIND,
          command: "",
          args: [],
          cwd: null,
          env: {},
          detected: true,
          isTest: false,
          debugAdapter: null,
        });
      }
      if (
        suggest(UNITY_CONSOLE_KIND, UNITY_CONSOLE_ID) &&
        !configs.some((config) => config.kind === UNITY_CONSOLE_KIND)
      ) {
        let id = UNITY_CONSOLE_ID;
        while (configs.some((config) => config.id === id)) id += "-console";
        configs.push({ ...unityConsoleConfig(), id });
      }
      for (const mode of ["editMode", "playMode"] as const) {
        if (!suggest(UNITY_TEST_KIND, unityTestConfigId(mode))) continue;
        if (configs.some((config) => config.kind === UNITY_TEST_KIND && unityTestMode(config) === mode)) continue;
        let id = unityTestConfigId(mode);
        while (configs.some((config) => config.id === id)) id += "-unity";
        configs.push({ ...unityTestConfig(mode), id });
      }
    }
    const cmake = configs.some(isCMakeProjectConfig);
    const available = cmake ? cmakeChooserConfigs(configs) : configs;
    const companions = cmakeCompanionBuilds(configs);
    // A selection the IDE made itself moves to an Android app the first Gradle sync found.
    const { selectedId: current, configs: before } = useRun.getState();
    const appAppeared =
      current === autoSelected &&
      configs.some((c) => c.kind === ANDROID_KIND) &&
      !before.some((c) => c.kind === ANDROID_KIND);
    const savedSelection = (appAppeared ? null : current) ?? readSelected(root);
    const stored = savedSelection === null ? null : (companions.get(savedSelection) ?? savedSelection);
    const history = (key: string) => {
      const ids = readIds(key, root);
      return companions.size ? [...new Set(ids.map((id) => companions.get(id) ?? id))] : ids;
    };
    const defaults = cmake ? cmakeChooserConfigs(saved) : saved;
    // Keep saved previews editable on other hosts without automatically selecting an unavailable debugger.
    const selectable = (c: RunConfig) =>
      creator || (c.kind !== creatorDebug.debugConfiguration.id && c.kind !== creatorDebug.gameViewConfiguration.id);
    const keep = stored === CURRENT_FILE || available.some((c) => c.id === stored && selectable(c));
    const preferredKind = creator ? creatorDebug.debugConfiguration.id : UNITY_CONFIG_KIND;
    const selectedId = keep
      ? stored
      : (configs.find((config) => config.kind === preferredKind)?.id ??
        defaultSelection(defaults.filter(selectable))?.id ??
        CURRENT_FILE);
    // Still the IDE's pick while it stays selected.
    if (!keep) autoSelected = selectedId;
    else if (stored !== autoSelected) autoSelected = null;
    useRun.setState({
      configs,
      temporary: temps.map((t) => t.id),
      pinned: history(PINNED_KEY),
      recent: history(RECENT_KEY),
      allExpanded: readAllExpanded(root, cmake),
      collapsedGroups: readIds(COLLAPSED_GROUPS_KEY, root),
      loaded: true,
      loadError: null,
      selectedId,
    });
    if (isRemoteWindow() && !reattached) {
      reattached = true;
      void reattachRemoteRuns(root, configs);
    }
  } catch (e) {
    if (seq !== loadConfigsSeq) return;
    useRun.setState({ loaded: true, loadError: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * Whether the runs that were there when this project opened have been picked up. Only then: a run
 * this window is starting is on the backend's list before its tab knows its id, and a later reload
 * of the configurations would show it in a second tab.
 */
let reattached = false;

/** Reattaches running `ProcessManager` sessions (including `docker compose up`, `docker run` and apps) on a persistent remote daemon. */
async function reattachRemoteRuns(root: string, knownConfigs: readonly RunConfig[]): Promise<void> {
  let live;
  try {
    live = await commands.runList();
  } catch {
    if (useProject.getState().project?.root === root) reattached = false;
    return;
  }
  if (useProject.getState().project?.root !== root) return;
  for (const info of live) {
    if (!info.running) continue;
    const { sessions } = useRun.getState();
    if (sessions.some((s) => s.runId === info.id || (s.status === "starting" && s.config.id === info.configId)))
      continue;
    const sessionId = `run${++sessionSeq}`;
    const channel = new Channel<OutputChunk>();
    let generation = 0;
    channel.onmessage = (chunk) => {
      if (runtimes.get(sessionId)?.generation !== generation) return;
      enqueue(sessionId, chunk);
    };
    try {
      // oxlint-disable-next-line no-await-in-loop -- attaches in turn with a project guard, then adds the session to shared run state
      const attached = await call(commands.runAttach(info.id, channel));
      if (useProject.getState().project?.root !== root) return;
      if (useRun.getState().sessions.some((s) => s.runId === info.id)) continue;
      const config = knownConfigs.find((c) => c.id === attached.config.id) ?? attached.config;
      const rt = newRuntime(config);
      generation = rt.generation;
      if (attached.info.pty) rt.terminal = createTerminalOutput(rt);
      rt.lineListeners.push((line) => noteStartedServer(sessionId, generation, line));
      runtimes.set(sessionId, rt);
      const session: RunSession = {
        id: sessionId,
        config,
        runId: attached.info.id,
        status: attached.info.running ? "running" : "finished",
        exitCode: null,
        startedAt: Date.now(),
        endedAt: attached.info.running ? null : Date.now(),
        stdinClosed: !!config.stdinFile,
        terminal: attached.info.pty,
        pinned: workflowSettings().run.pinTabs || undefined,
      };
      useRun.setState((s) => ({
        sessions: [...s.sessions, session],
        activeSession: s.activeSession ?? sessionId,
      }));
      for (const chunk of attached.buffered) enqueue(sessionId, chunk);
      rt.replaying = true;
      flush(sessionId);
      rt.replaying = false;
      // It may have exited between the two answers, before there was a session to finish.
      const exited = pendingExits.get(info.id);
      if (exited !== undefined) {
        pendingExits.delete(info.id);
        finishSession(sessionId, exited);
      }
    } catch {
      /* run exited before attach */
    }
  }
}

/**
 * IDEA picks an application config first; prefer a run/dev/start target over builds and tests.
 * In an Xcode project the root's first scheme wins, as it does for the backend's builds.
 */
export function defaultSelection(configs: readonly RunConfig[]): RunConfig | undefined {
  const score = (c: RunConfig) => {
    if (c.isTest) return 1;
    if (isCMakeTargetBuild(c)) return 0;
    if (c.kind === "cmake-application" && isCMakeProjectConfig(c)) return 3;
    // A root Xcode scheme has no cwd; one in a subfolder runs there.
    if (c.kind === "spring-boot" || c.kind === ANDROID_KIND || (c.kind === "xcode" && !c.cwd)) return 4;
    const s = `${c.id} ${c.name}`.toLowerCase();
    if (/bootrun|spring-boot:run|:run\b|run:|\bdev\b|\bstart\b|\bserve\b|runserver/.test(s)) return 3;
    if (/build|package|lint|check|format|clean/.test(s)) return 0;
    return 2;
  };
  return [...configs].sort((a, b) => score(b) - score(a))[0];
}

export function selectConfig(id: string | null) {
  useRun.setState({ selectedId: id });
  const root = useProject.getState().project?.root;
  if (root) writeSelected(root, id);
}

const PINNED_KEY = "openidea.run.pinned:";
const RECENT_KEY = "openidea.run.recent:";
const ALL_EXPANDED_KEY = "openidea.run.allExpanded:";
const COLLAPSED_GROUPS_KEY = "openidea.run.collapsedGroups:";
export const MAX_RECENT = 5;

function readAllExpanded(root: string, defaultExpanded: boolean): boolean {
  try {
    const value = localStorage.getItem(ALL_EXPANDED_KEY + root);
    return value === null ? defaultExpanded : value === "1";
  } catch {
    return defaultExpanded;
  }
}

/** Expands or collapses the chooser's "All Configurations" group. Kept per project. */
export function toggleAllConfigurations() {
  const allExpanded = !useRun.getState().allExpanded;
  useRun.setState({ allExpanded });
  const root = useProject.getState().project?.root;
  if (!root) return;
  try {
    const key = ALL_EXPANDED_KEY + root;
    if (!allExpanded && !useRun.getState().configs.some(isCMakeProjectConfig)) localStorage.removeItem(key);
    else localStorage.setItem(key, allExpanded ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
}

/** Folds or unfolds one of the chooser's labelled groups ("npm", "Pinned", …). Kept per project. */
export function toggleGroupCollapsed(group: string) {
  const { collapsedGroups } = useRun.getState();
  const next = collapsedGroups.includes(group)
    ? collapsedGroups.filter((g) => g !== group)
    : [...collapsedGroups, group];
  useRun.setState({ collapsedGroups: next });
  writeIds(COLLAPSED_GROUPS_KEY, next);
}

function readIds(key: string, root: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key + root) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeIds(key: string, ids: readonly string[]) {
  const root = useProject.getState().project?.root;
  if (!root) return;
  try {
    if (ids.length) localStorage.setItem(key + root, JSON.stringify(ids));
    else localStorage.removeItem(key + root);
  } catch {
    /* storage unavailable */
  }
}

/** Pins a configuration to the top of the chooser, or unpins it. Kept per project. */
export function togglePinned(id: string) {
  const { pinned } = useRun.getState();
  const next = pinned.includes(id) ? pinned.filter((p) => p !== id) : [...pinned, id];
  useRun.setState({ pinned: next });
  retainedConfigsVersion++;
  writeIds(PINNED_KEY, next);
}

/** A configuration was started: it leads the chooser's recent configurations. Kept per project. */
export function markRecent(id: string) {
  const { recent } = useRun.getState();
  if (id === CURRENT_FILE || recent[0] === id) return;
  const next = [id, ...recent.filter((r) => r !== id)].slice(0, MAX_RECENT);
  useRun.setState({ recent: next });
  retainedConfigsVersion++;
  writeIds(RECENT_KEY, next);
}

/** Marks every configuration whose run or debug session starts (any executor, reruns included). */
export function trackRecentConfigurations(): () => void {
  const offRun = useRun.subscribe((s, prev) => {
    if (s.sessions === prev.sessions) return;
    for (const x of s.sessions) {
      // A one-off run (Services › Create Container…) has no configuration to list.
      if (!s.configs.some((c) => c.id === x.config.id)) continue;
      if (!prev.sessions.some((p) => p.id === x.id && p.startedAt === x.startedAt)) markRecent(x.config.id);
    }
  });
  const offDebug = useDebugRunSessions.subscribe((s, prev) => {
    if (s.sessions === prev.sessions) return;
    for (const x of s.sessions) {
      if (x.configId && !prev.sessions.some((p) => p.id === x.id)) markRecent(x.configId);
    }
  });
  return () => {
    offRun();
    offDebug();
  };
}

/** Whether the chooser's "Current File" is selected. */
export function currentFileSelected(): boolean {
  return useRun.getState().selectedId === CURRENT_FILE;
}

export function selectedConfig(): RunConfig | undefined {
  const { configs, selectedId } = useRun.getState();
  return configs.find((c) => c.id === selectedId);
}

// ---------------------------------------------------------------------------
// Temporary configurations (IDEA: created by gutter / context runs, at most 5)

// v2: kept without settings-derived values (earlier entries froze the toolchain they were made with).
const TEMPORARY_KEY = "openidea.run.temporary.v2:";
export const MAX_TEMPORARY = 5;

function readTemporary(root: string): RunConfig[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TEMPORARY_KEY + root) ?? "[]") as unknown;
    return Array.isArray(raw)
      ? raw.filter((c): c is RunConfig => !!c && typeof c === "object" && typeof (c as RunConfig).id === "string")
      : [];
  } catch {
    return [];
  }
}

function writeTemporary(root: string, configs: RunConfig[]) {
  try {
    if (configs.length) localStorage.setItem(TEMPORARY_KEY + root, JSON.stringify(configs));
    else localStorage.removeItem(TEMPORARY_KEY + root);
  } catch {
    /* storage unavailable */
  }
}

let persisting = 0;

export function persistTemporary() {
  const root = useProject.getState().project?.root;
  if (!root) return;
  const { configs, temporary } = useRun.getState();
  const list = temporary.map((id) => configs.find((c) => c.id === id)).filter((c): c is RunConfig => !!c);
  retainedConfigsVersion++;
  writeTemporary(root, list);
  // A rewrite still pending from an earlier call must not bring back what was removed since.
  const generation = ++persisting;
  if (!list.length || !isTauri()) return;
  // Then rewritten without what settings derived (the project's Maven, JDK, interpreter…), so a
  // later settings change reaches them as it does detected and saved configurations.
  void call(commands.runWithoutDerived(list))
    .then((kept) => {
      if (generation === persisting && useProject.getState().project?.root === root) writeTemporary(root, kept);
    })
    .catch(() => {});
}

/**
 * IDEA's `isConfigurationFromContext` for an Application: the same main class of the same module.
 * Test runs share the runner's main class, so for them the tests it selects (its arguments) must
 * match too, as IDEA's JUnit configurations compare the class and method.
 */
function sameApplication(a: RunConfig, b: RunConfig): boolean {
  if (!isJvmApplication(a) || !isJvmApplication(b)) return false;
  const [x, y] = [parseJavaArgs(a.args), parseJavaArgs(b.args)];
  if (x.mainClass === null || x.mainClass !== y.mainClass || (a.module ?? a.cwd) !== (b.module ?? b.cwd)) return false;
  if (!a.isTest && !b.isTest) return true;
  return (
    a.isTest === b.isTest &&
    x.programArgs.length === y.programArgs.length &&
    x.programArgs.every((arg, i) => arg === y.programArgs[i])
  );
}

/** Split Maven's attached and separate profile options from the other arguments. */
function splitMavenProfiles(args: readonly string[]): { other: string[]; profiles: string[] } {
  const other: string[] = [];
  const profiles: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      other.push(...args.slice(i));
      break;
    }
    if (arg === "-P" || arg === "--activate-profiles") {
      profiles.push(arg);
      if (i + 1 < args.length && args[i + 1] !== "--") profiles.push(args[++i]!);
    } else if (arg.startsWith("-P") || arg.startsWith("--activate-profiles=")) {
      profiles.push(arg);
    } else {
      other.push(arg);
    }
  }
  return { other, profiles };
}

function withGoalProfiles(saved: RunConfig, goal: RunConfig): RunConfig {
  const { other: args, profiles: previous } = splitMavenProfiles(saved.args);
  const { profiles } = splitMavenProfiles(goal.args);
  if (!previous.length && !profiles.length) return saved;
  const end = args.indexOf("--");
  args.splice(end < 0 ? args.length : end, 0, ...profiles);
  return { ...saved, args };
}

/**
 * IDEA's `isConfigurationFromContext` for a Maven / Gradle goal: same tool, directory and
 * arguments. Maven tool-window goals supply their own profiles, so those don't affect reuse.
 */
function sameBuildGoal(a: RunConfig, b: RunConfig, mavenGoal: boolean): boolean {
  if ((a.kind !== "maven" && a.kind !== "gradle") || a.kind !== b.kind) return false;
  if (a.command !== b.command || (a.cwd ?? "") !== (b.cwd ?? "")) return false;
  const aArgs = mavenGoal ? splitMavenProfiles(a.args).other : a.args;
  const bArgs = mavenGoal ? splitMavenProfiles(b.args).other : b.args;
  return aArgs.length > 0 && aArgs.length === bArgs.length && aArgs.every((arg, i) => arg === bArgs[i]);
}

/**
 * Selects the configuration for a gutter / context run: a saved or detected
 * configuration with the same id is reused, otherwise `config` becomes a
 * temporary one (the oldest idle temporary is dropped beyond five). A `select`
 * of false (a Maven / Gradle tool-window goal run, like IDEA) adopts the temporary
 * configuration without changing which configuration is selected.
 */
export function adoptTemporary(config: RunConfig, select = true, mavenGoal = false): RunConfig {
  mavenGoal = mavenGoal && config.kind === "maven";
  const state = useRun.getState();
  // IDEA's `findExistingConfiguration`: a configuration the user keeps for this context wins.
  const existing =
    state.configs.find((c) => c.id === config.id) ??
    state.configs.find(
      (c) => !state.temporary.includes(c.id) && (sameApplication(c, config) || sameBuildGoal(c, config, mavenGoal)),
    );
  if (existing && !state.temporary.includes(config.id)) {
    if (select) selectConfig(existing.id);
    return mavenGoal && existing.kind === "maven" ? withGoalProfiles(existing, config) : existing;
  }
  // Two configurations with one name can't be saved (IDEA's `suggestUniqueName`): goals that differ
  // only in options (`clean install` / `clean install -U`) are named alike.
  const others = state.configs.filter((c) => c.id !== config.id);
  if (others.some((c) => c.name.trim() === config.name.trim()))
    config = { ...config, name: uniqueName(config.name, others) };
  let temporary = [...state.temporary.filter((id) => id !== config.id), config.id];
  const busy = new Set(state.sessions.filter(isLive).map((x) => x.config.id));
  for (const session of useDebugRunSessions.getState().sessions) if (session.configId) busy.add(session.configId);
  while (temporary.length > MAX_TEMPORARY) {
    const evict = temporary.find((id) => id !== config.id && !busy.has(id)) ?? temporary[0]!;
    temporary = temporary.filter((id) => id !== evict);
  }
  const configs = [
    ...state.configs.filter((c) => c.id !== config.id && (!state.temporary.includes(c.id) || temporary.includes(c.id))),
    config,
  ];
  useRun.setState({ configs, temporary });
  persistTemporary();
  if (select) selectConfig(config.id);
  return config;
}

/**
 * A file removed (or moved away) takes the temporary context configurations its
 * path produced (`context:file:` and the compiled `context:build:` partner), like
 * IDEA deleting the context configuration with the file. Saved and detected
 * configurations the user made stay.
 */
export function dropStaleContextConfigs(removed: readonly string[]) {
  const { configs, temporary, selectedId } = useRun.getState();
  const root = useProject.getState().project?.root;
  if (!root || !removed.length || !temporary.length) return;
  // Temporary ids carry the project-relative path (the full path outside the root).
  const gone = removed.map((p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p));
  const stale = (id: string) => {
    const path = /^context:(?:file|build):(.+?)(?:#.+)?$/.exec(id)?.[1];
    // A removed folder takes the configurations of the files under it.
    return !!path && gone.some((g) => path === g || path.startsWith(`${g}/`));
  };
  const dropped = temporary.filter(stale);
  if (!dropped.length) return;
  useRun.setState({
    configs: configs.filter((c) => !dropped.includes(c.id)),
    temporary: temporary.filter((id) => !stale(id)),
  });
  persistTemporary();
  if (selectedId && dropped.includes(selectedId)) selectConfig(null);
}

/** "Save Configuration": a temporary configuration becomes a user configuration. */
export async function saveTemporary(id: string): Promise<void> {
  const { configs, temporary } = useRun.getState();
  const config = configs.find((c) => c.id === id);
  if (!config || !temporary.includes(id)) return;
  const user = configs.filter((c) => !c.detected && !temporary.includes(c.id));
  useRun.setState({ temporary: temporary.filter((t) => t !== id) });
  persistTemporary();
  await saveUserConfigs([...user, { ...config, detected: false }]);
  selectConfig(id);
}

/** Whether the chooser's Delete may remove `id`. */
export function canDeleteConfig(id: string): boolean {
  return useRun.getState().configs.some((c) => c.id === id);
}

/** Deletes a configuration, suppressing detections and preserving temporary behavior. */
export async function deleteConfig(id: string): Promise<void> {
  if (!canDeleteConfig(id)) return;
  const { configs, temporary, selectedId } = useRun.getState();
  if (selectedId === id) selectConfig(null);
  if (temporary.includes(id)) {
    useRun.setState({ configs: configs.filter((c) => c.id !== id), temporary: temporary.filter((t) => t !== id) });
    persistTemporary();
    return;
  }
  await saveUserConfigs(
    configs.filter((c) => !c.detected && !temporary.includes(c.id) && c.id !== id),
    configs.find((c) => c.id === id)?.detected ? [id] : [],
  );
}

/**
 * Edit Configurations' OK / Apply. A temporary configuration stays temporary unless it was edited
 * there (then it is saved, as IDEA makes it permanent), and one removed there is forgotten.
 */
export async function saveEditedConfigs(draft: readonly RunConfig[], removedDetectedIds: string[] = []): Promise<void> {
  const { configs, temporary } = useRun.getState();
  const unchanged = (c: RunConfig) => {
    const before = configs.find((o) => o.id === c.id);
    return !!before && JSON.stringify(before) === JSON.stringify(c);
  };
  const kept = temporary.filter((id) => draft.some((c) => c.id === id && unchanged(c)));
  if (kept.length !== temporary.length) {
    useRun.setState({
      configs: configs.filter((c) => !temporary.includes(c.id) || kept.includes(c.id)),
      temporary: kept,
    });
    persistTemporary();
  }
  await saveUserConfigs(
    draft.filter((c) => !c.detected && !kept.includes(c.id)),
    removedDetectedIds,
  );
}

/** Persists user configurations and reloads the merged list. */
export async function saveUserConfigs(user: RunConfig[], removedDetectedIds: string[] = []): Promise<void> {
  user = await Promise.all(
    user.map(async (config) =>
      isJvmApplication(config) && config.module == null ? { ...config, module: await findJavaModule(config) } : config,
    ),
  );
  await call(
    commands.runSaveConfigs(
      user.map((c) => ({ ...stripTransientPluginParams(c), detected: false })),
      removedDetectedIds,
    ),
  );
  await loadConfigs();
}

// ---------------------------------------------------------------------------
// Sessions

function bump(sessionId: string) {
  useRun.setState((s) => ({ versions: { ...s.versions, [sessionId]: (s.versions[sessionId] ?? 0) + 1 } }));
}

function patchSession(id: string, patch: Partial<RunSession>) {
  useRun.setState((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
}

function getSession(id: string): RunSession | undefined {
  return useRun.getState().sessions.find((s) => s.id === id);
}

/** Keeps the port and context path a console line announced, for Open in Browser. */
function noteStartedServer(sessionId: string, generation: number, line: string) {
  const started = startedServer(line);
  if (!started || runtimes.get(sessionId)?.generation !== generation) return;
  const session = getSession(sessionId);
  if (session?.httpPort === started.port && session.httpPath === started.path) return;
  patchSession(sessionId, { httpPort: started.port, httpPath: started.path });
}

function initialStartupState(config: RunConfig): StartupState | undefined {
  return config.kind === "spring-boot" || config.kind === "tomcat" ? "starting" : undefined;
}

/** Tracks Spring Boot startup readiness / failure from console output, even if non-daemon threads keep the JVM alive. */
function noteSpringBootStartup(sessionId: string, generation: number, line: string) {
  const next = springBootStartupEvent(line);
  if (!next || runtimes.get(sessionId)?.generation !== generation) return;
  const session = getSession(sessionId);
  if (!session) return;
  if (next === "failed") {
    if (session.startupState === "failed" && session.httpPort === undefined) return;
    patchSession(sessionId, { startupState: "failed", httpPort: undefined, httpPath: undefined });
    return;
  }
  if (next === "starting") {
    if (session.startupState === "starting") return;
    patchSession(sessionId, { startupState: "starting", httpPort: undefined, httpPath: undefined });
    return;
  }
  if (session.startupState !== "failed" && session.startupState !== "ready") {
    patchSession(sessionId, { startupState: "ready" });
  }
}

function flush(sessionId: string) {
  const rt = runtimes.get(sessionId);
  if (!rt) return;
  cancelFlush(rt);
  if (rt.queue.length === 0) return;
  rt.flushedAt = performance.now();
  const chunks = rt.queue.splice(0);
  for (const c of chunks) {
    for (const shown of c.kind === "stdout" && rt.stdout ? rt.stdout.feed(c.text) : [c]) {
      rt.console.append(shown);
      if (!shown.text) continue;
      for (const l of rt.outputListeners) l(shown.kind, shown.text);
      if (shown.kind === "stderr" && c.kind === "stdout") rt.onDecodedStderr?.();
    }
  }
  bump(sessionId);
}

/** Prints a line of the IDE's own in the run's console. */
export const printNote = (sessionId: string, text: string) => enqueue(sessionId, { kind: "system", text });

function enqueue(sessionId: string, chunk: OutputChunk) {
  const rt = runtimes.get(sessionId);
  if (!rt) return;
  if (rt.terminal) {
    rt.terminal.append(chunk);
    for (const l of rt.outputListeners) l(chunk.kind, chunk.text);
    return;
  }
  rt.queue.push(chunk);
  if (rt.flushHandle === null) {
    // rAF pauses in background tabs; a timeout keeps consuming output so it doesn't
    // pile up until the console is shown again (issue #319: the console "kept
    // scrolling" the previous run's backlog after switching back to it).
    const wait = flushInterval() - (performance.now() - rt.flushedAt);
    rt.flushHandle = document.hidden
      ? { timeout: window.setTimeout(() => flush(sessionId), 100) }
      : wait > 0
        ? {
            timeout: window.setTimeout(() => {
              if (document.hidden) flush(sessionId);
              else rt.flushHandle = { raf: requestAnimationFrame(() => flush(sessionId)) };
            }, wait),
          }
        : { raf: requestAnimationFrame(() => flush(sessionId)) };
  }
}

/**
 * Shortest time between console updates. A line after a quiet spell shows on the
 * next frame; a flood is shown at ~20 Hz instead of every frame, which kept
 * typing elsewhere from fitting in a frame (35% missed while 12k lines/s stream).
 */
const FLUSH_INTERVAL = 50;

/** `FLUSH_INTERVAL`, or longer when Settings › Tools › Terminal › Max FPS asks for fewer frames (#5897). */
function flushInterval(): number {
  const fps = Number(workflowSettings().terminal.maxFps);
  return fps > 0 ? Math.max(FLUSH_INTERVAL, Math.round(1000 / fps)) : FLUSH_INTERVAL;
}

function cancelFlush(rt: SessionRuntime) {
  if (rt.flushHandle === null) return;
  if ("raf" in rt.flushHandle) cancelAnimationFrame(rt.flushHandle.raf);
  else clearTimeout(rt.flushHandle.timeout);
  rt.flushHandle = null;
}

/**
 * `visibilitychange`: rAF stops firing while the page is hidden, so any pending
 * rAF flush is moved to a timeout (and back on return) — otherwise output that
 * arrives while a background tab is hidden would only land when it is shown.
 */
export function rescheduleConsoleFlushes() {
  for (const [id, rt] of runtimes) {
    if (rt.flushHandle === null) continue;
    const hidden = document.hidden;
    const isTimeout = "timeout" in rt.flushHandle;
    if (hidden === isTimeout) continue;
    cancelFlush(rt);
    rt.flushHandle = hidden
      ? { timeout: window.setTimeout(() => flush(id), 100) }
      : { raf: requestAnimationFrame(() => flush(id)) };
  }
}

/** Settings › Console › Override console cycle buffer size, in characters (null = line cap only). */
function consoleCharLimit(): number | null {
  const c = workflowSettings().console;
  return c.overrideBuffer ? c.bufferKb * 1024 : null;
}

/** Applies a changed cycle buffer size to every open console. */
export function applyConsoleSettings() {
  const limit = consoleCharLimit();
  for (const [id, rt] of runtimes) {
    rt.console.setMaxChars(limit);
    bump(id);
  }
}

function createTerminalOutput(rt: SessionRuntime): TerminalOutput {
  return new TerminalOutput((text, kind) => {
    if (kind !== "system") for (const l of rt.lineListeners) l(text);
    else for (const l of rt.systemListeners) l(text);
  });
}

/** For Recent Tests. */
function recordRecent(sessionId: string, tests: TestResults, outcome: Parameters<typeof recordRecentTests>[2]) {
  const session = getSession(sessionId);
  if (session && !session.backgroundCheck) recordRecentTests(session, tests, outcome);
}

function newRuntime(config: RunConfig): SessionRuntime {
  const tests = config.isTest ? new TestResults() : null;
  const builtIn = config.isTest ? createTestParser(config) : null;
  const pluginTests =
    tests && builtIn && config.params?.framework === "plugin"
      ? new PluginTestOutput(config.id, builtIn, (events) => {
          tests.apply(events);
          for (const [id, rt] of runtimes) if (rt.tests === tests) bump(id);
        })
      : null;
  const parser = pluginTests ? null : builtIn;
  // A watch cycle's end records the test states (gutter icons) and the history like a finished run.
  const applyTests = (events: TestEvent[]) => {
    tests!.apply(events);
    if (!events.some((e) => e.type === "end")) return;
    recordTestStates(tests!);
    for (const [id, rt] of runtimes) if (rt.tests === tests) recordRecent(id, rt.tests!, null);
    if (!runtime.replaying) recordTestHistory(config, tests!);
  };
  const feed = (line: string) => {
    if (tests && parser) applyTests(parser.feed(line));
  };
  const framework = tests && parser ? frameworkFor(config) : null;
  // PHPUnit `--teamcity` and Gradle's test init script report through service messages, Minitest, RSpec,
  // node:test, Mocha, Jasmine and Python's unittest and doctest through the IDE's own reporters.
  const stdout =
    framework === "go"
      ? new GoTestOutput(feed)
      : framework === "phpunit" || framework === "jvm" || framework === "cypress" || framework === "catch2" // Cypress, Catch2: their `teamcity` reporter
        ? new TeamcityOutput(feed, framework !== "phpunit")
        : framework === "ruby"
          ? new RubyTestOutput(feed)
          : framework === "node-test" ||
              framework === "mocha" ||
              framework === "jasmine" ||
              framework === "python-unittest" ||
              framework === "python-doctest"
            ? new RecordsOutput(feed)
            : framework === "swift" // Swift Testing's event stream
              ? new SwiftTestOutput(feed)
              : null;
  const runtime: SessionRuntime = {
    stdout,
    tests,
    parser,
    pluginTests,
    console: new ConsoleModel({
      maxChars: consoleCharLimit(),
      onLine: (text, kind) => {
        if (pluginTests && kind !== "system") pluginTests.feed(text);
        if (parser && tests && kind !== "system" && !(kind === "stdout" && stdout)) applyTests(parser.feed(text));
        if (kind !== "system") for (const l of runtime.lineListeners) l(text);
        else for (const l of runtime.systemListeners) l(text);
        if (kind !== "system") runtime.dotnetReports?.feed(text);
        if (kind !== "system") runtime.xcodeReports?.feed(text);
      },
    }),
    queue: [],
    flushHandle: null,
    flushedAt: -Infinity,
    generation: 0,
    lineListeners: [],
    systemListeners: [],
    outputListeners: new Set(),
    input: "",
    terminal: null,
    terminalSize: null,
  };
  return runtime;
}

/** Runs a configuration's before launch tasks; false aborts the launch. Installed by the feature. */
export type BeforeLaunchRunner = (
  config: RunConfig,
  chain: readonly string[],
  show?: boolean,
  signal?: AbortSignal,
) => Promise<boolean>;
let beforeLaunch: BeforeLaunchRunner | null = null;

export function setBeforeLaunchRunner(runner: BeforeLaunchRunner | null) {
  beforeLaunch = runner;
}

/** Runs `config`'s before launch tasks (none: true). `chain` holds the configurations already launching. */
export async function prepareLaunch(
  config: RunConfig,
  chain: readonly string[] = [],
  show?: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!config.beforeLaunch?.length || !beforeLaunch) return true;
  const next = [...chain, config.id];
  return signal ? beforeLaunch(config, next, show, signal) : beforeLaunch(config, next, show);
}

/** Starts every configuration of a compound (after the compound's own before launch tasks). */
export async function startCompound(
  config: RunConfig,
  chain: readonly string[] = [],
  show?: boolean,
): Promise<RunSession[]> {
  if (!(await prepareLaunch(config, chain, show))) return [];
  const children = compoundChildren(config, useRun.getState().configs);
  const sessions = await Promise.all(
    children.map((c) => startRun(c, undefined, undefined, { chain: [...chain, config.id], show })),
  );
  return sessions.filter((s): s is RunSession => !!s);
}

/** Sessions of `config`: its own, or for a compound those of its configurations. */
export function sessionsOf(config: RunConfig, sessions = useRun.getState().sessions): RunSession[] {
  if (config.kind !== "compound") return sessions.filter((s) => s.config.id === config.id);
  const ids = new Set(compoundChildren(config, useRun.getState().configs).map((c) => c.id));
  return sessions.filter((s) => ids.has(s.config.id));
}

/** The configuration the user launched: `config`, or the one that led to it through before launch tasks or a compound. */
const launchOf = (config: RunConfig, chain?: readonly string[]) => chain?.[0] ?? config.id;

/**
 * The finished tab a run of `config` takes the place of, as IDEA reuses run content: not a
 * pinned one; that of the same configuration first, then the selected one, then the first.
 * Agents' commands keep to their own tabs, and the runs of one launch (before launch tasks, then
 * the configuration) don't take each other's, so the output of each stays.
 */
function reusableTab(sessions: readonly RunSession[], active: string | null, config: RunConfig, launch: string) {
  const free = sessions.filter((s) => !isLive(s) && !s.pinned && !s.backgroundCheck && !claimedTabs.has(s.id));
  const same = free.find((s) => s.config.id === config.id);
  if (same || agentName(config) !== null) return same;
  const others = free.filter((s) => agentName(s.config) === null && s.launch !== launch);
  return others.find((s) => s.id === active) ?? others[0];
}

/** Tabs a starting run is about to take: runs started together (compounds, reruns of several packages) must not take the same one. */
const claimedTabs = new Set<string>();

/** A run is on its way to the tab: its before launch tasks may still be running. */
export const isTabLaunching = (id: string) => claimedTabs.has(id);

/** Whether the run started with `onExit` is still the one in the tab: closing or rerunning the tab drops it. */
export const ownsRunTab = (id: string, onExit: StartRunOptions["onExit"]) => runtimes.get(id)?.onExit === onExit;

/** Pins or unpins a session's tab. */
export function pinSession(id: string, pinned: boolean) {
  patchSession(id, { pinned });
}

interface StartRunOptions {
  show?: boolean;
  /** Launch this instead of `config` (e.g. with a debug agent); the tab still shows `config`. Skips before launch tasks. */
  launch?: RunConfig;
  /** Every output line of this run. */
  onLine?: (text: string) => void;
  /** Every line the IDE printed in this run's console (the command line, a debug run's notes). */
  onSystemLine?: (text: string) => void;
  /** The process exited. */
  onExit?: (exitCode: number | null, stopped: boolean) => void;
  /**
   * A run nobody asked for just now ("Rerun Automatically"): it keeps the active tab, saves no
   * file, and launches nothing when it would have to stop an instance or this returns false
   * after the before launch tasks.
   */
  unattended?: () => boolean;
  /** Before launch tasks already ran (or must not run). */
  prepared?: boolean;
  /** Type-level `prepareLaunch` already ran before fallback to `startRun`. */
  typePrepared?: boolean;
  /** Configurations whose launch led to this one (before launch tasks, compounds): breaks cycles. */
  chain?: readonly string[];
  /** Changes the resolved command of a JVM application (see `ExecutorLaunch.resolved`). */
  resolved?: (launch: RunConfig) => Promise<RunConfig>;
  /** Runs before the stop signal when the user stops this run (run executors). */
  beforeStop?: (runId: RunId) => Promise<void>;
  check?: { signal: AbortSignal; own: (sessionId: string) => void };
  /** The debugger of this run has started already and waits for the program: not another instance of it. */
  debuggerWaiting?: boolean;
  /** Gets the chosen device ready for `launch` too, which otherwise names its device itself. */
  prepareDevice?: boolean;
  /** A helper run (before launch build): not on the device chosen in the title bar. */
  noDevice?: boolean;
}

/** Keeps the results of a finished run, or watch cycle, for Test History. `failed`: its process failed. */
function recordTestHistory(config: RunConfig, tests: TestResults, failed = false) {
  const root = useProject.getState().project?.root;
  const counts = tests.counts();
  if (!root || tests.isEmpty || !(counts.passed + counts.failed + counts.skipped)) return;
  // Written out now: a watcher's next cycle clears the results, maybe in the same batch of output.
  const xml = testResultsXml(tests, {
    name: config.name,
    cwd: runDirectory(config.cwd),
    date: new Date(),
    status: failed || tests.roots.some((n) => nodeStatus(n) === "failed") ? "failed" : undefined,
  });
  void import("./testHistory").then(
    (m) => m.recordTestRun(root, xml),
    (e: unknown) => console.warn("loading the test history failed", e),
  );
}

/** Finishes an in-host Unity test session, recording its results for the test tree and gutter. */
function finishUnityTestSession(
  sessionId: string,
  rt: SessionRuntime,
  generation: number,
  outcome: {
    status: "finished" | "failed";
    exitCode: number | null;
    stopped?: boolean;
    message?: string;
  },
) {
  if (runtimes.get(sessionId) !== rt || rt.generation !== generation) return;
  const current = getSession(sessionId);
  if (!current) return;
  const tests = rt.tests;
  if (tests) {
    if (outcome.stopped || outcome.status === "failed") tests.apply([{ type: "end" }]);
    tests.finish(outcome.stopped ? 1 : outcome.status === "finished" ? (outcome.exitCode ?? 0) : 1);
    recordTestStates(tests);
    recordRecent(sessionId, tests, {
      exitCode: outcome.exitCode,
      stopped: !!outcome.stopped || outcome.status === "failed",
    });
    if (!outcome.stopped) recordTestHistory(current.config, tests, outcome.status === "failed");
  }
  if (outcome.message) {
    const kind = outcome.status === "failed" ? "stderr" : "system";
    enqueue(sessionId, {
      kind,
      text: outcome.message.endsWith("\n") ? outcome.message : `${outcome.message}\n`,
    });
    flush(sessionId);
  }
  if (outcome.stopped) {
    patchSession(sessionId, { status: "finished", stopped: true, exitCode: outcome.exitCode, endedAt: Date.now() });
  } else if (outcome.status === "failed") {
    patchSession(sessionId, { status: "failed", exitCode: outcome.exitCode, endedAt: Date.now() });
  } else {
    patchSession(sessionId, { status: "finished", exitCode: outcome.exitCode, endedAt: Date.now() });
  }
  bump(sessionId);
  if (!current.backgroundCheck && !outcome.stopped && outcome.status === "finished" && outcome.exitCode)
    notifyExit(sessionId, outcome.exitCode);
  try {
    rt.onExit?.(outcome.exitCode, !!outcome.stopped);
  } catch (e) {
    console.error("run exit listener failed", e);
  }
}

/** Runs a live in-host console session following the Unity Editor's Console output. */
function runUnityConsoleSession(sessionId: string, rt: SessionRuntime, generation: number) {
  let stopped = false;
  const off = onIdeEvent("unityConsole", (event) => {
    if (stopped || runtimes.get(sessionId) !== rt || rt.generation !== generation) return;
    let added = false;
    for (const entry of event.entries) {
      for (const line of unityConsoleLines(entry)) {
        rt.console.append({ kind: line.kind, text: line.text }, line.level);
        added = true;
      }
    }
    if (!added) return;
    rt.console.flush();
    bump(sessionId);
  });
  const stop = () => {
    if (stopped) return;
    stopped = true;
    off();
    if (rt.dispose === stop) delete rt.dispose;
    if (rt.stopHandler === stop) delete rt.stopHandler;
  };
  rt.dispose = stop;
  rt.stopHandler = () => {
    stop();
    patchSession(sessionId, { status: "finished", stopped: true, endedAt: Date.now() });
    bump(sessionId);
  };
  patchSession(sessionId, { status: "running" });
  bump(sessionId);
}

/** Runs a Unity EditMode / PlayMode test configuration through the Editor pipeline. */
async function runUnityTestsSession(sessionId: string, generation: number, config: RunConfig, rt: SessionRuntime) {
  const mode = unityTestMode(config);
  const filter = unityTestFilter(config);
  const root = useProject.getState().project?.root ?? null;
  const events = new UnityTestRunEvents(root);
  rt.unityTests = { events };
  activeUnityRun ??= { sessionId, events };
  const request = { id: nextRequestId(), controller: new AbortController() };
  rt.resolveRequest = request;
  const apply = (run: UnityTestRun) => {
    if (activeUnityRun?.events !== events) return;
    if (runtimes.get(sessionId) !== rt || rt.generation !== generation) return;
    const testEvents = events.apply(run);
    if (!rt.tests || !testEvents.length) return;
    rt.tests.apply(testEvents);
    bump(sessionId);
  };
  const off = onIdeEvent("unityTests", (event) => apply(event.run));
  patchSession(sessionId, { status: "running" });
  const header = mode === "editMode" ? tx("Running EditMode tests…") : tx("Running PlayMode tests…");
  enqueue(sessionId, { kind: "system", text: `${header}\n` });
  flush(sessionId);
  try {
    const run = await call(commands.unityRunTests(mode, filter, request.id));
    if (runtimes.get(sessionId) !== rt || rt.generation !== generation) return;
    apply(run);
    const current = getSession(sessionId);
    const stopped = request.controller.signal.aborted || !!current?.stopped || run.status === "cancelled";
    if (stopped) {
      finishUnityTestSession(sessionId, rt, generation, {
        status: "finished",
        exitCode: null,
        stopped: true,
        message: tx("Unity tests were cancelled"),
      });
    } else if (run.status === "failed") {
      finishUnityTestSession(sessionId, rt, generation, {
        status: "failed",
        exitCode: null,
        message: run.message ?? tx("Unity tests failed to run"),
      });
    } else {
      finishUnityTestSession(sessionId, rt, generation, {
        status: "finished",
        exitCode: run.summary.failed > 0 ? 1 : 0,
      });
    }
  } catch (error) {
    if (runtimes.get(sessionId) !== rt || rt.generation !== generation) return;
    const current = getSession(sessionId);
    if (request.controller.signal.aborted || current?.stopped || isCancelled(error)) {
      finishUnityTestSession(sessionId, rt, generation, {
        status: "finished",
        exitCode: null,
        stopped: true,
        message: tx("Unity tests were cancelled"),
      });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      finishUnityTestSession(sessionId, rt, generation, {
        status: "failed",
        exitCode: null,
        message: tx`Error running '${config.name}': ${message}\n`,
      });
    }
  } finally {
    off();
    if (activeUnityRun?.events === events) activeUnityRun = null;
    if (rt.resolveRequest === request) delete rt.resolveRequest;
    if (rt.unityTests?.events === events) delete rt.unityTests;
  }
}

/** Starts `config`, reusing the tab of a finished (or the given) session (see `reusableTab`). */
export async function startRun(
  config: RunConfig,
  reuse?: string,
  baseConfig?: RunConfig,
  options: StartRunOptions = {},
): Promise<RunSession | null> {
  if (!reuse || claimedTabs.has(reuse)) return startRunIn(config, reuse, baseConfig, options);
  claimedTabs.add(reuse);
  try {
    return await startRunIn(config, reuse, baseConfig, options);
  } finally {
    claimedTabs.delete(reuse);
    // A launch that gave up changes nothing else: tells those waiting for the tab.
    useRun.setState({});
  }
}

async function startRunIn(
  config: RunConfig,
  reuse: string | undefined,
  baseConfig: RunConfig | undefined,
  options: StartRunOptions,
): Promise<RunSession | null> {
  const check = options.check;
  check?.signal.throwIfAborted();
  config = onFlutterDevice(withGradleTestRun(withMavenRunnerToggles(withRunTarget(config))));
  if (!options.launch && followsVariant(config)) config = await withChosenVariant(config);
  try {
    config = await withExpandedRunMacros(config);
  } catch (e) {
    if (!check) notifyMacroError(config, e);
    return null;
  }
  check?.signal.throwIfAborted();
  if (!options.launch && isCMakeBuild(config)) {
    const root = useProject.getState().project?.root;
    const error = await buildCMake(config.id, options.show !== false, config.name);
    if (!error && isCMakeTargetBuild(config) && useProject.getState().project?.root === root) {
      const { configs } = useRun.getState();
      markRecent(cmakeCompanionBuilds(configs).get(config.id) ?? config.id);
    }
    return null;
  }
  if (config.kind === "compound") {
    await startCompound(config, options.chain, options.show);
    return null;
  }
  // IDEA offers only Debug for Remote JVM Debug and the like: there is nothing to run.
  if (typeFor(config.kind)?.debugOnly && !options.launch) {
    notifications().notify({
      group: "run",
      level: "info",
      key: "run.debugOnly",
      title: `'${config.name}' can only be debugged`,
      body: "It attaches the debugger to a process started elsewhere.",
      actions: [{ label: "Debug", run: () => void executeAction("run.debugConfig", config.id) }],
    });
    return null;
  }
  if (
    !options.launch &&
    !options.prepared &&
    !(await prepareLaunch(config, options.chain, options.show, check?.signal))
  )
    return null;
  check?.signal.throwIfAborted();
  if (options.unattended && !options.unattended()) return null;
  const state = useRun.getState();
  const busy = (s: RunSession) => isLive(s);
  let session = reuse ? state.sessions.find((s) => s.id === reuse) : undefined;
  // As in IDEA, a configuration that doesn't allow parallel
  // runs asks before stopping its running instances; rerunning a tab restarts it without asking.
  const others = config.allowParallel
    ? []
    : state.sessions.filter((s) => sameRunInstance(s.config, config) && busy(s) && s.id !== session?.id);
  const debugging = config.allowParallel || options.debuggerWaiting ? [] : liveDebugSessions(config.id, config);
  if (others.length || debugging.length) {
    if (check || options.unattended) return null;
    const instances = others.length + debugging.length + (session && busy(session) ? 1 : 0);
    if (workflowSettings().run.confirmRerun && !(await confirmRerun(config.name, instances))) return null;
    session ??= others.find((item) => !item.backgroundCheck);
  }
  const stopping = session && busy(session) && !others.includes(session) ? [...others, session] : others;
  await stopInstances(stopping, debugging);
  // The new process starts once the old one is gone (it may still hold a port or a lock). As in
  // IDEA there is no time limit: a first Stop waits for the shutdown, a second one kills it.
  await waitForExit(
    stopping.map((s) => s.id),
    null,
  );
  const now = useRun.getState();
  const launch = launchOf(config, options.chain);
  const picked = session || check ? undefined : reusableTab(now.sessions, now.activeSession, config, launch);
  session ??= picked;

  if (picked) claimedTabs.add(picked.id);
  try {
    // Unattended runs test what was saved: no format on save or Save As under the user's hands.
    if (!options.unattended) await maybeEditorService()?.saveAll();
  } catch {
    /* saving is best effort */
  } finally {
    if (picked) claimedTabs.delete(picked.id);
  }

  check?.signal.throwIfAborted();
  if (
    check &&
    !config.allowParallel &&
    (useRun.getState().sessions.some((s) => sameRunInstance(s.config, config) && isLive(s)) ||
      liveDebugSessions(config.id, config).length)
  )
    return null;
  const startedAt = Date.now();
  if (session) {
    const prev = runtimes.get(session.id);
    const rt = newRuntime(config);
    rt.generation = (prev?.generation ?? 0) + 1;
    if (prev) {
      cancelFlush(prev);
      prev.dispose?.();
    }
    runtimes.set(session.id, rt);
    session = {
      ...session,
      config,
      baseConfig,
      launch,
      runId: null,
      status: "starting",
      exitCode: null,
      startedAt,
      endedAt: null,
      stdinClosed: false,
      stopped: false,
      httpPort: undefined,
      httpPath: undefined,
      startupState: initialStartupState(config),
      backgroundCheck: undefined,
      watching: undefined,
      // The toggle belongs to the tab's configuration, not to whatever reuses the tab.
      autoRerun: (session.baseConfig ?? session.config).id === (baseConfig ?? config).id && session.autoRerun,
    };
    const updated = session;
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) => (x.id === updated.id ? updated : x)),
      activeSession: options.unattended ? s.activeSession : updated.id,
    }));
  } else {
    session = {
      id: `run${++sessionSeq}`,
      config,
      runId: null,
      status: "starting",
      exitCode: null,
      startedAt,
      endedAt: null,
      stdinClosed: false,
      startupState: initialStartupState(config),
      baseConfig,
      launch,
      pinned: check ? undefined : workflowSettings().run.pinTabs || undefined,
      backgroundCheck: !!check || undefined,
    };
    runtimes.set(session.id, newRuntime(config));
    const created = session;
    useRun.setState((s) => ({
      sessions: [...s.sessions, created],
      activeSession: check ? s.activeSession : created.id,
    }));
  }
  bump(session.id);
  const sessionId = session.id;
  const rt = runtimes.get(sessionId)!;
  const generation = rt.generation;
  if (config.kind === "tomcat") initTomcatSession(sessionId, config, generation);
  check?.own(sessionId);
  check?.signal.throwIfAborted();
  if (options.onLine) rt.lineListeners.push(options.onLine);
  if (options.onSystemLine) rt.systemListeners.push(options.onSystemLine);
  let browserOpened = false;
  rt.lineListeners.push((line) => {
    if (config.kind === "tomcat") {
      onTomcatOutputLine(sessionId, config, line);
      if (isTomcatStartupLine(line)) {
        patchSession(sessionId, { httpPort: Number(config.params?.httpPort || "8080"), startupState: "ready" });
        if (!check && !browserOpened && config.params?.openBrowser === "true") {
          browserOpened = true;
          const url = tomcatBrowserUrl(config);
          const browser = configuredBrowserFor(config);
          void (browser ? openUrl(url, { browser }) : openUrl(url));
        }
      }
    }
    noteStartedServer(sessionId, generation, line);
    if (!check && !browserOpened && config.kind !== "tomcat" && config.params?.openBrowser === "true") {
      const liveSession = getSession(sessionId);
      if (liveSession?.httpPort) {
        browserOpened = true;
        const path = liveSession.httpPath ? `${liveSession.httpPath}/` : "";
        const url = `http://localhost:${liveSession.httpPort}${path}`;
        const browser = configuredBrowserFor(config);
        void (browser ? openUrl(url, { browser }) : openUrl(url));
      }
    }
    if (config.kind === "spring-boot") noteSpringBootStartup(sessionId, generation, line);
  });
  rt.onExit = options.onExit;
  rt.beforeStop = options.beforeStop;
  try {
    if (options.show !== false && config.focusToolWindow) {
      toolWindowService().show("run", true);
    } else if (options.show ?? config.openToolWindow ?? workflowSettings().run.showOnStart) {
      toolWindowService().show("run");
    }
  } catch {
    /* no workbench (tests) */
  }

  if (!isTauri()) {
    enqueue(sessionId, { kind: "system", text: "Running processes requires the desktop app.\n" });
    flush(sessionId);
    patchSession(sessionId, { status: "failed", endedAt: Date.now() });
    return getSession(sessionId) ?? null;
  }

  if (config.kind === UNITY_TEST_KIND && !options.launch) {
    void runUnityTestsSession(sessionId, generation, config, rt);
    return getSession(sessionId) ?? null;
  }
  if (config.kind === UNITY_CONSOLE_KIND && !options.launch) {
    runUnityConsoleSession(sessionId, rt, generation);
    return getSession(sessionId) ?? null;
  }

  rt.onDecodedStderr = !check && config.showOnStderr ? () => revealSession(sessionId) : undefined;
  const channel = new Channel<OutputChunk>();
  channel.onmessage = (chunk) => {
    if (runtimes.get(sessionId)?.generation !== generation) return;
    enqueue(sessionId, chunk);
    if (
      !check &&
      ((chunk.kind === "stdout" && config.showOnStdout) || (chunk.kind === "stderr" && config.showOnStderr))
    )
      revealSession(sessionId);
  };
  try {
    // The hook changes the configuration's own launch: with its macros expanded.
    let launch = options.resolved ? config : (options.launch ?? config);
    // Jest / Vitest "Watch for changes". Debug and derived runs (Rerun Failed, selected tests,
    // Update Snapshot) run the tests once.
    if (!options.launch && !baseConfig && launch.watch && launch.isTest && frameworkFor(launch) === "js") {
      const watched = watchLaunch(launch, await packageScript(launch));
      if (runtimes.get(sessionId)?.generation !== generation) return getSession(sessionId) ?? null;
      if (watched) {
        launch = watched;
        patchSession(sessionId, { watching: true });
      } else
        enqueue(sessionId, {
          kind: "system",
          text: tx`Watch mode needs a command or script that ends with Jest or Vitest: the tests run once.\n`,
        });
    }
    // A Maven/Gradle configuration's own command is its build; Rebuild adds clean.
    if (!options.launch) launch = applyBuildPolicyToCommand(launch);
    // "Build and run using: Gradle": the module's Gradle build compiles and launches it.
    const delegated = isJvmApplication(launch) && !options.resolved ? await gradleDelegation(launch) : null;
    if (runtimes.get(sessionId)?.generation !== generation) return getSession(sessionId) ?? null;
    if (delegated) launch = delegated;
    else if (isJvmApplication(launch)) {
      const resolved = await resolveJvmApplication(sessionId, launch);
      if (runtimes.get(sessionId)?.generation !== generation) return getSession(sessionId) ?? null;
      if (!resolved) {
        patchSession(sessionId, {
          status: getSession(sessionId)?.stopped ? "finished" : "failed",
          endedAt: Date.now(),
        });
        return getSession(sessionId) ?? null;
      }
      launch = resolved;
    }
    if (options.resolved) {
      // Stop during a download gives up the launch.
      const request = { id: nextRequestId(), controller: new AbortController() };
      rt.resolveRequest = request;
      const replaced = () => request.controller.signal.aborted || runtimes.get(sessionId)?.generation !== generation;
      try {
        launch = await options.resolved(launch);
      } catch (e) {
        // As for a device below: the tab may already have a newer run.
        if (replaced()) return getSession(sessionId) ?? null;
        throw e;
      } finally {
        if (rt.resolveRequest === request) delete rt.resolveRequest;
      }
      if (replaced()) return getSession(sessionId) ?? null;
    }
    // `npm run` scripts running Cypress pass the test selection the way the installed Cypress takes it, too.
    const prepare = options.typePrepared
      ? undefined
      : (typeForConfig(launch)?.prepareLaunch ??
        (frameworkFor(launch) === "cypress" ? typeFor("cypress")?.prepareLaunch : undefined));
    if (prepare) {
      // Stop while the type prepares (a Tomcat artifact build) gives up the launch: no process exists yet.
      const request = { id: nextRequestId(), controller: new AbortController() };
      rt.resolveRequest = request;
      const replaced = () => request.controller.signal.aborted || runtimes.get(sessionId)?.generation !== generation;
      try {
        launch = await prepare(launch, {
          mode: "run",
          signal: request.controller.signal,
          report: (text, kind = "system") => {
            enqueue(sessionId, { kind, text });
            flush(sessionId);
          },
        });
      } catch (e) {
        if (replaced()) return getSession(sessionId) ?? null;
        throw e;
      } finally {
        if (rt.resolveRequest === request) delete rt.resolveRequest;
      }
      if (replaced()) return getSession(sessionId) ?? null;
      if (!check && launch.kind === "tomcat") useRun.setState({ activeSession: sessionId });
    }
    // On the device chosen in the title bar: after `prepareLaunch`, which rebuilds the arguments.
    const ownDevice = options.noDevice || (options.launch && !options.prepareDevice);
    const device = ownDevice ? undefined : chosenDevice(launch);
    if (device) {
      enqueue(sessionId, { kind: "system", text: tx`Preparing ${device.device.name}…\n` });
      flush(sessionId);
      // Stop while an emulator boots gives up the wait (`stopSession` aborts a starting run's request).
      const request = { id: nextRequestId(), controller: new AbortController() };
      rt.resolveRequest = request;
      const replaced = () => request.controller.signal.aborted || runtimes.get(sessionId)?.generation !== generation;
      try {
        launch = await onDevice(launch, "run", request.controller.signal);
      } catch (e) {
        // A stopped or rerun session's wait: its error belongs to no session that is still running.
        if (replaced()) return getSession(sessionId) ?? null;
        throw e;
      } finally {
        if (rt.resolveRequest === request) delete rt.resolveRequest;
      }
      if (replaced()) return getSession(sessionId) ?? null;
    }
    // Raw output, so the dashboard is found in terminal runs (dotnet watch) too.
    if (launch.params?.aspireHost) {
      const watch = watchAspireDashboard(`aspire:${sessionId}`, config.name);
      rt.outputListeners.add((_, text) => watch(text));
    }
    const machine = isFlutterMachineRun(launch);
    if (machine) rt.stdout = flutterMachineOutput(sessionId, config);
    // Debug launches read the agent's output lines, `flutter run --machine` speaks JSON: never through a terminal.
    if ((options.launch || launch.isTest || machine) && launch.emulateTerminal)
      launch = { ...launch, emulateTerminal: false };
    if (launch.emulateTerminal) rt.terminal = createTerminalOutput(rt);
    patchSession(sessionId, { terminal: !!launch.emulateTerminal });
    let started =
      launch.params?.framework === "plugin"
        ? launch
        : launch.isTest
          ? await gradleTestLaunch(withTestReporting(launch))
          : await gradleBootLaunch(launch);
    if (
      started.isTest &&
      !started.target &&
      started.testRunner == null &&
      started.params?.framework !== "plugin" &&
      frameworkFor(config) === "jvm"
    ) {
      started = { ...started, testRunner: "jvm" };
    }
    if (launch.isTest && frameworkFor(launch) === "dotnet" && launch.params?.framework !== "plugin") {
      rt.dotnetReports = new DotnetReports();
      started = rt.dotnetReports.launch(started);
    }
    if (launch.isTest && frameworkFor(launch) === "xcode") rt.xcodeReports = new XcodeReports();
    if (runtimes.get(sessionId)?.generation !== generation) return getSession(sessionId) ?? null;
    const agentNote = await remoteJavaAgentNote(started);
    if (runtimes.get(sessionId)?.generation !== generation || getSession(sessionId)?.stopped)
      return getSession(sessionId) ?? null;
    if (agentNote) enqueue(sessionId, { kind: "system", text: agentNote });
    let elevationPassword: string | null = null;
    if (started.elevated && needsSudoPassword()) {
      elevationPassword = await promptSudoPassword();
      if (runtimes.get(sessionId)?.generation !== generation || getSession(sessionId)?.stopped)
        return getSession(sessionId) ?? null;
      if (elevationPassword === null) {
        enqueue(sessionId, { kind: "system", text: tx("Elevated launch cancelled.") + "\n" });
        flush(sessionId);
        patchSession(sessionId, { status: "failed", endedAt: Date.now() });
        return getSession(sessionId) ?? null;
      }
    }
    const processStarted = performance.now();
    const request = { id: nextRequestId(), controller: new AbortController() };
    rt.resolveRequest = request;
    const info = await startWithRemedies(started, () => {
      request.controller.signal.throwIfAborted();
      return elevationPassword === null
        ? call(commands.runStart(started, channel, request.id))
        : call(commands.runStartElevated(started, channel, request.id, elevationPassword));
    }).finally(() => {
      if (rt.resolveRequest === request) delete rt.resolveRequest;
    });
    // Stopped, closed or started again meanwhile: nothing would own this process.
    if (
      request.controller.signal.aborted ||
      !getSession(sessionId) ||
      getSession(sessionId)?.stopped ||
      runtimes.get(sessionId)?.generation !== generation
    ) {
      await call(commands.runStop(info.id)).catch(() => undefined);
      return getSession(sessionId) ?? null;
    }
    console.info("Run process started", { name: config.name, ms: performance.now() - processStarted });
    if (info.pty && rt.terminalSize) void commands.runResize(info.id, rt.terminalSize.cols, rt.terminalSize.rows);
    // The process may already have exited (fast commands) before we got its id.
    const exited = pendingExits.get(info.id);
    // "Redirect input from": stdin is the file, the console takes no input.
    patchSession(sessionId, { runId: info.id, status: "running", stdinClosed: !!launch.stdinFile });
    offerLogcat(started);
    if (exited !== undefined) {
      pendingExits.delete(info.id);
      finishSession(sessionId, exited);
    }
  } catch (e) {
    if (getSession(sessionId)?.stopped) return getSession(sessionId) ?? null;
    if (isCancelled(e)) {
      if (check && runtimes.get(sessionId) === rt) patchSession(sessionId, { status: "failed", endedAt: Date.now() });
      return getSession(sessionId) ?? null;
    }
    const recovery = goSdkRecovery(e);
    const message = recovery?.body ?? (e instanceof Error ? e.message : String(e));
    enqueue(sessionId, { kind: "stderr", text: tx`Error running '${config.name}': ${message}\n` });
    flush(sessionId);
    patchSession(sessionId, { status: "failed", endedAt: Date.now() });
    if (!check)
      notifications().notify({
        group: "run",
        level: "error",
        title: `Error running '${remoteLabel(config)}'`,
        ...(recovery ?? (config.kind === ANDROID_KIND ? androidRecovery(message, config) : buildToolRecovery(message))),
      });
  }
  return getSession(sessionId) ?? null;
}

/** "Show console when a message is printed to stdout / stderr". */
function revealSession(sessionId: string) {
  try {
    if (useRun.getState().activeSession !== sessionId) useRun.setState({ activeSession: sessionId });
    if (!toolWindowService().isVisible("run")) toolWindowService().show("run");
  } catch {
    /* no workbench (tests) */
  }
}

/**
 * Builds the module (jdtls workspace build) and resolves `${classpath}` and the
 * project JDK of a Java application configuration. Null (and a console message) on failure.
 */
async function resolveJvmApplication(sessionId: string, config: RunConfig): Promise<RunConfig | null> {
  const say = (text: string, kind: OutputChunk["kind"] = "system") => {
    enqueue(sessionId, { kind, text } as OutputChunk);
    flush(sessionId);
  };
  const parsed = parseJavaArgs(config.args);
  if (!parsed.mainClass) {
    say(`No main class in '${config.name}': expected java [options] -cp \${classpath} <main class> [args]\n`, "stderr");
    return null;
  }
  // Always prepare, exactly like Debug: even an explicit classpath needs the module, the
  // project JDK and the selected build, and both modes must share the same result.
  const rt = runtime(sessionId)!;
  const request = { id: nextRequestId(), controller: new AbortController() };
  rt.resolveRequest = request;
  try {
    const { info, resolved } = await prepareJavaLaunch(config, {
      request: request.id,
      signal: request.controller.signal,
      report: say,
      build: followLaunchBuild(request.id, tx`Build before launch: ${config.name}`, say),
      saveAll: async () => {
        await maybeEditorService()?.saveAll();
      },
    });
    // No installed JDK is new enough for the module: offer to download one.
    const jdkHint = info.hints.find((h) => downloadJdkActions(h).length);
    if (jdkHint)
      notifications().notify({
        group: "run",
        level: "warning",
        key: "run.jdk-missing",
        title: `No JDK can run '${config.name}'`,
        body: jdkHint,
        actions: downloadJdkActions(jdkHint),
      });
    return resolved;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (request.controller.signal.aborted || isCancelled(e)) {
      if (runtimes.get(sessionId) === rt && rt.resolveRequest === request) patchSession(sessionId, { stopped: true });
      return null;
    }
    say(e instanceof JavaBuildFailedError ? `${message}\n` : `Cannot resolve the classpath: ${message}\n`, "stderr");
    // jdtls can't start without a newer JDK: "Download JDK 25".
    const actions = downloadJdkActions(message);
    notifications().notify({
      group: "run",
      level: "error",
      title: `Cannot run '${config.name}'`,
      body: message,
      actions,
    });
    return null;
  } finally {
    if (rt.resolveRequest === request) delete rt.resolveRequest;
  }
}

/** Exit codes that arrived before `runStart` resolved (keyed by run id). */
const pendingExits = new Map<RunId, number | null>();

/** Shows the rest of an exited process's output and completes its test results. */
async function settleOutput(session: RunSession, rt: SessionRuntime, code: number | null): Promise<void> {
  const sessionId = session.id;
  flush(sessionId);
  if (rt.stdout) for (const shown of rt.stdout.end()) rt.console.append(shown);
  rt.console.flush();
  rt.terminal?.flush();
  await rt.pluginTests?.end();
  if (runtimes.get(sessionId) !== rt) return;
  if (rt.tests && (rt.parser || rt.pluginTests)) {
    // A watcher stopped between two cycles: the last one is in the history already.
    const inHistory = rt.tests.finished;
    rt.tests.apply(rt.parser?.end?.() ?? []);
    if (rt.dotnetReports) {
      try {
        const events = await rt.dotnetReports.read((path) => call(commands.fsReadText(path)));
        if (runtimes.get(sessionId) !== rt) return;
        rt.tests.apply(events);
      } catch (e) {
        rt.console.append({ kind: "system", text: tx`Could not read .NET test results: ${String(e)}\n` });
      }
    }
    if (rt.xcodeReports?.bundle) {
      try {
        const events = xcresultEvents(await call(commands.runXcodeTestResults(rt.xcodeReports.bundle)));
        if (runtimes.get(sessionId) !== rt) return;
        rt.tests.apply(events);
      } catch (e) {
        rt.console.append({ kind: "system", text: tx`Could not read Xcode test results: ${String(e)}\n` });
      }
    }
    // Surefire / Gradle print only failures and class totals: per-test results come from the XML reports.
    if (frameworkFor(session.config) === "jvm") {
      const reports = await jvmReports(session);
      applyTestReports(rt.tests, reports);
      moveToReportedClasses(
        rt.tests,
        reports.map((r) => r.className),
      );
    }
    if (runtimes.get(sessionId) !== rt) return;
    // A watcher's last cycle is recorded already, and its tests may have run elsewhere since.
    const recorded = session.watching && rt.tests.finished;
    const stopped = !!getSession(sessionId)?.stopped;
    // A test cut short by Stop hasn't passed, even if the runner then exits with 0.
    rt.tests.finish(stopped ? 1 : code);
    recordTestStates(rt.tests);
    if (!recorded) recordRecent(sessionId, rt.tests, { exitCode: code, stopped });
    if (!inHistory && !stopped) recordTestHistory(session.config, rt.tests, code !== 0);
    // The build's test task succeeded without running a test: say why instead of ending silently.
    const ran = rt.tests.counts();
    if (code === 0 && frameworkFor(session.config) === "jvm" && !(ran.passed + ran.failed + ran.skipped)) {
      const why = tx(
        "No tests ran. The build may skip them (skipTests, maven.test.skip, a disabled test task) or lack their engine: JUnit 4 tests on the JUnit Platform need junit-vintage-engine.",
      );
      rt.console.append({ kind: "system", text: `\n${why}\n` });
      rt.console.flush();
      rt.terminal?.flush();
    }
  }
}

function finishSession(sessionId: string, code: number | null) {
  expireAspireDashboard(`aspire:${sessionId}`);
  const rt = runtimes.get(sessionId);
  const session = getSession(sessionId);
  if (!session) return;
  if (rt?.exiting) return;
  if (!rt) {
    // Nothing to flush: the run's output runtime is gone already. The exit is still the
    // authority on the process being over, so the tab must not stay "stopping" for ever.
    patchSession(sessionId, { status: "finished", exitCode: code, endedAt: Date.now() });
    return;
  }
  rt.exiting = true;
  // The debugger waits for the exit itself, not for the reports read below (`whenStopped`). Not
  // `bump`, which redraws the console: its last output is flushed below.
  patchSession(sessionId, {});
  // Output still on the channel lands before the exit is applied.
  setTimeout(() => {
    void (async () => {
      if (runtimes.get(sessionId) !== rt) return;
      try {
        await settleOutput(session, rt, code);
      } catch (e) {
        // Whatever failed to be shown or read, the process is over.
        console.error("showing the end of a run failed", e);
      }
      if (runtimes.get(sessionId) !== rt) return;
      patchSession(sessionId, { status: "finished", exitCode: code, endedAt: Date.now() });
      if (session.config.kind === "tomcat") onTomcatSessionExit(sessionId, code, !!getSession(sessionId)?.stopped);
      bump(sessionId);
      if (!session.backgroundCheck) notifyExit(sessionId, code);
      try {
        rt.onExit?.(code, !!getSession(sessionId)?.stopped);
      } catch (e) {
        console.error("run exit listener failed", e);
      }
      // A Docker run's container outlives the command line that started it (detached): the
      // type takes over what the Run console would otherwise show.
      if (code === 0 && !session.backgroundCheck) {
        try {
          typeFor(session.config.kind)?.exited?.(session.config, code);
        } catch (e) {
          console.error("run exit hook failed", e);
        }
      }
    })();
  }, 30);
}

async function jvmReports(session: RunSession): Promise<TestCaseReport[]> {
  if (!isTauri()) return [];
  try {
    const { target, cwd } = session.config;
    const run = target ? null : session.runId;
    // Older hosts and runs without a snapshot use the existing coarse timestamp allowance.
    return await call(commands.runTestReports(cwd ?? null, session.startedAt - 2000, run));
  } catch {
    return [];
  }
}

/**
 * Adds the reports' results to the run's tree. Tests the run reported already (Gradle's init script,
 * Surefire failures) keep their result and output, but Surefire's console shows a failure without
 * what the test printed before it.
 */
export function applyTestReports(tests: TestResults, reports: readonly TestCaseReport[]) {
  if (reports.length === 0) return;
  const key = (className: string, name: string) => JSON.stringify([className, name]);
  const aliases = new Map<string, string[][]>();
  const visit = (node: TestNode) => {
    if (node.children.length) {
      node.children.forEach(visit);
    } else if (node.reportName && tests.hasResult(node.path)) {
      const k = key(node.path[0]!, node.reportName);
      const paths = aliases.get(k) ?? [];
      paths.push(node.path);
      aliases.set(k, paths);
    }
  };
  tests.roots.forEach(visit);
  const reportCounts = new Map<string, number>();
  for (const r of reports) {
    const k = key(r.className, r.name);
    if (aliases.has(k)) reportCounts.set(k, (reportCounts.get(k) ?? 0) + 1);
  }
  const reported: { report: TestCaseReport; path: string[] }[] = [];
  const additional: TestCaseReport[] = [];
  for (const r of reports) {
    const k = key(r.className, r.name);
    const paths = aliases.get(k);
    if (paths?.length) {
      // Each live result consumes one XML case. An ambiguous display name cannot identify
      // which method's output to enrich, but must not add extra test results either.
      if (paths.length === 1 && reportCounts.get(k) === 1) reported.push({ report: r, path: paths[0]! });
      paths.pop();
      continue;
    }
    const path = [r.className, r.name];
    if (tests.hasResult(path)) reported.push({ report: r, path });
    else additional.push(r);
  }
  tests.apply(testReportEvents(additional));
  for (const { report, path } of reported) {
    const printed = printedLines(report);
    const node = tests.node(path);
    // Printed output long enough to be cut is there already; the report would repeat it.
    if (node.omittedLines) continue;
    const shown = new Set(node.output);
    if (printed.length && !printed.every((l) => shown.has(l))) tests.prependOutput(path, printed);
  }
}

const printedLines = (r: TestCaseReport) => (r.stdout ? r.stdout.split("\n") : []);

/** JUnit XML report cases → test tree events (`[class, method]`, printed and failure output, source line). */
export function testReportEvents(reports: readonly TestCaseReport[]): TestEvent[] {
  const events: TestEvent[] = [];
  for (const r of reports) {
    if (!r.className || !r.name) continue;
    const path = [r.className, r.name];
    events.push({ type: "result", path, status: r.status, durationMs: r.durationMs ?? undefined });
    for (const line of printedLines(r)) events.push({ type: "output", path, line });
    if (r.status !== "failed") continue;
    const text = [r.message, r.output].filter(Boolean).join("\n");
    for (const line of text.split("\n")) events.push({ type: "output", path, line, failure: true });
    const location = jvmFailureSite(r.className, r.output ?? "");
    if (location) events.push({ type: "location", path, location });
  }
  return events;
}

/** The first line of the test class in a failure's stack trace. */
export function jvmFailureSite(className: string, trace: string): TestLocation | null {
  const outer = className.split("$")[0]!;
  const frame = new RegExp(
    `at (?:\\S*/)?(${escapeRegExp(outer)}(?:\\$[\\w$]+)?)\\.[^()\\n]+\\(([\\w$-]+\\.(?:java|kt|groovy|scala)):(\\d+)\\)`,
  ).exec(trace);
  return frame && jvmFrameTarget(frame[1], frame[2]!, Number(frame[3]));
}

function notifyExit(sessionId: string, code: number | null) {
  const session = getSession(sessionId);
  if (!session || session.stopped || code === 0 || code === null) return;
  if (
    session.config.kind === "go" &&
    !useProject.getState().settings?.languages?.go?.goroot?.trim() &&
    /No version (?:is )?set for (?:shim: )?go/i.test(runtimes.get(sessionId)?.console.text() ?? "")
  ) {
    notifications().notify({
      group: "run",
      level: "error",
      key: `run-exit-${sessionId}`,
      title: tx("Choose a Go SDK"),
      body: tx("The Go version manager has no SDK selected. Choose an installed SDK in Go settings and run again."),
      actions: [goSettingsAction()],
    });
    return;
  }
  let visible = true;
  try {
    visible = toolWindowService().isVisible("run");
  } catch {
    /* no workbench */
  }
  if (visible) return;
  const tests = runtimes.get(sessionId)?.tests;
  const failed = tests ? tests.counts().failed : 0;
  notifications().notify({
    group: "run",
    level: "error",
    key: `run-exit-${sessionId}`,
    title: failed > 0 ? `Tests failed: ${failed}` : `'${session.config.name}' exited with code ${code}`,
    body: failed > 0 ? session.config.name : undefined,
    actions: [
      {
        label: "Show",
        run: () => {
          useRun.setState({ activeSession: sessionId });
          toolWindowService().show("run", true);
        },
      },
      { label: "Rerun", run: () => void startRun(rerunConfig(session), sessionId, session.baseConfig) },
    ],
  });
}

type OutputListener = (kind: OutputChunk["kind"], text: string) => void;

/**
 * Follows the output of the session running `process`: the output so far, then
 * each chunk as it is shown, until the returned function is called.
 */
export function subscribeOutput(process: RunId, listener: OutputListener): () => void {
  const session = useRun.getState().sessions.find((s) => s.runId === process);
  const rt = session && runtimes.get(session.id);
  if (!rt) return () => {};
  flush(session.id);
  if (!rt.terminal) for (const c of rt.console.textChunks()) listener(c.kind, c.text);
  rt.outputListeners.add(listener);
  return () => void rt.outputListeners.delete(listener);
}

/** Handles the `runExited` backend event. */
export function onRunExited(runId: RunId, code: number | null) {
  const session = useRun.getState().sessions.find((s) => s.runId === runId);
  if (!session) {
    pendingExits.set(runId, code);
    // Background project queries also use the process host without attaching a Run tab.
    if (pendingExits.size > 128) pendingExits.delete(pendingExits.keys().next().value!);
    return;
  }
  finishSession(session.id, code);
}

/** The longest a Stop waits for an executor's `beforeStop` before it sends the stop signal. */
export const BEFORE_STOP_TIMEOUT_MS = 12_000;

/** Runs the hook, never throwing; returns once it settled or `BEFORE_STOP_TIMEOUT_MS` passed. */
async function runBeforeStop(hook: (runId: RunId) => Promise<void>, runId: RunId): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hooked = (async () => {
    try {
      await hook(runId);
    } catch {
      /* the stop goes ahead without it */
    }
  })();
  try {
    await Promise.race([hooked, new Promise<void>((resolve) => (timer = setTimeout(resolve, BEFORE_STOP_TIMEOUT_MS)))]);
  } finally {
    clearTimeout(timer);
  }
}

const STOP_CHECK_MS = 2000;
const watchedStops = new Set<RunId>();

/**
 * Asks the backend whether a stopping process is still there. Its exit is an event sent once, which
 * a remote connection that drops at that moment loses: the session would stay "stopping" for ever.
 */
async function watchStopping(sessionId: string, runId: RunId): Promise<void> {
  if (watchedStops.has(runId)) return;
  watchedStops.add(runId);
  try {
    // The exit event may be right behind the first answer that says the process is gone.
    for (let gone = 0; gone < 2;) {
      // oxlint-disable-next-line no-await-in-loop -- polls until the process is gone
      await new Promise((resolve) => setTimeout(resolve, STOP_CHECK_MS));
      const session = getSession(sessionId);
      if (session?.runId !== runId || session.status !== "stopping" || runtimes.get(sessionId)?.exiting) return;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const runs = await commands.runList().catch(() => null);
      gone = runs && !runs.some((run) => run.id === runId && run.running) ? gone + 1 : 0;
    }
    if (getSession(sessionId)?.runId === runId) finishSession(sessionId, null);
  } finally {
    watchedStops.delete(runId);
  }
}

export async function stopSession(sessionId: string): Promise<void> {
  const session = getSession(sessionId);
  if (!session) return;
  if (isLive(session) && runtimes.get(sessionId)?.stopHandler) {
    runtimes.get(sessionId)!.stopHandler!();
    return;
  }
  const request = runtimes.get(sessionId)?.resolveRequest;
  if (session.runId === null && request && isLive(session)) {
    if (session.status === "stopping") return;
    request.controller.abort();
    if (session.status === "starting") {
      patchSession(sessionId, { stopped: true, status: "finished", endedAt: Date.now() });
    } else {
      patchSession(sessionId, { stopped: true, status: "stopping" });
    }
    await commands.cancelRequest(request.id).catch(() => undefined);
    return;
  }
  if (session.runId === null || !isLive(session)) return;
  // Stopping keeps the process live (IDEA: the Stop button stays until the process is gone);
  // a second Stop meanwhile skips the grace period and kills it.
  patchSession(sessionId, { stopped: true, status: "stopping" });
  const runId = session.runId;
  // Xcode and .NET test debug runs attach to a child process: stopping the run also disconnects
  // the linked debug session so a breakpoint-paused process can exit cleanly.
  if (session.config.kind === "xcode" || session.config.kind === "dotnet-test") {
    const disconnects = useDebugRunSessions
      .getState()
      .serviceSessions.filter((d) => d.processId === runId && d.status !== "terminated" && d.status !== "stopping")
      .map((d) => d.stop({ stopProcess: false }));
    if (disconnects.length) await Promise.allSettled(disconnects);
  }
  const rt = runtimes.get(sessionId);
  if (rt) {
    if (rt.beforeStop && !rt.hookPending && !rt.stopSent) {
      rt.hookPending = true;
      try {
        await runBeforeStop(rt.beforeStop, runId);
      } finally {
        rt.hookPending = false;
      }
      // The program may have exited, or the tab been rerun, during the wait; a second Stop may
      // have sent the signal already, and sending again would make the backend kill it. A tab
      // closed meanwhile (`closeSession`) is gone, but its process still needs the signal.
      const current = getSession(sessionId);
      if (rt.stopSent || (current && (!isLive(current) || current.runId !== runId))) return;
    }
    rt.stopSent = true;
  }
  try {
    await call(commands.runStop(runId));
    void watchStopping(sessionId, runId);
  } catch (e) {
    const current = getSession(sessionId);
    // A watched stop was accepted before: only the attempt to kill the process failed.
    if (current && isLive(current) && current.runId === runId && !watchedStops.has(runId))
      patchSession(sessionId, { status: "running" });
    notifications().notify({
      group: "run",
      level: "error",
      title: "Cannot stop process",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** The debugger's live sessions of the configuration `configId`. */
export function liveDebugSessions(configId: string, instance?: RunConfig) {
  return useDebugRunSessions
    .getState()
    .serviceSessions.filter(
      (d) =>
        d.config.id === configId && d.status !== "terminated" && (!instance || sameRunInstance(d.config, instance)),
    );
}

/**
 * Asks each run to stop once, through the debugger attached to it if there is one: a second Stop
 * ends it without waiting for the shutdown, and the next start would meet its port.
 */
async function stopInstances(runs: readonly RunSession[], debugging: ReturnType<typeof liveDebugSessions>) {
  const asked = new Set(runs.filter((s) => getSession(s.id)?.status === "stopping").map((s) => s.runId));
  const stops = debugging.map((d) => {
    const stopProcess = d.processId == null || !asked.has(d.processId);
    if (d.processId != null) asked.add(d.processId);
    return d.stop({ stopProcess });
  });
  const rest = runs.filter((s) => isLive(getSession(s.id) ?? s) && getSession(s.id)?.status !== "stopping");
  await Promise.all([...stops, ...rest.map((s) => stopSession(s.id))]);
}

/**
 * Before a configuration that doesn't allow parallel runs is debugged: as in IDEA, asks before
 * stopping its running and debugged instances, then waits for their processes to exit.
 * False when the user keeps them.
 */
export async function stopRunningInstances(config: RunConfig): Promise<boolean> {
  if (config.allowParallel) return true;
  const runs = useRun.getState().sessions.filter((s) => sameRunInstance(s.config, config) && isLive(s));
  const debugging = liveDebugSessions(config.id, config);
  if (!runs.length && !debugging.length) return true;
  if (workflowSettings().run.confirmRerun && !(await confirmRerun(config.name, runs.length + debugging.length)))
    return false;
  await stopInstances(runs, debugging);
  await waitForExit(
    runs.map((s) => s.id),
    null,
  );
  return true;
}

/** Configurations whose Debug is between the click and the debugger's session. */
const debugLaunching = new Set<string>();

/**
 * Debugs `config` with `launch`, one instance at a time unless it allows parallel runs: its
 * running and debugged instances are stopped first (`stopRunningInstances`), and a Debug while
 * one is still preparing (building) is ignored.
 */
export async function debugSingleInstance(config: RunConfig, launch: () => Promise<void>): Promise<void> {
  if (config.allowParallel) return launch();
  if (debugLaunching.has(config.id)) return;
  debugLaunching.add(config.id);
  let stopWatching = () => {};
  let launched: Promise<void> | null = null;
  try {
    if (!(await stopRunningInstances(config))) return;
    // From its session on, a further Debug asks to stop it (`stopRunningInstances`).
    const debugging = new Promise<void>((resolve) => {
      stopWatching = useDebugRunSessions.subscribe((s) => {
        if (s.serviceSessions.some((d) => d.config.id === config.id && d.status !== "terminated")) resolve();
      });
    });
    launched = launch();
    await Promise.race([launched.catch(() => {}), debugging]);
  } finally {
    stopWatching();
    debugLaunching.delete(config.id);
  }
  await launched;
}

/** Resolves once the given sessions' processes exited (or after `timeoutMs`, unless `null`). */
export function waitForExit(sessionIds: readonly string[], timeoutMs: number | null = 10_000): Promise<void> {
  const live = () =>
    sessionIds.some((id) => {
      const s = getSession(id);
      return !!s && isLive(s) && (s.runId !== null || runtimes.get(id)?.resolveRequest !== undefined);
    });
  if (!live()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = timeoutMs === null ? undefined : setTimeout(done, timeoutMs);
    const unsubscribe = useRun.subscribe(() => {
      if (!live()) done();
    });
  });
}

/** Resolves once the run's process is not shutting down after a Stop: it exited, or could not be stopped. */
export function whenStopped(runId: RunId): Promise<void> {
  const stopping = () =>
    useRun
      .getState()
      .sessions.some((s) => s.runId === runId && s.status === "stopping" && !runtimes.get(s.id)?.exiting);
  if (!stopping()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useRun.subscribe(() => {
      if (stopping()) return;
      unsubscribe();
      resolve();
    });
  });
}

/** Rerun a Maven goal with the arguments its session launched with. A derived test run keeps its
 * tests. Other runs use the saved configuration, or their original launch if it has been deleted.
 */
export function rerunConfig(session: Pick<RunSession, "config" | "baseConfig">): RunConfig {
  if (session.baseConfig || session.config.kind === "maven") return session.config;
  const saved = useRun.getState().configs.find((c) => c.id === session.config.id);
  return saved ? onFlutterDevice(saved, session.config) : session.config;
}

/** The session's original configuration, as saved now (see {@link rerunConfig}). */
export function baseConfigOf(session: Pick<RunSession, "config" | "baseConfig">): RunConfig {
  const base = session.baseConfig ?? session.config;
  return useRun.getState().configs.find((c) => c.id === base.id) ?? base;
}

/** Ids of every configuration listed in this window, so a run of one deleted since can be told apart. */
const listedConfigIds = new Set<string>();
useRun.subscribe((s, prev) => {
  if (s.configs !== prev.configs) for (const c of s.configs) listedConfigIds.add(c.id);
});

/** The configuration was saved or temporary in this window and has been removed since. */
export function configRemoved(id: string): boolean {
  return listedConfigIds.has(id) && !useRun.getState().configs.some((c) => c.id === id);
}

/** "Rerun Automatically": a Jest / Vitest run in watch mode in the same tab; off stops the watcher. */
export function toggleRerunAutomatically(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) return;
  if (session.watching && isLive(session)) void stopSession(sessionId);
  else void startRun({ ...baseConfigOf(session), watch: true }, sessionId);
}

export function rerunSession(sessionId: string) {
  const session = getSession(sessionId);
  if (session) void startRun(rerunConfig(session), sessionId, session.baseConfig && baseConfigOf(session));
}

/**
 * "Debug": relaunches the session's configuration in debug mode — the same
 * `run.debugConfig` entry the Services view and the editor context menu use
 * (`baseConfig` keeps the original configuration for derived launches).
 */
export function debugSession(sessionId: string, options: { show?: boolean } = {}) {
  const session = getSession(sessionId);
  if (!session) return;
  const config = baseConfigOf(session);
  void executeAction("run.debugConfig", options.show === false ? { config, show: false } : config);
}

/**
 * Failed paths per results tree, recomputed once the tree's version changes. The cached paths
 * share the tree's live node paths: callers only read or iterate them, never mutate them.
 */
const failedCache = new WeakMap<TestResults, { version: number; paths: string[][] }>();

/** Paths of the failed tests of a session's last run. Treat the returned paths as readonly. */
export function failedTests(sessionId: string): string[][] {
  const tests = runtimes.get(sessionId)?.tests;
  if (!tests) return [];
  const cached = failedCache.get(tests);
  if (cached && cached.version === tests.version) return cached.paths;
  const paths = failedTestPaths(tests);
  failedCache.set(tests, { version: tests.version, paths });
  return paths;
}

/** "Rerun Failed Tests": reruns only the failed tests in the same tab. Returns false when unsupported. */
export async function rerunFailed(sessionId: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session || isLive(session)) return false;
  const base = baseConfigOf(session);
  const paths = failedTests(sessionId);
  const selection = rerunFailedConfigs(base, paths);
  const derived = await Promise.all(
    (selection instanceof Promise ? await selection : selection).map((c) => testsBySubproject(c, paths)),
  );
  if (getSession(sessionId) !== session || isLive(session)) return false;
  if (!derived.length) return false;
  derived.forEach((config, index) => {
    noteTestSelection(config, base, derived.length === 1 ? paths : []);
    void startRun(config, index === 0 ? sessionId : undefined, base);
  });
  return true;
}

/**
 * Run / Debug the tests selected in a session's test tree (IDEA: a temporary
 * configuration for them), or hand that configuration and the session's original one to
 * `launch` (Run with Coverage, Profile…). False when the framework can't filter tests.
 */
export async function runSelectedTests(
  sessionId: string,
  nodeIds: readonly string[],
  debug: boolean,
  launch?: (config: RunConfig, base: RunConfig) => Promise<void>,
): Promise<boolean> {
  const session = getSession(sessionId);
  const tests = runtimes.get(sessionId)?.tests;
  if (!session || !tests) return false;
  const nodes = nodeIds.map((id) => tests.get(id)).filter((n) => !!n);
  const paths = leafTestPaths(nodes);
  const base = baseConfigOf(session);
  const name = nodes.length === 1 ? nodes[0]!.name : `${paths.length} tests`;
  const derived = await testPathConfigs(base, paths, name);
  if (getSession(sessionId) !== session) return false;
  return launchTestPaths(derived, base, paths, debug, launch);
}

/**
 * Runs / debugs the tests at `paths` of `base`, unless another project was opened meanwhile. False
 * when the framework can't filter tests.
 */
export async function runTestPaths(base: RunConfig, paths: string[][], name: string, debug: boolean): Promise<boolean> {
  const project = useProject.getState().project?.root;
  const derived = await testPathConfigs(base, paths, name);
  if (useProject.getState().project?.root !== project) return true;
  return launchTestPaths(derived, base, paths, debug);
}

async function testPathConfigs(base: RunConfig, paths: string[][], name: string): Promise<RunConfig[]> {
  return Promise.all((await testsConfigs(base, paths, name)).map((c) => testsBySubproject(c, paths)));
}

async function launchTestPaths(
  derived: RunConfig[],
  base: RunConfig,
  paths: string[][],
  debug: boolean,
  launch?: (config: RunConfig, base: RunConfig) => Promise<void>,
): Promise<boolean> {
  if (!derived.length) return false;
  for (const [index, next] of derived.entries()) {
    const config =
      base.params?.framework === "plugin"
        ? next
        : adoptTemporary({
            ...next,
            id: `context:tests:${base.id}:${index}:${paths.map((p) => p.join("/")).join("|")}`,
          });
    noteTestSelection(config, base, derived.length === 1 ? paths : []);
    if (launch) {
      // oxlint-disable-next-line no-await-in-loop -- derived tests launch in order to keep tab order and shared run state consistent
      await launch(config, base);
    } else if (debug) {
      // oxlint-disable-next-line no-await-in-loop -- derived tests launch in order to keep tab order and shared run state consistent
      await executeAction("run.debugConfig", config);
    } else {
      // oxlint-disable-next-line no-await-in-loop -- derived tests launch in order to keep tab order and shared run state consistent
      await startRun(config, undefined, base);
    }
  }
  return true;
}

/** Whether this exact test-tree selection can be narrowed by its framework. */
export function canRunSelectedTests(sessionId: string, nodeIds: readonly string[]): boolean | Promise<boolean> {
  const session = getSession(sessionId);
  const tests = runtimes.get(sessionId)?.tests;
  if (!session || !tests) return false;
  const nodes = nodeIds.map((id) => tests.get(id)).filter((n) => !!n);
  const selection = testsConfigs(baseConfigOf(session), leafTestPaths(nodes), "");
  return selection instanceof Promise ? selection.then((configs) => configs.length > 0) : selection.length > 0;
}

/** The snapshot mismatches among (or under) a session's test-tree nodes that its configuration can update. */
function snapshotSelection(sessionId: string, nodeIds: readonly string[]) {
  const session = getSession(sessionId);
  const tests = runtimes.get(sessionId)?.tests;
  if (!session || !tests || isLive(session)) return null;
  const nodes = snapshotFailures(nodeIds.map((id) => tests.get(id)).filter((n) => !!n));
  const paths = nodes.map((n) => n.path);
  const base = baseConfigOf(session);
  const name = nodes.length === 1 ? nodes[0]!.name : `${nodes.length} tests`;
  const configs = snapshotTestConfigs(base, paths, name);
  if (!configs.length) return null;
  const update = snapshotUpdateArgs(
    base,
    paths,
    nodes.some((n) => snapshotRunner(n) === "jest"),
  );
  return { session, base, paths, configs, update };
}

/** Whether Update Snapshot applies to this test-tree selection (Jest / Vitest snapshot mismatches). */
export function canUpdateSnapshots(sessionId: string, nodeIds: readonly string[]): boolean {
  return snapshotSelection(sessionId, nodeIds) !== null;
}

/** "Update Snapshot": reruns the selection's snapshot mismatches with `-u` in the same tab. */
export async function updateSnapshots(sessionId: string, nodeIds: readonly string[]): Promise<boolean> {
  const selection = snapshotSelection(sessionId, nodeIds);
  if (!selection) return false;
  const { session, base, paths, configs, update } = selection;
  const derived = await Promise.all(configs.map((c) => testsBySubproject(c, paths)));
  if (getSession(sessionId) !== session || isLive(session)) return false;
  derived.forEach(
    (config, index) => void startSnapshotUpdate(config, update, index === 0 ? sessionId : undefined, base),
  );
  return true;
}

/** Runs `config` with `update`, then keeps the tab's configuration without it: its Rerun runs the tests, not another update. */
async function startSnapshotUpdate(config: RunConfig, update: string[], reuse: string | undefined, base: RunConfig) {
  const started = await startRun({ ...config, args: [...config.args, ...update] }, reuse, base);
  const current = started && getSession(started.id);
  if (!current || current.startedAt !== started.startedAt) return;
  const args = current.config.args;
  if (args.slice(-update.length).join("\0") === update.join("\0"))
    patchSession(current.id, { config: { ...current.config, args: args.slice(0, -update.length) } });
}

/** The snapshot mismatches of a gutter target in the newest finished session with a result for it. */
export function snapshotFailuresAt(query: StateQuery): { sessionId: string; nodeIds: string[] } | null {
  const sessions = [...useRun.getState().sessions].sort((a, b) => b.startedAt - a.startedAt);
  for (const session of sessions) {
    const tests = runtimes.get(session.id)?.tests;
    const matched = tests ? targetNodes(tests.roots, query) : [];
    if (!matched.length) continue;
    const nodeIds = snapshotFailures(matched).map((n) => n.id);
    return !isLive(session) && nodeIds.length && canUpdateSnapshots(session.id, nodeIds)
      ? { sessionId: session.id, nodeIds }
      : null;
  }
  return null;
}

/** Whether the console takes typed input: the process runs and its stdin is open. */
export function acceptsInput(session: RunSession): boolean {
  return session.status === "running" && session.runId !== null && !session.stdinClosed;
}

/** Replaces the pending (typed, unsent) console input. */
export function setPendingInput(sessionId: string, text: string) {
  const rt = runtimes.get(sessionId);
  if (!rt || rt.input === text) return;
  rt.input = text;
  bump(sessionId);
}

export async function sendStdin(sessionId: string, text: string): Promise<void> {
  const session = getSession(sessionId);
  if (!session || session.runId === null || session.status !== "running") return;
  // Echo the input the way IDEA does (user input coloured in the console).
  enqueue(sessionId, { kind: "stdout", text: `\x1b[32m${text}\x1b[39m\n` });
  try {
    await call(commands.runStdin(session.runId, text + "\n"));
  } catch (e) {
    enqueue(sessionId, {
      kind: "system",
      text: tx`Cannot write to stdin: ${e instanceof Error ? txPart(e.message) : String(e)}\n`,
    });
  }
}

/** Keystrokes for the process (typed into a terminal console, or Flutter's hot reload keys), sent as they are. */
export function writeTerminal(sessionId: string, data: string) {
  const session = getSession(sessionId);
  if (!session || session.runId === null || session.status !== "running") return;
  void call(commands.runStdin(session.runId, data)).catch((e) => {
    enqueue(sessionId, {
      kind: "system",
      text: tx`Cannot write to stdin: ${e instanceof Error ? txPart(e.message) : String(e)}\n`,
    });
  });
}

/** The terminal console's size in cells; the process's terminal follows it. */
export function resizeTerminal(sessionId: string, cols: number, rows: number) {
  const rt = runtimes.get(sessionId);
  if (!rt || cols < 1 || rows < 1) return;
  rt.terminalSize = { cols, rows };
  const session = getSession(sessionId);
  if (session?.runId != null && session.status === "running" && isTauri())
    void call(commands.runResize(session.runId, cols, rows)).catch(() => undefined);
}

export async function closeStdin(sessionId: string): Promise<void> {
  const session = getSession(sessionId);
  if (!session || session.runId === null || session.status !== "running") return;
  try {
    await call(commands.runCloseStdin(session.runId));
    patchSession(sessionId, { stdinClosed: true });
  } catch {
    /* already closed */
  }
}

export function clearConsole(sessionId: string) {
  const rt = runtimes.get(sessionId);
  if (!rt) return;
  // Drain queued echoes before clearing so the next animation frame cannot restore them.
  flush(sessionId);
  rt.input = "";
  rt.console.clear();
  rt.stdout?.clearOutput?.();
  rt.parser?.clearOutput?.();
  rt.terminal?.clear();
  // A selected test shows its own captured output, so that goes too (as in IDEA).
  rt.tests?.clearOutput();
  bump(sessionId);
}

/** Closing a Run tab: a process still running is terminated once the user agrees, as IDEA asks. */
export async function closeSessionTab(sessionId: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session) return false;
  const running = isLive(session);
  if (running && workflowSettings().run.confirmTerminate && !(await confirmTerminate(session.config.name)))
    return false;
  closeSession(sessionId);
  return true;
}

/**
 * Removes a session's tab (stopping its process). An agent tab's closing is told to the MCP
 * server for the agent unless `agentTabClosed` is false (the archive dropping its oldest).
 */
export function closeSession(sessionId: string, options: { agentTabClosed?: boolean } = {}) {
  const session = getSession(sessionId);
  if (!session) return;
  if (isLive(session)) void stopSession(sessionId);
  const agent = agentName(session.config);
  if (agent !== null && options.agentTabClosed !== false && isTauri())
    void call(commands.mcpAgentRunClosed(agent)).catch(() => {});
  const rt = runtimes.get(sessionId);
  if (rt) {
    cancelFlush(rt);
    rt.dispose?.();
  }
  runtimes.delete(sessionId);
  disposeTomcatSession(sessionId);
  useRun.setState((s) => {
    const index = s.sessions.findIndex((x) => x.id === sessionId);
    const sessions = s.sessions.filter((x) => x.id !== sessionId);
    const activeSession =
      s.activeSession === sessionId ? (sessions[Math.min(index, sessions.length - 1)]?.id ?? null) : s.activeSession;
    const versions = { ...s.versions };
    delete versions[sessionId];
    return { sessions, activeSession, versions };
  });
}

export function runningSessions(): RunSession[] {
  return useRun.getState().sessions.filter(isLive);
}

/** Stops everything (unless detaching from a persistent remote backend) and forgets sessions. */
export function resetRuns(stopBackend = true) {
  if (stopBackend) for (const s of runningSessions()) void stopSession(s.id);
  for (const rt of runtimes.values()) {
    cancelFlush(rt);
    rt.dispose?.();
  }
  runtimes.clear();
  activeUnityRun = null;
  pendingExits.clear();
  reattached = false;
  pendingModifyCancels.clear();
  resetTomcatSessions();
  clearRecentTests();
  useRun.setState({
    configs: [],
    loaded: false,
    loadError: null,
    selectedId: null,
    temporary: [],
    pinned: [],
    recent: [],
    allExpanded: false,
    collapsedGroups: [],
    sessions: [],
    activeSession: null,
    versions: {},
    chooserOpen: false,
    chooserMode: "select",
    editorOpen: false,
    editTarget: null,
    editDirty: false,
    editImport: null,
  });
}

const pendingModifyCancels = new Map<string, () => void>();

/** Settles all pending "Modify Run Configuration…" entries when the standalone window saves or closes. */
export function settlePendingModify(saved: boolean) {
  const cancels = [...pendingModifyCancels.values()];
  pendingModifyCancels.clear();
  if (!saved) {
    for (const cancel of cancels) cancel();
  }
}

/**
 * "Modify Run Configuration…": `config` becomes the selected temporary
 * configuration and the edit dialog opens on it with pending changes, so OK
 * saves it as a permanent one. Cancel leaves it temporary.
 */
export function modifyTemporary(config: RunConfig) {
  const adopted = adoptTemporary({ ...config, detected: false });
  const revertIfTemporary = () => {
    const st = useRun.getState();
    if (st.temporary.includes(adopted.id)) {
      useRun.setState({ configs: st.configs.map((c) => (c.id === adopted.id ? { ...c, detected: true } : c)) });
    }
    persistTemporary();
  };
  const openInPage = () => {
    pendingModifyCancels.delete(adopted.id);
    const unsub = useRun.subscribe((s, prev) => {
      if (s.editorOpen || !prev.editorOpen) return;
      unsub();
      useRun.setState({ editDirty: false });
      revertIfTemporary();
    });
    useRun.setState({
      editorOpen: true,
      chooserOpen: false,
      editTarget: adopted.id,
      editDirty: adopted.detected === false,
    });
  };
  if (isTauri() && !isRemoteWindow()) {
    pendingModifyCancels.set(adopted.id, revertIfTemporary);
    void import("./runConfigsWindow")
      .then((m) => m.openRunConfigsWindow({ target: adopted.id, dirty: true }))
      .then((opened) => {
        if (!opened) openInPage();
      })
      .catch(() => openInPage());
    return;
  }
  openInPage();
}

const SAMPLE_LINES = [
  (i: number) =>
    `2026-11-05 10:42:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}  INFO 4242 --- [nio-8080-exec-${i % 10}] c.a.orders.service.OrderService  : processed order #${i} in ${i % 97} ms`,
  (i: number) => `\tat com.acme.orders.service.OrderService.process(OrderService.kt:${(i % 300) + 1})`,
  (i: number) =>
    `2026-11-05 10:42:01.${String(i % 1000).padStart(3, "0")} DEBUG 4242 --- [           main] o.s.web.servlet.DispatcherServlet        : GET "/api/orders/${i}", parameters={}`,
];

export interface SampleConsoleOptions {
  mode: "long" | "no-lf";
  /** Number of long lines (`long`) or 63-char records (`no-lf`). */
  count: number;
  /** Items emitted per animation frame. */
  perFrame: number;
  /** Physical line length for `long` mode (default 10 KiB). */
  lineLength?: number;
  /** Existing session opened via `openSampleConsoleSession`; creates one when omitted. */
  sessionId?: string;
}

/**
 * Development and the performance harness only: creates and activates an empty Run
 * console session so callers can await its mount and open UI (such as Find) before
 * `startSampleConsoleOutput` begins streaming.
 */
export function openSampleConsoleSession(mode: "long" | "no-lf"): string {
  const config: RunConfig = {
    id: `sample-${mode}-${sessionSeq + 1}`,
    name: `Sample ${mode}`,
    kind: "shell",
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
  };
  const session: RunSession = {
    id: `run${++sessionSeq}`,
    config,
    runId: null,
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    endedAt: null,
    stdinClosed: true,
  };
  const rt = newRuntime(config);
  runtimes.set(session.id, rt);
  useRun.setState((s) => ({ sessions: [...s.sessions, session], activeSession: session.id }));
  bump(session.id);
  try {
    toolWindowService().show("run");
  } catch {
    /* no workbench (tests) */
  }
  return session.id;
}

/**
 * Development and the performance harness only: streams either very long lines
 * (10 KiB each, splitting across `MAX_LINE_LENGTH`) or high-rate output without
 * newlines into a Run console session. Resolves once all output is flushed.
 */
export async function startSampleConsoleOutput({
  mode,
  count,
  perFrame,
  lineLength = 10_240,
  sessionId,
}: SampleConsoleOptions): Promise<{ lines: number; dropped: number }> {
  const id = sessionId && runtimes.has(sessionId) ? sessionId : openSampleConsoleSession(mode);
  const rt = runtimes.get(id)!;
  const prefix = "target.txt:1:1 ";
  const beginText = `${prefix}begin\n`;
  enqueue(id, { kind: "stdout", text: beginText });
  for (let i = 0; i < count;) {
    // oxlint-disable-next-line no-await-in-loop -- streams one batch of sample output per frame
    await new Promise(requestAnimationFrame);
    const take = Math.min(perFrame, count - i);
    let chunkText = "";
    if (mode === "long") {
      // Vary both head (before the 8,000-char split) and tail (after the split) per line so
      // no two rows are identical.
      for (let j = 0; j < take; j++) {
        const lineNo = i + j + 1;
        const head = `target.txt:${lineNo}:1 `;
        const tail = ` #${lineNo}`;
        const fill = "x".repeat(Math.max(0, lineLength - head.length - tail.length - 1));
        chunkText += `${head}${fill}${tail}\n`;
      }
      chunkText += `${prefix}batch ${i}\n`;
    } else {
      // Keep each record at 63 chars with a unique counter so 8,000-char lines stay unique at any scale.
      for (let j = 0; j < take; j++) {
        const tag = String(i + j).padStart(6, "0");
        chunkText += `${prefix}${tag} ${"x".repeat(40)} `;
      }
    }
    enqueue(id, { kind: "stdout", text: chunkText });
    i += take;
  }
  const doneText = "\nstream-done\n";
  enqueue(id, { kind: "stdout", text: doneText });
  await new Promise(requestAnimationFrame);
  flush(id);
  finishSession(id, 0);
  return { lines: rt.console.size, dropped: rt.console.dropped };
}

/**
 * Development and the performance harness only: a session whose console gets
 * `lines` generated log lines (stack frames among them), `perFrame` per
 * animation frame, as from a chatty process. Resolves once all are shown.
 */
export async function startSampleOutput(lines: number, perFrame: number): Promise<void> {
  const config: RunConfig = {
    id: `sample-output-${sessionSeq + 1}`,
    name: "Sample output",
    kind: "shell",
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
  };
  const session: RunSession = {
    id: `run${++sessionSeq}`,
    config,
    runId: null,
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    endedAt: null,
    stdinClosed: true,
  };
  runtimes.set(session.id, newRuntime(config));
  useRun.setState((s) => ({ sessions: [...s.sessions, session], activeSession: session.id }));
  bump(session.id);
  try {
    toolWindowService().show("run");
  } catch {
    /* no workbench (tests) */
  }
  for (let i = 0; i < lines;) {
    // oxlint-disable-next-line no-await-in-loop -- output is paced one animation frame at a time to simulate streaming logs
    await new Promise(requestAnimationFrame);
    for (const end = Math.min(lines, i + perFrame); i < end; i++) {
      const line = SAMPLE_LINES[i % 20 === 19 ? 1 : i % 7 === 6 ? 2 : 0]!(i);
      enqueue(session.id, { kind: i % 101 === 100 ? "stderr" : "stdout", text: `${line}\n` });
    }
  }
  await new Promise(requestAnimationFrame);
  flush(session.id);
  finishSession(session.id, 0);
}
