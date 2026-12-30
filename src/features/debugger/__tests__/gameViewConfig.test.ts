import { afterEach, expect, it, vi } from "vitest";
import type { CocosProcess, LaunchConfig } from "@/platform/ipc";
import config from "../../../../crates/ide-dap/src/cocos_debug.json";
import { attachConfig, isCocosGameView, isCreatorLaunch } from "../attach";
import { isBrowserSession, isGameViewAttach, isNodeLaunch } from "../browser";
import { handleDebugEvent, pausedThread, resetSessions, startSession, stopSession, useDebug } from "../state";
import { sessionTabs } from "../ui/sessionTabs";

const ipc = vi.hoisted(() => ({
  debugStart: vi.fn(async (_launch: LaunchConfig) => ({ status: "ok", data: 10 })),
  debugResume: vi.fn(async (_id: number, _thread: number) => ({ status: "ok", data: null })),
  debugStop: vi.fn(async (_id: number) => ({ status: "ok", data: null })),
  debugStackTrace: vi.fn(async (_id: number, _thread: number) => ({ status: "ok", data: [] })),
  debugThreads: vi.fn(async () => ({ status: "ok", data: [{ id: 0, name: "main" }] })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const root = "D:/Games/Space Demo";
const script = "D:/Creator/resources/app.asar/builtin/scene/dist/script/3d/preload/web/preview.js";
const prefix = "packages://scene/static/template/3d-webview.html?url=";
const url = prefix + encodeURIComponent(script.replaceAll("/", "\\"));
const socket = "ws://127.0.0.1:9231/devtools/page/7A773D65";
const target = {
  type: config.gameView.adapterType,
  webRoot: root,
  url,
  urlFilter: url,
  webSocketDebuggerUrl: socket,
  sourceMaps: true,
  skipFiles: [],
  timeout: config.attachTimeoutMs,
};
const view: CocosProcess = {
  kind: "cocos",
  pid: 47,
  adapter: config.debugAdapter,
  host: "127.0.0.1",
  port: 9231,
  name: config.gameView.displayName,
  commandLine: root,
  cocos: target,
};

afterEach(() => {
  useDebug.setState({ sessions: {}, active: null });
  resetSessions();
  vi.clearAllMocks();
});

it("attaches to the individual Game View page and maps only the project's generated editor scripts", async () => {
  expect(isCocosGameView(view)).toBe(true);
  expect(isCreatorLaunch(view)).toBe(false);
  expect(isCreatorLaunch({ ...view, port: null, cocos: { ...target, webSocketDebuggerUrl: null } })).toBe(false);
  const launch = await attachConfig(view, "D:\\Games\\Space Demo");
  expect(launch).toMatchObject({ adapter: "js-debug", request: "attach", cwd: root, program: null, env: {}, args: [] });
  expect(JSON.parse(launch.extraJson!)).toEqual({
    type: "pwa-node",
    __cocosGameView: { pid: 47, port: 9231, url },
    websocketAddress: socket,
    sourceMaps: true,
    outFiles: [root + "/temp/programming/packer-driver/targets/editor/**/*.js"],
    autoAttachChildProcesses: false,
    attachExistingChildren: false,
    restart: false,
    continueOnAttach: true,
  });
  expect(isGameViewAttach(launch)).toBe(true);
  expect(isBrowserSession(launch)).toBe(false);
  expect(isNodeLaunch(launch)).toBe(false);
});

it.each([script, "file:///" + script, script.replace("Creator", "Creator Preview")])(
  "accepts a local preview preload at %s",
  async (path) => {
    const local = prefix + encodeURIComponent(path);
    const launch = await attachConfig({ ...view, cocos: { ...target, url: local, urlFilter: local } }, root);
    expect(JSON.parse(launch.extraJson!).websocketAddress).toBe(socket);
  },
);

it.each([
  prefix + script.replace("preload/web/preview.js", "preload.js"),
  prefix + "https://example.invalid/" + script,
  prefix + "file://remote/" + script,
  prefix + encodeURIComponent("\\\\host\\share\\" + script),
  prefix + "relative/" + script,
  prefix + script.slice(2),
  prefix + script.replace("Creator/", "Creator/../"),
  prefix + script.replace("Creator/", "Creator//"),
  prefix + script.replace("Creator/", "Creator:alt/"),
  prefix + script.replace("Creator/", "Creator%00/"),
  prefix + script.replace("Creator/", "Creator%7F/"),
  prefix + "%xx" + script,
  prefix + "%00" + script,
  prefix + encodeURIComponent(encodeURIComponent(script)),
  "https://example.invalid/?url=" + script,
  url + "&url=" + script,
  url + "&mode=scene",
  url + "#other",
])("rejects unrelated or ambiguous Creator webviews at %s", async (invalid) => {
  await expect(
    attachConfig({ ...view, cocos: { ...target, url: invalid, urlFilter: invalid } }, root),
  ).rejects.toThrow();
});

it.each([
  null,
  "",
  socket.replace("/page/", "/browser/"),
  socket.replace("127.0.0.1", "localhost"),
  socket.replace("127.0.0.1", "example.invalid"),
  socket.replace("127.0.0.1", "user@127.0.0.1"),
  socket.replace("9231", "9232"),
  socket.replace("9231", "09231"),
  socket.replace("ws:", "wss:"),
  socket.replace("7A773D65", ""),
  socket + "/next",
  socket + "?redirect",
  socket + "#anchor",
  socket + "%0d",
])("rejects an invalid or non-page socket %s", async (invalid) => {
  const p = { ...view, cocos: { ...target, webSocketDebuggerUrl: invalid } };
  await expect(attachConfig(p, root)).rejects.toThrow();
});

it.each([
  { pid: 0 },
  { pid: -1 },
  { port: null },
  { port: 0 },
  { port: 65536 },
  { port: 9231.5 },
  { host: null },
  { host: "localhost" },
  { adapter: "debugpy" },
  { cocos: { ...target, type: config.browserChrome } },
  { cocos: { ...target, urlFilter: "*" } },
  { cocos: { ...target, webRoot: "D:/Others" } },
])("rejects invalid Game View process details %j", async (change) => {
  await expect(attachConfig({ ...view, ...change }, root)).rejects.toThrow();
});

it.each(["relative", "//other/share", "D:/Games/../Other"])(
  "rejects a nonlocal or ambiguous project at %s",
  async (webRoot) => {
    await expect(attachConfig({ ...view, cocos: { ...target, webRoot } }, webRoot)).rejects.toThrow();
  },
);

it("selects the page child, resumes paused thread zero before detaching and can attach again", async () => {
  const launch = await attachConfig(view, root);
  await startSession(launch, { rerunnable: false });
  handleDebugEvent(11, { kind: "started", name: "Game View", adapter: "js-debug", parent: 10 });
  expect(useDebug.getState().active).toBe(11);
  const sessions = Object.values(useDebug.getState().sessions);
  expect(sessionTabs(sessions)).toMatchObject([{ session: { id: 11 }, owner: 10, child: false }]);
  expect(useDebug.getState().sessions[10]!.launch).toBeNull();

  handleDebugEvent(11, {
    kind: "stopped",
    threadId: 0,
    reason: "breakpoint",
    allThreadsStopped: true,
    description: null,
  });
  expect(pausedThread(useDebug.getState().sessions[11]!)).toBe(0);
  expect(ipc.debugStackTrace).toHaveBeenCalledWith(11, 0);
  await stopSession(10);
  expect(ipc.debugResume).toHaveBeenCalledWith(11, 0);
  expect(ipc.debugResume).toHaveBeenCalledBefore(ipc.debugStop);
  expect(ipc.debugStop).toHaveBeenCalledWith(10);
  handleDebugEvent(11, { kind: "terminated" });
  handleDebugEvent(10, { kind: "terminated" });

  ipc.debugStart.mockImplementationOnce(async () => {
    handleDebugEvent(20, { kind: "started", name: launch.name, adapter: "js-debug", parent: null });
    handleDebugEvent(21, { kind: "started", name: "Game View", adapter: "js-debug", parent: 20 });
    return { status: "ok", data: 20 };
  });
  await startSession(launch, { rerunnable: false });
  expect(useDebug.getState().active).toBe(21);
  await stopSession(21);
  expect(ipc.debugResume).toHaveBeenCalledTimes(1);
  expect(ipc.debugStop).toHaveBeenLastCalledWith(20);
});

it("still stops the adapter if the page is already gone when resuming", async () => {
  await startSession(await attachConfig(view, root), { rerunnable: false });
  handleDebugEvent(11, { kind: "started", name: "Game View", adapter: "js-debug", parent: 10 });
  handleDebugEvent(11, {
    kind: "stopped",
    threadId: 0,
    reason: "breakpoint",
    allThreadsStopped: true,
    description: null,
  });
  ipc.debugResume.mockRejectedValueOnce(new Error("Page closed"));
  await stopSession(11);
  expect(ipc.debugResume).toHaveBeenCalledWith(11, 0);
  expect(ipc.debugStop).toHaveBeenCalledWith(10);
});

it("keeps an ordinary Node attach separate from the embedded page", async () => {
  const { cocos: _target, ...process } = view;
  const node = await attachConfig({ ...process, kind: "node" }, root);
  expect(isGameViewAttach(node)).toBe(false);
  expect(isGameViewAttach({ ...node, extraJson: JSON.stringify({ type: "pwa-node", websocketAddress: socket }) })).toBe(
    false,
  );
  await startSession(node, { rerunnable: false });
  handleDebugEvent(11, { kind: "started", name: "Node", adapter: "js-debug", parent: 10 });
  expect(useDebug.getState().active).toBe(10);
  expect(sessionTabs(Object.values(useDebug.getState().sessions))).toHaveLength(2);
});
