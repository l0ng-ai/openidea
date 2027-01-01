/**
 * Interpreter / toolchain backend (`sdk_*` commands) with a small per-kind
 * cache, so switching between settings pages doesn't re-run `--version` probes.
 */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import type { RunTargetValid } from "@/platform/remoteSettings";
import type { SelectOption } from "@/ui";
import {
  call,
  commands,
  isTauri,
  type ContainerPython,
  nextRequestId,
  type PhpLanguageLevels,
  type ProjectInterpreter,
  type PythonPackage,
  type Sdk,
  type SdkKind,
  type UserPathProblem,
} from "@/platform/ipc";

export type { ContainerPython, ProjectInterpreter, PythonPackage, Sdk, SdkKind, UserPathProblem };

interface SdkCache {
  /** Metadata from explicit file picks. A probe alone never adds an installation to a list. */
  probed: Partial<Record<SdkKind, Sdk[]>>;
  byKind: Partial<Record<SdkKind, Sdk[]>>;
  loading: Partial<Record<SdkKind, boolean>>;
  errors: Partial<Record<SdkKind, string>>;
  /** Incremented whenever an SDK is added via `rememberSdk` (even when reusing a path). */
  revisions?: Partial<Record<SdkKind, number>>;
}

export const useSdks = create<SdkCache>(() => ({ byKind: {}, probed: {}, loading: {}, errors: {}, revisions: {} }));

const inflight = new Map<SdkKind, Promise<Sdk[]>>();
/**
 * Lists created solely by `rememberSdk` before any machine scan ran in this window.
 * Kept as a `WeakSet` on the array instance so `detectSdks` still runs its first real
 * scan and merges those remembered SDKs, while direct store seeds in tests stay unaffected.
 */
const provisionalLists = new WeakSet<Sdk[]>();

/** Detected SDKs of `kind`; cached unless `force`. */
export function detectSdks(kind: SdkKind, force = false): Promise<Sdk[]> {
  const cached = useSdks.getState().byKind[kind];
  if (cached && !provisionalLists.has(cached) && !force) return Promise.resolve(cached);
  const running = inflight.get(kind);
  if (running) return running;
  if (!isTauri()) {
    useSdks.setState((s) => ({ byKind: { ...s.byKind, [kind]: s.byKind[kind] ? [...s.byKind[kind]] : [] } }));
    return Promise.resolve(useSdks.getState().byKind[kind] ?? []);
  }
  useSdks.setState((s) => ({ loading: { ...s.loading, [kind]: true } }));
  const p = call(commands.sdkDetect(kind))
    .then((list) => {
      let merged = list;
      useSdks.setState((s) => {
        const prev = s.byKind[kind];
        merged =
          !force && prev && provisionalLists.has(prev)
            ? [...prev.filter((x) => !list.some((y) => y.path === x.path)), ...list]
            : list;
        return {
          byKind: { ...s.byKind, [kind]: merged },
          errors: { ...s.errors, [kind]: undefined },
        };
      });
      return merged;
    })
    .catch((e: unknown) => {
      useSdks.setState((s) => ({ errors: { ...s.errors, [kind]: String((e as Error)?.message ?? e) } }));
      return [] as Sdk[];
    })
    .finally(() => {
      inflight.delete(kind);
      useSdks.setState((s) => ({ loading: { ...s.loading, [kind]: false } }));
    });
  inflight.set(kind, p);
  return p;
}

/** Adds an SDK (e.g. a just-created virtualenv) to the cached list. */
export function rememberSdk(kind: SdkKind, sdk: Sdk) {
  const remember = () =>
    useSdks.setState((s) => {
      const prev = s.byKind[kind];
      const next = [sdk, ...(prev ?? []).filter((x) => x.path !== sdk.path)];
      if (!prev || provisionalLists.has(prev)) provisionalLists.add(next);
      const rev = (s.revisions?.[kind] ?? 0) + 1;
      return {
        byKind: { ...s.byKind, [kind]: next },
        revisions: { ...s.revisions, [kind]: rev },
      };
    });
  remember();
  // An already-running scan may not include this newly added environment.
  void inflight.get(kind)?.then(remember);
}

export interface Streamed<T> {
  promise: Promise<T>;
  cancel: () => void;
}

/**
 * A line of tool output as a terminal shows it: backspaces erase (conda's `-\|/` spinner),
 * a carriage return starts the line over (pip's progress bar), colour and other control
 * sequences go. Null when nothing visible is left.
 */
export function terminalLine(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const plain = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "");
  let line = "";
  for (const segment of plain.split("\r")) {
    if (!segment) continue;
    let text = "";
    for (const ch of segment) {
      if (ch === "\b") text = text.slice(0, -1);
      // eslint-disable-next-line no-control-regex
      else if (ch === "\t" || !/[\x00-\x1f\x7f]/.test(ch)) text += ch;
    }
    // A carriage return overwrites from the line start; the last non-empty rewrite wins.
    if (text.trim()) line = text.length >= line.length ? text : text + line.slice(text.length);
  }
  return line.trim() ? line.trimEnd() : null;
}

function streamed<T>(
  run: (request: ReturnType<typeof nextRequestId>, ch: Channel<string>) => Promise<T>,
  onLine: (line: string) => void,
): Streamed<T> {
  const request = nextRequestId();
  const channel = new Channel<string>();
  channel.onmessage = (raw) => {
    const line = terminalLine(raw);
    if (line !== null) onLine(line);
  };
  return { promise: run(request, channel), cancel: () => void commands.cancelRequest(request) };
}

/** Tool that creates a new Python environment (`VenvTool` in `ide-sdk`). */
export type VenvTool = "venv" | "uv" | "poetry" | "conda" | "pipenv" | "hatch";

export function createVenv(
  tool: VenvTool,
  base: string,
  location: string,
  /** Also install the packages the project declares (pipenv: its `Pipfile`). */
  installPackages: boolean,
  /** venv / uv: the environment also sees the base interpreter's packages (`--system-site-packages`). */
  inheritPackages: boolean,
  onLine: (line: string) => void,
): Streamed<Sdk> {
  return streamed(
    (req, ch) => call(commands.sdkPythonCreateVenv(tool, base, location, installPackages, inheritPackages, req, ch)),
    onLine,
  );
}

/**
 * The open project's Hatch environments, or an empty list when Hatch is unconfigured.
 * Hatch may install plugins first, so the caller cancels it when it no longer needs it.
 */
export function hatchEnvs(): Streamed<string[]> {
  if (!isTauri()) return { promise: Promise.resolve([]), cancel: () => {} };
  const request = nextRequestId();
  return {
    promise: call(commands.sdkPythonHatchEnvs(request)),
    cancel: () => void commands.cancelRequest(request),
  };
}

/** Resolves an interpreter picked by hand ("Existing environment") into an SDK like the detected ones. */
export function pythonInterpreter(path: string): Promise<Sdk | null> {
  return isTauri() ? call(commands.sdkPythonInterpreter(path)) : Promise.resolve(null);
}

/** `sys.path` of an interpreter; `cancel` stops the query when its answer is no longer wanted. */
export function pythonSysPath(python: string): { promise: Promise<string[]>; cancel: () => void } {
  if (!isTauri()) return { promise: Promise.resolve([]), cancel: () => {} };
  const request = nextRequestId();
  return {
    promise: call(commands.sdkPythonSysPath(python, request)),
    cancel: () => void commands.cancelRequest(request),
  };
}

/** Why each folder added to an interpreter's paths stays off the import path (`null`: it is used). */
export function pythonUserPathProblems(paths: string[]): Promise<(UserPathProblem | null)[]> {
  return isTauri() && paths.length
    ? call(commands.sdkPythonUserPathProblems(paths))
    : Promise.resolve(paths.map(() => null));
}

/** Interpreters of the other recently opened projects, each with the project it belongs to. */
export function pythonProjectInterpreters(): Promise<ProjectInterpreter[]> {
  return isTauri() ? call(commands.sdkPythonProjectInterpreters()) : Promise.resolve([]);
}

export function pip(
  python: string,
  requirement: string,
  op: "install" | "upgrade" | "uninstall",
  onLine: (line: string) => void,
): Streamed<null> {
  return streamed(
    (req, ch) => call(commands.sdkPythonPip(python, requirement, op === "uninstall", op === "upgrade", false, req, ch)),
    onLine,
  );
}

/** Interpreter the project uses when none is configured (its virtualenv); `near` picks the workspace member. */
export function effectivePython(near: string | null = null): Promise<string | null> {
  return isTauri() ? call(commands.sdkPythonEffective(near)) : Promise.resolve(null);
}

/** What `languages.python.interpreter` starts with when the interpreter is a run target's. */
const TARGET_PREFIX = "target:";

/** The run target id of a `target:<id>` interpreter value; null for a local interpreter. */
export function interpreterTarget(value: string | null | undefined): string | null {
  const v = value?.trim() ?? "";
  if (!v.startsWith(TARGET_PREFIX)) return null;
  return v.slice(TARGET_PREFIX.length).trim() || null;
}

/** The run target kinds whose Python can be the project interpreter (its libraries are read here). */
const INTERPRETER_TARGET_KINDS: ReadonlySet<string> = new Set(["docker", "compose", "wsl"]);

/** Docker, Compose and WSL run targets as interpreter choices (`target:<id>`). A new kind is
 * added here once its libraries can be read; SSH targets have none on this machine. */
export function targetChoices(targets: readonly RunTargetValid[]): SelectOption[] {
  return targets
    .filter((t) => INTERPRETER_TARGET_KINDS.has(t.kind))
    .map((t) => {
      const python = t.python || "python3";
      return {
        value: `${TARGET_PREFIX}${t.id}`,
        label: t.name || t.id,
        verbatim: true,
        detail:
          t.kind === "wsl"
            ? tx`${python} in WSL ${t.distro}`
            : t.kind === "compose"
              ? tx`Docker Compose service ${t.service}`
              : tx`Docker image ${t.image}`,
      };
    });
}

/** Installed WSL distributions; empty off Windows. */
export function wslDistros(): Promise<string[]> {
  return isTauri() ? call(commands.wslDistros()) : Promise.resolve([]);
}

/** The Pythons found in a WSL distribution (paths there). */
export function wslPythons(distro: string): Promise<string[]> {
  return isTauri() ? call(commands.sdkWslPythons(distro)) : Promise.resolve([]);
}

/** The project interpreter when it is a run target's, with its library snapshot. */
export function containerPython(): Promise<ContainerPython | null> {
  return isTauri() ? call(commands.sdkContainerPython()) : Promise.resolve(null);
}

/** Copies the container's libraries again (after the image was rebuilt). */
export function refreshContainerPython(): Promise<ContainerPython | null> {
  return isTauri() ? call(commands.sdkContainerPythonRefresh()) : Promise.resolve(null);
}

/** The PHP language level of the project `path` belongs to; null outside Tauri. */
export function phpLanguageLevel(path: string): Promise<PhpLanguageLevels | null> {
  return isTauri() ? call(commands.sdkPhpLanguageLevel(path)) : Promise.resolve(null);
}
