/**
 * Runs Python virtual environment creation (`sdk_python_create_venv`) in the background:
 * progress and Cancel live in the status bar's Background Tasks, completion registers
 * the environment and selects it for the project, and failures surface a notification
 * with the command output (#13486).
 */
import type { Sdk } from "@/bindings";
import { executeAction, getAction } from "@/platform/actions";
import { call, commands, isCancelled, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { removeTask, upsertTask } from "@/workbench/tasks";
import { deepEqual, type ValidSettings } from "../model/schema";
import { stageKey, useSettingsDialog, type Scope } from "../model/staging";
import { forwardActionToParent, notifySettingsPythonVenvCreated, settingsWindowParent } from "../window/bridge";
import { createVenv, rememberSdk, terminalLine, type VenvTool } from "./api";
import { tildify } from "./components";
import { interpreterPathKey, sameInterpreterPath } from "./interpreters";

export const CREATE_VENV_ACTION = "python.createVenv";
export const CREATE_VENV_TASK_TITLE = "Creating environment";

const VENV_TOOLS: ReadonlySet<string> = new Set(["venv", "uv", "poetry", "conda", "pipenv", "hatch"]);
const MAX_OUTPUT_LINES = 30;
const FAILURE_OUTPUT_LINES = 20;

export interface CreateVenvArgs {
  tool: VenvTool;
  base: string;
  location: string;
  installPackages: boolean;
  inheritPackages: boolean;
  root: string;
  /** Settings layer to assign the newly created environment to (`"project"`, `"global"`, or `null`). */
  assignScope: Scope | null;
}

export interface PersistOutcome {
  savedGlobalList: boolean;
  savedInterpreterScope: Scope | null;
  /** Authoritative flag indicating whether the open project's effective interpreter became `sdk.path`. */
  updatedProjectInterpreter: boolean;
  error?: string;
}

export function isCreateVenvArgs(value: unknown): value is CreateVenvArgs {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.tool === "string" &&
    VENV_TOOLS.has(v.tool) &&
    typeof v.base === "string" &&
    v.base.length > 0 &&
    typeof v.location === "string" &&
    v.location.length > 0 &&
    typeof v.installPackages === "boolean" &&
    typeof v.inheritPackages === "boolean" &&
    typeof v.root === "string" &&
    v.root.length > 0 &&
    (v.assignScope === "project" || v.assignScope === "global" || v.assignScope === null)
  );
}

function containsLineSlice(haystack: readonly string[], needle: readonly string[]): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    let matches = true;
    for (let i = 0; i < needle.length; i++) {
      if (haystack[start + i] !== needle[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

/**
 * Formats an environment-creation error alongside the captured terminal output tail,
 * avoiding duplicate lines when `ide_sdk::exec::stream` or `conda_error` already embedded
 * output lines in `error`.
 */
export function formatVenvFailure(error: unknown, output: readonly string[]): string {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  const tail = output.slice(-FAILURE_OUTPUT_LINES);
  if (!tail.length) return message;
  const tailText = tail.join("\n");
  if (!message) return tailText;
  const messageLines = message.split("\n");
  const [firstLine = "", ...restLines] = messageLines;
  const cleanedRest = restLines.map((line) => terminalLine(line)).filter((line): line is string => line !== null);
  if (
    cleanedRest.length > 0 &&
    cleanedRest.length <= tail.length &&
    tail.slice(-cleanedRest.length).join("\n") === cleanedRest.join("\n")
  ) {
    return `${firstLine}\n${tailText}`;
  }
  const cleanedMessageLines = messageLines
    .map((line) => terminalLine(line))
    .filter((line): line is string => line !== null);
  if (containsLineSlice(tail, cleanedMessageLines)) {
    return message;
  }
  if (message.includes(tailText)) return message;
  return `${message}\n\n${tailText}`;
}

function initialTaskMessage(args: CreateVenvArgs): string {
  if (args.tool === "conda") return args.location;
  if (args.tool === "hatch")
    return args.location.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? args.location;
  if (args.tool === "poetry" || args.tool === "pipenv") return tildify(args.root);
  return tildify(args.location);
}

function mergePythonList(
  interpreters: readonly string[],
  hidden: readonly string[],
  path: string,
): { interpreters: string[]; hidden: string[] } {
  const same = (candidate: string) => sameInterpreterPath(candidate, path, null);
  return {
    interpreters: [...interpreters.filter((candidate) => !same(candidate)), path],
    hidden: hidden.filter((candidate) => !same(candidate)),
  };
}

function withPythonSettings(
  settings: ValidSettings,
  path: string,
  updateList: boolean,
  assignInterpreter: boolean,
): ValidSettings {
  if (!updateList && !assignInterpreter) return settings;
  const merged = updateList
    ? mergePythonList(settings.languages.python.interpreters, settings.languages.python.hiddenInterpreters, path)
    : null;
  return {
    ...settings,
    languages: {
      ...settings.languages,
      python: {
        ...settings.languages.python,
        ...(merged ? { interpreters: merged.interpreters, hiddenInterpreters: merged.hidden } : {}),
        ...(assignInterpreter ? { interpreter: path } : {}),
      },
    },
  };
}

/**
 * Updates this window's SDK cache and open Settings dialog bases for the layers that
 * persisted, keeping any unrelated staged edits intact while clearing now-matching staged entries.
 */
export function applyCreatedInterpreterToSettingsDialog(
  sdk: Sdk,
  root: string,
  outcome: Pick<PersistOutcome, "savedGlobalList" | "savedInterpreterScope" | "updatedProjectInterpreter">,
): void {
  rememberSdk("python", sdk);
  const { savedGlobalList, savedInterpreterScope, updatedProjectInterpreter } = outcome;
  if (!savedGlobalList && !savedInterpreterScope) return;
  const projectMatches = useProject.getState().project?.root === root;
  useSettingsDialog.setState((s) => {
    const assignProjectBase = updatedProjectInterpreter && projectMatches;
    const assignGlobalBase = savedInterpreterScope === "global";
    const nextBase = withPythonSettings(s.base, sdk.path, savedGlobalList, assignProjectBase);
    const nextGlobalBase = withPythonSettings(s.globalBase, sdk.path, savedGlobalList, assignGlobalBase);
    const staged = { ...s.staged };
    const projectHas =
      savedInterpreterScope === "project" && projectMatches
        ? { ...s.projectHas, "languages.python.interpreter": true }
        : s.projectHas;
    const interpretersKey = stageKey("global", "languages.python.interpreters");
    const hiddenKey = stageKey("global", "languages.python.hiddenInterpreters");
    const same = (candidate: string) => sameInterpreterPath(candidate, sdk.path, null);
    if (savedGlobalList) {
      const stagedInterpreters = staged[interpretersKey];
      if (stagedInterpreters && Array.isArray(stagedInterpreters.value)) {
        const nextList = [
          ...stagedInterpreters.value.filter((x): x is string => typeof x === "string" && !same(x)),
          sdk.path,
        ];
        if (deepEqual(nextList, nextGlobalBase.languages.python.interpreters)) delete staged[interpretersKey];
        else staged[interpretersKey] = { ...stagedInterpreters, value: nextList };
      }
      const stagedHidden = staged[hiddenKey];
      if (stagedHidden && Array.isArray(stagedHidden.value)) {
        const nextList = stagedHidden.value.filter((x): x is string => typeof x === "string" && !same(x));
        if (deepEqual(nextList, nextGlobalBase.languages.python.hiddenInterpreters)) delete staged[hiddenKey];
        else staged[hiddenKey] = { ...stagedHidden, value: nextList };
      }
    }
    if (savedInterpreterScope === "project" && projectMatches) {
      delete staged[stageKey("project", "languages.python.interpreter")];
    }
    if (savedInterpreterScope === "global") {
      delete staged[stageKey("global", "languages.python.interpreter")];
    }
    return { base: nextBase, globalBase: nextGlobalBase, staged, projectHas };
  });
}

let persistChain: Promise<unknown> = Promise.resolve();

function serializePersist<T>(work: () => Promise<T>): Promise<T> {
  const next = persistChain.then(work, work);
  persistChain = next.catch(() => {});
  return next;
}

function persistCreatedInterpreter(sdk: Sdk, root: string, assignScope: Scope | null): Promise<PersistOutcome> {
  return serializePersist(async (): Promise<PersistOutcome> => {
    if (!isTauri()) {
      const projectMatches = useProject.getState().project?.root === root;
      const savedInterpreterScope = assignScope === "project" && !projectMatches ? null : assignScope;
      const dialog = useSettingsDialog.getState();
      const updatedProjectInterpreter =
        (savedInterpreterScope === "project" && projectMatches) ||
        (savedInterpreterScope === "global" &&
          projectMatches &&
          !dialog.newProjects &&
          dialog.projectHas["languages.python.interpreter"] !== true);
      return { savedGlobalList: true, savedInterpreterScope, updatedProjectInterpreter };
    }
    let savedGlobalList = false;
    let savedInterpreterScope: Scope | null = null;
    let updatedProjectInterpreter = false;
    try {
      const globalSettings =
        (await commands.settingsGetGlobal().catch(() => null)) ?? useProject.getState().settings ?? null;
      const prevInterpreters = globalSettings?.languages?.python?.interpreters ?? [];
      const prevHidden = globalSettings?.languages?.python?.hiddenInterpreters ?? [];
      const merged = mergePythonList(prevInterpreters, prevHidden, sdk.path);

      if (merged.hidden.length !== prevHidden.length) {
        const projectBefore = useProject.getState().project;
        const latest = await call(
          commands.settingsSet("global", "languages.python.hiddenInterpreters", JSON.stringify(merged.hidden)),
        );
        if (useProject.getState().project === projectBefore) {
          useProject.setState({ settings: latest });
        }
      }
      {
        const projectBefore = useProject.getState().project;
        const latest = await call(
          commands.settingsSet("global", "languages.python.interpreters", JSON.stringify(merged.interpreters)),
        );
        if (useProject.getState().project === projectBefore) {
          useProject.setState({ settings: latest });
        }
      }
      savedGlobalList = true;

      if (assignScope === "global") {
        const projectBefore = useProject.getState().project;
        const latest = await call(
          commands.settingsSet("global", "languages.python.interpreter", JSON.stringify(sdk.path)),
        );
        if (useProject.getState().project === projectBefore) {
          useProject.setState({ settings: latest });
          updatedProjectInterpreter =
            projectBefore?.root === root && latest.languages?.python?.interpreter === sdk.path;
        }
        savedInterpreterScope = "global";
      } else if (assignScope === "project" && useProject.getState().project?.root === root) {
        const projectBefore = useProject.getState().project;
        const latest = await call(
          commands.settingsSet("project", "languages.python.interpreter", JSON.stringify(sdk.path)),
        );
        if (useProject.getState().project === projectBefore) {
          useProject.setState({ settings: latest });
        }
        savedInterpreterScope = "project";
        updatedProjectInterpreter = true;
      }
      return { savedGlobalList, savedInterpreterScope, updatedProjectInterpreter };
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).trim();
      return { savedGlobalList, savedInterpreterScope, updatedProjectInterpreter, error };
    }
  });
}

interface RunningEntry {
  promise: Promise<Sdk | null>;
  cancelling: boolean;
}

const running = new Map<string, RunningEntry>();
let taskSeq = 0;

function venvDedupKey(args: CreateVenvArgs): string {
  // Both `venv` and `uv` materialize directly at `args.location`, so share a directory lock.
  if (args.tool === "venv" || args.tool === "uv") return `dir:${interpreterPathKey(args.location)}`;
  return `${args.tool}:${interpreterPathKey(args.root)}:${interpreterPathKey(args.location)}`;
}

/** Test helper: drops in-flight deduplication keys between isolated unit tests. */
export function resetCreateVenvTasks(): void {
  running.clear();
}

/** Runs virtualenv creation as a cancellable status-bar background task in the current window. */
export function runCreateVenvTask(args: CreateVenvArgs): Promise<Sdk | null> {
  const dedupKey = venvDedupKey(args);
  const existing = running.get(dedupKey);
  if (existing && !existing.cancelling) return existing.promise;
  const waitFor = existing?.cancelling ? existing.promise : null;

  const id = `python-venv:${++taskSeq}`;
  const title = CREATE_VENV_TASK_TITLE;
  const output: string[] = [];
  let settled = false;
  let activeJob: ReturnType<typeof createVenv> | null = null;

  const entry: RunningEntry = {
    cancelling: false,
    promise: Promise.resolve(null),
  };

  const cancel = () => {
    entry.cancelling = true;
    activeJob?.cancel();
  };

  entry.promise = (async (): Promise<Sdk | null> => {
    upsertTask({ id, title, message: initialTaskMessage(args), fraction: null, done: false, cancel });
    try {
      if (waitFor) {
        await waitFor.catch(() => {});
        if (entry.cancelling) {
          settled = true;
          removeTask(id);
          return null;
        }
      }
      const job = createVenv(
        args.tool,
        args.base,
        args.location,
        args.installPackages,
        args.inheritPackages,
        (line) => {
          if (settled) return;
          output.push(line);
          if (output.length > MAX_OUTPUT_LINES) output.shift();
          upsertTask({ id, title, message: line, fraction: null, done: false, cancel });
        },
      );
      activeJob = job;
      if (entry.cancelling) job.cancel();
      const sdk = await job.promise;
      settled = true;
      if (entry.cancelling) {
        removeTask(id);
        return null;
      }
      // Creation finished on disk; remove Cancel while persisting settings.
      upsertTask({ id, title, message: null, fraction: null, done: false, cancel: undefined });
      const outcome = await persistCreatedInterpreter(sdk, args.root, args.assignScope);
      applyCreatedInterpreterToSettingsDialog(sdk, args.root, outcome);
      notifySettingsPythonVenvCreated({
        sdk,
        root: args.root,
        savedGlobalList: outcome.savedGlobalList,
        savedInterpreterScope: outcome.savedInterpreterScope,
        updatedProjectInterpreter: outcome.updatedProjectInterpreter,
      });
      if (outcome.error) {
        notifications().notify({
          group: "tools",
          level: "warning",
          userInitiated: true,
          key: `python-venv:save-error:${dedupKey}`,
          title: "Cannot save Python environment settings",
          body: `${sdk.name} (${tildify(sdk.path)})\n${outcome.error}`,
          actions: [{ label: "Interpreter Settings…", run: () => void executeAction("python.interpreterSettings") }],
        });
      } else {
        notifications().notify({
          group: "tools",
          level: "info",
          key: `python-venv:created:${dedupKey}`,
          muteId: "python-venv.created",
          title: "Python environment created",
          body: `${sdk.name} (${tildify(sdk.path)})`,
          actions: [{ label: "Interpreter Settings…", run: () => void executeAction("python.interpreterSettings") }],
        });
      }
      upsertTask({ id, title, message: null, fraction: 1, done: true });
      return sdk;
    } catch (e) {
      settled = true;
      // Failed or cancelled runs leave immediately instead of flashing a 100% completed bar.
      removeTask(id);
      if (isCancelled(e) || entry.cancelling) return null;
      notifications().notify({
        group: "tools",
        level: "error",
        userInitiated: true,
        key: `python-venv:error:${dedupKey}`,
        title: "Cannot create Python environment",
        body: formatVenvFailure(e, output),
        actions: [{ label: "Interpreter Settings…", run: () => void executeAction("python.interpreterSettings") }],
      });
      return null;
    } finally {
      settled = true;
      if (running.get(dedupKey) === entry) running.delete(dedupKey);
    }
  })();

  if (!settled) running.set(dedupKey, entry);
  return entry.promise;
}

/**
 * Starts virtualenv creation in the project window when invoked from a standalone Settings
 * window (so closing Settings does not interrupt creation), or directly in the current window.
 */
export function startCreateVenv(args: CreateVenvArgs): void {
  if (settingsWindowParent()) {
    forwardActionToParent(CREATE_VENV_ACTION, args);
    return;
  }
  if (getAction(CREATE_VENV_ACTION)) {
    void executeAction(CREATE_VENV_ACTION, args);
    return;
  }
  void runCreateVenvTask(args);
}
