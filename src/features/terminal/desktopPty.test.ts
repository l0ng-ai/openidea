/** #9993: an SSH session's PTY is opened by the desktop's `ssh_open_terminal`, so even in a
 * remote window its input and close must reach the desktop, not the remote server's terminal
 * that happens to carry the same id. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { disableRemote, enableRemote } from "@/platform/remote";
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
      return null;
    },
  });
  enableRemote({
    target: { kind: "wsl", distro: "Ubuntu" },
    root: "/remote",
    host: "Ubuntu",
    os: "linux",
    commands: ["term_write", "term_kill", "term_resize", "term_spawn"],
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
