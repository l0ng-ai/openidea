import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { closeAll, newTab, splitTab, tabTitle, useTerminals } from "./store";

vi.mock("./session", () => ({
  TerminalSession: class {
    key: string;
    state = { cwd: "/repo" };
    host = document.createElement("div");
    constructor(opts: { key: string }) {
      this.key = opts.key;
    }
    focus() {}
    dispose() {}
  },
}));

const remote = (host: string) =>
  useRemote.setState({ session: { host, os: "linux", root: "/home/dev/app", commands: [] } as never });

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  closeAll();
});
afterEach(() => {
  closeAll();
  useRemote.setState({ session: null });
  useProject.setState({ settings: null as never });
  vi.unstubAllGlobals();
});

describe("default tab name of a remote window", () => {
  it("names new tabs after the remote host instead of Local", () => {
    remote("devbox");
    const first = newTab("/home/dev/app");
    const second = newTab("/home/dev/app");
    expect([first.name, second.name]).toEqual(["devbox", "devbox (2)"]);
    // A host name is not a catalog entry: it isn't translated like "Local".
    expect(first.generatedName).toBe(false);
    expect(tabTitle(first, undefined, () => "本地")).toBe("devbox");
  });

  it("names a split's new tab after the host too", () => {
    remote("Ubuntu");
    const tab = newTab("/home/dev/app");
    splitTab(tab.id, "horizontal");
    expect(useTerminals.getState().tabs.map((t) => t.name)).toEqual(["Ubuntu", "Ubuntu (2)"]);
  });

  it("keeps Local in a local window", () => {
    const tab = newTab("/repo");
    expect(tab.name).toBe("Local");
    expect(tab.generatedName).toBe(true);
  });

  it("keeps a Default Tab name the user set", () => {
    useProject.setState({ settings: { terminal: { tabName: "Shell" } } as never });
    remote("devbox");
    expect(newTab("/home/dev/app").name).toBe("Shell");
  });

  it("keeps a typed Local, which it does not translate", () => {
    useProject.setState({ settings: { terminal: { tabName: "Local" } } as never });
    remote("devbox");
    const first = newTab("/home/dev/app");
    splitTab(first.id, "horizontal");
    expect(useTerminals.getState().tabs.map((t) => t.name)).toEqual(["Local", "Local (2)"]);
    expect(first.generatedName).toBe(false);
    expect(tabTitle(first, undefined, () => "本地")).toBe("Local");
  });

  it("names tabs automatically while the setting is empty", () => {
    useProject.setState({ settings: { terminal: { tabName: "" } } as never });
    expect(newTab("/repo").name).toBe("Local");
    remote("devbox");
    expect(newTab("/home/dev/app").name).toBe("devbox");
  });

  it("keeps an explicit name and Local for a shell that runs on this computer", () => {
    remote("devbox");
    expect(newTab("/home/dev/app", "api").name).toBe("api");
    expect(newTab("/home/dev/app", undefined, { program: "ssh", args: [], desktopPty: true }).name).toBe("Local");
  });
});
