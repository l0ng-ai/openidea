import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn(async (_event: string, _handler: (e: unknown) => void) => () => {}));
const windowOpenProject = vi.hoisted(() => vi.fn());
const windowOpenRemote = vi.hoisted(() => vi.fn());
const connectRemote = vi.hoisted(() => vi.fn(async () => {}));
const openProject = vi.hoisted(() => vi.fn());
const wslResolve = vi.hoisted(() => vi.fn(async (_path: string): Promise<unknown> => null));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen, setFocus: async () => {} }),
}));
vi.mock("@/platform/projectTrust", () => ({ confirmProjectTrust: vi.fn(async () => {}) }));
vi.mock("@/workbench/messages", () => ({ ask, confirm: vi.fn() }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify, expire: vi.fn() }),
}));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  connectRemote,
}));
vi.mock("@/platform/project", async (original) => ({
  ...(await original<typeof import("@/platform/project")>()),
  openProject,
  confirmLeaveProject: vi.fn(async () => true),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, windowOpenProject, windowOpenRemote, wslResolve },
  };
});

import { windowActions } from "@/features/app/windows";
import { registerActions } from "@/platform/actions";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { CLONED, installCloneFinishedEvents, installCloneHandoff } from "../cloneHandoff";

const DEST = "/work/cloned";
const running = { root: "/work/running", name: "running", trusted: true, isGit: false, settings: {} };
const opened = () => useProject.getState().project?.root;

function setUp(policy?: "new" | "same" | "tab", project: typeof running | null = running) {
  useProject.setState({ project, lightEdit: false, settings: { general: { openProjectIn: policy } } } as never);
}

let disposers: Array<() => void> = [];
beforeEach(() => {
  disposers = [registerActions(windowActions()), installCloneFinishedEvents()];
  windowOpenProject.mockImplementation(async (_path: string, newWindow: boolean) => ({
    status: "ok",
    data: { kind: newWindow ? "new" : "current" },
  }));
  windowOpenRemote.mockImplementation(async (_target: unknown, _path: string, newWindow: boolean) => ({
    status: "ok",
    data: { kind: newWindow ? "new" : "current" },
  }));
  openProject.mockImplementation(async (path: string) => {
    useProject.setState({ project: { ...running, root: path } } as never);
  });
});
afterEach(() => {
  disposers.forEach((dispose) => dispose());
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  useRemote.setState({ session: null });
});

/** A background clone finishes and the user picks Open on its notification. */
function openFromNotification(dest = DEST) {
  emitLocalIdeEvent({
    type: "cloneFinished",
    request: 1,
    dest,
    vcs: "subversion",
    error: null,
    cancelled: false,
  } as never);
  notify.mock.calls.at(-1)![0].actions[0].run();
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("opening what was cloned", () => {
  it("opens in this window without asking when it has no project", async () => {
    setUp(undefined, null);
    openFromNotification();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(opened()).toBe(DEST);
  });

  it.each([
    ["new", true, "/work/running"],
    ["same", false, DEST],
  ])("asks, and follows the answer %s", async (button, newWindow, root) => {
    setUp();
    ask.mockResolvedValue({ button, checked: false });
    openFromNotification();
    await settle();
    expect(ask).toHaveBeenCalledOnce();
    // A clone carries no task, so the task-bound launch fields stay null.
    expect(windowOpenProject).toHaveBeenCalledWith(DEST, newWindow, [], false, null, null);
    expect(opened()).toBe(root);
  });

  it("leaves the running project alone when the question is cancelled", async () => {
    setUp();
    ask.mockResolvedValue({ button: "cancel", checked: false });
    openFromNotification();
    await settle();
    expect(windowOpenProject).not.toHaveBeenCalled();
    expect(openProject).not.toHaveBeenCalled();
    expect(opened()).toBe("/work/running");
    // Only the notification that the clone finished.
    expect(notify).toHaveBeenCalledOnce();
  });

  it.each([
    ["new", true, false, "/work/running"],
    ["same", false, false, DEST],
    ["tab", true, true, "/work/running"],
  ] as const)("follows the setting %s without asking", async (policy, newWindow, inTab, root) => {
    setUp(policy);
    openFromNotification();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(windowOpenProject).toHaveBeenCalledWith(DEST, newWindow, [], inTab, null, null);
    expect(opened()).toBe(root);
  });

  it("asks for what the Get from VCS window hands back", async () => {
    setUp();
    ask.mockResolvedValue({ button: "cancel", checked: false });
    disposers.push(installCloneHandoff());
    await settle();
    const [event, handler] = listen.mock.calls.at(-1)!;
    expect(event).toBe(CLONED);
    handler({ payload: { dir: DEST } });
    await settle();
    expect(ask).toHaveBeenCalledOnce();
    expect(openProject).not.toHaveBeenCalled();
  });

  it.each(["new", "same"] as const)("says once that it could not be opened (%s)", async (policy) => {
    setUp(policy);
    windowOpenProject.mockRejectedValue(new Error("no such folder"));
    openProject.mockRejectedValue(new Error("no such folder"));
    openFromNotification();
    await settle();
    const after = notify.mock.calls.slice(1).map(([n]) => n.title);
    expect(after).toEqual(["Cloned, but the project could not be opened"]);
  });

  it.each([
    ["new", true],
    ["same", false],
  ] as const)("opens a clone on a remote host there, never as a local folder (%s)", async (policy, newWindow) => {
    const target = { kind: "ssh", host: "build" };
    setUp(policy);
    useRemote.setState({ session: { target, commands: [] } as never });
    openFromNotification();
    await settle();
    expect(windowOpenRemote).toHaveBeenLastCalledWith(target, DEST, newWindow, false);
    expect(windowOpenProject).not.toHaveBeenCalled();
    expect(openProject).not.toHaveBeenCalled();
    expect(connectRemote).toHaveBeenCalledTimes(newWindow ? 0 : 1);
  });

  it("opens a clone into a WSL distro's share as that distro's project, by its Linux path (#12013)", async () => {
    const wsl = { kind: "wsl", distro: "Ubuntu" };
    const share = "\\\\wsl.localhost\\Ubuntu\\home\\me\\app";
    wslResolve.mockImplementation(async (path: string) =>
      path === share ? { target: wsl, path: "/home/me/app" } : null,
    );
    setUp("new");
    useRemote.setState({ session: { target: wsl, commands: [] } as never });
    openFromNotification(share);
    await settle();
    expect(windowOpenRemote).toHaveBeenLastCalledWith(wsl, "/home/me/app", true, false);
    expect(windowOpenProject).not.toHaveBeenCalled();
  });

  it("opens in the phone's one window as before", async () => {
    vi.stubEnv("VITE_OPENIDEA_PHONE", "1");
    setUp(undefined, null);
    openFromNotification();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(openProject).toHaveBeenCalledWith(DEST);
  });
});
