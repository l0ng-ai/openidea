import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { RemoteTarget } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { chooseProjectWindow, openPolicy, openRemoteProject, projectWindowOverride } from "./projectWindow";
import { ask } from "./messages";
import { commands } from "@/platform/ipc";

const windowOpenRemote = vi.fn();
const windowGroupJoin = vi.fn();
const remoteWindow = vi.hoisted(() => ({ value: false }));
const webMode = vi.hoisted(() => ({ value: false }));
vi.mock("./messages", () => ({ ask: vi.fn() }));
vi.mock("@/platform/webBridge", () => ({
  isWebMode: () => webMode.value,
}));
vi.mock("@/platform/remote", () => ({
  isRemoteWindow: () => remoteWindow.value,
  connectRemote: vi.fn(),
}));
vi.mock("@/platform/ipc", () => ({
  call: (p: unknown) => p,
  isTauri: () => true,
  commands: {
    settingsSet: vi.fn(async () => ({ general: { openProjectIn: "attach" } })),
    windowOpenRemote: (...a: unknown[]) => windowOpenRemote(...a),
    windowGroupJoin: (...a: unknown[]) => windowGroupJoin(...a),
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  remoteWindow.value = false;
  webMode.value = false;
  useProject.setState({
    project: { root: "/a", name: "A", settings: {}, trusted: true, isGit: false },
    settings: {},
    lightEdit: false,
  });
});
it("offers attach for this open; Don't ask again remembers it", async () => {
  const button = "attach";
  vi.mocked(ask).mockResolvedValue({ button, checked: true });
  expect(await chooseProjectWindow("B")).toBe(button);
  const prompt = vi.mocked(ask).mock.calls[0]![0];
  expect(prompt.buttons.map((b) => b.id)).toEqual(["cancel", "attach", "tab", "new", "same"]);
  expect(prompt.buttons.filter((b) => b.primary).map((b) => b.id)).toEqual(["same"]);
  expect(commands.settingsSet).toHaveBeenCalledWith("global", "general.openProjectIn", JSON.stringify("attach"));
  expect(openPolicy()).toBe("attach");
});
it("offers a new tab but no attach for a remote project or from a remote window", async () => {
  useProject.setState({
    settings: { general: { openProjectIn: "ask" } } as never,
  });
  vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
  expect(await chooseProjectWindow("remote", false)).toBeNull();
  expect(vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
  remoteWindow.value = true;
  expect(await chooseProjectWindow("B")).toBeNull();
  expect(vi.mocked(ask).mock.calls[1]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
  useProject.setState({ project: null, lightEdit: true });
  expect(await chooseProjectWindow("B")).toBeNull();
  expect(vi.mocked(ask).mock.calls[2]![0].buttons.map((b) => b.id)).toEqual(["cancel", "new", "same"]);
  useProject.setState({ project: null, lightEdit: false });
  expect(await chooseProjectWindow("B")).toBe("same");
});

it("names the in-app tab differently from the browser tab in web mode", async () => {
  webMode.value = true;
  vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
  await chooseProjectWindow("B");
  const labels = vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.label);
  const ids = vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id);
  expect(ids).toEqual(["cancel", "attach", "tab", "new", "same"]);
  expect(labels[ids.indexOf("tab")]).not.toBe(labels[ids.indexOf("new")]);
  expect(new Set(labels).size).toBe(labels.length);
  webMode.value = false;
  await chooseProjectWindow("B");
  const desktop = vi.mocked(ask).mock.calls[1]![0].buttons.map((b) => b.label);
  expect(desktop[ids.indexOf("tab")]).toBe("New Tab");
});

it("attaches by policy without asking, or falls back to this window where it can't attach", async () => {
  useProject.setState({ settings: { general: { openProjectIn: "attach" } } } as never);
  expect(openPolicy()).toBe("attach");
  expect(await chooseProjectWindow("B")).toBe("attach");
  expect(ask).not.toHaveBeenCalled();
  remoteWindow.value = true;
  expect(await chooseProjectWindow("B")).toBe("same");
  remoteWindow.value = false;
  useProject.setState({ project: null, lightEdit: true });
  expect(await chooseProjectWindow("B")).toBe("same");
  expect(ask).not.toHaveBeenCalled();
  useProject.setState({ project: null, lightEdit: false });
});
it("attaches from the ask dialog and remembers it", async () => {
  vi.mocked(ask).mockResolvedValue({ button: "attach", checked: true });
  expect(await chooseProjectWindow("B")).toBe("attach");
  expect(commands.settingsSet).toHaveBeenCalledWith("global", "general.openProjectIn", JSON.stringify("attach"));
});

it("opens a project tab by policy, or a new window when this one can't take one", async () => {
  useProject.setState({ settings: { general: { openProjectIn: "tab" } } } as never);
  expect(openPolicy()).toBe("tab");
  expect(await chooseProjectWindow("B")).toBe("tab");
  expect(await chooseProjectWindow("remote", false)).toBe("tab");
  useProject.setState({ project: null, lightEdit: true });
  expect(await chooseProjectWindow("B")).toBe("new");
  expect(ask).not.toHaveBeenCalled();
});

describe("a recent project opened with a modifier key", () => {
  const mods = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  const target: RemoteTarget = { kind: "wsl", distro: "Ubuntu" };

  it("sends Shift or Ctrl to a new window and Alt to this one", () => {
    expect(projectWindowOverride(mods)).toBeNull();
    expect(projectWindowOverride({ ...mods, shiftKey: true })).toBe("new");
    expect(projectWindowOverride({ ...mods, ctrlKey: true })).toBe("new");
    expect(projectWindowOverride({ ...mods, altKey: true })).toBe("same");
  });

  it("takes ⌘ on macOS, where Ctrl+click is a right-click, and nowhere else", () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "macos" });
    expect(projectWindowOverride({ ...mods, metaKey: true })).toBe("new");
    usePlatform.setState({ os: "windows" });
    expect(projectWindowOverride({ ...mods, metaKey: true })).toBeNull();
    usePlatform.setState({ os });
  });

  it("opens a remote project as a project tab of this window", async () => {
    windowOpenRemote.mockResolvedValueOnce({ kind: "current" }).mockResolvedValueOnce({ kind: "opened", label: "w2" });
    const here = vi.fn(async () => {});
    useProject.setState({ settings: { general: { openProjectIn: "tab" } } as never });
    expect(await openRemoteProject(target, "/home/me/app", here)).toBe(true);
    expect(windowOpenRemote).toHaveBeenNthCalledWith(1, target, "/home/me/app", false, false);
    expect(windowOpenRemote).toHaveBeenLastCalledWith(target, "/home/me/app", true, true);
    expect(windowGroupJoin).not.toHaveBeenCalled();
    expect(here).not.toHaveBeenCalled();
  });

  it("opens a remote project in that window without asking", async () => {
    windowOpenRemote.mockResolvedValue({ kind: "opened" });
    const here = vi.fn(async () => {});
    useProject.setState({ settings: { general: { openProjectIn: "same" } } as never });
    expect(await openRemoteProject(target, "/home/me/app", here, "new")).toBe(true);
    expect(windowOpenRemote).toHaveBeenLastCalledWith(target, "/home/me/app", true, false);
    expect(here).not.toHaveBeenCalled();
    useProject.setState({ settings: { general: { openProjectIn: "new" } } as never });
    expect(await openRemoteProject(target, "/home/me/app", here, "same")).toBe(true);
    expect(windowOpenRemote).toHaveBeenLastCalledWith(target, "/home/me/app", false, false);
    expect(here).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
  });
});
