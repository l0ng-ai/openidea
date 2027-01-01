import { cargoArguments } from "@/features/run/testing/cargoRerun";
import { parseArgs, formatArgs } from "@/platform/commandLine";
import { dotnetLaunchArgs } from "@/platform/dotnet";
/** Run configuration → DAP launch configuration, per adapter. */
import { workflowSettings } from "@/platform/workflowSettings";
import { call, commands, type LaunchConfig, type RunConfig } from "@/platform/ipc";
import { isAbsolutePath } from "@/platform/paths";
import { hostOs } from "@/platform/remote";
import { flutterDeviceFor, parseFlutterRun } from "@/workbench/flutterDevices";
import { NO_TEMPLATE_BREAKPOINTS, type TemplateBreakpoints } from "./breakpoints/languages";

function join(base: string, p: string) {
  if (isAbsolutePath(p)) return p;
  const rel = p.replace(/^\.\//, "");
  return rel === "." || rel === "" ? base : `${base.replace(/\/$/, "")}/${rel}`;
}

/** A command path with a directory part resolved against `cwd`; bare names stay for PATH lookup. */
function resolveCommand(cmd: string, cwd: string) {
  return /[\\/]/.test(cmd) ? join(cwd, cmd) : cmd;
}

function splitAtDashDash(args: readonly string[]): [string[], string[]] {
  const i = args.indexOf("--");
  return i < 0 ? [[...args], []] : [args.slice(0, i), args.slice(i + 1)];
}

function base(rc: RunConfig, adapter: string, cwd: string): LaunchConfig {
  return {
    name: rc.name,
    adapter,
    request: "launch",
    program: null,
    args: [],
    cwd,
    env: { ...rc.env },
    ...(rc.elevated ? { elevated: true } : {}),
    extraJson: null,
  };
}

/**
 * `rc` with its `.env` files loaded underneath its explicit variables (mirrors Run):
 * Debug used to drop them because `base` only copies `env`. Absolute paths go to the
 * backend, which parses with the same loader runs use.
 */
export async function withEnvFiles(rc: RunConfig, root: string): Promise<RunConfig> {
  const files = rc.envFiles?.filter((f) => f.trim()) ?? [];
  if (!files.length) return rc;
  const loaded = await call(commands.runEnvFiles(files.map((f) => join(root, f))));
  return { ...rc, env: { ...loaded, ...rc.env } };
}

function cargoLaunch(rc: RunConfig, cwd: string, adapter: string): LaunchConfig {
  const [cargoArgs, trailing] = splitAtDashDash(rc.args);
  const [sub, ...rest] = cargoArgs;
  const parsed = cargoArguments(rest);
  let programArgs = trailing;
  let args: string[];
  let filter: { name?: string; kind?: string } | undefined;
  if (sub === "test" || sub === "t" || sub === "nextest") {
    const options = parsed.filter(([a]) => a!.startsWith("-") && a !== "--no-run").flat();
    const names = parsed.filter(([a]) => !a!.startsWith("-")).flat();
    // Any name keeps the examples out of the build. For nextest that is its `run`: it takes several names, cargo one.
    args = ["test", "--no-run", ...options, ...names.slice(0, 1)];
    if (sub === "nextest") names.shift();
    programArgs = [...names, ...trailing];
  } else {
    let options = rest;
    const positional = parsed.findIndex(([a]) => !a!.startsWith("-"));
    if ((sub === "run" || sub === "r") && positional >= 0) {
      // `cargo run` gives the program everything from the first positional argument on, `--` included.
      options = parsed.slice(0, positional).flat();
      programArgs = rc.args.slice(1 + options.length);
    }
    args = ["build", ...options];
    const bin = options.indexOf("--bin");
    if (bin >= 0 && options[bin + 1]) filter = { name: options[bin + 1], kind: "bin" };
    const example = options.indexOf("--example");
    if (example >= 0 && options[example + 1]) filter = { name: options[example + 1], kind: "example" };
    if (!filter) filter = { kind: "bin" };
  }
  return {
    ...base(rc, adapter, cwd),
    args: programArgs,
    extraJson: JSON.stringify({
      cargo: filter ? { args, filter } : { args },
      ...(adapter === "codelldb" ? { sourceLanguages: ["rust"] } : {}),
      // lldb-dap takes the environment as `KEY=VALUE` strings.
      ...(adapter === "lldb-dap" ? { env: Object.entries(rc.env).map(([k, v]) => `${k}=${v}`) } : {}),
    }),
  };
}

const PYTHON_NAME = /^python[\d.]*(\.exe)?$/i;

/** `python` on Windows (`python3` is at most a Store alias there, and venvs have no `python3.exe`), `python3` elsewhere. */
function systemPython(): string {
  return hostOs() === "windows" ? "python" : "python3";
}

function pythonFor(rc: RunConfig, cwd: string): string {
  const cmd = rc.command;
  if (PYTHON_NAME.test(commandName(cmd))) return resolveCommand(cmd, cwd);
  // A venv tool such as `.venv/bin/pytest` or `.venv\Scripts\pytest.exe`: use the interpreter next to it.
  const dir = cmd.slice(0, Math.max(cmd.lastIndexOf("/"), cmd.lastIndexOf("\\")) + 1);
  if (dir) return resolveCommand(dir + (hostOs() === "windows" ? "python.exe" : "python"), cwd);
  return systemPython();
}

/** Project managers whose `run` executes in the project's environment (`uv run python …`). */
const PYTHON_RUNNERS = new Set(["uv", "poetry", "pdm", "pipenv", "hatch", "rye"]);

/** `uv run` / `poetry run` / `pdm run` options that take a separate value. */
const RUNNER_VALUE_OPTIONS = new Set([
  "--with",
  "--with-editable",
  "--with-requirements",
  "--project",
  "--directory",
  "--python",
  "--package",
  "--extra",
  "--group",
  "--env-file",
  "--index",
  "--index-url",
  "--extra-index-url",
]);

/** Index of what `run` runs, past the manager's own options (`run --with rich --no-sync app.py`). */
function runnerOptionsEnd(args: readonly string[]): number {
  let i = 1;
  while (i < args.length && args[i]!.startsWith("-") && args[i] !== "-m" && args[i] !== "--module")
    i += RUNNER_VALUE_OPTIONS.has(args[i]!) ? 2 : 1;
  return Math.min(i, args.length);
}

function debugpyLaunch(rc: RunConfig, cwd: string, templates: TemplateBreakpoints): LaunchConfig {
  const out = base(rc, "debugpy", cwd);
  const dbg = workflowSettings().debugger;
  const extra: Record<string, unknown> = {
    python: pythonFor(rc, cwd),
    // On a terminal the program reads what is typed in the debug console (`input()`); its
    // output reaches the console from there, so debugpy doesn't capture it a second time.
    console: "integratedTerminal",
    justMyCode: dbg.skipLibraryCode,
    subProcess: dbg.python.attachSubprocess,
  };
  if (dbg.python.gevent) extra.gevent = true;
  if (dbg.python.showReturnValues) extra.showReturnValue = true;
  const name = commandName(rc.command);
  let args = rc.args;
  let tool: string | null = PYTHON_NAME.test(name) ? null : name;
  const at = PYTHON_RUNNERS.has(name) && args[0] === "run" ? runnerOptionsEnd(args) : 0;
  if (at && args[at]) {
    // The debuggee runs through the manager (`uv run [options] python <debugpy> …`) to get the
    // project's environment; the adapter and its launcher need a plain interpreter. The
    // manager's own options (`--with rich`, `--no-sync`, `--project member`) stay with it (#5874).
    const named = PYTHON_NAME.test(args[at]!);
    extra.python = [resolveCommand(rc.command, cwd), ...args.slice(0, at), named ? args[at]! : "python"];
    extra.debugLauncherPython = systemPython();
    args = args.slice(named ? at + 1 : at);
    if (args[0] === "--module") args = ["-m", ...args.slice(1)];
    // `uv run app.py` / `uv run -m app` run Python directly; anything else is a console script.
    tool = named || args[0] === "-m" || args[0]!.endsWith(".py") ? null : args[0]!;
    if (tool) args = args.slice(1);
  }
  if (tool) {
    // A console script (`pytest`, `uvicorn`, …): run it as a module; `django-admin` is `python -m django`.
    extra.module = tool === "django-admin" ? "django" : tool;
    out.args = [...args];
  } else if (args[0] === "-m" && args[1]) {
    extra.module = args[1];
    out.args = args.slice(2);
  } else if (args[0]) {
    out.program = join(cwd, args[0]);
    out.args = args.slice(1);
    if (args[0].endsWith("manage.py")) extra.django = true;
  }
  // Werkzeug's in-browser debugger would catch exceptions before debugpy does. A reloader serves requests from
  // a child process, which stops at breakpoints only when subprocesses are attached: without that, no reload.
  const served = out.args ?? [];
  const run = served.indexOf("run");
  if (extra.module === "flask" && run >= 0) {
    const off = ["--no-debugger", ...(dbg.python.attachSubprocess ? [] : ["--no-reload"])];
    out.args = [...served.slice(0, run + 1), ...off.filter((a) => !served.includes(a)), ...served.slice(run + 1)];
  } else if (extra.module === "uvicorn" && !dbg.python.attachSubprocess) {
    out.args = served.filter((a) => a !== "--reload");
  }
  // A Django Template's breakpoint needs `django` however Django starts (uvicorn, gunicorn, pytest-django).
  if (extra.module === "django" || templates.django) extra.django = true;
  // Jinja2 templates' breakpoints: Flask, or one already in a template (`python app.py`). Not on for every
  // run: debugpy would take any non-`.py` breakpoint (a page's script) for a template one and trace every frame.
  if (!extra.django && (extra.module === "flask" || templates.jinja)) extra.jinja = true;
  out.extraJson = JSON.stringify(extra);
  return out;
}

/** Replaced by the backend with one free local port per launch (`ide-dap` `FREE_PORT_PLACEHOLDER`). */
const FREE_PORT = "${freePort}";

/** Deno subcommands that run code and take `--inspect-wait`. */
const DENO_RUNS = new Set(["run", "test", "bench", "serve", "eval"]);

/**
 * `deno run …` (and test / bench / serve / eval) under js-debug: Deno waits on its V8
 * inspector at a free port and js-debug attaches to it (`attachSimplePort`), like the
 * VS Code Deno extension. `null` for subcommands that can't take the flag (`deno task`).
 */
function denoRuntime(rc: RunConfig): Record<string, unknown> | null {
  const [sub, ...rest] = rc.args;
  if (!sub || !DENO_RUNS.has(sub)) return null;
  const flags = rest.filter((a) => !/^--inspect(-brk|-wait)?(=|$)/.test(a));
  return {
    runtimeExecutable: rc.command,
    runtimeArgs: [sub, `--inspect-wait=127.0.0.1:${FREE_PORT}`, ...flags],
    attachSimplePort: FREE_PORT,
  };
}

function commandName(cmd: string) {
  return (cmd.split(/[\\/]/).pop() ?? cmd).replace(/\.(exe|cmd)$/i, "");
}

/**
 * Why `rc` can't be debugged even though it names a debugger, or null when it can.
 * Bun's inspector speaks the WebKit Inspector protocol, which js-debug can't attach to.
 * Java configurations reach this only when the Run feature found no JVM to attach to.
 */
export function debugUnsupportedReason(rc: RunConfig): string | null {
  // java-debug runs inside jdtls: it launches Application configurations or attaches to a JDWP agent.
  if (rc.debugAdapter === "java-debug")
    return "The Java debugger can't start this command itself. Debug an Application, Spring Boot, Maven or Gradle configuration, or start the JVM with a JDWP agent and attach with a Remote JVM Debug configuration.";
  const name = commandName(rc.command);
  if (rc.debugAdapter === "js-debug" && (rc.kind === "bun" || (name === "bun" && rc.kind !== "npm")))
    return (
      "Bun's inspector speaks the WebKit Inspector protocol, which the JavaScript debugger (vscode-js-debug) " +
      "can't attach to. Use the bun-dap debugger, or run it with `bun --inspect` and open the printed debug.bun.sh link."
    );
  if (rc.kind === "deno" || name === "deno") {
    if (!denoRuntime(rc))
      return `\`deno ${rc.args[0] ?? ""}\` can't be started with the debugger. Debug a \`deno run\` or \`deno test\` configuration instead.`;
  }
  return null;
}

function jsDebugLaunch(rc: RunConfig, cwd: string): LaunchConfig {
  const out = base(rc, "js-debug", cwd);
  const extra: Record<string, unknown> = {
    type: "pwa-node",
    console: "integratedTerminal",
    skipFiles: workflowSettings().debugger.skipLibraryCode ? ["<node_internals>/**", "**/node_modules/**"] : [],
    autoAttachChildProcesses: true,
  };
  const name = commandName(rc.command);
  const deno = name === "deno" ? denoRuntime(rc) : null;
  if (deno) {
    Object.assign(extra, deno);
  } else if (name === "node" && rc.args[0] && !rc.args[0].startsWith("-")) {
    out.program = join(cwd, rc.args[0]);
    out.args = rc.args.slice(1);
    // The Node.js the run configuration picked (settings / version manager), not PATH's.
    if (rc.command !== name) extra.runtimeExecutable = resolveCommand(rc.command, cwd);
  } else {
    extra.runtimeExecutable = rc.command;
    extra.runtimeArgs = [...rc.args];
  }
  out.extraJson = JSON.stringify(extra);
  return out;
}

function bunDapLaunch(rc: RunConfig, cwd: string): LaunchConfig {
  const out = base(rc, "bun-dap", cwd);
  // `bun run <file> [args…]`: the file and its arguments come from the command line itself.
  const [, file = "", ...args] = rc.args[0] === "run" ? rc.args : ["run", ...rc.args];
  const extra: Record<string, unknown> = {
    program: join(cwd, file),
    runtime: rc.command,
    runtimeArgs: args,
  };
  out.extraJson = JSON.stringify(extra);
  return out;
}

/**
 * A directory target as `go` reads it from the module folder: `cmd/server` alone names an import
 * path (`package cmd/server is not in std`), `./cmd/server` the folder.
 */
function goTarget(scope: string | undefined, target: string): string {
  return scope === "directory" && !target.startsWith(".") && !isAbsolutePath(target) ? `./${target}` : target;
}

function delveLaunch(rc: RunConfig, cwd: string, root: string): LaunchConfig {
  const out = base(rc, "delve", cwd);
  const p = rc.params;
  if (p?.goKind) {
    const module = join(root, p.module || ".");
    const target = p.target || ".";
    out.program =
      p.scope === "package" && !target.startsWith(".") && !isAbsolutePath(target)
        ? target
        : join(module, target.split("|")[0]!.trim());
    const test = p.goKind === "test";
    const parsed = delveLaunch(
      {
        ...rc,
        params: undefined,
        args: [
          test ? "test" : "build",
          ...parseArgs(p.toolArgs ?? ""),
          ...(test && p.pattern ? ["-run", p.pattern] : []),
          target,
          ...(test ? ["-args", ...parseArgs(p.programArgs ?? "")] : []),
        ],
      },
      module,
      root,
    );
    const toolArgs = parseArgs(JSON.parse(parsed.extraJson!).buildFlags ?? "");
    out.args = test ? parsed.args : parseArgs(p.programArgs ?? "");
    out.extraJson = JSON.stringify({
      mode: p.goKind === "test" ? "test" : "debug",
      buildFlags: toolArgs,
      dlvCwd: module,
      ...(p.scope === "file" ? { __goFiles: target.split("|").map((f) => join(module, f.trim())) } : {}),
      __goToolArgs: toolArgs,
      ...(p.scope === "file" ? {} : { __goTargets: [goTarget(p.scope, target)] }),
      __goBuildDir: module,
      __goExecutable: resolveCommand(rc.command, module),
      __goUseTags: p.useTags !== "false",
      ...(p.outputDir ? { output: join(root, `${p.outputDir}/go-debug`) } : {}),
    });
    return out;
  }
  const [sub, ...rest] = rc.args;
  const test = sub === "test";
  const flags: string[] = [];
  const testFlags: string[] = [];
  const targets: string[] = [];
  let programArgs: string[] = [];
  const boolFlags = new Set([
    "-a",
    "-n",
    "-race",
    "-msan",
    "-asan",
    "-cover",
    "-linkshared",
    "-modcacherw",
    "-buildvcs",
    "-trimpath",
    "-v",
    "-work",
    "-x",
    "-json",
    "-c",
  ]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || (test && a === "-args")) {
      programArgs = rest.slice(i + 1);
      break;
    }
    const selection =
      test &&
      /^-(?:test\.)?(run|skip|bench|benchtime|count|timeout|parallel|cpu|list|fuzz|fuzztime|fuzzminimizetime)(?:=(.*))?$/.exec(
        a,
      );
    if (test && /^-(?:test\.)?(short|failfast|benchmem|fullpath|artifacts|v)(?:=|$)/.test(a)) {
      testFlags.push(a.startsWith("-test.") ? a : a.replace(/^-/, "-test."));
    } else if (selection) {
      const value = selection[2] ?? rest[++i];
      if (value !== undefined) testFlags.push(`-test.${selection[1]}`, value);
    } else if (a.startsWith("-")) {
      if (test && (a === "-json" || a === "-c")) continue;
      flags.push(a);
      if (!a.includes("=") && !boolFlags.has(a) && rest[i + 1] !== undefined) flags.push(rest[++i]!);
    } else if (
      sub === "run" &&
      targets.length &&
      !(a.endsWith(".go") && targets.every((target) => target.endsWith(".go")))
    ) {
      programArgs = rest.slice(i);
      break;
    } else targets.push(a);
  }
  const target = targets[0] ?? ".";
  out.program =
    !target.startsWith(".") && !isAbsolutePath(target) && !target.endsWith(".go") ? target : join(cwd, target);
  out.args = [...testFlags, ...programArgs];
  out.extraJson = JSON.stringify({
    mode: test ? "test" : "debug",
    ...(flags.length ? { buildFlags: formatArgs(flags) } : {}),
    __goToolArgs: flags,
    __goTargets: targets.length ? targets : ["."],
    __goBuildDir: cwd,
    __goExecutable: resolveCommand(rc.command, cwd),
    __goUseTags: rc.params?.useTags !== "false",
  });
  return out;
}

/** The scene a `godot --path <dir> [scene]` command line plays: `main`, or a `res://` path. */
export function godotScene(args: readonly string[]): string {
  const scene = args.find((a, i) => args[i - 1] !== "--path" && /\.t?scn$/i.test(a));
  if (!scene) return "main";
  return scene.startsWith("res://") ? scene : `res://${scene.replace(/^\.\//, "")}`;
}

/**
 * Godot: the adapter inside the editor plays the scene itself (with the editor's run
 * settings), so the launch names the project (checked against the editor's) and the scene.
 */
function godotLaunch(rc: RunConfig, cwd: string): LaunchConfig {
  const i = rc.args.indexOf("--path");
  const dir = i >= 0 ? rc.args[i + 1] : undefined;
  const project = dir ? join(cwd, dir) : cwd;
  return { ...base(rc, "godot", project), extraJson: JSON.stringify({ project, scene: godotScene(rc.args) }) };
}

/** A native program under CodeLLDB, lldb-dap or GDB: program, args, cwd, env. */
function nativeLaunch(rc: RunConfig, cwd: string, adapter: string): LaunchConfig {
  const out: LaunchConfig = { ...base(rc, adapter, cwd), program: resolveCommand(rc.command, cwd), args: [...rc.args] };
  // `swift run [flags] <product> <args…>`: debug the product its before launch build left behind,
  // found by the backend with `swift build [flags] --show-bin-path`.
  let swiftpm: { product: string; buildArgs: string[] } | undefined;
  const product = rc.kind === "swiftpm" ? rc.params?.product : undefined;
  if (product && rc.args.includes(product)) {
    const at = rc.args.indexOf(product);
    out.program = join(cwd, rc.params?.program || product);
    out.args = rc.args.slice(at + 1);
    swiftpm = { product, buildArgs: rc.args.slice(1, at).filter((a) => a !== "--skip-build") };
  }
  // lldb-dap takes the environment as `KEY=VALUE` strings.
  if (adapter === "lldb-dap") {
    const from = rc.params?.cmakeSourceRoot;
    const to = rc.params?.cmakeCanonicalSourceRoot;
    out.extraJson = JSON.stringify({
      env: Object.entries(rc.env).map(([k, v]) => `${k}=${v}`),
      ...(swiftpm ? { swiftpm } : {}),
      // The debugger of the CMake profile's toolchain (a MinGW gdb): the backend runs it.
      ...(rc.params?.debugger ? { __adapterCommand: rc.params.debugger } : {}),
      ...(from && to && from !== to ? { sourceMap: [[from, to]] } : {}),
    });
  } else if (rc.kind === "zig-application" || rc.params?.language === "zig") {
    // Zig under CodeLLDB: without a source language, evaluation stays LLDB's own
    // (the default Rust mode would shape `Evaluate Expression` as Rust).
    out.extraJson = JSON.stringify({ sourceLanguages: [] });
  }
  // A CMake target: the backend adds its toolchain's environment (environment file, Visual Studio);
  // `null` for a build directory found without profiles, which gets the default toolchain's file.
  const toolchain = rc.params?.cmakeToolchain ?? (rc.id.startsWith("cmake:") ? null : undefined);
  if (toolchain !== undefined) {
    out.extraJson = JSON.stringify({
      ...(out.extraJson ? JSON.parse(out.extraJson) : {}),
      __cmakeToolchain: toolchain,
    });
  }
  return out;
}

/**
 * Flutter: `flutter debug_adapter` starts the tool itself, so `program` is the
 * entry point (`lib/main.dart`) — never the interpreter named by `command`.
 */
function flutterLaunch(rc: RunConfig, cwd: string, adapter: string): LaunchConfig {
  // A Flutter configuration names its entry point with `--target`; a file-scoped one carries
  // it as its last `.dart` argument (`dart run lib/main.dart`). Either may name none, which
  // is the conventional Flutter entry point.
  const run = rc.kind === "flutter" ? parseFlutterRun(rc.args) : null;
  const named = run ? run.entry : [...rc.args].reverse().find((a) => a.endsWith(".dart"));
  const entry = named ?? "lib/main.dart";
  const toolArgs = run?.rest ?? [];
  const device = flutterDeviceFor(rc);
  // `__flutterDevice` becomes `-d` only if the backend finds this is a Flutter project: the
  // same adapter debugs plain Dart programs.
  const extra = { ...(toolArgs.length ? { toolArgs } : {}), ...(device ? { __flutterDevice: device } : {}) };
  return {
    ...base(rc, adapter, cwd),
    program: join(cwd, entry),
    extraJson: Object.keys(extra).length ? JSON.stringify(extra) : null,
  };
}

/**
 * Flutter add-to-app: the host app is built and installed by its own Gradle
 * build, so the debugger attaches to the already running app instead of
 * launching `lib/main.dart` (which would build the module on its own).
 *
 * `params.vm-service-uri` pins the VM Service endpoint (`flutter attach
 * --debug-uri`); without it `flutter attach` discovers the running app on the
 * device. `params.device`, else the toolbar's device, becomes `-d <device>`.
 * A Flutter run configuration (Flutter Attach) adds its entry point as
 * `--target` and its `params.attachArgs`.
 */
function flutterAttach(rc: RunConfig, cwd: string, adapter: string): LaunchConfig {
  const p = rc.params ?? {};
  const uri = p["vm-service-uri"] || p.vmServiceUri;
  const device = flutterDeviceFor(rc);
  const entry = rc.kind === "flutter" ? (parseFlutterRun(rc.args).entry ?? "lib/main.dart") : null;
  const toolArgs = [...(device ? ["-d", device] : []), ...parseArgs(p.attachArgs ?? "")];
  // `__flutter` tells the adapter launcher to use `flutter debug_adapter`
  // whatever the working directory holds (an add-to-app module lives below a
  // workspace root that has no Flutter dependency of its own). It is removed
  // before the request reaches the adapter.
  const extra: Record<string, unknown> = { __flutter: true };
  if (uri) extra.vmServiceUri = uri;
  if (toolArgs.length) extra.toolArgs = toolArgs;
  return {
    ...base(rc, adapter, cwd),
    request: "attach",
    program: entry && join(cwd, entry),
    extraJson: JSON.stringify(extra),
  };
}

const PHP_NAME = /^php(\d+(\.\d+)*)?(\.exe)?$/i;

/** PHP's options whose value is the next argument (`-S 127.0.0.1:8000`, `-t public`). */
const PHP_VALUE_OPTIONS = new Set(["-S", "-t", "-c", "-d", "-z"]);

/** Where the script is among `php`'s arguments, after its options and their values; -1 without one. */
function phpScriptIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (PHP_VALUE_OPTIONS.has(arg)) i++;
    else if (!arg.startsWith("-")) return i;
  }
  return -1;
}

/**
 * php-debug runs `runtimeExecutable runtimeArgs program args` and doesn't enable Xdebug: debug mode and
 * the connection back come from `-d` options, to the free port php-debug picks for `port: 0` (another
 * IDE may listen on 9003). `php` is the PHP chosen in Settings, used when the command doesn't name one.
 */
function phpDebugLaunch(rc: RunConfig, cwd: string, php: string | null): LaunchConfig {
  const name = rc.command.split(/[\\/]/).pop() ?? rc.command;
  const runtimeArgs = ["-dxdebug.mode=debug", "-dxdebug.start_with_request=yes", "-dxdebug.client_port=${port}"];
  let runtime = php;
  let program: string;
  let args: string[];
  if (PHP_NAME.test(name)) {
    // `php [options] script args`: the options stay with PHP; the script is a file (`artisan`).
    // Its own web server (`php -S … -t public`) has none: every request is a session.
    if (name !== rc.command) runtime = resolveCommand(rc.command, cwd);
    const at = phpScriptIndex(rc.args);
    runtimeArgs.push(...(at < 0 ? rc.args : rc.args.slice(0, at)));
    program = at < 0 ? "" : join(cwd, rc.args[at]!);
    args = at < 0 ? [] : rc.args.slice(at + 1);
  } else {
    // A PHP script run directly (`vendor/bin/phpunit`; on Windows its `.bat` shim sits beside it).
    program = resolveCommand(rc.command.replace(/\.bat$/i, ""), cwd);
    args = [...rc.args];
  }
  return {
    ...base(rc, "php-debug", cwd),
    program,
    args,
    extraJson: JSON.stringify({ port: 0, runtimeArgs, ...(runtime ? { runtimeExecutable: runtime } : {}) }),
  };
}

/**
 * The launch configuration that debugs `rc`, or `null` when it has no adapter.
 * `root` is the project root (default working directory); `templates` are debugpy's (`templateBreakpoints`).
 */
export function launchConfigFor(
  rc: RunConfig,
  root: string,
  php: string | null = null,
  templates = NO_TEMPLATE_BREAKPOINTS,
): LaunchConfig | null {
  const adapter = rc.debugAdapter;
  if (!adapter || debugUnsupportedReason(rc)) return null;
  const cwd = rc.cwd ? join(root, rc.cwd) : root;
  if (adapter === "dart") {
    return rc.params?.request === "attach" ? flutterAttach(rc, cwd, adapter) : flutterLaunch(rc, cwd, adapter);
  }
  if (adapter === "codelldb" || adapter === "lldb-dap" || adapter === "gdb") {
    return rc.kind === "cargo" ? cargoLaunch(rc, cwd, adapter) : nativeLaunch(rc, cwd, adapter);
  }
  if (adapter === "debugpy") return debugpyLaunch(rc, cwd, templates);
  if (adapter === "js-debug") return jsDebugLaunch(rc, cwd);
  if (adapter === "bun-dap") return bunDapLaunch(rc, cwd);
  if (adapter === "delve") return delveLaunch(rc, cwd, root);
  if (adapter === "godot") return godotLaunch(rc, cwd);
  if (adapter === "php-debug") return phpDebugLaunch(rc, cwd, php);
  if (adapter === "netcoredbg" && rc.kind === "dotnet-test") return null;
  if (adapter === "netcoredbg" && rc.kind === "dotnet") {
    if (!rc.params?.targetPath) return null;
    return {
      ...base(rc, adapter, cwd),
      program: rc.params.targetPath,
      args: dotnetLaunchArgs(rc.params, hostOs() === "windows"),
      extraJson: JSON.stringify({ justMyCode: workflowSettings().debugger.skipLibraryCode }),
    };
  }
  // Adapters without a template (hidden in Edit Configurations): generic arguments.
  return {
    ...base(rc, adapter, cwd),
    program: resolveCommand(rc.command, cwd),
    args: [...rc.args],
  };
}
