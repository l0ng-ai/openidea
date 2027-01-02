import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { commands, type RunConfig } from "@/platform/ipc";
import {
  setConsoleLinks,
  useDebugRunSessions,
  providePluginTestSelector,
  provideNotificationService,
  provideServicesActionService,
  provideToolWindowService,
  registerMenuGroup,
  type ToolWindowService,
} from "@/workbench/contributions";
import * as navigate from "./navigate";
import { ConsoleModel } from "./console";
import { ConsoleView, type ConsoleInput } from "./ConsoleView";
import { buildRows, mnemonics } from "./ConfigChooser";
import { activate } from "./index";
import { launchProduced } from "./contextRun";
import {
  onRunExited,
  closeSessionTab,
  clearConsole,
  sendStdin,
  setPendingInput,
  resetRuns,
  runtime,
  startRun,
  debugSingleInstance,
  stopRunningInstances,
  useRun,
  runSelectedTests,
  rerunFailed,
  setBeforeLaunchRunner,
  type RunSession,
} from "./store";

const confirm = vi.hoisted(() => vi.fn(async () => true));
const confirmTerminate = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./dialogs", () => ({
  confirmRerun: confirm,
  confirmTerminate,
  promptValue: vi.fn(),
  RunDialogsOverlay: () => null,
}));

const config = (id: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "x",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

const running = (id: string, c: RunConfig, runId: number | null = null): RunSession => ({
  id,
  config: c,
  runId: runId as RunSession["runId"],
  status: "running",
  exitCode: null,
  startedAt: 0,
  endedAt: null,
  stdinClosed: false,
});

beforeEach(() => {
  resetRuns();
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
  confirm.mockClear();
  confirm.mockResolvedValue(true);
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: () => undefined });
});

describe("single-instance runs", () => {
  it("Run on a running configuration asks, then restarts it in its tab", async () => {
    const app = config("app");
    useRun.setState({ sessions: [running("run1", app)] });
    await startRun(app);
    expect(confirm).toHaveBeenCalledWith("app", 1);
    expect(useRun.getState().sessions.map((s) => s.id)).toEqual(["run1"]);
  });

  it.each([
    ["Run", "is running"],
    ["Run", "is being debugged"],
    ["Run", "is already stopping"],
    ["Debug", "is being debugged"],
  ])("%s on a configuration that %s stops its process once, then waits", async (action, state) => {
    const runStop = vi.spyOn(commands, "runStop").mockResolvedValue({ status: "ok", data: null });
    const off = activate();
    const app = config("app");
    useRun.setState({
      sessions: [{ ...running("run1", app, 7), status: state === "is already stopping" ? "stopping" : "running" }],
    });
    if (state === "is being debugged") {
      // As the debugger does: its Stop ends the process it is attached to.
      const stop = async (options?: { stopProcess?: boolean }) => {
        if (options?.stopProcess !== false) await executeAction("run.stopProcess", 7);
      };
      const debug = {
        config: app,
        startedAt: 0,
        status: "running" as const,
        processId: 7,
        rerun: null,
        stop,
        show() {},
      };
      useDebugRunSessions.setState({
        serviceSessions: [
          { ...debug, id: 1 },
          { ...debug, id: 2 },
        ] as never,
      });
    }
    let done = false;
    const next = (action === "Run" ? startRun(app) : stopRunningInstances(app)).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(runStop).toHaveBeenCalledTimes(state === "is already stopping" ? 0 : 1);
    expect(done).toBe(false);

    onRunExited(7 as never, 130);
    await next;
    runStop.mockRestore();
    off?.();
  });

  it("does nothing when the restart is cancelled", async () => {
    confirm.mockResolvedValue(false);
    const app = config("app");
    useRun.setState({ sessions: [running("run1", app)] });
    expect(await startRun(app)).toBeNull();
    expect(useRun.getState().sessions[0]!.status).toBe("running");
  });

  it("asks confirmRerun before running before-launch tasks, and asks only once", async () => {
    const before = vi.fn(async () => true);
    setBeforeLaunchRunner(before);
    try {
      const app = config("app", { beforeLaunch: [{ kind: "command", target: "echo build" }] });
      useRun.setState({ sessions: [running("run1", app)] });
      confirm.mockResolvedValueOnce(false);
      expect(await startRun(app)).toBeNull();
      expect(confirm).toHaveBeenCalledWith("app", 1);
      expect(before).not.toHaveBeenCalled();

      confirm.mockResolvedValueOnce(true);
      await startRun(app);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(before).toHaveBeenCalledOnce();
    } finally {
      setBeforeLaunchRunner(null);
    }
  });

  it("run.run on a running configuration asks confirmRerun", async () => {
    setContext("projectOpen", true);
    const off = activate();
    try {
      const app = config("app");
      useRun.setState({ configs: [app], selectedId: app.id, loaded: true, sessions: [running("run1", app)] });
      confirm.mockResolvedValueOnce(false);
      await executeAction("run.run");
      expect(confirm).toHaveBeenCalledWith("app", 1);
      expect(useRun.getState().sessions[0]!.status).toBe("running");

      const parallel = config("parallel", { allowParallel: true });
      useRun.setState({
        configs: [parallel],
        selectedId: parallel.id,
        loaded: true,
        sessions: [running("run2", parallel)],
      });
      confirm.mockClear();
      await executeAction("run.run");
      expect(confirm).not.toHaveBeenCalled();
      expect(useRun.getState().sessions).toHaveLength(2);
    } finally {
      off?.();
      setContext("projectOpen", false);
    }
  });

  it("Rerun in the running tab restarts without asking", async () => {
    const app = config("app");
    useRun.setState({ sessions: [running("run1", app)] });
    await startRun(app, "run1");
    expect(confirm).not.toHaveBeenCalled();
    expect(useRun.getState().sessions.map((s) => s.id)).toEqual(["run1"]);
  });

  const debugging = (c: RunConfig) => {
    const stop = vi.fn(async () => {});
    useDebugRunSessions.setState({
      serviceSessions: [
        { id: 1, config: c, startedAt: 0, status: "running", processId: null, rerun: null, stop, show: () => {} },
      ],
    });
    return stop;
  };

  it("Debug on a configuration being debugged or run asks, then stops those instances", async () => {
    const app = config("app");
    const stop = debugging(app);
    useRun.setState({ sessions: [running("run1", app)] });
    expect(await stopRunningInstances(app)).toBe(true);
    expect(confirm).toHaveBeenCalledWith("app", 2);
    expect(stop).toHaveBeenCalled();
    confirm.mockResolvedValue(false);
    expect(await stopRunningInstances(app)).toBe(false);
    expect(await stopRunningInstances(config("other"))).toBe(true);
    expect(await stopRunningInstances(config("app", { allowParallel: true }))).toBe(true);
  });

  it("run.run on a configuration being debugged asks confirmRerun, then stops debugging and starts a run", async () => {
    setContext("projectOpen", true);
    const off = activate();
    try {
      const app = config("app");
      const stop = debugging(app);
      useRun.setState({ configs: [app], selectedId: app.id, loaded: true });
      confirm.mockResolvedValueOnce(false);
      await executeAction("run.run");
      expect(confirm).toHaveBeenCalledWith("app", 1);
      expect(stop).not.toHaveBeenCalled();
      expect(useRun.getState().sessions).toHaveLength(0);

      confirm.mockResolvedValueOnce(true);
      await executeAction("run.run");
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenCalledOnce();
      expect(useRun.getState().sessions).toHaveLength(1);
    } finally {
      off?.();
      setContext("projectOpen", false);
    }
  });

  it("debugs one instance at a time: stops the debugged one first, ignores a Debug while preparing", async () => {
    const app = config("app");
    const stop = debugging(app);
    let finish = () => {};
    const launch = vi.fn(async () => {});
    launch.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          expect(stop).toHaveBeenCalled();
          finish = resolve;
        }),
    );
    const first = debugSingleInstance(app, launch);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith("app", 1);
    await debugSingleInstance(app, launch);
    expect(launch).toHaveBeenCalledTimes(1);
    finish();
    await first;

    confirm.mockResolvedValue(false);
    await debugSingleInstance(app, launch);
    expect(launch).toHaveBeenCalledTimes(1);
    await debugSingleInstance(config("app", { allowParallel: true }), launch);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("Debug on a compiled single file being debugged asks before building it again", async () => {
    const file = config("context:file:main.rs", { kind: "rustc", debugAdapter: "codelldb" });
    const stop = debugging(file);
    const produced = {
      name: "main.rs",
      scope: "file" as const,
      config: file,
      debug: {
        build: config("context:build:main.rs", { name: "Build main.rs" }),
        config: { ...file, kind: "native" },
      },
    };
    confirm.mockResolvedValue(false);
    await launchProduced(produced, true);
    expect(confirm).toHaveBeenCalledWith("context:file:main.rs", 1);
    expect(stop).not.toHaveBeenCalled();
    expect(useRun.getState().sessions).toEqual([]);

    confirm.mockResolvedValue(true);
    await launchProduced(produced, true);
    expect(stop).toHaveBeenCalled();
  });

  it("Run on a configuration being debugged asks and stops the debug session", async () => {
    const app = config("app");
    const stop = debugging(app);
    await startRun(app);
    expect(confirm).toHaveBeenCalledWith("app", 1);
    expect(stop).toHaveBeenCalled();
  });

  it("starts another instance when parallel runs are allowed", async () => {
    const app = config("app", { allowParallel: true });
    useRun.setState({ sessions: [running("run1", app)] });
    await startRun(app);
    expect(confirm).not.toHaveBeenCalled();
    expect(useRun.getState().sessions).toHaveLength(2);
  });
});

describe("restart", () => {
  it("starts the new process only after the old one exited", async () => {
    const app = config("app");
    useRun.setState({ sessions: [running("run1", app, 7)] });
    let restarted = false;
    const rerun = startRun(app, "run1").then(() => (restarted = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(restarted).toBe(false);
    expect(useRun.getState().sessions[0]!.stopped).toBe(true);
    // The exit event of the old process.
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const })) }));
    await rerun;
    expect(useRun.getState().sessions.map((s) => [s.id, s.runId])).toEqual([["run1", null]]);
  });
});

describe("HTTP port", () => {
  it("is taken from the web server's started line and cleared on rerun", async () => {
    const app = config("app", { kind: "spring-boot" });
    const session = (await startRun(app))!;
    expect(useRun.getState().sessions[0]!.startupState).toBe("starting");
    runtime(session.id)!.console.append({ kind: "stdout", text: "Tomcat started on port 8085 (http)\n" });
    expect(useRun.getState().sessions[0]!.httpPort).toBe(8085);
    expect(useRun.getState().sessions[0]!.startupState).toBe("ready");
    await startRun(app, session.id);
    expect(useRun.getState().sessions[0]!.httpPort).toBeUndefined();
    expect(useRun.getState().sessions[0]!.startupState).toBe("starting");
  });

  it("transitions Spring Boot startupState on Started, Application run failed, and DevTools restart lines", async () => {
    const app = config("worker", { kind: "spring-boot" });
    const session = (await startRun(app))!;
    const out = runtime(session.id)!.console;
    expect(useRun.getState().sessions[0]!.startupState).toBe("starting");

    out.append({ kind: "stdout", text: "Tomcat initialized with port(s): 8989 (http)\n" });
    expect(useRun.getState().sessions[0]!.startupState).toBe("starting");

    out.append({ kind: "stdout", text: "Started WorkerApplication in 4.2 seconds (JVM running for 4.9)\n" });
    expect(useRun.getState().sessions[0]!.startupState).toBe("ready");

    out.append({ kind: "stdout", text: "Starting WorkerApplication using Java 17 on host with PID 42\n" });
    expect(useRun.getState().sessions[0]!.startupState).toBe("starting");

    out.append({ kind: "stderr", text: "o.s.boot.SpringApplication : Application run failed\n" });
    expect(useRun.getState().sessions[0]!.startupState).toBe("failed");
    expect(useRun.getState().sessions[0]!.httpPort).toBeUndefined();
  });
});

describe("Tomcat browser launch", () => {
  it.each([
    ["true", undefined, "Server startup in [800] milliseconds\n", "http://localhost:18080/demo/"],
    ["true", "https://example.test/custom", "Server startup in [800] milliseconds\n", "https://example.test/custom"],
    [
      "true",
      undefined,
      "02-Dec-2026 12:00:00.123 信息 [main] org.apache.catalina.startup.Catalina.start 服务器在[12,345]毫秒内启动\n",
      "http://localhost:18080/demo/",
    ],
    ["true", undefined, "信息: 服务器在 1234 毫秒内启动\n", "http://localhost:18080/demo/"],
    [
      "true",
      undefined,
      "資訊 [main] org.apache.catalina.startup.Catalina.start 伺服器在[980]毫秒內啟動\n",
      "http://localhost:18080/demo/",
    ],
    [
      "true",
      undefined,
      "情報 [main] org.apache.catalina.startup.Catalina.start サーバーは [1,200] ミリ秒で起動しました\n",
      "http://localhost:18080/demo/",
    ],
    [
      "true",
      undefined,
      "정보 [main] org.apache.catalina.startup.Catalina.start 서버가 [850] 밀리초 내에 시작되었습니다\n",
      "http://localhost:18080/demo/",
    ],
    [
      "true",
      undefined,
      "INFO [main] org.apache.catalina.startup.Catalina.start Avvio del server in [750] ms\n",
      "http://localhost:18080/demo/",
    ],
    ["false", undefined, "Server startup in [800] milliseconds\n", null],
  ] as const)(
    "opens the configured URL once after startup (openBrowser=%s, line=%s)",
    async (openBrowser, browserUrl, startupLine, expected) => {
      const open = vi.spyOn(navigate, "openUrl").mockResolvedValue();
      try {
        const app = config("tomcat", {
          kind: "tomcat",
          params: { openBrowser, httpPort: "18080", contextPath: "/demo", ...(browserUrl ? { browserUrl } : {}) },
        });
        const session = (await startRun(app))!;
        const console = runtime(session.id)!.console;
        console.append({ kind: "stdout", text: "Starting service Catalina\n" });
        console.append({
          kind: "stderr",
          text: "严重 [main] org.apache.catalina.startup.Catalina.start 必需的服务组件启动失败\n",
        });
        console.append({
          kind: "stderr",
          text: "SEVERE [main] org.apache.catalina.startup.Catalina.start Failed in [500] ms\n",
        });
        expect(open).not.toHaveBeenCalled();
        console.append({ kind: "stderr", text: startupLine });
        console.append({ kind: "stderr", text: startupLine });
        expect(useRun.getState().sessions[0]!.httpPort).toBe(18080);
        if (expected) {
          expect(open).toHaveBeenCalledOnce();
          expect(open).toHaveBeenCalledWith(expected);
        } else expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    },
  );

  it("passes the per-configuration browser when auto-opening Tomcat and Spring Boot", async () => {
    const open = vi.spyOn(navigate, "openUrl").mockResolvedValue();
    try {
      const tomcat = config("tomcat-chrome", {
        kind: "tomcat",
        params: { openBrowser: "true", browser: "chrome", httpPort: "18080", contextPath: "/demo" },
      });
      const tcSession = (await startRun(tomcat))!;
      runtime(tcSession.id)!.console.append({ kind: "stderr", text: "INFO Server startup in [420] milliseconds\n" });
      expect(open).toHaveBeenCalledExactlyOnceWith("http://localhost:18080/demo/", { browser: "chrome" });

      open.mockClear();
      const boot = config("boot-edge", {
        kind: "spring-boot",
        params: { openBrowser: "true", browser: "edge" },
      });
      const bootSession = (await startRun(boot))!;
      runtime(bootSession.id)!.console.append({
        kind: "stdout",
        text: "Tomcat started on port 8085 (http) with context path '/api'\n",
      });
      expect(open).toHaveBeenCalledExactlyOnceWith("http://localhost:8085/api/", { browser: "edge" });
    } finally {
      open.mockRestore();
    }
  });
});

describe("closing a Run tab", () => {
  it("asks before terminating a running process and keeps the tab when cancelled", async () => {
    const app = config("app");
    useRun.setState({ sessions: [running("run1", app)] });
    confirmTerminate.mockResolvedValueOnce(false);
    expect(await closeSessionTab("run1")).toBe(false);
    expect(confirmTerminate).toHaveBeenCalledWith("app");
    expect(useRun.getState().sessions).toHaveLength(1);
    expect(await closeSessionTab("run1")).toBe(true);
    expect(useRun.getState().sessions).toHaveLength(0);
  });

  it("closes a finished session without asking", async () => {
    confirmTerminate.mockClear();
    useRun.setState({ sessions: [{ ...running("run1", config("app")), status: "finished", exitCode: 0 }] });
    expect(await closeSessionTab("run1")).toBe(true);
    expect(confirmTerminate).not.toHaveBeenCalled();
  });
});

describe("Stop", () => {
  let dispose: () => void;
  beforeEach(() => {
    dispose = activate();
  });
  afterEach(() => {
    dispose();
    setContext("toolWindowFocus", false);
    setContext("activeToolWindow", "");
  });

  it("stops the selected tab's process in the focused Run tool window", async () => {
    setContext("projectOpen", true);
    useRun.setState({
      sessions: [running("run1", config("a"), 1), running("run2", config("b"), 2)],
      configs: [config("a"), config("b")],
      selectedId: "a",
      activeSession: "run2",
    });
    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "run");
    await executeAction("run.stop");
    expect(useRun.getState().sessions.map((s) => !!s.stopped)).toEqual([false, true]);
  });

  it("stops the only running process, including a contributed debug session", async () => {
    setContext("projectOpen", true);
    const stopDebug = vi.fn();
    const unregister = registerMenuGroup({
      id: "test.stop",
      menus: ["stopProcess"],
      items: () => [{ label: "dbg", run: stopDebug }],
    });
    await executeAction("run.stop");
    expect(stopDebug).toHaveBeenCalledOnce();
    unregister();
  });
});

describe("configuration chooser", () => {
  it("numbers the first nine configurations", () => {
    const configs = Array.from({ length: 11 }, (_, i) => config(`c${i}`));
    const rows = buildRows(configs, "");
    const numbers = mnemonics(rows);
    expect(numbers.size).toBe(9);
    expect(numbers.get("c:c0")).toBe(1);
    expect(numbers.get("c:c8")).toBe(9);
    expect(numbers.has("c:c9")).toBe(false);
  });
});

describe("console input", () => {
  function setup(pending = "") {
    const model = new ConsoleModel();
    model.append({ kind: "stdout", text: "Name: " });
    const input: ConsoleInput = { pending, onChange: vi.fn(), onSubmit: vi.fn(), onEof: vi.fn() };
    render(
      <ConsoleView
        model={model}
        version={1}
        softWrap={false}
        follow
        onFollowChange={() => undefined}
        cwd="/p"
        input={input}
      />,
    );
    return { input, log: screen.getByRole("log") };
  }

  it("types, erases and sends a line", () => {
    const { input, log } = setup("ab");
    fireEvent.keyDown(log, { key: "c" });
    expect(input.onChange).toHaveBeenLastCalledWith("abc");
    fireEvent.keyDown(log, { key: "Backspace" });
    expect(input.onChange).toHaveBeenLastCalledWith("a");
    fireEvent.keyDown(log, { key: "Enter" });
    expect(input.onSubmit).toHaveBeenCalledWith("ab");
    expect(input.onChange).toHaveBeenLastCalledWith("");
    fireEvent.keyDown(log, { key: "c", metaKey: true });
    expect(input.onChange).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(log, { key: "d", ctrlKey: true });
    expect(input.onEof).toHaveBeenCalledOnce();
  });

  it("takes text an input method composes in its textarea", () => {
    const { input, log } = setup("ab");
    const sink = screen.getByLabelText<HTMLTextAreaElement>("Console input");
    fireEvent.focus(log);
    expect(document.activeElement).toBe(sink);
    fireEvent.compositionStart(sink);
    fireEvent.compositionUpdate(sink, { data: "ni" });
    sink.value = "ni";
    fireEvent.input(sink);
    expect(input.onChange).not.toHaveBeenCalled();
    expect(log.textContent).toContain("ni");
    sink.value = "你";
    fireEvent.compositionEnd(sink, { data: "你" });
    expect(input.onChange).toHaveBeenLastCalledWith("ab你");
    expect(sink.value).toBe("");
    // The Enter that picked the candidate (keyCode 229) does not send the line.
    fireEvent.keyDown(sink, { key: "Enter", keyCode: 229 });
    expect(input.onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the focus in the console when the process stops taking input", () => {
    const model = new ConsoleModel();
    model.append({ kind: "stdout", text: "Name: " });
    const input: ConsoleInput = { pending: "", onChange: vi.fn(), onSubmit: vi.fn(), onEof: vi.fn() };
    const props = { model, version: 1, softWrap: false, follow: true, onFollowChange: () => undefined, cwd: "/p" };
    const { rerender } = render(<ConsoleView {...props} input={input} />);
    const log = screen.getByRole("log");
    fireEvent.focus(log);
    expect(document.activeElement).toBe(screen.getByLabelText("Console input"));
    rerender(<ConsoleView {...props} />);
    expect(document.activeElement).toBe(log);
  });

  it("takes a commit that arrives without a composition", () => {
    const { input } = setup("");
    const sink = screen.getByLabelText<HTMLTextAreaElement>("Console input");
    sink.value = "好";
    fireEvent.input(sink);
    expect(input.onChange).toHaveBeenLastCalledWith("好");
    expect(sink.value).toBe("");
  });

  it("sends pasted logs to stdin and applies stdout filters to the echo", async () => {
    const app = config("app");
    const session = (await startRun(app))!;
    useRun.setState({ sessions: [running(session.id, app, 12)] });
    const rt = runtime(session.id)!;
    const stdin = vi.spyOn(commands, "runStdin").mockResolvedValue({ status: "ok", data: null });
    const lookup = vi
      .spyOn(navigate, "findByName")
      .mockImplementation(async (target) =>
        target.className === "com.example.Foo" ? "/p/com/example/Foo.java" : null,
      );
    setConsoleLinks("mybatis", [
      {
        pattern: "Preparing: SELECT",
        command: "sql",
        enabled: true,
        ignoreCase: false,
        argument: null,
        tooltip: "Open SQL",
        foreground: null,
        styles: [],
      },
    ]);
    try {
      const props = {
        model: rt.console,
        softWrap: false,
        follow: true,
        onFollowChange: vi.fn(),
        cwd: "/p",
        module: "app",
        input: {
          pending: "",
          onChange: (s: string) => setPendingInput(session.id, s),
          onSubmit: (s: string) => void sendStdin(session.id, s),
          onEof: vi.fn(),
        },
      };
      const { rerender, unmount } = render(<ConsoleView {...props} version={1} />);
      const lines = [
        "Preparing: SELECT ?",
        "Parameters: 1(Integer)",
        " at com.example.Foo.run(Foo.java:42)",
        " at org.lib.Bar.call(Bar.java:9)",
        " at org.lib.Bar.run(Bar.java:10)",
        "https://example.com/docs",
      ];
      fireEvent.paste(screen.getByLabelText("Console input"), {
        clipboardData: { getData: () => [...lines, "draft"].join("\r\n") },
      });
      expect(stdin.mock.calls).toEqual(lines.map((line) => [12, line + "\n"]));
      expect(rt.input).toBe("draft");
      await waitFor(() => expect(rt.console.text()).toContain(lines.join("\n")));
      rerender(<ConsoleView {...props} version={2} />);
      expect(screen.getByTitle("Open SQL")).toHaveTextContent("Preparing: SELECT");
      expect(screen.getByRole("link", { name: /example.com\/docs/ })).toHaveAttribute(
        "href",
        "https://example.com/docs",
      );
      await waitFor(() => expect(screen.getByRole("link", { name: /Bar.java:9/ }).style.color).toBe("var(--fg-muted)"));
      expect(screen.getByRole("link", { name: /Foo.java:42/ }).style.color).toBe("var(--link)");
      rt.console.append({ kind: "stderr", text: " at org.lib.Bar.run(Bar.java:11)\n" });
      rerender(<ConsoleView {...props} version={3} />);
      expect(screen.getByRole("link", { name: /Bar.java:11/ }).style.color).toBe("var(--fg-muted)");
      expect(lookup).toHaveBeenCalledTimes(2);
      rerender(<ConsoleView {...props} module="other" version={4} />);
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(4));
      expect(lookup).toHaveBeenLastCalledWith(expect.anything(), "other");
      unmount();
      await sendStdin(session.id, "queued");
      clearConsole(session.id);
      expect(rt.input).toBe("");
      expect(rt.console.text()).toBe("");
      expect(rt.queue).toHaveLength(0);
    } finally {
      stdin.mockRestore();
      lookup.mockRestore();
      setConsoleLinks("mybatis", []);
    }
  });

  it("limits project lookups to one batch while a stack trace streams in", async () => {
    const model = new ConsoleModel();
    for (let i = 0; i < 10; i++) model.append({ kind: "stdout", text: ` at example.Type${i}.run(Type${i}.java:1)\n` });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup = vi.spyOn(navigate, "findByName").mockImplementation(async () => {
      await gate;
      return null;
    });
    try {
      const props = { model, softWrap: false, follow: true, onFollowChange: vi.fn(), cwd: "/p" };
      const { rerender } = render(<ConsoleView {...props} version={1} />);
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(8));
      model.append({ kind: "stdout", text: " at example.Type0.again(Type0.java:2)\n" });
      rerender(<ConsoleView {...props} version={2} />);
      expect(lookup).toHaveBeenCalledTimes(8);
      release();
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(10));
    } finally {
      release();
      lookup.mockRestore();
    }
  });

  it("sends the complete lines of a paste and keeps the rest pending", () => {
    const { input, log } = setup("x");
    fireEvent.paste(log, { clipboardData: { getData: () => "1\r\n2\n3" } });
    expect(vi.mocked(input.onSubmit).mock.calls).toEqual([["x1"], ["2"]]);
    expect(input.onChange).toHaveBeenLastCalledWith("3");
  });
});

describe("plugin test selection launches", () => {
  it("keeps the owning configuration id, selected argv and original config when running tree tests", async () => {
    const base = config("plugin:example:tests", {
      kind: "plugin",
      detected: true,
      isTest: true,
      params: { framework: "plugin" },
      args: ["all"],
    });
    const session = (await startRun(base))!;
    const tests = runtime(session.id)!.tests!;
    tests.apply([{ type: "result", path: ["suite", "case"], status: "failed" }]);
    const selector = vi.fn().mockResolvedValue(["--only", "suite::case"]);
    const dispose = providePluginTestSelector(selector);
    try {
      expect(await runSelectedTests(session.id, ["suite"], false)).toBe(true);
      const selected = useRun.getState().sessions.find((s) => s.id === session.id)!;
      expect(selected.config.id).toBe(base.id);
      expect(selected.config.args).toEqual(["--only", "suite::case"]);
      expect(selected.baseConfig).toEqual(base);
      expect(selector).toHaveBeenCalledWith(base.id, [["suite", "case"]]);
      expect(useRun.getState().temporary).toEqual([]);
    } finally {
      dispose();
    }
  });

  it("does not launch when the plugin cannot filter the selection", async () => {
    const base = config("plugin:example:tests", {
      kind: "plugin",
      detected: true,
      isTest: true,
      params: { framework: "plugin" },
    });
    const session = (await startRun(base))!;
    runtime(session.id)!.tests!.apply([{ type: "result", path: ["case"], status: "failed" }]);
    const dispose = providePluginTestSelector(async () => null);
    try {
      expect(await runSelectedTests(session.id, ["case"], false)).toBe(false);
      expect(await rerunFailed(session.id)).toBe(false);
      expect(useRun.getState().sessions[0]).toBe(session);
    } finally {
      dispose();
    }
  });
});

describe("Go SDK recovery", () => {
  it("offers settings when the project needs a newer SDK before the process starts", async () => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    const message = "go.mod requires Go 1.25.1, but the selected SDK is Go 1.24.0";
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
    const start = vi.spyOn(commands, "runStart").mockResolvedValue({
      status: "error",
      error: { kind: "invalidInput", message, data: { type: "tool", tool: "go", missing: false } },
    });
    try {
      const session = await startRun(config("go", { kind: "go", command: "go", args: ["run", "."] }));
      expect(session?.status).toBe("failed");
      expect(notify.mock.calls[0]![0]).toMatchObject({ body: message, actions: [{ label: "Go Settings…" }] });
    } finally {
      start.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["mise ERROR No version is set for shim: go", "go", 1, true],
    ["No version is set for shim: go", "shell", 1, false],
    ["compile error", "go", 1, false],
    ["No version is set for shim: go", "go", 0, false],
  ] as const)("offers Go settings for %s (%s, %s)", async (text, kind, code, expected) => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    const session = (await startRun(config("go", { kind })))!;
    runtime(session.id)!.console.append({ kind: "stderr", text: text.slice(0, 12) });
    runtime(session.id)!.console.append({ kind: "stderr", text: text.slice(12) + "\n" });
    const runId = 4321 as NonNullable<RunSession["runId"]>;
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, runId })) }));
    onRunExited(runId, code);
    await vi.waitFor(() => expect(useRun.getState().sessions[0]!.status).toBe("finished"));
    expect(notify).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) expect(notify.mock.calls[0]![0].actions[0].label).toBe("Go Settings…");
  });
});

describe("Services shortcuts", () => {
  let dispose: () => void;
  beforeEach(() => {
    dispose = activate();
    setContext("projectOpen", true);
  });
  afterEach(() => {
    dispose();
    provideServicesActionService(undefined);
    setContext("toolWindowFocus", false);
    setContext("activeToolWindow", "");
    setContext("projectOpen", false);
  });

  it("routes run.rerun, run.run, run.debug and run.stop to Services while Services has focus", async () => {
    const trigger = vi.fn(() => true);
    provideServicesActionService({ trigger });

    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "services");

    expect(isActionEnabled(getAction("run.rerun")!)).toBe(true);
    await executeAction("run.rerun");
    expect(trigger).toHaveBeenLastCalledWith(["run", "restart-all", "restart"]);

    await executeAction("run.run");
    expect(trigger).toHaveBeenLastCalledWith(["run", "run-all", "start"], undefined);

    await executeAction("run.debug");
    expect(trigger).toHaveBeenLastCalledWith(["debug", "debug-all"], undefined);

    await executeAction("run.stop");
    expect(trigger).toHaveBeenLastCalledWith(["stop", "stop-all"], { onlyEnabled: true });

    // Title-bar widget clicks target the widget selection even while Services holds focus.
    trigger.mockClear();
    await executeAction("run.run", "widget");
    await executeAction("run.debug", "widget");
    await executeAction("run.stop", "widget");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("falls back to global stop when the selected service has no enabled stop action", async () => {
    provideServicesActionService({ trigger: () => false });
    const stopDebug = vi.fn();
    const unregister = registerMenuGroup({
      id: "test.services.stop",
      menus: ["stopProcess"],
      items: () => [{ label: "dbg", run: stopDebug }],
    });
    try {
      setContext("toolWindowFocus", true);
      setContext("activeToolWindow", "services");
      await executeAction("run.stop");
      expect(stopDebug).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });
});
