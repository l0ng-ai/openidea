/**
 * Python (PyCharm's "Python" configuration): a script or a `-m` module with its
 * arguments. The command is the interpreter (`python3`, `.venv/bin/python`, `uv`),
 * the runner args its leading arguments (`run python` for uv / poetry, `-u`). A plain
 * `python` / `python3` runs on the project interpreter: the backend swaps it at launch.
 */
import { tx } from "@/platform/i18n";
import { call, commands, type Sdk, type Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { RunConfigTypeContribution, RunConfigTypeField } from "@/workbench/contributions";
import { formatArgs, parseArgs } from "./configs";
import { isWindows } from "./jvmTypes";

/** `python` on Windows (where `python3` is not a command), `python3` elsewhere. */
export const systemPython = () => (isWindows() ? "python" : "python3");

/** The Interpreter choice that shows the Command field (`uv`, `poetry`, a relative path). */
export const CUSTOM_INTERPRETER = "custom";

const isPlainPython = (command: string) => /^python3?(\.exe)?$/i.test(command);
const isAbsolute = (path: string) => /^([A-Za-z]:[\\/]|[\\/])/.test(path);
/** The executable names the backend runs as an interpreter of its own (`python`, `python3`, `python3.12`). */
const isPythonExecutable = (path: string) => /(^|[\\/])python(3(\.\d+)?)?(\.exe)?$/i.test(path);

/**
 * The Interpreter dropdown's value: `""` (Project default), an interpreter's path, or
 * {@link CUSTOM_INTERPRETER}. The command is what runs; `params.interpreter` only records a
 * choice the command cannot tell (Custom command, an interpreter not named `python…`), so
 * configurations made before the dropdown open with the choice their command means.
 */
export function interpreterChoice(params: Readonly<Record<string, string>>): string {
  const command = params.command?.trim() ?? "";
  const chosen = params.interpreter;
  if (chosen === CUSTOM_INTERPRETER || (chosen && chosen === command)) return chosen;
  if (!command || isPlainPython(command)) return "";
  return isAbsolute(command) && isPythonExecutable(command) ? command : CUSTOM_INTERPRETER;
}

/** `params` after choosing `choice` in the Interpreter dropdown. */
export function chooseInterpreter(choice: string, params: Readonly<Record<string, string>>): Record<string, string> {
  const { interpreter: _previous, ...rest } = params;
  if (choice === CUSTOM_INTERPRETER) return { ...rest, interpreter: CUSTOM_INTERPRETER };
  if (!choice) return { ...rest, command: systemPython() };
  return { ...rest, interpreter: choice, command: choice };
}

const projectPython = () => useProject.getState().settings?.languages?.python;

/** A local path would not run on a run target's project interpreter. */
const isRunTargetInterpreter = () => !!projectPython()?.interpreter?.trim().startsWith("target:");

type InterpreterOption = { value: string; label: string; detail?: string };

const interpreterPathKey = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/** Short-lived cache of the detected interpreters, shared by every dialog mount. */
const DETECT_TTL_MS = 5000;
let detectedSdks: {
  root: string | null;
  settings: Settings | null;
  at: number;
  promise: Promise<Sdk[]>;
} | null = null;
// A project switch or settings edit changes what detection sees: the next dialog reloads.
useProject.subscribe(() => {
  detectedSdks = null;
});

function detectPythonSdks(): Promise<Sdk[]> {
  const { project, settings } = useProject.getState();
  const root = project?.root ?? null;
  const now = Date.now();
  const cached = detectedSdks;
  if (cached && cached.root === root && cached.settings === settings && now - cached.at < DETECT_TTL_MS) {
    return cached.promise;
  }
  const promise = call(commands.sdkDetect("python"));
  const entry = { root, settings, at: now, promise };
  detectedSdks = entry;
  // A failure is tried again next time.
  promise.catch(() => {
    if (detectedSdks === entry) detectedSdks = null;
  });
  return promise;
}

/** Detected interpreters (those removed on All Interpreters left out). */
async function detectedInterpreterOptions(): Promise<InterpreterOption[]> {
  const python = projectPython();
  const hidden = new Set((python?.hiddenInterpreters ?? []).map(interpreterPathKey));
  const sdks = await detectPythonSdks();
  return sdks
    .filter((sdk) => !hidden.has(interpreterPathKey(String(sdk.path))))
    .map((sdk) => ({ value: String(sdk.path), label: sdk.name || String(sdk.path), detail: String(sdk.path) }));
}

/**
 * The chosen interpreter when `detected` doesn't list it: by its name if it still runs, else
 * marked as not found. Nothing for the Project default, Custom command, or an already listed one.
 */
async function probeInterpreterOption(
  chosen: string,
  detected: ReadonlyArray<{ value: string }>,
): Promise<InterpreterOption[]> {
  if (isRunTargetInterpreter() || !chosen || chosen === CUSTOM_INTERPRETER) return [];
  if (detected.some((o) => o.value === chosen)) return [];
  const sdk = await call(commands.sdkPythonInterpreter(chosen)).catch(() => null);
  return [
    sdk
      ? { value: chosen, label: sdk.name || chosen, detail: chosen }
      : { value: chosen, label: tx`${chosen} (not found)`, detail: tx("The interpreter does not exist") },
  ];
}

/**
 * The detected interpreters (those removed on All Interpreters left out), and the chosen one
 * when detection doesn't list it: by its name if it still runs, else marked as not found.
 * None when the project interpreter is a run target's: a local path would not run there.
 */
export async function interpreterOptions(chosen: string): Promise<InterpreterOption[]> {
  if (isRunTargetInterpreter()) return [];
  const out = await detectedInterpreterOptions();
  return [...out, ...(await probeInterpreterOption(chosen, out))];
}

/** PyCharm's Python Interpreter: Project default, a detected interpreter, or a command of its own. */
export const interpreterField: RunConfigTypeField = {
  key: "interpreter",
  label: "Interpreter",
  control: "select",
  options: [
    { value: "", label: "Project default" },
    { value: CUSTOM_INTERPRETER, label: "Custom command" },
  ],
  loadOptions: interpreterOptions,
  probeOptions: probeInterpreterOption,
  value: interpreterChoice,
  set: chooseInterpreter,
};

/** The Command field, shown for the Custom command choice. */
export const customCommandVisible = (p: Readonly<Record<string, string>>) =>
  interpreterChoice(p) === CUSTOM_INTERPRETER;

export const pythonType: RunConfigTypeContribution = {
  id: "python",
  label: "Python",
  icon: "file-python",
  description: "Run a Python script or module",
  // A getter: the host's OS is known only once the project is open.
  get defaults() {
    return { mode: "script", command: systemPython() };
  },
  debugAdapter: "debugpy",
  fields: [
    {
      key: "mode",
      label: "Execute",
      control: "select",
      options: [
        { value: "script", label: "Script file" },
        { value: "module", label: "Module" },
      ],
    },
    {
      key: "script",
      label: "Script path",
      mono: true,
      required: true,
      browse: "file",
      placeholder: "main.py",
      visible: (p) => p.mode !== "module",
    },
    {
      key: "module",
      label: "Module",
      mono: true,
      required: true,
      placeholder: "uvicorn",
      visible: (p) => p.mode === "module",
    },
    {
      key: "args",
      label: "Arguments",
      control: "arguments",
      mono: true,
      placeholder: "Space separated; quote with ' or \"",
    },
    interpreterField,
    {
      key: "command",
      label: "Command",
      mono: true,
      placeholder: "python3",
      required: true,
      hint: "e.g. python3, .venv/bin/python, uv, poetry",
      visible: customCommandVisible,
    },
    {
      key: "runnerArgs",
      label: "Runner arguments",
      mono: true,
      placeholder: "run python",
      hint: "e.g. `run python` for uv/poetry; empty calls the interpreter itself",
    },
  ],
  commandLine(p) {
    const module = p.mode === "module";
    const target = (module ? p.module : p.script)?.trim();
    const program = !target ? [] : module ? ["-m", target] : [target];
    return {
      command: p.command?.trim() || systemPython(),
      args: [...parseArgs(p.runnerArgs ?? ""), ...program, ...parseArgs(p.args ?? "")],
    };
  },
  paramsFrom(c) {
    if (c.kind !== "python") return null;
    // The program starts at `-m` or the script; what precedes it belongs to the interpreter.
    const at = c.args.findIndex((a) => a === "-m" || /\.pyw?$/.test(a));
    if (at < 0) return null;
    const module = c.args[at] === "-m";
    const target = c.args[module ? at + 1 : at];
    if (!target) return null;
    return {
      mode: module ? "module" : "script",
      [module ? "module" : "script"]: target,
      args: formatArgs(c.args.slice(at + (module ? 2 : 1))),
      command: c.command,
      runnerArgs: formatArgs(c.args.slice(0, at)),
    };
  },
};

/**
 * Python unittest (PyCharm's "Python tests › Unittests"): `python -m unittest` with a target
 * (dotted test names, a file, or `discover -s <folder>`) and further options. The command is the
 * interpreter, the runner args its leading arguments (`run python` for uv / poetry).
 */
export const unittestType: RunConfigTypeContribution = {
  id: "unittest",
  label: "Python unittest",
  icon: "file-python",
  description: "Run Python tests with python -m unittest",
  get defaults() {
    return { command: systemPython() };
  },
  debugAdapter: "debugpy",
  fields: [
    {
      key: "target",
      label: "Target",
      mono: true,
      placeholder: "tests.test_models",
      hint: "Modules, classes or tests (tests.test_models.ModelTests.test_save), a file, or discover -s <folder>; empty discovers every test",
    },
    { key: "options", label: "Options", mono: true, placeholder: "e.g. -f --locals" },
    interpreterField,
    {
      key: "command",
      label: "Command",
      mono: true,
      placeholder: "python3",
      required: true,
      hint: "e.g. python3, .venv/bin/python, uv, poetry",
      visible: customCommandVisible,
    },
    {
      key: "runnerArgs",
      label: "Runner arguments",
      mono: true,
      placeholder: "run python",
      hint: "e.g. `run python` for uv/poetry; empty calls the interpreter itself",
    },
  ],
  commandLine(p) {
    return {
      command: p.command?.trim() || systemPython(),
      args: [
        ...parseArgs(p.runnerArgs ?? ""),
        "-m",
        "unittest",
        ...parseArgs(p.target ?? ""),
        ...parseArgs(p.options ?? ""),
      ],
    };
  },
  paramsFrom(c) {
    if (c.kind !== "unittest") return null;
    const at = c.args.findIndex((a, i) => a === "-m" && c.args[i + 1] === "unittest");
    if (at < 0) return null;
    const rest = c.args.slice(at + 2);
    // `discover` takes its own options: all of it is the target.
    const n = rest[0] === "discover" ? rest.length : rest.findIndex((a) => a.startsWith("-"));
    const end = n < 0 ? rest.length : n;
    return {
      command: c.command,
      runnerArgs: formatArgs(c.args.slice(0, at)),
      target: formatArgs(rest.slice(0, end)),
      options: formatArgs(rest.slice(end)),
    };
  },
};

/**
 * Python doctest (PyCharm's "Python tests › Doctests"): the docstring examples of files, or of one
 * class or function in a file (`calc.py::Stock.take`), with doctest's option flags.
 */
export const doctestType: RunConfigTypeContribution = {
  id: "doctest",
  label: "Python doctest",
  icon: "file-python",
  description: "Run the examples in Python docstrings",
  get defaults() {
    return { command: systemPython() };
  },
  debugAdapter: "debugpy",
  fields: [
    {
      key: "target",
      label: "Target",
      mono: true,
      required: true,
      placeholder: "calc.py",
      hint: "Files, or a class or function in one: calc.py::Stock.take",
    },
    { key: "options", label: "Options", mono: true, placeholder: "e.g. -o ELLIPSIS -o NORMALIZE_WHITESPACE" },
    interpreterField,
    {
      key: "command",
      label: "Command",
      mono: true,
      placeholder: "python3",
      required: true,
      hint: "e.g. python3, .venv/bin/python, uv, poetry",
      visible: customCommandVisible,
    },
    {
      key: "runnerArgs",
      label: "Runner arguments",
      mono: true,
      placeholder: "run python",
      hint: "e.g. `run python` for uv/poetry; empty calls the interpreter itself",
    },
  ],
  commandLine(p) {
    return {
      command: p.command?.trim() || systemPython(),
      args: [
        ...parseArgs(p.runnerArgs ?? ""),
        "-m",
        "doctest",
        ...parseArgs(p.options ?? ""),
        ...parseArgs(p.target ?? ""),
      ],
    };
  },
  paramsFrom(c) {
    if (c.kind !== "doctest") return null;
    const at = c.args.findIndex((a, i) => a === "-m" && c.args[i + 1] === "doctest");
    if (at < 0) return null;
    const rest = c.args.slice(at + 2);
    // `-o` takes the next argument; every other option stands alone.
    const isOption = (a: string, i: number) => a.startsWith("-") || rest[i - 1] === "-o";
    return {
      command: c.command,
      runnerArgs: formatArgs(c.args.slice(0, at)),
      target: formatArgs(rest.filter((a, i) => !isOption(a, i))),
      options: formatArgs(rest.filter(isOption)),
    };
  },
};
