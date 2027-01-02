import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  executeAction,
  executeActionFrom,
  getAction,
  isActionEnabled,
  onActionExecuted,
  registerAction,
} from "@/platform/actions";
import { setContext } from "@/platform/context";
import { shortcutLabel } from "@/platform/keymap";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";
import {
  registerMenuGroup,
  registerRunConfigType,
  useDebugRunSessions,
  type DebugRunSession,
} from "@/workbench/contributions";
import { useContextMenuStore } from "@/ui";
import { useProject } from "@/platform/project";
import { applicationConfig } from "./application";
import { activate } from "./index";
import { RunWidget } from "./RunWidget";
import { resetRuns, useRun, type RunSession } from "./store";
import { selectedTarget } from "./sessionTargets";

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./dialogs", () => ({
  confirmRerun: confirm,
  confirmTerminate: vi.fn(async () => true),
  promptValue: vi.fn(),
  RunDialogsOverlay: () => null,
}));

const config = (id: string): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "sleep",
  args: ["60"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
});
const app = config("SdCloudOaApplication");
const npm = config("sdcloud-oa-vue3: npm run dev");
const run = (c: RunConfig, startedAt = 1): RunSession => ({
  id: c.id,
  config: c,
  runId: 1,
  status: "running",
  exitCode: null,
  startedAt,
  endedAt: null,
  stdinClosed: false,
});
const debug = (c: RunConfig, startedAt = 2): DebugRunSession => ({
  id: 1,
  configId: c.id,
  name: c.name,
  startedAt,
  paused: false,
  rerun: vi.fn(),
  stop: vi.fn(),
  resume: vi.fn(),
  show: vi.fn(),
});
let dispose: () => void;
beforeEach(() => {
  confirm.mockClear();
  confirm.mockResolvedValue(true);
  useProject.setState({ project: null });
  resetRuns();
  useRun.setState({ configs: [app, npm], selectedId: app.id, loaded: true });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
  setContext("projectOpen", true);
  dispose = activate();
});
afterEach(() => {
  cleanup();
  dispose();
  useProject.setState({ project: null });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
});

function openUnity() {
  useProject.setState({
    project: {
      root: "/game",
      name: "Game",
      trusted: true,
      isGit: false,
      settings: {} as ProjectInfo["settings"],
      unity: { editorVersion: "6000.0.1f1", projects: [], solutions: [], package: "installed" },
    },
  });
}

it("keeps other configurations available in a Unity project", () => {
  openUnity();
  useRun.setState({ configs: [app, npm], selectedId: app.id, loaded: true });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeEnabled();
  expect(isActionEnabled(getAction("run.run")!)).toBe(true);
  expect(isActionEnabled(getAction("run.chooseConfig")!)).toBe(true);
});

it("attaches when the Unity configuration is debugged", async () => {
  openUnity();
  const unity = { ...config("unity-editor"), name: "Unity Editor", kind: "unity-editor", command: "" };
  useRun.setState({ configs: [unity, app], selectedId: unity.id, loaded: true });
  const attach = vi.fn();
  const unregister = registerAction({ id: "debug.attachUnity", title: "Attach", run: attach });
  try {
    render(<RunWidget />);
    expect(screen.getByRole("button", { name: `'${unity.name}' can only be debugged` })).toBeDisabled();
    await act(async () => {
      await executeAction("run.debug");
    });
    expect(attach).toHaveBeenCalledOnce();
    expect(useRun.getState().configs).toContain(app);
  } finally {
    unregister();
  }
});

/** With several processes the widget's Stop lists them (IDEA): picks `label` there. */
async function stopFromList(label: string) {
  fireEvent.click(screen.getByRole("button", { name: /^Stop \(\d+ running\)$/ }));
  await vi.waitFor(() => expect(useContextMenuStore.getState().menu).toBeTruthy());
  const item = useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === label);
  act(() => useContextMenuStore.setState({ menu: null }));
  (item as { run: () => void }).run();
}

it("reruns the selected configuration among several running sessions and lists them on Stop", async () => {
  useRun.setState({ sessions: [run(app), run(npm, 3)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Rerun '${app.name}'` })).toBeTruthy();
  await stopFromList(app.name);
  expect(useRun.getState().sessions.map((s) => !!s.stopped)).toEqual([true, false]);
});

it("keeps the Debug slot visible while a run session is active, like IDEA", () => {
  useRun.setState({ sessions: [run(app)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Rerun '${app.name}'` })).toBeEnabled();
  expect(screen.getByRole("button", { name: `Debug '${app.name}'` })).toBeEnabled();
});

it("keeps the Run slot visible while debugging, and Resume replaces it while paused", () => {
  const session = debug(app);
  useDebugRunSessions.setState({ sessions: [session] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeEnabled();
  expect(screen.getByRole("button", { name: `Restart Debug '${app.name}'` })).toBeEnabled();
  act(() => useDebugRunSessions.setState({ sessions: [{ ...session, paused: true }] }));
  expect(screen.queryByRole("button", { name: `Run '${app.name}'` })).toBeNull();
  expect(screen.getByRole("button", { name: "Resume Program" })).toBeEnabled();
  expect(screen.getByRole("button", { name: `Restart Debug '${app.name}'` })).toBeEnabled();
});

it("Run while debugging ends the debug session and starts in Run mode", async () => {
  const session = debug(app);
  const stopDebug = vi.fn(async () => {});
  useDebugRunSessions.setState({
    sessions: [session],
    serviceSessions: [
      {
        id: session.id,
        config: app,
        startedAt: session.startedAt,
        status: "running",
        processId: null,
        rerun: null,
        stop: stopDebug,
        show: () => {},
      },
    ],
  });
  render(<RunWidget />);
  const button = screen.getByRole("button", { name: `Run '${app.name}'` });
  expect(button.getAttribute("aria-keyshortcuts")).toBe(shortcutLabel("run.run"));
  fireEvent.click(button);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith(app.name, 1));
  await vi.waitFor(() => expect(stopDebug).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(useRun.getState().sessions).toHaveLength(1));
});

it("Debug while a run session is active ends the run and starts the debugger", async () => {
  const debugStart = vi.fn();
  const unregister = registerAction({ id: "debug.startConfig", title: "Debug", run: debugStart });
  try {
    useRun.setState({ sessions: [run(app)] });
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: `Debug '${app.name}'` }));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith(app.name, 1));
    await vi.waitFor(() => expect(useRun.getState().sessions[0]?.stopped).toBe(true));
    // The host reports the stopped process's exit before the debugger starts.
    act(() => useRun.setState({ sessions: [{ ...useRun.getState().sessions[0]!, status: "finished" }] }));
    await vi.waitFor(() => expect(debugStart).toHaveBeenCalledOnce());
  } finally {
    unregister();
  }
});

it("offers Run for another instance of a running configuration that allows multiple instances", () => {
  const parallel = { ...app, allowParallel: true };
  useRun.setState({ configs: [parallel, npm], sessions: [run(parallel)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeTruthy();
  expect(screen.getByRole("button", { name: `Debug '${app.name}'` })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Rerun/ })).toBeNull();
  expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeTruthy();
});

it("offers Run/Debug for an idle selection and Stop for the other process", () => {
  useRun.setState({ sessions: [run(npm)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeTruthy();
  expect(screen.getByRole("button", { name: `Debug '${app.name}'` })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Rerun/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `Stop '${npm.name}'` }));
  expect(useRun.getState().sessions[0]?.stopped).toBe(true);
});

it("offers Stop while a build runs in the Build window, as CLion", () => {
  const stopBuild = vi.fn();
  const unregister = registerAction({ id: "build.stop", title: "Stop Build", run: stopBuild });
  setContext("build.running", true);
  try {
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: "Stop 'Build'" }));
    expect(stopBuild).toHaveBeenCalled();
  } finally {
    setContext("build.running", false);
    unregister();
  }
});

it("does not count a build before launch as a second process", () => {
  setContext("build.running", true);
  try {
    useRun.setState({ sessions: [run(npm)] });
    const { unmount } = render(<RunWidget />);
    expect(screen.getByRole("button", { name: `Stop '${npm.name}'` })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Stop \(/ })).toBeNull();
    expect(screen.getByRole("button", { name: `Stop '${npm.name}'` }).closest("[data-run-stop]")).toHaveTextContent("");
    unmount();

    useRun.setState({ sessions: [run(npm), run(config("other"))] });
    render(<RunWidget />);
    const button = screen.getByRole("button", { name: "Stop (2 running)" });
    expect(button.closest("[data-run-stop]")).toHaveTextContent("2");
  } finally {
    setContext("build.running", false);
  }
});

it("counts a process with an attached debugger once (#10381)", () => {
  useRun.setState({ sessions: [{ ...run(app), runId: 7 }] });
  useDebugRunSessions.setState({
    sessions: [debug(app)],
    serviceSessions: [
      {
        id: 1,
        config: app,
        startedAt: 2,
        status: "running",
        processId: 7,
        rerun: null,
        stop: async () => {},
        show: () => {},
      },
    ],
  });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Stop \(/ })).toBeNull();
});

it("lists a debugged run process once in the stop menu (#10697)", async () => {
  const session = debug(app);
  useRun.setState({ sessions: [{ ...run(app), runId: 7 }, run(npm, 3)] });
  useDebugRunSessions.setState({
    sessions: [session],
    serviceSessions: [
      {
        id: 1,
        config: app,
        startedAt: 2,
        status: "running",
        processId: 7,
        rerun: null,
        stop: async () => {},
        show: () => {},
      },
    ],
  });
  const unregister = registerMenuGroup({
    id: "test.stopDebugMenu",
    menus: ["stopProcess"],
    items: () => [{ label: app.name, run: () => session.stop() }],
  });
  try {
    render(<RunWidget />);
    await executeAction("run.stop");
    const items = useContextMenuStore.getState().menu!.items;
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Stop Process",
      npm.name,
      app.name,
      "separator",
      "Stop All",
    ]);
    (items[2] as { run: () => void }).run();
    expect(session.stop).toHaveBeenCalledOnce();
    expect(useRun.getState().sessions[0]?.stopped).toBeUndefined();
  } finally {
    unregister();
    useContextMenuStore.setState({ menu: null });
  }
});

it("offers a stop list when the selection is idle and several other sessions run", () => {
  useRun.setState({ sessions: [run(npm), run(config("other"))] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: "Stop (2 running)" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Rerun/ })).toBeNull();
});

it("keeps the full-size stop glyph when the count sits in its corner", () => {
  useRun.setState({ sessions: [run(npm), run(config("other"))] });
  render(<RunWidget />);
  const button = screen.getByRole("button", { name: "Stop (2 running)" });
  expect(button.querySelector("svg")).toHaveAttribute("width", "16");
  expect(button.closest("[data-run-stop]")).toHaveTextContent("2");
});

it("keeps the full-size stop glyph for one process", () => {
  useRun.setState({ sessions: [run(npm)] });
  render(<RunWidget />);
  const button = screen.getByRole("button", { name: `Stop '${npm.name}'` });
  expect(button.querySelector("svg")).toHaveAttribute("width", "16");
  expect(button.closest("[data-run-stop]")).toHaveTextContent("");
});

it("targets the selected debug session while npm runs, and Stop lists both", async () => {
  const session = debug(app);
  const debugStart = vi.fn();
  const stopDebug = vi.fn(async () => {});
  useRun.setState({ sessions: [run(npm, 3)] });
  useDebugRunSessions.setState({
    sessions: [session],
    serviceSessions: [
      {
        id: session.id,
        config: app,
        startedAt: session.startedAt,
        status: "running",
        processId: null,
        rerun: null,
        stop: stopDebug,
        show: () => {},
      },
    ],
  });
  const unregDebug = registerAction({ id: "debug.startConfig", title: "Debug", run: debugStart });
  // Two processes: Stop lists them under the button, as IDEA's does, with a count badge.
  const unregister = registerMenuGroup({
    id: "test.stopDebugWidget",
    menus: ["stopProcess"],
    items: () => [{ label: app.name, run: () => session.stop() }],
  });
  try {
    render(<RunWidget />);
    const restart = screen.getByRole("button", { name: `Restart Debug '${app.name}'` });
    expect(restart.getAttribute("aria-keyshortcuts")).toBe(shortcutLabel("run.debug"));
    fireEvent.click(restart);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith(app.name, 1));
    await vi.waitFor(() => expect(stopDebug).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(debugStart).toHaveBeenCalledOnce());

    const stopButton = await screen.findByRole("button", { name: "Stop (2 running)" });
    expect(stopButton.closest("[data-run-stop]")?.textContent).toBe("2");
    fireEvent.click(stopButton);
    await vi.waitFor(() => expect(useContextMenuStore.getState().menu).toBeTruthy());
    const items = useContextMenuStore.getState().menu!.items;
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Stop Process",
      npm.name,
      app.name,
      "separator",
      "Stop All",
    ]);
    (items[2] as { run: () => void }).run();
    expect(session.stop).toHaveBeenCalledOnce();
    expect(useRun.getState().sessions[0]?.stopped).toBeUndefined();
  } finally {
    unregister();
    unregDebug();
    useContextMenuStore.setState({ menu: null });
  }
});

it("asks confirmRerun from the toolbar Rerun button without flashing Starting while waiting", async () => {
  let answer!: (ok: boolean) => void;
  confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
  useRun.setState({ sessions: [run(app)] });
  render(<RunWidget />);
  fireEvent.click(screen.getByRole("button", { name: `Rerun '${app.name}'` }));
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith(app.name, 1));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Rerun '${app.name}'` })).toBeTruthy();

  await act(async () => answer(false));
  expect(useRun.getState().sessions[0]?.stopped).toBeUndefined();

  confirm.mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: `Rerun '${app.name}'` }));
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(useRun.getState().sessions[0]?.stopped).toBe(true));
});

it("turns Stop into Kill process while the process is shutting down", () => {
  useRun.setState({ sessions: [{ ...run(app), status: "stopping" }] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: "Kill process" })).toBeTruthy();
});

it("lists every running process with Stop All for the Stop shortcut, like IDEA", async () => {
  const session = debug(app);
  useRun.setState({ sessions: [run(npm, 3)] });
  useDebugRunSessions.setState({ sessions: [session] });
  const unregister = registerMenuGroup({
    id: "test.stopDebug",
    menus: ["stopProcess"],
    items: () => [{ label: app.name, run: () => session.stop() }],
  });
  try {
    render(<RunWidget />);
    await executeAction("run.stop");
    const items = useContextMenuStore.getState().menu!.items;
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Stop Process",
      npm.name,
      app.name,
      "separator",
      "Stop All",
    ]);
    const stopAll = items.at(-1) as { run: () => void };
    stopAll.run();
    expect(session.stop).toHaveBeenCalledOnce();
    expect(useRun.getState().sessions[0]?.stopped).toBe(true);
  } finally {
    unregister();
  }
});

it("ignores an unrelated debug session for an idle selection", () => {
  useDebugRunSessions.setState({ sessions: [debug(npm)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Rerun/ })).toBeNull();
});

it.each([1, 3])("prefers the newest Run or Debug session of the same config (run start %s)", (startedAt) => {
  expect(selectedTarget(app.id, [run(app, startedAt)], [debug(app, 2)])?.debug).toBe(startedAt < 2);
});

it("matches a detected Spring configuration after its object and id are regenerated", () => {
  const detect = () =>
    applicationConfig(
      { className: "com.example.SdCloudOaApplication", spring: true },
      "src/main/java/com/example/SdCloudOaApplication.java",
    );
  const original = detect();
  const regenerated = detect();
  expect(regenerated).not.toBe(original);
  expect(regenerated.id).toBe(original.id);
  expect(selectedTarget(regenerated.id, [run(original), run(npm)], [])?.name).toBe(original.name);
});

it("keeps Stop available during startup and restores Rerun immediately when running", () => {
  useRun.setState({ sessions: [{ ...run(app), status: "starting" }] });
  render(<RunWidget />);
  expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: `Rerun '${app.name}'` })).toBeNull();
  expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeEnabled();
  act(() => useRun.setState({ sessions: [run(app)] }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeEnabled();
  expect(screen.getByRole("button", { name: `Rerun '${app.name}'` })).toBeEnabled();
});

it("stops the selected starting debugger", async () => {
  const session = { ...debug(app), status: "starting" as const };
  useDebugRunSessions.setState({ sessions: [session] });
  render(<RunWidget />);
  expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: `Rerun '${app.name}'` })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `Stop '${app.name}'` }));
  await vi.waitFor(() => expect(session.stop).toHaveBeenCalledOnce());
});

it("does not replay startup feedback when selecting an already running configuration", () => {
  useRun.setState({ sessions: [run(app), run(npm)] });
  render(<RunWidget />);
  act(() => useRun.setState({ selectedId: npm.id }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Rerun '${npm.name}'` })).toBeEnabled();
  act(() => useRun.setState({ selectedId: app.id }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
});

it("does not replay startup feedback when selecting an already running debugger", () => {
  useRun.setState({ sessions: [run(app)] });
  useDebugRunSessions.setState({ sessions: [debug(npm)] });
  render(<RunWidget />);
  act(() => useRun.setState({ selectedId: npm.id }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Restart Debug '${npm.name}'` })).toBeEnabled();
});

it("stops the selected starting process while other Run and Debug sessions remain live", async () => {
  const session = debug(npm);
  useRun.setState({ sessions: [{ ...run(app), status: "starting" }, run(npm)] });
  useDebugRunSessions.setState({ sessions: [session] });
  render(<RunWidget />);
  await stopFromList(app.name);
  expect(useRun.getState().sessions.map((s) => !!s.stopped)).toEqual([true, false]);
  expect(session.stop).not.toHaveBeenCalled();
});

it("stops every child of a starting compound, including its starting debugger", async () => {
  const compound = { ...config("compound"), kind: "compound", compound: [app.id, npm.id] };
  const session = { ...debug(npm), status: "starting" as const };
  useRun.setState({
    configs: [app, npm, compound],
    selectedId: compound.id,
    sessions: [{ ...run(app), status: "starting" }],
  });
  useDebugRunSessions.setState({ sessions: [session] });
  const unregister = registerMenuGroup({
    id: "test.stopCompoundDebug",
    menus: ["stopProcess"],
    items: () => [{ label: session.name, run: () => session.stop() }],
  });
  try {
    render(<RunWidget />);
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    await stopFromList("Stop All");
    await vi.waitFor(() => expect(session.stop).toHaveBeenCalledOnce());
    expect(useRun.getState().sessions[0]?.stopped).toBe(true);
  } finally {
    unregister();
  }
});

it("keeps the selected starting session stoppable after switching configurations", async () => {
  useRun.setState({ sessions: [{ ...run(app), status: "starting" }, run(npm)] });
  render(<RunWidget />);
  act(() => useRun.setState({ selectedId: npm.id }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Rerun '${npm.name}'` })).toBeEnabled();
  act(() => useRun.setState({ selectedId: app.id }));
  expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
  await stopFromList(app.name);
  expect(useRun.getState().sessions.map((s) => !!s.stopped)).toEqual([true, false]);
});

it.each(["failed", "finished"] as const)("clears startup feedback when the launch is %s", (status) => {
  useRun.setState({ sessions: [{ ...run(app), status: "starting" }] });
  render(<RunWidget />);
  act(() => useRun.setState({ sessions: [{ ...run(app), status, endedAt: Date.now() }] }));
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeEnabled();
});

it.each(["keyboard", "menu"] as const)("shows feedback for a %s launch and clears it on failure", async (source) => {
  const original = getAction("run.run")!;
  registerAction({ ...original, run: () => useRun.setState({ sessions: [{ ...run(app), status: "starting" }] }) });
  try {
    render(<RunWidget />);
    await act(() => executeActionFrom(source, "run.run"));
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeEnabled();
    act(() => useRun.setState({ sessions: [] }));
    expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  } finally {
    registerAction(original);
  }
});

it.each(["run.run", "run.debug"] as const)("clears feedback when %s returns without a session", async (action) => {
  const original = getAction(action)!;
  let finish!: () => void;
  registerAction({
    ...original,
    run: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  });
  try {
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: `${action === "run.run" ? "Run" : "Debug"} '${app.name}'` }));
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    await act(async () => finish());
    expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
    expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeEnabled();
  } finally {
    registerAction(original);
  }
});

it("keeps a debug-only configuration stoppable during attachment", () => {
  const unregister = registerRunConfigType({
    id: "test-remote",
    commandLine: () => null,
    label: "Remote",
    icon: "debug",
    debugOnly: true,
    fields: [],
  });
  const remote = { ...app, kind: "test-remote" };
  try {
    useRun.setState({ configs: [remote], selectedId: remote.id });
    render(<RunWidget />);
    expect(screen.getByRole("button", { name: `'${remote.name}' can only be debugged` })).toBeDisabled();
    act(() => useDebugRunSessions.setState({ sessions: [{ ...debug(remote), status: "starting" }] }));
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Stop '${remote.name}'` })).toBeEnabled();
  } finally {
    unregister();
  }
});

it("allows another configuration to launch while the first launch is pending", async () => {
  const original = getAction("run.run")!;
  const finish: (() => void)[] = [];
  registerAction({ ...original, run: () => new Promise<void>((resolve) => finish.push(resolve)) });
  try {
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: `Run '${app.name}'` }));
    act(() => useRun.setState({ selectedId: npm.id }));
    fireEvent.click(screen.getByRole("button", { name: `Run '${npm.name}'` }));
    expect(finish).toHaveLength(2);
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    await act(async () => finish[0]!());
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    await act(async () => finish[1]!());
    expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  } finally {
    await act(async () => finish.forEach((resolve) => resolve()));
    registerAction(original);
  }
});

async function actionsReportedByClicking(buttonName: string, actionId: string) {
  const original = getAction(actionId)!;
  const listener = vi.fn();
  registerAction({ ...original, run: () => {} });
  const unsubscribe = onActionExecuted(listener);
  try {
    render(<RunWidget />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: buttonName })));
    return listener.mock.calls;
  } finally {
    unsubscribe();
    registerAction(original);
  }
}

it.each([
  { button: `Run '${app.name}'`, id: "run.run", arg: "widget" },
  { button: `Debug '${app.name}'`, id: "run.debug", arg: "widget" },
  { button: `Stop '${npm.name}'`, id: "run.stop", arg: "widget" },
  { button: app.name, id: "run.chooseConfig", arg: "select" },
])("reports Run, Debug, Stop and the configuration chooser as toolbar clicks ($id)", async ({ button, id, arg }) => {
  useRun.setState({ sessions: [run(npm)] });
  expect(await actionsReportedByClicking(button, id)).toEqual([[id, arg, "toolbar"]]);
});

it("reports Kill process as a toolbar click", async () => {
  useRun.setState({ sessions: [{ ...run(app), status: "stopping" }] });
  expect(await actionsReportedByClicking("Kill process", "run.stop")).toEqual([["run.stop", "widget", "toolbar"]]);
});
