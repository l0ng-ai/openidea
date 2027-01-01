/** #9993: an SSH session's PTY is opened by the desktop's `ssh_open_terminal`, so even in a
 * remote window its input and close must reach the desktop, not the remote server's terminal
 * that happens to carry the same id. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { disableRemote, enableRemote } from "@/platform/remote";
import { getSession, newTab, syncTerminalProject, unbindTerminals, useTerminals, adoptTerminal } from "./store";
import { TerminalSession } from "./session";

interface Recorded {
  command: string;
  args: Record<string, unknown>;
}

const remoteWindow = (invokes: Recorded[]) => {
  let nextCallback = 1;
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => nextCallback++,
    async invoke(command: string, args: Record<string, unknown>) {
      invokes.push({ command, args });
      if (command === "term_attach") return { session: { id: 7, title: "box" }, buffered: "" };
      if (command === "term_list") return [{ id: 7 }];
      if (command === "remote_invoke" && args.cmd === "term_list") return "[]";
      return null;
    },
  });
  enableRemote({
    target: { kind: "wsl", distro: "Ubuntu" },
    root: "/remote",
    host: "Ubuntu",
    os: "linux",
    commands: [
      "term_write",
      "term_kill",
      "term_resize",
      "term_spawn",
      "term_list",
      "term_release",
      "term_attach",
      "term_store_image",
      "term_is_busy",
    ],
  });
};

const remote = (invokes: Recorded[], cmd: string) =>
  invokes.filter((i) => i.command === "remote_invoke" && i.args.cmd === cmd).length;
const local = (invokes: Recorded[], cmd: string) => invokes.filter((i) => i.command === cmd).length;

afterEach(() => {
  disableRemote();
  vi.unstubAllGlobals();
});

describe("a desktop-spawned terminal in a remote window", () => {
  it("sends its input and close to the desktop, not the remote server", async () => {
    const invokes: Recorded[] = [];
    remoteWindow(invokes);
    const session = new TerminalSession({
      key: "ssh-remote",
      cwd: "/remote",
      onChange() {},
      onFocus() {},
      command: {
        program: "",
        args: [],
        desktopPty: true,
        ssh: true,
        spawn: async () => ({ id: 7, title: "box", pid: null }),
      },
    });
    try {
      await session.start();
      session.input("ls");
      await vi.waitFor(() => expect(local(invokes, "term_write")).toBe(1));
      expect(invokes.find((i) => i.command === "term_write")!.args).toMatchObject({ id: 7, data: "ls" });
      expect(remote(invokes, "term_write")).toBe(0);
      session.dispose();
      await vi.waitFor(() => expect(local(invokes, "term_kill")).toBe(1));
      expect(invokes.find((i) => i.command === "term_kill")!.args).toMatchObject({ id: 7 });
      expect(remote(invokes, "term_kill")).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("restores the owner and still adopts the server terminal with the same id", async () => {
    const invokes: Recorded[] = [];
    remoteWindow(invokes);
    const scope = "ssh://box/remote";
    try {
      syncTerminalProject("/remote", scope);
      const tab = newTab("/remote", "box", {
        program: "",
        args: [],
        desktopPty: true,
        ssh: true,
        spawn: async () => ({ id: 7, title: "box", pid: null }),
      });
      await getSession(tab.session)!.start();
      unbindTerminals();
      syncTerminalProject("/remote", scope);
      await vi.waitFor(() => expect(local(invokes, "term_attach")).toBe(1));
      const restored = getSession(useTerminals.getState().tabs[0]!.session)!;
      await vi.waitFor(() => expect(restored.state.status).toBe("running"));
      expect(restored.state.ssh).toBe(true);
      adoptTerminal(7, "server");
      expect(useTerminals.getState().tabs.map((t) => t.name)).toEqual(["box", "server"]);
    } finally {
      unbindTerminals();
      localStorage.clear();
    }
  });

  it("reattaches, resizes and releases a desktop tab on its owner", async () => {
    const invokes: Recorded[] = [];
    remoteWindow(invokes);
    const session = new TerminalSession({
      key: "restored",
      cwd: "/remote",
      onChange() {},
      onFocus() {},
      attachTerminalId: 7,
      attachDesktopPty: true,
    });
    try {
      await session.start();
      expect(local(invokes, "term_attach")).toBe(1);
      session["resizePty"](90, 32);
      expect(local(invokes, "term_resize")).toBe(1);
      await session.isBusy();
      expect(local(invokes, "term_is_busy")).toBe(1);
      session.dispose("release");
      expect(local(invokes, "term_release")).toBe(1);
      expect(local(invokes, "remote_invoke")).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("ignores an exit from a same-numbered server terminal while the desktop PTY is live", async () => {
    const invokes: Recorded[] = [];
    remoteWindow(invokes);
    const session = new TerminalSession({
      key: "ssh",
      cwd: "/remote",
      onChange() {},
      onFocus() {},
      command: { program: "", args: [], desktopPty: true, spawn: async () => ({ id: 7, title: "box", pid: null }) },
    });
    try {
      await session.start();
      await session.exited(0);
      expect(session.terminalId).toBe(7);
    } finally {
      session.dispose();
    }
  });

  it("keeps a server-side tab's input and close on the remote server", async () => {
    const invokes: Recorded[] = [];
    remoteWindow(invokes);
    const session = new TerminalSession({
      key: "server-tab",
      cwd: "/remote",
      onChange() {},
      onFocus() {},
      command: { program: "", args: [], spawn: async () => ({ id: 7, title: "box", pid: null }) },
    });
    try {
      await session.start();
      session.input("ls");
      await vi.waitFor(() => expect(remote(invokes, "term_write")).toBe(1));
      expect(local(invokes, "term_write")).toBe(0);
      session.dispose();
      await vi.waitFor(() => expect(remote(invokes, "term_kill")).toBe(1));
      expect(local(invokes, "term_kill")).toBe(0);
    } finally {
      session.dispose();
    }
  });
});
