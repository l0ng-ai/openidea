/**
 * Build › Build Project state: one build at a time, run by the backend
 * (`build_run`) with its output streamed into the Build tool window, progress
 * as a cancellable background task and a notification when it finishes.
 * Compiler messages reach the Problems view and editors as `build`
 * diagnostics, published (and cleared on the next build) by the backend.
 *
 * Build tool window open/focus follows Settings › Compiler (`build.openToolWindow` /
 * `build.focusToolWindow`). Before-launch builds pass `activate: false` and stay
 * hidden until a failure. A failed build also selects the first error and opens it.
 */
import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import { executeAction } from "@/platform/actions";
import { goSdkRecovery } from "@/platform/buildToolRecovery";
import { getContext, setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  IpcError,
  isCancelled,
  nextRequestId,
  type BuildEvent,
  type BuildKind,
  type BuildMessage,
  type BuildResult,
  type BuildSystem,
  type DotnetCommand,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { workflowSettings, type BuildToolWindowWhen } from "@/platform/workflowSettings";
import {
  maybeEditorService,
  notifications,
  notifyBuildCompleted,
  runBuildStep,
  toolWindowService,
  type BuildStep,
} from "@/workbench/contributions";
import { confirmEngineChanges } from "./engineChanges";
import { cancelTask, removeTask, upsertTask, useTasks } from "@/workbench/tasks";
import {
  appendConsoleLines,
  finishSummary,
  firstError,
  linesFromOutputText,
  messageFiles,
  type BuildStatus,
  type ConsoleLine,
} from "./model";

function whenMatches(when: BuildToolWindowWhen, reason: "start" | "error"): boolean {
  return when === "always" || (when === "onError" && reason === "error");
}

/**
 * Opens/focuses Build according to settings. `requested` is the caller's
 * `activate` flag: false keeps before-launch builds hidden at start.
 */
function showBuildWindow(reason: "start" | "error", requested: boolean) {
  // A build's output replaces the Sync tab, as in IDEA.
  useBuildTab.setState({ tab: "build" });
  if (reason === "start" && !requested) return;
  const { openToolWindow, focusToolWindow } = workflowSettings().build;
  if (!whenMatches(openToolWindow, reason)) return;
  try {
    toolWindowService().show("build", whenMatches(focusToolWindow, reason));
  } catch {
    // No workbench (tests / settings window).
  }
}

/** The Build tool window's tab: the last build, or the last Gradle sync. */
export const useBuildTab = create<{ tab: "build" | "sync" }>(() => ({ tab: "build" }));

export const BUILD_TASK_ID = "build:compile";
export const BUILD_RUNNING = "build.running";
/** Outcome of the last build (`success` | `failed` | `cancelled`), e.g. for Run's "Build" before launch task. */
export const BUILD_LAST_STATUS = "build.lastStatus";

/** How builds reach the backend; replaced in tests. */
export interface BuildBackend {
  run(
    kind: BuildKind,
    file: string | null,
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
    cmake: string | null,
    allowEngineChanges: boolean,
  ): Promise<BuildResult>;
  compileFile(
    file: string,
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  dotnetFormat(
    file: string,
    verify: boolean,
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  dotnetPublish(
    file: string,
    options: string[],
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  dotnetEf(
    file: string,
    startup: string,
    framework: string,
    args: string[],
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  dotnetT4(file: string, request: RequestId, clear: string[], onEvent: (e: BuildEvent) => void): Promise<BuildResult>;
  dotnetCommand(
    file: string,
    command: DotnetCommand,
    options: string[],
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  unrealClean(
    dir: string,
    allowEngineChanges: boolean,
    request: RequestId,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ): Promise<BuildResult>;
  cancel(request: RequestId): void;
}

const tauriBackend: BuildBackend = {
  run(kind, file, request, clear, onEvent, cmake, allowEngineChanges) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildRun(kind, file, cmake, allowEngineChanges, request, clear, channel));
  },
  compileFile(file, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildCompileFile(file, request, clear, channel));
  },
  dotnetFormat(file, verify, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildDotnetFormat(file, verify, request, clear, channel));
  },
  dotnetPublish(file, options, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildDotnetPublish(file, options, request, clear, channel));
  },
  dotnetEf(file, startup, framework, args, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildDotnetEf(file, startup, framework, args, request, clear, channel));
  },
  dotnetT4(file, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildDotnetT4(file, request, clear, channel));
  },
  dotnetCommand(file, command, options, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildDotnetCommand(file, command, options, request, clear, channel));
  },
  unrealClean(dir, allowEngineChanges, request, clear, onEvent) {
    const channel = new Channel<BuildEvent>();
    channel.onmessage = onEvent;
    return call(commands.buildUnrealClean(dir, allowEngineChanges, request, clear, channel));
  },
  cancel(request) {
    void commands.cancelRequest(request);
  },
};

let backend: BuildBackend = tauriBackend;

export function setBuildBackend(b: BuildBackend | null) {
  backend = b ?? tauriBackend;
}

export interface BuildState {
  request: RequestId | null;
  kind: BuildKind | null;
  /** Module file or folder of a Build Module, `null` for the project. */
  file: string | null;
  /** CMake build configuration ID when building a CMake target. */
  cmake: string | null;
  /** Set when the window shows `dotnet format` of `file`: whether it only verifies. */
  formatVerify: boolean | null;
  /** Set when the window shows `dotnet publish` of `file`: what followed the project, for Rerun. */
  publishOptions: string[] | null;
  /** Set when the window shows `dotnet build` / `clean` / `restore` of `file`, for Rerun. */
  dotnetCommand: { command: DotnetCommand; options: string[] } | null;
  /** The EF Core action a rerun invokes again, so it asks again before changing anything. */
  rerunAction: string | null;
  title: string;
  system: BuildSystem | null;
  status: BuildStatus | null;
  message: string | null;
  durationMs: number | null;
  messages: BuildMessage[];
  lines: ConsoleLine[];
  /** Lines dropped from the front by `MAX_CONSOLE_LINES`. */
  dropped: number;
  /** Files with diagnostics from the last build. */
  files: string[];
  /** Key of the selected tree node (a message node shows its detail beside the tree). */
  selected: string | null;
  /** Directory of the running step (console lines after it resolve paths against it). */
  stepCwd: string | null;
}

const INITIAL: BuildState = {
  request: null,
  kind: null,
  file: null,
  cmake: null,
  formatVerify: null,
  publishOptions: null,
  dotnetCommand: null,
  rerunAction: null,
  title: "",
  system: null,
  status: null,
  message: null,
  durationMs: null,
  messages: [],
  lines: [],
  dropped: 0,
  files: [],
  selected: null,
  stepCwd: null,
};

export const useBuildRun = create<BuildState>(() => INITIAL);

const TITLES: Record<BuildKind, string> = { build: "Build", rebuild: "Rebuild", artifacts: "Build Artifacts" };

/** Appends console output, counting the lines the cap drops from the front. */
function withOutput(s: BuildState, text: string, kind: ConsoleLine["kind"], cwd?: string) {
  const toAdd = linesFromOutputText(text, kind, cwd);
  const lines = appendConsoleLines(s.lines, toAdd);
  return { lines, dropped: s.dropped + s.lines.length + toAdd.length - lines.length };
}

/** Whether a queued event is applied during a flush (build may finish before output drains). */
type BuildEventFilter = (e: BuildEvent) => boolean;

/**
 * Applies a queued batch in one pass: console lines from every `output`/`step` are appended
 * once; every `message` is concatenated once; `started`/`progress` and `stepCwd` stay sequential.
 */
export function applyBuildEvents(
  s: BuildState,
  events: readonly BuildEvent[],
  accept: BuildEventFilter = () => true,
): BuildState {
  let state = s;
  const pendingLines: ConsoleLine[] = [];
  const pendingMessages: BuildMessage[] = [];

  for (const e of events) {
    if (!accept(e)) continue;
    switch (e.kind) {
      case "started":
        state = { ...state, title: e.title, system: e.system, stepCwd: null };
        break;
      case "step":
        state = { ...state, stepCwd: e.cwd };
        for (const line of linesFromOutputText(`${e.command}\n`, "system", e.cwd)) pendingLines.push(line);
        break;
      case "output":
        // One push per line: a large chunk spread as arguments exceeds WebKit's argument limit.
        for (const line of linesFromOutputText(e.text, e.stderr ? "err" : "out", state.stepCwd ?? undefined))
          pendingLines.push(line);
        break;
      case "message":
        pendingMessages.push(e.message);
        break;
      case "progress":
        state = { ...state, message: e.message };
        break;
    }
  }
  if (pendingLines.length) {
    const beforeLen = state.lines.length;
    const lines = appendConsoleLines(state.lines, pendingLines);
    state = { ...state, lines, dropped: state.dropped + beforeLen + pendingLines.length - lines.length };
  }
  if (pendingMessages.length) state = { ...state, messages: state.messages.concat(pendingMessages) };
  return state;
}

/** Applies one streamed event (pure; batched by the caller). */
export function applyBuildEvent(s: BuildState, e: BuildEvent): Partial<BuildState> {
  switch (e.kind) {
    case "started":
      return { title: e.title, system: e.system, stepCwd: null };
    case "step":
      return { stepCwd: e.cwd, ...withOutput(s, `${e.command}\n`, "system", e.cwd) };
    case "output":
      return withOutput(s, e.text, e.stderr ? "err" : "out", s.stepCwd ?? undefined);
    case "message":
      return { messages: [...s.messages, e.message] };
    case "progress":
      return { message: e.message };
  }
}

export function isBuilding(): boolean {
  return useBuildRun.getState().status === "running";
}

/**
 * Builds the project (`file` null) or the module containing `file`. Saves all
 * documents first; a second build while one runs is ignored (IDEA disables the actions).
 */
export async function startBuild(
  kind: BuildKind,
  file: string | null = null,
  activate = true,
  cmake: string | null = null,
  initialTitle: string | null = null,
  allowEngineChanges = false,
): Promise<BuildResult | null> {
  if (isBuilding() || !useProject.getState().project) return null;
  const request = nextRequestId();
  const taskTitle = initialTitle?.trim() || TITLES[kind];
  const preparing = tx("Preparing build…");
  const steps = new AbortController();
  const cancel = () => {
    steps.abort();
    backend.cancel(request);
  };
  const previous = useBuildRun.getState().files;
  useBuildRun.setState({
    ...INITIAL,
    request,
    kind,
    file,
    cmake,
    title: taskTitle,
    status: "running",
    message: preparing,
    files: previous,
  });
  setContext(BUILD_LAST_STATUS, null);
  setContext(BUILD_RUNNING, true);
  showBuildWindow("start", activate);
  upsertTask({ id: BUILD_TASK_ID, title: taskTitle, message: preparing, fraction: null, done: false, cancel });
  const result = await executeBuild(
    request,
    taskTitle,
    { kind, file, userInitiated: activate },
    (files, onEvent) => backend.run(kind, file, request, files, onEvent, cmake, allowEngineChanges),
    cancel,
    // A CMake target is not a build of the project.
    cmake === null
      ? (when, onProgress) => runBuildStep({ when, kind, file, signal: steps.signal, onProgress })
      : undefined,
  );
  if (!result?.engineChanges || !(await confirmEngineChanges(result.engineChanges, kind))) return result;
  return startBuild(kind, file, activate, cmake, initialTitle, true);
}

/**
 * Compiles one file without building its module. Saves all documents first; a
 * second build while one runs is ignored (IDEA disables the actions).
 */
export async function startCompileFile(file: string, activate = true): Promise<BuildResult | null> {
  if (isBuilding() || !useProject.getState().project) return null;
  const request = nextRequestId();
  const taskTitle = "Compile File";
  const cancel = () => backend.cancel(request);
  const previous = useBuildRun.getState().files;
  useBuildRun.setState({ ...INITIAL, request, kind: null, file, title: taskTitle, status: "running", files: previous });
  setContext(BUILD_LAST_STATUS, null);
  setContext(BUILD_RUNNING, true);
  showBuildWindow("start", activate);
  upsertTask({ id: BUILD_TASK_ID, title: taskTitle, message: null, fraction: null, done: false, cancel });
  return executeBuild(
    request,
    taskTitle,
    { kind: "compileFile", file, userInitiated: activate },
    (files, onEvent) => backend.compileFile(file, request, files, onEvent),
    cancel,
  );
}

/** A command on one solution, project file or folder, shown as a build. */
async function startCommandTask(
  kind: CommandTask,
  taskTitle: string,
  file: string,
  state: Pick<Partial<BuildState>, "formatVerify" | "publishOptions" | "dotnetCommand" | "rerunAction">,
  invoke: (request: RequestId, previous: string[], onEvent: (e: BuildEvent) => void) => Promise<BuildResult>,
): Promise<BuildResult | null> {
  if (isBuilding() || !useProject.getState().project) return null;
  const request = nextRequestId();
  const cancel = () => backend.cancel(request);
  const previous = useBuildRun.getState().files;
  useBuildRun.setState({ ...INITIAL, request, file, ...state, title: taskTitle, status: "running", files: previous });
  setContext(BUILD_LAST_STATUS, null);
  setContext(BUILD_RUNNING, true);
  showBuildWindow("start", true);
  upsertTask({ id: BUILD_TASK_ID, title: taskTitle, message: null, fraction: null, done: false, cancel });
  return executeBuild(
    request,
    taskTitle,
    { kind, file, userInitiated: true },
    (files, onEvent) => invoke(request, files, onEvent),
    cancel,
  );
}

/** Run dotnet format on a solution or project. */
export function startDotnetFormat(file: string, verify: boolean): Promise<BuildResult | null> {
  return startCommandTask("dotnetFormat", "dotnet format", file, { formatVerify: verify }, (request, files, onEvent) =>
    backend.dotnetFormat(file, verify, request, files, onEvent),
  );
}

/** Run dotnet publish on a project. */
export function startDotnetPublish(file: string, options: string[]): Promise<BuildResult | null> {
  return startCommandTask(
    "dotnetPublish",
    "dotnet publish",
    file,
    { publishOptions: options },
    (request, files, onEvent) => backend.dotnetPublish(file, options, request, files, onEvent),
  );
}

/** Build `startup`, then run `dotnet ef <args>` on the migrations project `file`. */
export function startDotnetEf(
  file: string,
  startup: string,
  framework: string,
  args: string[],
  rerun: string,
): Promise<BuildResult | null> {
  return startCommandTask("dotnetEf", "dotnet ef", file, { rerunAction: rerun }, (request, files, onEvent) =>
    backend.dotnetEf(file, startup, framework, args, request, files, onEvent),
  );
}

/** Render the T4 template `file` with `t4`; `rerun` is the action the Build window's rerun button runs. */
export function startDotnetT4(file: string, rerun: string): Promise<BuildResult | null> {
  return startCommandTask("dotnetT4", "t4", file, { rerunAction: rerun }, (request, files, onEvent) =>
    backend.dotnetT4(file, request, files, onEvent),
  );
}

/** Run dotnet build, clean or restore on a solution or project. */
export function startDotnetCommand(
  file: string,
  command: DotnetCommand,
  options: string[],
): Promise<BuildResult | null> {
  return startCommandTask(
    command === "build" ? "dotnetBuild" : command === "clean" ? "dotnetClean" : "dotnetRestore",
    `dotnet ${command}`,
    file,
    { dotnetCommand: { command, options } },
    (request, files, onEvent) => backend.dotnetCommand(file, command, options, request, files, onEvent),
  );
}

/** Clean the Unreal Engine project in `dir`. */
export async function startUnrealClean(dir: string, allowEngineChanges = false): Promise<BuildResult | null> {
  const result = await startCommandTask(
    "unrealClean",
    "Clean",
    dir,
    { rerunAction: "build.cleanProject" },
    (request, files, onEvent) => backend.unrealClean(dir, allowEngineChanges, request, files, onEvent),
  );
  if (!result?.engineChanges || !(await confirmEngineChanges(result.engineChanges, "clean"))) return result;
  return startUnrealClean(dir, true);
}

/** Notification titles of the command tasks; `null` reports errors and warnings like a build. */
const TASK_SUMMARIES = {
  dotnetFormat: ["dotnet format completed", "dotnet format failed"],
  dotnetPublish: ["dotnet publish completed", "dotnet publish failed"],
  dotnetBuild: null,
  dotnetClean: ["dotnet clean completed", "dotnet clean failed"],
  dotnetRestore: ["dotnet restore completed", "dotnet restore failed"],
  dotnetEf: ["dotnet ef completed", "dotnet ef failed"],
  dotnetT4: ["t4 completed", "t4 failed"],
  unrealClean: ["Clean completed", "Clean failed"],
} as const;
type CommandTask = keyof typeof TASK_SUMMARIES;
const isCommandTask = (kind: string): kind is CommandTask => kind in TASK_SUMMARIES;

/** The latest build: its channel may still deliver output after its result (see `executeBuild`). */
let currentBuild: RequestId | null = null;

/** Streams one backend build into the Build tool window until it finishes. */
async function executeBuild(
  request: RequestId,
  taskTitle: string,
  meta: { kind: "compileFile" | CommandTask | BuildKind; file: string | null; userInitiated: boolean },
  invoke: (previous: string[], onEvent: (e: BuildEvent) => void) => Promise<BuildResult>,
  cancel: () => void,
  runStep?: (when: BuildStep["when"], onProgress: BuildStep["onProgress"]) => Promise<boolean> | undefined,
): Promise<BuildResult | null> {
  const ownsBuild = () => useBuildRun.getState().request === request;
  currentBuild = request;
  // Tauri delivers a channel message over 8 KiB through an async fetch and holds the later ones back
  // to keep their order, so output can still arrive after the command's result. It belongs to this
  // build until another build (or a launch build) takes the window; messages and progress are complete
  // in the result by then.
  const accepts = () => currentBuild === request;
  let finished = false;
  await maybeEditorService()
    ?.saveAll()
    .catch(() => undefined);
  if (!ownsBuild()) return null;

  let queue: BuildEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const events = queue;
    queue = [];
    if (!accepts() || !events.length) return;
    const s = applyBuildEvents(
      useBuildRun.getState(),
      events,
      (e) => !finished || e.kind === "output" || e.kind === "step",
    );
    useBuildRun.setState(s);
    if (!finished && s.message)
      upsertTask({ id: BUILD_TASK_ID, title: taskTitle, message: s.message, fraction: null, done: false, cancel });
  };
  const onEvent = (e: BuildEvent) => {
    if (!accepts()) return;
    queue.push(e);
    timer ??= setTimeout(flush, 16);
  };

  const step = (when: BuildStep["when"]) =>
    runStep?.(when, (message) => onEvent({ kind: "progress", message, fraction: null }))?.then((ok) => {
      if (!ok) throw new IpcError({ kind: "cancelled", message: "Build cancelled" });
    });

  let result: BuildResult | null = null;
  // Files that still have diagnostics if a step ends the build: the next build clears them.
  let diagnosed = useBuildRun.getState().files;
  try {
    const before = step("before");
    if (before) {
      await before;
      if (!ownsBuild()) return null;
    }
    const clear = diagnosed;
    diagnosed = [];
    const built = await invoke(clear, onEvent);
    if (!ownsBuild()) return null;
    if (built.success) {
      diagnosed = messageFiles(built.messages);
      await step("after");
      if (!ownsBuild()) return null;
    }
    result = built;
    flush();
    finished = true;
    // It waits for the user's answer: not a failure.
    const stopped = !!result.engineChanges;
    const status: BuildStatus = result.success ? "success" : stopped ? "cancelled" : "failed";
    useBuildRun.setState({
      status,
      title: result.title,
      system: result.system,
      messages: result.messages,
      durationMs: result.durationMs,
      files: messageFiles(result.messages),
      message: null,
    });
    if (stopped) return result;
    const fixed = isCommandTask(meta.kind) ? TASK_SUMMARIES[meta.kind] : null;
    const summary = fixed ? fixed[result.success ? 0 : 1] : finishSummary(result);
    const offerOutput =
      !result.success || result.warnings > 0 || (meta.userInitiated && !getContext()["toolWindow.build.visible"]);
    notifications().notify({
      group: "run",
      level: result.success ? (result.warnings ? "warning" : "info") : "error",
      title: summary,
      key: "build-finished",
      sticky: false,
      // The result of a build the user started: nothing to turn off. A muted one stays muted.
      suppressGroupAction: !meta.userInitiated,
      actions: offerOutput ? [{ label: "Show Build", run: () => toolWindowService().show("build", true) }] : undefined,
    });
    if (result.success) {
      // The .NET tool window's other commands leave nothing for listeners (HotSwap, deployment,
      // the Unit Tests window) to pick up; its Build does.
      if (!isCommandTask(meta.kind) || meta.kind === "dotnetBuild")
        notifyBuildCompleted({
          kind: meta.kind === "dotnetBuild" ? "build" : meta.kind,
          file: meta.file,
          system: result.system,
          userInitiated: meta.userInitiated,
          outputDirs: result.outputDirs,
        });
    } else {
      showFailure();
    }
  } catch (e) {
    if (!ownsBuild()) return null;
    flush();
    finished = true;
    if (isCancelled(e)) {
      useBuildRun.setState({ status: "cancelled", files: diagnosed, message: null });
    } else {
      const recovery = goSdkRecovery(e);
      const text = recovery?.body ?? (e instanceof Error ? e.message : String(e));
      useBuildRun.setState((s) => ({
        status: "failed",
        files: diagnosed,
        message: null,
        ...withOutput(s, `${text}\n`, "err"),
        messages: [...s.messages, { severity: "error", text, path: null, range: null, code: null }],
      }));
      notifications().notify({
        group: "run",
        level: "error",
        title: "Build failed",
        body: text,
        actions: recovery?.actions,
        key: "build-finished",
      });
      showFailure();
    }
  } finally {
    clearTimeout(timer);
    if (ownsBuild()) {
      useBuildRun.setState({ request: null });
      setContext(
        BUILD_LAST_STATUS,
        result?.success ? "success" : useBuildRun.getState().status === "cancelled" ? "cancelled" : "failed",
      );
      setContext(BUILD_RUNNING, false);
      upsertTask({ id: BUILD_TASK_ID, title: taskTitle, message: null, fraction: 1, done: true });
    }
  }
  return result;
}

/** Follows the build of a Run / Debug launch: see {@link followLaunchBuild}. */
export interface LaunchBuildFollower {
  onEvent(e: BuildEvent): void;
  /** The launch's build is over (the launch itself may still fail later). */
  finish(status: BuildStatus): void;
}

/**
 * Follows the before-launch build of a Java launch (`javaResolveLaunch`), as IDEA shows it:
 * progress (the phase, the Maven module being built) as a cancellable status bar task, the
 * commands it runs in the launch's console (`report`), and, when no other build is running,
 * its whole output in the Build tool window, which opens per Settings › Compiler like any
 * before-launch build. Cancelling cancels `request`, which stops the build and the launch.
 */
export function followLaunchBuild(
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
): LaunchBuildFollower {
  const taskId = `launch-build:${request}`;
  const cancel = () => backend.cancel(request);
  let owned = false;
  let done = false;
  const ownsBuild = () => owned && useBuildRun.getState().request === request;
  let queue: BuildEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const events = queue;
    queue = [];
    if (!ownsBuild() || !events.length) return;
    useBuildRun.setState(applyBuildEvents(useBuildRun.getState(), events));
  };
  const take = () => {
    if (owned || isBuilding()) return;
    owned = true;
    currentBuild = null;
    const previous = useBuildRun.getState().files;
    useBuildRun.setState({ ...INITIAL, request, kind: "build", title, status: "running", files: previous });
    setContext(BUILD_LAST_STATUS, null);
    setContext(BUILD_RUNNING, true);
    showBuildWindow("start", false);
  };
  return {
    onEvent(e) {
      if (done) return;
      if (e.kind === "progress")
        upsertTask({ id: taskId, title, message: e.message, fraction: e.fraction, done: false, cancel });
      if (e.kind === "started") take();
      if (e.kind === "step") report?.(`${e.command}\n`, "system");
      if (!ownsBuild()) return;
      queue.push(e);
      timer ??= setTimeout(flush, 16);
    },
    finish(status) {
      if (done) return;
      done = true;
      upsertTask({ id: taskId, title, message: null, fraction: 1, done: true });
      if (!ownsBuild()) return;
      flush();
      const { messages } = useBuildRun.getState();
      useBuildRun.setState({ status, request: null, message: null });
      setContext(BUILD_LAST_STATUS, status);
      setContext(BUILD_RUNNING, false);
      if (status === "failed" && messages.length) showFailure();
    },
  };
}

/** Opens the source of a build message; `focus` moves focus to the editor (otherwise a preview). */
export function navigateToMessage(m: BuildMessage, focus: boolean) {
  if (!m.path) return;
  const start = m.range?.start;
  void maybeEditorService()
    ?.openFile(m.path, { selection: start ? { line: start.line, col: start.col } : undefined, focus, preview: !focus })
    .catch(() => undefined);
}

export function selectBuildNode(key: string | null) {
  if (useBuildRun.getState().selected !== key) useBuildRun.setState({ selected: key });
}

/**
 * A failed build may open/focus the tool window (per settings), then selects
 * the first error and navigates to it, as IDEA does by default.
 */
function showFailure() {
  showBuildWindow("error", true);
  const first = firstError(useBuildRun.getState().messages);
  if (!first) return;
  selectBuildNode(first.key);
  navigateToMessage(first.message, true);
}

export function stopBuild() {
  const { request } = useBuildRun.getState();
  if (request == null) return;
  // Through the task, so its progress says "Cancelling…" until the build has stopped.
  if (useTasks.getState().tasks.some((t) => t.id === BUILD_TASK_ID && t.cancel)) cancelTask(BUILD_TASK_ID);
  else backend.cancel(request);
}

/** Runs the last build again (the tool window's rerun button). */
export function rerunBuild() {
  const { kind, file, cmake, formatVerify, publishOptions, dotnetCommand, rerunAction } = useBuildRun.getState();
  if (rerunAction && file) {
    void executeAction(rerunAction, file);
    return Promise.resolve(null);
  }
  if (formatVerify !== null && file) return startDotnetFormat(file, formatVerify);
  if (publishOptions && file) return startDotnetPublish(file, publishOptions);
  if (dotnetCommand && file) return startDotnetCommand(file, dotnetCommand.command, dotnetCommand.options);
  if (!kind) return file ? startCompileFile(file) : startBuild("build", null);
  return startBuild(kind, file, true, cmake);
}

export function resetBuildRun() {
  currentBuild = null;
  stopBuild();
  removeTask(BUILD_TASK_ID);
  setContext(BUILD_RUNNING, false);
  setContext(BUILD_LAST_STATUS, null);
  useBuildRun.setState(INITIAL);
}
