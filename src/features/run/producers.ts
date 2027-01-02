/**
 * Run-context producers (IDEA's `RunConfigurationProducer`s): the temporary
 * configuration that runs the element at the caret (a test, a test class, a
 * main function), the file (`node hi.js`, `python3 hi.py`, `go run hi.go`,
 * `rustc` + run …) or a test directory. Pure: runtimes come in through a
 * `ToolEnv`; menus produce with `OPTIMISTIC` (names only), launches with the
 * located tools (`runtimes.ts`).
 *
 * Files outside the project (scratches) run from their own directory with
 * globally installed tools.
 */
import type { CargoTarget, RunConfig } from "@/platform/ipc";
import { cargoTestArgs } from "./cargoType";
import { ipcPath, isAbsolutePath, isSameOrInside } from "@/platform/paths";
import { isTestPath } from "@/platform/languageSettings";
import { currentRoots } from "@/platform/projectRoots";
import { applicationConfig, isPlainJava, jvmModuleDir } from "./application";
import { gradleTestFolder, inGradleModule, androidTestUnavailable } from "./gradleModuleTests";
import { formatArgs } from "./configs";
import { goGenerateConfig } from "./goGenerate";
import { goTestParts } from "./goArguments";
import {
  allClosest,
  cargoDirTarget,
  cargoRoots,
  contextConfig,
  doctestConfig,
  fileRole,
  mainConfigFor,
  implicitPythonTests,
  projectPython,
  PYTHON_KINDS,
  testBasesFor,
  testConfigFor,
  relToCwd as relativeToCwd,
} from "./context";
import { pythonTestRunner } from "@/platform/pythonTestRunner";
import { djangoLabel, djangoTestsOf, hasDjangoTests } from "./djangoTypes";
import { dotnetProjectProduction, isDotnetProjectFile } from "./dotnetTypes";
import { firstTopLevelType, scanJvmTargets, simpleClassName } from "./jvmTargets";
import { isWindows } from "./jvmTypes";
import { inheritedRunTargets } from "./inheritedMain";
import { mavenPackagePattern, withMavenTests } from "./mavenTests";
import { escapeRegExp } from "./testing/rerun";
import { pytestSelection } from "./testing/pytest";
import { unittestSelection } from "./testing/pythonUnittest";
import { rspecSelection } from "./rubyTypes";
import { CPP_FRAMEWORKS, cppTestDeclarations, cppTestFilter, cppTestInstances, type CppFramework } from "./testing/cpp";
import {
  detectRunTargets,
  goFuzzConfig,
  targetConfig,
  targetLanguage,
  hasDoctests,
  specsInSpecDirectory,
  testsInTestDirectory,
  swiftPackageDir,
  swiftTargets,
  zigTargets,
  type RunTarget,
} from "./targets";
import { tx } from "@/platform/i18n";

export interface LocatedTool {
  path: string | null;
  version: string | null;
}

export interface ToolEnv {
  /** `undefined`: unknown (no lookup) → the bare name, resolved at launch; `null`: not installed. */
  tool(name: string): LocatedTool | null | undefined;
  /** Where single source files are compiled to. */
  compileDir: string;
  /** macOS SDK for `clang -isysroot`, so newer compilers don't pick an uninstalled SDK by target version. */
  macosSysroot?: string | null;
  /** Windows: compile-and-run lines are for `cmd /c` (quoting, `.exe`, `mkdir`). */
  windows?: boolean;
  /** The project interpreter from settings (Python). */
  python?: string | null;
  /** The PHP interpreter chosen in settings (else the `php` on `PATH`). */
  php?: string | null;
  /** The project JDK's `java` launcher (Java single files run and compile on it). */
  java?: string | null;
  /** Run JavaScript / TypeScript with Deno / Bun: the project has `deno.json(c)` / `bun.lock(b)`, or `preferred`. */
  deno?: boolean;
  bun?: boolean;
  /** Deno / Bun was chosen as the preferred runtime, so it also runs files outside the project. */
  preferred?: boolean;
}

/** Names only: every tool unknown. */
export const OPTIMISTIC: ToolEnv = { tool: () => undefined, compileDir: "/tmp/openidea-run" };

export interface ContextInput {
  /** Absolute path of the file or directory. */
  path: string;
  /** Project root (null without a project). */
  root: string | null;
  configs: readonly RunConfig[];
  /** File text (at least the first 20 000 characters) when known. */
  content?: string;
  /** Go: the module path of a module directory (`go.mod`), when known. */
  goModule?: (dir: string) => string | null | undefined;
  /** Cargo entry points for the source file, when metadata is available. */
  cargoTargets?: (file: string) => readonly CargoTarget[] | undefined;
  /** Python: whether a directory is a package (`__init__.py`), when known. */
  pythonPackage?: (dir: string) => boolean | undefined;
  /** 0-based caret line: the element at the caret wins over the file. */
  line?: number;
  /**
   * Absolute folders outside `root` that belong to the project (IDEA's module content
   * roots: `includeFlat` Gradle modules, Project Structure roots); their files run like
   * the project's own, through its build.
   */
  contentRoots?: readonly string[];
}

export interface Missing {
  title: string;
  body: string;
}

export interface Produced {
  /** Configuration name, as in "Run '<name>'". */
  name: string;
  scope: "element" | "file" | "directory";
  config?: RunConfig;
  /** The runtime is not installed: what to install. */
  missing?: Missing;
  /** Compiled single files: build `build`, then debug `config` (the binary). */
  debug?: { build: RunConfig; config: RunConfig };
  /** Among several choices: the configuration it derives from (`npm run test:unit`). */
  detail?: string;
  /** Stable identity of the test configuration before narrowing it to a file or element. */
  baseId?: string;
}

// ---------------------------------------------------------------------------
// Paths

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) || "/" : "");
const stemOf = (p: string) => baseName(p).replace(/\.[^.]+$/, "");

function inProject(path: string, root: string | null): boolean {
  return !!root && (path === root || path.startsWith(root + "/"));
}

function relTo(path: string, root: string | null): string {
  return root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

function scopedInput<T extends Pick<ContextInput, "root" | "configs">>(input: T): T {
  const root = input.root && ipcPath(input.root).replace(/\/+$/, "");
  if (!root) return input;
  const relative = (value: string) => {
    const path = ipcPath(value);
    return path === root ? "" : path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
  };
  return {
    ...input,
    configs: input.configs.map((c) => ({
      ...c,
      cwd: c.cwd == null ? c.cwd : relative(c.cwd),
      ...(c.module == null ? {} : { module: relative(c.module) }),
      ...(c.kind.startsWith("dotnet") && c.params?.project
        ? { params: { ...c.params, project: relative(c.params.project) } }
        : {}),
      ...(c.kind === "go" && c.params?.module != null
        ? { params: { ...c.params, module: relative(c.params.module) } }
        : {}),
    })),
  };
}

/** Short stable hash, so compiled binaries of same-named files don't collide. */
function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** One word for the platform shell: POSIX `sh` quoting, or `cmd`'s double quotes. */
export function shellWord(s: string, windows = false): string {
  if (!windows) return formatArgs([s]);
  if (s === "") return '""';
  return /[\s"&|<>^(),;=%!']/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A command for the platform shell; `cmd` runs a batch file (`kotlinc.bat`) with `call` so `&&` sees its exit code. */
function shellLine(words: readonly string[], windows = false): string {
  const line = words.map((w) => shellWord(w, windows)).join(" ");
  return windows && /\.(bat|cmd)$/i.test(words[0] ?? "") ? `call ${line}` : line;
}

/** A path for the platform shell (backslashes for `cmd`). */
const nativePath = (p: string, windows = false) => (windows ? p.replace(/\//g, "\\") : p);

/** Creates `dir` (with parents) if missing, as a shell command. */
function mkdirLine(dir: string, windows = false): string {
  if (!windows) return `mkdir -p ${shellWord(dir)}`;
  const d = shellWord(nativePath(dir, true), true);
  return `(if not exist ${d} mkdir ${d})`;
}

/** Absolute directory of a configuration's working directory (a Go module). */
export function goModuleDir(root: string, cwd: string | null): string {
  const rel = (cwd ?? "").replace(/^\.(?:\/|$)/, "").replace(/\/+$/, "");
  if (rel.startsWith("/") || /^[A-Za-z]:\//.test(rel)) return rel;
  return rel ? `${root}/${rel}` : root;
}

/**
 * GoLand's names for `go test` configurations: `go test <package>` and
 * `TestFoo in <package>`, the package being its import path (module path from
 * `go.mod`), else the `package` clause or directory.
 */
export function goTestNamed(
  config: RunConfig,
  input: Pick<ContextInput, "root" | "content" | "goModule">,
  test?: string,
): RunConfig {
  if (config.kind !== "go" || config.args[0] !== "test") return config;
  const pkgArg = goTestParts(config.args).targets[0] ?? ".";
  const recursive = /(^|\/)\.\.\.$/.test(pkgArg);
  const dir = pkgArg.replace(/\/?\.\.\.$/, "").replace(/^\.(?:\/|$)/, "");
  const module = input.root
    ? input.goModule?.(goModuleDir(input.root, config.params?.module ?? config.cwd))
    : undefined;
  const clause = /^\s*package\s+(\w+)/m.exec(input.content ?? "")?.[1];
  const base = module ? (dir ? `${module}/${dir}` : module) : (clause ?? (dir || "."));
  const pkg = recursive ? `${base}/...` : base;
  return { ...config, name: test ? `${test} in ${pkg}` : `go test ${pkg}` };
}

// ---------------------------------------------------------------------------
// Languages

export type ScriptLanguage =
  | "js"
  | "ts"
  | "python"
  | "shell"
  | "bat"
  | "ruby"
  | "php"
  | "perl"
  | "lua"
  | "r"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "kotlin-script"
  | "swift"
  | "c"
  | "cpp"
  | "dart"
  | "elixir"
  | "escript"
  | "scala"
  | "zig"
  | "shebang";

/** `#!/usr/bin/env -S deno run` → `["deno", "run"]`; `#!/bin/zsh -f` → `["/bin/zsh", "-f"]`. */
export function shebang(content: string | undefined): string[] | null {
  const m = /^#!\s*(\S+)(.*)$/m.exec(content?.split("\n", 1)[0] ?? "");
  if (!m) return null;
  const rest = m[2]!.trim().split(/\s+/).filter(Boolean);
  if (/(^|\/)env$/.test(m[1]!)) {
    const args = rest[0] === "-S" ? rest.slice(1) : rest.filter((a) => !a.startsWith("-"));
    return args.length ? args : null;
  }
  return [m[1]!, ...rest];
}

const interpreterName = (cmd: string) => baseName(ipcPath(cmd)).replace(/\.exe$/, "");

export function scriptLanguage(path: string, content?: string): ScriptLanguage | null {
  const name = baseName(path);
  if (/\.[cm]?js$/.test(name)) return "js";
  if (/\.[cm]?ts$/.test(name) && !/\.d\.[cm]?ts$/.test(name)) return "ts";
  if (/\.pyw?$/.test(name)) return "python";
  if (/\.(sh|bash|zsh)$/.test(name)) return "shell";
  if (/\.(bat|cmd)$/i.test(name)) return "bat";
  if (/\.rb$/.test(name)) return "ruby";
  if (/\.php$/.test(name)) return "php";
  if (/\.pl$/.test(name)) return "perl";
  if (/\.lua$/.test(name)) return "lua";
  if (/\.[rR]$/.test(name)) return "r";
  if (/\.go$/.test(name)) return "go";
  if (/\.rs$/.test(name)) return "rust";
  if (/\.java$/.test(name)) return "java";
  if (/\.kt$/.test(name)) return "kotlin";
  if (/\.kts$/.test(name) && !/\.gradle\.kts$/.test(name)) return "kotlin-script";
  if (/\.swift$/.test(name)) return "swift";
  if (/\.c$/.test(name)) return "c";
  if (/\.(cpp|cc|cxx|c\+\+)$/.test(name)) return "cpp";
  if (/\.dart$/.test(name)) return "dart";
  if (/\.exs$/.test(name)) return "elixir";
  if (/\.escript$/.test(name)) return "escript";
  if (/\.(scala|sc)$/.test(name)) return "scala";
  if (/\.zig$/.test(name)) return "zig";
  if (!name.includes(".") && shebang(content)) return "shebang";
  return null;
}

/** Tools a file of `lang` may run with, in preference order. */
export function toolsFor(lang: ScriptLanguage, content?: string): string[] {
  switch (lang) {
    case "js":
      return ["node", "deno", "bun"];
    case "ts":
      return ["node", "tsx", "ts-node", "deno", "bun"];
    case "python":
      return ["python3", "python"];
    case "shell":
    case "shebang": {
      const sb = shebang(content);
      const fromShebang = sb ? [interpreterName(sb[0]!)] : [];
      return [...fromShebang, ...(lang === "shell" ? ["bash", "zsh", "sh"] : [])].filter(
        (n, i, all) => all.indexOf(n) === i,
      );
    }
    case "bat":
      return [];
    case "ruby":
      return ["ruby"];
    case "php":
      return ["php"];
    case "perl":
      return ["perl"];
    case "lua":
      return ["lua"];
    case "r":
      return ["Rscript"];
    case "go":
      return ["go"];
    case "rust":
      return ["rustc"];
    case "java":
      return ["java"];
    case "kotlin":
      return ["kotlinc"];
    case "kotlin-script":
      return ["kotlin", "kotlinc"];
    case "swift":
      return ["swift"];
    case "c":
      return ["clang", "gcc", "cc"];
    case "cpp":
      return ["clang++", "g++", "c++"];
    case "dart":
      return ["dart"];
    case "elixir":
      return ["elixir"];
    case "escript":
      return ["escript"];
    case "scala":
      return ["scala-cli"];
    case "zig":
      return ["zig"];
  }
}

/** Install suggestions for a missing runtime. */
const INSTALL: Record<string, string> = {
  js: "Install Node.js from https://nodejs.org (or `brew install node`).",
  python: "Install Python (`brew install python`) or choose an interpreter in Settings › Python Interpreter.",
  ruby: "Install Ruby (`brew install ruby`).",
  php: "Install PHP (`brew install php`) or choose an interpreter in Settings › Languages & Frameworks › PHP.",
  perl: "Install Perl (`brew install perl`).",
  lua: "Install Lua (`brew install lua`).",
  r: "Install R (`brew install r`) so that `Rscript` is on the PATH.",
  go: "Install Go from https://go.dev/dl (or `brew install go`).",
  rust: "Install Rust with rustup: https://rustup.rs",
  java: "Install a JDK 11+ (`brew install openjdk`), or download one in Settings › Languages & Frameworks › Java (Project JDK › Download JDK…).",
  kotlin:
    "Install the Kotlin compiler (`brew install kotlin`, or https://kotlinlang.org/docs/command-line.html) so that `kotlinc` is on the PATH.",
  "kotlin-script": "Install Kotlin (`brew install kotlin`).",
  swift: "Install the Xcode command line tools (`xcode-select --install`).",
  c: "Install a C compiler: `xcode-select --install` (clang) or `brew install gcc`.",
  cpp: "Install a C++ compiler: `xcode-select --install` (clang++) or `brew install gcc`.",
  dart: "Install the Dart SDK (`brew install dart-sdk`).",
  elixir: "Install Elixir (`brew install elixir`).",
  escript: "Install Erlang/OTP (`brew install erlang`).",
  scala: "Install Scala CLI (`brew install Virtuslab/scala-cli/scala-cli`).",
  zig: "Install Zig from https://ziglang.org/download (or `brew install zig`).",
  shell: "Install the shell named in the script's #! line.",
  shebang: "Install the interpreter named in the script's #! line.",
};

const LANGUAGE_NAMES: Partial<Record<ScriptLanguage, string>> = {
  js: "Node.js",
  ts: "TypeScript",
  python: "Python",
  r: "R",
  go: "Go",
  rust: "rustc",
  java: "Java",
  kotlin: "The Kotlin compiler",
  "kotlin-script": "Kotlin",
  c: "A C compiler",
  cpp: "A C++ compiler",
  scala: "Scala CLI",
  zig: "Zig",
};

function missing(lang: ScriptLanguage, file: string, tools: string[]): Missing {
  const what = LANGUAGE_NAMES[lang] ?? tools[0] ?? lang;
  return {
    title: tx`Cannot run '${file}'`,
    body: `${what} was not found (looked for ${tools.map((t) => `\`${t}\``).join(", ")}). ${INSTALL[lang] ?? ""}`.trim(),
  };
}

/** First available tool: its path (bare name when unknown), or null when none is installed. */
function pick(env: ToolEnv, names: readonly string[]): { name: string; command: string; tool?: LocatedTool } | null {
  for (const name of names) {
    const t = env.tool(name);
    if (t === undefined) return { name, command: name };
    if (t?.path) return { name, command: t.path, tool: t };
  }
  return null;
}

/**
 * The `java` launcher a Project JDK setting (`languages.java.jdk`) names: the setting is a JDK
 * home, its `bin`, or the launcher itself. Relative values are relative to the project root.
 * Null when no JDK is set.
 */
export function projectJavaLauncher(
  jdk: string | null | undefined,
  root: string | null,
  windows: boolean,
): string | null {
  const value = jdk?.trim();
  if (!value) return null;
  const path = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const relative = !isAbsolutePath(value);
  const base = relative && root ? `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/${path}` : path;
  if (/\/java(\.exe)?$/i.test(base)) return base;
  return `${/\/bin$/i.test(base) ? base : `${base}/bin`}/java${windows ? ".exe" : ""}`;
}

/** `major.minor` of a version string, or null. */
function semver(v: string | null | undefined): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Node's built-in TypeScript support: unflagged on 23.6+ and 22.18+, behind
 * `--experimental-strip-types` on 22.6–22.17 and 23.0–23.5, none before.
 */
export function nodeTypeStripping(version: string | null | undefined): "native" | "flag" | null {
  const v = semver(version);
  if (!v) return null;
  const [major, minor] = v;
  if (major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18)) return "native";
  if ((major === 22 && minor >= 6) || major === 23) return "flag";
  return null;
}

// ---------------------------------------------------------------------------
// File-level producers

interface FileSite {
  /** Id path (project-relative inside the project). */
  idPath: string;
  /** File argument and working directory: project-relative from the root, or the file name from its directory. */
  arg: string;
  cwd: string | null;
  file: string;
  inProject: boolean;
}

/** In the project folder or one of its content roots: run through the project's build. */
function isProjectPath(input: Pick<ContextInput, "path" | "root" | "contentRoots">): boolean {
  if (!input.root) return false;
  return [input.root, ...(input.contentRoots ?? [])].some((r) => inProject(input.path, r));
}

function site(input: ContextInput): FileSite {
  const inside = isProjectPath(input);
  const rel = relTo(input.path, input.root);
  const language = scriptLanguage(input.path, input.content);
  const kinds: Record<string, string[]> = {
    js: ["npm", "deno", "bun", "node"],
    ts: ["npm", "deno", "bun", "node"],
    python: PYTHON_KINDS,
    ruby: ["ruby", "rake", "rspec"],
    php: ["php", "phpunit", "composer"],
    zig: ["zig", "zig-application"],
    dart: ["flutter"],
  };
  const owner =
    inside && language
      ? allClosest(
          input.configs.filter((c) => kinds[language]?.includes(c.kind)),
          rel,
        )[0]
      : undefined;
  return {
    idPath: rel,
    arg: inside ? (owner ? relativeToCwd(rel, owner) : rel) : baseName(input.path),
    cwd: inside ? owner?.cwd || null : dirName(input.path),
    file: baseName(input.path),
    inProject: inside,
  };
}

function fileConfig(
  s: FileSite,
  kind: string,
  command: string,
  args: string[],
  debugAdapter: string | null = null,
): RunConfig {
  return {
    id: `context:file:${s.idPath}`,
    name: s.file,
    kind,
    command,
    args,
    cwd: s.cwd,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter,
    // A script reads and prompts like it would in a shell: run it in a terminal (a PTY, TERM set).
    ...(kind === "shell" ? { emulateTerminal: true } : {}),
  };
}

const PYTHON_RELATIVE_IMPORT = /^\s*from\s+\.+[\w.]*\s+import\b/m;

/** Whether Python source imports relatively (`from .models import X`): it only runs as a module. */
export function hasRelativeImports(content: string | undefined): boolean {
  return !!content && PYTHON_RELATIVE_IMPORT.test(content);
}

/**
 * A module with relative imports, run as `python -m package.module` from the directory above
 * its top package (its own directory is a package for the import, `__init__.py` or not).
 */
function pythonModule(input: ContextInput): { name: string; dir: string } | null {
  if (!hasRelativeImports(input.content)) return null;
  let top = dirName(input.path);
  for (let up = dirName(top); up && up !== top && input.pythonPackage?.(up); up = dirName(up)) top = up;
  const dir = dirName(top);
  if (!dir || dir === top) return null;
  const parts = input.path
    .slice(dir === "/" ? 1 : dir.length + 1)
    .replace(/\.py$/, "")
    .split("/");
  if (parts.length > 1 && (parts.at(-1) === "__init__" || parts.at(-1) === "__main__")) parts.pop();
  return { name: parts.join("."), dir };
}

/** Python: the interpreter from settings, the detected project interpreter, then `python3` on the PATH. */
function pythonCommand(input: ContextInput, env: ToolEnv, s: FileSite): { command: string; prefix: string[] } | null {
  if (env.python) return { command: env.python, prefix: [] };
  const py = projectPython([...input.configs], relTo(input.path, input.root));
  if (py) {
    // A venv-relative interpreter is relative to the project root.
    const owner = allClosest(
      input.configs.filter((c) => PYTHON_KINDS.includes(c.kind)),
      relTo(input.path, input.root),
    )[0];
    const cwd = owner?.cwd ?? "";
    const relativeCommand = /[\\/]/.test(py.command) && !isAbsolutePath(py.command);
    const command =
      relativeCommand && cwd
        ? `${goModuleDir(input.root ?? "", cwd)}/${py.command.replace(/^\.\//, "")}`
        : !s.inProject && input.root && relativeCommand
          ? `${input.root}/${py.command.replace(/^\.\//, "")}`
          : py.command;
    return { command, prefix: py.prefix };
  }
  const t = pick(env, ["python3", "python"]);
  return t ? { command: t.command, prefix: [] } : null;
}

/** `command` for a run in another directory: a venv-relative interpreter is relative to the project root. */
function fromProjectRoot(command: string, root: string | null): string {
  return root && /[\\/]/.test(command) && !isAbsolutePath(command) ? `${root}/${command}` : command;
}

/** A Python script runs in its own directory, where it finds the files next to it. */
function pythonScript(input: ContextInput, s: FileSite, py: { command: string; prefix: string[] }): RunConfig {
  const dir = dirName(input.path);
  const atRoot = dir === input.root;
  return {
    ...fileConfig(
      s,
      "python",
      atRoot ? py.command : fromProjectRoot(py.command, input.root),
      [...py.prefix, s.file],
      "debugpy",
    ),
    cwd: atRoot ? null : relTo(dir, input.root),
  };
}

/** The preferred runtime is not installed: say so rather than run the file with another one. */
function preferredMissing(file: string, runtime: string, command: string, site: string): Missing {
  return {
    title: tx`Cannot run '${file}'`,
    body: tx`${runtime} was not found (looked for \`${command}\`). Install it from ${site}, or choose another preferred runtime in Settings › Languages & Frameworks › JavaScript Runtime.`,
  };
}

function jsRuntime(lang: "js" | "ts", env: ToolEnv, s: FileSite): Produced {
  const name = s.file;
  const ok = (config: RunConfig): Produced => ({ name, scope: "file", config });
  if ((s.inProject || env.preferred) && env.deno) {
    const deno = pick(env, ["deno"]);
    if (deno) return ok(fileConfig(s, "deno", deno.command, ["run", s.arg], "js-debug"));
    if (env.preferred)
      return { name, scope: "file", missing: preferredMissing(name, "Deno", "deno", "https://deno.com") };
  }
  if ((s.inProject || env.preferred) && env.bun) {
    const bun = pick(env, ["bun"]);
    if (bun) return ok(fileConfig(s, "bun", bun.command, ["run", s.arg], "bun-dap"));
    if (env.preferred) return { name, scope: "file", missing: preferredMissing(name, "Bun", "bun", "https://bun.sh") };
  }
  const node = env.tool("node");
  const nodeCmd = node === undefined ? "node" : (node?.path ?? null);
  if (lang === "js") {
    if (!nodeCmd) return { name, scope: "file", missing: missing("js", name, ["node"]) };
    return ok(fileConfig(s, "node", nodeCmd, [s.arg], "js-debug"));
  }
  const strip = nodeCmd ? nodeTypeStripping(node?.version) : null;
  if (nodeCmd && strip === "native") return ok(fileConfig(s, "node", nodeCmd, [s.arg], "js-debug"));
  if (nodeCmd && strip === "flag")
    return ok(fileConfig(s, "node", nodeCmd, ["--experimental-strip-types", s.arg], "js-debug"));
  for (const runner of ["tsx", "ts-node"]) {
    const t = env.tool(runner);
    if (t?.path) return ok(fileConfig(s, "node", t.path, [s.arg], "js-debug"));
  }
  // Nothing known (no lookup available): let npx find or fetch tsx.
  if (node === undefined) return ok(fileConfig(s, "node", "npx", ["tsx", s.arg], "js-debug"));
  const found = node?.version ? `Found Node.js ${node.version}. ` : nodeCmd ? "" : "Node.js was not found. ";
  return {
    name,
    scope: "file",
    missing: {
      title: tx`Cannot run '${name}'`,
      body:
        `Running TypeScript needs Node.js 22.6+ (type stripping), tsx or ts-node. ${found}` +
        "Upgrade Node.js (https://nodejs.org), or install tsx: `npm install -D tsx` (or `npm install -g tsx`).",
    },
  };
}

/** Compile command of a single C / C++ / Rust / Kotlin file, as a shell line that builds and then runs. */
function compiled(
  input: ContextInput,
  env: ToolEnv,
  s: FileSite,
  lang: "rust" | "c" | "cpp" | "kotlin",
  test?: { filter?: string[]; name: string },
): Produced {
  const win = !!env.windows;
  const tools = toolsFor(lang);
  const compiler = pick(env, tools);
  const name = test?.name ?? s.file;
  const scope = test ? "element" : "file";
  if (!compiler) return { name, scope, missing: missing(lang, s.file, tools) };
  const java = lang === "kotlin" ? pick(env, ["java"]) : null;
  if (lang === "kotlin" && !java) return { name, scope, missing: missing("java", s.file, ["java"]) };
  const dir = env.compileDir.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
  const ext = lang === "kotlin" ? ".jar" : win ? ".exe" : "";
  const out = nativePath(`${dir}/${stemOf(s.file)}-${hash(input.path)}${test ? "-test" : ""}${ext}`, win);
  const flags =
    lang === "rust"
      ? ["-g", "--edition", "2021", ...(test ? ["--test"] : []), "-o", out, s.arg]
      : lang === "kotlin"
        ? // The jar's manifest names the file's main class (`HiKt`, `pkg.HiKt`).
          ["-include-runtime", "-d", out, s.arg]
        : [
            "-g",
            ...(lang === "cpp" ? ["-std=c++17"] : []),
            ...(env.macosSysroot ? ["-isysroot", env.macosSysroot] : []),
            "-o",
            out,
            s.arg,
          ];
  const build = `${mkdirLine(dir, win)} && ${shellLine([compiler.command, ...flags], win)}`;
  const runArgs = test?.filter ?? [];
  const run = lang === "kotlin" ? [java!.command, "-jar", out] : [out, ...runArgs];
  const kind = lang === "rust" ? "rustc" : lang === "kotlin" ? "kotlinc" : "cc";
  const idPath = test ? `${s.idPath}#${test.name}` : s.idPath;
  const debugAdapter = lang === "kotlin" ? null : lang === "rust" ? "codelldb" : "lldb-dap";
  const config: RunConfig = {
    ...fileConfig(s, kind, `${build} && ${shellLine(run, win)}`, [], debugAdapter),
    id: `context:file:${idPath}`,
    name,
    isTest: !!test,
  };
  if (!debugAdapter) return { name, scope, config };
  const buildConfig: RunConfig = {
    ...config,
    id: `context:build:${idPath}`,
    name: `Build ${s.file}`,
    command: build,
    isTest: false,
    debugAdapter: null,
  };
  const binary: RunConfig = { ...config, kind: "native", command: out, args: runArgs, isTest: false };
  return { name, scope, config, debug: { build: buildConfig, config: binary } };
}

/**
 * A Zig file: `zig run` its `main`, `zig test` its tests (one of them with `--test-filter`). Debugging
 * builds the same file into a binary (`build-exe`, or `test --test-no-exec`) and launches that.
 */
function zigFile(input: ContextInput, env: ToolEnv, s: FileSite, test?: { name: string; filter?: string }): Produced {
  const win = !!env.windows;
  const name = test?.name ?? s.file;
  const scope = test?.filter !== undefined ? "element" : "file";
  const zig = pick(env, toolsFor("zig"));
  if (!zig) return { name, scope, missing: missing("zig", s.file, toolsFor("zig")) };
  const filter = test?.filter !== undefined ? ["--test-filter", test.filter] : [];
  const idPath = test?.filter !== undefined ? `${s.idPath}#${test.filter}` : s.idPath;
  const dir = env.compileDir.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
  const out = nativePath(
    `${dir}/${stemOf(s.file)}-${hash(input.path + (test?.filter ?? ""))}${test ? "-test" : ""}${win ? ".exe" : ""}`,
    win,
  );
  const config: RunConfig = {
    ...fileConfig(s, "zig", zig.command, test ? ["test", s.arg, ...filter] : ["run", s.arg], "codelldb"),
    id: `context:file:${idPath}`,
    name,
    isTest: !!test,
  };
  const compile = test ? ["test", s.arg, ...filter, "--test-no-exec"] : ["build-exe", s.arg];
  const buildConfig: RunConfig = {
    ...config,
    id: `context:build:${idPath}`,
    name: `Build ${s.file}`,
    command: `${mkdirLine(dir, win)} && ${shellLine([zig.command, ...compile, `-femit-bin=${out}`], win)}`,
    args: [],
    isTest: false,
    debugAdapter: null,
  };
  const binary: RunConfig = {
    ...config,
    kind: "native",
    command: out,
    args: [],
    isTest: false,
    // Marks the debugged program as Zig: CodeLLDB's source mode stays off (see nativeLaunch).
    params: { language: "zig" },
  };
  return { name, scope, config, debug: { build: buildConfig, config: binary } };
}

/**
 * A SwiftPM test or suite: `swift test --filter` in the package directory. The filter is a regular
 * expression over `Module.Type/test()` (XCTest: `Module.Class/testX`), anchored at the module's dot.
 */
function swiftTest(env: ToolEnv, s: FileSite, target: RunTarget): Produced | null {
  const dir = swiftPackageDir(s.idPath);
  if (dir === null) return null;
  const swift = pick(env, toolsFor("swift"));
  if (!swift) return { name: target.name, scope: "element", missing: missing("swift", s.file, toolsFor("swift")) };
  const filter = `\\.${target.path.map(escapeRegExp).join("/")}\\b`;
  const config: RunConfig = {
    ...fileConfig(s, "swift", swift.command, ["test", "--filter", filter]),
    id: `context:file:${s.idPath}#${target.path.join("/")}`,
    name: target.name,
    cwd: dir || null,
    isTest: true,
  };
  return { name: target.name, scope: "element", config };
}

/** The executable of the file's `build.zig` whose root source file it is. */
function zigExecutable(rel: string, configs: readonly RunConfig[]): RunConfig | undefined {
  return buildOwners(rel, configs, ["zig-application"]).find((c) => c.params?.source === relativeToCwd(rel, c));
}

const hasPubMain = (content?: string) => content === undefined || /^pub\s+fn\s+main\s*\(/m.test(content);
const hasZigTests = (content?: string) => content !== undefined && /^\s*test\s+("|[A-Za-z_])/m.test(content);

/**
 * The configuration of the nearest `gleam.toml` project that runs the file: `gleam test` for any
 * file under `test/`, `gleam run` for the main module.
 */
function gleamConfig(rel: string, configs: readonly RunConfig[], content?: string): RunConfig | undefined {
  const owners = buildOwners(rel, configs, ["gleam"]);
  return (
    owners.find((c) => c.isTest && relativeToCwd(rel, c).startsWith("test/")) ??
    (hasPubMain(content) ? owners.find((c) => c.params?.source === relativeToCwd(rel, c)) : undefined)
  );
}

/**
 * A single Java file. The source launcher (`java Hi.java`, JEP 330) runs the file's first
 * top-level type, so another main class (declared after it, nested, or picked in the gutter)
 * is compiled with the JDK's `javac` into a class directory and run with `java -cp`.
 */
function javaFile(input: ContextInput, env: ToolEnv, s: FileSite, mainClass?: string): Produced {
  const tools = toolsFor("java");
  // The project JDK (Settings › Java) runs the file, as it does for the project's own
  // launch configurations; the `java` found on the PATH is only the fallback.
  const java = env.java ? { name: "java", command: env.java } : pick(env, tools);
  if (!java) return { name: s.file, scope: "file", missing: missing("java", s.file, tools) };
  const source: Produced = {
    name: s.file,
    scope: "file",
    config: fileConfig(s, "java-file", java.command, [s.arg], "java-debug"),
  };
  if (input.content === undefined) return source;
  const targets = scanJvmTargets(input.content, s.idPath, false).filter((t) => t.kind === "main");
  const mains = targets.map((t) => t.className);
  const stem = stemOf(s.file);
  // A compact source file's implicit class is the one the source launcher runs.
  const first = targets.some((t) => t.compact) ? stem : firstTopLevelType(input.content);
  const fileMain =
    mains.find((c) => c === first) ?? mains.find((c) => c.slice(c.lastIndexOf(".") + 1) === stem) ?? mains[0];
  const launch = mainClass ?? fileMain;
  if (!launch || launch === first) return source;
  const win = !!env.windows;
  const dir = env.compileDir.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
  const out = nativePath(`${dir}/${stem}-${hash(input.path)}-classes`, win);
  // The `javac` of the JDK that runs the class, so their class file versions match.
  const javac = java.command.replace(/(^|[\\/])java(\.exe)?$/i, "$1javac$2");
  const build = `${mkdirLine(out, win)} && ${shellLine([javac, "-g", "-d", out, s.arg], win)}`;
  const run = shellLine([java.command, "-cp", out, launch], win);
  const config: RunConfig = {
    ...fileConfig(s, "java-file", `${build} && ${run}`, [], "java-debug"),
    ...(launch === fileMain ? {} : { id: `context:file:${s.idPath}#${launch}`, name: simpleClassName(launch) }),
  };
  return { name: config.name, scope: "file", config };
}

function simple(
  lang: ScriptLanguage,
  s: FileSite,
  env: ToolEnv,
  kind: string,
  args: (command: string, tool: string) => string[],
  debugAdapter: string | null = null,
): Produced {
  const tools = toolsFor(lang);
  const t = pick(env, tools);
  if (!t) return { name: s.file, scope: "file", missing: missing(lang, s.file, tools) };
  return { name: s.file, scope: "file", config: fileConfig(s, kind, t.command, args(t.command, t.name), debugAdapter) };
}

/** `-I<dir>` for each Sources root of the project (the project root itself is already the cwd). */
const rubyLoadPath = (
  roots: readonly { path: string; kind: string }[],
  cwd: string | null,
  root: string | null,
): string[] =>
  roots
    .filter((r) => r.kind === "source" && r.path !== "")
    .flatMap((r) => {
      if (!cwd) return [`-I${r.path}`];
      const dir = goModuleDir(root ?? "", cwd);
      const source = goModuleDir(root ?? "", r.path);
      if (!isSameOrInside(source, dir)) return [];
      return [`-I${source === dir ? "." : source.slice(dir.length + 1)}`];
    });

const hasGoMain = (content?: string) => content === undefined || /^\s*package\s+main\b/m.test(content);
const hasRustMain = (content?: string) =>
  content === undefined || /^(?:(?:#\[.*|\))\]\s*)?(?:pub\s+)?(?:async\s+)?fn\s+main\s*\(/m.test(content);
const hasCMain = (content?: string) => content === undefined || /^\s*(?:int|void)\s+main\s*\(/m.test(content);
/** A top-level `fun main` (with or without `args`, `suspend` allowed). */
const hasKotlinMain = (content?: string) => content === undefined || /^(?:suspend\s+)?fun\s+main\s*\(/m.test(content);

/**
 * The configs of the given build tools whose build contains the file (working
 * directory at or above it): a build nested in a folder of repositories owns only its files.
 */
function buildOwners(rel: string, configs: readonly RunConfig[], kinds: readonly string[]): RunConfig[] {
  return allClosest(
    configs.filter((c) => kinds.includes(c.kind)),
    rel,
  );
}

const CARGO_TARGET_DIRECTORIES = /(?:^|\/)(?:tests|examples|benches)\//;

const cargoOwner = (rel: string, configs: readonly RunConfig[]) => buildOwners(rel, configs, ["cargo"]);
/** Launch from the package folder so Cargo selects that package, including in a workspace. */
function cargoTargetProduction(input: ContextInput, s: FileSite, target: CargoTarget, element?: RunTarget): Produced {
  const tests = element && element.kind !== "main";
  // `cargo bench` ignores `#[test]` functions, those of a bench target too.
  const bench = tests ? element.bench : target.kind === "bench";
  const subcommand = bench ? "bench" : tests || target.kind === "test" ? "test" : "run";
  const packageDir = dirName(target.manifestPath);
  const cwd = packageDir === input.root ? null : relTo(packageDir, input.root);
  const args = [subcommand, "--package", target.packageName, `--${target.kind}`, target.name];
  if (tests && element.path.length) {
    const path = element.path.join("::");
    args.push("--", ...(element.kind === "suite" ? [`${path}::`] : [path, "--exact"]));
  }
  const name = tests ? element.name : `cargo ${subcommand} ${target.name}`;
  const config: RunConfig = {
    ...fileConfig(s, "cargo", "cargo", cargoTestArgs(args), subcommand === "bench" ? null : "codelldb"),
    id: `context:file:${s.idPath}#${hash(target.manifestPath)}:${target.kind}:${target.name}${tests ? `:${element.path.join("::")}${bench ? ":bench" : ""}` : ""}`,
    name,
    cwd,
    isTest: subcommand !== "run",
  };
  return { name, scope: element ? "element" : "file", config };
}

const hasBuildTool = (rel: string, configs: readonly RunConfig[], kinds: readonly string[]) =>
  buildOwners(rel, configs, kinds).length > 0;
const JVM_BUILDS = ["maven", "gradle"];

/**
 * A Godot scene: `godot --path <project> res://<scene>` in the Godot project holding it
 * (a detected "Godot Project" configuration), debuggable through the editor's adapter.
 */
function godotScene(rel: string, configs: readonly RunConfig[]): Produced | null {
  const dirs = configs
    .filter((c) => c.kind === "godot" && c.detected && c.id.startsWith("godot:project"))
    .map((c) => (c.cwd ?? "").replace(/^\.\/?/, "").replace(/\/+$/, ""));
  const dir = dirs.filter((d) => !d || rel.startsWith(d + "/")).sort((a, b) => b.length - a.length)[0];
  if (dir === undefined) return null;
  const name = baseName(rel);
  const scene = `res://${dir ? rel.slice(dir.length + 1) : rel}`;
  const config: RunConfig = {
    id: `context:file:${rel}`,
    name,
    kind: "godot",
    command: "godot",
    args: ["--path", ".", scene],
    cwd: dir || null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: "godot",
  };
  return { name, scope: "file", config };
}

/** The file as a whole: tests of a test file, the project's run target, or the runtime for its language. */
/** `if __name__ == "__main__":` at module level. */
const PYTHON_MAIN = /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/m;

export function produceFile(input: ContextInput, env: ToolEnv): Produced | null {
  input = scopedInput(input);
  const s = site(input);
  const lang = scriptLanguage(input.path, input.content);
  const configs = [...input.configs];
  const rel = s.idPath;

  if (s.inProject) {
    // #5635: Rider's "Run '<name>'" on a project file, Debug through its netcoredbg adapter.
    if (isDotnetProjectFile(rel)) {
      const config = dotnetProjectProduction(rel);
      return { name: config.name, scope: "file", config };
    }
    if (lang === "c" || lang === "cpp") {
      const target = cmakeTargets(input)[0];
      if (target) return { name: target.name, scope: "file", config: target };
      if (configs.some((c) => c.kind === "cmake"))
        return {
          name: s.file,
          scope: "file",
          missing: {
            title: "No CMake executable target for this file",
            body: "Use Reload CMake Project, then choose the executable target. CMake builds files as part of their targets.",
          },
        };
    }
    if (/\.t?scn$/i.test(rel)) return godotScene(rel, configs);
    if (lang === "rust") {
      const cargo = input.cargoTargets?.(input.path);
      if (cargo !== undefined) {
        const target = cargo.find((t) => t.kind === "test" || t.kind === "bench" || hasRustMain(input.content));
        return target ? cargoTargetProduction(input, s, target) : null;
      }
    }
    // Project-aware: test files through the project's test runner, Cargo / Go / Gradle / Maven mains.
    const role = fileRole(rel, input.content, undefined, hasDjangoTests(configs), cargoRoots(configs));
    if (role === "test") {
      const found = testConfigFor(rel, configs, undefined, input.content);
      const test = found && goTestNamed(found, input);
      if (test) return { name: test.name, scope: "file", config: test };
    }
    // A module with docstring examples and no `if __name__ == "__main__":` runs its doctests (PyCharm's "Doctests in …").
    if (
      role === "script" &&
      lang === "python" &&
      input.content &&
      hasDoctests(input.content) &&
      !PYTHON_MAIN.test(input.content)
    ) {
      const config = doctestConfig(rel, configs);
      return { name: config.name, scope: "file", config };
    }
    if (lang === "rust" && cargoOwner(rel, configs).length) {
      const dir = cargoDirTarget(rel, cargoRoots(configs));
      const example =
        /(?:^|\/)examples\/([^/]+)\.rs$/.exec(rel)?.[1] ?? (dir?.kind === "example" ? dir.name : undefined);
      if (example && hasRustMain(input.content)) {
        const base = cargoOwner(rel, configs).find((c) => c.args[0] === "run") ?? cargoOwner(rel, configs)[0]!;
        const config: RunConfig = {
          ...base,
          id: `context:file:${rel}`,
          name: `Run ${example}`,
          args: [
            "run",
            ...base.args.flatMap((arg, i, args) =>
              ["-p", "--package", "--manifest-path"].includes(arg)
                ? [arg, args[i + 1]!]
                : /^(?:--package=|--manifest-path=|-p.)/.test(arg)
                  ? [arg]
                  : [],
            ),
            "--example",
            example,
          ],
          env: { ...base.env },
          isTest: false,
          detected: true,
          debugAdapter: "codelldb",
        };
        return { name: config.name, scope: "file", config };
      }
      if (role !== "main") return null;
      const main = contextConfig(rel, configs, input.content);
      return main ? { name: main.name, scope: "file", config: main } : null;
    }
    if (lang === "zig" && hasPubMain(input.content)) {
      // A `build.zig` executable built from this file: its installed binary, built first.
      const exe = zigExecutable(rel, configs);
      if (exe) return { name: exe.name, scope: "file", config: exe };
    }
    if (/\.gleam$/.test(rel)) {
      // A test or main module of its `gleam.toml` project; any other Gleam file has nothing to run.
      const gleam = gleamConfig(rel, configs, input.content);
      if (gleam) return { name: gleam.name, scope: "file", config: gleam };
    }
    if (lang === "go" && hasBuildTool(rel, configs, ["go"])) {
      if (!hasGoMain(input.content)) return null;
      const main = contextConfig(rel, configs, input.content ?? "package main");
      if (main) return { name: main.name, scope: "file", config: main };
    }
    if (/\.(java|kt)$/.test(rel) && hasBuildTool(rel, configs, JVM_BUILDS)) {
      if (input.content === undefined) return null;
      const targets = [
        ...detectRunTargets(input.content, rel),
        ...inheritedRunTargets(input.path, input.content),
      ].filter((t) => t.className);
      const target = targets.find((t) => t.kind === "main") ?? targets.find((t) => t.kind === "suite");
      const config = target ? targetConfig(target, rel, configs, input.content) : null;
      return config ? { name: config.name, scope: "file", config } : null;
    }
    // No build tool: a test class runs as one; a class with a `main` method keeps running as a program.
    if (isPlainJava(rel, configs) && input.content !== undefined) {
      const targets = detectRunTargets(input.content, rel).filter((t) => t.className);
      const suite = targets.some((t) => t.kind === "main") ? undefined : targets.find((t) => t.kind === "suite");
      const config = suite ? targetConfig(suite, rel, configs, input.content) : null;
      if (config) return { name: config.name, scope: "file", config };
    }
  }
  if (!lang) return null;

  switch (lang) {
    case "js":
    case "ts":
      return jsRuntime(lang, env, s);
    case "python": {
      const py = pythonCommand(input, env, s);
      if (!py) return { name: s.file, scope: "file", missing: missing("python", s.file, ["python3", "python"]) };
      const module = pythonModule(input);
      if (module) {
        const command = fromProjectRoot(py.command, input.root);
        return {
          name: s.file,
          scope: "file",
          config: {
            ...fileConfig(s, "python", command, [...py.prefix, "-m", module.name], "debugpy"),
            cwd: module.dir === input.root ? null : relTo(module.dir, input.root),
          },
        };
      }
      return {
        name: s.file,
        scope: "file",
        config: pythonScript(input, s, py),
      };
    }
    case "shell":
    case "shebang": {
      const sb = shebang(input.content);
      const tools = toolsFor(lang, input.content);
      if (lang === "shebang" && sb) {
        const interp = interpreterName(sb[0]!);
        if (/^python[\d.]*$/.test(interp)) {
          const py = pythonCommand(input, env, s);
          if (py)
            return {
              name: s.file,
              scope: "file",
              config: pythonScript(input, s, py),
            };
        }
        if (interp === "php" && env.php)
          return {
            name: s.file,
            scope: "file",
            config: fileConfig(s, "php", env.php, [...sb.slice(1), s.arg], "php-debug"),
          };
        const t = isAbsolutePath(sb[0]!) ? { command: sb[0]!, name: interp } : pick(env, [interp]);
        if (!t) return { name: s.file, scope: "file", missing: missing(lang, s.file, [interp]) };
        const kind = /^(ba|z|k|da|fi)?sh$/.test(interp) ? "shell" : interp === "node" ? "node" : interp;
        return {
          name: s.file,
          scope: "file",
          config: fileConfig(
            s,
            kind,
            t.command,
            [...sb.slice(1), s.arg],
            interp === "node" || interp === "deno" ? "js-debug" : null,
          ),
        };
      }
      // A shell script: the shell of its #! line, else by extension.
      const preferred = sb
        ? interpreterName(sb[0]!)
        : /\.bash$/.test(s.file)
          ? "bash"
          : /\.zsh$/.test(s.file)
            ? "zsh"
            : "sh";
      const t = pick(env, [preferred]);
      if (!t) return { name: s.file, scope: "file", missing: missing("shell", s.file, tools) };
      return {
        name: s.file,
        scope: "file",
        config: fileConfig(s, "shell", t.command, [...(sb?.slice(1) ?? []), s.arg]),
      };
    }
    case "bat": {
      if (!(env.windows ?? isWindows())) return null;
      return {
        name: s.file,
        scope: "file",
        config: { ...fileConfig(s, "shell", "cmd.exe", ["/c", s.file]), cwd: dirName(s.idPath) || null },
      };
    }
    case "ruby":
      // Sources roots go on the load path (`-Ilib`), as `rake test` does; paths are project-relative.
      return simple(
        lang,
        s,
        env,
        lang,
        () => [...(s.inProject ? rubyLoadPath(currentRoots(), s.cwd, input.root) : []), s.arg],
        "rdbg",
      );
    case "php":
      if (env.php) return { name: s.file, scope: "file", config: fileConfig(s, "php", env.php, [s.arg], "php-debug") };
      return simple(lang, s, env, lang, () => [s.arg], "php-debug");
    case "perl":
    case "lua":
    case "swift":
    case "elixir":
    case "escript":
      return simple(lang, s, env, lang, () => [s.arg]);
    case "r":
      return simple(lang, s, env, "r", () => [s.arg]);
    case "dart": {
      // A file of a Flutter app runs as the app (`flutter run -t`), on the toolbar's device.
      const app = s.inProject
        ? allClosest(
            input.configs.filter((c) => c.kind === "flutter"),
            s.idPath,
          )[0]
        : undefined;
      // A test file runs its tests (`flutter test` / `dart test`); `dart run` can't run Flutter code.
      const test = /_test\.dart$/.test(s.file);
      if (app && test)
        return { name: s.file, scope: "file", config: fileConfig(s, "dart", app.command, ["test", s.arg]) };
      if (app)
        return {
          name: s.file,
          scope: "file",
          config: fileConfig(s, "flutter", app.command, ["run", "-t", s.arg], "dart"),
        };
      if (test) return simple(lang, s, env, "dart", () => ["test", s.arg]);
      return simple(lang, s, env, "dart", () => ["run", s.arg], "dart");
    }
    case "scala":
      return simple(lang, s, env, "scala-cli", () => ["run", s.arg]);
    case "kotlin":
      // `kotlinc` into a runnable jar, then `java -jar`.
      return hasKotlinMain(input.content) ? compiled(input, env, s, "kotlin") : null;
    case "kotlin-script":
      return simple(lang, s, env, "kotlin", (_, tool) => (tool === "kotlinc" ? ["-script", s.arg] : [s.arg]));
    case "go":
      if (!hasGoMain(input.content) || /_test\.go$/.test(s.file)) return null;
      return simple(lang, s, env, "go", () => ["run", s.arg], "delve");
    case "java":
      if (input.content !== undefined && !/\bvoid\s+main\s*\(/.test(input.content)) return null;
      return javaFile(input, env, s);
    case "rust":
      if (!hasRustMain(input.content)) {
        // A standalone file with tests only: run them all.
        return input.content !== undefined && /#\[test\]/.test(input.content)
          ? compiled(input, env, s, "rust", { name: s.file })
          : null;
      }
      return compiled(input, env, s, "rust");
    case "c":
    case "cpp":
      return hasCMain(input.content) ? compiled(input, env, s, lang) : null;
    case "zig":
      if (hasPubMain(input.content)) return zigFile(input, env, s);
      // A file with tests only: run them all.
      return hasZigTests(input.content) ? zigFile(input, env, s, { name: s.file }) : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Element at the caret

/** Last line (0-based, inclusive) of the declaration starting at `target.line`. */
export function targetEnd(lines: readonly string[], target: RunTarget, python: boolean): number {
  if (target.endLine !== undefined) return target.endLine;
  const start = target.line;
  if (python) {
    const indent = /^\s*/.exec(lines[start] ?? "")![0].length;
    let end = start;
    for (let i = start + 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (!l.trim() || /^\s*#/.test(l)) continue;
      if (/^\s*/.exec(l)![0].length <= indent) break;
      end = i;
    }
    return end;
  }
  let depth = 0;
  let opened = false;
  for (let i = start; i < lines.length; i++) {
    const code = lines[i]!.replace(/\/\/.*$/, "")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/'(?:[^'\\]|\\.)*'/g, "''")
      .replace(/`(?:[^`\\]|\\.)*`/g, "``");
    for (const ch of code) {
      if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return i;
    if (!opened && i - start > 5) return start;
  }
  return opened ? lines.length - 1 : start;
}

/** The innermost run target whose declaration contains `line`. */
export function innermostTarget(
  content: string,
  targets: readonly RunTarget[],
  line: number,
  python = false,
): RunTarget | null {
  const lines = content.split("\n");
  let best: RunTarget | null = null;
  for (const t of targets) {
    if (t.line > line) continue;
    if (t.kind === "generate" ? line !== t.line : line > targetEnd(lines, t, python)) continue;
    if (!best || t.line >= best.line) best = t;
  }
  return best;
}

/** Standalone (outside a build project) files: Rust `fn main` / tests anywhere, C / C++ `main`. */
export function standaloneTargets(content: string, path: string): RunTarget[] {
  const lines = content.split("\n");
  const out: RunTarget[] = [];
  if (/\.rs$/.test(path)) {
    // Detect as if it were a crate root (`src/main.rs`): main and test paths without a module prefix.
    return detectRunTargets(content, "src/main.rs");
  }
  if (/\.(c|cpp|cc|cxx)$/.test(path)) {
    lines.forEach((l, i) => {
      if (/^\s*(?:int|void)\s+main\s*\(/.test(l)) out.push({ line: i, kind: "main", name: "main", path: [] });
    });
  }
  return out;
}

/** Run targets of a file for the caret / gutter: project-aware inside the project, standalone outside. */
export function fileTargets(
  input: Pick<ContextInput, "path" | "root" | "configs" | "contentRoots" | "cargoTargets">,
  content: string,
): RunTarget[] {
  input = scopedInput(input);
  const s = { inProject: isProjectPath(input), rel: relTo(input.path, input.root) };
  if (s.inProject && /\.(java|kt)$/.test(s.rel) && androidTestUnavailable(jvmModuleDir(s.rel, input.configs), s.rel))
    return [
      ...detectRunTargets(content, s.rel).filter((t) => t.kind === "main"),
      ...(/\.java$/.test(input.path) ? inheritedRunTargets(input.path, content).filter((t) => t.kind === "main") : []),
    ];
  const rust = /\.rs$/.test(input.path);
  if (/\.(c|cpp|cc|cxx)$/.test(input.path)) {
    // Tests of a CMake test executable built from this file (GoogleTest, Catch2, doctest).
    const tests = s.inProject && cppTestExecutable(input) ? cppTestDeclarations(content) : [];
    return [
      ...standaloneTargets(content, input.path),
      ...tests.map((t): RunTarget => ({
        line: t.line,
        kind: "test",
        name: t.path.join("."),
        path: t.path,
        cppInstances: cppTestInstances(t),
      })),
    ];
  }
  if (/\.zig$/.test(input.path)) return zigTargets(content);
  if (/\.swift$/.test(input.path)) return s.inProject && swiftPackageDir(s.rel) !== null ? swiftTargets(content) : [];
  const metadata = rust && s.inProject ? input.cargoTargets?.(input.path) : undefined;
  if (metadata?.length === 0 && CARGO_TARGET_DIRECTORIES.test(s.rel)) return [];
  const cargo =
    s.inProject &&
    (metadata !== undefined ||
      cargoOwner(s.rel, input.configs).length > 0 ||
      /(^|\/)(src|tests|examples|benches)\//.test(s.rel));
  // Only `cargo bench` runs benchmarks; metadata, also an empty one, means the file is in a Cargo workspace.
  const benchmarks = metadata !== undefined || (s.inProject && cargoOwner(s.rel, input.configs).length > 0);
  if (rust && !cargo) return standaloneTargets(content, input.path).filter((t) => !t.bench);
  if (!targetLanguage(input.path)) return [];
  if (!s.inProject) {
    // Scratches: mains only (tests need the project's runner).
    const isGo = /\.go$/.test(input.path);
    return detectRunTargets(content, isGo || /\.py$/.test(input.path) ? input.path : s.rel).filter(
      (t) => t.kind === "main" && (!t.className || /\.(java|kt)$/.test(input.path)),
    );
  }
  const targets = detectRunTargets(
    content,
    s.rel,
    testsInTestDirectory(input.configs),
    specsInSpecDirectory(input.configs),
    cargoRoots(input.configs),
    metadata === undefined ? undefined : metadata.length > 0,
  ).filter((t) => !t.bench || benchmarks);
  // One ScalaTest spec runs only through sbt; Gradle and Maven run its class.
  if (targets.some((t) => t.scalaTests) && testConfigFor(s.rel, [...input.configs], undefined, content)?.kind !== "sbt")
    return targets.filter((t) => !t.scalaTests);
  // `src/bin/<name>/main.rs` runs only through its binary's configuration.
  if (
    rust &&
    metadata === undefined &&
    cargoDirTarget(s.rel, cargoRoots(input.configs))?.kind === "bin" &&
    !mainConfigFor(s.rel, [...input.configs])
  )
    return targets.filter((t) => t.kind !== "main");
  return /\.java$/.test(input.path) ? [...targets, ...inheritedRunTargets(input.path, content)] : targets;
}

function elementProduction(input: ContextInput, env: ToolEnv, target: RunTarget): Produced | null {
  const s = site(input);
  const rel = s.idPath;
  if (target.kind === "generate") {
    const config = goGenerateConfig(input.path, "file", input.content?.split("\n")[target.line]);
    return config ? { name: config.name, scope: "element", config } : null;
  }
  if (s.inProject && input.path.endsWith(".rs")) {
    const cargo = input.cargoTargets?.(input.path);
    const entry = cargo?.[0];
    if (entry) return cargoTargetProduction(input, s, entry, target);
  }
  if (target.kind === "main") {
    // Java / Kotlin main classes in a Maven / Gradle project: an Application configuration.
    if (target.className && s.inProject && hasBuildTool(rel, input.configs, JVM_BUILDS)) {
      const config = applicationConfig({ className: target.className, spring: target.spring }, rel, input.configs);
      return { name: config.name, scope: "element", config };
    }
    if (target.className && /\.java$/.test(input.path))
      return { ...javaFile(input, env, s, target.className), scope: "element" };
    const file = produceFile(input, env);
    return file ? { ...file, scope: "element" } : null;
  }
  if (/\.swift$/.test(input.path)) return swiftTest(env, s, target);
  if (/\.zig$/.test(input.path)) {
    // `--test-filter` matches a substring of the test's full name.
    return zigFile(input, env, s, { name: target.name, filter: target.name });
  }
  const rust = /\.rs$/.test(input.path);
  if (rust && !(s.inProject && cargoOwner(rel, input.configs).length)) {
    if (target.bench) return null;
    const path = target.path.join("::");
    const filter = target.kind === "suite" ? [`${path}::`] : [path, "--exact"];
    const name = target.kind === "suite" ? target.path[target.path.length - 1]! : path;
    return compiled(input, env, s, "rust", { name, filter });
  }
  if (!s.inProject) return null;
  if (/\.(c|cpp|cc|cxx)$/.test(input.path)) return cppTestProduction(input, rel, target);
  const found = targetConfig(target, rel, [...input.configs], input.content);
  const config = found && goTestNamed(found, input, target.name);
  return config ? { name: config.name, scope: "element", config } : null;
}

/**
 * IDEA's ⌃⇧R: the innermost context at the caret — a test or test class, a
 * main function — else the file.
 */
export function produceContext(input: ContextInput, env: ToolEnv): Produced | null {
  input = scopedInput(input);
  if (input.content !== undefined && input.line !== undefined) {
    const targets = fileTargets(input, input.content.slice(0, 400_000));
    const inner = innermostTarget(input.content, targets, input.line, /\.(py|rb)$/.test(input.path));
    if (inner) {
      const p = elementProduction(input, env, inner);
      if (p || inner.bench) return p;
      if ((inner.kind === "test" || inner.scalaTests) && input.path.endsWith(".scala")) return null;
    }
  }
  return produceFile(input, env);
}

/** GoLand's "Run '<name>' with Fuzzing": the `Fuzz` function at the caret, run with `go test -fuzz`. */
export function produceFuzz(input: ContextInput, env: ToolEnv): Produced | null {
  input = scopedInput(input);
  if (input.content === undefined || input.line === undefined || !/_test\.go$/.test(input.path)) return null;
  const targets = fileTargets(input, input.content.slice(0, 400_000));
  const inner = innermostTarget(input.content, targets, input.line);
  const produced = inner && elementProduction(input, env, inner);
  const config = inner && produced?.config && goFuzzConfig(produced.config, inner);
  return produced && config ? { ...produced, config } : null;
}

/**
 * Every configuration that can run the context, when several test
 * configurations match it equally well (`npm run test` and `npm run test:unit`):
 * like IDEA, the user then chooses one. A single production otherwise.
 */
export function produceContextChoices(input: ContextInput, env: ToolEnv): Produced[] {
  input = scopedInput(input);
  const cargo = input.path.endsWith(".rs") ? input.cargoTargets?.(input.path) : undefined;
  if (cargo && cargo.length > 1) {
    return cargo.flatMap((target) => {
      const choice = produceContext({ ...input, cargoTargets: () => [target] }, env);
      return choice ? [{ ...choice, detail: target.packageName }] : [];
    });
  }
  const produced = produceContext(input, env);
  if (!produced?.config || produced.scope === "directory" || !isProjectPath(input)) return produced ? [produced] : [];
  const rel = relTo(input.path, input.root);
  const cmake = cmakeTargets(input);
  if (cmake.length > 1) return cmake.map((config) => ({ name: config.name, scope: produced.scope, config }));
  if (cargo?.length) return [produced];
  const bases = testBasesFor(rel, [...input.configs], input.content);
  if (bases.length < 2) return [produced];
  let element: RunTarget | null = null;
  if (produced.scope === "element") {
    const targets = fileTargets(input, (input.content ?? "").slice(0, 400_000));
    element = innermostTarget(input.content ?? "", targets, input.line ?? 0, /\.(py|rb)$/.test(input.path));
    if (!element || element.kind === "main" || element.kind === "generate") return [produced];
  } else if (!produced.config.isTest) {
    return [produced];
  }
  const out: Produced[] = [];
  for (const base of bases) {
    const found = element
      ? targetConfig(element, rel, [...input.configs], input.content, base)
      : testConfigFor(rel, [...input.configs], base, input.content);
    const config = found && goTestNamed(found, input, element?.name);
    if (!config || out.some((o) => o.config?.id === config.id)) continue;
    out.push({ name: config.name, scope: produced.scope, config, detail: base.name, baseId: base.id });
  }
  return out.length > 1 ? out : [produced];
}

/** The CMake test executable (GoogleTest, Catch2, doctest) built from the file of `input`. */
function cppTestExecutable(input: Pick<ContextInput, "path" | "root" | "configs" | "contentRoots">): RunConfig | null {
  if (!isProjectPath(input)) return null;
  const rel = relTo(input.path, input.root);
  return (
    input.configs.find(
      (c) =>
        c.testRunner &&
        c.testRunner !== "ctest" &&
        CPP_FRAMEWORKS.has(c.testRunner) &&
        c.params?.cmakeSources?.split("\n").some((p) => p === rel || p === input.path),
    ) ?? null
  );
}

/** One test (gutter, ⌃⇧R) of a C / C++ test executable: the executable with its framework's filter. */
function cppTestProduction(input: ContextInput, rel: string, target: RunTarget): Produced | null {
  const exe = cppTestExecutable(input);
  const test = exe && cppTestDeclarations(input.content ?? "").find((t) => t.line === target.line);
  if (!exe || !test) return null;
  const config: RunConfig = {
    ...exe,
    id: `context:target:${exe.id}:${rel}:${test.path.join("/")}`,
    name: target.name,
    args: [...exe.args, ...cppTestFilter(exe.testRunner as CppFramework, test)],
    env: { ...exe.env },
    detected: true,
  };
  return { name: config.name, scope: "element", config };
}

function cmakeTargets(input: ContextInput): RunConfig[] {
  if (!isProjectPath(input)) return [];
  const lang = scriptLanguage(input.path, input.content);
  if (lang !== "c" && lang !== "cpp") return [];
  const rel = relTo(input.path, input.root);
  return input.configs.filter((c) => c.params?.cmakeSources?.split("\n").some((p) => p === rel || p === input.path));
}

// ---------------------------------------------------------------------------
// Directories (project view): "Run 'Tests in 'dir''", "Run 'All Tests'"

const TEST_DIR = /(^|\/)(tests?|__tests__|specs?|test_?\w*)$/;
/** Folders `go test ./...` never builds packages from: `testdata`, `vendor`, names starting with `.` or `_`. */
const GO_SKIPPED_DIR = /(^|\/)(testdata|vendor|[._][^/]*)(\/|$)/;

/**
 * The tests of a Ruby folder: RSpec on the folder, `rake test` with `TEST=<glob>`, or the
 * detected Minitest runner given the folder (Sources roots on its load path).
 */
function rubyDirectory(
  closest: (kinds: string[]) => RunConfig | undefined,
  relToCwd: (c: RunConfig) => string,
  make: (base: RunConfig, label: string, args: string[]) => Produced,
  label: string,
  root: string | null,
): Produced | null {
  const rspec = closest(["rspec"]);
  if (rspec) {
    const tests = rspecSelection(rspec, [relToCwd(rspec) || "."]);
    return make({ ...rspec, ...tests }, label, tests.args);
  }
  const rake = closest(["rake"]);
  if (rake && rake.args.at(-1) === "test") {
    // Rake splits `TEST` at commas into patterns, so no braces: two globs.
    const dir = relToCwd(rake);
    return make(rake, label, [...rake.args, `TEST=${dir}/**/*_test.rb,${dir}/**/test_*.rb`]);
  }
  const minitest = closest(["ruby"]);
  if (!minitest) return null;
  const at = minitest.args.indexOf("-e");
  const flags = rubyLoadPath(currentRoots(), minitest.cwd, root).filter((f) => !minitest.args.includes(f));
  const args = [...minitest.args.slice(0, -1)];
  args.splice(at < 0 ? args.length : at, 0, ...flags);
  return make(minitest, label, [...args, relToCwd(minitest)]);
}

export function produceDirectory(input: ContextInput): Produced | null {
  input = scopedInput(input);
  const { root } = input;
  if (!root || !isProjectPath(input)) return null;
  const rel = input.path === root ? "" : relTo(input.path, root);
  const name = baseName(rel);
  const jvmRoot = /^(?:(.*)\/)?src\/test(?:\/(java|kotlin|scala|groovy))?$/.exec(rel);
  const jvmPackage = /^(?:(.*)\/)?src\/test\/(?:java|kotlin|scala|groovy)\/(.+)$/.exec(rel);
  // Other Gradle test source folders, as Gradle reported them (`src/integrationTest/java`).
  const gradleTests = gradleTestFolder(rel);
  const marked = isTestPath(currentRoots(), rel);
  const tests = input.configs.filter((c) => c.isTest);
  const closest = (kinds: string[]) =>
    allClosest(
      tests.filter((c) => kinds.includes(c.kind)),
      rel,
    )[0];
  const relToCwd = (c: RunConfig) => relativeToCwd(rel, c);
  const make = (base: RunConfig, label: string, args: string[]): Produced => ({
    name: label,
    scope: "directory",
    config: {
      ...base,
      id: `context:dir:${base.id}:${rel}`,
      name: label,
      args,
      env: { ...base.env },
      detected: true,
    },
  });
  const testsIn = `Tests in '${name}'`;
  const goTests = (base: RunConfig | undefined): Produced | null => {
    if (base?.args[0] !== "test") return null;
    const dir = relToCwd(base);
    // Outside the module (an attached project's folder), or a folder `go test` skips.
    if (/^(\/|[A-Za-z]:\/)/.test(dir) || GO_SKIPPED_DIR.test(dir)) return null;
    const target = dir ? `./${dir}/...` : "./...";
    const parts = goTestParts(base.args);
    const p = make(base, testsIn, ["test", ...parts.flags, target, ...parts.program]);
    const config = goTestNamed(
      base.params?.goKind ? { ...p.config!, params: { ...base.params, scope: "directory", target } } : p.config!,
      input,
    );
    return { ...p, name: config.name, config };
  };
  if (
    !rel ||
    (!TEST_DIR.test(rel) && !jvmRoot && !jvmPackage && !gradleTests && !marked && !/(^|\/)src\/test(\/|$)/.test(rel))
  ) {
    // Like GoLand, any folder of a Go module runs the packages under it, unless it belongs as closely to other tests.
    const owners = allClosest(tests, rel);
    return owners.every((c) => c.kind === "go") ? goTests(owners[0]) : null;
  }

  if (jvmRoot || jvmPackage || gradleTests || /(^|\/)src\/test(\/|$)/.test(rel)) {
    const base = closest(["gradle", "maven"]);
    if (base) {
      const module = jvmModuleDir(rel + "/x.java", input.configs);
      if (base.kind === "gradle" && androidTestUnavailable(module, rel)) return null;
      // Maven runs in the module directory.
      const moduleBase =
        base.kind === "gradle" ? inGradleModule(base, module, rel) : { ...base, cwd: module || base.cwd };
      const packagePath = jvmPackage?.[2] ?? gradleTests?.packagePath;
      if (!packagePath) return make(moduleBase, "All Tests", [...moduleBase.args]);
      const pkg = packagePath.replace(/\//g, ".");
      return base.kind === "gradle"
        ? make(moduleBase, `Tests in '${pkg}'`, [...moduleBase.args, "--tests", `${pkg}.*`])
        : make(moduleBase, `Tests in '${pkg}'`, withMavenTests(base.args, mavenPackagePattern(pkg)));
    }
  }
  const js = closest(["npm", "bun", "deno"]);
  const ruby = marked && !js && rubyDirectory(closest, relToCwd, make, testsIn, root);
  if (ruby) return ruby;
  // The chosen default test runner sets the other one's configurations aside (Autodetect keeps both).
  const runner = pythonTestRunner();
  const py = runner === "unittest" ? undefined : closest(["pytest"]);
  const django = closest(["django-test"]);
  const unittest =
    runner === "pytest"
      ? undefined
      : (closest(["unittest"]) ??
        (!py &&
        !django &&
        allClosest(
          input.configs.filter((c) => PYTHON_KINDS.includes(c.kind)),
          rel,
        ).length
          ? implicitPythonTests(rel, [...input.configs], "unittest")
          : undefined));
  const go = closest(["go"]);
  const cargo = closest(["cargo"]);
  if (cargo && /(^|\/)tests$/.test(rel) && !js && !py)
    return make(cargo, "All Tests", cargoTestArgs(cargo.args, ["--tests"]));
  if (py && (!js || /(^|\/)tests?$/.test(rel))) {
    const tests = pytestSelection(py, [relToCwd(py) || "."]);
    return make({ ...py, ...tests }, testsIn, tests.args);
  }
  // unittest discovers the folder's `test*.py` modules (the reporter adds `-t` inside a package).
  if (unittest && (!js || /(^|\/)tests?$/.test(rel)) && relToCwd(unittest)) {
    const tests = unittestSelection(unittest, { folder: relToCwd(unittest) });
    return make({ ...unittest, ...tests }, testsIn, tests.args);
  }
  // Django runs a test package by its dotted label (`polls/tests` → `polls.tests`).
  if (django && !js && relToCwd(django)) {
    const tests = djangoTestsOf(django, [djangoLabel(relToCwd(django))]);
    if (tests) {
      const produced = make(django, testsIn, tests.args);
      return { ...produced, config: { ...produced.config!, ...tests } };
    }
  }
  if (js) {
    const dir = relToCwd(js);
    if (js.kind === "deno") return make(js, testsIn, [...js.args, dir]);
    return make(js, testsIn, js.args.includes("--") ? [...js.args, dir] : [...js.args, "--", dir]);
  }
  return goTests(go);
}

/** All tools a production for this input may ask about (looked up before launching). */
export function neededTools(input: ContextInput): string[] {
  const lang = scriptLanguage(input.path, input.content);
  if (!lang) return [];
  return lang === "kotlin" ? ["kotlinc", "java"] : toolsFor(lang, input.content);
}
