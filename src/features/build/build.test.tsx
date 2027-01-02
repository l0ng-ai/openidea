import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirm } from "@/workbench/messages";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { executeAction, getAction, isActionEnabled, registerActions } from "@/platform/actions";
import { clearContext, getContext, setContext } from "@/platform/context";
import { bindingsFor, installKeyboardDispatcher } from "@/platform/keymap";
import { IpcError, type BuildEvent, type BuildMessage, type BuildResult } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  menuGroupItems,
  onBuildCompleted,
  provideEditorService,
  provideNotificationService,
  provideToolWindowService,
  registerBuildStepRunner,
  useContributions,
  type BuildCompletedEvent,
  type BuildStep,
  type EditorService,
  type NotificationService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { useTasks } from "@/workbench/tasks";
import { BuildTitleItem } from "./BuildTitleItem";
import { BuildHeaderActions, BuildView, useBuildFilters } from "./BuildView";
import { activate } from "./index";
import * as buildModel from "./model";
import {
  appendOutput,
  fileChildren,
  findNode,
  finishSummary,
  firstError,
  formatDuration,
  linesFromOutputText,
  messageFiles,
  rootChildren,
  rootNode,
  MAX_CONSOLE_LINES,
} from "./model";
import {
  applyBuildEvent,
  applyBuildEvents,
  BUILD_TASK_ID,
  followLaunchBuild,
  rerunBuild,
  setBuildBackend,
  startBuild,
  startCompileFile,
  stopBuild,
  useBuildRun,
  type BuildBackend,
  type BuildState,
} from "./store";

vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  confirm: vi.fn(async () => false),
}));

const err = (path: string | null, line: number, text = "cannot find symbol"): BuildMessage => ({
  severity: "error",
  text,
  path,
  range: path ? { start: { line, col: 4 }, end: { line, col: 4 } } : null,
  code: null,
});
const warn = (path: string, line: number): BuildMessage => ({ ...err(path, line, "deprecated"), severity: "warning" });

describe("build model", () => {
  it("groups messages by file, errors first, build messages last", () => {
    const messages = [warn("/p/B.java", 3), err(null, 0, "BUILD FAILURE"), err("/p/A.java", 9), warn("/p/A.java", 2)];
    const children = rootChildren(messages);
    expect(children.map((c) => (c.kind === "file" ? c.path : c.kind))).toEqual(["/p/A.java", "/p/B.java", "message"]);
    const a = children[0]!;
    expect(a.kind === "file" && a.messages.map((m) => m.range?.start.line)).toEqual([2, 9]);
    expect(rootNode("demo", "failed", messages)).toMatchObject({ errors: 2, warnings: 2 });
    expect(messageFiles(messages)).toEqual(["/p/B.java", "/p/A.java"]);
    const first = firstError(messages)!;
    expect(first.message.range?.start.line).toBe(9);
    expect(findNode(messages, first.key)).toEqual(first);
    expect(firstError([warn("/p/B.java", 3)])).toBeUndefined();
  });

  it("leaves warnings and warning-only files out without Show Warnings, keeping the keys", () => {
    const info: BuildMessage = { ...err(null, 0, "using JDK 21"), severity: "info" };
    const messages = [
      warn("/p/B.java", 3),
      { ...err(null, 0, "deprecated API"), severity: "warning" as const },
      info,
      err("/p/A.java", 9),
      warn("/p/A.java", 2),
    ];
    const all = rootChildren(messages);
    const errorsOnly = rootChildren(messages, false);
    expect(all.map((c) => (c.kind === "file" ? c.path : c.kind === "message" && c.message.severity))).toEqual([
      "/p/A.java",
      "/p/B.java",
      "warning",
      "info",
    ]);
    expect(errorsOnly.map((c) => (c.kind === "file" ? c.path : c.kind === "message" && c.message.severity))).toEqual([
      "/p/A.java",
      "info",
    ]);
    expect(errorsOnly.at(-1)!.key).toBe(all.at(-1)!.key);
    const a = errorsOnly[0]!;
    if (a.kind !== "file") throw new Error("expected a file node");
    const shown = fileChildren(a, false);
    expect(shown.map((n) => n.kind === "message" && n.message.severity)).toEqual(["error"]);
    // The error keeps the key it has with warnings shown (and that the store selects on failure).
    expect(shown[0]!.key).toBe(firstError(messages)!.key);
    expect(fileChildren(a).map((n) => n.key)).toContain(shown[0]!.key);
    const warningKey = fileChildren(a)[0]!.key;
    expect(findNode(messages, warningKey)).toBeDefined();
    expect(findNode(messages, warningKey, false)).toBeUndefined();
    expect(findNode(messages, all[1]!.key, false)).toBeUndefined();
    expect(rootChildren([warn("/p/B.java", 3)], false)).toEqual([]);
  });

  it("formats IDEA's finish summaries", () => {
    expect(formatDuration(450)).toBe("450 ms");
    expect(formatDuration(3000)).toBe("3 s");
    expect(formatDuration(3120)).toBe("3 s 120 ms");
    expect(formatDuration(65_000)).toBe("1 m 5 s");
    expect(finishSummary({ success: true, errors: 0, warnings: 0, durationMs: 3000 })).toBe(
      "Build completed successfully in 3 s",
    );
    expect(finishSummary({ success: true, errors: 0, warnings: 1, durationMs: 500 })).toBe(
      "Build completed successfully with 1 warning in 500 ms",
    );
    expect(finishSummary({ success: false, errors: 2, warnings: 0, durationMs: 1 })).toBe("Build failed: 2 errors");
    expect(finishSummary({ success: false, errors: 1, warnings: 2, durationMs: 1 })).toBe(
      "Build failed: 1 error, 2 warnings",
    );
    expect(finishSummary({ success: false, errors: 0, warnings: 0, durationMs: 1 })).toBe("Build failed");
  });

  it("splits console output into capped lines", () => {
    expect(appendOutput([], "a\nb\r\n", "out")).toEqual([
      { text: "a", kind: "out" },
      { text: "b", kind: "out" },
    ]);
    const many = appendOutput([], "x\n".repeat(MAX_CONSOLE_LINES + 5), "out");
    expect(many).toHaveLength(MAX_CONSOLE_LINES);
  });
});

function applyBuildEventsPerEvent(s: BuildState, events: readonly BuildEvent[]): BuildState {
  let state = s;
  for (const e of events) state = { ...state, ...applyBuildEvent(state, e) };
  return state;
}

describe("build store batch flush", () => {
  it("matches per-event state and appends console output once per batch", () => {
    const initial: BuildState = {
      request: 1,
      kind: "build",
      file: null,
      cmake: null,
      formatVerify: null,
      publishOptions: null,
      dotnetCommand: null,
      rerunAction: null,
      title: "old",
      system: "gradle",
      status: "running",
      message: null,
      durationMs: null,
      messages: [{ severity: "info", text: "prior", path: null, range: null, code: null }],
      lines: linesFromOutputText("seed\n".repeat(19_990), "out"),
      dropped: 0,
      files: [],
      selected: null,
      stepCwd: "/old",
    };
    const warnMsg = warn("/p/App.java", 2);
    const events: BuildEvent[] = [
      { kind: "started", system: "maven", title: "first build" },
      { kind: "step", command: "mvn -pl core compile", cwd: "/p/core" },
      { kind: "output", text: "line-a\nline-b\n", stderr: false },
      { kind: "message", message: warnMsg },
      { kind: "output", text: "stderr line\n", stderr: true },
      { kind: "progress", message: "halfway", fraction: null },
      { kind: "started", system: "maven", title: "restarted" },
      { kind: "step", command: "mvn -pl app compile", cwd: "/p/app" },
      { kind: "output", text: "after restart\n", stderr: false },
      { kind: "output", text: "line1\nline2\nline3\n", stderr: false },
      { kind: "message", message: err("/p/App.java", 9) },
      { kind: "step", command: "mvn test", cwd: "/p" },
      { kind: "output", text: "tail\n", stderr: false },
    ];
    const expected = applyBuildEventsPerEvent(initial, events);

    const appendSpy = vi.spyOn(buildModel, "appendConsoleLines");
    const batched = applyBuildEvents(initial, events);
    expect(appendSpy).toHaveBeenCalledTimes(1);
    appendSpy.mockRestore();

    expect(batched.lines).toEqual(expected.lines);
    expect(batched.dropped).toBe(expected.dropped);
    expect(batched.messages).toEqual(expected.messages);
    expect(batched.stepCwd).toBe(expected.stepCwd);
    expect(batched.title).toBe(expected.title);
    expect(batched.system).toBe(expected.system);
    expect(batched.message).toBe(expected.message);
    expect(batched.dropped).toBeGreaterThan(0);
  });

  it("applies the finished-build output filter like executeBuild flush", () => {
    const initial: BuildState = {
      request: 1,
      kind: "build",
      file: null,
      cmake: null,
      formatVerify: null,
      publishOptions: null,
      dotnetCommand: null,
      rerunAction: null,
      title: "done",
      system: "maven",
      status: "success",
      message: null,
      durationMs: 1000,
      messages: [],
      lines: linesFromOutputText("keep\n".repeat(MAX_CONSOLE_LINES - 5), "out"),
      dropped: 0,
      files: [],
      selected: null,
      stepCwd: null,
    };
    const events: BuildEvent[] = [
      { kind: "progress", message: "late progress", fraction: null },
      { kind: "output", text: "late-out\n", stderr: false },
      { kind: "step", command: "late-step", cwd: "/late" },
      { kind: "message", message: warn("/p/Late.java", 1) },
    ];
    const accept = (e: BuildEvent) => e.kind === "output" || e.kind === "step";
    const expected = applyBuildEventsPerEvent(initial, events.filter(accept));
    const batched = applyBuildEvents(initial, events, accept);
    expect(batched).toMatchObject({
      lines: expected.lines,
      dropped: expected.dropped,
      stepCwd: expected.stepCwd,
      title: initial.title,
      messages: initial.messages,
      message: initial.message,
    });
  });
});

type Note = Parameters<NotificationService["notify"]>[0];

class FakeBackend implements BuildBackend {
  calls: Array<{ kind: string; file: string | null; clear: string[]; cmake?: string; allowEngineChanges?: boolean }> =
    [];
  cancelled: number[] = [];
  private finish?: (r: BuildResult) => void;
  private fail?: (e: unknown) => void;
  emit?: (e: BuildEvent) => void;
  run(
    kind: string,
    file: string | null,
    _request: number,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
    cmake: string | null,
    allowEngineChanges: boolean,
  ) {
    this.calls.push({
      kind,
      file,
      clear,
      ...(cmake ? { cmake } : {}),
      ...(allowEngineChanges ? { allowEngineChanges } : {}),
    });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  compileFile(file: string, _request: number, clear: string[], onEvent: (e: BuildEvent) => void) {
    this.calls.push({ kind: "compileFile", file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  dotnetFormat(file: string, verify: boolean, _request: number, clear: string[], onEvent: (e: BuildEvent) => void) {
    this.calls.push({ kind: verify ? "formatVerify" : "format", file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  dotnetPublish(file: string, options: string[], _request: number, clear: string[], onEvent: (e: BuildEvent) => void) {
    this.calls.push({ kind: `publish ${options.join(" ")}`, file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  dotnetCommand(
    file: string,
    command: string,
    options: string[],
    _request: number,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ) {
    this.calls.push({ kind: `${command} ${options.join(" ")}`, file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  unrealClean(dir: string, allow: boolean, _request: number, clear: string[], onEvent: (e: BuildEvent) => void) {
    return this.run("clean", dir, _request, clear, onEvent, null, allow);
  }
  dotnetEf(
    file: string,
    startup: string,
    _framework: string,
    args: string[],
    _request: number,
    clear: string[],
    onEvent: (e: BuildEvent) => void,
  ) {
    this.calls.push({ kind: `ef ${args.join(" ")} ${startup}`, file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  dotnetT4(file: string, _request: number, clear: string[], onEvent: (e: BuildEvent) => void) {
    this.calls.push({ kind: "t4", file, clear });
    this.emit = onEvent;
    return new Promise<BuildResult>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
  }
  cancel(request: number) {
    this.cancelled.push(request);
  }
  resolve(r: BuildResult) {
    this.finish?.(r);
  }
  reject(e: unknown) {
    this.fail?.(e);
  }
}

const result = (messages: BuildMessage[], success: boolean): BuildResult => ({
  system: "maven",
  title: "demo",
  success,
  errors: messages.filter((m) => m.severity === "error").length,
  warnings: messages.filter((m) => m.severity === "warning").length,
  durationMs: 3000,
  messages,
  outputDirs: [],
});

describe("build feature", () => {
  let dispose: () => void;
  let notes: Note[];
  let fake: FakeBackend;
  let openFile: ReturnType<typeof vi.fn>;
  let show: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notes = [];
    openFile = vi.fn(() => Promise.resolve());
    show = vi.fn();
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => null,
    } as unknown as EditorService);
    provideToolWindowService({ show } as unknown as ToolWindowService);
    provideNotificationService({ notify: (n) => void notes.push(n) });
    fake = new FakeBackend();
    setBuildBackend(fake);
    useProject.setState({
      project: { root: "/p", name: "demo" } as never,
      settings: { build: { openToolWindow: "always", focusToolWindow: "never" } } as never,
    });
    setContext("projectOpen", true);
    dispose = activate();
  });

  afterEach(() => {
    dispose();
    useBuildFilters.setState({ showWarnings: true });
    setBuildBackend(null);
    useProject.setState({ project: null, settings: null });
    setContext("projectOpen", false);
    setContext("run.cmakeBuild", null);
    setContext("run.buildTarget", null);
    setContext("run.buildTargetName", null);
    setContext("run.selectedKind", "");
    setContext("build.maven", false);
    setContext("build.gradle", false);
    clearContext("editorPath");
  });

  describe("a build that would change the Unreal Engine", () => {
    const changes = {
      deletes: true,
      count: 7620,
      files: ["D:\\UE\\UnrealEditor.exe"],
      editor: true,
      firstBuild: false,
    };
    const stopped = { ...result([], false), system: "unreal" as const, engineChanges: changes };
    const calls = () => fake.calls.map((c) => [c.kind, !!c.allowEngineChanges]);

    it("asks, and does nothing more without a yes", async () => {
      vi.mocked(confirm).mockResolvedValueOnce(false);
      const done = startBuild("rebuild");
      await act(async () => {});
      fake.resolve(stopped);
      await act(() => done);
      expect(vi.mocked(confirm).mock.lastCall?.[0]).toMatchObject({ ok: "Delete and Rebuild", focusCancel: true });
      const { message } = vi.mocked(confirm).mock.lastCall![0];
      expect(message).toContain("This also rebuilds the Unreal Engine");
      expect(message).not.toContain("UnrealEditor.exe");
      expect(calls()).toEqual([["rebuild", false]]);
      expect(getContext()["build.lastStatus"]).toBe("cancelled");
      expect(notes).toEqual([]);
    });

    it("runs again with the change allowed after a yes", async () => {
      vi.mocked(confirm).mockResolvedValueOnce(true);
      const done = startBuild("rebuild");
      await act(async () => {});
      fake.resolve(stopped);
      await vi.waitFor(() => expect(calls()).toHaveLength(2));
      fake.resolve({ ...result([], true), system: "unreal" });
      await act(() => done);
      expect(calls()).toEqual([
        ["rebuild", false],
        ["rebuild", true],
      ]);
      expect(getContext()["build.lastStatus"]).toBe("success");
    });

    it("asks before the first build of the engine for a target", async () => {
      vi.mocked(confirm).mockResolvedValueOnce(false);
      const done = startBuild("build");
      await act(async () => {});
      const first = { deletes: false, count: 0, files: [], editor: false, firstBuild: true };
      fake.resolve({ ...stopped, engineChanges: first });
      await act(() => done);
      const asked = vi.mocked(confirm).mock.lastCall![0];
      expect(asked).toMatchObject({ title: "Build the Engine Too?", ok: "Build", focusCancel: true });
      expect(asked.message).toContain("a large part of the Unreal Engine");
      expect(calls()).toEqual([["build", false]]);
    });

    it("cleans only an Unreal Engine project, asking the same way", async () => {
      expect(isActionEnabled(getAction("build.cleanProject")!)).toBe(false);
      useProject.setState({ project: { root: "/p", name: "demo", unreal: {} } as never });
      expect(isActionEnabled(getAction("build.cleanProject")!)).toBe(true);
      vi.mocked(confirm).mockResolvedValueOnce(false);
      void executeAction("build.cleanProject");
      await act(async () => {});
      fake.resolve(stopped);
      await vi.waitFor(() => expect(getContext()["build.lastStatus"]).toBe("cancelled"));
      expect(vi.mocked(confirm).mock.lastCall?.[0]).toMatchObject({ ok: "Delete" });
      expect(calls()).toEqual([["clean", false]]);
    });
  });

  it("shows dotnet format in the Build window, reruns it and publishes no build completion", async () => {
    const completed = vi.fn();
    const off = onBuildCompleted(completed);
    try {
      void executeAction("build.dotnetFormat", { file: "/p/App.sln", verify: true });
      await act(async () => {});
      expect(fake.calls.at(-1)).toEqual({ kind: "formatVerify", file: "/p/App.sln", clear: [] });
      await act(async () => {
        fake.resolve(result([err("/p/A.cs", 0, "Fix whitespace formatting.")], false));
      });
      expect(notes.at(-1)).toMatchObject({ title: "dotnet format failed", level: "error" });
      expect(openFile).toHaveBeenCalledWith("/p/A.cs", expect.anything());

      void rerunBuild();
      await act(async () => {});
      expect(fake.calls.at(-1)).toMatchObject({ kind: "formatVerify", file: "/p/App.sln", clear: ["/p/A.cs"] });
      await act(async () => {
        fake.resolve(result([], true));
      });
      expect(notes.at(-1)).toMatchObject({ title: "dotnet format completed", level: "info" });
      expect(completed).not.toHaveBeenCalled();

      // A later ordinary build is not rerun as a format.
      void startBuild("build");
      await act(async () => {});
      await act(async () => {
        fake.resolve(result([], true));
      });
      void rerunBuild();
      await act(async () => {});
      expect(fake.calls.at(-1)).toMatchObject({ kind: "build" });
      await act(async () => {
        fake.resolve(result([], true));
      });
    } finally {
      off();
    }
  });

  it("shows dotnet publish in the Build window, cancels it and reruns it with the same options", async () => {
    const publish = { kind: "publish -p:PublishProfile=Folder", file: "/p/App/App.csproj" };
    void executeAction("build.dotnetPublish", { file: publish.file, options: ["-p:PublishProfile=Folder"] });
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject(publish);
    act(() => stopBuild());
    expect(fake.cancelled).toHaveLength(1);
    await act(async () => {
      fake.reject(new IpcError({ kind: "cancelled", message: "cancelled" }));
    });
    expect(useBuildRun.getState().status).toBe("cancelled");

    void rerunBuild();
    await act(async () => {});
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.at(-1)).toMatchObject(publish);
    await act(async () => {
      fake.resolve(result([], true));
    });
    expect(notes.at(-1)).toMatchObject({ title: "dotnet publish completed", level: "info" });
  });

  it("builds a .NET solution in the Build window, reports its errors and reruns it (#7853)", async () => {
    const build = { kind: "build --configuration Release", file: "/p/Big.sln" };
    const done: boolean[] = [];
    const ran = executeAction("build.dotnetCommand", {
      file: build.file,
      command: "build",
      options: ["--configuration", "Release"],
      onDone: (success: boolean) => done.push(success),
    });
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject(build);
    expect(useBuildRun.getState()).toMatchObject({ title: "dotnet build", status: "running" });
    const failure = result(
      [{ severity: "error", text: "; expected", path: "/p/App/Program.cs", range: null, code: "CS1002" }],
      false,
    );
    await act(async () => {
      fake.resolve(failure);
    });
    await ran;
    expect(done).toEqual([false]);
    expect(notes.at(-1)).toMatchObject({ title: "Build failed: 1 error", level: "error" });

    void rerunBuild();
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject(build);
    await act(async () => {
      fake.resolve(result([], true));
    });
    expect(notes.at(-1)).toMatchObject({ level: "info" });
  });

  it("runs dotnet ef in the Build window, cancels it, and reruns through its action (#8814)", async () => {
    const done: boolean[] = [];
    const asked: unknown[] = [];
    const dispose = registerActions([
      { id: "dotnet.ef.remove", title: "Remove", category: "Build", run: ({ arg }) => void asked.push(arg) },
    ]);
    const ran = executeAction("build.dotnetEf", {
      file: "/p/Data/Data.csproj",
      startup: "/p/App/App.csproj",
      framework: "",
      args: ["migrations", "remove"],
      rerun: "dotnet.ef.remove",
      onDone: (success: boolean) => done.push(success),
    });
    await act(async () => {});
    const calls = fake.calls.length;
    expect(fake.calls.at(-1)).toMatchObject({
      kind: "ef migrations remove /p/App/App.csproj",
      file: "/p/Data/Data.csproj",
    });
    await act(async () => {
      stopBuild();
      fake.reject(new IpcError({ kind: "cancelled", message: "cancelled" }));
    });
    await ran;
    expect(fake.cancelled).toHaveLength(1);
    expect(useBuildRun.getState().status).toBe("cancelled");
    expect(done).toEqual([]);

    // Not the same command again: the action asks before it removes another migration.
    void rerunBuild();
    await act(async () => {});
    expect(asked).toEqual(["/p/Data/Data.csproj"]);
    expect(fake.calls).toHaveLength(calls);
    dispose();
  });

  it("runs a T4 template in the Build window and tells onDone how it ended", async () => {
    const done: boolean[] = [];
    void executeAction("build.dotnetT4", {
      file: "/p/Model.tt",
      rerun: "dotnet.t4.run",
      onDone: (success: boolean) => done.push(success),
    });
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ kind: "t4", file: "/p/Model.tt" });
    await act(async () => {
      fake.resolve(result([], true));
    });
    expect(done).toEqual([true]);
    expect(notes.at(-1)).toMatchObject({ title: "t4 completed" });
  });

  it("titles dotnet clean and restore after the command", async () => {
    const finish = async (command: string) => {
      void executeAction("build.dotnetCommand", { file: "/p/App/App.csproj", command });
      await act(async () => {});
      await act(async () => {
        fake.resolve(result([], true));
      });
      return notes.at(-1)?.title;
    };
    expect(await finish("clean")).toBe("dotnet clean completed");
    expect(await finish("restore")).toBe("dotnet restore completed");
  });

  it("shows the CMake hammer and builds the selected target through the shared action", async () => {
    setContext("run.cmakeBuild", "cmake:release:hello:build");
    setContext("run.buildTargetName", "hello [Release]");
    render(<BuildTitleItem />);
    const button = screen.getByRole("button", { name: "Build 'hello [Release]'" });
    expect(button).toBeVisible();
    fireEvent.click(button);
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ cmake: "cmake:release:hello:build" });
    await act(async () => {
      fake.resolve(result([], true));
    });
    // Rerun repeats the same CMake target.
    const rerun = rerunBuild();
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ cmake: "cmake:release:hello:build" });
    await act(async () => {
      fake.resolve(result([], true));
      await rerun;
    });
    const explicit = executeAction("build.buildProject", {
      cmake: "cmake:debug:other:build",
      activate: false,
      title: "other: CMake Configure",
    });
    await act(async () => {});
    expect(useBuildRun.getState().title).toBe("other: CMake Configure");
    expect(useBuildRun.getState().message).toBe("Preparing build…");
    expect(useTasks.getState().tasks.find((t) => t.id === BUILD_TASK_ID)).toMatchObject({
      title: "other: CMake Configure",
      message: "Preparing build…",
    });
    expect(fake.calls.at(-1)).toMatchObject({ cmake: "cmake:debug:other:build" });
    await act(async () => {
      fake.resolve(result([], true));
      await explicit;
    });
  });

  it("builds the selected run configuration's module from the toolbar hammer while Cmd+F9 builds the project", async () => {
    setContext("run.buildTarget", "/p/fixtures/java-app");
    setContext("run.buildTargetName", "App");
    setContext("run.selectedKind", "application");
    render(<BuildTitleItem />);
    const button = screen.getByRole("button", { name: "Build 'App'" });
    expect(button).toBeVisible();
    fireEvent.click(button);
    await act(async () => {});
    expect(fake.calls.at(-1)).toEqual({ kind: "build", file: "/p/fixtures/java-app", clear: [] });
    await act(async () => {
      fake.resolve(result([], true));
    });

    // Build Project action keeps project-wide semantics (`file: null`).
    const projectBuild = executeAction("build.buildProject");
    await act(async () => {});
    expect(fake.calls.at(-1)).toEqual({ kind: "build", file: null, clear: [] });
    await act(async () => {
      fake.resolve(result([], true));
      await projectBuild;
    });
  });

  it("falls back to Build Project on the hammer when no module target is selected in a Maven project", async () => {
    setContext("build.maven", true);
    setContext("run.selectedKind", "");
    render(<BuildTitleItem />);
    const button = screen.getByRole("button", { name: "Build Project" });
    expect(button).toBeVisible();
    fireEvent.click(button);
    await act(async () => {});
    expect(fake.calls.at(-1)).toEqual({ kind: "build", file: null, clear: [] });
    await act(async () => {
      fake.resolve(result([], true));
    });
  });

  it("registers the Build menu actions, shortcuts and an on-use bottom tool window", () => {
    for (const id of ["build.buildProject", "build.buildModule", "build.rebuildProject", "build.buildArtifacts"]) {
      expect(getAction(id), id).toBeDefined();
      expect(isActionEnabled(getAction(id)!)).toBe(true);
    }
    expect(getAction("build.compileFile")).toBeDefined();
    expect(isActionEnabled(getAction("build.compileFile")!)).toBe(false);
    expect(bindingsFor("build.buildProject")).toContain("Meta+F9");
    expect(bindingsFor("build.compileFile")).toContain("Meta+Shift+F9");
    expect(bindingsFor("build.buildModule")).toEqual([]);
    const tw = useContributions.getState().toolWindows.get("build");
    expect(tw).toMatchObject({ anchor: "bottom", stripe: "onUse", icon: "toolwindow-build" });
    expect(menuGroupItems("projectView", { paths: ["/p/core"] })).toContainEqual({
      kind: "action",
      action: "build.buildModule",
      arg: "/p/core",
    });
  });

  it("keeps output the channel delivers after the build result (an >8 KiB line is fetched late)", async () => {
    // Tauri sends a channel message over 8 KiB through an async fetch and holds every later message
    // back to keep their order, so the command's result can arrive before the rest of the output.
    const run = startBuild("build");
    await act(async () => {});
    const long = `${"w".repeat(8_307)}`;
    const warning = warn("/p/src/B.java", 2);
    await act(async () => {
      fake.emit!({ kind: "output", text: "short\n", stderr: false });
      fake.resolve(result([warning], true));
      await run;
    });
    expect(useBuildRun.getState().status).toBe("success");
    await act(async () => {
      fake.emit!({ kind: "output", text: `${long}\n`, stderr: false });
      fake.emit!({ kind: "output", text: "stream-done\n", stderr: false });
      fake.emit!({ kind: "message", message: warning });
      fake.emit!({ kind: "progress", message: "late", fraction: null });
      fake.emit!({ kind: "output", text: "\nProcess finished with exit code 0\n", stderr: false });
      await new Promise((r) => setTimeout(r, 30));
    });
    const s = useBuildRun.getState();
    expect(s.lines.map((l) => l.text)).toEqual(["short", long, "stream-done", "", "Process finished with exit code 0"]);
    // The result already carries every message; a late one is not added twice.
    expect(s.messages).toEqual([warning]);
    expect(s.message).toBeNull();

    // A newer build owns the console: the old channel's stragglers are dropped.
    const stale = fake.emit!;
    const second = startBuild("build");
    await act(async () => {});
    await act(async () => {
      stale({ kind: "output", text: "stale\n", stderr: false });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useBuildRun.getState().lines.map((l) => l.text)).not.toContain("stale");
    await act(async () => {
      fake.resolve(result([], true));
      await second;
    });
  });

  it("drops a finished build's late events once a launch build owns the Build window", async () => {
    const run = startBuild("build");
    await act(async () => {});
    const late = fake.emit!;
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    const follower = followLaunchBuild(44 as never, "Build before launch: App");
    follower.onEvent({ kind: "started", system: "maven", title: "launch" });
    await act(async () => {
      late({ kind: "step", command: "stale-step", cwd: "/stale" });
      late({ kind: "output", text: "stale\n", stderr: false });
      await new Promise((r) => setTimeout(r, 30));
    });
    const s = useBuildRun.getState();
    expect(s.lines.map((l) => l.text)).not.toContain("stale");
    expect(s.stepCwd).toBeNull();
    follower.finish("success");
    await act(async () => {
      late({ kind: "output", text: "stale2\n", stderr: false });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useBuildRun.getState().lines.map((l) => l.text)).not.toContain("stale2");
  });

  it("streams a failing build into the tree and console, then notifies and clears next time", async () => {
    const run = startBuild("build");
    await act(async () => {});
    expect(getContext()["build.running"]).toBe(true);
    expect(isActionEnabled(getAction("build.buildProject")!)).toBe(false);
    expect(show).toHaveBeenCalledWith("build", false);
    expect(useTasks.getState().tasks.some((t) => t.id === BUILD_TASK_ID && !t.done)).toBe(true);
    const messages = [err("/p/src/A.java", 11), warn("/p/src/B.java", 2)];
    await act(async () => {
      fake.emit!({ kind: "started", system: "maven", title: "demo" });
      fake.emit!({ kind: "step", command: "mvnw -B test-compile", cwd: "/p" });
      fake.emit!({ kind: "output", text: "[ERROR] /p/src/A.java:[12,5] cannot find symbol\n", stderr: false });
      fake.emit!({ kind: "message", message: messages[0]! });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useBuildRun.getState().lines.map((l) => l.kind)).toEqual(["system", "out"]);
    render(<BuildView />);
    expect(screen.getByText("demo")).toBeInTheDocument();
    expect(screen.getByText("A.java")).toBeInTheDocument();
    await act(async () => {
      fake.resolve(result(messages, false));
      await run;
    });
    expect(useBuildRun.getState().status).toBe("failed");
    expect(screen.getByText("deprecated")).toBeInTheDocument();
    expect(screen.getByText(":12:5")).toBeInTheDocument();
    expect(notes.at(-1)).toMatchObject({ level: "error", title: "Build failed: 1 error, 1 warning" });
    // A failure shows the tool window (unfocused), selects the first error and opens it.
    expect(show).toHaveBeenCalledWith("build", false);
    expect(useBuildRun.getState().selected).toBe(firstError(messages)!.key);
    expect(openFile).toHaveBeenCalledWith(
      "/p/src/A.java",
      expect.objectContaining({ focus: true, selection: { line: 11, col: 4 } }),
    );
    expect(screen.getByRole("document", { name: "Build message" })).toHaveTextContent("cannot find symbol");
    expect(getContext()["build.running"]).toBe(false);

    const second = startBuild("rebuild");
    await act(async () => {});
    expect(fake.calls.at(-1)).toEqual({ kind: "rebuild", file: null, clear: ["/p/src/A.java", "/p/src/B.java"] });
    await act(async () => {
      fake.resolve(result([], true));
      await second;
    });
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Build completed successfully in 3 s" });
    expect(show).toHaveBeenCalledTimes(3);
  });

  it("says how many earlier lines the console line cap discarded", async () => {
    const run = startBuild("build");
    await act(async () => {});
    render(<BuildView />);
    await act(async () => {
      fake.emit!({ kind: "started", system: "maven", title: "demo" });
      fake.emit!({ kind: "output", text: "line\n".repeat(MAX_CONSOLE_LINES + 5_000), stderr: false });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useBuildRun.getState().lines).toHaveLength(MAX_CONSOLE_LINES);
    expect(screen.getByText("5,000 earlier lines were discarded")).toBeInTheDocument();
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });

    // The next build starts with an empty console and no notice.
    const second = startBuild("build");
    await act(async () => {});
    expect(screen.queryByText(/earlier lines were discarded/)).not.toBeInTheDocument();
    await act(async () => {
      fake.resolve(result([], true));
      await second;
    });
  });

  it.each([
    ["build.buildProject", undefined],
    ["build.buildModule", "/p/core/src/A.java"],
    ["build.rebuildProject", undefined],
  ])("opens the Build window without focus when %s starts", async (id, arg) => {
    const run = executeAction(id!, arg);
    await act(async () => {});
    expect(useBuildRun.getState().status).toBe("running");
    expect(show).toHaveBeenCalledExactlyOnceWith("build", false);
    expect(openFile).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("keeps the default build in the background and offers its output on demand", async () => {
    useProject.setState({ settings: null });
    const run = executeAction("build.buildProject");
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    expect(useTasks.getState().tasks.some((t) => t.id === BUILD_TASK_ID && !t.done)).toBe(true);
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(show).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ key: "build-finished", suppressGroupAction: false });
    notes
      .at(-1)
      ?.actions?.find((a) => a.label === "Show Build")
      ?.run();
    expect(show).toHaveBeenCalledExactlyOnceWith("build", true);

    show.mockClear();
    const failed = executeAction("build.buildProject");
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([err("/p/src/A.java", 3)], false));
      await failed;
    });
    expect(show).toHaveBeenCalledExactlyOnceWith("build", false);
  });

  it("keeps before-launch builds hidden until a failure", async () => {
    const run = executeAction("build.buildProject", { activate: false });
    await act(async () => {});
    expect(useBuildRun.getState().status).toBe("running");
    expect(show).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(notes.at(-1)).toMatchObject({ key: "build-finished", suppressGroupAction: true });
    expect(show).not.toHaveBeenCalled();

    const failed = executeAction("build.buildProject", { activate: false });
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    const messages = [err("/p/src/A.java", 11)];
    await act(async () => {
      fake.resolve(result(messages, false));
      await failed;
    });
    expect(show).toHaveBeenCalledExactlyOnceWith("build", false);
    expect(useBuildRun.getState().selected).toBe(firstError(messages)!.key);
    expect(openFile).toHaveBeenCalledWith(
      "/p/src/A.java",
      expect.objectContaining({ focus: true, selection: { line: 11, col: 4 } }),
    );
  });

  it('keeps successful builds hidden when Open Build tool window is "Never"', async () => {
    useProject.setState({
      settings: { build: { openToolWindow: "never", focusToolWindow: "never" } } as never,
    });
    const run = startBuild("build");
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(show).not.toHaveBeenCalled();
  });

  it('opens Build only on failure when Open is "Only on errors"', async () => {
    useProject.setState({
      settings: { build: { openToolWindow: "onError", focusToolWindow: "onError" } } as never,
    });
    const ok = startBuild("build");
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([], true));
      await ok;
    });
    expect(show).not.toHaveBeenCalled();

    const failed = startBuild("build");
    await act(async () => {});
    expect(show).not.toHaveBeenCalled();
    const messages = [err("/p/src/A.java", 3)];
    await act(async () => {
      fake.resolve(result(messages, false));
      await failed;
    });
    expect(show).toHaveBeenCalledExactlyOnceWith("build", true);
  });

  it.each([
    ["build.buildModule", { target: "/p/core", activate: false, wait: true }, "build", "/p/core"],
    ["build.buildArtifacts", { activate: false, wait: true }, "artifacts", null],
  ])("awaits %s only when requested and keeps its successful build hidden", async (id, arg, kind, file) => {
    setContext("build.lastStatus", "success");
    let finished = false;
    const run = executeAction(id, arg).then(() => {
      finished = true;
    });
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ kind, file });
    expect(finished).toBe(false);
    expect(getContext()["build.lastStatus"]).toBeNull();
    expect(show).not.toHaveBeenCalled();
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(finished).toBe(true);
    expect(getContext()["build.lastStatus"]).toBe("success");
    expect(show).not.toHaveBeenCalled();
  });

  it.each([
    ["build.buildModule", "/p/core"],
    ["build.buildModule", undefined],
    ["build.buildArtifacts", undefined],
  ])("keeps ordinary %s calls nonblocking (%s)", async (id, arg) => {
    await executeAction(id, arg);
    expect(useBuildRun.getState().status).toBe("running");
    expect(fake.calls.at(-1)?.file).toBe(arg ?? null);
    await act(async () => {
      fake.resolve(result([], true));
    });
  });

  it("scopes Build Artifacts to the active file's module, or the whole project without one", async () => {
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => "/p/core/src/A.java",
    } as unknown as EditorService);
    await executeAction("build.buildArtifacts", { activate: false });
    expect(fake.calls.at(-1)).toMatchObject({ kind: "artifacts", file: "/p/core/src/A.java" });
    await act(async () => {
      fake.resolve(result([], true));
    });

    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => null,
    } as unknown as EditorService);
    await executeAction("build.buildArtifacts", { activate: false });
    expect(fake.calls.at(-1)).toMatchObject({ kind: "artifacts", file: null });
    await act(async () => {
      fake.resolve(result([], true));
    });
  });

  it("starts a build without a workbench", async () => {
    show.mockImplementation(() => {
      throw new Error("No workbench");
    });
    const run = startBuild("build");
    await act(async () => {});
    expect(fake.calls).toHaveLength(1);
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(useBuildRun.getState().status).toBe("success");
  });

  it("shows a message on single click and navigates on F4", async () => {
    const messages = [err("/p/src/A.java", 11, "first problem"), warn("/p/src/B.java", 2)];
    const run = startBuild("build");
    await act(async () => {});
    await act(async () => {
      fake.resolve(result(messages, true));
      await run;
    });
    render(<BuildView />);
    expect(screen.getByRole("log", { name: "Build output" })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByText("deprecated"));
    expect(openFile).not.toHaveBeenCalled();
    expect(screen.getByRole("document", { name: "Build message" })).toHaveTextContent("deprecated");
    fireEvent.keyDown(screen.getByRole("tree"), { key: "F4" });
    expect(openFile).toHaveBeenCalledWith("/p/src/B.java", expect.objectContaining({ focus: true }));
  });

  it("hides warnings from the tree with Show Warnings off and remembers it", async () => {
    const messages = [err("/p/src/A.java", 11, "first problem"), warn("/p/src/A.java", 3), warn("/p/src/B.java", 2)];
    const run = startBuild("build");
    await act(async () => {});
    await act(async () => {
      fake.resolve(result(messages, false));
      await run;
    });
    render(
      <>
        <BuildHeaderActions />
        <BuildView />
      </>,
    );
    const toggle = screen.getByRole("button", { name: "Show Warnings" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.mouseDown(screen.getAllByText("deprecated").at(-1)!);
    expect(screen.getByRole("document", { name: "Build message" })).toHaveTextContent("deprecated");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("deprecated")).not.toBeInTheDocument();
    expect(screen.queryByText("B.java")).not.toBeInTheDocument();
    expect(screen.getByText("first problem")).toBeInTheDocument();
    // The hidden warning no longer shows its text; the build's console does.
    expect(screen.queryByRole("document", { name: "Build message" })).not.toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Build output" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tree"), { key: "F4" });
    expect(openFile).not.toHaveBeenCalledWith("/p/src/B.java", expect.anything());
    expect(JSON.parse(localStorage.getItem("openidea.build.treeFilters")!)).toEqual({ showWarnings: false });
    // F4 on a file opens its first shown message, not the hidden warning above it.
    fireEvent.mouseDown(screen.getByText("A.java"));
    fireEvent.keyDown(screen.getByRole("tree"), { key: "F4" });
    expect(openFile).toHaveBeenLastCalledWith(
      "/p/src/A.java",
      expect.objectContaining({ selection: { line: 11, col: 4 } }),
    );

    fireEvent.click(toggle);
    expect(screen.getByText("B.java")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("openidea.build.treeFilters")!)).toEqual({ showWarnings: true });
  });

  it("links a Go SDK mismatch to the Go settings page", async () => {
    const message = "go.mod requires Go 1.25.1, but the selected SDK is Go 1.24.0";
    const run = startBuild("build");
    await act(async () => {});
    await act(async () => {
      fake.reject(new IpcError({ kind: "invalidInput", message, data: { type: "tool", tool: "go", missing: false } }));
      await run;
    });
    const settings = vi.fn();
    const off = registerActions([{ id: "file.settings", title: "Settings", run: ({ arg }) => void settings(arg) }]);
    try {
      expect(notes.at(-1)).toMatchObject({ body: message, actions: [{ label: "Go Settings…" }] });
      notes.at(-1)?.actions?.[0]?.run();
      expect(settings).toHaveBeenCalledExactlyOnceWith("languages.go");
    } finally {
      off();
    }
  });

  it("builds the module of the given file and can be stopped", async () => {
    const run = startBuild("build", "/p/core/src/A.java");
    await act(async () => {});
    expect(fake.calls.at(-1)?.file).toBe("/p/core/src/A.java");
    stopBuild();
    expect(fake.cancelled).toHaveLength(1);
    await act(async () => {
      fake.reject(new IpcError({ kind: "cancelled", message: "cancelled" }));
      await run;
    });
    expect(useBuildRun.getState().status).toBe("cancelled");
    expect(notes).toHaveLength(0);
  });

  it.each(["cancelled", "failed", "succeeded"])("ignores a previous project's build that %s", async (outcome) => {
    const previous = startBuild("build", null, false);
    await act(async () => {});
    const oldRequest = useBuildRun.getState().request;
    useProject.setState({ project: { root: "/other", name: "other" } as never });
    expect(fake.cancelled).toEqual([oldRequest]);

    const nextBackend = new FakeBackend();
    setBuildBackend(nextBackend);
    const next = startCompileFile("/other/Main.java", false);
    await act(async () => {});
    const current = useBuildRun.getState();
    expect(current.request).not.toBe(oldRequest);

    fake.emit!({ kind: "output", text: "old output\n", stderr: false });
    if (outcome === "cancelled") fake.reject(new IpcError({ kind: "cancelled", message: "Cancelled" }));
    else if (outcome === "failed") fake.reject(new Error("Old build failed"));
    else fake.resolve(result([], true));
    const previousResult = await previous;
    expect(useBuildRun.getState()).toBe(current);
    expect(previousResult).toBeNull();
    expect(getContext()["build.lastStatus"]).toBeNull();
    expect(getContext()["build.running"]).toBe(true);
    expect(isActionEnabled(getAction("build.stop")!)).toBe(true);
    expect(useTasks.getState().tasks.find((task) => task.id === BUILD_TASK_ID)).toMatchObject({
      title: "Compile File",
      done: false,
    });
    expect(notes).toEqual([]);
    expect(show).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();

    stopBuild();
    expect(nextBackend.cancelled).toEqual([current.request]);
    nextBackend.reject(new IpcError({ kind: "cancelled", message: "Cancelled" }));
    await next;
    expect(useBuildRun.getState().status).toBe("cancelled");
    expect(isActionEnabled(getAction("build.stop")!)).toBe(false);
  });

  describe("steps around a build", () => {
    let steps: BuildStep[];
    let run: (step: BuildStep) => Promise<boolean>;
    let off: () => void;
    beforeEach(() => {
      steps = [];
      run = () => Promise.resolve(true);
      off = registerBuildStepRunner((step) => {
        steps.push(step);
        return run(step);
      });
    });
    afterEach(() => off());
    const finish = (messages: BuildMessage[], success: boolean) =>
      act(async () => fake.resolve(result(messages, success)));

    it("run before the build and after a successful one, before listeners hear of it", async () => {
      const events: string[] = [];
      const offCompleted = onBuildCompleted(() => events.push("completed"));
      let release!: (ok: boolean) => void;
      run = (step) => {
        events.push(step.when);
        step.onProgress("Running 'app [validate]'…");
        return new Promise((resolve) => (release = resolve));
      };
      const build = startBuild("rebuild", null);
      await act(async () => {});
      expect(steps).toMatchObject([{ when: "before", kind: "rebuild", file: null }]);
      expect(fake.calls).toEqual([]);
      await vi.waitFor(() => expect(useBuildRun.getState().message).toBe("Running 'app [validate]'…"));
      await act(async () => release(true));
      expect(fake.calls).toHaveLength(1);
      await finish([], true);
      expect(events).toEqual(["before", "after"]);
      expect(getContext()["build.running"]).toBe(true);
      await act(async () => release(true));
      expect((await build)?.success).toBe(true);
      expect(events).toEqual(["before", "after", "completed"]);
      expect(getContext()["build.lastStatus"]).toBe("success");
      offCompleted();
    });

    it("are not run after a failed build, nor around a CMake target or a compiled file", async () => {
      const build = startBuild("build", "/p/core");
      await act(async () => {});
      await finish([err("/p/A.java", 1)], false);
      await build;
      expect(steps.map((s) => [s.when, s.file])).toEqual([["before", "/p/core"]]);

      steps = [];
      const cmake = startBuild("build", null, true, "cmake:app");
      await act(async () => {});
      await finish([], true);
      await cmake;
      const file = startCompileFile("/p/A.java");
      await act(async () => {});
      await finish([], true);
      await file;
      expect(steps).toEqual([]);
    });

    it("fail the build before it starts, and the next build still clears the old diagnostics", async () => {
      const first = startBuild("build");
      await act(async () => {});
      await finish([err("/p/A.java", 1)], false);
      await first;
      run = () => Promise.reject(new Error("Maven goal 'app [validate]' failed with exit code 1."));
      await act(async () => void (await startBuild("build")));
      expect(fake.calls).toHaveLength(1);
      expect(useBuildRun.getState()).toMatchObject({ status: "failed", files: ["/p/A.java"] });
      expect(notes.at(-1)).toMatchObject({
        title: "Build failed",
        body: "Maven goal 'app [validate]' failed with exit code 1.",
      });
      expect(getContext()["build.lastStatus"]).toBe("failed");

      run = () => Promise.resolve(true);
      const next = startBuild("build");
      await act(async () => {});
      expect(fake.calls.at(-1)?.clear).toEqual(["/p/A.java"]);
      await finish([], true);
      await next;
    });

    it("fail a built project when the step after it fails, keeping its warnings to clear", async () => {
      const completed = vi.fn();
      const offCompleted = onBuildCompleted(completed);
      run = (step) => (step.when === "after" ? Promise.reject(new Error("no")) : Promise.resolve(true));
      const build = startBuild("build");
      await act(async () => {});
      await finish([warn("/p/B.java", 3)], true);
      expect(await build).toBeNull();
      expect(useBuildRun.getState()).toMatchObject({ status: "failed", files: ["/p/B.java"] });
      expect(getContext()["build.lastStatus"]).toBe("failed");
      expect(completed).not.toHaveBeenCalled();
      offCompleted();
    });

    it("hear when the build is stopped, which ends it as cancelled", async () => {
      run = (step) =>
        new Promise((resolve) => step.signal.addEventListener("abort", () => resolve(false), { once: true }));
      const build = startBuild("build");
      await act(async () => {});
      stopBuild();
      await act(async () => void (await build));
      expect(fake.calls).toEqual([]);
      expect(useBuildRun.getState().status).toBe("cancelled");
      expect(getContext()["build.running"]).toBe(false);
      expect(notes).toEqual([]);
    });
  });

  it("drops a previous project's build that was waiting for Save All", async () => {
    let saved!: () => void;
    const saving = new Promise<void>((resolve) => (saved = resolve));
    provideEditorService({
      openFile,
      saveAll: vi.fn().mockReturnValueOnce(saving).mockResolvedValue(undefined),
      activePath: () => null,
    } as unknown as EditorService);
    const previous = startBuild("build", null, false);
    useProject.setState({ project: { root: "/other", name: "other" } as never });
    const next = startCompileFile("/other/Main.java", false);
    await act(async () => {});
    saved();
    await act(async () => {});

    expect(fake.calls).toEqual([{ kind: "compileFile", file: "/other/Main.java", clear: [] }]);
    expect(await previous).toBeNull();
    fake.resolve(result([], true));
    await next;
    expect(useBuildRun.getState().status).toBe("success");
  });

  it("keeps the next build's progress when the finished task's linger expires", async () => {
    vi.useFakeTimers();
    try {
      const previous = startBuild("build", null, false);
      await act(async () => {});
      fake.resolve(result([], true));
      await previous;
      useProject.setState({ project: { root: "/other", name: "other" } as never });
      const next = startBuild("rebuild", null, false);
      await act(async () => {});

      await vi.advanceTimersByTimeAsync(600);
      expect(useTasks.getState().tasks.find((task) => task.id === BUILD_TASK_ID)).toMatchObject({
        title: "Rebuild",
        done: false,
      });
      fake.resolve(result([], true));
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it("compiles one file without its module and reruns it from the tool window", async () => {
    const run = startCompileFile("/p/core/src/A.java");
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ kind: "compileFile", file: "/p/core/src/A.java" });
    expect(useBuildRun.getState().title).toBe("Compile File");
    await act(async () => {
      fake.resolve(result([], true));
      await run;
    });
    expect(useBuildRun.getState().status).toBe("success");
    // Rerun repeats the single-file compilation, not a module build.
    const rerun = rerunBuild();
    await act(async () => {});
    expect(fake.calls.at(-1)).toMatchObject({ kind: "compileFile", file: "/p/core/src/A.java" });
    await act(async () => {
      fake.resolve(result([], true));
      await rerun;
    });
    expect(useBuildRun.getState().status).toBe("success");
  });

  it("runs Compile File for the active Java file", async () => {
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => "/p/core/src/A.java",
    } as unknown as EditorService);
    await executeAction("build.compileFile", { activate: false });
    expect(fake.calls.at(-1)).toMatchObject({ kind: "compileFile", file: "/p/core/src/A.java" });
    await act(async () => {
      fake.resolve(result([], true));
    });
  });

  it("publishes onBuildCompleted only when a build finishes successfully", async () => {
    const events: BuildCompletedEvent[] = [];
    const off = onBuildCompleted((e) => events.push(e));
    try {
      const single = startCompileFile("/p/core/src/A.java", true);
      await act(async () => {});
      fake.resolve(result([], true));
      await single;
      expect(events).toEqual([
        { kind: "compileFile", file: "/p/core/src/A.java", system: "maven", userInitiated: true, outputDirs: [] },
      ]);

      const failed = startCompileFile("/p/core/src/Broken.java", true);
      await act(async () => {});
      fake.resolve(result([err("/p/core/src/Broken.java", 3)], false));
      await failed;
      expect(events).toHaveLength(1);
    } finally {
      off();
    }
  });

  it("gates Recompile to local Java files and offers context menu labels", () => {
    const compileFile = getAction("build.compileFile")!;
    let currentPath: string | null = "/p/core/src/A.java";
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => currentPath,
    } as unknown as EditorService);
    expect(isActionEnabled(compileFile)).toBe(true);

    for (const nonTarget of [
      "/p/core/pom.xml",
      "jdt://contents/rt.jar/java/lang/String.class",
      "untitled:Untitled-1.java",
      null,
    ]) {
      currentPath = nonTarget;
      expect(isActionEnabled(compileFile), String(nonTarget)).toBe(false);
    }
    expect(isActionEnabled(compileFile, getContext(), "/p/core/src/Explicit.java")).toBe(true);

    for (const menu of ["editor", "editorTab", "projectView"] as const) {
      expect(menuGroupItems(menu, { paths: ["/p/core/src/A.java"] })).toContainEqual({
        kind: "action",
        action: "build.compileFile",
        arg: "/p/core/src/A.java",
        label: "Recompile 'A.java'",
      });
      expect(
        menuGroupItems(menu, { paths: ["jdt://contents/rt.jar/java/lang/String.java"] }).some(
          (i) => i.kind === "action" && i.action === "build.compileFile",
        ),
      ).toBe(false);
    }
  });

  it("dispatches Shift+Cmd+F9 to Recompile for the active Java file only", async () => {
    let currentPath: string | null = "/p/core/src/OnlyThis.java";
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => currentPath,
    } as unknown as EditorService);
    const uninstall = installKeyboardDispatcher(window);
    try {
      fireEvent.keyDown(window, { code: "F9", key: "F9", metaKey: true, shiftKey: true });
      await act(async () => {});
      expect(fake.calls).toEqual([{ kind: "compileFile", file: "/p/core/src/OnlyThis.java", clear: [] }]);
      expect(isActionEnabled(getAction("build.compileFile")!)).toBe(false);
      await act(async () => {
        fake.resolve(result([], true));
      });

      currentPath = "/p/core/pom.xml";
      fireEvent.keyDown(window, { code: "F9", key: "F9", metaKey: true, shiftKey: true });
      await act(async () => {});
      expect(fake.calls).toHaveLength(1);
    } finally {
      uninstall();
    }
  });

  it("streams single-file compile errors to BuildView and opens the first error", async () => {
    const run = startCompileFile("/p/core/src/Broken.java");
    await act(async () => {});
    const messages = [err("/p/core/src/Broken.java", 7, "cannot find symbol")];
    await act(async () => {
      fake.emit!({ kind: "started", system: "javac", title: "Compile Broken.java" });
      fake.emit!({ kind: "step", command: "javac -encoding UTF-8 Broken.java", cwd: "/p/core" });
      fake.emit!({ kind: "output", text: "/p/core/src/Broken.java:8: error: cannot find symbol\n", stderr: true });
      fake.emit!({ kind: "message", message: messages[0]! });
      await new Promise((r) => setTimeout(r, 30));
    });
    render(<BuildView />);
    expect(screen.getByText("Compile Broken.java")).toBeInTheDocument();
    await act(async () => {
      fake.resolve({ ...result(messages, false), system: "javac", title: "Compile Broken.java" });
      await run;
    });
    expect(useBuildRun.getState().status).toBe("failed");
    expect(useBuildRun.getState().selected).toBe(firstError(messages)!.key);
    expect(show).toHaveBeenCalledWith("build", false);
    expect(openFile).toHaveBeenCalledWith(
      "/p/core/src/Broken.java",
      expect.objectContaining({ focus: true, selection: { line: 7, col: 4 } }),
    );
    expect(screen.getByRole("document", { name: "Build message" })).toHaveTextContent("cannot find symbol");
  });

  it("follows a launch's build: status bar progress, its commands in the console, its output in Build", async () => {
    vi.useFakeTimers();
    try {
      const report = vi.fn();
      const follower = followLaunchBuild(42 as never, "Build before launch: App", report);
      follower.onEvent({ kind: "progress", message: "Resolving the module", fraction: null });
      expect(useTasks.getState().tasks.find((t) => t.id === "launch-build:42")).toMatchObject({
        title: "Build before launch: App",
        message: "Resolving the module",
      });
      follower.onEvent({ kind: "started", system: "maven", title: "demo: build module 'app'" });
      follower.onEvent({ kind: "step", command: "mvn -pl app -am compile", cwd: "/p" });
      follower.onEvent({ kind: "output", text: "[INFO] Building app 1 [2/2]\n", stderr: false });
      follower.onEvent({ kind: "progress", message: "Building app", fraction: 0.5 });
      follower.onEvent({ kind: "message", message: err("/p/app/A.java", 3) });
      vi.advanceTimersByTime(20);
      expect(report).toHaveBeenCalledWith("mvn -pl app -am compile\n", "system");
      expect(useTasks.getState().tasks.find((t) => t.id === "launch-build:42")).toMatchObject({
        message: "Building app",
        fraction: 0.5,
      });
      expect(useBuildRun.getState()).toMatchObject({
        request: 42,
        status: "running",
        title: "demo: build module 'app'",
      });
      expect(useBuildRun.getState().lines.map((l) => l.text)).toEqual([
        "mvn -pl app -am compile",
        "[INFO] Building app 1 [2/2]",
      ]);
      // A launch build stays out of sight at start, as Build before launch does.
      expect(show).not.toHaveBeenCalled();
      // Cancel in the status bar cancels the launch's request.
      useTasks.getState().tasks.find((t) => t.id === "launch-build:42")!.cancel!();
      expect(fake.cancelled).toEqual([42]);
      follower.finish("failed");
      expect(useBuildRun.getState()).toMatchObject({ request: null, status: "failed" });
      expect(getContext()["build.running"]).toBe(false);
      expect(show).toHaveBeenCalledWith("build", false);
      expect(openFile).toHaveBeenCalledWith("/p/app/A.java", expect.objectContaining({ focus: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the Build window to a build that is already running", async () => {
    void startBuild("build");
    await act(async () => {});
    const running = useBuildRun.getState().request;
    const follower = followLaunchBuild(43 as never, "Build before launch: App");
    follower.onEvent({ kind: "started", system: "maven", title: "launch" });
    follower.onEvent({ kind: "output", text: "launch output\n", stderr: false });
    follower.finish("success");
    expect(useBuildRun.getState().request).toBe(running);
    expect(useBuildRun.getState().lines.some((l) => l.text === "launch output")).toBe(false);
    await act(async () => {
      fake.resolve(result([], true));
    });
  });
});
