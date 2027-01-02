/**
 * Built-in run configuration types (Shell Script, Program, npm, Node.js, Gradle, Maven,
 * Application, Spring Boot, Compound) and the helpers that turn a type's params into the launched
 * command line. Other features contribute types with `registerRunConfigType`.
 */
import { isUProject, UNREAL_PROGRAM, unrealProjectDir } from "./unreal";
import { isJvmApplication, parseJavaArgs } from "@/platform/javaLaunch";
import type { RunConfig } from "@/platform/ipc";
import { registerRunConfigType, useRunConfigTypes, type RunConfigTypeContribution } from "@/workbench/contributions";
import { formatArgs, parseArgs, uid, uniqueName } from "./configs";
import { commandName } from "./commandName";
import {
  applicationType,
  jarApplicationType,
  gradleForkedJvm,
  isWindows,
  mavenForkedJvm,
  ROOT_MODULE,
  springBootType,
  splitJvmArgs,
  type ForkedJvm,
} from "./jvmTypes";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";

import { flutterType } from "./flutterType";
import { xcodeType } from "./xcodeType";
import { androidType } from "./androidType";
import { tomcatType } from "./tomcat";
import { goBuildType, goTestType } from "./goTypes";
import { cargoType, isCargoTest } from "./cargoType";

import { dotnetProjectType, dotnetTestType } from "./dotnetTypes";
import { rakeType, rspecType, rubyScriptType } from "./rubyTypes";
import { celeryType } from "./celeryTypes";
import { djangoServerType } from "./djangoServerType";
import { djangoTestType } from "./djangoTypes";
import { fastapiType, flaskType } from "./pythonWebTypes";
import { sphinxType } from "./sphinxType";
import { doctestType, pythonType, unittestType } from "./pythonTypes";
import { phpunitType } from "./phpunitTypes";
import { cypressType } from "./cypressType";
import { UNITY_CONFIG_KIND, unityConsoleType, unityTestType } from "./unity";

export const COMPOUND = "compound";

const on = (v: string | undefined) => v === "true";
const dirOf = (cwd: string | null | undefined) => cwd ?? "";

/** Values of `args[index]` across detected configurations of `kind`. */
function argsOf(configs: readonly RunConfig[], kind: string, index: number): string[] {
  const out = new Set<string>();
  for (const c of configs) if (c.kind === kind && c.args[index]) out.add(c.args[index]);
  return [...out];
}

const shell: RunConfigTypeContribution = {
  id: "shell",
  label: "Shell Script",
  icon: "file-shell",
  description: "Run a script file, script text or command line",
  defaults: { mode: "file" },
  fields: [
    {
      key: "mode",
      label: "Execute",
      control: "select",
      options: [
        { value: "file", label: "Script file" },
        { value: "text", label: "Script text" },
        { value: "command", label: "Command line" },
      ],
    },
    {
      key: "path",
      label: "Script path",
      mono: true,
      required: true,
      browse: "file",
      visible: (p) => p.mode === "file",
    },
    { key: "options", label: "Script options", mono: true, visible: (p) => p.mode === "file" },
    {
      key: "interpreter",
      label: "Interpreter path",
      mono: true,
      browse: "file",
      placeholder: "Run the script directly",
      visible: (p) => p.mode === "file",
    },
    {
      key: "interpreterOptions",
      label: "Interpreter options",
      mono: true,
      visible: (p) => p.mode === "file" && !!p.interpreter,
    },
    {
      key: "script",
      label: "Script text",
      control: "textarea",
      mono: true,
      required: true,
      visible: (p) => p.mode === "text",
    },
    {
      key: "command",
      label: "Command",
      mono: true,
      required: true,
      placeholder: "e.g. ./gradlew or cargo",
      visible: (p) => p.mode === "command",
    },
    {
      key: "args",
      control: "arguments",
      label: "Arguments",
      mono: true,
      placeholder: "Space separated; quote with ' or \"",
      visible: (p) => p.mode === "command",
    },
  ],
  commandLine(p) {
    if (p.mode === "text") return { command: p.script ?? "", args: [] };
    if (p.mode === "file") {
      const path = p.path ?? "";
      if (!p.interpreter?.trim()) return { command: path, args: parseArgs(p.options ?? "") };
      return {
        command: p.interpreter.trim(),
        args: [...parseArgs(p.interpreterOptions ?? ""), path, ...parseArgs(p.options ?? "")],
      };
    }
    return { command: p.command ?? "", args: parseArgs(p.args ?? "") };
  },
  paramsFrom: (c) => ({ mode: "command", command: c.command, args: formatArgs(c.args) }),
};

const program: RunConfigTypeContribution = {
  id: "program",
  label: "Program",
  icon: "file-binary",
  description: "Run an executable with arguments",
  fields: [
    {
      key: "program",
      label: "Executable",
      mono: true,
      required: true,
      browse: "file",
      placeholder: "Path or command on PATH",
    },
    { key: "arguments", label: "Program arguments", control: "arguments", mono: true },
  ],
  commandLine: (p) => ({ command: p.program ?? "", args: parseArgs(p.arguments ?? "") }),
  paramsFrom: (c) =>
    c.args.length || !/\s/.test(c.command) ? { program: c.command, arguments: formatArgs(c.args) } : null,
};

const isScene = (a: string) => /\.t?scn$/i.test(a);
const isGodot = (cmd: string) => /^godot([-.\w]*)$/i.test(commandName(cmd));

/**
 * Godot: `godot --path <project>` runs the main scene, `… <scene>` one scene. The
 * executable is the one from Settings › Language Servers › godot (else detected).
 */
const godot: RunConfigTypeContribution = {
  id: "godot",
  label: "Godot",
  icon: "file-gdscript",
  description: "Run a Godot project's main scene or a chosen scene",
  ownsWorkingDirectory: true,
  debugAdapter: "godot",
  fields: [
    {
      key: "projectDir",
      label: "Project directory",
      mono: true,
      browse: "directory",
      placeholder: "Project root (holds project.godot)",
    },
    {
      key: "scene",
      label: "Scene",
      mono: true,
      placeholder: "Main scene",
      hint: "e.g. res://levels/level_1.tscn; empty runs the project's main scene",
      suggestions: (configs) => [
        ...new Set(configs.filter((c) => c.kind === "godot").flatMap((c) => c.args.filter(isScene))),
      ],
    },
    {
      key: "arguments",
      control: "arguments",
      label: "Arguments",
      mono: true,
      placeholder: "Godot command line options, e.g. --debug-collisions",
    },
  ],
  commandLine: (p) => ({
    command: p.executable || "godot",
    args: ["--path", ".", ...(p.scene?.trim() ? [p.scene.trim()] : []), ...parseArgs(p.arguments ?? "")],
    cwd: p.projectDir?.trim() || null,
  }),
  paramsFrom(c) {
    if (!isGodot(c.command)) return null;
    const rest = [...c.args];
    const path = rest.indexOf("--path");
    if (path >= 0) rest.splice(path, 2);
    const scene = rest.find(isScene) ?? "";
    return {
      projectDir: dirOf(c.cwd),
      scene,
      arguments: formatArgs(rest.filter((a) => a !== scene)),
      ...(c.command !== "godot" ? { executable: c.command } : {}),
    };
  },
};

/**
 * Unreal Engine: `<editor> <project>.uproject [-game|-server]`. The editor comes from the
 * detected configuration (the engine is registered per version); the mode stays in the
 * arguments, so the editor, a game and a server are the same type.
 */
const unreal: RunConfigTypeContribution = {
  id: "unreal",
  label: "Unreal Engine",
  icon: "file-cpp",
  group: "Unreal",
  description: "Open an Unreal Engine project in the editor, or in game mode",
  debugAdapter: "lldb-dap",
  fields: [
    {
      key: "project",
      label: "Project",
      mono: true,
      browse: "file",
      required: true,
      placeholder: "…/Game.uproject",
    },
    { key: "arguments", label: "Arguments", control: "arguments", mono: true, placeholder: "e.g. -game" },
  ],
  commandLine: (p) => ({
    command: p.executable || "UnrealEditor.exe",
    args: [p.project ?? "", ...parseArgs(p.arguments ?? "")],
    cwd: null,
  }),
  paramsFrom(c) {
    const project = c.args.find(isUProject);
    if (!project) return null;
    return {
      project,
      arguments: formatArgs(c.args.filter((a) => a !== project)),
      ...(c.command !== "UnrealEditor.exe" ? { executable: c.command } : {}),
    };
  },
};

/**
 * A game, client or server program an Unreal Engine project builds. Detection names the program
 * of the chosen configuration; its before-launch tasks build it and cook its content.
 */
const unrealProgram: RunConfigTypeContribution = {
  id: UNREAL_PROGRAM,
  label: "Unreal Program",
  icon: "file-cpp",
  group: "Unreal",
  description: "Run a game, client or server that an Unreal Engine project builds",
  debugAdapter: "lldb-dap",
  fields: [
    {
      key: "project",
      label: "Project",
      mono: true,
      browse: "file",
      required: true,
      placeholder: "…/Game.uproject",
    },
    { key: "target", label: "Target", mono: true, required: true },
    { key: "arguments", label: "Arguments", control: "arguments", mono: true, placeholder: "e.g. -log" },
  ],
  commandLine: (p) => ({
    command: p.executable || `${unrealProjectDir(p.project ?? "")}/Binaries/Win64/${p.target ?? ""}.exe`,
    args: parseArgs(p.arguments ?? ""),
    cwd: null,
  }),
  paramsFrom(c) {
    if (!c.params?.project || !c.params.target) return null;
    return {
      project: c.params.project,
      target: c.params.target,
      arguments: formatArgs(c.args),
      executable: c.command,
    };
  },
};

const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"];
const NPM_COMMANDS = ["run", "test", "start", "install", "ci", "publish", "pack"];

const npm: RunConfigTypeContribution = {
  id: "npm",
  label: "npm",
  icon: "file-npm",
  description: "Run a package.json script",
  defaults: { packageManager: "npm", command: "run" },
  ownsWorkingDirectory: true,
  fields: [
    {
      key: "packageDir",
      label: "package.json directory",
      mono: true,
      browse: "directory",
      placeholder: "Project root",
    },
    { key: "command", label: "Command", control: "select", options: NPM_COMMANDS.map((v) => ({ value: v, label: v })) },
    {
      key: "script",
      label: "Script",
      mono: true,
      required: true,
      visible: (p) => p.command === "run",
      suggestions: (configs) => argsOf(configs, "npm", 1),
    },
    { key: "arguments", label: "Arguments", control: "arguments", mono: true },
    {
      key: "packageManager",
      label: "Package manager",
      control: "select",
      options: PACKAGE_MANAGERS.map((v) => ({ value: v, label: v })),
    },
    {
      key: "nodeInterpreter",
      label: "Node interpreter",
      mono: true,
      browse: "file",
      placeholder: "Project default",
      hint: "The node executable this script runs on; empty uses Settings › Languages & Frameworks › JavaScript Runtime.",
    },
  ],
  commandLine(p) {
    const command = p.command || "run";
    const args = [command, ...(command === "run" ? [p.script ?? ""] : []), ...parseArgs(p.arguments ?? "")];
    const manager = p.packageManager || "npm";
    const executable = p.executable && commandName(p.executable) === manager ? p.executable : manager;
    return { command: executable, args, cwd: p.packageDir?.trim() || null };
  },
  paramsFrom(c) {
    const [command, ...rest] = c.args;
    if (!PACKAGE_MANAGERS.includes(commandName(c.command)) || !command || !NPM_COMMANDS.includes(command)) return null;
    const script = command === "run" ? (rest.shift() ?? "") : "";
    return {
      packageManager: commandName(c.command),
      command,
      script,
      arguments: formatArgs(rest),
      packageDir: dirOf(c.cwd),
      ...(c.command !== commandName(c.command) ? { executable: c.command } : {}),
    };
  },
};

/** Node options whose value is the next argument (`-r ./setup.js`); `-e` / `-p` take code, not a file. */
const NODE_VALUE_OPTIONS = [
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "-e",
  "--eval",
  "-p",
  "--print",
  "--run",
  "--watch-path",
  "--input-type",
  "--inspect-port",
  "--debug-port",
  "--test-reporter",
  "--test-reporter-destination",
  "--env-file-if-exists",
  "--disable-warning",
];

/** `[node options, file, application arguments]` of a Node command line; no file when only options follow. */
export function splitNodeArgs(args: readonly string[]): [string[], string | null, string[]] {
  let i = 0;
  for (let a = args[0]; a?.startsWith("-"); a = args[i]) i += NODE_VALUE_OPTIONS.includes(a) ? 2 : 1;
  const file = args[i];
  return file === undefined ? [[...args], null, []] : [args.slice(0, i), file, args.slice(i + 1)];
}

/** Runs a file with Node.js (or a Node-compatible runner such as tsx): `node <options> <file> <arguments>`. */
const node: RunConfigTypeContribution = {
  id: "node",
  label: "Node.js",
  icon: "file-js",
  description: "Run a JavaScript or TypeScript file with Node.js",
  debugAdapter: "js-debug",
  fields: [
    {
      key: "interpreter",
      label: "Node interpreter",
      mono: true,
      browse: "file",
      placeholder: "Project default",
      hint: "The node executable, or a runner such as tsx; empty uses Settings › Languages & Frameworks › JavaScript Runtime.",
    },
    {
      key: "nodeOptions",
      label: "Node options",
      mono: true,
      placeholder: "e.g. --env-file=.env --max-old-space-size=4096",
    },
    { key: "file", label: "JavaScript file", mono: true, required: true, browse: "file" },
    { key: "arguments", label: "Application arguments", control: "arguments", mono: true },
  ],
  commandLine: (p) => ({
    command: p.interpreter?.trim() || "node",
    args: [...splitJvmArgs(p.nodeOptions), ...(p.file?.trim() ? [p.file.trim()] : []), ...splitJvmArgs(p.arguments)],
  }),
  paramsFrom(c) {
    // `npx tsx …`, test runs and the like keep their own command line.
    if (c.isTest || !["node", "tsx", "ts-node"].includes(commandName(c.command))) return null;
    const [options, file, rest] = splitNodeArgs(c.args);
    // Only a new configuration (params set, still empty) opens without a file; an older bare `node`
    // stays a plain command rather than failing validation. `node --test` and `node -e …` run none.
    if (!file && (c.args.length || !c.params)) return null;
    return {
      ...(c.command !== "node" ? { interpreter: c.command } : {}),
      nodeOptions: formatArgs(options),
      file: file ?? "",
      arguments: formatArgs(rest),
    };
  },
};

const BUN_COMMANDS = ["run", "test"];

const bun: RunConfigTypeContribution = {
  id: "bun",
  label: "Bun",
  icon: "file-bun",
  description: "Run a TypeScript or JavaScript file with Bun",
  defaults: { packageManager: "bun", command: "run" },
  ownsWorkingDirectory: true,
  fields: [
    { key: "packageDir", label: "Working directory", mono: true, browse: "directory", placeholder: "Project root" },
    { key: "command", label: "Command", control: "select", options: BUN_COMMANDS.map((v) => ({ value: v, label: v })) },
    {
      key: "script",
      label: "Script",
      mono: true,
      required: true,
      visible: (p) => p.command === "run",
      suggestions: (configs) => argsOf(configs, "bun", 1),
    },
    { key: "arguments", label: "Arguments", control: "arguments", mono: true },
  ],
  commandLine(p) {
    const command = p.command || "run";
    const args = [command, ...(command === "run" ? [p.script ?? ""] : []), ...parseArgs(p.arguments ?? "")];
    const manager = p.packageManager || "bun";
    const executable = p.executable && commandName(p.executable) === manager ? p.executable : manager;
    return { command: executable, args, cwd: p.packageDir?.trim() || null };
  },
  paramsFrom(c) {
    const [command, ...rest] = c.args;
    if (commandName(c.command) !== "bun" || !command || !BUN_COMMANDS.includes(command)) return null;
    const script = command === "run" ? (rest.shift() ?? "") : "";
    return {
      packageManager: commandName(c.command),
      command,
      script,
      arguments: formatArgs(rest),
      packageDir: dirOf(c.cwd),
      ...(c.command !== commandName(c.command) ? { executable: c.command } : {}),
    };
  },
};

function wrapperCommand(unix: string, windows: string, plain: string, wrapper: boolean): string {
  if (!wrapper) return plain;
  return isWindows() ? windows : `./${unix}`;
}

function buildToolType(
  id: string,
  label: string,
  icon: string,
  tasks: { label: string; description: string },
  wrapper: { unix: string; windows: string; plain: string; label: string; byDefault: boolean },
  jvm: ForkedJvm,
): RunConfigTypeContribution {
  return {
    id,
    label,
    icon,
    description: tasks.description,
    defaults: wrapper.byDefault ? { wrapper: "true" } : {},
    ownsWorkingDirectory: true,
    fields: [
      { key: "projectDir", label: tx`${label} project`, mono: true, browse: "directory", placeholder: "Project root" },
      {
        key: "tasks",
        label: tasks.label,
        mono: true,
        required: true,
        suggestions: (configs) => argsOf(configs, id, 0),
      },
      { key: "arguments", label: "Arguments", control: "arguments", mono: true },
      ...jvm.fields,
      { key: "wrapper", label: wrapper.label, control: "checkbox" },
    ],
    commandLine: (p) => ({
      command:
        p.executable && commandName(p.executable) === (on(p.wrapper) ? wrapper.unix : wrapper.plain)
          ? p.executable
          : wrapperCommand(wrapper.unix, wrapper.windows, wrapper.plain, on(p.wrapper)),
      args: [...parseArgs(p.tasks ?? ""), ...parseArgs(p.arguments ?? ""), ...jvm.args(p)],
      cwd: p.projectDir?.trim() || null,
    }),
    ...(jvm.prepareLaunch ? { prepareLaunch: jvm.prepareLaunch } : {}),
    paramsFrom(c) {
      const name = commandName(c.command);
      const usesWrapper = name === wrapper.unix;
      if (!usesWrapper && name !== wrapper.plain) return null;
      return {
        executable: c.command,
        projectDir: dirOf(c.cwd),
        tasks: formatArgs(c.args),
        arguments: "",
        ...(usesWrapper ? { wrapper: "true" } : {}),
      };
    },
  };
}

const gradle = buildToolType(
  "gradle",
  "Gradle",
  "file-gradle",
  { label: "Tasks", description: "Run Gradle tasks" },
  {
    unix: "gradlew",
    windows: "gradlew.bat",
    plain: "gradle",
    label: "Use the Gradle wrapper",
    byDefault: true,
  },
  gradleForkedJvm,
);

const maven = buildToolType(
  "maven",
  "Maven",
  "file-maven",
  { label: "Goals", description: "Run Maven goals" },
  {
    unix: "mvnw",
    windows: "mvnw.cmd",
    plain: "mvn",
    label: "Use the Maven wrapper",
    byDefault: false,
  },
  mavenForkedJvm,
);

const compound: RunConfigTypeContribution = {
  id: COMPOUND,
  label: "Compound",
  icon: "gutter-run-all",
  description: "Run or debug several configurations together",
  fields: [],
  commandLine: () => null,
};

/**
 * pytest: what comes after the `pytest` invocation — a target (directory, file,
 * test id) and options. The command itself is one word (`pytest`, `uv`,
 * `.venv/bin/pytest`, `python`), the runner args its leading arguments
 * (`run pytest`, `-m pytest`, none).
 */
const pytest: RunConfigTypeContribution = {
  id: "pytest",
  label: "pytest",
  icon: "file-python",
  description: "Run pytest tests",
  defaults: { command: "pytest" },
  debugAdapter: "debugpy",
  fields: [
    {
      key: "command",
      label: "Command",
      mono: true,
      placeholder: "pytest",
      required: true,
      hint: "e.g. pytest, uv, poetry, .venv/bin/pytest, python",
    },
    {
      key: "runnerArgs",
      label: "Runner arguments",
      mono: true,
      placeholder: "run pytest",
      hint: "e.g. `run pytest` for uv/poetry, `-m pytest` for python; empty calls the command itself",
    },
    {
      key: "target",
      label: "Target",
      mono: true,
      placeholder: "tests",
      hint: "Directory, file or test id; empty runs the whole suite",
    },
    { key: "options", label: "pytest options", mono: true, placeholder: "e.g. -x -q --tb=short" },
  ],
  commandLine(p) {
    const args = parseArgs(p.runnerArgs ?? "");
    if (p.target?.trim()) args.push(...parseArgs(p.target.trim()));
    args.push(...parseArgs(p.options ?? ""));
    return { command: p.command?.trim() || "pytest", args };
  },
  paramsFrom(c) {
    if (c.kind !== "pytest") return null;
    // The runner part (`run pytest`, `-m pytest`, none when the command is
    // pytest itself); what follows is the target and pytest options.
    const m = c.args.indexOf("-m");
    const runner =
      c.args[0] === "run" && c.args[1] === "pytest"
        ? 2
        : m >= 0 && c.args[m + 1] === "pytest"
          ? m + 2
          : commandName(c.command) === "pytest"
            ? 0
            : null;
    if (runner === null) return null;
    const rest = c.args.slice(runner);
    const [target, ...options] = rest;
    return {
      command: c.command,
      runnerArgs: formatArgs(c.args.slice(0, runner)),
      target: target && !target.startsWith("-") ? formatArgs([target]) : "",
      options: formatArgs(target && !target.startsWith("-") ? options : rest),
    };
  },
};

export const BUILTIN_TYPES: readonly RunConfigTypeContribution[] = [
  {
    id: UNITY_CONFIG_KIND,
    label: "Unity Editor",
    icon: "attach-to-process",
    debugOnly: true,
    fields: [],
    commandLine: () => null,
  },
  unityConsoleType,
  unityTestType,
  shell,
  program,
  npm,
  node,
  bun,
  cypressType,
  gradle,
  maven,
  godot,
  flutterType,
  xcodeType,
  androidType,
  unreal,
  unrealProgram,
  pythonType,
  pytest,
  unittestType,
  doctestType,
  rubyScriptType,
  rakeType,
  rspecType,
  djangoTestType,
  djangoServerType,
  flaskType,
  fastapiType,
  celeryType,
  sphinxType,
  phpunitType,
  dotnetProjectType,
  dotnetTestType,
  goBuildType,
  goTestType,
  cargoType,
  applicationType,
  jarApplicationType,
  springBootType,
  tomcatType,
  compound,
];

export function registerBuiltinTypes(): () => void {
  const disposers = BUILTIN_TYPES.map(registerRunConfigType);
  return () => disposers.forEach((d) => d());
}

export function typeFor(kind: string): RunConfigTypeContribution | undefined {
  return useRunConfigTypes.getState().types.get(kind);
}

/** Resolves the contribution for `config`, matching `kind: "plugin"` entries via `matches`. */
export function typeForConfig(
  config: Pick<RunConfig, "id" | "kind">,
  map = useRunConfigTypes.getState().types,
): RunConfigTypeContribution | undefined {
  const exact = map.get(config.kind);
  if (exact) return exact;
  if (config.kind === "plugin" && config.id.startsWith("plugin:")) {
    for (const t of map.values()) {
      if (t.matches?.(config as RunConfig)) return t;
    }
  }
  return undefined;
}

/** Only Debug applies to `c` (Remote JVM Debug, Go Remote…): it attaches and launches no process. */
export const isDebugOnly = (c: Pick<RunConfig, "kind">, type = typeFor(c.kind)) => !!type?.debugOnly;

/**
 * The params the type form edits for `config`: its own, else derived from its command
 * line; null when the type can't reproduce that command line (edited as a plain command).
 */
export function formParams(config: RunConfig, type = typeForConfig(config)): Record<string, string> | null {
  if (!type) return null;
  if (type.customForm) return { ...(config.params ?? {}) };
  if (config.params && Object.keys(config.params).length && (type.id !== "go" || config.params.goKind))
    return { ...config.params };
  if (type.id === COMPOUND) return {};
  // No command line to fall back to: the form stays, and an emptied field shows as required.
  if (type.debugOnly || type.noProcess) return { ...config.params };
  const derived = type.paramsFrom?.(config);
  if (!derived) return null;
  // Only when the form reproduces exactly what runs today.
  const line = type.commandLine(derived);
  if (!line) return null;
  if (type.id === "go") return derived;
  const sameCwd = !type.ownsWorkingDirectory || (line.cwd ?? null) === (config.cwd ?? null);
  return line.command === config.command && formatArgs(line.args) === formatArgs(config.args) && sameCwd
    ? derived
    : null;
}

/** `config` with `params` and the command line (and stop command) they produce. */
export function withParams(config: RunConfig, params: Record<string, string>, type = typeFor(config.kind)): RunConfig {
  const line = type?.commandLine(params);
  const { stopCommand: _previous, ...rest } = config;
  const testFields = type?.isTest ? { isTest: true } : {};
  if (!line) {
    if (type?.customForm) return { ...rest, ...testFields, params };
    return { ...rest, ...testFields, params, command: "", args: [] };
  }
  return {
    ...rest,
    ...(config.kind === "dotnet" && config.beforeLaunch === undefined
      ? { beforeLaunch: [{ kind: "dotnetBuild", target: "" }] }
      : {}),
    ...(type?.isTest ||
    config.kind === "cypress" ||
    config.kind === "dotnet-test" ||
    config.kind === "django-test" ||
    config.kind === "unittest" ||
    config.kind === "doctest" ||
    config.kind === "phpunit" ||
    config.kind === "junit" ||
    config.kind === "rspec"
      ? { isTest: true }
      : {}),
    params: params.goKind ? { ...params, programArgv: JSON.stringify(parseArgs(params.programArgs ?? "")) } : params,
    ...(config.kind === "go-test" && !config.id.startsWith("template:") ? { kind: "go" } : {}),
    ...(params.goKind ? { isTest: params.goKind === "test" } : {}),
    ...(type?.id === "cargo" && isCargoTest(config.args) !== isCargoTest(line.args)
      ? { isTest: isCargoTest(line.args) }
      : {}),
    command: line.command,
    args: line.args,
    // "Use classpath of module": the chosen module; else it is found again for another main class.
    ...(isJvmApplication(config) && params.module
      ? { module: params.module === ROOT_MODULE ? "" : params.module }
      : isJvmApplication(config) && parseJavaArgs(config.args).mainClass !== parseJavaArgs(line.args).mainClass
        ? { module: undefined }
        : {}),
    ...(type?.ownsWorkingDirectory ? { cwd: line.cwd ?? null } : {}),
    ...(line.stop ? { stopCommand: line.stop } : {}),
    ...(line.setEnv ? { env: withEnv(config.env, line.setEnv) } : {}),
  };
}

function withEnv(env: Readonly<Record<string, string>>, set: Readonly<Record<string, string | null>>) {
  const out = { ...env };
  for (const [key, value] of Object.entries(set)) {
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return out;
}

/** Whether "Emulate terminal in output console" applies to `config`. */
export function terminalApplies(config: RunConfig, type = typeFor(config.kind)): boolean {
  return config.kind !== COMPOUND && !config.isTest && type?.terminal !== false && !type?.debugOnly;
}

/** Required params that are empty and values the field rejects, by key. */
export function missingParams(config: RunConfig, type = typeFor(config.kind)): Record<string, string> {
  const out: Record<string, string> = {};
  const params = formParams(config, type);
  if (!type || !params) return out;
  for (const f of type.fields) {
    if (f.control === "output" || !(f.visible?.(params) ?? true)) continue;
    const value = params[f.key]?.trim() ?? "";
    if (f.required && !value) out[f.key] = `${f.label} is required`;
    else if (value && f.validate) {
      const error = f.validate(value, params);
      if (error) out[f.key] = error;
    }
  }
  return out;
}

/** Template keys copied onto a new configuration ("Edit configuration templates…"). */
const TEMPLATE_KEYS = [
  "env",
  "cwd",
  "isTest",
  "debugAdapter",
  "allowParallel",
  "includeSystemEnv",
  "envFiles",
  "stdinFile",
  "outputFile",
  "beforeLaunch",
  "showOnStdout",
  "showOnStderr",
  "openToolWindow",
  "focusToolWindow",
  "emulateTerminal",
  "elevated",
  "target",
  "composeOverride",
] as const satisfies ReadonlyArray<keyof RunConfig>;

export const templateId = (kind: string) => `template:${kind}`;

/** An empty template for `type` (what a new configuration gets without one). */
export function blankTemplate(type: RunConfigTypeContribution): RunConfig {
  return withParams(
    {
      id: templateId(type.id),
      name: type.label,
      kind: type.id,
      command: "",
      args: [],
      cwd: null,
      env: {},
      detected: false,
      isTest: false,
      debugAdapter: type.debugAdapter ?? null,
    },
    newConfigDefaults(type),
    type,
  );
}

function newConfigDefaults(type: RunConfigTypeContribution): Record<string, string> {
  const defaults = { ...type.defaults };
  if (type.id === "gradle" && useProject.getState().settings?.languages?.java?.gradle?.distribution === "local") {
    defaults.wrapper = "false";
  }
  return defaults;
}

/** A new configuration of `type`, with the type's defaults and then its template applied. */
export function newConfigOfType(
  type: RunConfigTypeContribution,
  configs: readonly RunConfig[],
  template?: RunConfig | null,
  folder?: string | null,
): RunConfig {
  const base: RunConfig = {
    id: uid(),
    name: uniqueName("Unnamed", configs),
    kind: type.id,
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
    local: true,
    ...(folder ? { folder } : {}),
  };
  // New Shell Script and npm configurations run in a terminal by default so interactive prompts work.
  if (type.id === "shell" || type.id === "npm") base.emulateTerminal = true;
  const copied: Partial<RunConfig> = {};
  if (template) {
    for (const key of TEMPLATE_KEYS) {
      const v = template[key];
      if (v !== undefined) (copied as Record<string, unknown>)[key] = structuredClone(v);
    }
    if (type.customForm) {
      if (template.command) copied.command = template.command;
      if (template.args.length) copied.args = [...template.args];
      if (template.stopCommand !== undefined) copied.stopCommand = template.stopCommand;
    }
  }
  const params = { ...newConfigDefaults(type), ...(template?.params ?? {}) };
  const next = withParams({ ...base, ...copied }, params, type);
  return type.debugAdapter ? { ...next, debugAdapter: type.debugAdapter } : next;
}
