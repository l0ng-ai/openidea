/**
 * The PTY side of the terminal editor tabs (#2202): a moved tool window session
 * keeps running under the tab, a restored tab starts the user's login shell (its
 * default, no explicit program) with any saved command as its first input, and
 * closing ends the PTY.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { useEditorTabTitles } from "@/workbench/contributions";
import { useClis } from "./cli";
import { TerminalSession } from "./session";
import {
  adoptCli,
  cliBusy,
  cliSession,
  cliSessionForTerminalId,
  cliSessionFromElement,
  detachCli,
  disposeAllClis,
  disposeCli,
  isCliSession,
  startCli,
} from "./cliSessions";

const ipc = vi.hoisted(() => ({
  call: vi.fn(async (v: unknown) => v),
  commands: {
    fsReadDir: vi.fn(),
    fsEntryKind: vi.fn(),
    findFiles: vi.fn(),
    termSpawn: vi.fn(),
    termKill: vi.fn(),
    termResize: vi.fn(),
    termIsBusy: vi.fn(),
    termWrite: vi.fn(),
  },
}));
vi.mock("@/platform/ipc", () => ({ call: ipc.call, commands: ipc.commands, isTauri: () => true }));
// `Channel` needs the Tauri runtime; the tests hand it to the mocked spawn call.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Channel: class {
    onmessage: ((chunk: string) => void) | null = null;
  },
}));

afterEach(() => {
  disposeAllClis();
  vi.clearAllMocks();
});

/** Starts a session's PTY, capturing the output channel for feeding OSC. */
const start = async (session: ReturnType<typeof startCli>) => {
  let onmessage: ((chunk: string) => void) | null = null;
  ipc.commands.termSpawn.mockImplementationOnce(
    async (_options: unknown, channel: { onmessage: ((chunk: string) => void) | null }) => {
      onmessage = (chunk) => channel.onmessage?.(chunk);
      return { id: 42, title: "zsh" };
    },
  );
  await session.start();
  return async (chunk: string) => {
    onmessage?.(chunk);
    // xterm parses the chunk asynchronously; flush before asserting on it.
    await new Promise<void>((resolve) => session.term.write("", resolve));
  };
};

describe("terminal editor sessions", () => {
  it("adopt a running tool window session: its snapshots, DOM and keys follow the tab", async () => {
    const toolWindow = vi.fn();
    const session = new TerminalSession({ key: "s3", cwd: "/repo", onChange: toolWindow, onFocus() {} });
    const feed = await start(session);
    adoptCli("cli:moved", session);
    expect(ipc.commands.termSpawn).toHaveBeenCalledTimes(1);
    expect(cliSession("cli:moved")).toBe(session);
    expect(useClis.getState().sessions["cli:moved"]?.status).toBe("running");
    // The session keeps its own key ("s3"), so the tab's DOM is matched by the session.
    expect(cliSessionFromElement(session.host)).toBe(session);
    expect(isCliSession(session)).toBe(true);
    toolWindow.mockClear();
    await feed("\x1b]0;claude\x07");
    expect(toolWindow).not.toHaveBeenCalled();
    expect(useClis.getState().sessions["cli:moved"]?.appTitle).toBe("claude");
  });

  it("re-renders the editor tab titles only when the title the tab shows can change", async () => {
    useProject.setState({ settings: { terminal: { appTitleAsTabName: "always" } } as never });
    try {
      const feed = await start(startCli("cli:titled", "/repo", ""));
      const revision = () => useEditorTabTitles.getState().revision;
      const before = revision();
      await feed("\x1b]0;Test Title\x07");
      expect(useClis.getState().sessions["cli:titled"]?.appTitle).toBe("Test Title");
      expect(revision()).toBe(before + 1);
      // Output that leaves the title alone does not touch the tab strip.
      await feed("hello\r\n");
      await feed("\x1b]0;Test Title\x07");
      expect(revision()).toBe(before + 1);
      await feed("\x1b]2;pi\x07");
      expect(revision()).toBe(before + 2);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("runs the saved command as the login shell's first input", async () => {
    const session = startCli("cli:t1", "/repo", "claude --continue");
    await start(session);
    // `shell: null` with no args is the backend's login-shell default (PATH, nvm, aliases).
    expect(ipc.commands.termSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/repo", shell: null, args: [], shellIntegration: true }),
      expect.anything(),
    );
    expect(ipc.commands.termWrite).toHaveBeenCalledWith(42, "claude --continue\r");
    expect(session.state).toMatchObject({ status: "running", cwd: "/repo" });
    expect(useClis.getState().sessions["cli:t1"]).toMatchObject({ status: "running" });
  });

  it("opens a plain shell when the command is empty", async () => {
    const session = startCli("cli:t2", "/repo", "");
    await start(session);
    expect(ipc.commands.termSpawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo" }), expect.anything());
    expect(ipc.commands.termWrite).not.toHaveBeenCalled();
  });

  it("keeps one session per tab key", () => {
    const a = startCli("cli:t3", "/repo", "claude");
    expect(startCli("cli:t3", "/repo", "claude")).toBe(a);
    expect(ipc.commands.termSpawn).not.toHaveBeenCalled();
  });

  it("reports busy from shell integration, then from the backend", async () => {
    const session = startCli("cli:t4", "/repo", "codex");
    expect(await cliBusy("cli:t4")).toBe(false);
    const feed = await start(session);
    ipc.commands.termIsBusy.mockResolvedValue(false);
    expect(await cliBusy("cli:t4")).toBe(false);
    await feed("\x1b]133;C\x07");
    // The integration says a command runs: known without asking the backend.
    expect(cliBusy("cli:t4")).toBe(true);
    await feed("\x1b]133;D;0\x07");
    ipc.commands.termIsBusy.mockResolvedValue(true);
    expect(await cliBusy("cli:t4")).toBe(true);
    expect(await cliBusy("cli:gone")).toBe(false);
  });

  it("finds a session by its PTY and by the DOM it owns, and reports its exit", async () => {
    const session = startCli("cli:t5", "/repo", "claude");
    await start(session);
    expect(cliSessionForTerminalId(42)).toBe(session);
    expect(cliSessionFromElement(session.host)).toBe(session);
    session.exited(0);
    expect(session.state.status).toBe("exited");
  });

  it("ends the PTY and forgets the snapshot when its tab closes", async () => {
    const session = startCli("cli:t6", "/repo", "claude");
    await start(session);
    disposeCli("cli:t6");
    expect(ipc.commands.termKill).toHaveBeenCalledWith(42);
    expect(cliSession("cli:t6")).toBeUndefined();
    expect(useClis.getState().sessions["cli:t6"]).toBeUndefined();
  });

  it("detaches a running session without killing its PTY so closing the tab is a no-op", async () => {
    const session = startCli("cli:t9", "/repo", "claude");
    await start(session);
    expect(detachCli("cli:t9")).toBe(session);
    expect(cliSession("cli:t9")).toBeUndefined();
    expect(useClis.getState().sessions["cli:t9"]).toBeUndefined();
    expect(await cliBusy("cli:t9")).toBe(false);
    disposeCli("cli:t9");
    expect(ipc.commands.termKill).not.toHaveBeenCalled();
    session.dispose();
  });

  it("ends every session when the project switches", async () => {
    const a = startCli("cli:t7", "/repo", "claude");
    const b = startCli("cli:t8", "/repo", "codex");
    await Promise.all([start(a), start(b)]);
    disposeAllClis();
    expect(ipc.commands.termKill).toHaveBeenCalledTimes(2);
    expect(useClis.getState().sessions).toEqual({});
  });
});
