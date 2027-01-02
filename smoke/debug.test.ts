/**
 * Debugging each language's `fixtures/` project the way the editor does: a breakpoint on the
 * entry point's "Set a breakpoint here" line, Debug from the file's context (or a saved
 * configuration, when the debugger is an explicit choice), then the paused frame, its
 * variables, evaluation, Step Over and Resume, with the debugger the IDE installs (GDB:
 * the toolchain's own, 14+ for its DAP interpreter).
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { Channel } from "@tauri-apps/api/core";
import { commands, type HeapProgress, type InstallEvent, type TraceProgress } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { openProject, useProject } from "@/platform/project";
import { activate as activateBuild } from "@/features/build";
import { activate as activateBuildTools } from "@/features/build-tools";
import { useBuild } from "@/features/build-tools/store";
import { activate as activateDebugger } from "@/features/debugger";
import { addBreakpoint, flushBreakpoints } from "@/features/debugger/breakpoints/store";
import {
  setExceptionCondition,
  setExceptionFilter,
  useExceptionBreakpoints,
} from "@/features/debugger/breakpoints/exceptions";
import { nodeRemoteType, remoteWaitingNote } from "@/features/debugger/remote";
import {
  activeSession,
  evaluate,
  isLive,
  rootOf,
  selectSession,
  sessionSupports,
  startSession,
  useDebug,
  useExecutionPoint,
} from "@/features/debugger/state";
import { activate as activateRun } from "@/features/run";
import { resetRuns, runtime, startRun, useRun } from "@/features/run/store";
import { newConfigOfType, withParams } from "@/features/run/types";
import { activateWorkbench } from "@/workbench/activate";
import { useNotifications } from "@/workbench/notificationStore";
import { connectDesktop } from "./desktop";
import { repoRoot, Server } from "./server";

interface Case {
  fixture: string;
  /** Runs in the project copy first (installs its dependencies). */
  setup?: (root: string) => void;
  /** The IDE's tools that debug it, installed unless found. */
  tools: string[];
  /** The adapter of the session Debug starts. */
  adapter: string;
  /** A system tool that ships with the toolchain (the IDE does not install it): `adapter` is run to check it. */
  system?: boolean;
  /** A saved configuration to debug (the debugger is its explicit choice), instead of the file's context. */
  configId?: string;
  /** Also runs this configuration without the debugger and checks its output. */
  runOutput?: string;
  /** Global settings (key: value) written before the project opens. */
  settings?: Record<string, unknown>;
  /** The title of a notification Debug shows. */
  notice?: string;
  /** Instances, fields and referrers may answer `timedOut` while the adapter is still busy after a stop. */
  retryTimedOut?: boolean;
  /** The entry point, debugged from its context. */
  file: string;
  /** A variable of the paused frame. */
  variable: string;
  /** Its value once the adapter has filled in a placeholder (`invalidated`), as the Variables pane shows it. */
  filledValue?: RegExp;
  /** An expression evaluated there (Evaluate Expression), and its value. */
  evaluate: [string, RegExp];
  /** A statement executed there, followed by an expression that observes its side effect. */
  statements?: { execute: string; observe: [string, RegExp] }[];
  /** A server: the breakpoint is in this request's handler, and the session is stopped at the end. */
  request?: string;
  /** The exit line the console ends with once the program has finished. */
  exitLine?: string;
  /** JVM languages: the live instances of a class the paused program holds (Memory tab). */
  memory?: { className: string; instances: number };
  /** JVM languages: a class of the heap snapshot captured there and its instance count. */
  heap?: { className: string; instances: number };
  /** JVM languages: that class's instances, a field of the first one and its referrers (Show Instances). */
  instances?: { className: string; count: number; field: string };
  /**
   * Java: after Step Over, the session runs to the line of `file` holding `at`, traces the
   * stream chain there by running it, then still stops at the breakpoint on the entry point's
   * line holding `next`.
   */
  streamTrace?: { file: string; at: string; next: string };
}

/** Debugging the Kotlin fixture, with either debugger. */
const kotlin = {
  fixture: "kotlin-gradle",
  file: "src/main/kotlin/com/example/library/App.kt",
  variable: "library",
  evaluate: ["library", /Library/] as [string, RegExp],
  // Gradle forks the JVM and the debugger attaches to it: the attach-session path.
  memory: { className: "com.example.library.Book", instances: 3 },
  heap: { className: "com.example.library.Book", instances: 3 },
  instances: { className: "com.example.library.Book", count: 3, field: "title" },
};

const CASES: Record<string, Case> = {
  typescript: {
    fixture: "ts-app",
    setup: (root) => execFileSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, stdio: "ignore" }),
    tools: ["js-debug"],
    adapter: "js-debug",
    file: "src/index.ts",
    variable: "cart",
    evaluate: ["cart.items.length", /^2$/],
  },
  python: {
    fixture: "python-app",
    setup: (root) => execFileSync("python3", ["-m", "venv", ".venv"], { cwd: root, stdio: "ignore" }),
    tools: ["debugpy"],
    adapter: "debugpy",
    file: "src/tasks/cli.py",
    variable: "tasks",
    evaluate: ["len(tasks.pending())", /^3$/],
  },
  rust: {
    fixture: "rust-app",
    tools: ["codelldb"],
    adapter: "codelldb",
    file: "src/main.rs",
    variable: "inventory",
    evaluate: ["inventory", /\S/],
  },
  go: {
    fixture: "go-app",
    tools: ["delve"],
    adapter: "delve",
    file: "cmd/server/main.go",
    variable: "r",
    evaluate: ["r.Method", /^"GET"$/],
    request: "http://127.0.0.1:8080/notes?q=openidea",
  },
  java: {
    fixture: "java-app",
    tools: ["java-debug"],
    settings: { "languageServers.java-analyzer.enabled": false },
    adapter: "java-debug",
    file: "src/main/java/com/example/orders/App.java",
    variable: "book",
    evaluate: ["book.size()", /^3$/],
    statements: [{ execute: "unused = 7;", observe: ["unused", /^7$/] }],
    memory: { className: "com.example.orders.OrderBook", instances: 1 },
    heap: { className: "com.example.orders.OrderBook", instances: 1 },
    instances: { className: "com.example.orders.OrderBook", count: 1, field: "orders" },
    streamTrace: {
      file: "src/main/java/com/example/orders/OrderBook.java",
      at: "return orders.stream().filter(",
      next: 'System.out.println("alice placed',
    },
  },
  "java-analyzer": {
    fixture: "java-app",
    setup: (root) => {
      const file = join(root, "src/main/java/com/example/orders/App.java");
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace(
          "int unused = 42;",
          'int unused = 42;\n        args = new String[]{"before", "before"};',
        ),
      );
    },
    tools: ["java-analyzer"],
    settings: { "languageServers.jdtls.enabled": false },
    adapter: "java-analyzer",
    exitLine: "Process finished with exit code 0",
    file: "src/main/java/com/example/orders/App.java",
    variable: "book",
    evaluate: ["book.size()", /^3$/],
    statements: [
      { execute: 'args[1] = "sadas"', observe: ["args[1]", /^"sadas"$/] },
      { execute: "unused = unused + 1;", observe: ["unused", /^43$/] },
      {
        execute: '{ unused = 1; unused = unused + 2; args[unused - 2] = "after"; }',
        observe: ["args[1]", /^"after"$/],
      },
      { execute: "args[0] = args[1]; book.size();", observe: ["args[0]", /^"after"$/] },
    ],
  },
  // The pinned kotlin-lsp opens a debug server but refuses to debug.
  kotlin: {
    ...kotlin,
    tools: ["kotlin-lsp", "kotlin-debug-adapter"],
    adapter: "kotlin-debug-adapter",
    notice: "Debugging Kotlin with kotlin-debug-adapter",
  },
  "kotlin-fwcd": {
    ...kotlin,
    tools: ["kotlin-debug-adapter"],
    adapter: "kotlin-debug-adapter",
    settings: { languageServers: { "kotlin-lsp": { enabled: false } } },
    notice: "Debugging Kotlin with kotlin-debug-adapter",
  },
  // GDB's own DAP interpreter (GDB 14+), the configuration's explicit debugger choice:
  // the C/C++ default stays lldb-dap. GDB 15.0.50.20240403-0ubuntu1 says `15`.
  c: {
    fixture: "c-app",
    setup: (root) => execFileSync("make", ["app-c"], { cwd: root, stdio: "ignore" }),
    tools: [],
    adapter: "gdb",
    system: true,
    configId: "user:app-c",
    file: "src/main.c",
    variable: "value",
    evaluate: ["print value", / = [0-9]/],
  },
  cpp: {
    fixture: "c-app",
    setup: (root) => execFileSync("make", ["app-cpp"], { cwd: root, stdio: "ignore" }),
    tools: [],
    adapter: "gdb",
    system: true,
    configId: "user:app-cpp",
    file: "src/main.cpp",
    variable: "line",
    evaluate: ["print line", / = /],
  },
  // Zig ships no debugger of its own: CodeLLDB debugs the binary `zig build` produces.
  // The breakpoint lands on the last use of `sum`: zig's debuginfo gives a const local a
  // location only within its live range, so `prices` (used earlier) is not in the frame.
  zig: {
    fixture: "zig-app",
    tools: ["codelldb"],
    adapter: "codelldb",
    file: "src/main.zig",
    variable: "sum",
    evaluate: ["sum", /13497/],
  },
  csharp: {
    fixture: "csharp-app",
    // Restores Newtonsoft.Json and builds what Debug launches (the IDE's Before launch build runs from the Run UI).
    setup: (root) => execFileSync("dotnet", ["build", "-v", "q", "-nologo"], { cwd: root, stdio: "ignore" }),
    tools: ["netcoredbg"],
    adapter: "netcoredbg",
    // The configuration the IDE detects for the project (C# files have no run gutter of their own).
    configId: "dotnet:Orders.csproj:run:",
    file: "Program.cs",
    variable: "order",
    evaluate: ["order.Quantity", /^3$/],
  },
  php: {
    fixture: "php-app",
    setup: (root) =>
      execFileSync("composer", ["install", "--no-interaction", "--no-progress"], { cwd: root, stdio: "ignore" }),
    tools: ["php-debug"],
    adapter: "php-debug",
    file: "bin/quote.php",
    variable: "$shipment",
    evaluate: ["count($shipment)", /^3$/],
  },
};

let deactivate: (() => void) | null = null;
let server: Server | null = null;
let disconnect: (() => void) | null = null;
let base = "";

/** Backend events received, for failure messages. */
const events: string[] = [];
beforeAll(() => {
  onIdeEvent("*", (e) =>
    events.push(
      e.type === "debug"
        ? `debug ${e.session} ${e.event.kind}`
        : e.type === "task"
          ? `task ${e.title}${e.done ? " (done)" : ""}`
          : e.type,
    ),
  );
  const disposers = [activateWorkbench(), activateBuildTools(), activateBuild(), activateRun(), activateDebugger()];
  deactivate = () => disposers.reverse().forEach((d) => d());
});
afterAll(() => deactivate?.());

async function teardown() {
  resetRuns();
  disconnect?.();
  disconnect = null;
  // `close` kills the server and what it started (debug adapters, language servers)
  // and waits until they're gone, so the removal below can't race their writes.
  await server?.close();
  server = null;
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  base = "";
}
afterEach(teardown);

async function open(c: Case): Promise<string> {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openidea-smoke-")));
  const root = join(base, c.fixture);
  cpSync(join(repoRoot, "fixtures", c.fixture), root, { recursive: true });
  c.setup?.(root);
  server = await Server.start(join(base, "home"));
  disconnect = connectDesktop(server);
  for (const [key, value] of Object.entries(c.settings ?? {})) {
    // oxlint-disable-next-line no-await-in-loop -- global settings are written one key at a time; ordering keeps the validated layer stack and SettingsChanged events correct
    await call(commands.settingsSet("global", key, JSON.stringify(value)));
  }
  await openProject(root);
  const trusted = await commands.projectTrustSet(root, true, false);
  if (trusted.status !== "ok") throw new Error(trusted.error.message);
  useProject.setState({ project: { ...useProject.getState().project!, trusted: true } });
  // Run and Debug follow the build (a Gradle project's Application runs through Gradle).
  await until(
    "the build model",
    () => {
      const error = useBuild.getState().error;
      if (error) throw new Error(`the build model did not load: ${error}`);
      return useBuildModel.getState().root === root && useBuildModel.getState().model;
    },
    5 * 60_000,
  );
  return root;
}

async function install(tool: string) {
  const tools = await call(commands.toolsList(null));
  // CI puts its pinned kotlin-lsp on `PATH`: that one is tested, not the latest release.
  const status = tools.find((t) => t.name === tool)?.status;
  if (status === "installed" || status === "onPath") return;
  const channel = new Channel<InstallEvent>();
  const info = await call(commands.toolsInstall(tool, nextRequestId(), channel));
  expect(info.status, `${tool} installs`).toBe("installed");
}

/** What the Debug and Run tool windows show, for failure messages. */
function shown(): string {
  const { sessions, console } = useDebug.getState();
  const debug = Object.values(sessions).map(
    (s) =>
      `debug ${s.id} ${s.name} ${s.status} ${s.stopReason ?? ""}\n` +
      (console[s.id] ?? [])
        .slice(-40)
        .map((l) => `  ${l.text}`)
        .join(""),
  );
  const runs = useRun.getState().sessions.map((s) => `run ${s.id} ${s.config.name} ${s.status} ${s.exitCode ?? ""}`);
  const notes = useNotifications.getState().items.map((n) => `${n.level}: ${n.title} ${n.body ?? ""}`);
  return [...debug, ...runs, ...notes, `events: ${events.slice(-60).join(", ")}`, server?.log() ?? ""].join("\n");
}

/** Waits for `value` to be truthy; fails with what the tool windows show. */
async function until<T>(what: string, value: () => T | null | undefined | false, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = value();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${shown()}`);
    // oxlint-disable-next-line no-await-in-loop -- deliberate polling delay before re-reading the shared UI/store state.
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Requests `url` once the debugged server accepts connections (the response waits for Resume). */
async function requestWhenListening(url: string) {
  for (let i = 0; i < 600; i++) {
    // oxlint-disable-next-line no-await-in-loop -- the loop returns on the first successful probe; parallel probes would open duplicate connections to the debugged server
    const connected = await new Promise<boolean>((resolve) => {
      const req = get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.on("socket", (socket) => socket.on("connect", () => resolve(true)));
      req.on("error", () => resolve(false));
    });
    if (connected) return;
    // oxlint-disable-next-line no-await-in-loop -- deliberate 500 ms backoff before the next probe
    await new Promise((r) => setTimeout(r, 500));
  }
}

const paused = () => {
  const s = activeSession();
  return s?.status === "paused" && s.frames.length > 0 ? s : null;
};

/** Paused, failing as soon as every session has ended instead. */
const pausedOrEnded = () => {
  const sessions = Object.values(useDebug.getState().sessions);
  if (sessions.length > 0 && sessions.every((s) => s.status === "terminated"))
    throw new Error(`the debugger ended before the breakpoint\n${shown()}`);
  return paused();
};

async function smoke(language: string, c = CASES[language]!) {
  const root = await open(c);
  // GDB ships with the toolchain (14+ for its DAP interpreter); the IDE does not install it.
  if (c.system) execFileSync(c.adapter, ["--version"], { stdio: "pipe" });
  for (const tool of c.tools)
    // oxlint-disable-next-line no-await-in-loop -- installs share the tools directory and reconfigure language servers; keep them ordered.
    await install(tool);

  const path = join(root, c.file);
  const content = readFileSync(path, "utf8");
  const marker = content.split("\n").findIndex((l) => l.includes("Set a breakpoint here"));
  const line = marker + 1;
  addBreakpoint(path, line);

  const started = Date.now();
  const begun = events.length;
  if (c.configId) {
    const config = (await call(commands.runConfigs(null))).find((cfg) => cfg.id === c.configId);
    expect(config, c.configId).toBeTruthy();
    if (c.runOutput) {
      const run = await startRun(config!);
      expect(run, shown()).toBeTruthy();
      const finished = await until("the run to exit", () =>
        useRun
          .getState()
          .sessions.find(
            (session) => session.id === run!.id && (session.status === "finished" || session.status === "failed"),
          ),
      );
      expect(finished.exitCode, shown()).toBe(0);
      expect(
        runtime(finished.id)
          ?.console.lines.map((line) => line.text)
          .join("\n"),
      ).toContain(c.runOutput);
    }
    await executeAction("debug.startConfig", config);
  } else {
    await executeAction("run.debugContext", { path, content });
  }
  if (c.request) void requestWhenListening(c.request);
  const s = await until("the breakpoint", pausedOrEnded, 5 * 60_000);
  const firstStop = Date.now() - started;
  expect(s.stopReason, `${s.stopDescription}\n${shown()}`).toBe("breakpoint");
  expect(rootOf(s).adapter, shown()).toBe(c.adapter);
  if (c.notice) {
    const titles = useNotifications.getState().items.map((n) => n.title);
    expect(titles, shown()).toContain(c.notice);
  }
  const top = s.frames[0]!;
  expect(top.path).toBe(path);
  expect(top.line).toBe(line);

  const scopes = await call(commands.debugScopes(s.id, top.id));
  let locals = await call(commands.debugVariables(s.id, scopes[0]!.variablesReference));
  expect(locals.map((v) => v.name)).toContain(c.variable);
  let filled = "";
  if (c.filledValue) {
    const since = Date.now();
    let epoch: number | null = null;
    let last = locals.find((v) => v.name === c.variable)?.value;
    while (!c.filledValue.test(last ?? "")) {
      if (Date.now() - since > 10_000) throw new Error(`${c.variable} stayed ${JSON.stringify(last)}\n${shown()}`);
      const now = useDebug.getState().variablesEpoch;
      if (now === epoch) {
        // oxlint-disable-next-line no-await-in-loop -- deliberate delay before rechecking the Variables pane's invalidation epoch.
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      // What the Variables pane does on each `invalidated`: pull the frame's locals again.
      epoch = now;
      // oxlint-disable-next-line no-await-in-loop -- the DAP scopes request must finish before the variables request that uses its reference.
      const again = await call(commands.debugScopes(s.id, top.id));
      // oxlint-disable-next-line no-await-in-loop -- the DAP variables request depends on the scopes response and feeds this loop's exit condition.
      locals = await call(commands.debugVariables(s.id, again.find((sc) => !sc.expensive)!.variablesReference));
      last = locals.find((v) => v.name === c.variable)?.value;
    }
    filled = ` (filled in after ${((Date.now() - since) / 1000).toFixed(1)} s)`;
  }

  // The value, not kotlin-lsp's "Collecting data…" placeholder.
  const value = await evaluate(c.evaluate[0], "repl", s);
  expect(value.value, c.evaluate[0]).toMatch(c.evaluate[1]);
  for (const statement of c.statements ?? []) {
    // oxlint-disable-next-line no-await-in-loop -- execute a statement before observing its side effect.
    await evaluate(statement.execute, "repl", s);
    // oxlint-disable-next-line no-await-in-loop -- each observation belongs to the preceding statement.
    const observed = await evaluate(statement.observe[0], "repl", s);
    expect(observed.value, statement.execute).toMatch(statement.observe[1]);
  }
  if (c.adapter === "gdb") {
    const expression = await evaluate(c.variable, "watch", s);
    expect(expression.value).toBeTruthy();
    const environment = await evaluate("environment_ok", "watch", s);
    expect(environment.value).toBe("1");
  }

  const filters = (await call(commands.debugExceptionFilters())).find((f) => f.session === rootOf(s).id);
  const filterIds = filters?.filters.map((f) => f.filter) ?? [];
  // The JVM debuggers offer caught / uncaught exceptions; Delve offers none.
  if (c.memory) expect(filterIds, `exception filters of ${c.adapter}`).not.toHaveLength(0);
  const waits = events.slice(begun).filter((e) => e.startsWith("task Waiting for")).length;
  console.info(
    `${language}: ${c.adapter} stopped after ${(firstStop / 1000).toFixed(1)} s (${waits} wait task events); ` +
      `${c.variable} = ${locals.find((v) => v.name === c.variable)?.value}${filled}; evaluated ${value.value}; ` +
      `exception filters [${filterIds.join(", ")}]`,
  );

  if (c.memory) {
    const memory = await call(commands.debugJvmMemoryClasses(s.id));
    if (memory.status === "ready") {
      const row = memory.snapshot.rows.find((r) => r.name === c.memory!.className);
      expect(row?.instances, `${c.memory.className} in the histogram\n${shown()}`).toBe(c.memory.instances);
    } else {
      // Attaching to a suspended JVM older than 17 hangs, so the backend refuses it by design.
      const { reason } = memory;
      const refused = reason.kind === "unsafeWhileSuspended" && reason.javaMajor > 0 && reason.javaMajor < 17;
      expect(refused, `memory unavailable: ${JSON.stringify(reason)}\n${shown()}`).toBe(true);
    }
  }

  if (c.heap) {
    const { className, instances } = c.heap;
    const snapshots = join(base, "home", "data", "cache", "heap-snapshots");
    const dirs = () =>
      existsSync(snapshots)
        ? readdirSync(snapshots, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
        : [];
    const phases: string[] = [];
    const progress = new Channel<HeapProgress>();
    progress.onmessage = (p) => {
      const phase = p.type === "dumping" ? "dumping" : p.phase;
      if (phases.at(-1) !== phase) phases.push(phase);
    };
    const since = Date.now();
    const captured = await call(commands.debugHeapCapture(s.id, nextRequestId(), progress));
    const captureMs = Date.now() - since;
    if (captured.status === "unavailable") {
      // The same refusal as the class table's, for the same reason.
      const { reason } = captured;
      const refused =
        reason.kind === "memory" &&
        reason.reason.kind === "unsafeWhileSuspended" &&
        reason.reason.javaMajor > 0 &&
        reason.reason.javaMajor < 17;
      expect(refused, `heap unavailable: ${JSON.stringify(reason)}\n${shown()}`).toBe(true);
    } else {
      if (captured.status !== "ready") throw new Error(`heap capture: ${JSON.stringify(captured)}\n${shown()}`);
      const { snapshot } = captured;
      const held = dirs();
      expect(held, "snapshot directories while open").toHaveLength(1);
      const dumpBytes = statSync(join(snapshots, held[0]!, "dump.hprof")).size;
      const classes = await call(commands.debugHeapClasses(snapshot.id));
      const row = classes.find((r) => r.name === className);
      expect(row?.count, `${className} in the heap snapshot`).toBe(instances);
      expect(row!.shallow, `${className} shallow size`).toBeGreaterThan(0);
      expect(row!.retained, `${className} retained size`).toBeGreaterThanOrEqual(row!.shallow);
      const page = await call(commands.debugHeapDominators(snapshot.id, null, row!.classIndex, 0, 1));
      expect(page.rows, `${className} dominator rows`).toHaveLength(1);
      const path = await call(commands.debugHeapPath(snapshot.id, page.rows[0]!.object));
      const last = path?.steps.at(-1)?.via;
      expect(last?.kind, `path to a GC root: ${JSON.stringify(path)}`).toBe("root");
      await call(commands.debugHeapClose(snapshot.id));
      expect(dirs(), "snapshot directories after close").toEqual([]);
      const origin = snapshot.origin;
      const java = origin.kind === "captured" ? `JDK ${origin.javaVersion}, dump ${origin.dumpMs} ms` : origin.kind;
      console.info(
        `${language}: heap snapshot in ${captureMs} ms (${java}, analysis ${snapshot.summary.analysisMs} ms, ` +
          `${dumpBytes} bytes, ${snapshot.summary.objects} objects; ${phases.join(" → ")}); ` +
          `${className} ${row!.count} / ${row!.shallow} B / retained ${row!.retained} B, ${page.total} reachable; ` +
          `path ${path!.steps.length + path!.omitted} steps to ${last?.kind === "root" ? last.root : "?"}`,
      );
    }
  }

  let timedOutRetries = 0;
  if (c.instances) {
    const { className, count, field } = c.instances;
    // The inspector comes up beside the session (jdtls bundle, Kotlin JDWP link).
    await until("the JVM inspector", () => {
      const session = useDebug.getState().sessions[s.id] ?? null;
      const backend = session?.jvmBackend;
      if (backend && backend.kind !== "ready") throw new Error(`JVM inspector ${JSON.stringify(backend)}\n${shown()}`);
      return sessionSupports("jvmInstances", session);
    });
    type Answer = { status: "ready" } | { status: "unavailable"; reason: { kind: string } };
    const ready = async <T extends Answer>(what: string, ask: () => Promise<T>) => {
      let r = await ask();
      for (let retry = 0; c.retryTimedOut && retry < 5; retry++) {
        if (r.status !== "unavailable" || r.reason.kind !== "timedOut") break;
        timedOutRetries++;
        // oxlint-disable-next-line no-await-in-loop -- retry delay: the adapter needs time to become responsive before being asked again.
        await new Promise((resolve) => setTimeout(resolve, 500));
        // oxlint-disable-next-line no-await-in-loop -- the next answer is only meaningful after the delay; this retry loop depends on the prior response.
        r = await ask();
      }
      expect(r.status, `${what}: ${JSON.stringify(r)}\n${shown()}`).toBe("ready");
      return r as Extract<T, { status: "ready" }>;
    };
    const listed = await ready("instances", () => call(commands.debugJvmMemoryInstances(s.id, className, 1000)));
    expect(listed.instances, `${className} instances`).toHaveLength(count);
    const first = listed.instances[0]!;
    if (!("id" in first)) throw new Error(`${className} instance without an id: ${JSON.stringify(first)}`);
    const object = { generation: listed.generation, id: first.id };
    const fields = await ready("fields", () => call(commands.debugJvmMemoryFields(s.id, object)));
    const held = fields.fields.find((f) => f.name === field)?.value;
    if (!held || !("id" in held)) throw new Error(`${className}.${field}: ${JSON.stringify(fields.fields)}`);
    // Only objects count as referrers, not stack frames: Java's `OrderBook` is held by a local alone.
    await ready("referrers", () => call(commands.debugJvmMemoryReferrers(s.id, object, 50)));
    const heldRef = { generation: listed.generation, id: held.id };
    const referrers = await ready("referrers", () => call(commands.debugJvmMemoryReferrers(s.id, heldRef, 50)));
    const back = referrers.referrers.find((r) => "id" in r.value && r.value.id === first.id);
    expect(back?.via, `referrers of ${className}.${field}: ${JSON.stringify(referrers)}`).toContain(field);
  }

  const stepped = events.length;
  // Python 3.12 reports a conditional expression's line twice: Step Over may stop on it
  // (and its breakpoint) again.
  for (let step = 0; step < 3 && paused()!.frames[0]!.line === line; step++) {
    const stops = useDebug.getState().stopSeq;
    // oxlint-disable-next-line no-await-in-loop -- Step Over is a DAP action; the next step must not be sent before this one is acknowledged.
    await executeAction("debug.stepOver");
    // oxlint-disable-next-line no-await-in-loop -- wait for this Step Over's stop before deciding whether to step again.
    await until("Step Over", () => useDebug.getState().stopSeq > stops && paused());
  }
  const after = paused()!;
  expect(after.stopReason, shown()).toBe("step");
  expect(after.frames[0]!.line, shown()).toBeGreaterThan(line);

  const invalidated = (from: number, to = events.length) =>
    events.slice(from, to).filter((e) => e.endsWith(" invalidated")).length;
  console.info(
    `${language}: invalidated ${invalidated(begun, stepped)} at the breakpoint, ${invalidated(stepped)} after Step Over; ` +
      `${timedOutRetries} timedOut retries`,
  );

  if (c.streamTrace) await traceStream(language, c.streamTrace, root, path);

  await executeAction("debug.resume");
  if (c.request) {
    await until("the request to be served", () => useDebug.getState().sessions[s.id]?.status === "running");
    await executeAction("debug.stop");
  }
  // Every session ends (a JVM that listens again as its debugger detaches may be attached once more).
  await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => d.status === "terminated"));
  if (c.exitLine) {
    const output = (useDebug.getState().console[s.id] ?? []).map((l) => l.text).join("");
    expect(output, shown()).toContain(c.exitLine);
  }
}

/** The line of `path` holding `text`, 0-based like every IPC line. */
function lineOf(path: string, text: string): number {
  const index = readFileSync(path, "utf8")
    .split("\n")
    .findIndex((l) => l.includes(text));
  if (index < 0) throw new Error(`no line of ${path} holds ${text}`);
  return index;
}

/** Waits for the active session's next stop after `stops` of them. */
const stoppedAfter = (stops: number) => () => useDebug.getState().stopSeq > stops && pausedOrEnded();

async function traceStream(language: string, t: NonNullable<Case["streamTrace"]>, root: string, entry: string) {
  const file = join(root, t.file);
  const at = lineOf(file, t.at);
  const next = lineOf(entry, t.next);
  addBreakpoint(file, at);
  addBreakpoint(entry, next);
  // Edits reach the adapter debounced; Resume must not outrun them.
  await flushBreakpoints();
  let stops = useDebug.getState().stopSeq;
  await executeAction("debug.resume");
  const s = await until("the stream chain's breakpoint", stoppedAfter(stops));
  const top = s.frames[0]!;
  expect([top.path, top.line, s.stopReason], shown()).toEqual([file, at, "breakpoint"]);

  const chains = await call(commands.debugStreamChains(s.id, top, true));
  const chain = chains.find((ch) => ch.available);
  if (!chain) throw new Error(`no chain to trace at ${t.file}:${at}: ${JSON.stringify(chains)}\n${shown()}`);
  const phases: string[] = [];
  const progress = new Channel<TraceProgress>();
  progress.onmessage = (p) => {
    if (phases.at(-1) !== p.phase) phases.push(p.phase);
  };
  stops = useDebug.getState().stopSeq;
  const since = Date.now();
  const thread = s.stoppedThread!;
  const traced = await call(
    commands.debugStreamTrace(s.id, nextRequestId(), thread, top, chain.index, chain.range, progress),
  );
  const traceMs = Date.now() - since;
  if (traced.status !== "ready") throw new Error(`stream trace: ${JSON.stringify(traced)}\n${shown()}`);
  expect(traced.records.length, "recorded values").toBeGreaterThan(0);
  expect(traced.links, "a link per record").toHaveLength(traced.records.length);
  console.info(
    `${language}: traced ${chain.text.replace(/\s*\n\s*/g, "")} in ${traceMs} ms (${phases.join(" → ")}): ` +
      `${traced.records.length} records over [${traced.steps.join(", ")}], terminal ${traced.terminal.kind}, ` +
      `banners [${traced.banners.map((b) => b.kind).join(", ")}]`,
  );

  // The trace leaves its thread stopped after the terminal operation, its breakpoints back on.
  const after = await until("the stop the trace ends in", stoppedAfter(stops));
  expect(after.stoppedThread, shown()).toBe(thread);
  stops = useDebug.getState().stopSeq;
  await executeAction("debug.resume");
  const reached = await until("the breakpoint after the trace", stoppedAfter(stops));
  expect([reached.frames[0]!.path, reached.frames[0]!.line, reached.stopReason], shown()).toEqual([
    entry,
    next,
    "breakpoint",
  ]);
}

/** A breakpoint in a dependency source already opened outside the project (#10024). */
async function javaLibraryBreakpoint() {
  const root = await open({
    ...CASES["java-analyzer"]!,
    setup: (root) => {
      const src = join(root, "src/main/java/com/example/orders");
      const classes = join(base, "classes");
      const jar = join(root, "orders.jar");
      const jdkTool = (name: string) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", name) : name);
      for (const file of ["Order.java", "OrderBook.java"]) renameSync(join(src, file), join(base, file));
      execFileSync(jdkTool("javac"), ["-g", "-d", classes, join(base, "Order.java"), join(base, "OrderBook.java")]);
      execFileSync(jdkTool("jar"), ["cf", jar, "-C", classes, "."]);
      execFileSync(jdkTool("javac"), ["-g", "-cp", jar, "-d", join(root, "target/classes"), join(src, "App.java")]);
    },
  });
  await install("java-analyzer");
  const path = join(base, "OrderBook.java");
  const line = lineOf(path, "Order order = new Order");
  addBreakpoint(path, line);
  await flushBreakpoints();
  await startSession({
    name: "Orders",
    adapter: "java-analyzer",
    request: "launch",
    cwd: root,
    program: null,
    args: [],
    env: {},
    extraJson: JSON.stringify({
      projectRoot: root,
      mainClass: "com.example.orders.App",
      classPaths: [join(root, "target/classes"), join(root, "orders.jar")],
    }),
  });
  const session = await until("library breakpoint", pausedOrEnded);
  expect(session.frames[0], shown()).toMatchObject({ path, line });
  expect(useExecutionPoint.getState()).toMatchObject({ path, line, top: true });
  const stops = useDebug.getState().stopSeq;
  await executeAction("debug.stepOver");
  await until("library step", stoppedAfter(stops));
  expect(useExecutionPoint.getState()).toMatchObject({ path, line: line + 1, top: true });
  await executeAction("debug.stop");
}

/**
 * Reload Changed Classes of a method body in a class with lambdas: the JVM takes the new class
 * only from the compiler of the one it runs (#8773).
 */
async function javaHotSwap(delegateBuild: boolean) {
  const c = CASES.java!;
  const root = await open({
    ...c,
    settings: { ...c.settings, "languages.java.maven.delegateBuild": delegateBuild },
  });
  for (const tool of c.tools)
    // oxlint-disable-next-line no-await-in-loop -- installs share the tools directory and reconfigure language servers; keep them ordered.
    await install(tool);
  const path = join(root, c.file);
  addBreakpoint(path, lineOf(path, "Set a breakpoint here") + 1);
  await executeAction("run.debugContext", { path, content: readFileSync(path, "utf8") });
  const s = await until("the breakpoint", pausedOrEnded, 5 * 60_000);
  const size = async () => (await evaluate("book.size()", "repl", paused() ?? s)).value;
  expect(await size(), shown()).toBe("3");

  const book = join(root, "src/main/java/com/example/orders/OrderBook.java");
  const reload = async (from: string, to: string) => {
    writeFileSync(book, readFileSync(book, "utf8").replace(from, to));
    const since = Date.now();
    await executeAction("debug.reloadChangedClasses");
    const note = useNotifications.getState().items.find((n) => /reload|Hot Swap/i.test(n.title));
    console.info(`java: ${note?.title} in ${Date.now() - since} ms (Maven delegation ${delegateBuild})`);
    return note?.title;
  };
  expect(await reload("orders.size();", "orders.size() + 40;"), shown()).toBe("1 class reloaded");
  expect(await size(), shown()).toBe("43");
  expect(await reload("+ 40;", "+ 50;"), shown()).toBe("1 class reloaded");
  expect(await size(), shown()).toBe("53");
  await executeAction("debug.stop");
  await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => d.status === "terminated"));
}

/** More of a language's debugging, each with a project of its own (CI runs one test per language). */
const MORE: Record<string, Array<() => Promise<void>>> = {
  java: [() => javaHotSwap(false), () => javaHotSwap(true)],
  "java-analyzer": [javaLibraryBreakpoint],
  typescript: [() => nodeReconnect(true), () => nodeReconnect(false)],
  csharp: [
    dotnetExecutableProfile,
    () => dotnetExternalCode(true),
    () => dotnetExternalCode(false),
    dotnetExceptionTypes,
  ],
};

async function dotnetExecutableProfile() {
  const app = CASES.csharp!;
  await smoke("csharp Executable profile", {
    ...app,
    setup: (root) => {
      app.setup?.(root);
      const project = join(root, "Game");
      mkdirSync(join(project, "Properties"), { recursive: true });
      writeFileSync(
        join(project, "Game.csproj"),
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
      );
      const host = process.platform === "win32" ? "Orders.exe" : "Orders";
      writeFileSync(
        join(project, "Properties", "launchSettings.json"),
        JSON.stringify({
          profiles: {
            Editor: {
              commandName: "Executable",
              executablePath: `./bin/Debug/net10.0/${host}`,
              workingDirectory: "$(MSBuildProjectDirectory)/..",
            },
          },
        }),
      );
    },
    configId: "dotnet:Game/Game.csproj:run:Editor",
    runOutput: '"Quantity":3',
  });
}

const THROWS = `namespace Orders;

public static class Program
{
    public static void Main()
    {
        try { throw new InvalidOperationException("not listed"); } catch (InvalidOperationException) { }
        try { throw new ArgumentException("listed"); } catch (ArgumentException) { } // Listed
        try { throw new NotSupportedException("listed while paused"); } catch (NotSupportedException) { } // Added
    }
}
`;

/**
 * netcoredbg's "All Exceptions" filter limited to a list of types, as typed under it in the
 * Breakpoints dialog: only a listed type stops, and a change reaches the paused session.
 */
async function dotnetExceptionTypes() {
  const c = CASES.csharp!;
  const root = await open({
    ...c,
    setup: (dir) => {
      writeFileSync(join(dir, c.file), THROWS);
      c.setup!(dir);
    },
  });
  await install("netcoredbg");
  const path = join(root, c.file);
  const send = async (types: string) => {
    setExceptionCondition("netcoredbg", "all", types);
    const { choices, conditions } = useExceptionBreakpoints.getState();
    await call(commands.debugSetExceptionBreakpoints(choices, conditions));
  };
  setExceptionFilter("netcoredbg", "all", true);
  await send("System.ArgumentException");
  const config = (await call(commands.runConfigs(null))).find((cfg) => cfg.id === c.configId);
  await executeAction("debug.startConfig", config);
  const first = await until("the listed exception", pausedOrEnded, 5 * 60_000);
  expect([first.stopReason, first.frames[0]?.line], shown()).toEqual(["exception", lineOf(path, "// Listed")]);

  await send("System.NotSupportedException");
  const stops = useDebug.getState().stopSeq;
  await executeAction("debug.resume");
  const second = await until("the type listed while paused", stoppedAfter(stops));
  expect([second.stopReason, second.frames[0]?.line], shown()).toEqual(["exception", lineOf(path, "// Added")]);
  await executeAction("debug.stop");
  await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => d.status === "terminated"));
}

/** The shared framework folders of the `dotnet` on `PATH` (`dotnet --list-runtimes`). */
function dotnetFrameworkDirs(): string[] {
  return execFileSync("dotnet", ["--list-runtimes"], { encoding: "utf8" })
    .split("\n")
    .map((l) => /^(\S+) (\S+) \[(.+)\]$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => join(m[3]!, m[2]!));
}

/**
 * External .NET code under netcoredbg (C8 of the Rider roadmap). With Just My Code ("Do not
 * step into library scripts") on, Step Into steps over the NuGet call and the framework frames
 * below the sort's lambda show "no symbols". With it off, the PDBs come from the symbol servers
 * before launch: Step Into enters Newtonsoft.Json, whose source is downloaded through Source
 * Link, and the framework frames get theirs too unless the .NET install is read-only (then the
 * console says so).
 */
async function dotnetExternalCode(justMyCode: boolean) {
  const c = CASES.csharp!;
  // Framework PDBs this run puts beside the runtime's DLLs are removed again afterwards.
  const pdbsBefore = new Map(dotnetFrameworkDirs().map((d) => [d, new Set(existsSync(d) ? readdirSync(d) : [])]));
  try {
    const root = await open({ ...c, settings: { "debugger.skipLibraryCode": justMyCode } });
    await install("netcoredbg");
    const path = join(root, c.file);
    const entry = lineOf(path, "Set a breakpoint here");
    const lambda = lineOf(path, "Called from the framework's sort");
    addBreakpoint(path, entry);
    addBreakpoint(path, lambda);
    const config = (await call(commands.runConfigs(null))).find((cfg) => cfg.id === c.configId);
    expect(config, c.configId).toBeTruthy();
    await executeAction("debug.startConfig", config);
    const s = await until("the breakpoint", pausedOrEnded, 5 * 60_000);
    expect([s.frames[0]!.path, s.frames[0]!.line], shown()).toEqual([path, entry]);

    let stops = useDebug.getState().stopSeq;
    await executeAction("debug.stepInto");
    const stepped = await until("Step Into", stoppedAfter(stops));
    const top = stepped.frames[0]!;
    const output = (useDebug.getState().console[s.id] ?? []).map((l) => l.text).join("");
    if (justMyCode) {
      expect([top.path, top.line], `Step Into stays in Program.cs\n${shown()}`).toEqual([path, entry + 1]);
      expect(output).not.toContain("Loading symbols");
    } else {
      expect(top.name, shown()).toMatch(/^Newtonsoft\.Json\./);
      expect(top.sourceUrl, shown()).toMatch(/^https:\/\/raw\.githubusercontent\.com\/JamesNK\/Newtonsoft\.Json\//);
      const file = await call(commands.debugFetchSource(nextRequestId(), top.sourceUrl!));
      expect(file).toBe(top.path);
      const lines = readFileSync(file, "utf8").split("\n");
      expect(lines.length, `${file} holds line ${top.line + 1}`).toBeGreaterThan(top.line);
      expect(lines.join("\n")).toContain("namespace Newtonsoft.Json");
      expect(output, shown()).toMatch(/Loaded symbols for \d+ assemblies/);
      console.info(`csharp: stepped into ${top.name} at ${basename(file)}:${top.line + 1} (${top.sourceUrl})`);
    }

    // The lambda List.Sort calls: the framework frames below it.
    stops = useDebug.getState().stopSeq;
    await executeAction("debug.resume");
    const sorted = await until("the lambda's breakpoint", stoppedAfter(stops));
    expect([sorted.frames[0]!.path, sorted.frames[0]!.line], shown()).toEqual([path, lambda]);
    const framework = sorted.frames.slice(1).find((f) => /^System\.Collections\.Generic\./.test(f.name));
    expect(framework, shown()).toBeTruthy();
    const note = (useDebug.getState().console[s.id] ?? []).map((l) => l.text).join("");
    if (justMyCode || /read-only \.NET install/.test(note)) {
      expect([framework!.missingSource, framework!.module, framework!.path], shown()).toEqual([
        "symbols",
        "System.Private.CoreLib.dll",
        null,
      ]);
    } else {
      expect(framework!.sourceUrl, shown()).toMatch(/^https:\/\/raw\.githubusercontent\.com\/dotnet\//);
      const file = await call(commands.debugFetchSource(nextRequestId(), framework!.sourceUrl!));
      expect(readFileSync(file, "utf8")).toContain("namespace System.Collections.Generic");
    }
    console.info(
      `csharp (Just My Code ${justMyCode ? "on" : "off"}): ${framework!.name} → ` +
        `${framework!.sourceUrl ?? `${framework!.missingSource} (${framework!.module})`}\n` +
        note
          .split("\n")
          .filter((l) => /symbols|symbol servers/.test(l))
          .join("\n"),
    );
    await executeAction("debug.stop");
    await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => d.status === "terminated"));
  } finally {
    for (const [dir, before] of pdbsBefore)
      for (const name of existsSync(dir) ? readdirSync(dir) : [])
        if (name.endsWith(".pdb") && !before.has(name)) rmSync(join(dir, name), { force: true });
  }
}

for (const language of Object.keys(CASES)) {
  test(language, async () => {
    await smoke(language);
    for (const more of MORE[language] ?? []) {
      // oxlint-disable-next-line no-await-in-loop -- each case starts its own server after the last one is gone.
      await teardown();
      // oxlint-disable-next-line no-await-in-loop -- see above.
      await more();
    }
  });
}

/** A free TCP port on the loopback interface. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });

/**
 * Attach to Node.js on a `node --watch` process that restarts when its file changes: with
 * Reconnect automatically the session waits and attaches again, stopping at the same
 * breakpoint; without it the session ends with the process.
 */
async function nodeReconnect(restart: boolean) {
  const root = await open({ fixture: "node-test-app" } as Case);
  await install("js-debug");
  const path = join(root, "watched.js");
  writeFileSync(path, "function work(n) {\n  return n * 2;\n}\nsetInterval(() => work(21), 300);\n");
  addBreakpoint(path, 1);
  const port = await freePort();
  const node: ChildProcess = spawn("node", ["--watch", `--inspect=127.0.0.1:${port}`, "watched.js"], {
    cwd: root,
    stdio: "ignore",
  });
  try {
    const blank = newConfigOfType(nodeRemoteType, []);
    const params = { ...blank.params, host: "127.0.0.1", port: String(port), ...(restart ? { restart: "true" } : {}) };
    const config = withParams({ ...blank, name: "Attach" }, params, nodeRemoteType);
    // The inspector comes up once node has started the program.
    await new Promise((r) => setTimeout(r, 1000));
    const stops = useDebug.getState().stopSeq;
    await executeAction("debug.startConfig", config);
    const first = await until("the breakpoint", stoppedAfter(stops));
    expect([first.frames[0]!.path, first.frames[0]!.line], shown()).toEqual([path, 1]);
    const rootId = rootOf(first).id;
    const processes = () => Object.values(useDebug.getState().sessions).filter((c) => c.parent === rootId);
    // What the Frames pane shows for the session: the note once its process has ended and none is attached.
    const note = () =>
      remoteWaitingNote(
        useDebug.getState().sessions[rootId]?.runConfig,
        processes().length > 0 && !processes().some(isLive),
      );
    expect(note(), "no note while attached the first time").toBeNull();
    await executeAction("debug.resume");

    // `node --watch` restarts the program when its file changes.
    appendFileSync(path, "// changed\n");
    if (!restart) {
      await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => !isLive(d)));
      return;
    }
    let waited = "";
    const again = await until("the breakpoint after the restart", () => {
      if (!isLive(useDebug.getState().sessions[rootId]))
        throw new Error(`the session ended with the process\n${shown()}`);
      waited ||= note() ?? "";
      const s = paused();
      return s && s.id !== first.id && s;
    });
    expect([again.frames[0]!.path, again.frames[0]!.line], shown()).toEqual([path, 1]);
    expect(rootOf(again).id, "the same debug session").toBe(rootId);
    expect(again.id, "a new process").not.toBe(first.id);
    expect(
      processes().map((c) => c.id),
      "one process tab",
    ).toEqual([again.id]);
    expect(waited).toBe(`Waiting to reconnect to Node.js on 127.0.0.1:${port}`);

    // With the process gone, the session waits for it; Stop ends it.
    await executeAction("debug.resume");
    node.kill();
    await until("the wait for the process", () => note());
    selectSession(rootId);
    await executeAction("debug.stop");
    await until("the end", () => Object.values(useDebug.getState().sessions).every((d) => !isLive(d)));
  } finally {
    node.kill();
  }
}

// Optional real native-plugin smoke: OPENIDEA_C3_SMOKE=/absolute/path/to/c3c
// pnpm smoke smoke/debug.test.ts -t "plugin launch-built C3"
test.skipIf(!process.env.OPENIDEA_C3_SMOKE || process.platform !== "linux")("plugin launch-built C3", async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openidea-plugin-built-")));
  const root = join(base, "c3");
  const bin = join(base, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  // The existing real Wasm plugin fixture declares execution-tool run/build app.
  symlinkSync(realpathSync(process.env.OPENIDEA_C3_SMOKE!), join(bin, "execution-tool"));
  writeFileSync(join(root, "execution.marker"), "");
  writeFileSync(
    join(root, "project.json"),
    JSON.stringify({
      langrev: "1",
      version: "0.1.0",
      sources: ["main.c3"],
      output: "build",
      targets: { app: { type: "executable" } },
    }),
  );
  const file = join(root, "main.c3");
  writeFileSync(file, 'module app;\nimport std::io;\nfn void main() {\n    io::printfn("C3 launch-built smoke");\n}\n');
  server = await Server.start(join(base, "home"), {
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
    OPENIDEA_TRUSTED_ROOT: root,
  });
  disconnect = connectDesktop(server);
  await openProject(root);
  const trusted = await commands.projectTrustSet(root, true, false);
  expect(trusted.status).toBe("ok");
  useProject.setState({ project: { ...useProject.getState().project!, trusted: true } });
  const plugin = join(repoRoot, "crates/ide-plugin/tests/fixtures/execution");
  const hash = blake3.create();
  const payload = ["dist/plugin.wasm", "plugin.toml"].map((path) => {
    const bytes = readFileSync(join(plugin, path));
    // Node Buffers belong to a different realm under jsdom; noble requires Uint8Arrays.
    hash.update(Uint8Array.from(Buffer.from(path + "\0")));
    hash.update(Uint8Array.from(bytes));
    hash.update(Uint8Array.of(0));
    return { path, data: bytes.toString("base64") };
  });
  expect(
    await server.invoke("plugin_sync_packages", {
      packages: [
        {
          id: "execution",
          enabled: true,
          digest: Buffer.from(hash.digest()).toString("hex"),
          granted: ["storage", "project.read", "process:execution-tool"],
        },
      ],
      files: { execution: payload },
    }),
  ).toMatchObject({ installed: ["execution"], failed: [] });
  await install("codelldb");
  let config: import("@/bindings").RunConfig | undefined;
  await expect
    .poll(
      async () => {
        config = (await call(commands.runConfigs(null))).find((c) => c.id === "plugin:execution:built");
        return !!config;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  if (!config) throw new Error("missing plugin native configuration");
  expect(config).toMatchObject({ command: "execution-tool", args: ["run", "app"], debugAdapter: "codelldb" });
  const run = await startRun(config);
  expect(run, shown()).toBeTruthy();
  const finished = await until("Run to finish", () =>
    useRun.getState().sessions.find((s) => s.id === run!.id && s.status === "finished"),
  );
  expect(finished.exitCode).toBe(0);
  expect(
    runtime(finished.id)
      ?.console.lines.map((line) => line.text)
      .join(""),
  ).toContain("C3 launch-built smoke");
  rmSync(join(root, "build"), { recursive: true, force: true });
  addBreakpoint(file, 3);
  await flushBreakpoints();
  await executeAction("run.debugConfig", config);
  const stopped = await until("the first C3 executable line", pausedOrEnded);
  expect(stopped.stopReason, shown()).toBe("breakpoint");
  expect([stopped.frames[0]?.path, stopped.frames[0]?.line]).toEqual([file, 3]);
  const build = useRun.getState().sessions.find((s) => s.config.id.endsWith(":launch-built-build"));
  expect(build, shown()).toMatchObject({ status: "finished", exitCode: 0 });
  console.info("C3 launch-built: Run succeeded; Debug rebuilt the missing executable and hit its first line.");
  await executeAction("debug.resume");
  await until(
    "the short-lived debuggee to exit",
    () => useDebug.getState().sessions[stopped.id]?.status === "terminated",
  );
  // A stale, previously built executable must not start when the next build fails.
  writeFileSync(file, "invalid C3 source");
  const debugCount = Object.keys(useDebug.getState().sessions).length;
  await executeAction("run.debugConfig", config);
  const failed = await until("failed rebuild", () =>
    useRun
      .getState()
      .sessions.find((s) => s.config.id.endsWith(":launch-built-build") && s.status === "finished" && s.exitCode !== 0),
  );
  expect(failed.exitCode, shown()).not.toBe(0);
  expect(Object.keys(useDebug.getState().sessions)).toHaveLength(debugCount);
  console.info("C3 launch-built: a failed compilation did not start the stale executable.");
});
