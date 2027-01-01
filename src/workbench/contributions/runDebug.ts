import type { JavaBuildFollower } from "@/platform/javaLaunch";
import type { StartupState } from "@/platform/serverPort";
import type { ComponentType, ReactNode } from "react";
import type { BuildKind, RequestId, RunConfig, RunId } from "@/bindings";
import { notifyEach } from "@/platform/listeners";
import { create } from "zustand";

// ---------------------------------------------------------------------------
// Run executors beside Run and Debug (IDEA's "Run with Coverage", "Profile"),
// contributed by features and offered by features/run: the run widget's ⋮
// menu, the gutter ▶ popup and the context menus' "More Run/Debug".

/** What an executor launches for a configuration, and what happens once it exits. */
export interface ExecutorLaunch {
  /** Launched instead of the configuration (the Run tab still shows the configuration). */
  launch: RunConfig;
  /**
   * For an Application or Spring Boot configuration: gives the command to start once the module is
   * built and the classpath and JDK are resolved. The IDE starts it itself then, not through Gradle.
   * For any other one: once its before-launch tasks have finished.
   * Throwing stops the launch with that message.
   */
  resolved?(launch: RunConfig): Promise<RunConfig>;
  /** The process exited (not called when it failed to start). */
  finished(result: { exitCode: number | null; stopped: boolean }): void;
  /**
   * The user stopped the run: called before the stop signal, which waits for it (at most
   * `BEFORE_STOP_TIMEOUT_MS`). A second Stop does not wait.
   */
  beforeStop?(runId: RunId): Promise<void>;
}

export interface RunExecutorContribution {
  /** `coverage`, `profiler`. */
  id: string;
  /** Menu label for a configuration or context, e.g. `Run 'tests' with Coverage`. */
  label(name: string): string;
  icon: string;
  /** Action that runs the selected configuration with this executor (shortcut shown in menus). */
  action: string;
  /** Lower first. */
  order?: number;
  /** Cheap check whether this executor can run `config` (the menu shows it only then). */
  supports(config: RunConfig): boolean;
  /** Plans the launch; null when it can't run (the executor has said why). */
  prepare(config: RunConfig): Promise<ExecutorLaunch | null>;
  /**
   * The launch starts under the debugger (a plugin's "Debug with …"): no Run before-launch
   * pass of its own, and `finished` / `beforeStop` are not called.
   */
  debug?: boolean;
  /** `prepare` handles a configuration on a run target itself (no container check before it). */
  checksTarget?: boolean;
}

export const useRunExecutors = create<{ executors: Map<string, RunExecutorContribution> }>(() => ({
  executors: new Map(),
}));

export function registerRunExecutor(executor: RunExecutorContribution): () => void {
  useRunExecutors.setState((s) => ({ executors: new Map(s.executors).set(executor.id, executor) }));
  return () =>
    useRunExecutors.setState((s) => {
      if (s.executors.get(executor.id) !== executor) return s;
      const executors = new Map(s.executors);
      executors.delete(executor.id);
      return { executors };
    });
}

/** Registered executors, in order. */
export function runExecutors(map = useRunExecutors.getState().executors): RunExecutorContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Run configuration types (IDEA's "Add New Configuration" list), contributed by
// features and edited by features/run. A type is declarative: its form fields
// write `RunConfig.params`, and `commandLine` turns them into what is launched.

export interface RunConfigTypeField {
  /** Key in `RunConfig.params`. */
  key: string;
  label: string;
  /**
   * `arguments` is a compact command-line field with a multiline editor.
   * `checkbox` values are `"true"` or absent. `output` is read-only text computed by
   * `value` (not stored), with a Copy button (e.g. the JDWP agent for the remote JVM).
   */
  control?: "text" | "textarea" | "arguments" | "select" | "checkbox" | "output";
  mono?: boolean;
  /** Visible lines of a `textarea` (default 4). */
  rows?: number;
  placeholder?: string;
  options?: ReadonlyArray<{ value: string; label: string; detail?: string }>;
  /**
   * A `select`'s further options, read when the form shows it and when its value changes
   * (installed JDKs, build modules); `value` is the current one. With `probeOptions`, read once
   * with `""` when the form shows it and again when the project or settings change.
   */
  loadOptions?(value: string): Promise<ReadonlyArray<{ value: string; label: string; detail?: string }>>;
  /**
   * Adds options for the chosen `value` without repeating `loadOptions` (e.g. probing an
   * interpreter path detection doesn't list). `detected` is what `loadOptions` returned.
   */
  probeOptions?(
    value: string,
    detected: ReadonlyArray<{ value: string; label: string; detail?: string }>,
  ): Promise<ReadonlyArray<{ value: string; label: string; detail?: string }>>;
  /** Values offered while typing (e.g. the scripts of detected configurations). */
  suggestions?(configs: readonly RunConfig[], params: Readonly<Record<string, string>>): string[];
  /**
   * Values offered while typing the current text, loaded asynchronously (e.g. the project's
   * classes). The form debounces queries and aborts outdated ones; results are merged with
   * `suggestions`, keeping the first occurrence of each value.
   */
  loadSuggestions?(
    query: string,
    configs: readonly RunConfig[],
    params: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
  required?: boolean;
  visible?(params: Readonly<Record<string, string>>): boolean;
  /**
   * An `output` field's text; for a `select`, the value it shows when that is worked out
   * from other params (with `set` writing them back).
   */
  value?(params: Readonly<Record<string, string>>): string;
  /** The params after choosing `value`, for a field that stands for other params (see `value`). */
  set?(value: string, params: Readonly<Record<string, string>>): Record<string, string>;
  /** Why a non-empty value is invalid, or null. */
  validate?(value: string, params: Readonly<Record<string, string>>): string | null;
  /** Shown under the control. */
  hint?: string;
  /** A text field holding a path: a button next to it picks a file or a directory (absolute path). */
  browse?: "file" | "directory" | ((params: Readonly<Record<string, string>>) => "file" | "directory");
}

export interface RunConfigFormProps {
  config: RunConfig;
  all: readonly RunConfig[];
  errors: Partial<Record<string, string>>;
  template?: boolean;
  onChange: (next: RunConfig) => void;
  onFormErrors?: (errors: Record<string, string>) => void;
}

export interface RunConfigTypeContribution {
  /** Stored as `RunConfig.kind`. */
  id: string;
  label: string;
  icon: string;
  description?: string;
  /** Parent node in "Add New Configuration" (e.g. `Docker`). */
  group?: string;
  /** Params of a new configuration (before templates apply). */
  defaults?: Readonly<Record<string, string>>;
  fields: readonly RunConfigTypeField[];
  /** Custom form component replacing the declarative `fields` (or the entire form when `customFormLayout === "full"`). */
  customForm?: ComponentType<RunConfigFormProps>;
  /** `"embedded"` keeps the Run on / Modify options / common fields; `"full"` replaces everything below Name. */
  customFormLayout?: "embedded" | "full";
  /**
   * What is launched for `params`; null when the type runs no process itself (Compound).
   * `stop`: a shell command line run on Stop before the process is signalled (`docker stop …`).
   * `setEnv`: environment variables the params set (`FLASK_APP`); `null` removes one they set before.
   */
  commandLine(params: Readonly<Record<string, string>>): {
    command: string;
    args: string[];
    cwd?: string | null;
    stop?: string | null;
    setEnv?: Readonly<Record<string, string | null>>;
  } | null;
  /** Params that reproduce a configuration made elsewhere (detection, older files); null when it doesn't fit. */
  paramsFrom?(config: RunConfig): Record<string, string> | null;
  /** The type's fields set the working directory (no separate field). */
  ownsWorkingDirectory?: boolean;
  /** The type's fields set environment variables (no separate field). */
  ownsEnvironment?: boolean;
  /** The type's form replaces the built-in Before launch tasks editor (API 1.21). */
  ownsBeforeLaunch?: boolean;
  /** Custom form may defer computing `command` until launch (`prepareLaunch`). */
  commandOptional?: boolean;
  /** Matches dynamic `kind: "plugin"` configurations owned by this type. */
  matches?(config: RunConfig): boolean;
  /** "Emulate terminal in output console" applies (default true). */
  terminal?: boolean;
  /** New configurations of the type are test runs. */
  isTest?: boolean;
  /** The type runs in-process rather than launching a command (e.g. Unity tests). */
  noProcess?: boolean;
  /** Adjusts what is launched right before it starts (e.g. the environment selecting a Docker daemon). */
  prepareLaunch?(
    config: RunConfig,
    options?: {
      mode?: "run" | "debug";
      report?: (text: string, kind?: "system" | "stderr") => void;
      /** Aborted when the user stops the run before its process starts. */
      signal?: AbortSignal;
    },
  ): Promise<RunConfig>;
  /** An explicit action that applies the edited configuration to an existing target. */
  applyConfig?: {
    label: string;
    visible?(config: RunConfig): boolean;
    run(config: RunConfig): Promise<void>;
  };
  /**
   * Called once the run's process ended with `code`. Docker uses it for what outlives the
   * command line: a detached container keeps running, so its log is shown in the Services
   * tool window instead of the finished Run console.
   */
  exited?(config: RunConfig, code: number | null): void;
  /**
   * Completes a configuration imported from another IDE's files (e.g. a server name resolved
   * to this machine's connection); `unmapped`: what it could not carry over, reported with the
   * import's ignored settings.
   */
  prepareImport?(config: RunConfig): Promise<{ config: RunConfig; unmapped?: string[] }>;
  /**
   * Only Debug applies: the configuration attaches a debugger and launches no process
   * (Remote JVM Debug, Go Remote). `commandLine` returns null.
   */
  debugOnly?: boolean;
  /** `RunConfig.debugAdapter` of a new configuration. */
  debugAdapter?: string;
}

export const PLUGIN_JAVA_DEBUG_PARAM = "__pluginJavaDebug";
export const PLUGIN_LOG_FILES_PARAM = "__pluginLogFiles";
export const PLUGIN_DEBUG_PARAM = "__pluginDebug";

export interface PluginJavaDebug {
  host: string;
  port?: number;
  timeoutMs?: number;
}

export interface PluginLogFile {
  id: string;
  title: string;
  path: string;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function parsePluginJavaDebug(config: Pick<RunConfig, "params">): PluginJavaDebug | null {
  const raw = config.params?.[PLUGIN_JAVA_DEBUG_PARAM];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PluginJavaDebug>;
    const host = typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : "127.0.0.1";
    if (!isLoopbackHost(host)) return null;
    const port =
      typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
        ? parsed.port
        : undefined;
    const timeoutMs =
      typeof parsed.timeoutMs === "number" &&
      Number.isInteger(parsed.timeoutMs) &&
      parsed.timeoutMs >= 1000 &&
      parsed.timeoutMs <= 60000
        ? parsed.timeoutMs
        : undefined;
    return { host, port, timeoutMs };
  } catch {
    return null;
  }
}

export function parsePluginLogFiles(config: Pick<RunConfig, "params">): PluginLogFile[] {
  const raw = config.params?.[PLUGIN_LOG_FILES_PARAM];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PluginLogFile[] = [];
    for (let i = 0; i < Math.min(parsed.length, 8); i++) {
      const item = parsed[i] as Partial<PluginLogFile> | null;
      if (!item || typeof item.title !== "string" || typeof item.path !== "string") continue;
      if (!item.title.trim() || !item.path.trim()) continue;
      out.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `log-${i}`,
        title: item.title,
        path: item.path,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function stripTransientPluginParams(config: RunConfig): RunConfig {
  const p = config.params;
  if (!p || !(PLUGIN_JAVA_DEBUG_PARAM in p || PLUGIN_LOG_FILES_PARAM in p || PLUGIN_DEBUG_PARAM in p)) {
    return config;
  }
  const rest = { ...p };
  delete rest[PLUGIN_JAVA_DEBUG_PARAM];
  delete rest[PLUGIN_LOG_FILES_PARAM];
  delete rest[PLUGIN_DEBUG_PARAM];
  return { ...config, params: rest };
}

export function pluginOwnerFromConfig(config: Pick<RunConfig, "id" | "kind">): string | null {
  if (config.kind.startsWith("plugin:")) {
    const rest = config.kind.slice("plugin:".length);
    const sep = rest.indexOf(":");
    return sep > 0 ? rest.slice(0, sep) : null;
  }
  if (config.kind === "plugin") {
    const rawId = config.id.startsWith("workspace:") ? config.id.split(":").slice(2).join(":") : config.id;
    if (!rawId.startsWith("plugin:")) return null;
    const rest = rawId.slice("plugin:".length);
    const sep = rest.indexOf(":");
    return sep > 0 ? rest.slice(0, sep) : null;
  }
  return null;
}

export const useRunConfigTypes = create<{ types: Map<string, RunConfigTypeContribution> }>(() => ({
  types: new Map(),
}));

export function registerRunConfigType(type: RunConfigTypeContribution): () => void {
  useRunConfigTypes.setState((s) => ({ types: new Map(s.types).set(type.id, type) }));
  return () =>
    useRunConfigTypes.setState((s) => {
      if (s.types.get(type.id) !== type) return s;
      const types = new Map(s.types);
      types.delete(type.id);
      return { types };
    });
}

/** Registered configuration types, by label. */
export function runConfigTypes(map = useRunConfigTypes.getState().types): RunConfigTypeContribution[] {
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// Run Anything (⌃⌃) providers: features offer entries for the typed text
// (run configurations, `mvn …` / `gradle …` command lines) and may take over
// running a whole command line; anything else runs as a shell command.

export interface RunAnythingItem {
  /** Optional section within the provider; the shared `recent` id merges command histories. */
  group?: { id: string; label: string };
  /** Stable within the provider. */
  key: string;
  label: string;
  detail?: string;
  icon?: string;
  /** Text put in the field when the item is completed with Tab (default: label). */
  completion?: string;
  /** Whether Enter adds the label to command history (default: true; false for actions such as opening a project). */
  addToHistory?: boolean;
  run(): void | Promise<void>;
}

/**
 * Where a terminal command line was typed: its shell's folder, `PATH` and Python environment
 * (`VIRTUAL_ENV` / `CONDA_PREFIX`), as shell integration reports them at each prompt.
 */
export interface TerminalCommandContext {
  /** Absolute. */
  cwd: string;
  env: Readonly<Record<string, string>>;
}

export interface RunAnythingProvider {
  id: string;
  /** Group heading, e.g. "Run Configurations". */
  group: string;
  /** Lower first. */
  order?: number;
  /** Matching entries for the field's text (cheap, synchronous). */
  items(query: string): RunAnythingItem[];
  /**
   * Runs `line` when it belongs to this provider (`mvn clean`); false leaves it to the next one.
   * `terminal` is given for a line typed in the terminal: it runs as the shell would run it there.
   */
  execute?(line: string, terminal?: TerminalCommandContext): boolean | Promise<boolean>;
  /**
   * Whether `execute` runs `line` as a command this provider recognizes (cheap,
   * synchronous): Markdown offers run icons for such lines in code blocks, and the
   * terminal highlights them to run with the IDE. A provider that cannot run a
   * terminal's line from its folder declines it.
   */
  accepts?(line: string, terminal?: TerminalCommandContext): boolean;
  /**
   * For providers whose entries arrive later (a plugin's answer): `listener` is called when
   * `items` would return something new, so the open popup asks again. Returns the unsubscribe.
   */
  subscribe?(listener: () => void): () => void;
}

const runAnythingProviders = new Map<string, RunAnythingProvider>();

export function registerRunAnythingProvider(p: RunAnythingProvider): () => void {
  runAnythingProviders.set(p.id, p);
  return () => {
    if (runAnythingProviders.get(p.id) === p) runAnythingProviders.delete(p.id);
  };
}

/** Registered providers in order. */
export function runAnythingProviderList(): RunAnythingProvider[] {
  return [...runAnythingProviders.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  );
}

/** Live debugger roots exposed to the run toolbar without coupling feature stores. */
export interface DebugRunSession {
  id: number;
  configId: string | null;
  /** The configuration as it was launched (for Flutter, on its device). */
  config?: RunConfig;
  name: string;
  startedAt: number;
  /** Set while the session shuts down after Stop. */
  status?: "starting" | "running" | "paused" | "stopping" | "terminated";
  paused: boolean;
  rerun: (() => void) | null;
  stop: () => void;
  resume: () => void;
  /** Selects the session in the Debug tool window and focuses it. */
  show: () => void;
}

/** Configured debugger roots retained by the debugger, including finished output. */
export interface DebugServiceSession {
  id: number;
  config: RunConfig;
  startedAt: number;
  status: "starting" | "running" | "paused" | "stopping" | "terminated";
  processId: number | null;
  /** The debuggee's HTTP port announced on its console (not the JDWP attach port), if known. */
  httpPort?: number;
  /** Its servlet context path on that port, when the console reported one. */
  httpPath?: string;
  /** Application startup phase for long-booting services (e.g. Spring Boot). */
  startupState?: StartupState;
  /** The debuggee's exit code once it has exited, if reported by the adapter. */
  exitCode?: number | null;
  /** Stopped by the user; a non-zero exit code then isn't a failure. */
  stopped?: boolean;
  rerun: (() => void) | null;
  /** Rerun without opening the Debug tool window (the Services panel debugs in place). */
  rerunInPlace?: (() => void) | null;
  stop: (options?: { stopProcess?: boolean }) => Promise<void>;
  show: () => void;
}

export const useDebugRunSessions = create<{
  sessions: DebugRunSession[];
  serviceSessions: DebugServiceSession[];
  Console: ComponentType<{ sessionId: number }> | null;
  /** The whole debugger of a session (Services shows it in place); `console` replaces its Console tab. */
  View: ComponentType<{ sessionId: number; console?: ReactNode }> | null;
}>(() => ({ sessions: [], serviceSessions: [], Console: null, View: null }));

export interface DebugExtraTab {
  id: string;
  label: string;
  render: () => ReactNode;
}

export interface DebugSessionExtension {
  consoleLabel?: string;
  consolePane?: (fallback?: ReactNode) => ReactNode;
  extraTabs: DebugExtraTab[];
}

export type DebugSessionExtensionProvider = (
  config: RunConfig,
  processId: RunId | null,
) => DebugSessionExtension | null;

export const useDebugSessionExtensions = create<{
  providers: ReadonlyMap<string, DebugSessionExtensionProvider>;
}>(() => ({ providers: new Map() }));

export function registerDebugSessionExtension(kind: string, provider: DebugSessionExtensionProvider): () => void {
  useDebugSessionExtensions.setState((s) => {
    const providers = new Map(s.providers);
    providers.set(kind, provider);
    return { providers };
  });
  return () => {
    useDebugSessionExtensions.setState((s) => {
      if (s.providers.get(kind) !== provider) return s;
      const providers = new Map(s.providers);
      providers.delete(kind);
      return { providers };
    });
  };
}

/** Optional plugin test parser; the Run feature keeps the existing test tree. */
type PluginTestParser = (config: string, chunk: string) => Promise<import("@/bindings").PluginTestEvent[] | null>;
let pluginTestParser: PluginTestParser | null = null;
export function providePluginTestParser(parser: PluginTestParser): () => void {
  pluginTestParser = parser;
  return () => {
    if (pluginTestParser === parser) pluginTestParser = null;
  };
}
export function parsePluginTests(config: string, chunk: string) {
  return pluginTestParser?.(config, chunk) ?? Promise.resolve(null);
}

/** Optional selection support owned by the same host as the plugin test parser. */
type PluginTestSelector = (config: string, tests: string[][]) => Promise<string[] | null>;
let pluginTestSelector: PluginTestSelector | null = null;
export function providePluginTestSelector(selector: PluginTestSelector): () => void {
  pluginTestSelector = selector;
  return () => {
    if (pluginTestSelector === selector) pluginTestSelector = null;
  };
}
export function selectPluginTests(config: string, tests: string[][]) {
  return pluginTestSelector?.(config, tests) ?? Promise.resolve(null);
}

export interface BuildCompletedEvent {
  kind: "compileFile" | BuildKind;
  file: string | null;
  system: string;
  userInitiated: boolean;
  /** Where the IDE's Java build of these modules keeps its classes; empty when Maven or Gradle built. */
  outputDirs?: string[];
}

const buildCompletedListeners = new Set<(event: BuildCompletedEvent) => void>();

/** Subscribes to successful Build / Rebuild / Recompile completions across workbench features. */
export function onBuildCompleted(listener: (event: BuildCompletedEvent) => void): () => void {
  buildCompletedListeners.add(listener);
  return () => {
    buildCompletedListeners.delete(listener);
  };
}

/** Publishes a successful build completion to listeners (debugger HotSwap, server deployment sync…). */
export function notifyBuildCompleted(event: BuildCompletedEvent): void {
  notifyEach(buildCompletedListeners, (listener) => listener(event), "build completed");
}

/** The moment before or after a Build, Rebuild or Build Artifacts. */
export interface BuildStep {
  when: "before" | "after";
  kind: BuildKind;
  /** The file or folder whose module is built; `null` for the whole project. */
  file: string | null;
  /** Aborted when the build is cancelled. */
  signal: AbortSignal;
  onProgress: (message: string) => void;
}

/** Resolves with false to cancel the build; rejects to fail it. */
type BuildStepRunner = (step: BuildStep) => Promise<boolean>;
let buildStepRunner: BuildStepRunner | null = null;

/** Lets the build tools run goals before a build and after a successful one. */
export function registerBuildStepRunner(runner: BuildStepRunner): () => void {
  buildStepRunner = runner;
  return () => {
    if (buildStepRunner === runner) buildStepRunner = null;
  };
}

/** Undefined when nothing runs around builds. */
export function runBuildStep(step: BuildStep): Promise<boolean> | undefined {
  return buildStepRunner?.(step);
}

/** What a JVM the debugger attached to runs, for HotSwap: its launch can't tell. */
export interface AttachedModule {
  /** Its module's folder (absolute); `null` for the whole project. */
  module: string | null;
  /** It can run any module of the build in that folder. */
  nested?: boolean;
  /** It runs the module's tests. */
  test: boolean;
  /** Gradle started it: Gradle builds the module, even one that has a POM too. */
  gradle?: boolean;
}

type LaunchBuildFollowerFactory = (
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
) => JavaBuildFollower;

let launchBuildFollower: LaunchBuildFollowerFactory | null = null;

/** The build feature's follower of a launch's build (status bar, Build window, console report). */
export function registerLaunchBuildFollower(factory: LaunchBuildFollowerFactory): () => void {
  launchBuildFollower = factory;
  return () => {
    if (launchBuildFollower === factory) launchBuildFollower = null;
  };
}

export function followLaunchBuild(
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
): JavaBuildFollower {
  return (
    launchBuildFollower?.(request, title, report) ?? {
      onEvent() {},
      finish() {},
    }
  );
}
