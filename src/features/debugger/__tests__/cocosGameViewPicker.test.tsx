import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CocosProcess, CocosGameView, ProjectInfo } from "@/platform/ipc";
import { executeActionOrThrow } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { cocos } from "@/test/cocos";
import { deferred } from "@/test/deferred";
import debug from "../../../../crates/ide-dap/src/cocos_debug.json";
import creator from "@/platform/cocosDebug.json";
import { openAttachPopup } from "../attachPopup";
import { registerDebugActions } from "../actions";
import { DebuggerOverlays } from "../ui/Overlays";
import { useOverlays } from "../ui/popoverStore";

const host = vi.hoisted(() => ({
  check: vi.fn(),
  launch: vi.fn(),
  choose: vi.fn(),
  attach: vi.fn(),
  browser: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugCocosGameView: host.check,
      debugStartCocosGameView: host.launch,
      debugCocosProcesses: host.browser,
    },
  };
});
vi.mock("@/platform/choosePath", async (original) => ({
  ...(await original<typeof import("@/platform/choosePath")>()),
  choosePath: host.choose,
}));
vi.mock("../state", async (original) => ({
  ...(await original<typeof import("../state")>()),
  startSession: host.attach,
  startBrowserSession: host.browser,
}));

const project = { root: "D:/game", trusted: true, cocos } as ProjectInfo;
const editor = "D:/Creator/CocosCreator.exe";
const game = debug.gameView;
const url =
  game.templateUrl +
  "?" +
  game.preloadParameter +
  "=" +
  encodeURIComponent("D:/Creator/resources/app.asar" + game.previewScriptSuffix);
const target = {
  type: game.adapterType,
  webRoot: project.root,
  url,
  urlFilter: url,
  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/7A773D65",
  sourceMaps: true,
  skipFiles: [],
  timeout: debug.attachTimeoutMs,
};
const row: CocosProcess = {
  pid: 317,
  kind: "cocos",
  adapter: debug.debugAdapter,
  host: game.debugHost,
  port: 9222,
  name: game.displayName,
  commandLine: project.root,
  cocos: target,
};
const ok = (state: CocosGameView["state"], target: CocosProcess | null = null, editorPath: string | null = editor) => ({
  status: "ok" as const,
  data: { state, target, editorPath },
});
const ready = ok("ready", row);
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) =>
  act(async () => {
    fireEvent.click(button(name));
  });
const start = creator.gameViewPicker.start;
const show = async () => {
  await openAttachPopup("cocos-game-view");
  render(<DebuggerOverlays />);
};
const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(game.pollIntervalMs);
  });
const oldSession = useRemote.getState().session;
const oldOs = usePlatform.getState().os;
let dispose: () => void;

beforeEach(() => {
  vi.resetAllMocks();
  dispose = registerDebugActions();
  setContext("projectOpen", true);
  useProject.setState({ project, opening: false });
  usePlatform.setState({ os: "linux" });
  host.check.mockResolvedValue(ready);
  host.attach.mockResolvedValue(1);
  host.launch.mockResolvedValue(ok("waiting"));
});

afterEach(() => {
  cleanup();
  dispose();
  clearContext("projectOpen");
  useOverlays.setState({ attach: null });
  useProject.setState({ project: null });
  useRemote.setState({ session: oldSession });
  usePlatform.setState({ os: oldOs });
  vi.useRealTimers();
});

it("offers a verified Game View without browser controls and preserves the selected run configuration", async () => {
  const runConfig = {
    id: "selected",
    kind: creator.gameViewConfiguration.id,
    name: game.displayName,
    command: "",
    args: [],
    debugAdapter: null,
  };
  await executeActionOrThrow(creator.attachGameView, runConfig);
  render(<DebuggerOverlays />);
  const dialog = screen.getByRole("dialog", { name: creator.gameViewPicker.title });
  expect(dialog).toHaveTextContent(project.root);
  expect(dialog).toHaveTextContent(editor);
  expect(dialog).toHaveTextContent("317");
  expect(screen.queryByLabelText("Local preview port (HTTP)")).toBeNull();
  expect(host.check).toHaveBeenCalledOnce();
  await click("Attach");
  expect(host.check).toHaveBeenCalledTimes(2);
  expect(host.attach).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      request: "attach",
      name: "Cocos Creator Game View (317)",
      cwd: project.root,
      extraJson: expect.stringContaining(target.webSocketDebuggerUrl),
    }),
    { rerunnable: false, runConfig, reselect: expect.any(Function) },
  );
  expect(host.browser).not.toHaveBeenCalled();
  expect(host.launch).not.toHaveBeenCalled();
  expect(useOverlays.getState().attach).toBeNull();
});

it("requests a new Game View after adapter installation without replaying the old socket", async () => {
  await show();
  await click("Attach");
  const { reselect } = host.attach.mock.calls[0]![1] as { reselect: () => Promise<void> };
  host.check.mockResolvedValue(ok("unavailable"));
  await act(reselect);
  expect(host.check).toHaveBeenCalledTimes(3);
  expect(button("Attach")).toBeDisabled();
  act(() => {
    useOverlays.setState({ attach: null });
    useProject.setState({ project: { ...project, root: "D:/other" } });
  });
  await act(reselect);
  expect(host.check).toHaveBeenCalledTimes(3);
  expect(host.attach).toHaveBeenCalledOnce();
  expect(useOverlays.getState().attach).toBeNull();
});

it.each([
  ["needsRestart", "Save your work"],
  ["unsupported", "Windows only"],
  ["ambiguous", "More than one"],
  ["unavailable", "Game View is unavailable"],
] as const)("explains %s and only allows refresh or cancel", async (state, hint) => {
  host.check.mockResolvedValueOnce(ok(state, row));
  await show();
  expect(screen.getByRole("status")).toHaveTextContent(hint);
  expect(screen.queryByRole("button", { name: start })).toBeNull();
  expect(button("Attach")).toBeDisabled();
  await click("Refresh");
  expect(button("Attach")).toBeEnabled();
  expect(host.launch).not.toHaveBeenCalled();
});

it.each([
  { ...row, kind: "node" as const },
  { ...row, cocos: { ...target, type: debug.browserChrome } },
  { ...row, cocos: { ...target, webRoot: "D:/other" } },
  { ...row, cocos: { ...target, webSocketDebuggerUrl: null } },
])("rejects an unrelated or incomplete Game View row %#", async (other) => {
  host.check.mockResolvedValueOnce(ok("ready", other));
  await show();
  expect(button("Attach")).toBeDisabled();
  expect(useOverlays.getState().attach?.processes).toEqual([]);
});

it.each([
  { ...row, pid: 420 },
  { ...row, port: 9333 },
  { ...row, cocos: { ...target, webSocketDebuggerUrl: target.webSocketDebuggerUrl + "2" } },
  { ...row, cocos: { ...target, url: target.url + "2" } },
  { ...row, cocos: { ...target, webRoot: "D:/other" } },
])("requires a new choice if the target changed before attaching %#", async (other) => {
  await show();
  host.check.mockResolvedValueOnce(ok("ready", other));
  await click("Attach");
  expect(screen.getByRole("alert")).toHaveTextContent("target changed");
  expect(host.attach).not.toHaveBeenCalled();
});

it.each(["cancel", "switch", "trust", "version", "remote", "unity"])("drops a late recheck on %s", async (reason) => {
  await show();
  const pending = deferred<typeof ready>();
  host.check.mockReturnValueOnce(pending.promise);
  await click("Attach");
  expect(button("Attach")).toBeDisabled();
  expect(button("Refresh")).toBeDisabled();
  await act(async () => {
    if (reason === "cancel") fireEvent.click(button("Cancel"));
    if (reason === "switch") {
      useProject.setState({ project: null });
      useProject.setState({ project });
    }
    if (reason === "trust") useProject.setState({ project: { ...project, trusted: false } });
    if (reason === "version")
      useProject.setState({ project: { ...project, cocos: { ...cocos, editorVersion: "3.8.9" } } });
    if (reason === "remote") useRemote.setState({ session: { root: project.root } as NonNullable<typeof oldSession> });
    if (reason === "unity") useProject.setState({ project: { ...project, unity: {} } as ProjectInfo });
    pending.resolve(ready);
  });
  expect(useOverlays.getState().attach).toBeNull();
  expect(host.attach).not.toHaveBeenCalled();
});

it("discards a stale initial discovery even when the same project reopens", async () => {
  const pending = deferred<typeof ready>();
  host.check.mockReturnValueOnce(pending.promise);
  const first = openAttachPopup("cocos-game-view");
  await openAttachPopup("cocos-game-view");
  expect(host.check).toHaveBeenCalledOnce();
  useProject.setState({ project: null });
  useProject.setState({ project });
  pending.resolve(ready);
  await first;
  expect(useOverlays.getState().attach).toBeNull();
});

it.each([null, { ...project, trusted: false }, { ...project, cocos: null }])(
  "does not probe an ineligible project %#",
  async (value) => {
    useProject.setState({ project: value });
    await openAttachPopup("cocos-game-view");
    expect(host.check).not.toHaveBeenCalled();
    expect(useOverlays.getState().attach).toBeNull();
  },
);

it("does not probe a remote project", async () => {
  useRemote.setState({ session: { root: project.root } as NonNullable<typeof oldSession> });
  await openAttachPopup("cocos-game-view");
  expect(host.check).not.toHaveBeenCalled();
  expect(useOverlays.getState().attach).toBeNull();
});

it("offers the same verified executable after the user closes the project and refreshes", async () => {
  host.check.mockResolvedValueOnce(ok("needsRestart")).mockResolvedValue(ok("notRunning", null, null));
  await show();
  await click("Refresh");
  expect(host.launch).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toHaveTextContent(editor);
  await click(start);
  expect(host.choose).not.toHaveBeenCalled();
  expect(host.launch).toHaveBeenCalledExactlyOnceWith(editor);
});

it("uses the native executable picker only on request, then waits for the preview without relaunching", async () => {
  vi.useFakeTimers();
  host.check.mockResolvedValue(ok("notRunning", null, null));
  host.choose.mockResolvedValue("D:\\Creator\\CocosCreator.exe");
  await show();
  expect(host.choose).not.toHaveBeenCalled();
  await click(start);
  expect(host.choose).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ directory: false, title: "Select CocosCreator.exe" }),
  );
  expect(host.launch).toHaveBeenCalledExactlyOnceWith(editor);
  expect(screen.getByRole("status")).toHaveTextContent("in-editor preview");
  await tick();
  expect(screen.queryByRole("button", { name: start })).toBeNull();
  expect(button("Attach")).toBeDisabled();
  host.check.mockResolvedValue(ready);
  await tick();
  expect(button("Attach")).toBeEnabled();
  expect(host.launch).toHaveBeenCalledOnce();
  expect(host.attach).not.toHaveBeenCalled();
});

it.each([null, "D:/Other.exe", "//host/tools/CocosCreator.exe", "./CocosCreator.exe"])(
  "does not start from an invalid or cancelled file selection %j",
  async (path) => {
    host.check.mockResolvedValue(ok("notRunning", null, null));
    host.choose.mockResolvedValue(path);
    await show();
    await click(start);
    expect(host.launch).not.toHaveBeenCalled();
    expect(button(start)).toBeEnabled();
  },
);

it("never starts Creator if a process appears while the file picker is open", async () => {
  host.check.mockResolvedValueOnce(ok("notRunning", null, null));
  host.choose.mockResolvedValue(editor);
  await show();
  await click(start);
  expect(button("Attach")).toBeEnabled();
  expect(host.launch).not.toHaveBeenCalled();
});

it("reuses the verified executable and blocks repeated starts across popup changes", async () => {
  host.check.mockResolvedValue(ok("notRunning"));
  const pending = deferred<typeof ready>();
  host.launch.mockReturnValueOnce(pending.promise);
  await show();
  await click(start);
  expect(screen.queryByRole("button", { name: start })).toBeNull();
  expect(button("Attach")).toBeDisabled();
  await click("Cancel");
  await act(async () => {
    await openAttachPopup("cocos-game-view");
  });
  await click(start);
  expect(host.choose).not.toHaveBeenCalled();
  expect(host.launch).toHaveBeenCalledExactlyOnceWith(editor);
  await act(async () => pending.resolve(ready));
  expect(button("Attach")).toBeEnabled();
});

it("avoids concurrent probes, abandons pending replies on cancel and stops polling", async () => {
  vi.useFakeTimers();
  host.check.mockResolvedValueOnce(ok("waiting"));
  await show();
  const pending = deferred<typeof ready>();
  host.check.mockReturnValueOnce(pending.promise);
  await tick();
  await tick();
  expect(button("Refresh")).toBeDisabled();
  expect(host.check).toHaveBeenCalledTimes(2);
  await click("Cancel");
  await act(async () => pending.resolve(ready));
  await tick();
  expect(useOverlays.getState().attach).toBeNull();
  expect(host.check).toHaveBeenCalledTimes(2);
});

it.each(["startup", "probe"])("enforces the same deadline while a %s request is pending", async (phase) => {
  vi.useFakeTimers();
  const pending = deferred<typeof ready>();
  if (phase === "startup") {
    host.check.mockResolvedValue(ok("notRunning"));
    host.launch.mockReturnValueOnce(pending.promise);
    await show();
    await click(start);
  } else {
    host.check.mockResolvedValueOnce(ok("waiting")).mockReturnValueOnce(pending.promise);
    await show();
    await tick();
  }
  expect(button("Refresh")).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(game.startupTimeoutMs);
  });
  expect(screen.getByRole("alert")).toHaveTextContent("did not become ready");
  expect(button("Refresh")).toBeEnabled();
  await act(async () => pending.resolve(ready));
  expect(button("Attach")).toBeDisabled();
  expect(host.attach).not.toHaveBeenCalled();
  host.check.mockResolvedValue(ready);
  await click("Refresh");
  expect(button("Attach")).toBeEnabled();
});

it("stops at the configured timeout and allows an explicit refresh", async () => {
  vi.useFakeTimers();
  host.check.mockResolvedValueOnce(ok("waiting"));
  await show();
  vi.setSystemTime(Date.now() + game.startupTimeoutMs);
  await tick();
  expect(screen.getByRole("alert")).toHaveTextContent("did not become ready");
  await tick();
  expect(host.check).toHaveBeenCalledOnce();
  await click("Refresh");
  expect(button("Attach")).toBeEnabled();
});

it("explains unsupported editor settings on Windows", async () => {
  usePlatform.setState({ os: "windows" });
  host.check.mockResolvedValueOnce(ok("unsupported"));
  await show();
  expect(screen.getByRole("status")).toHaveTextContent("supported Cocos Creator installation");
  expect(screen.queryByText(/Windows only/)).toBeNull();
});

it("discards a path chosen for the previous project", async () => {
  host.check.mockResolvedValue(ok("notRunning", null, null));
  const selected = deferred<string>();
  host.choose.mockReturnValueOnce(selected.promise);
  await show();
  await click(start);
  await act(async () => {
    useProject.setState({ project: { ...project, root: "D:/another" } });
    selected.resolve(editor);
  });
  expect(host.check).toHaveBeenCalledOnce();
  expect(host.launch).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("drops the stale target if the pre-attach check fails", async () => {
  await show();
  host.check.mockRejectedValueOnce(new Error("The editor closed"));
  await click("Attach");
  expect(screen.getByRole("alert")).toHaveTextContent("The editor closed");
  expect(screen.queryByText(/Game View is ready/)).toBeNull();
  expect(button("Attach")).toBeDisabled();
  expect(host.attach).not.toHaveBeenCalled();
  await click("Refresh");
  expect(button("Attach")).toBeEnabled();
});

it("rechecks once when Attach is activated twice", async () => {
  await show();
  const pending = deferred<typeof ready>();
  host.check.mockReturnValueOnce(pending.promise);
  const accept = button("Attach");
  await act(async () => {
    fireEvent.click(accept);
    fireEvent.click(accept);
    pending.resolve(ready);
  });
  expect(host.check).toHaveBeenCalledTimes(2);
  expect(host.attach).toHaveBeenCalledOnce();
});

it("releases the scheduled check when the dialog closes", async () => {
  vi.useFakeTimers();
  host.check.mockResolvedValueOnce(ok("waiting"));
  await show();
  await click("Cancel");
  await tick();
  expect(host.check).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps discovery failures visible and allows retrying without starting a process", async () => {
  host.check.mockRejectedValueOnce(new Error("Probe failed"));
  await show();
  expect(screen.getByRole("alert")).toHaveTextContent("Probe failed");
  await click("Refresh");
  expect(button("Attach")).toBeEnabled();
  expect(host.launch).not.toHaveBeenCalled();
});
