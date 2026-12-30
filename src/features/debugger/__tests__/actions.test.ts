import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const ipc = vi.hoisted(() => {
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ok,
    runStop: vi.fn(() => ok(null)),
    runList: vi.fn(async () => []),
    runConfigs: vi.fn(() => ok([])),
    debugStep: vi.fn(() => ok(null)),
    debugStepInstruction: vi.fn(() => ok(null)),
    debugResume: vi.fn(() => ok(null)),
    debugForceStepOver: vi.fn(() => ok(null)),
    debugRunTo: vi.fn(() => ok(null)),
    debugStepInTargets: vi.fn(() => ok([] as Array<{ id: number; label: string }>)),
    debugStepInTarget: vi.fn(() => ok(null)),
    debugRestartFrame: vi.fn(() => ok(null)),
    debugSetNextStatement: vi.fn(() => ok(null)),
    debugCocosProcesses: vi.fn(() => ok([])),
    debugCocosGameView: vi.fn(() => ok({ state: "notRunning", editorPath: null, target: null })),
    debugAttachableProcesses: vi.fn(() =>
      ok([
        { pid: 9, name: "node", commandLine: "node a.js", kind: "node", adapter: "js-debug", host: null, port: null },
      ]),
    ),
    debugStackTrace: vi.fn(() => ok([])),
    debugThreads: vi.fn(() => ok([])),
    debugJvmMemoryClasses: vi.fn(() => ok({ status: "unavailable", reason: { kind: "programExited" } })),
    debugJvmMemoryInstances: vi.fn(() => ok({ status: "ready", generation: 1, instances: [], truncated: false })),
    debugJvmMemoryFields: vi.fn(() => ok({ status: "ready", fields: [] })),
    debugJvmMemoryReferrers: vi.fn(() => ok({ status: "ready", referrers: [], truncated: false })),
    lspWorkspaceSymbols: vi.fn(() =>
      ok([
        {
          name: "Order",
          kind: "class",
          container: "com.x",
          location: { path: "/p/com/x/Order.java", range: { start: { line: 2, col: 13 }, end: { line: 2, col: 18 } } },
        },
      ]),
    ),
    debugScopes: vi.fn(() => ok([])),
    debugReadMemory: vi.fn((_s: number, reference: string, offset: number, count: number) =>
      ok({ address: reference, data: Array<number>(count).fill(offset & 0xff), unreadableBytes: 0 }),
    ),
    debugStart: vi.fn((_launch: { extraJson: string | null }) => ok(42)),
    debugStop: vi.fn((_session: number) => ok(null)),
    fsReadDir: vi.fn(() => ok([])),
    javaDebugAdapter: vi.fn(() => ok("java-analyzer")),
    debugSetBreakpoints: vi.fn(() => ok([])),
    debugBreakpointStates: vi.fn(() => ok([])),
    sdkPhpEffective: vi.fn(() => ok<string | null>("/opt/php81/bin/php")),
    sdkLocateTools: vi.fn((_names: string[], _near: string | null) =>
      ok({ tools: [{ name: "php", path: "/usr/bin/php" }], compileDir: "/tmp" }),
    ),
    sdkPhpXdebug: vi.fn((php: string, _cwd: string | null) =>
      ok({ php, phpVersion: "8.1.33", xdebug: null as string | null }),
    ),
  };
});

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const { ok: _ok, ...cmds } = ipc;
  return { ...real, commands: { ...real.commands, ...cmds } };
});

const saveAll = vi.hoisted(() => vi.fn(async () => undefined));
const editor = vi.hoisted(() => ({
  current: null as null | { ctx: { path: string; language: string }; view: { state: unknown } },
}));
vi.mock("@/editor/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/editor/api")>();
  return { ...real, activeEditor: () => editor.current };
});

const opened = vi.hoisted(
  () => [] as Array<{ path: string; focus: boolean | undefined; scroll?: "center" | "visible" | undefined }>,
);
vi.mock("@/workbench/contributions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    maybeEditorService: () => ({
      openFile: async (path: string, o?: { focus?: boolean; scroll?: "center" | "visible" }) =>
        void opened.push({ path, focus: o?.focus, ...(o?.scroll ? { scroll: o.scroll } : {}) }),
      saveAll,
    }),
  };
});

import {
  executeAction,
  executeActionOrThrow,
  getAction,
  isActionEnabled,
  isActionVisible,
  registerActions,
} from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import type { DebugCapabilities, ProjectInfo, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { cocos } from "@/test/cocos";
import creatorDebug from "../../../../crates/ide-dap/src/cocos_debug.json";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { clearNotifications, notify as showNotification } from "@/workbench/notificationStore";
import { registerDebugActions } from "../actions";
import { breakpointsOf, loadBreakpoints, toggleBreakpoint, updateBreakpoint } from "../breakpoints/store";
import {
  addFieldWatchpoint,
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  removeAllSpecial,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import {
  handleDebugEvent,
  publishContext,
  selectFrame,
  updateExecutionPoint,
  useExecutionPoint,
  useDebug,
  type DebugSession,
} from "../state";
import { useJsProfile, watchProfiledSessions } from "../js/profile";
import { focusDebugView, blurDebugView } from "../ui/focusedView";
import { useOverlays } from "../ui/popoverStore";
import { forgetMemory, selectMemoryClass } from "../memory/memoryState";
import { forgetInstances, setInstancesLead, showInstances, useInstances } from "../memory/instancesState";
import { InstancesPane } from "../memory/InstancesPane";
import { forgetMemoryView, useMemoryView } from "../memoryView/memoryViewState";
import { useDisassembly } from "../disassembly/disassemblyState";

const caps = (p: Partial<DebugCapabilities> = {}): DebugCapabilities => ({
  restartFrame: false,
  stepInTargets: false,
  functionBreakpoints: false,
  dataBreakpoints: false,
  hotCodeReplace: false,
  setValue: true,
  conditionalBreakpoints: true,
  hitConditionalBreakpoints: true,
  logPoints: true,
  jvmMemory: false,
  jvmInstances: false,
  jvmHeap: false,
  jsPage: false,
  liveEvaluate: false,
  streamTrace: false,
  readMemory: false,
  disassemble: false,
  instructionStepping: false,
  ...p,
});

function paused(p: Partial<DebugSession> = {}) {
  const s: DebugSession = {
    id: 3,
    name: "app",
    adapter: "debugpy",
    parent: null,
    launch: null,
    process: null,
    status: "paused",
    stoppedThread: 1,
    stopReason: "breakpoint",
    stopDescription: null,
    threads: [{ id: 1, name: "main" }],
    selectedThread: 1,
    frames: [
      { id: 70, name: "parse", path: "/p/app.py", line: 2, column: 4, presentationHint: null },
      { id: 71, name: "run", path: "/p/app.py", line: 9, column: 0, presentationHint: null },
    ],
    selectedFrame: 71,
    hits: 1,
    stops: 0,
    exitCode: null,
    caps: caps(),
    ...p,
  };
  useDebug.setState({ sessions: { 3: s }, active: 3 });
  publishContext();
  updateExecutionPoint();
}

function caret(path: string, language: string, doc: string, line: number) {
  const state = EditorState.create({ doc });
  const pos = state.doc.line(line + 1).from;
  editor.current = {
    ctx: { path, language },
    view: { state: EditorState.create({ doc, selection: { anchor: pos } }) },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

let dispose: () => void;
beforeAll(() => {
  dispose = registerDebugActions();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
afterAll(() => {
  dispose();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});
beforeEach(() => {
  vi.clearAllMocks();
  opened.length = 0;
  localStorage.clear();
  loadBreakpoints("/p");
  loadSpecialBreakpoints("/p");
  removeAllSpecial();
  useOverlays.setState({ smartStep: null, attach: null });
});

describe("debugger actions (IDEA parity)", () => {
  it("uses Run's filtered chooser for Debug without an explicit configuration", async () => {
    const previous = useProject.getState();
    const choose = vi.fn();
    const off = registerActions([{ id: "run.chooseDebugConfig", title: "Debug…", run: choose }]);
    useProject.setState({
      project: { root: "/p" } as never,
      settings: { run: { autoDetectConfigurations: false } } as never,
    });
    try {
      await executeActionOrThrow("debug.startConfig");
      expect(choose).toHaveBeenCalledOnce();
      expect(ipc.runConfigs).not.toHaveBeenCalled();
    } finally {
      off();
      useProject.setState(previous);
    }
  });

  it("registers stable ids with IDEA's macOS shortcuts", () => {
    const expected: Record<string, string[] | undefined> = {
      "debug.attachToProcess": ["Alt+Shift+F5"],
      "debug.toggleTemporaryBreakpoint": ["Meta+Alt+Shift+F8"],
      "debug.forceStepOver": ["Alt+Shift+F8"],
      "debug.forceStepInto": ["Alt+Shift+F7"],
      "debug.smartStepInto": ["Shift+F7"],
      "debug.forceRunToCursor": ["Meta+Alt+F9"],
      "debug.showExecutionPoint": ["Alt+F10"],
      "debug.setValue": ["F2"],
      "debug.moveWatchUp": ["Alt+Shift+Up"],
      "debug.moveWatchDown": ["Alt+Shift+Down"],
      "debug.jumpToTypeSource": ["Shift+F4"],
      "debug.jumpToSource": ["F4", "Meta+Down"],
      "debug.resetFrame": undefined,
      "debug.setNextStatement": undefined,
      "debug.memory.refresh": undefined,
      "debug.memory.showInstances": undefined,
      "debug.memory.jumpToSource": undefined,
      "debug.memory.showReferrers": undefined,
      "debug.memory.closeInstances": undefined,
      "debug.viewMemory": undefined,
      "debug.showDisassembly": undefined,
      "debug.stepOverInstruction": undefined,
      "debug.stepIntoInstruction": undefined,
      "debug.toggleMethodBreakpoint": undefined,
      "debug.toggleFieldWatchpoint": undefined,
      "debug.traceStreamChain": undefined,
      "debug.streamTrace.stopRecording": undefined,
      "debug.streamTrace.abort": undefined,
    };
    for (const [id, keys] of Object.entries(expected)) {
      expect(getAction(id), id).toBeTruthy();
      expect(intellijMacos[id], id).toEqual(keys);
    }
    // F2 / F4 only act inside the debugger views, so the editor keeps its own.
    expect(getAction("debug.setValue")!.keyWhen).toBe("debugVariablesFocus");
    expect(getAction("debug.moveWatchUp")!.keyWhen).toBe("debugVariablesFocus");
    expect(getAction("debug.moveWatchDown")!.keyWhen).toBe("debugVariablesFocus");
    expect(getAction("debug.jumpToTypeSource")!.keyWhen).toBe("debugVariablesFocus");
    expect(getAction("debug.jumpToSource")!.keyWhen).toBe("debugFramesFocus || debugVariablesFocus");
  });

  it.each([
    ["debug.resume", "debugResume"],
    ["debug.stepOver", "debugStep"],
    ["debug.stepInto", "debugStep"],
    ["debug.stepOut", "debugStep"],
    ["debug.forceStepOver", "debugForceStepOver"],
    ["debug.forceStepInto", "debugStep"],
    ["debug.smartStepInto", "debugStep"],
    ["debug.runToCursor", "debugRunTo"],
    ["debug.forceRunToCursor", "debugRunTo"],
    ["debug.resetFrame", "debugRestartFrame"],
    ["debug.setNextStatement", "debugSetNextStatement"],
  ] as const)("%s clears the old execution point before its request", async (id, command) => {
    paused({ selectedFrame: 70, caps: caps({ restartFrame: true, gotoTargets: true }) });
    caret("/p/app.py", "python", "a\nb\nc", 2);
    const request = ipc[command].mockImplementationOnce(() => {
      expect(useExecutionPoint.getState().path).toBeNull();
      expect(useDebug.getState().sessions[3]?.status).toBe("running");
      return ipc.ok(null);
    });
    await executeAction(id);
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps js-debug's thread zero for stack requests, stepping and resuming a Creator page", async () => {
    paused({ adapter: "js-debug", status: "running", selectedThread: null, stoppedThread: null });
    handleDebugEvent(4, { kind: "started", name: "Creator page", adapter: "js-debug", parent: 3 });
    const stopped = {
      kind: "stopped",
      threadId: 0,
      reason: "breakpoint",
      description: null,
      allThreadsStopped: true,
    } as const;
    handleDebugEvent(4, stopped);
    expect(ipc.debugStackTrace).toHaveBeenCalledWith(4, 0);
    expect(useDebug.getState().sessions[4]).toMatchObject({ selectedThread: 0, stoppedThread: 0 });
    await executeAction("debug.stepOver");
    expect(ipc.debugStep).toHaveBeenCalledWith(4, 0, "over");
    handleDebugEvent(4, { ...stopped, reason: "step" });
    await executeAction("debug.resume");
    expect(ipc.debugResume).toHaveBeenCalledWith(4, 0);
  });

  it("Force Step Over / Force Step Into / Force Run to Cursor", async () => {
    paused();
    caret("/p/app.py", "python", "a\nb\nc\nd", 2);
    await executeAction("debug.forceStepOver");
    expect(ipc.debugForceStepOver).toHaveBeenCalledWith(3, 1);
    paused();
    await executeAction("debug.forceStepInto");
    expect(ipc.debugStep).toHaveBeenCalledWith(3, 1, "into");
    paused();
    await executeAction("debug.forceRunToCursor");
    expect(ipc.debugRunTo).toHaveBeenCalledWith(3, 1, "/p/app.py", 2, true);
    paused();
    await executeAction("debug.runToCursor");
    expect(ipc.debugRunTo).toHaveBeenLastCalledWith(3, 1, "/p/app.py", 2, false);
  });

  it("Smart Step Into: chooser for several calls, direct step for one, Step Into without support", async () => {
    paused({ caps: caps({ stepInTargets: true }) });
    ipc.debugStepInTargets.mockReturnValueOnce(
      ipc.ok([
        { id: 1, label: "str(i)" },
        { id: 2, label: "parse(str(i))" },
      ]),
    );
    await executeAction("debug.smartStepInto");
    await settle();
    expect(ipc.debugStepInTargets).toHaveBeenCalledWith(3, 71);
    expect(useOverlays.getState().smartStep?.targets.map((t) => t.label)).toEqual(["str(i)", "parse(str(i))"]);

    paused({ caps: caps({ stepInTargets: true }) });
    ipc.debugStepInTargets.mockReturnValueOnce(ipc.ok([{ id: 5, label: "parse()" }]));
    await executeAction("debug.smartStepInto");
    await settle();
    expect(ipc.debugStepInTarget).toHaveBeenCalledWith(3, 1, 5);

    paused({ caps: caps({ stepInTargets: false }) });
    await executeAction("debug.smartStepInto");
    await settle();
    expect(ipc.debugStep).toHaveBeenCalledWith(3, 1, "into");
  });

  it("Reset Frame restarts the selected frame when the adapter can", async () => {
    paused({ caps: caps({ restartFrame: false }) });
    await executeAction("debug.resetFrame");
    expect(ipc.debugRestartFrame).not.toHaveBeenCalled();
    paused({ caps: caps({ restartFrame: true }) });
    await executeAction("debug.resetFrame");
    expect(ipc.debugRestartFrame).toHaveBeenCalledWith(3, 71);
  });

  it("Refresh Memory View reads the class table of a session that supports it", async () => {
    const result = { status: "unavailable", reason: { kind: "programExited" } };
    ipc.debugJvmMemoryClasses.mockReturnValue(ipc.ok(result) as never);
    paused({ caps: caps({ jvmMemory: false }) });
    await executeAction("debug.memory.refresh");
    expect(ipc.debugJvmMemoryClasses).not.toHaveBeenCalled();
    paused({ caps: caps({ jvmMemory: true }) });
    await executeAction("debug.memory.refresh");
    await settle();
    expect(ipc.debugJvmMemoryClasses).toHaveBeenCalledWith(3);
  });

  it("Show Instances lists the selected Memory row of a paused session that can list instances", async () => {
    expect(getAction("debug.memory.showInstances")!.when).toBe("debugSessionPaused");
    selectMemoryClass(3, "com.x.Order");
    paused({ caps: caps({ jvmMemory: true, jvmInstances: false }) });
    await executeAction("debug.memory.showInstances");
    expect(ipc.debugJvmMemoryInstances).not.toHaveBeenCalled();
    paused({ caps: caps({ jvmMemory: true, jvmInstances: true }) });
    await executeAction("debug.memory.showInstances");
    expect(ipc.debugJvmMemoryInstances).toHaveBeenCalledWith(3, "com.x.Order", 1000);
    await executeAction("debug.memory.showInstances", "com.x.Line");
    expect(ipc.debugJvmMemoryInstances).toHaveBeenLastCalledWith(3, "com.x.Line", 1000);
    forgetInstances(3);
    forgetMemory(3);
  });

  it("Show Referrers runs for the lead row of the open instances list", async () => {
    paused({ caps: caps({ jvmMemory: true, jvmInstances: true }) });
    await executeAction("debug.memory.showReferrers");
    expect(ipc.debugJvmMemoryReferrers).not.toHaveBeenCalled();
    ipc.debugJvmMemoryInstances.mockReturnValueOnce(
      ipc.ok({
        status: "ready",
        generation: 4,
        instances: [{ kind: "object", id: 9, typeName: "com.x.Order" }],
        truncated: false,
      }) as never,
    );
    await showInstances(3, "com.x.Order");
    // No lead row yet.
    await executeAction("debug.memory.showReferrers");
    expect(ipc.debugJvmMemoryReferrers).not.toHaveBeenCalled();
    setInstancesLead(3, { key: "#0", ref: { generation: 4, id: 9 } });
    await executeAction("debug.memory.showReferrers");
    await settle();
    expect(ipc.debugJvmMemoryReferrers).toHaveBeenCalledWith(3, { generation: 4, id: 9 }, 50);
    expect(useInstances.getState().bySession[3]!.expanded).toEqual(["#0", "#0/referrers"]);
    // Objects from before the last stop cannot be read.
    ipc.debugJvmMemoryReferrers.mockClear();
    paused({ stops: 1, caps: caps({ jvmMemory: true, jvmInstances: true }) });
    await executeAction("debug.memory.showReferrers");
    expect(ipc.debugJvmMemoryReferrers).not.toHaveBeenCalled();
    forgetInstances(3);
  });

  it("Close Instances closes the open instances list", async () => {
    paused({ caps: caps({ jvmMemory: true, jvmInstances: true }) });
    await executeAction("debug.memory.closeInstances");
    await showInstances(3, "com.x.Order");
    expect(useInstances.getState().bySession[3]).toBeTruthy();
    await executeAction("debug.memory.closeInstances");
    expect(useInstances.getState().bySession[3]).toBeUndefined();
  });

  it("closes the instances pane of a session that has ended, from its button or the action", async () => {
    const jvm = caps({ jvmMemory: true, jvmInstances: true });
    ipc.debugJvmMemoryInstances.mockReturnValueOnce(
      ipc.ok({
        status: "ready",
        generation: 1,
        instances: [{ kind: "object", id: 9, typeName: "com.x.Order" }],
        truncated: false,
      }) as never,
    );
    paused({ caps: jvm });
    await showInstances(3, "com.x.Order");
    paused({ status: "terminated", caps: jvm });
    const session = useDebug.getState().sessions[3]!;
    render(createElement(InstancesPane, { session }));
    // Reading objects needs a paused program: both instance actions are off, the row button too.
    setInstancesLead(3, { key: "#0", ref: { generation: 1, id: 9 } });
    expect(await executeAction("debug.memory.showReferrers")).toBe(false);
    expect(await executeAction("debug.memory.showInstances", "com.x.Order")).toBe(false);
    expect(ipc.debugJvmMemoryReferrers).not.toHaveBeenCalled();
    expect(ipc.debugJvmMemoryInstances).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Show Referrers" }).hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Close Instances" }));
    await settle();
    expect(useInstances.getState().bySession[3]).toBeUndefined();
    expect(screen.queryByRole("tree")).toBeNull();

    await showInstances(3, "com.x.Order");
    expect(await executeAction("debug.memory.closeInstances")).toBe(true);
    expect(useInstances.getState().bySession[3]).toBeUndefined();
    cleanup();
  });

  it("Jump to Source opens the class of the open instances list", async () => {
    paused({ caps: caps({ jvmMemory: true, jvmInstances: true }) });
    setContext("projectOpen", true);
    await showInstances(3, "com.x.Order$Line");
    await executeAction("debug.memory.jumpToSource");
    await settle();
    expect(ipc.lspWorkspaceSymbols).toHaveBeenCalledWith(expect.anything(), "Order");
    expect(opened.at(-1)?.path).toBe("/p/com/x/Order.java");
    clearContext("projectOpen");
    forgetInstances(3);
  });

  it("Jump to Source still opens the class once the session has ended", async () => {
    paused({ caps: caps({ jvmMemory: true, jvmInstances: true }) });
    await showInstances(3, "com.x.Order$Line");
    paused({ status: "terminated", caps: caps({ jvmMemory: true, jvmInstances: true }) });
    setContext("projectOpen", true);
    expect(await executeAction("debug.memory.jumpToSource")).toBe(true);
    await settle();
    expect(opened.at(-1)?.path).toBe("/p/com/x/Order.java");
    clearContext("projectOpen");
    forgetInstances(3);
  });

  it("offers Refresh Memory View only for a live session of a JVM", () => {
    const refresh = getAction("debug.memory.refresh")!;
    expect(refresh.when).toBe("debugHasJvmMemory");
    paused({ adapter: "debugpy", caps: caps({ jvmMemory: false }) });
    expect(isActionEnabled(refresh)).toBe(false);
    paused({ caps: caps({ jvmMemory: true }) });
    expect(isActionEnabled(refresh)).toBe(true);
    paused({ status: "terminated", caps: caps({ jvmMemory: true }) });
    expect(isActionEnabled(refresh)).toBe(false);
  });

  it("offers Start CPU Profile for a live page, and Stop only while the page is recorded", () => {
    const unwatch = watchProfiledSessions();
    const start = getAction("debug.startPageProfile")!;
    const stop = getAction("debug.stopPageProfile")!;
    const enabled = () => [isActionEnabled(start), isActionEnabled(stop)];
    paused({ caps: caps({ jsPage: false }) });
    expect(enabled()).toEqual([false, false]);
    paused({ status: "running", caps: caps({ jsPage: true }) });
    expect(enabled()).toEqual([true, false]);
    useJsProfile.setState({ recording: { 3: true } });
    expect(enabled()).toEqual([false, true]);
    paused({ status: "terminated", caps: caps({ jsPage: true }) });
    expect(enabled()).toEqual([false, false]);
    unwatch();
  });

  it("Show Execution Point reveals the top frame with focus", async () => {
    paused();
    await executeAction("debug.showExecutionPoint");
    await settle();
    expect(useDebug.getState().sessions[3]!.selectedFrame).toBe(70);
    // Like a step: the execution line stays where it is when it is already on screen.
    expect(opened.at(-1)).toEqual({ path: "/p/app.py", focus: true, scroll: "visible" });
  });

  it("scrolls only when needed to the top frame, and centres any other frame", () => {
    paused();
    selectFrame(3, 70);
    expect(opened.at(-1)).toEqual({ path: "/p/app.py", focus: false, scroll: "visible" });
    selectFrame(3, 71);
    expect(opened.at(-1)).toEqual({ path: "/p/app.py", focus: false, scroll: "center" });
  });

  it("Jump to Source and Set Value go to the focused debugger view", async () => {
    paused();
    const setValue = vi.fn();
    const jump = vi.fn();
    focusDebugView({ view: "variables", setValue, jumpToSource: jump });
    await executeAction("debug.setValue");
    await executeAction("debug.jumpToSource");
    expect(setValue).toHaveBeenCalledOnce();
    expect(jump).toHaveBeenCalledOnce();
    blurDebugView("variables");
    // No view focused: the selected frame's source.
    await executeAction("debug.jumpToSource");
    await settle();
    expect(opened.at(-1)).toEqual({ path: "/p/app.py", focus: true, scroll: "center" });
  });

  it("puts no new breakpoint on a blank line", async () => {
    for (const action of ["debug.toggleBreakpoint", "debug.toggleTemporaryBreakpoint"]) {
      for (const line of [1, 2]) {
        caret("/p/a.py", "python", "x = 1\n\n   \ny = 2", line);
        // oxlint-disable-next-line no-await-in-loop -- caret setup and the breakpoint assertion share editor/breakpoint state, so each action must run before the next caret change
        await executeAction(action);
      }
      expect(breakpointsOf("/p/a.py"), action).toHaveLength(0);
    }
    // One placed before the line went blank can still be toggled off.
    toggleBreakpoint("/p/a.py", 1);
    caret("/p/a.py", "python", "x = 1\n\n   \ny = 2", 1);
    await executeAction("debug.toggleBreakpoint");
    expect(breakpointsOf("/p/a.py")).toHaveLength(0);
  });

  it("toggles temporary, method and field breakpoints at the caret", async () => {
    caret("/p/a.py", "python", "x = 1\ndef run():\n  pass", 0);
    await executeAction("debug.toggleTemporaryBreakpoint");
    expect(breakpointsOf("/p/a.py")[0]).toMatchObject({ line: 0, temporary: true });

    caret("/p/a.py", "python", "x = 1\ndef run():\n  pass", 1);
    await executeAction("debug.toggleMethodBreakpoint");
    expect(useSpecialBreakpoints.getState().methods).toMatchObject([{ name: "run", path: "/p/a.py", line: 1 }]);
    await executeAction("debug.toggleMethodBreakpoint");
    expect(useSpecialBreakpoints.getState().methods).toEqual([]);

    const java = "package a;\nclass A {\n  private int count;\n}";
    caret("/p/A.java", "java", java, 2);
    await executeAction("debug.toggleFieldWatchpoint");
    expect(useSpecialBreakpoints.getState().fields).toMatchObject([{ dataId: "a.A#count", accessType: "write" }]);
    // ⌘F8 on a Java declaration toggles the watchpoint off again.
    await executeAction("debug.toggleBreakpoint");
    expect(useSpecialBreakpoints.getState().fields).toEqual([]);
  });

  it("Remove All Breakpoints In The Current File removes only the active file's breakpoints", async () => {
    toggleBreakpoint("/p/a.py", 0);
    toggleBreakpoint("/p/a.py", 2);
    toggleBreakpoint("/p/b.py", 0);
    addMethodBreakpoint("run", { path: "/p/a.py", line: 1 });
    addMethodBreakpoint("main");
    addFieldWatchpoint({ dataId: "a.A#count", label: "count" }, { path: "/p/A.java", line: 2 });
    caret("/p/a.py", "python", "x = 1\ndef run():\n  pass", 2);

    await executeAction("debug.removeAllBreakpointsInFile");
    expect(breakpointsOf("/p/a.py")).toEqual([]);
    expect(breakpointsOf("/p/b.py")).toHaveLength(1);
    expect(useSpecialBreakpoints.getState().methods.map((m) => m.name)).toEqual(["main"]);
    expect(useSpecialBreakpoints.getState().fields).toHaveLength(1);

    // A watchpoint is removed with its file too; without an editor there is no file, so nothing goes.
    caret("/p/A.java", "java", "package a;\nclass A {\n  private int count;\n}", 0);
    await executeAction("debug.removeAllBreakpointsInFile");
    expect(useSpecialBreakpoints.getState().fields).toEqual([]);
    editor.current = null;
    await executeAction("debug.removeAllBreakpointsInFile");
    expect(breakpointsOf("/p/b.py")).toHaveLength(1);
    expect(useSpecialBreakpoints.getState().methods).toHaveLength(1);
  });

  it("Toggle Breakpoint Enabled flips each breakpoint on the caret and selection lines", async () => {
    const doc = "x = 1\ndef run():\n  pass\ny = 2\nz = 3\nw = 4";
    for (const line of [0, 2, 3, 5]) toggleBreakpoint("/p/a.py", line);
    toggleBreakpoint("/p/b.py", 2);
    const first = breakpointsOf("/p/a.py")[0]!;
    updateBreakpoint("/p/a.py", breakpointsOf("/p/a.py")[1]!.id, { enabled: false });
    addMethodBreakpoint("run", { path: "/p/a.py", line: 1 });
    addMethodBreakpoint("main");
    // A selection over lines 1–2 and a second caret on line 5; lines 0 and 3 are outside.
    const state = EditorState.create({
      doc,
      selection: EditorSelection.create([EditorSelection.range(8, 19), EditorSelection.cursor(doc.length)]),
      extensions: EditorState.allowMultipleSelections.of(true),
    });
    editor.current = { ctx: { path: "/p/a.py", language: "python" }, view: { state } };
    const action = getAction("debug.toggleBreakpointEnabled")!;
    expect(isActionEnabled(action)).toBe(true);

    await executeAction("debug.toggleBreakpointEnabled");
    const enabled = () => breakpointsOf("/p/a.py").map((b) => [b.line, b.enabled]);
    expect(enabled()).toEqual([
      [0, true],
      [2, true],
      [3, true],
      [5, false],
    ]);
    expect(breakpointsOf("/p/a.py")[0]).toBe(first);
    expect(breakpointsOf("/p/b.py")[0]!.enabled).toBe(true);
    expect(useSpecialBreakpoints.getState().methods.map((m) => [m.name, m.enabled])).toEqual([
      ["run", false],
      ["main", true],
    ]);

    await executeAction("debug.toggleBreakpointEnabled");
    expect(enabled()).toEqual([
      [0, true],
      [2, false],
      [3, true],
      [5, true],
    ]);
    expect(useSpecialBreakpoints.getState().methods[0]!.enabled).toBe(true);

    // Nothing on the caret line, or no editor: the action is unavailable and changes nothing.
    caret("/p/a.py", "python", doc, 4);
    expect(isActionEnabled(action)).toBe(false);
    await executeAction("debug.toggleBreakpointEnabled");
    editor.current = null;
    expect(isActionEnabled(action)).toBe(false);
    await executeAction("debug.toggleBreakpointEnabled");
    expect(enabled()).toEqual([
      [0, true],
      [2, false],
      [3, true],
      [5, true],
    ]);

    // As in IDEA, a selection ending at the start of a line covers that line; watchpoints flip too.
    addFieldWatchpoint({ dataId: "a.A#count", label: "count" }, { path: "/p/a.py", line: 4 });
    editor.current = {
      ctx: { path: "/p/a.py", language: "python" },
      view: { state: EditorState.create({ doc, selection: { anchor: 24, head: 30 } }) },
    };
    await executeAction("debug.toggleBreakpointEnabled");
    expect(enabled()).toEqual([
      [0, true],
      [2, false],
      [3, false],
      [5, true],
    ]);
    expect(useSpecialBreakpoints.getState().fields[0]!.enabled).toBe(false);
  });

  it("Attach to Process opens the popup and loads the process list", async () => {
    await executeAction("debug.attachToProcess");
    await settle();
    expect(ipc.debugAttachableProcesses).toHaveBeenCalled();
    expect(useOverlays.getState().attach?.processes?.map((p) => p.pid)).toEqual([9]);
  });

  it.each([
    { id: "debug.attachCocos", kind: "cocos-preview", mode: "cocos", name: "Cocos Creator Browser Preview" },
    {
      id: "debug.attachCocosGameView",
      kind: "cocos-game-view",
      mode: "cocos-game-view",
      name: "Cocos Creator Game View",
    },
  ])("opens only the requested $name picker with its own configuration", async ({ id, kind, mode, name }) => {
    const previous = useProject.getState();
    const project = { root: "/game", trusted: true, cocos } as ProjectInfo;
    const config = { id: "custom", name, kind, command: "", args: [], debugAdapter: null };
    const action = getAction(id)!;
    setContext("projectOpen", true);
    useProject.setState({ project, opening: false });
    try {
      expect(action.description).toBe(name);
      expect(isActionVisible(action, { "cocos.previewAvailable": true })).toBe(true);
      expect(isActionVisible(action, { "cocos.project": true, "cocos.previewAvailable": false })).toBe(false);
      expect(isActionVisible(action, {})).toBe(false);
      await executeActionOrThrow(id, config);
      expect(useOverlays.getState().attach).toMatchObject({ mode, runConfig: config, projectRoot: project.root });
      expect(ipc.debugCocosProcesses).toHaveBeenCalledTimes(mode === "cocos" ? 1 : 0);
      expect(ipc.debugCocosGameView).toHaveBeenCalledTimes(mode === "cocos-game-view" ? 1 : 0);
      expect(ipc.debugAttachableProcesses).not.toHaveBeenCalled();
      useOverlays.setState({ attach: null });
      await executeActionOrThrow(id, { ...config, kind: mode === "cocos" ? "cocos-game-view" : "cocos-preview" });
      expect(useOverlays.getState().attach?.runConfig).toBeUndefined();
      expect(ipc.debugStart).not.toHaveBeenCalled();
    } finally {
      clearContext("projectOpen");
      useProject.setState(previous, true);
    }
  });

  it("rediscovers a Game View from the current project when a generic attach supplies a target", async () => {
    const previous = useProject.getState();
    useProject.setState({ project: { root: "/game", trusted: true, cocos } as ProjectInfo, opening: false });
    try {
      const target = { type: creatorDebug.gameView.adapterType, webRoot: "/other" };
      await executeActionOrThrow("debug.attach", { attachable: { pid: 9, kind: "cocos", cocos: target } });
      expect(ipc.debugCocosGameView).toHaveBeenCalledExactlyOnceWith();
      expect(ipc.debugCocosProcesses).not.toHaveBeenCalled();
      expect(useOverlays.getState().attach).toMatchObject({ mode: "cocos-game-view", projectRoot: "/game" });
      expect(ipc.debugStart).not.toHaveBeenCalled();
    } finally {
      useProject.setState(previous, true);
    }
  });

  it("blocks both Creator actions outside trusted local Creator projects", async () => {
    const previous = useProject.getState();
    const { session } = useRemote.getState();
    const project = { root: "/game", trusted: true, cocos } as ProjectInfo;
    setContext("projectOpen", true);
    try {
      for (const override of [{ trusted: false }, { unity: {} }, { unreal: {} }, { cocos: null }]) {
        useProject.setState({ project: { ...project, ...override } as ProjectInfo });
        expect(isActionEnabled(getAction("debug.attachCocos")!)).toBe(false);
        expect(isActionEnabled(getAction("debug.attachCocosGameView")!)).toBe(false);
      }
      useProject.setState({ project });
      useRemote.setState({ session: { root: project.root } as NonNullable<typeof session> });
      expect(await executeAction("debug.attachCocos")).toBe(false);
      expect(await executeAction("debug.attachCocosGameView")).toBe(false);
      expect(useOverlays.getState().attach).toBeNull();
      expect(ipc.debugCocosProcesses).not.toHaveBeenCalled();
      expect(ipc.debugCocosGameView).not.toHaveBeenCalled();
    } finally {
      clearContext("projectOpen");
      useRemote.setState({ session });
      useProject.setState(previous, true);
    }
  });

  it("Evaluate prefills the expression at the caret, or the whole selection", async () => {
    paused();
    const doc = "total = order.items\nfor i in x:\n  pass";
    editor.current = {
      ctx: { path: "/p/a.py", language: "python" },
      view: { state: EditorState.create({ doc, selection: { anchor: doc.indexOf("items") + 2 } }) },
    };
    await executeAction("debug.evaluate");
    expect(useOverlays.getState().evaluate?.expression).toBe("order.items");
    editor.current = {
      ctx: { path: "/p/a.py", language: "python" },
      view: { state: EditorState.create({ doc, selection: { anchor: 0, head: doc.indexOf("\n  pass") } }) },
    };
    await executeAction("debug.evaluate");
    expect(useOverlays.getState().evaluate?.expression).toBe("total = order.items\nfor i in x:");
  });

  it("Evaluate prefills the selected value's expression while the Variables view has focus", async () => {
    paused();
    const doc = "total = order.items";
    editor.current = {
      ctx: { path: "/p/a.py", language: "python" },
      view: { state: EditorState.create({ doc, selection: { anchor: doc.indexOf("items") + 2 } }) },
    };
    let selected: string | undefined = "order.items[0].price";
    focusDebugView({ view: "variables", evaluateSeed: () => selected });
    try {
      await executeAction("debug.evaluate");
      expect(useOverlays.getState().evaluate?.expression).toBe("order.items[0].price");
      // A row with no expression of its own (a scope, a value the adapter can't name): the editor's.
      selected = undefined;
      await executeAction("debug.evaluate");
      expect(useOverlays.getState().evaluate?.expression).toBe("order.items");
    } finally {
      blurDebugView("variables");
    }
    // Frames has no expression to offer: the editor's.
    focusDebugView({ view: "frames" });
    try {
      await executeAction("debug.evaluate");
      expect(useOverlays.getState().evaluate?.expression).toBe("order.items");
    } finally {
      blurDebugView("frames");
    }
  });

  it("Mark Object dispatches to the focused Variables view while paused", async () => {
    paused();
    const markObject = vi.fn();
    focusDebugView({ view: "variables", markObject });
    try {
      await executeAction("debug.markObject");
      expect(markObject).toHaveBeenCalledTimes(1);
    } finally {
      blurDebugView("variables");
    }
  });
});

describe("View Memory", () => {
  const notify = vi.fn();
  const show = vi.fn();
  beforeEach(() => {
    provideNotificationService({ notify });
    provideToolWindowService({ show } as unknown as ToolWindowService);
    useMemoryView.setState({ bySession: {}, revealPending: false });
  });

  it("says when the session's debugger cannot read memory", async () => {
    paused({ adapter: "debugpy" });
    await executeAction("debug.viewMemory", "0x7fffffff9f69");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "View Memory is not supported by debugpy" }));
    expect(ipc.debugReadMemory).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("opens the Memory View at a variable's memory reference", async () => {
    paused({ adapter: "lldb-dap", caps: caps({ readMemory: true }) });
    await executeAction("debug.viewMemory", "0x7fffffff9f69");
    expect(show).toHaveBeenCalledWith("debug", true);
    expect(useMemoryView.getState().revealPending).toBe(true);
    await settle();
    expect(ipc.debugReadMemory).toHaveBeenCalledWith(3, "0x7fffffff9f69", -9, 256);
    expect(useMemoryView.getState().bySession[3]).toMatchObject({ expression: "0x7fffffff9f69", start: -9 });
    expect(notify).not.toHaveBeenCalled();
    forgetMemoryView(3);
  });
});

describe("Disassembly and instruction steps", () => {
  const notify = vi.fn();
  const show = vi.fn();
  beforeEach(() => {
    provideNotificationService({ notify });
    provideToolWindowService({ show } as unknown as ToolWindowService);
    useDisassembly.setState({ bySession: {}, revealPending: false });
  });

  it.each([
    ["debug.stepOverInstruction", "Step Over Instruction"],
    ["debug.stepIntoInstruction", "Step Into Instruction"],
    ["debug.showDisassembly", "Disassembly"],
  ])("%s says when the session's debugger cannot do it", async (id, what) => {
    paused({ adapter: "debugpy" });
    await executeAction(id);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: `${what} is not supported by debugpy` }));
    expect(ipc.debugStepInstruction).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(useDebug.getState().sessions[3]?.status).toBe("paused");
  });

  it.each([
    ["debug.stepOverInstruction", "over"],
    ["debug.stepIntoInstruction", "into"],
  ] as const)("%s steps the paused thread by one instruction", async (id, kind) => {
    paused({ adapter: "gdb", caps: caps({ instructionStepping: true }) });
    await executeAction(id);
    await settle();
    expect(ipc.debugStepInstruction).toHaveBeenCalledWith(3, 1, kind);
    expect(ipc.debugStep).not.toHaveBeenCalled();
    expect(useDebug.getState().sessions[3]).toMatchObject({ status: "running", frames: [] });
  });

  it("opens the Disassembly view at a frame of the Frames list", async () => {
    paused({ adapter: "lldb-dap", caps: caps({ disassemble: true }) });
    await executeAction("debug.showDisassembly", 70);
    expect(show).toHaveBeenCalledWith("debug", true);
    expect(useDisassembly.getState().revealPending).toBe(true);
    expect(useDebug.getState().sessions[3]?.selectedFrame).toBe(70);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("PHP debugging without Xdebug", () => {
  const php: RunConfig = {
    id: "php:index",
    name: "index.php",
    kind: "php",
    command: "php",
    args: ["index.php"],
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: "php-debug",
  };
  const notify = vi.fn();
  const settings = vi.fn();
  let unregister: () => void;
  beforeEach(() => {
    useProject.setState({ project: { root: "/p" } as never });
    provideNotificationService({ notify });
    unregister = registerActions([{ id: "file.settings", title: "Settings", run: ({ arg }) => settings(arg) }]);
  });
  afterEach(() => {
    unregister();
    useProject.setState({ project: null });
  });
  const runtime = () => JSON.parse(ipc.debugStart.mock.calls[0]![0].extraJson!).runtimeExecutable;

  it("warns that breakpoints are skipped and still starts the session", async () => {
    await executeAction("debug.startConfig", php);
    // In the session's folder, where a version manager's shim picks the PHP.
    expect(ipc.sdkPhpXdebug).toHaveBeenCalledWith("/opt/php81/bin/php", "/p");
    expect(ipc.debugStart).toHaveBeenCalledOnce();
    expect(runtime()).toBe("/opt/php81/bin/php");
    expect(notify).toHaveBeenCalledOnce();
    const n = notify.mock.calls[0]![0];
    expect(n).toMatchObject({ group: "run", level: "warning", key: "debug.phpXdebug" });
    expect(n.title).toBe("Xdebug is not loaded in PHP 8.1.33");
    expect(n.body).toContain("/opt/php81/bin/php");
    expect(n.body).toContain("Xdebug 3");
    expect(n.actions.map((a: { label: string }) => a.label)).toEqual(["Open PHP Settings"]);
    n.actions[0].run();
    expect(settings).toHaveBeenCalledWith("languages.php");
  });

  it("does not warn when the PHP loads Xdebug or the check fails", async () => {
    ipc.sdkPhpXdebug.mockImplementationOnce((p: string) => ipc.ok({ php: p, phpVersion: "8.3.14", xdebug: "3.4.7" }));
    await executeAction("debug.startConfig", php);
    ipc.sdkPhpXdebug.mockImplementationOnce(
      () =>
        Promise.resolve({
          status: "error",
          error: { kind: "unavailable", message: "cannot run", data: null },
        }) as never,
    );
    await executeAction("debug.startConfig", php);
    expect(ipc.sdkPhpXdebug).toHaveBeenCalledTimes(2);
    expect(ipc.debugStart).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });

  it("checks the php on the search path for the Default interpreter", async () => {
    ipc.sdkPhpEffective.mockImplementationOnce(() => ipc.ok(null));
    await executeAction("debug.startConfig", php);
    expect(ipc.sdkLocateTools).toHaveBeenCalledWith(["php"], null);
    expect(ipc.sdkPhpXdebug).toHaveBeenCalledWith("/usr/bin/php", "/p");
    expect(runtime()).toBeUndefined();
    expect(notify.mock.calls[0]![0].body).toContain("/usr/bin/php");
  });

  it("checks the PHP the command names, in the configuration's working directory", async () => {
    await executeAction("debug.startConfig", { ...php, command: "/opt/php83/bin/php", cwd: "web" });
    expect(ipc.sdkPhpXdebug).toHaveBeenCalledWith("/opt/php83/bin/php", "/p/web");
    expect(ipc.sdkLocateTools).not.toHaveBeenCalled();
  });
});

describe("Set Next Statement", () => {
  const notify = vi.fn();
  beforeEach(() => {
    notify.mockClear();
    provideNotificationService({ notify });
  });

  it("moves the execution point to the caret's line when the adapter can", async () => {
    caret("/p/app.py", "python", "a\nb\nc\nd", 3);
    paused();
    await executeAction("debug.setNextStatement");
    expect(ipc.debugSetNextStatement).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "info", title: "Set Next Statement is not supported by debugpy" }),
    );
    paused({ selectedFrame: 70, caps: caps({ gotoTargets: true }) });
    await executeAction("debug.setNextStatement");
    expect(ipc.debugSetNextStatement).toHaveBeenCalledWith(3, 1, "/p/app.py", 3);
  });

  it("keeps the frames and says why when the line can't be jumped to", async () => {
    caret("/p/app.py", "python", "a\nb\nc\nd", 3);
    paused({ selectedFrame: 70, caps: caps({ gotoTargets: true }) });
    ipc.debugSetNextStatement.mockImplementationOnce(() => Promise.reject(new Error("can't jump into a loop")));
    await executeAction("debug.setNextStatement");
    await settle();
    const s = useDebug.getState().sessions[3]!;
    expect([s.status, s.selectedFrame, s.frames.length]).toEqual(["paused", 70, 2]);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "error", title: "Set Next Statement failed", body: "can't jump into a loop" }),
    );
  });

  it.each<[string, string, Partial<DebugSession>]>([
    ["the caret is in another file", "/p/other.py", {}],
    ["a caller's frame is selected", "/p/app.py", { selectedFrame: 71 }],
    [
      "the selected thread only waits for the one that stopped",
      "/p/app.py",
      { selectedThread: 2, allThreadsStopped: true },
    ],
  ])("moves nothing when %s", async (_, path, session) => {
    caret(path, "python", "a\nb\nc\nd", 3);
    paused({ selectedFrame: 70, caps: caps({ gotoTargets: true }), ...session });
    await executeAction("debug.setNextStatement");
    expect(ipc.debugSetNextStatement).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Can't set the next statement here" }));
    expect(useDebug.getState().sessions[3]!.status).toBe("paused");
  });

  it("moves another thread that reported its own stop", async () => {
    caret("/p/app.py", "python", "a\nb\nc\nd", 3);
    const suspendedThreads = [{ id: 2, reason: "breakpoint" }] as DebugSession["suspendedThreads"];
    paused({ selectedFrame: 70, selectedThread: 2, suspendedThreads, caps: caps({ gotoTargets: true }) });
    await executeAction("debug.setNextStatement");
    expect(ipc.debugSetNextStatement).toHaveBeenCalledWith(3, 2, "/p/app.py", 3);
  });
});

describe("output class breakpoint restrictions", () => {
  it.each([
    "debug.toggleBreakpoint",
    "debug.toggleTemporaryBreakpoint",
    "debug.toggleMethodBreakpoint",
    "debug.toggleFieldWatchpoint",
    "debug.runToCursor",
    "debug.forceRunToCursor",
  ])("blocks %s for a source-less output class", async (id) => {
    paused();
    const path = "file:///p/target/classes/p/C.class";
    caret(path, "java", "class C {\n int n;\n void run() {}\n}", 2);
    await executeAction(id);
    expect(breakpointsOf(path)).toHaveLength(0);
    expect(useSpecialBreakpoints.getState().methods).toHaveLength(0);
    expect(useSpecialBreakpoints.getState().fields).toHaveLength(0);
    expect(ipc.debugRunTo).not.toHaveBeenCalled();
  });
});

it("links an attach to the run it debugs, so the run's thread dumps go through the session", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  const target = { name: "app", adapter: "debugpy", hostName: "127.0.0.1", port: 41234, remoteRoot: "/app" };
  const extra = (call: number) => JSON.parse(ipc.debugStart.mock.calls[call]![0].extraJson!);
  ipc.debugStart.mockClear();
  await executeAction("debug.attach", { ...target, process: 31 });
  await executeAction("debug.attach", target);
  const { __openideaRun: run, ...linked } = extra(0);
  expect(run).toBe(31);
  expect(extra(1)).toEqual(linked);
});

it("listens for Xdebug before starting a PHP run in a container, then follows that run", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  ipc.debugStart.mockClear();
  ipc.debugStop.mockClear();
  const order: string[] = [];
  ipc.debugStart.mockImplementationOnce((_launch: { extraJson: string | null }) => {
    order.push("listen");
    return ipc.ok(42);
  });
  const listen = {
    name: "app",
    adapter: "php-debug",
    port: 41777,
    mounts: [
      ["/var/www/html", "/p"],
      ["/var/www/shared", "/q"],
    ],
  };
  await executeAction("debug.attach", {
    ...listen,
    startProcess: async () => {
      order.push("run");
      return 31;
    },
  });
  expect(order).toEqual(["listen", "run"]);
  const launch = ipc.debugStart.mock.calls[0]![0] as unknown as { adapter: string; request: string; extraJson: string };
  expect(launch).toMatchObject({ adapter: "php-debug", request: "launch" });
  expect(JSON.parse(launch.extraJson)).toEqual({
    port: 41777,
    pathMappings: { "/var/www/html": "/p", "/var/www/shared": "/q" },
  });
  expect(useDebug.getState().sessions[42]?.process, "Stop ends the run too").toBe(31);
  expect(ipc.debugStop).not.toHaveBeenCalled();

  // A run that did not start leaves nothing listening.
  ipc.debugStart.mockResolvedValueOnce({ status: "ok", data: 43 } as never);
  await executeAction("debug.attach", { ...listen, startProcess: async () => null });
  expect(ipc.debugStop).toHaveBeenCalledWith(43);
});

it("starts the PHP run after installing php-debug from the missing-adapter notification", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  ipc.debugStart.mockClear();
  const notify = vi.fn();
  provideNotificationService({ notify });
  const install = vi.fn(async () => {});
  const unregister = registerActions([{ id: "tools.install", title: "Install", run: () => install() }]);
  ipc.debugStart.mockResolvedValueOnce({
    status: "error",
    error: { kind: "unavailable", message: "debug adapter `php-debug` not found", data: null },
  } as never);
  ipc.debugStart.mockResolvedValueOnce({ status: "ok", data: 44 } as never);
  const startProcess = vi.fn(async () => 32);
  await executeAction("debug.attach", { name: "app", adapter: "php-debug", port: 41778, mounts: [], startProcess });
  expect(startProcess, "nothing listens yet").not.toHaveBeenCalled();
  const n = notify.mock.calls.find((c) => c[0].key === "debug.start")![0];
  n.actions[0].run();
  await vi.waitFor(() => expect(startProcess).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
  expect(ipc.debugStart).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(useDebug.getState().sessions[44]?.process).toBe(32));
  unregister();
});

it("keeps the module of a JVM that a build tool started, whose attach can't be rerun", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  ipc.debugStart.mockClear();
  ipc.debugStart.mockResolvedValueOnce({ status: "ok", data: 45 } as never);
  const attached = () => ({ module: "/p/app", test: false, gradle: true });
  await executeAction("debug.attach", { name: "app", module: "app", hostName: "127.0.0.1", port: 5005, attached });
  expect(useDebug.getState().sessions[45]).toMatchObject({ launch: null, attached });
});

it("passes an attachable's extra arguments, such as Xcode's source map, to the adapter", async () => {
  useProject.setState({ project: { root: "/private/tmp/app" } as never });
  ipc.debugStart.mockClear();
  const attachable = {
    pid: 42,
    name: "App",
    commandLine: "",
    kind: "native",
    adapter: "lldb-dap",
    host: null,
    port: null,
  };
  const sourceMap = [["/tmp", "/private/tmp"]];
  await executeAction("debug.attach", { attachable, process: 5, extra: { sourceMap } });
  expect(JSON.parse(ipc.debugStart.mock.calls[0]![0].extraJson!)).toEqual({ pid: 42, sourceMap, __openideaRun: 5 });
});

it("stops the waiting Python container if attaching fails", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  ipc.debugStart.mockResolvedValueOnce({
    status: "error",
    error: { kind: "internal", message: "connection closed" },
  } as never);
  await executeAction("debug.attach", {
    name: "container",
    adapter: "debugpy",
    hostName: "127.0.0.1",
    port: 41234,
    remoteRoot: "/app",
    process: 9,
  });
  expect(ipc.runStop).toHaveBeenCalledWith(9);
});

it("reports Java Debug save failures and does not start the adapter", async () => {
  const notify = vi.fn();
  provideNotificationService({ notify });
  useProject.setState({ project: { root: "/p" } as never });
  saveAll.mockRejectedValueOnce(new Error("save failed"));
  await executeAction("debug.startConfig", {
    id: "main",
    name: "Main",
    kind: "application",
    command: "java",
    args: ["a.Main"],
    cwd: null,
    module: "",
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: "java-debug",
  });
  expect(ipc.debugStart).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "save failed" }));
  useProject.setState({ project: null });
});

it("tells the agent at once why its debug configuration did not start", async () => {
  provideNotificationService({ notify: showNotification });
  useProject.setState({ project: { root: "/p" } as never });
  setContext("projectOpen", true);
  // Run's Debug action reaches the debugger through `debug.startConfig`, which reports to the user.
  const unregister = registerActions([
    {
      id: "run.debugConfig",
      title: "Debug",
      run: async ({ arg }) => void (await executeAction("debug.startConfig", arg)),
    },
  ]);
  const onStarted = vi.fn();
  const config = {
    id: "app",
    name: "App",
    kind: "application",
    command: "java",
    args: ["a.Main"],
    cwd: null,
    module: "",
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: "java-debug",
  };
  saveAll.mockRejectedValueOnce(new Error("save failed"));
  await expect(executeActionOrThrow("debug.mcpStart", { config, onStarted })).rejects.toThrow(
    "Cannot start debugging: save failed",
  );
  expect(onStarted).not.toHaveBeenCalled();
  unregister();
  clearNotifications();
  clearContext("projectOpen");
  useProject.setState({ project: null });
});
