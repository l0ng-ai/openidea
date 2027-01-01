import { beforeEach, describe, expect, it, vi } from "vitest";
import { provideLeaveProjectGuard, useProject } from "@/platform/project";
import type { RemoteSession, RemoteTarget } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { provideDevContainerPrompt, useRemote } from "@/platform/remote";
import { chooseProjectWindow, openPolicy, openRemoteProject, projectWindowOverride } from "./projectWindow";
import { ask } from "./messages";
import { commands } from "@/platform/ipc";

const windowOpenRemote = vi.fn();
const windowGroupJoin = vi.fn();
const workspaceAttach = vi.fn();
const projectCurrent = vi.fn();
const remoteSession: RemoteSession = {
  target: { kind: "ssh", config: "devbox" },
  root: "/a",
  host: "devbox",
  os: "linux",
  commands: ["workspace_attach"],
};
vi.mock("./messages", () => ({ ask: vi.fn() }));
vi.mock("@/platform/projectTrust", () => ({ confirmProjectTrust: vi.fn() }));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  connectRemote: vi.fn(),
}));
vi.mock("@/platform/ipc", () => ({
  call: (p: unknown) => p,
  isTauri: () => true,
  commands: {
    settingsSet: vi.fn(async () => ({ general: { openProjectIn: "attach" } })),
    windowOpenRemote: (...a: unknown[]) => windowOpenRemote(...a),
    windowGroupJoin: (...a: unknown[]) => windowGroupJoin(...a),
    workspaceAttach: (...a: unknown[]) => workspaceAttach(...a),
    projectCurrent: () => projectCurrent(),
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false });
  windowOpenRemote.mockReset().mockResolvedValue({ kind: "current" });
  useProject.setState({
    project: { root: "/a", name: "A", settings: {}, trusted: true, isGit: false },
    settings: {},
    lightEdit: false,
  });
});
it("offers attach for this open without remembering it", async () => {
  const button = "attach";
  vi.mocked(ask).mockResolvedValue({ button, checked: true });
  expect(await chooseProjectWindow("B")).toBe(button);
  const prompt = vi.mocked(ask).mock.calls[0]![0];
  expect(prompt.buttons.map((b) => b.id)).toEqual(["cancel", "attach", "tab", "new", "same"]);
  expect(prompt.buttons.filter((b) => b.primary).map((b) => b.id)).toEqual(["same"]);
  expect(commands.settingsSet).not.toHaveBeenCalled();
  expect(openPolicy()).toBe("ask");
  expect(await chooseProjectWindow("C")).toBe(button);
  expect(ask).toHaveBeenCalledTimes(2);
});
it("offers a new tab but no attach for a remote project or from a remote window", async () => {
  useProject.setState({
    settings: { general: { openProjectIn: "attach" } } as never,
  });
  vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
  expect(await chooseProjectWindow("remote", false)).toBeNull();
  expect(vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
  useRemote.setState({ session: remoteSession });
  expect(await chooseProjectWindow("B")).toBeNull();
  expect(vi.mocked(ask).mock.calls[1]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
  useProject.setState({ project: null, lightEdit: true });
  expect(await chooseProjectWindow("B")).toBeNull();
  expect(vi.mocked(ask).mock.calls[2]![0].buttons.map((b) => b.id)).toEqual(["cancel", "new", "same"]);
  useProject.setState({ project: null, lightEdit: false });
  expect(await chooseProjectWindow("B")).toBe("same");
});

describe("attaching a remote project", () => {
  const containerTarget: RemoteTarget = { kind: "devContainer", folder: "/a", config: "" };

  it.each<RemoteTarget>([remoteSession.target, { kind: "wsl", distro: "Ubuntu" }])(
    "adds a project on the current $kind target to the workspace",
    async (target) => {
      useRemote.setState({ session: { ...remoteSession, target } });
      const project = { ...useProject.getState().project, workspace: { projects: ["/a", "/b"] } };
      projectCurrent.mockResolvedValue(project);
      vi.mocked(ask).mockResolvedValue({ button: "attach", checked: true });
      const here = vi.fn();

      expect(await openRemoteProject(target, "/b", here)).toBe(true);
      expect(vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id)).toEqual([
        "cancel",
        "attach",
        "tab",
        "new",
        "same",
      ]);
      expect(confirmProjectTrust).toHaveBeenCalledWith("/b", "current", true, expect.any(Function));
      expect(workspaceAttach).toHaveBeenCalledExactlyOnceWith("/b");
      expect(useProject.getState().project).toEqual(project);
      expect(commands.settingsSet).not.toHaveBeenCalled();
      expect(windowOpenRemote).toHaveBeenCalledExactlyOnceWith(target, "/b", false, false);
      expect(here).not.toHaveBeenCalled();
    },
  );

  it.each([
    { session: remoteSession, target: { kind: "ssh", config: "other" } as const },
    { session: { ...remoteSession, commands: [] }, target: remoteSession.target },
    { session: remoteSession, target: remoteSession.target, path: "~/b" },
    { session: { ...remoteSession, target: containerTarget }, target: containerTarget },
  ])("omits Attach when the selected folder cannot be attached", async ({ session, target, path = "/b" }) => {
    useRemote.setState({ session });
    vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
    expect(await openRemoteProject(target, path)).toBe(false);
    expect(vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
    expect(workspaceAttach).not.toHaveBeenCalled();
  });

  it("does not attach after switching connections during the trust prompt", async () => {
    useRemote.setState({ session: remoteSession });
    vi.mocked(ask).mockResolvedValue({ button: "attach", checked: false });
    vi.mocked(confirmProjectTrust).mockImplementationOnce(async () => {
      useRemote.setState({ session: null });
    });
    expect(await openRemoteProject(remoteSession.target, "/b")).toBe(false);
    expect(workspaceAttach).not.toHaveBeenCalled();
  });

  it("omits Attach when the retained session is disconnected", async () => {
    useRemote.setState({ session: remoteSession, lost: remoteSession.host });
    vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
    expect(await openRemoteProject(remoteSession.target, "/b")).toBe(false);
    expect(vi.mocked(ask).mock.calls[0]![0].buttons.map((b) => b.id)).toEqual(["cancel", "tab", "new", "same"]);
  });

  it.each(["project", "trust"] as const)(
    "does not attach after losing the connection in the %s prompt",
    async (prompt) => {
      useRemote.setState({ session: remoteSession });
      vi.mocked(ask).mockImplementationOnce(async () => {
        if (prompt === "project") useRemote.setState({ lost: remoteSession.host });
        return { button: "attach", checked: false };
      });
      vi.mocked(confirmProjectTrust).mockImplementationOnce(async () => {
        if (prompt === "trust") useRemote.setState({ lost: remoteSession.host });
      });
      try {
        expect(await openRemoteProject(remoteSession.target, "/b")).toBe(false);
        if (prompt === "project") expect(confirmProjectTrust).not.toHaveBeenCalled();
        expect(workspaceAttach).not.toHaveBeenCalled();
      } finally {
        vi.mocked(confirmProjectTrust).mockReset();
      }
    },
  );
});

it("treats a stored attach policy as ask", () => {
  useProject.setState({ settings: { general: { openProjectIn: "attach" } } } as never);
  expect(openPolicy()).toBe("ask");
});
it.each(["new", "same", "tab"] as const)("remembers %s", async (mode) => {
  vi.mocked(ask).mockResolvedValue({ button: mode, checked: true });
  await chooseProjectWindow("B");
  expect(commands.settingsSet).toHaveBeenCalledWith("global", "general.openProjectIn", JSON.stringify(mode));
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

it("asks about a changed dev container before leaving the project", async () => {
  const container: RemoteTarget = { kind: "devContainer", folder: "/work/app", config: "" };
  const rebuild = async () => {};
  const leave = vi.fn(async () => true);
  const prompt = vi.fn(async (): Promise<(() => Promise<void>) | null> => null);
  const here = vi.fn(async () => {});
  const off = [provideDevContainerPrompt(prompt), provideLeaveProjectGuard(leave)];
  expect(await openRemoteProject(container, "/work/app", here, "same")).toBe(false);
  expect(leave).not.toHaveBeenCalled();
  expect(here).not.toHaveBeenCalled();
  prompt.mockResolvedValue(rebuild);
  expect(await openRemoteProject(container, "/work/app", here, "same")).toBe(true);
  expect(leave).toHaveBeenCalledOnce();
  expect(here).toHaveBeenCalledExactlyOnceWith(rebuild);
  off.forEach((f) => f());
});
