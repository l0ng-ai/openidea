import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { commands, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { validateSettings } from "@/features/settings/model/schema";
import { adoptSession, appendConsole, useDebug } from "@/features/debugger/state";
import { DebugServiceConsole } from "@/features/debugger/ui/DebugConsole";
import { DebugServiceView } from "@/features/debugger/ui/DebugToolWindow";
import { registerRunServiceActions, runServiceProvider, useAddedTypes } from "@/features/run/services";
import { tomcatDebugExtension } from "@/features/run/tomcatDebug";
import { onRunExited, runtime, startRun, useRun } from "@/features/run/store";
import {
  provideToolWindowService,
  registerDebugSessionExtension,
  registerServiceProvider,
  useDebugRunSessions,
  type DebugServiceSession,
  type ToolWindowService,
} from "@/workbench/contributions";
import { Icon } from "@/ui/icons";
import { ServicesTreeView } from "./ServicesTree";
import { useServicesTree } from "./tree";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 18, size: 18 })),
    measureElement: () => {},
    measure: () => {},
    scrollToIndex: () => {},
  }),
}));

const config: RunConfig = {
  id: "gateway",
  name: "Gateway",
  kind: "spring-boot",
  command: "java",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: "java-debug",
};
const summary = (id: number, extra: Partial<DebugServiceSession> = {}): DebugServiceSession => ({
  id,
  config,
  startedAt: id,
  status: "running",
  processId: null,
  stop: vi.fn(async () => {}),
  rerun: vi.fn(),
  show: vi.fn(),
  ...extra,
});
let dispose: () => void;
let disposeActions: () => void;
beforeEach(() => {
  localStorage.clear();
  useAddedTypes.setState({ root: null, types: [] });
  // The types are added by hand, as in the real window (nothing shows by default).
  localStorage.setItem("openidea.services.runTypes:/services-debug", JSON.stringify(["spring-boot", "shell"]));
  useProject.setState({
    project: { root: "/services-debug", name: "app", isGit: false, settings: validateSettings({}) } as never,
  });
  useRun.setState({ configs: [config], sessions: [], loaded: true });
  useDebug.setState({ sessions: {}, console: {}, active: null });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [], Console: DebugServiceConsole });
  useServicesTree.setState({
    roots: {},
    selectedKey: null,
    selectedKeys: new Set(),
    expanded: new Set(["run:type:spring-boot"]),
  });
  dispose = registerServiceProvider(runServiceProvider);
  disposeActions = registerRunServiceActions();
});
afterEach(() => {
  vi.restoreAllMocks();
  dispose();
  disposeActions();
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [], Console: null });
});
const select = () =>
  fireEvent.mouseDown(
    within(screen.getByRole("tree", { name: "Services" }))
      .getByText("Gateway")
      .closest('[role="treeitem"]')!,
  );
const toolbar = () => within(screen.getByRole("toolbar", { name: "Services actions" }));

it("shows debug output/state, pins actions, and does not rebuild the tree for stdout", async () => {
  adoptSession(1, { runConfig: config });
  adoptSession(2, { runConfig: { ...config, id: "other" } });
  appendConsole(1, "stdout", "gateway log\n");
  appendConsole(2, "stdout", "other log\n");
  const d = summary(1);
  useDebugRunSessions.setState({ serviceSessions: [d] });
  useDebug.setState({ active: 2 });
  render(<ServicesTreeView />);
  select();
  expect(screen.getByRole("log")).toHaveTextContent("gateway log");
  expect(screen.getByRole("log")).not.toHaveTextContent("other log");
  expect(toolbar().getByRole("button", { name: "Stop" })).toBeEnabled();
  fireEvent.click(toolbar().getByRole("button", { name: "Rerun" }));
  expect(d.rerun).toHaveBeenCalledOnce();
  expect(useDebug.getState().active).toBe(2);
  const roots = useServicesTree.getState().roots;
  act(() => appendConsole(1, "stdout", "next log\n"));
  expect(screen.getByRole("log")).toHaveTextContent("next log");
  expect(useServicesTree.getState().roots).toBe(roots);
  act(() => useDebugRunSessions.setState({ serviceSessions: [{ ...d, status: "paused" }] }));
  expect(within(screen.getByRole("tree")).getByText("Suspended")).toBeTruthy();
  fireEvent.click(toolbar().getByRole("button", { name: "Stop" }));
  expect(d.stop).toHaveBeenCalledOnce();
});

it("shows the service port announced by a debug session's application", () => {
  adoptSession(1, { runConfig: config });
  appendConsole(1, "stdout", "Tomcat started on port 8080 (http) with context path '/'\n");
  useDebugRunSessions.setState({ serviceSessions: [summary(1, { httpPort: 8080 })] });
  render(<ServicesTreeView />);
  expect(within(screen.getByRole("tree")).getByText(":8080/")).toBeTruthy();
});

it("debugs a service in place without switching to the Debug tool window", async () => {
  const start = vi.fn();
  const disposeAction = registerActions([
    { id: "run.debugConfig", title: "Debug Configuration", run: ({ arg }) => start(arg) },
  ]);
  try {
    render(<ServicesTreeView />);
    select();
    fireEvent.click(toolbar().getByRole("button", { name: "Debug" }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith({ config, show: false }));
  } finally {
    disposeAction();
  }
});

it("shows the debug icon on Rerun while the service is being debugged", () => {
  useDebugRunSessions.setState({ serviceSessions: [summary(1)] });
  render(<ServicesTreeView />);
  select();
  const paths = (root: Element) => [...root.querySelectorAll("path")].map((path) => path.getAttribute("d"));
  const shown = paths(toolbar().getByRole("button", { name: "Rerun" }));
  expect(shown).toEqual(paths(render(<Icon name="restart-debug" />).container));
  expect(shown).not.toEqual(paths(render(<Icon name="rerun" />).container));
});

it("reruns a debug service in place from the Services panel", () => {
  const d = summary(1, { rerun: vi.fn(), rerunInPlace: vi.fn() });
  useDebugRunSessions.setState({ serviceSessions: [d] });
  render(<ServicesTreeView />);
  select();
  fireEvent.click(toolbar().getByRole("button", { name: "Rerun" }));
  expect(d.rerunInPlace).toHaveBeenCalledOnce();
  expect(d.rerun).not.toHaveBeenCalled();
});

it("starts a debug session in place from the Services toolbar", async () => {
  const start = vi.fn();
  const disposeAction = registerActions([
    { id: "run.debugConfig", title: "Debug Configuration", run: ({ arg }) => start(arg) },
  ]);
  const c = { ...config, kind: "shell", command: "echo", debugAdapter: "java-debug" };
  const s = await startRun(c);
  expect(s).not.toBeNull();
  useRun.setState({ configs: [c], sessions: [{ ...s!, config: c, status: "running" as const }] });
  useServicesTree.setState({ expanded: new Set(["run:type:shell"]) });
  try {
    render(<ServicesTreeView />);
    select();
    fireEvent.click(toolbar().getByRole("button", { name: "Debug" }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith({ config: c, show: false }));
  } finally {
    disposeAction();
  }
});

it("reruns a plain run service in place from the Services toolbar", async () => {
  const c = { ...config, kind: "shell", command: "echo", debugAdapter: null };
  const s = await startRun(c);
  expect(s).not.toBeNull();
  useRun.setState({ configs: [c] });
  useServicesTree.setState({ expanded: new Set(["run:type:shell"]) });
  const show = vi.fn();
  provideToolWindowService({ show } as unknown as ToolWindowService);
  const previousRuntime = runtime(s!.id);
  render(<ServicesTreeView />);
  select();
  fireEvent.click(toolbar().getByRole("button", { name: /^(Run|Rerun)$/ }));
  await vi.waitFor(() => expect(runtime(s!.id)).not.toBe(previousRuntime));
  expect(show).not.toHaveBeenCalled();
});

it("reruns an attached debugger in place from the Services toolbar", async () => {
  const c = { ...config, kind: "shell", command: "echo", debugAdapter: null };
  const s = await startRun(c);
  expect(s).not.toBeNull();
  const active = { ...s!, config, status: "running" as const, runId: 7 };
  runtime(s!.id)!.console.append({ kind: "stdout", text: "Maven application log\n" });
  useRun.setState({ configs: [config], sessions: [active] });
  const d = summary(1, { processId: 7, rerun: vi.fn(), rerunInPlace: vi.fn() });
  useDebugRunSessions.setState({ serviceSessions: [d] });
  render(<ServicesTreeView />);
  select();
  fireEvent.click(toolbar().getByRole("button", { name: "Debug" }));
  expect(d.rerunInPlace).toHaveBeenCalledOnce();
  expect(d.rerun).not.toHaveBeenCalled();
});

it("keeps the other parallel instance alive and then displays it", async () => {
  adoptSession(1);
  adoptSession(2);
  appendConsole(1, "stdout", "first instance\n");
  appendConsole(2, "stdout", "second instance\n");
  const first = summary(1),
    second = summary(2);
  useDebugRunSessions.setState({ serviceSessions: [first, second] });
  render(<ServicesTreeView />);
  select();
  expect(screen.getByRole("log")).toHaveTextContent("second instance");
  fireEvent.click(toolbar().getByRole("button", { name: "Stop" }));
  expect(second.stop).toHaveBeenCalledOnce();
  expect(first.stop).not.toHaveBeenCalled();
  act(() => useDebugRunSessions.setState({ serviceSessions: [first, { ...second, status: "terminated" }] }));
  expect(screen.getByRole("log")).toHaveTextContent("first instance");
});

it("shows the owning Run output for attached debugging and routes the controls through the Services toolbar", async () => {
  const stopRun = vi.spyOn(commands, "runStop").mockImplementation(async (id) => {
    queueMicrotask(() => onRunExited(id, 130));
    return { status: "ok", data: null };
  });
  const c = { ...config, kind: "shell", command: "echo", debugAdapter: null };
  const s = await startRun(c);
  expect(s).not.toBeNull();
  const active = { ...s!, config, status: "running" as const, runId: 7 };
  runtime(s!.id)!.console.append({ kind: "stdout", text: "Maven application log\n" });
  useRun.setState({ configs: [config], sessions: [active] });
  const d = summary(1, { processId: 7 });
  useDebugRunSessions.setState({ serviceSessions: [d] });
  render(<ServicesTreeView />);
  select();
  expect(await screen.findByRole("log")).toHaveTextContent("Maven application log");
  // The console strip keeps only console controls: the window toolbar owns Run / Debug / Stop.
  const strip = within(screen.getByRole("toolbar", { name: "Run actions" }));
  expect(strip.queryByRole("button", { name: "Rerun" })).toBeNull();
  expect(strip.queryByRole("button", { name: "Debug" })).toBeNull();
  expect(strip.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(strip.getByRole("button", { name: "Clear All" })).toBeTruthy();
  const actions = toolbar();
  fireEvent.click(actions.getByRole("button", { name: /^(Run|Rerun)$/ }));
  expect(d.rerun).toHaveBeenCalledOnce();
  await act(async () => fireEvent.click(actions.getByRole("button", { name: "Stop" })));
  expect(stopRun).toHaveBeenCalledExactlyOnceWith(7);
  await vi.waitFor(() => expect(d.stop).toHaveBeenCalledExactlyOnceWith({ stopProcess: false }));
  act(() => useRun.setState({ sessions: [{ ...active, status: "finished" }] }));
  expect(actions.getByRole("button", { name: "Stop" })).toBeEnabled();
});

it("group Stop All stops all roots but terminates a shared Maven process only once", async () => {
  const first = summary(1, { processId: 7 }),
    second = summary(2, { processId: 7 });
  useDebugRunSessions.setState({ serviceSessions: [first, second] });
  render(<ServicesTreeView />);
  fireEvent.mouseDown(within(screen.getByRole("tree")).getByText("Spring Boot").closest('[role="treeitem"]')!);
  fireEvent.click(toolbar().getByRole("button", { name: "Stop All" }));
  await vi.waitFor(() => expect(second.stop).toHaveBeenCalledOnce());
  expect(first.stop).toHaveBeenCalledExactlyOnceWith({ stopProcess: false });
  expect(second.stop).toHaveBeenCalledExactlyOnceWith();
});

it("renders Tomcat Server, Deployment, and Log tabs beside Threads & Variables when debugging Tomcat", async () => {
  const tc: RunConfig = {
    ...config,
    id: "tomcat-dbg",
    name: "Tomcat 10",
    kind: "tomcat",
    command: "catalina",
    params: { tomcatHome: "/opt/tomcat", httpPort: "8080", contextPath: "/shop" },
  };
  const s = await startRun(tc);
  expect(s).not.toBeNull();
  const active = { ...s!, config: tc, status: "running" as const, runId: 77 };
  runtime(s!.id)!.console.append({ kind: "stdout", text: "Server startup in [120] ms\n" });
  useRun.setState({ configs: [tc], sessions: [active] });

  const disposeExt = registerDebugSessionExtension("tomcat", tomcatDebugExtension);
  useDebugRunSessions.setState({ View: DebugServiceView });
  localStorage.setItem("openidea.services.runTypes:/services-debug", JSON.stringify(["tomcat"]));
  useServicesTree.setState({ expanded: new Set(["run:type:tomcat"]) });
  adoptSession(9, { runConfig: tc, process: 77 });
  useDebugRunSessions.setState({ serviceSessions: [summary(9, { config: tc, processId: 77 })] });

  try {
    render(<ServicesTreeView />);
    fireEvent.mouseDown(
      within(screen.getByRole("tree", { name: "Services" }))
        .getByText("Tomcat 10")
        .closest('[role="treeitem"]')!,
    );
    expect(screen.getByRole("tab", { name: "Threads & Variables" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Server" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Deployment" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Tomcat Localhost Log" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Tomcat Catalina Log" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Server" }));
    expect(await screen.findByText("http://localhost:8080/shop/")).toBeTruthy();
  } finally {
    disposeExt();
  }
});

it("starts and stops a Tomcat service directly from its inline row buttons in the Services list", async () => {
  const show = vi.fn();
  provideToolWindowService({ show, isVisible: () => false } as unknown as ToolWindowService);
  const stopRun = vi.spyOn(commands, "runStop").mockImplementation(async (id) => {
    queueMicrotask(() => onRunExited(id, 0));
    return { status: "ok", data: null };
  });

  const tc: RunConfig = {
    ...config,
    id: "tomcat-inline",
    name: "Tomcat Local",
    kind: "tomcat",
    command: "catalina",
    params: { tomcatHome: "/opt/tomcat", httpPort: "8080", contextPath: "/inline" },
  };
  localStorage.removeItem("openidea.services.runTypes:/services-debug");
  useAddedTypes.setState({ root: null, types: [] });
  useRun.setState({ configs: [tc], sessions: [], loaded: true });
  useServicesTree.setState({ expanded: new Set(["run:type:tomcat"]) });

  render(<ServicesTreeView />);
  const tree = screen.getByRole("tree", { name: "Services" });
  const tcRow = within(tree).getByText("Tomcat Local").closest<HTMLElement>('[role="treeitem"]')!;

  expect(within(tcRow).getByRole("button", { name: "Run" })).toBeTruthy();
  expect(within(tcRow).getByRole("button", { name: "Debug" })).toBeTruthy();

  fireEvent.click(within(tcRow).getByRole("button", { name: "Run" }));

  await vi.waitFor(() => {
    expect(useServicesTree.getState().selectedKey).toBe("run:config:tomcat-inline");
    expect(screen.getByRole("tab", { name: "Server" })).toBeTruthy();
  });
  expect(screen.getByRole("tab", { name: "Deployment" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Tomcat Localhost Log" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Tomcat Catalina Log" })).toBeTruthy();
  expect(show).not.toHaveBeenCalled();

  const created = useRun.getState().sessions.find((s) => s.config.id === tc.id)!;
  act(() => {
    useRun.setState((st) => ({
      sessions: st.sessions.map((x) => (x.id === created.id ? { ...x, status: "running", runId: 91 } : x)),
    }));
  });

  const liveRow = within(screen.getByRole("tree", { name: "Services" }))
    .getByText("Tomcat Local")
    .closest<HTMLElement>('[role="treeitem"]')!;
  const stopBtn = within(liveRow).getByRole("button", { name: "Stop" });
  expect(stopBtn).toBeEnabled();
  await act(async () => {
    fireEvent.click(stopBtn);
  });
  expect(stopRun).toHaveBeenCalledWith(91);
});
