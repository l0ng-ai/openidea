import { beforeEach, expect, it, vi } from "vitest";
import { executeAction, registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import * as settings from "@/platform/workflowSettings";
import {
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type ToolWindowService,
} from "@/workbench/contributions";
import type { LaunchConfig, RunConfig } from "@/platform/ipc";
import { registerDebugActions } from "../actions";
import {
  adoptSession,
  appendConsole,
  clearConsole,
  handleDebugEvent,
  publishContext,
  rerunSession,
  resetSessions,
  startSession,
  stopSession,
  useDebug,
} from "../state";

const ipc = vi.hoisted(() => ({
  javaDebugAdapter: vi.fn(async () => ({ status: "ok", data: "java-debug" })),
  javaDebugServer: vi.fn(async () => ({ status: "ok", data: 5005 })),
  debugStart: vi.fn(async () => ({ status: "ok", data: 42 })),
  debugStop: vi.fn(async () => ({ status: "ok", data: null })),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

it("retains only configured debug roots for Services without changing live toolbar sessions", () => {
  adoptSession(1, { runConfig: config, process: 7, startedAt: 10 });
  adoptSession(2, { parent: 1, status: "paused" });
  adoptSession(3);
  publishContext();
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([
    { id: 1, config, processId: 7, startedAt: 10, status: "paused" },
  ]);
  handleDebugEvent(1, { kind: "terminated" });
  expect(useDebugRunSessions.getState().sessions.map((s) => s.id)).toEqual([3]);
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([{ id: 1, status: "terminated" }]);
});

it("does not republish service metadata when console output changes", () => {
  adoptSession(1, { runConfig: config });
  const summaries = useDebugRunSessions.getState().serviceSessions;
  expect(summaries).toHaveLength(1);
  appendConsole(1, "stdout", "application output\n");
  expect(useDebugRunSessions.getState().serviceSessions).toBe(summaries);
});

it("announces the app's web server port once it appears on the console", () => {
  adoptSession(1, { runConfig: config });
  const before = useDebugRunSessions.getState().serviceSessions;
  expect(before).toHaveLength(1);
  appendConsole(1, "stdout", "Tomcat started on port 8080 (http) with context path '/'\n");
  const withPort = useDebugRunSessions.getState().serviceSessions;
  expect(withPort).not.toBe(before);
  expect(withPort).toMatchObject([{ id: 1, httpPort: 8080 }]);
  // Later output without a new port keeps the announced one without republishing.
  appendConsole(1, "stdout", "application output\n");
  expect(useDebugRunSessions.getState().serviceSessions).toBe(withPort);
});

it("re-reads the last console line and lets the latest server line win", () => {
  adoptSession(60, { runConfig: config });
  const summary = () => useDebugRunSessions.getState().serviceSessions[0];
  appendConsole(60, "stdout", "booting\n");
  appendConsole(60, "stdout", "Tomcat started on port 80");
  expect(summary()?.httpPort).toBe(80);
  // Extending the partial last line replaces it; the port is read again from the new text.
  appendConsole(60, "stdout", "80");
  expect(summary()?.httpPort).toBe(8080);
  appendConsole(60, "stdout", " (http) with context path '/api'\n");
  expect(summary()).toMatchObject({ httpPort: 8080, httpPath: "/api" });
  // A later server line wins, even after the line it replaced became a frozen prefix.
  appendConsole(60, "stdout", "Netty started on port 9090\n");
  expect(summary()).toMatchObject({ httpPort: 9090, httpPath: "" });
  // Appending another line still finds the server announced in the last line.
  appendConsole(60, "stdout", "still running\n");
  expect(summary()).toMatchObject({ httpPort: 9090, httpPath: "" });
  appendConsole(60, "stdout", "Undertow started on port(s) 7070 (http)\n");
  expect(summary()).toMatchObject({ httpPort: 7070, httpPath: "" });
});

it("keeps the announced port as a fallback after the line is trimmed and lets a new port replace it", () => {
  const current = settings.workflowSettings();
  const spy = vi.spyOn(settings, "workflowSettings").mockReturnValue({
    ...current,
    console: { ...current.console, overrideBuffer: true, bufferKb: 1 },
  });
  try {
    adoptSession(61, { runConfig: config });
    const summary = () => useDebugRunSessions.getState().serviceSessions[0];
    appendConsole(61, "stdout", "Tomcat started on port 8080 (http) with context path '/api'\n");
    expect(summary()).toMatchObject({ httpPort: 8080, httpPath: "/api" });
    // Fill the buffer until the announced line scrolls out of the front.
    appendConsole(61, "stdout", ("x".repeat(299) + "\n").repeat(5));
    expect(useDebug.getState().console[61]!.some((line) => line.text.includes("Tomcat started"))).toBe(false);
    expect(summary()).toMatchObject({ httpPort: 8080, httpPath: "/api" });
    appendConsole(61, "stdout", "Netty started on port 9090\n");
    expect(summary()).toMatchObject({ httpPort: 9090, httpPath: "" });
  } finally {
    spy.mockRestore();
  }
});

it("keeps the announced port across clearConsole until a new server line appears", () => {
  adoptSession(62, { runConfig: config });
  const summary = () => useDebugRunSessions.getState().serviceSessions[0];
  appendConsole(62, "stdout", "Tomcat started on port 8080\n");
  appendConsole(62, "stdout", "more output\n");
  expect(summary()?.httpPort).toBe(8080);
  clearConsole(62);
  expect(useDebug.getState().console[62]).toEqual([]);
  appendConsole(62, "stdout", "noise\n");
  expect(summary()?.httpPort).toBe(8080);
  appendConsole(62, "stdout", "Netty started on port 9090\n");
  expect(summary()?.httpPort).toBe(9090);
});

it("tracks Spring Boot startup readiness, failure, and exit code on debug service summaries", () => {
  const boot: RunConfig = { ...config, id: "boot:app", name: "App", kind: "spring-boot" };
  adoptSession(1, { runConfig: boot });
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([{ id: 1, startupState: "starting" }]);

  appendConsole(1, "stdout", "Started DemoApplication in 1.2 seconds\n");
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([{ id: 1, startupState: "ready" }]);

  appendConsole(1, "stderr", "o.s.boot.SpringApplication : Application run failed\n");
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([{ id: 1, startupState: "failed" }]);

  handleDebugEvent(1, { kind: "exited", code: 1, signal: null });
  handleDebugEvent(1, { kind: "terminated" });
  expect(useDebugRunSessions.getState().serviceSessions).toMatchObject([
    { id: 1, status: "terminated", startupState: "failed", exitCode: 1 },
  ]);
});

it("keeps Spring Boot startup state after the line is trimmed and hides the port once it fails", () => {
  const boot: RunConfig = { ...config, id: "boot:trim", name: "BootTrim", kind: "spring-boot" };
  const current = settings.workflowSettings();
  const spy = vi.spyOn(settings, "workflowSettings").mockReturnValue({
    ...current,
    console: { ...current.console, overrideBuffer: true, bufferKb: 1 },
  });
  try {
    adoptSession(63, { runConfig: boot });
    const summary = () => useDebugRunSessions.getState().serviceSessions[0];
    expect(summary()?.startupState).toBe("starting");
    appendConsole(63, "stdout", "Tomcat started on port(s): 8080 (http) with context path '/app'\n");
    expect(summary()).toMatchObject({ startupState: "ready", httpPort: 8080, httpPath: "/app" });
    // Fill the buffer until the startup line scrolls out of the front.
    appendConsole(63, "stdout", ("x".repeat(299) + "\n").repeat(5));
    expect(useDebug.getState().console[63]!.some((line) => line.text.includes("Tomcat started"))).toBe(false);
    expect(summary()).toMatchObject({ startupState: "ready", httpPort: 8080, httpPath: "/app" });
    appendConsole(63, "stderr", "o.s.boot.SpringApplication : Application run failed\n");
    expect(summary()?.startupState).toBe("failed");
    expect(summary()?.httpPort).toBeUndefined();
    expect(summary()?.httpPath).toBe("");
  } finally {
    spy.mockRestore();
  }
});

it("stops shared-process debugger roots without stopping their process until requested", async () => {
  adoptSession(1, { runConfig: config, process: 7 });
  await stopSession(1, { stopProcess: false });
  expect(ipc.debugStop).toHaveBeenCalledWith(1);
  expect(ipc.runStop).not.toHaveBeenCalled();
  await stopSession(1);
  expect(ipc.runStop).toHaveBeenCalledWith(7);
});

it("stops associated processes through Run before disconnecting the debugger", async () => {
  const order: string[] = [];
  const stop = vi.fn((_process: unknown) => {
    order.push("run");
  });
  const dispose = registerActions([
    {
      id: "run.stopProcess",
      title: "Stop",
      run: ({ arg }) => {
        stop(arg);
      },
    },
  ]);
  ipc.debugStop.mockImplementationOnce(async () => {
    order.push("debug");
    return { status: "ok", data: null };
  });
  try {
    adoptSession(1, { runConfig: config, process: 7 });
    await stopSession(1);
    expect(stop).toHaveBeenCalledWith(7);
    expect(ipc.runStop).not.toHaveBeenCalled();
    expect(order).toEqual(["run", "debug"]);
  } finally {
    dispose();
  }
});

it("pins Show in Debug to the configured session and clears summaries with the project", () => {
  adoptSession(1, { runConfig: config });
  adoptSession(2, { runConfig: { ...config, id: "other" } });
  const summary = useDebugRunSessions.getState().serviceSessions[0]!;
  summary.show();
  expect(useDebug.getState().active).toBe(1);
  resetSessions();
  expect(useDebugRunSessions.getState().serviceSessions).toEqual([]);
  summary.show();
  expect(useDebug.getState().active).toBeNull();
});

it("removes terminated summaries when a subsequent debug start prunes their source", async () => {
  adoptSession(1, { runConfig: config });
  handleDebugEvent(1, { kind: "terminated" });
  await startSession(
    {
      name: "next",
      adapter: "js-debug",
      request: "launch",
      program: null,
      args: [],
      cwd: "/p",
      env: {},
      extraJson: null,
    },
    { runConfig: { ...config, id: "next" } },
  );
  expect(useDebugRunSessions.getState().serviceSessions.map((s) => s.id)).toEqual([42]);
});
const config: RunConfig = {
  id: "node:server",
  name: "server",
  kind: "node",
  command: "node",
  args: ["server.js"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: "js-debug",
};
beforeEach(() => {
  useDebug.setState({ sessions: {}, active: null, console: {} });
  useDebugRunSessions.setState({ sessions: [] });
  useProject.setState({ project: { root: "/p" } as never });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn() } as unknown as ToolWindowService);
  vi.clearAllMocks();
});

it("keeps the RunConfig through debug.startConfig and reruns through its debug preparation", async () => {
  const dispose = registerDebugActions();
  const restart = vi.fn();
  const unregister = registerActions([{ id: "run.debugConfig", title: "Debug", run: ({ arg }) => restart(arg) }]);
  try {
    await executeAction("debug.startConfig", config);
    const session = useDebug.getState().sessions[42]!;
    expect(session.runConfig).toEqual(config);
    expect(session.startedAt).toBeGreaterThan(0);
    expect(useDebugRunSessions.getState().sessions[0]?.configId).toBe(config.id);
    await rerunSession(42);
    expect(ipc.debugStop).toHaveBeenCalledWith(42);
    expect(restart).toHaveBeenCalledWith({ config, saved: true });
  } finally {
    dispose();
    unregister();
  }
});

it("reruns a debug service in place without showing the Debug tool window", async () => {
  const dispose = registerDebugActions();
  const restart = vi.fn();
  const unregister = registerActions([{ id: "run.debugConfig", title: "Debug", run: ({ arg }) => restart(arg) }]);
  try {
    await executeAction("debug.startConfig", config);
    await rerunSession(42, { show: false });
    expect(restart).toHaveBeenCalledWith({ config, saved: true, show: false });
  } finally {
    dispose();
    unregister();
  }
});

it("preserves the source configuration for a separately built debug binary", async () => {
  const dispose = registerDebugActions();
  try {
    await executeAction("debug.startConfig", { config, origin: { ...config, id: "source:server" } });
    expect(useDebug.getState().sessions[42]?.runConfig?.id).toBe("source:server");
  } finally {
    dispose();
  }
});

it("keeps the originating JVM configuration when attaching to its build process", async () => {
  const dispose = registerDebugActions();
  try {
    await executeAction("debug.attach", {
      name: "server",
      module: "",
      hostName: "127.0.0.1",
      port: 5005,
      process: 7,
      runConfig: config,
    });
    expect(useDebug.getState().sessions[42]).toMatchObject({ runConfig: config, process: 7, launch: null });
    expect(useDebugRunSessions.getState().sessions[0]?.rerun).toBeTypeOf("function");
  } finally {
    dispose();
  }
});

it("exposes a paused child through its originating root rather than the active unrelated session", () => {
  adoptSession(1, { runConfig: config });
  adoptSession(2, { parent: 1, status: "paused", stoppedThread: 1 });
  adoptSession(3, { runConfig: { ...config, id: "other" } });
  useDebug.setState({ active: 3 });
  publishContext();
  const roots = useDebugRunSessions.getState().sessions;
  expect(roots.map((s) => [s.configId, s.paused])).toEqual([
    [config.id, true],
    ["other", false],
  ]);
  roots[0]!.resume();
  expect(useDebug.getState().active).toBe(2);
});

it("shows what a chosen root has to show when it is chosen", () => {
  const show = vi.fn();
  provideToolWindowService({ show } as unknown as ToolWindowService);
  adoptSession(1, { runConfig: config });
  adoptSession(2, { parent: 1 });
  adoptSession(3, { runConfig: { ...config, id: "other" } });
  const [first, other] = useDebugRunSessions.getState().sessions;
  first!.show();
  expect(useDebug.getState().active).toBe(1);
  other!.show();
  expect(useDebug.getState().active).toBe(3);
  // A child pauses, then goes away, after the list was opened.
  const { sessions } = useDebug.getState();
  useDebug.setState({ sessions: { ...sessions, 2: { ...sessions[2]!, status: "paused" } } });
  first!.show();
  expect(useDebug.getState().active).toBe(2);
  useDebug.setState({ sessions: { 1: sessions[1]!, 3: sessions[3]! }, active: 3 });
  first!.show();
  expect(useDebug.getState().active).toBe(1);
  expect(show.mock.calls).toEqual(Array.from({ length: 4 }, () => ["debug", true]));
  // The project closed while the list was open.
  resetSessions();
  first!.show();
  expect(useDebug.getState().active).toBeNull();
  expect(show).toHaveBeenCalledTimes(4);
});

it("shows the page of a browser launch, whose own session is empty", () => {
  const launch: LaunchConfig = {
    name: "page",
    adapter: "js-debug",
    request: "launch",
    program: null,
    args: [],
    cwd: "/p",
    env: {},
    extraJson: JSON.stringify({ type: "pwa-chrome", url: "http://localhost:5173" }),
  };
  adoptSession(1, { runConfig: config, launch });
  adoptSession(2, { parent: 1 });
  adoptSession(3);
  useDebug.setState({ active: 3 });
  useDebugRunSessions.getState().sessions[0]!.show();
  expect(useDebug.getState().active).toBe(2);
});

it("follows a preparing session to the started one that took over its tab", () => {
  const show = vi.fn();
  provideToolWindowService({ show } as unknown as ToolWindowService);
  const preparing = adoptSession(-1, { runConfig: config, status: "starting", startedAt: 10 });
  adoptSession(3, { startedAt: 10 });
  const listed = useDebugRunSessions.getState().sessions[0]!;
  adoptSession(42, { runConfig: config, startedAt: 10, tabOrder: preparing.tabOrder }, -1);
  useDebug.setState({ active: 3 });
  listed.show();
  expect(useDebug.getState().active).toBe(42);
  expect(show).toHaveBeenCalledExactlyOnceWith("debug", true);
});

// #11900: the run configuration's "Focus run/debug tool window when started" applies to Debug too.
it.each([
  [{ focusToolWindow: true }, ["debug", true]],
  [{ openToolWindow: true }, ["debug"]],
  [{ openToolWindow: false }, null],
] as const)("shows the Debug tool window as %o asks", async (options, expected) => {
  const show = vi.fn();
  provideToolWindowService({ show } as unknown as ToolWindowService);
  await startSession(
    {
      name: "app",
      adapter: "js-debug",
      request: "launch",
      program: null,
      args: [],
      cwd: "/p",
      env: {},
      extraJson: null,
    },
    { runConfig: { ...config, ...options } },
  );
  if (expected) expect(show).toHaveBeenCalledWith(...expected);
  else expect(show).not.toHaveBeenCalled();
});
