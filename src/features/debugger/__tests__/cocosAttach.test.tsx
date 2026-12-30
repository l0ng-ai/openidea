import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AttachableProcess, CocosProcess, ProjectInfo, Settings } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  cocos: vi.fn(),
  unity: vi.fn(),
  generic: vi.fn(),
  start: vi.fn(),
  browser: vi.fn(),
  installed: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugCocosProcesses: mocks.cocos,
      debugUnityProcesses: mocks.unity,
      debugAttachableProcesses: mocks.generic,
      webBrowsers: mocks.installed,
    },
  };
});
vi.mock("../state", async (original) => ({
  ...(await original<typeof import("../state")>()),
  startSession: mocks.start,
  startBrowserSession: mocks.browser,
}));

import { executeAction, executeActionOrThrow, getAction, isActionVisible } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import creatorDebug from "../../../../crates/ide-dap/src/cocos_debug.json";
import { cocos } from "@/test/cocos";
import { deferred } from "@/test/deferred";
import { registerDebugActions } from "../actions";
import { attachConfig, attachDetail, attachRows } from "../attach";
import { openAttachPopup } from "../attachPopup";
import { DebuggerOverlays } from "../ui/Overlays";
import { useOverlays } from "../ui/popoverStore";

const ok = (data: (AttachableProcess | CocosProcess)[]) => ({ status: "ok" as const, data });
const project = { root: "/game", trusted: true, cocos } as ProjectInfo;
const target = {
  type: "pwa-chrome",
  url: "http://127.0.0.1:7456/",
  urlFilter: "http://127.0.0.1:7456/",
  webRoot: "/game",
  webSocketDebuggerUrl: null,
  sourceMaps: true,
  skipFiles: ["**/engine/**"],
  timeout: 18_456,
};
const preview: CocosProcess = {
  pid: 214,
  name: "Cocos Creator Preview (demo)",
  commandLine: "/game",
  adapter: "js-debug",
  kind: "cocos",
  host: "127.0.0.1",
  port: 9222,
  cocos: target,
};
const launch: CocosProcess = {
  ...preview,
  pid: 0,
  name: "Cocos Creator Preview (browser)",
  host: null,
  port: null,
};
const unity: AttachableProcess = {
  pid: 42,
  name: "Unity Editor",
  commandLine: "/game",
  adapter: "unity",
  kind: "unity",
  host: null,
  port: null,
};

const oldSession = useRemote.getState().session;
let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  dispose = registerDebugActions();
  setContext("projectOpen", true);
  useProject.setState({ project, opening: false });
  useOverlays.setState({ attach: null });
  mocks.cocos.mockResolvedValue(ok([preview]));
  mocks.installed.mockResolvedValue({ status: "ok", data: [] });
  mocks.unity.mockResolvedValue(ok([unity]));
  mocks.start.mockResolvedValue(1);
});
afterEach(() => {
  cleanup();
  dispose();
  clearContext("projectOpen");
  useOverlays.setState({ attach: null });
  useProject.setState({ project: null });
  useRemote.setState({ session: oldSession });
});

it("discovers Cocos preview targets and attaches js-debug to the CDP port", async () => {
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  expect(screen.getByRole("dialog", { name: "Attach to Cocos Creator Process" })).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Project" })).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Preview URL" })).toBeTruthy();
  expect(screen.getByTitle(target.webRoot).textContent).toBe("game");
  expect(screen.getByText("Chrome · CDP 9222")).toBeTruthy();
  expect(attachDetail({ ...preview, cocos: { ...target, type: "pwa-msedge" } })).toBe("Edge · CDP 9222");
  expect(screen.getByText(/Reload the preview to hit a breakpoint in onLoad/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        request: "attach",
        adapter: "js-debug",
        cwd: "/game",
        extraJson: expect.stringContaining('"port":9222'),
      }),
      { rerunnable: false, reselect: expect.any(Function) },
    ),
  );
  expect(mocks.cocos.mock.calls).toEqual([[null], [null]]);
  const config = JSON.parse(mocks.start.mock.calls[0]![0]!.extraJson as string);
  expect(config).toEqual({
    type: target.type,
    url: target.url,
    urlFilter: target.urlFilter,
    address: preview.host,
    port: preview.port,
    webRoot: target.webRoot,
    sourceMaps: true,
    skipFiles: target.skipFiles,
    resolveSourceMapLocations: creatorDebug.resolveSourceMapLocations,
    enableDWARF: creatorDebug.enableDWARF,
    timeout: target.timeout,
  });
  expect(mocks.unity).not.toHaveBeenCalled();
});

it("lets developers debug the engine when library stepping is enabled", async () => {
  const { settings } = useProject.getState();
  try {
    useProject.setState({ settings: { debugger: { skipLibraryCode: false } } as Settings });
    const extra = JSON.parse((await attachConfig(preview, "/game")).extraJson!);
    expect(extra.skipFiles).toEqual([]);
    expect(extra.resolveSourceMapLocations).toBeUndefined();
    expect(extra.sourceMaps).toBe(true);
  } finally {
    useProject.setState({ settings });
  }
});

it("explains how to discover a browser preview and refreshes the target list", async () => {
  mocks.cocos.mockResolvedValueOnce(ok([]));
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  expect(screen.getByText(/enter its local port and refresh/)).toBeTruthy();
  expect(mocks.cocos).toHaveBeenCalledWith(null);
  expect((screen.getByRole("button", { name: "Attach" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(screen.getByTitle(target.webRoot).textContent).toBe("game"));
  expect(mocks.cocos).toHaveBeenCalledTimes(2);
  expect(mocks.start).not.toHaveBeenCalled();
});

it("uses a one-time preview port to launch a verified local preview without saving a setting", async () => {
  mocks.cocos.mockResolvedValueOnce(ok([])).mockResolvedValue(ok([launch]));
  const { settings } = useProject.getState();
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  const field = screen.getByLabelText("Local preview port (HTTP)");
  expect(field.getAttribute("placeholder")).toBe("Automatic");
  fireEvent.change(field, { target: { value: "7456" } });
  expect(mocks.cocos).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(field, { key: "Enter" });
  const button = await screen.findByRole("button", { name: "Launch" });
  expect(mocks.cocos).toHaveBeenLastCalledWith(7456);
  expect(mocks.browser).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(mocks.browser).toHaveBeenCalledOnce());
  expect(mocks.cocos.mock.calls).toEqual([[null], [7456], [7456]]);
  expect(useProject.getState().settings).toBe(settings);
  await act(() => openAttachPopup("cocos"));
  expect(mocks.cocos).toHaveBeenLastCalledWith(null);
  expect((screen.getByLabelText("Local preview port (HTTP)") as HTMLInputElement).value).toBe("");
});

it("reselects an attached preview after adapter installation and ignores retries from a closed project", async () => {
  await openAttachPopup("cocos", undefined, 7456);
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  const { reselect } = mocks.start.mock.calls[0]![1] as { reselect: () => Promise<void> };
  mocks.cocos.mockResolvedValue(ok([{ ...preview, cocos: { ...target, webRoot: "/other" } }]));
  await act(reselect);
  expect(mocks.cocos.mock.calls).toEqual([[7456], [7456], [7456]]);
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
  act(() => {
    useOverlays.setState({ attach: null });
    useProject.setState({ project: null });
    useProject.setState({ project });
  });
  await act(reselect);
  expect(mocks.cocos).toHaveBeenCalledTimes(3);
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(useOverlays.getState().attach).toBeNull();
});

it("rechecks the manual port after browser selection and refuses a preview now owned by another project", async () => {
  const browsers = deferred<{ status: "ok"; data: [] }>();
  mocks.installed.mockReturnValueOnce(browsers.promise);
  mocks.cocos.mockResolvedValueOnce(ok([launch]));
  await openAttachPopup("cocos", undefined, 7456);
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Launch" }));
  expect(mocks.cocos).toHaveBeenCalledOnce();
  mocks.cocos.mockResolvedValueOnce(ok([{ ...launch, cocos: { ...target, webRoot: "/other" } }]));
  await act(async () => browsers.resolve({ status: "ok", data: [] }));
  expect(mocks.cocos.mock.calls).toEqual([[7456], [7456]]);
  expect(screen.getByRole("alert")).toHaveTextContent("browser preview changed");
  expect(screen.getByLabelText("Local preview port (HTTP)")).toHaveValue("7456");
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
  expect(mocks.browser).not.toHaveBeenCalled();
  expect(mocks.start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByTitle(target.webRoot);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  expect(mocks.cocos.mock.calls).toEqual([[7456], [7456], [7456], [7456]]);
});

it.each(
  [
    [],
    [launch],
    [{ ...preview, kind: "node" as const }],
    [{ ...preview, adapter: "other" }],
    [{ ...preview, pid: 215 }],
    [{ ...preview, host: "localhost" }],
    [{ ...preview, port: 9223 }],
    [{ ...preview, cocos: { ...target, type: "pwa-msedge" } }],
    [{ ...preview, cocos: { ...target, webRoot: "/other" } }],
    [{ ...preview, cocos: { ...target, url: target.url + "?scene=alt" } }],
    [{ ...preview, cocos: { ...target, urlFilter: "*" } }],
    [{ ...preview, cocos: { ...target, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" } }],
    [{ ...preview, cocos: { ...target, skipFiles: [] } }],
  ].map((rows) => ({ rows })),
)("requires a refresh when the selected browser target disappears or changes %#", async ({ rows }) => {
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  mocks.cocos.mockResolvedValueOnce(ok(rows));
  fireEvent.keyDown(screen.getByLabelText("Filter processes"), { key: "Enter" });
  expect(await screen.findByRole("alert")).toHaveTextContent("browser preview changed");
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(useOverlays.getState().attach?.processes).toEqual([]);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.browser).not.toHaveBeenCalled();
});

it("finds the selected tab despite a reordered process list", async () => {
  const url = target.url + "?scene=alt";
  const other = { ...preview, cocos: { ...target, url, urlFilter: url } };
  mocks.cocos.mockResolvedValueOnce(ok([preview, other])).mockResolvedValueOnce(ok([other, { ...preview }]));
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  expect(JSON.parse(mocks.start.mock.calls[0]![0]!.extraJson).url).toBe(target.url);
});

it.each(["cancel", "switch", "trust", "version", "remote", "replace"])(
  "drops a late browser recheck on %s",
  async (reason) => {
    await openAttachPopup("cocos");
    render(<DebuggerOverlays />);
    const pending = deferred<ReturnType<typeof ok>>();
    mocks.cocos.mockReturnValueOnce(pending.promise);
    const attach = screen.getByRole("button", { name: "Attach" });
    await act(async () => {
      fireEvent.click(attach);
      fireEvent.click(attach);
      fireEvent.keyDown(screen.getByLabelText("Filter processes"), { key: "Enter" });
    });
    expect(mocks.cocos).toHaveBeenCalledTimes(2);
    expect(attach).toBeDisabled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
    expect(screen.getByLabelText("Local preview port (HTTP)")).toBeDisabled();
    await act(async () => {
      if (reason === "cancel") fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      if (reason === "switch" || reason === "trust") {
        useProject.setState({ project: reason === "switch" ? null : { ...project, trusted: false } });
        useProject.setState({ project });
      }
      if (reason === "version")
        useProject.setState({ project: { ...project, cocos: { ...cocos, editorVersion: "3.8.9" } } });
      if (reason === "remote")
        useRemote.setState({ session: { root: project.root } as NonNullable<typeof oldSession> });
      if (reason === "replace") await openAttachPopup("unity");
      pending.resolve(ok([preview]));
    });
    if (reason === "replace") expect(useOverlays.getState().attach?.processes).toEqual([unity]);
    else expect(useOverlays.getState().attach).toBeNull();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.browser).not.toHaveBeenCalled();
  },
);

it("keeps the popup refreshable after a failed browser recheck", async () => {
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  mocks.cocos.mockRejectedValueOnce(new Error("Preview lookup failed"));
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Preview lookup failed");
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(useOverlays.getState().attach?.processes).toEqual([]);
  expect(mocks.start).not.toHaveBeenCalled();
});

it("discards stale rows while editing a port and lets an empty field restore automatic discovery", async () => {
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  const field = screen.getByLabelText("Local preview port (HTTP)");
  const refresh = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
  const attach = screen.getByRole("button", { name: "Attach" }) as HTMLButtonElement;
  for (const value of ["0", "65536", "3.5", "2e3", "localhost:7456", "http://external.invalid/"]) {
    fireEvent.change(field, { target: { value } });
    expect(screen.getByRole("alert").textContent).toBe("Enter a port between 1 and 65535.");
    expect(refresh.disabled).toBe(true);
    expect(attach.disabled).toBe(true);
    fireEvent.keyDown(field, { key: "Enter" });
  }
  expect(mocks.cocos).toHaveBeenCalledTimes(1);
  fireEvent.change(field, { target: { value: "7456" } });
  expect(attach.disabled).toBe(true);
  fireEvent.keyDown(screen.getByLabelText("Filter processes"), { key: "Enter" });
  expect(mocks.start).not.toHaveBeenCalled();
  fireEvent.click(refresh);
  await waitFor(() => expect(attach.disabled).toBe(false));
  expect(mocks.cocos).toHaveBeenLastCalledWith(7456);
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.click(refresh);
  await waitFor(() => expect(attach.disabled).toBe(false));
  expect(mocks.cocos).toHaveBeenLastCalledWith(null);
});

it("only accepts a manual port from the picker", async () => {
  await executeActionOrThrow("debug.attachCocos", { previewPort: 7456, port: 9222, url: target.url });
  expect(mocks.cocos).toHaveBeenCalledWith(null);
});

it("launches a debug browser when the preview has no CDP port", async () => {
  mocks.cocos.mockResolvedValue(ok([launch]));
  mocks.installed.mockResolvedValue({ status: "ok", data: [{ id: "edge" }] });
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Launch" }));
  await waitFor(() =>
    expect(mocks.browser).toHaveBeenCalledWith(
      expect.objectContaining({
        request: "launch",
        adapter: "js-debug",
        extraJson: expect.not.stringContaining('"port"'),
      }),
      { runConfig: undefined, reselect: expect.any(Function) },
    ),
  );
  expect(JSON.parse(mocks.browser.mock.calls[0]![0]!.extraJson)).toMatchObject({ type: "pwa-msedge" });
  expect(mocks.start).not.toHaveBeenCalled();
});

it("rediscovers the manual port on Rerun and drops a preview now belonging to another project", async () => {
  mocks.cocos.mockResolvedValue(ok([launch]));
  await openAttachPopup("cocos", undefined, 7456);
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Launch" }));
  await waitFor(() => expect(mocks.browser).toHaveBeenCalledOnce());
  const { reselect } = mocks.browser.mock.calls[0]![1] as { reselect: () => Promise<void> };
  mocks.cocos.mockResolvedValue(ok([{ ...launch, cocos: { ...target, webRoot: "/other" } }]));
  await act(reselect);
  expect(mocks.cocos.mock.calls).toEqual([[7456], [7456], [7456]]);
  expect(screen.getByLabelText("Local preview port (HTTP)")).toHaveValue("7456");
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
  expect(mocks.browser).toHaveBeenCalledOnce();
  expect(mocks.start).not.toHaveBeenCalled();
});

it("keeps the Windows Edge debug pipe open only when launching a new Edge preview", async () => {
  const { os } = usePlatform.getState();
  const args = async (p: CocosProcess) => JSON.parse((await attachConfig(p, "/game")).extraJson!).runtimeArgs;
  try {
    usePlatform.setState({ os: "windows" });
    mocks.installed.mockResolvedValue({ status: "ok", data: [{ id: "edge" }] });
    expect(await args(launch)).toEqual(creatorDebug.windowsEdgeLaunchArgs);
    expect(await args({ ...preview, cocos: { ...target, type: creatorDebug.browserEdge } })).toBeUndefined();
    mocks.installed.mockResolvedValue({ status: "ok", data: [{ id: "chrome" }] });
    expect(await args(launch)).toBeUndefined();
    usePlatform.setState({ os: "linux" });
    expect(await args({ ...launch, cocos: { ...target, type: creatorDebug.browserEdge } })).toBeUndefined();
  } finally {
    usePlatform.setState({ os });
  }
});

it("respects an installed browser preference and never switches an existing CDP target", async () => {
  mocks.installed.mockResolvedValue({ status: "ok", data: [{ id: "chrome" }, { id: "edge" }] });
  const edge = { ...launch, cocos: { ...target, type: "pwa-msedge" } };
  expect(JSON.parse((await attachConfig(edge, "/game")).extraJson!).type).toBe("pwa-msedge");
  mocks.installed.mockResolvedValue({ status: "ok", data: [{ id: "edge" }] });
  expect(JSON.parse((await attachConfig(preview, "/game")).extraJson!).type).toBe("pwa-chrome");
  expect(mocks.installed).toHaveBeenCalledOnce();
});

it("keeps Unity and Cocos attach popups strictly isolated", async () => {
  mocks.unity.mockResolvedValue(ok([unity, preview]));
  await openAttachPopup("unity");
  render(<DebuggerOverlays />);
  expect(screen.getByText("Unity Editor")).toBeTruthy();
  expect(screen.queryByLabelText("Local preview port (HTTP)")).toBeNull();
  expect(screen.queryByText(preview.name)).toBeNull();
  expect(mocks.cocos).not.toHaveBeenCalled();
});

it("uses a validated browser WebSocket and the selected project's source root for Edge", async () => {
  const ws = "ws://127.0.0.1:9320/devtools/browser/abc";
  const row = {
    ...preview,
    port: null,
    host: null,
    cocos: { ...target, type: "pwa-msedge", webSocketDebuggerUrl: ws, webRoot: "D:\\demo", sourceMaps: false },
  };
  const config = await attachConfig(row, "D:/demo");
  expect(config).toMatchObject({ adapter: "js-debug", cwd: "D:/demo", request: "attach" });
  expect(JSON.parse(config.extraJson!)).toMatchObject({
    type: "pwa-msedge",
    inspectUri: ws,
    webSocketDebuggerUrl: ws,
    address: "127.0.0.1",
    port: 9320,
    webRoot: "D:/demo",
    sourceMaps: false,
  });
});

it("keeps Creator targets out of generic attach and other processes out of Creator", async () => {
  const child: AttachableProcess = { ...unity, pid: 56, kind: "node", adapter: "js-debug" };
  mocks.generic.mockResolvedValue(ok([child, preview]));
  await openAttachPopup();
  expect(useOverlays.getState().attach?.processes).toEqual([child]);
  const gameView = { ...preview, cocos: { ...target, type: creatorDebug.gameView.adapterType } };
  const missingTarget = { ...launch, cocos: undefined };
  mocks.cocos.mockResolvedValue(ok([unity, child, gameView, preview, missingTarget]));
  await openAttachPopup("cocos");
  expect(useOverlays.getState().attach?.processes).toEqual([preview]);
});

it("exposes native attachment in action search only for Creator projects", async () => {
  const action = getAction("debug.attachCocos")!;
  expect(action).toMatchObject({
    title: "Attach to Cocos Creator Process",
    category: "Run",
    icon: "debug",
    when: "projectOpen",
    visibleWhen: "cocos.previewAvailable",
  });
  expect(action.hidden).not.toBe(true);
  expect(isActionVisible(action)).toBe(false);
  setContext("cocos.previewAvailable", true);
  try {
    expect(isActionVisible(action)).toBe(true);
    await executeActionOrThrow("debug.attachCocos");
  } finally {
    clearContext("cocos.previewAvailable");
  }
  expect(useOverlays.getState().attach?.processes).toEqual([preview]);
  expect(mocks.start).not.toHaveBeenCalled();
  render(<DebuggerOverlays />);
  fireEvent.keyDown(screen.getByLabelText("Filter processes"), { key: "Enter" });
  await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
});

it("keeps the native run configuration when the target list is refreshed", async () => {
  const runConfig = {
    id: "cocos-preview",
    kind: "cocos-preview",
    name: "Cocos Creator Browser Preview",
    command: "",
    args: [],
    debugAdapter: null,
  };
  await executeActionOrThrow("debug.attachCocos", runConfig);
  render(<DebuggerOverlays />);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(useOverlays.getState().attach?.processes).toEqual([preview]));
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(mocks.start).toHaveBeenCalledWith(expect.anything(), {
      rerunnable: false,
      runConfig,
      reselect: expect.any(Function),
    }),
  );
});

it("keeps other projects out of the picker and distinguishes tabs sharing a browser", async () => {
  const other = { ...preview, cocos: { ...target, webRoot: "/other", url: "http://localhost:7499/" } };
  const sceneUrl = target.url + "?scene=second";
  const second = { ...preview, cocos: { ...target, url: sceneUrl, urlFilter: sceneUrl } };
  mocks.cocos.mockResolvedValue(ok([other, preview, second]));
  await executeActionOrThrow("debug.attachCocos", { url: other.cocos.url, webRoot: "/other" });
  const list = useOverlays.getState().attach!.processes!;
  expect(list).toEqual([preview, second]);
  expect(new Set(attachRows(list, "").map((row) => row.key)).size).toBe(3);
  expect(attachRows(list, "/game second")).toHaveLength(2);
  expect(attachRows(list, "/other")).toHaveLength(0);
});

it.each([
  null,
  { ...project, cocos: null },
  { ...project, unity: {} },
  { ...project, unreal: {} },
  { ...project, trusted: false },
])("rejects Cocos requests outside a trusted Creator project (%#)", async (value) => {
  useProject.setState({ project: value as ProjectInfo | null });
  expect(await executeAction("debug.attachCocos", target)).toBe(false);
  await openAttachPopup("cocos");
  expect(useOverlays.getState().attach).toBeNull();
  expect(mocks.cocos).not.toHaveBeenCalled();
});

it("drops a pending response if the project closes and reopens at the same path", async () => {
  const pending = deferred<ReturnType<typeof ok>>();
  mocks.cocos.mockReturnValueOnce(pending.promise);
  const request = openAttachPopup("cocos");
  useProject.setState({ project: null });
  useProject.setState({ project });
  pending.resolve(ok([preview]));
  await request;
  expect(useOverlays.getState().attach).toBeNull();
});

it("closes the picker when a Unity marker takes precedence before the click", async () => {
  await openAttachPopup("cocos");
  render(<DebuggerOverlays />);
  act(() => useProject.setState({ project: { ...project, unity: {} } as ProjectInfo }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.start).not.toHaveBeenCalled();
});

it.each([
  { cocos: undefined },
  { adapter: "unexpected" },
  { cocos: { ...target, type: "pwa-node" } },
  { cocos: { ...target, webRoot: "/other" } },
  { cocos: { ...target, urlFilter: "*" } },
  { cocos: { ...target, url: "http://127.0.0.1.invalid:7456/", urlFilter: "http://127.0.0.1.invalid:7456/" } },
  { cocos: { ...target, url: "http://2130706433:7456/", urlFilter: "http://2130706433:7456/" } },
  { cocos: { ...target, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab" } },
  { cocos: { ...target, webSocketDebuggerUrl: "ws://example.invalid:9222/devtools/browser/abc" } },
  { host: "external.invalid" },
  { port: 65536 },
])("rejects malformed attach data %o", async (change) => {
  await expect(attachConfig({ ...preview, ...change }, "/game")).rejects.toThrow();
});
