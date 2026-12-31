import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { disableRemote, enableRemote } from "@/platform/remote";
import { storageKey } from "./persist";
import { closeAll, getSession, startDirectory, syncTerminalProject, unbindTerminals, useTerminals } from "./store";
import { TerminalView } from "./TerminalView";

vi.mock("./session", () => ({
  TerminalSession: class {
    key: string;
    host: HTMLDivElement;
    state: { cwd: string; status: string; title: string; terminalId?: number | null };
    attachTerminalId: number | null | undefined;
    completion = { subscribe: () => () => {}, getState: () => null, close: () => {} };
    constructor(opts: { key: string; cwd: string; attachTerminalId?: number | null }) {
      this.key = opts.key;
      this.host = document.createElement("div");
      this.state = { cwd: opts.cwd, status: "idle", title: "Local", terminalId: opts.attachTerminalId ?? null };
      this.attachTerminalId = opts.attachTerminalId;
    }
    get persistedTerminalId() {
      return this.state.terminalId ?? this.attachTerminalId ?? null;
    }
    onFontZoom() {
      return () => {};
    }
    attach() {}
    detach() {}
    refit() {}
    focus() {}
    async start() {
      this.state.status = "running";
    }
    dispose() {}
  },
}));

function setStartDirectory(dir: string, root = "/repo") {
  useProject.setState({
    project: { root } as never,
    settings: { terminal: { startDirectory: dir } } as never,
  });
}

describe("startDirectory", () => {
  afterEach(() => {
    useProject.setState({ project: null, settings: null });
  });

  it("returns the project root when empty", () => {
    setStartDirectory("");
    expect(startDirectory("/repo")).toBe("/repo");
  });

  it("resolves relative paths against POSIX and Windows project roots", () => {
    setStartDirectory("t-oa");
    expect(startDirectory("/repo")).toBe("/repo/t-oa");
    expect(startDirectory("/repo/")).toBe("/repo/t-oa");
    expect(startDirectory("D:\\Developments\\app\\")).toBe("D:\\Developments\\app/t-oa");

    setStartDirectory("./sub/dir/");
    expect(startDirectory("/repo")).toBe("/repo/sub/dir");

    setStartDirectory(".\\sub\\dir\\");
    expect(startDirectory("D:\\repo")).toBe("D:\\repo/sub\\dir");
  });

  it("preserves POSIX, Windows, and home absolute paths", () => {
    setStartDirectory("/var/work/");
    expect(startDirectory("/repo")).toBe("/var/work");

    setStartDirectory("/");
    expect(startDirectory("/repo")).toBe("/");

    setStartDirectory("D:/Developments/IdeaProjects/ah-ytst-pwgc/t-oa");
    expect(startDirectory("D:\\Developments\\IdeaProjects\\ah-ytst-pwgc")).toBe(
      "D:/Developments/IdeaProjects/ah-ytst-pwgc/t-oa",
    );

    setStartDirectory("D:\\Developments\\app\\");
    expect(startDirectory("D:\\repo")).toBe("D:\\Developments\\app");

    setStartDirectory("D:/");
    expect(startDirectory("D:\\repo")).toBe("D:/");

    setStartDirectory("D:\\");
    expect(startDirectory("D:\\repo")).toBe("D:\\");

    setStartDirectory("~/projects/");
    expect(startDirectory("/repo")).toBe("~/projects");
  });
});

describe("TerminalView initial tab directory", () => {
  const clientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

  beforeEach(() => {
    unbindTerminals();
    localStorage.clear();
    closeAll();
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 240 });
  });

  afterEach(() => {
    cleanup();
    disableRemote();
    syncTerminalProject(null);
    unbindTerminals();
    localStorage.clear();
    useProject.setState({ project: null, settings: null });
    if (clientHeightDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDesc);
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  });

  it("opens the first tab in Settings › Terminal › Start directory", () => {
    const root = "D:\\Developments\\IdeaProjects\\ah-ytst-pwgc";
    const configured = "D:/Developments/IdeaProjects/ah-ytst-pwgc/t-oa";
    setStartDirectory(configured, root);

    render(<TerminalView />);

    const tabs = useTerminals.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(getSession(tabs[0]!.session)?.state.cwd).toBe(configured);
  });

  it("opens the first remote tab in Settings › Terminal › Start directory", async () => {
    const root = "/home/dev/project";
    setStartDirectory("packages/web", root);
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root,
      host: "devbox",
      os: "linux",
      commands: [],
    });

    render(<TerminalView />);

    await waitFor(() => expect(useTerminals.getState().tabs).toHaveLength(1));
    expect(getSession(useTerminals.getState().tabs[0]!.session)?.state.cwd).toBe("/home/dev/project/packages/web");
  });

  it("keeps saved tabs' working directories when restoring", () => {
    const root = "/repo";
    setStartDirectory("/repo/other", root);
    localStorage.setItem(
      storageKey(root),
      JSON.stringify({
        v: 1,
        layout: "g1",
        tabs: [{ id: "t1", name: "Local", cwd: "/repo/logs", group: "g1", customName: null, shell: null }],
        selected: { g1: "t1" },
        activeTab: "t1",
      }),
    );

    render(<TerminalView />);

    const tabs = useTerminals.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(getSession(tabs[0]!.session)?.state.cwd).toBe("/repo/logs");
  });
});
