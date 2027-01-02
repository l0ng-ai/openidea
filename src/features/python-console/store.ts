/** The Python Console's process: the project interpreter running console.py on the Run process host. */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { call, commands, onIdeEvent, type OutputChunk, type RunConfig, type RunId } from "@/platform/ipc";
import { windowLabel } from "@/platform/auxWindow";
import { findManage } from "@/platform/django";
import { helperRun } from "@/platform/helperRun";
import { dirname, useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { AnsiStream, sameStyle, type Span } from "@/ui/ansi";
import { editorService } from "@/workbench/contributions";
import { flaskEnv } from "./flaskApp";
import {
  completeRequest,
  fileRequest,
  request,
  stdoutParser,
  type ConsoleMessage,
  type ConsoleVariable,
} from "./protocol";

export type ConsoleStatus = "stopped" | "starting" | "idle" | "busy";
export type ConsoleCompletion = { start: number; items: string[] };

interface ConsoleState {
  status: ConsoleStatus;
  /** "Python 3.12.1 (IPython 8.20.0)" once the driver is up. */
  header: string | null;
  output: Span[];
  variables: ConsoleVariable[];
  /** No interpreter is selected for the project. */
  noInterpreter: boolean;
  history: string[];
}

const initial = (): ConsoleState => ({
  status: "stopped",
  header: null,
  output: [],
  variables: [],
  noInterpreter: false,
  history: [],
});

const HISTORY_PREFIX = "openidea.pythonConsole.history.v1:";
export const MAX_HISTORY = 200;

/** localStorage key of a project's console history; separators and trailing slashes normalised. */
export function historyKey(root: string | null | undefined): string | null {
  if (!root) return null;
  const normalized = root.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return `${HISTORY_PREFIX}${normalized}`;
}

/** Saved commands of the project at `root`. Commands can contain secrets, as in shell history. */
export function loadHistory(root: string | null | undefined): string[] {
  const key = historyKey(root);
  if (!key) return [];
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

export function saveHistory(root: string | null | undefined, history: readonly string[]): void {
  const key = historyKey(root);
  if (!key) return;
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(history.slice(-MAX_HISTORY)));
  } catch {
    /* storage unavailable */
  }
}

const initialRoot = useProject.getState().project?.root ?? null;
let historyRoot = initialRoot;

export const useConsole = create<ConsoleState>(() => ({
  ...initial(),
  history: loadHistory(initialRoot),
}));

// ponytail: the oldest output goes past the cap; a virtualised list if consoles need more.
const MAX_CHARS = 1_000_000;
/** Longest text two same-style spans may merge into, so a plain output span stays small. */
const MERGE_LIMIT = 16_384;
/** Like ansi.appendSpans, but merges same-style spans only up to MERGE_LIMIT characters. */
function mergeSpans(into: readonly Span[], spans: readonly Span[]): Span[] {
  const out = into.slice();
  for (const span of spans) {
    const prev = out[out.length - 1];
    if (prev && sameStyle(prev, span) && prev.text.length + span.text.length <= MERGE_LIMIT) {
      out[out.length - 1] = { ...prev, text: prev.text + span.text };
    } else {
      out.push(span);
    }
  }
  return out;
}
// Output waits for one animation frame, trimmed to the same tail: a paused frame
// keeps at most MAX_CHARS UTF-16 units.
let buffered: Span[] = [];
let frame = 0;
let runId: RunId | null = null;
let generation = 0;
type Queued = { code: string } | { file: string };
const queue: Queued[] = [];
/** Exits that arrived before their start call returned (an interpreter that fails at once). */
const earlyExits = new Map<RunId, number | null>();
const pendingCompletions = new Map<
  number,
  { cursor: number; generation: number; resolve: (completion: ConsoleCompletion) => void }
>();
let nextCompletionId = 0;

function cancelCompletions() {
  const pending = [...pendingCompletions.values()];
  pendingCompletions.clear();
  for (const { cursor, resolve } of pending) resolve({ start: cursor, items: [] });
}

/** The last `max` characters of `spans`. */
export function tail(spans: Span[], max = MAX_CHARS): Span[] {
  let total = 0;
  let i = spans.length;
  while (i > 0 && total + spans[i - 1]!.text.length <= max) total += spans[--i]!.text.length;
  if (i === 0) return spans;
  if (total === max) return spans.slice(i);
  const cut = spans[i - 1]!;
  return [{ ...cut, text: cut.text.slice(cut.text.length - (max - total)) }, ...spans.slice(i)];
}

function publishBuffer() {
  frame = 0;
  if (!buffered.length) return;
  const spans = buffered;
  buffered = [];
  useConsole.setState({ output: tail(mergeSpans(useConsole.getState().output, spans)) });
}

function dropPending() {
  buffered = [];
  if (!frame) return;
  cancelAnimationFrame(frame);
  frame = 0;
}

function append(spans: Span[]) {
  if (!spans.length) return;
  buffered = tail(mergeSpans(buffered, spans));
  if (!frame) frame = requestAnimationFrame(publishBuffer);
}

/** UTF-16 units of output waiting for the next frame. At most the tail cap. */
export function bufferedOutputUnits(): number {
  let units = 0;
  for (const span of buffered) units += span.text.length;
  return units;
}

const note = (text: string) => append([{ text, dim: true }]);

function echo(code: string) {
  const lines = code.replace(/\n+$/, "").split("\n");
  append([{ text: lines.map((l, i) => (i ? "... " : ">>> ") + l).join("\n") + "\n", fg: "var(--accent)" }]);
}

/** A path as a single-quoted Python string, for the echo of a file run. */
const quotePath = (path: string) => `'${path.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

function next() {
  // Before the start call returns there is no run to write to yet: the code waits.
  if (runId === null) return;
  const queued = queue.shift();
  if (queued === undefined) return;
  useConsole.setState({ status: "busy" });
  if ("file" in queued) {
    echo(`runfile(${quotePath(queued.file)})`);
    void call(commands.runStdin(runId, fileRequest(queued.file))).catch((e) => note(`${String(e)}\n`));
  } else {
    echo(queued.code);
    void call(commands.runStdin(runId, request(queued.code))).catch((e) => note(`${String(e)}\n`));
  }
}

function onMessage(message: ConsoleMessage) {
  if ("completions" in message) {
    const { id, start, items } = message.completions;
    const pending = pendingCompletions.get(id);
    if (!pending) return;
    pendingCompletions.delete(id);
    pending.resolve(pending.generation === generation ? { start, items } : { start: pending.cursor, items: [] });
    return;
  }
  if ("ready" in message) {
    const { version, ipython, django, flask } = message.ready;
    const extras = [ipython, django && `Django ${django}`, flask && `Flask ${flask}`].filter(Boolean).join(", ");
    useConsole.setState({ header: extras ? `Python ${version} (${extras})` : `Python ${version}`, status: "idle" });
  } else {
    useConsole.setState({ variables: message.done.variables, status: "idle" });
  }
  next();
}

/** Run ids of this window's consoles: a reloaded page finds the ones its previous load left running. */
const PREFIX = `python-console:${windowLabel()}:`;

/** The settings module `manage.py` sets as DJANGO_SETTINGS_MODULE (`setdefault(…)` or `os.environ[…] =`). */
export const settingsModule = (manage: string) =>
  /^[^#\n]*DJANGO_SETTINGS_MODULE["']\s*(?:,|\]\s*=)\s*["']([\w.]+)["']/m.exec(manage)?.[1] ?? null;

/** Environment that has the driver set Django up (PyCharm's Django Console), in a project with a manage.py. */
async function djangoEnv(near: string | null): Promise<Record<string, string>> {
  const manage = await findManage(near).catch(() => null);
  if (!manage) return {};
  const settings = settingsModule((await call(commands.fsReadText(manage)).catch(() => null)) ?? "");
  // Without a literal settings module, Django is set up only if the environment names one.
  return { OPENIDEA_DJANGO_DIR: dirname(manage), ...(settings && { OPENIDEA_DJANGO_SETTINGS: settings }) };
}

let driverSource: Promise<string> | null = null;
const loadDriver = () => (driverSource ??= import("./console.py?raw").then((m) => m.default));

function config(python: string, cwd: string, env: Record<string, string>, driver: string): RunConfig {
  return {
    id: `${PREFIX}${crypto.randomUUID()}`,
    name: "Python Console",
    // "python" puts the project's source roots on PYTHONPATH and unbuffers output.
    kind: "python",
    command: python,
    args: ["-u", "-c", driver],
    cwd,
    env,
    detected: true,
    isTest: false,
    debugAdapter: null,
    emulateTerminal: false,
  };
}

export async function startConsole() {
  if (useConsole.getState().status !== "stopped") return;
  const root = useProject.getState().project?.root;
  if (!root) return;
  const mine = ++generation;
  useConsole.setState({ status: "starting", noInterpreter: false, header: null, variables: [] });
  earlyExits.clear();
  try {
    // The interpreter the status bar shows: in a workspace, the one of the member the active file is in.
    const active = editorService().activePath();
    const python =
      (await call(commands.sdkPythonEffective(active ? dirname(active) : null))) ??
      // A Docker / Compose interpreter: Run swaps `python` for the target's and starts the container.
      ((await call(commands.sdkContainerPython()).catch(() => null)) ? "python" : null);
    if (mine !== generation) return;
    if (!python) {
      queue.length = 0;
      useConsole.setState({ status: "stopped", noInterpreter: true });
      return;
    }
    const out = new AnsiStream();
    const err = new AnsiStream();
    const parse = stdoutParser();
    const channel = new Channel<OutputChunk>();
    channel.onmessage = (chunk) => {
      if (mine !== generation) return;
      if (chunk.kind === "stdout") {
        const { text, messages } = parse(chunk.text);
        append(out.parse(text));
        messages.forEach(onMessage);
      } else if (chunk.kind === "stderr") {
        append(err.parse(chunk.text).map((s) => (s.fg ? s : { ...s, fg: "var(--ansi-red)" })));
      }
      // "system" chunks echo the command line, which is the driver's source here.
    };
    const useIpython = useProject.getState().settings?.languages?.python?.useIpython ?? true;
    const env = {
      ...(await djangoEnv(active)),
      ...(await flaskEnv(root)),
      OPENIDEA_CONSOLE_IPYTHON: useIpython ? "1" : "0",
    };
    const driver = await loadDriver();
    if (mine !== generation) return;
    const info = await call(commands.runStart(helperRun(config(python, root, env, driver)), channel, null));
    if (mine !== generation) void call(commands.runStop(info.id)).catch(() => {});
    else {
      runId = info.id;
      if (earlyExits.has(info.id)) onExit(info.id, earlyExits.get(info.id)!);
      // The driver may be ready before the start call returns.
      else if (useConsole.getState().status === "idle") next();
    }
    earlyExits.clear();
  } catch (e) {
    if (mine !== generation) return;
    queue.length = 0;
    useConsole.setState({ status: "stopped" });
    note(`${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/** Runs `code` now, or after the statement in progress (starting the console first if needed). */
export function execute(code: string) {
  if (!code.trim()) return;
  const { history } = useConsole.getState();
  if (history[history.length - 1] !== code) {
    const updated = [...history, code].slice(-MAX_HISTORY);
    useConsole.setState({ history: updated });
    saveHistory(useProject.getState().project?.root, updated);
  }
  queue.push({ code });
  const { status } = useConsole.getState();
  if (status === "stopped") void startConsole();
  else if (status === "idle") next();
}

/** Runs the script at `path` in the console's namespace now, or after the code in progress; not kept in history. */
export function executeFile(path: string) {
  if (!path) return;
  queue.push({ file: path });
  const { status } = useConsole.getState();
  if (status === "stopped") void startConsole();
  else if (status === "idle") next();
}

/** A line typed while code runs: what its `input()` reads. */
export function sendInput(line: string) {
  if (runId === null) return;
  append([{ text: `${line}\n` }]);
  void call(commands.runStdin(runId, `${line}\n`)).catch(() => {});
}

/** Asks the driver to complete `code` before `cursor` (a UTF-16 offset) without running it. */
export function complete(code: string, cursor: number): Promise<ConsoleCompletion> {
  if (runId === null || useConsole.getState().status !== "idle") {
    return Promise.resolve({ start: cursor, items: [] });
  }
  const id = ++nextCompletionId;
  const target = runId;
  const mine = generation;
  return new Promise((resolve) => {
    pendingCompletions.set(id, { cursor, generation: mine, resolve });
    void call(commands.runStdin(target, completeRequest(id, code, cursor))).catch(() => {
      const pending = pendingCompletions.get(id);
      if (!pending) return;
      pendingCompletions.delete(id);
      pending.resolve({ start: cursor, items: [] });
    });
  });
}

export function stopConsole() {
  generation++;
  queue.length = 0;
  cancelCompletions();
  const id = runId;
  runId = null;
  if (id !== null) void call(commands.runStop(id)).catch(() => {});
  useConsole.setState({ status: "stopped", variables: [] });
}

export function restartConsole() {
  stopConsole();
  dropPending();
  useConsole.setState({ output: [] });
  void startConsole();
}

export const clearOutput = () => {
  dropPending();
  useConsole.setState({ output: [] });
};

const SHOW_VARIABLES_KEY = "openidea.pythonConsole.showVariables";

/** PyCharm's Show Variables toggle: the variables pane beside the output, shown until switched off. */
export const useShowVariables = create<boolean>(() => {
  try {
    return globalThis.localStorage?.getItem(SHOW_VARIABLES_KEY) !== "false";
  } catch {
    return true;
  }
});

export function toggleShowVariables() {
  const show = !useShowVariables.getState();
  useShowVariables.setState(show);
  try {
    globalThis.localStorage?.setItem(SHOW_VARIABLES_KEY, String(show));
  } catch {
    /* storage unavailable */
  }
}

function onExit(id: RunId, code: number | null) {
  if (id !== runId) return;
  runId = null;
  queue.length = 0;
  cancelCompletions();
  useConsole.setState({ status: "stopped" });
  note(`${tx`\n[Process finished with exit code ${String(code ?? "?")}]`}\n`);
}

/** Switches the store to another project: saves the old project's history and loads the new one's. */
function resetForProject(prevRoot: string | null | undefined, nextRoot: string | null | undefined) {
  stopConsole();
  saveHistory(prevRoot, useConsole.getState().history);
  historyRoot = nextRoot ?? null;
  dropPending();
  useConsole.setState({ ...initial(), history: loadHistory(nextRoot) });
}

/** Exit reporting, and a fresh console for each project. */
export function installConsole(): () => void {
  void commands
    .runList()
    .then((runs) => {
      for (const r of runs)
        if (r.running && r.id !== runId && r.configId.startsWith(PREFIX)) void commands.runStop(r.id);
    })
    .catch(() => {});
  const offExit = onIdeEvent("runExited", (e) => {
    if (e.run === runId) onExit(e.run, e.code);
    else if (runId === null && useConsole.getState().status === "starting") earlyExits.set(e.run, e.code);
  });
  const root = useProject.getState().project?.root ?? null;
  if (root !== historyRoot) resetForProject(historyRoot, root);
  const offProject = useProject.subscribe((s, prev) => {
    const prevRoot = prev.project?.root ?? null;
    const nextRoot = s.project?.root ?? null;
    if (nextRoot === prevRoot) return;
    resetForProject(prevRoot, nextRoot);
  });
  return () => {
    offExit();
    offProject();
    stopConsole();
  };
}
