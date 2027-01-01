import { useProject } from "@/platform/project";
import { playTerminalBell } from "@/platform/sound";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  applySettingsToAll,
  getSession,
  newTab,
  splitTab,
  syncTerminalProject,
  unbindTerminals,
  useTerminals,
} from "./store";
import type { IDecoration } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIT_SETTLE_MS } from "./fit";
import { findTerminalLinks, type TerminalLink } from "./links";
import { _resetTerminalHomeForTests } from "./home";
import { openFileLink, resolveStartCwd, TerminalSession } from "./session";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { registerRunAnythingProvider } from "@/workbench/contributions";

const ipc = vi.hoisted(() => ({
  call: vi.fn(async (v: unknown) => v),
  commands: {
    fsReadDir: vi.fn(),
    fsEntryKind: vi.fn(),
    findFiles: vi.fn(),
    runSystemEnv: vi.fn(),
    termSpawn: vi.fn(),
    termKill: vi.fn(),
    termResize: vi.fn(),
    termIsBusy: vi.fn(),
    termWrite: vi.fn(),
    termCompletions: vi.fn(),
    showSystemNotification: vi.fn(),
  },
}));
const workbench = vi.hoisted(() => ({
  openFile: vi.fn(async () => undefined),
  notify: vi.fn(),
}));

const clipboard = vi.hoisted(() => ({ writeClipboardText: vi.fn(async (_text: string) => undefined) }));

vi.mock("@/platform/sound", () => ({ playTerminalBell: vi.fn() }));
vi.mock("@/platform/ipc", () => ({ call: ipc.call, commands: ipc.commands, isTauri: () => true }));
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  writeClipboardText: clipboard.writeClipboardText,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorService: () => ({ openFile: workbench.openFile }),
  notifications: () => ({ notify: workbench.notify }),
  OWNS_FILE_DROP: { "data-owner": true },
}));
// `Channel` needs the Tauri runtime; a start() test only hands it to the mocked spawn call.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Channel: class {
    onmessage: ((chunk: string) => void) | null = null;
  },
}));
const fileLink = (text: string): Extract<TerminalLink, { kind: "file" }> => {
  const [l] = findTerminalLinks(text);
  if (!l || l.kind !== "file") throw new Error(`not a file link: ${text}`);
  return l;
};

describe("Windows PTY metadata", () => {
  const initialPlatform = usePlatform.getState();
  afterEach(() => usePlatform.setState(initialPlatform));

  it.each([
    ["windows", 19045, { backend: "conpty", buildNumber: 19045 }, false],
    ["windows", 22631, { backend: "conpty", buildNumber: 22631 }, true],
    ["windows", null, { backend: "conpty", buildNumber: undefined }, false],
    ["macos", null, {}, false],
    ["linux", null, {}, false],
  ] as const)("configures %s build %s", (os, windowsBuildNumber, expected, reflowCursorLine) => {
    usePlatform.setState({ os, windowsBuildNumber });
    const session = new TerminalSession({ key: "pty-options", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      expect(session.term.options.windowsPty).toEqual(expected);
      expect(session.term.options.reflowCursorLine).toBe(reflowCursorLine);
    } finally {
      session.dispose();
    }
  });

  it("updates a restored terminal when platform info arrives and unsubscribes on disposal", () => {
    usePlatform.setState({ os: "windows", windowsBuildNumber: null });
    const session = new TerminalSession({ key: "restored", cwd: "/repo", onChange() {}, onFocus() {} });
    expect(session.term.options.reflowCursorLine).toBe(false);
    usePlatform.setState({ windowsBuildNumber: 22631 });
    expect(session.term.options.windowsPty).toEqual({ backend: "conpty", buildNumber: 22631 });
    expect(session.term.options.reflowCursorLine).toBe(true);
    session.dispose();
    usePlatform.setState({ windowsBuildNumber: 19045 });
    expect(session.term.options.windowsPty).toEqual({ backend: "conpty", buildNumber: 22631 });
    expect(session.term.options.reflowCursorLine).toBe(true);
  });

  it.each([
    ["idle prompt", ""],
    ["wrapped pending input", "Write-Output 'pending input spanning more than one terminal row"],
  ])("preserves the %s when a ConPTY session narrows and widens", async (_, input) => {
    usePlatform.setState({ os: "windows", windowsBuildNumber: 26200 });
    const session = new TerminalSession({ key: "pty-reflow", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      const prompt = "PS C:\\workspace\\a-long-project-directory\\src> ";
      const content = prompt + input;
      const { term } = session;
      const terminalText = () => {
        const buffer = term.buffer.active;
        return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true)).join("");
      };
      term.resize(80, 8);
      await new Promise<void>((resolve) => term.write(content, resolve));
      term.resize(30, 8);
      expect(terminalText()).toBe(content);
      term.resize(80, 8);
      expect(terminalText()).toBe(content);
    } finally {
      session.dispose();
    }
  });
});

describe("Run Highlighted Command", () => {
  beforeEach(() => vi.clearAllMocks());
  const write = (session: TerminalSession, data: string) =>
    new Promise<void>((resolve) => session.term.write(data, resolve));
  /** A started session whose shell printed `out`; returns the PTY input written since. */
  const started = async (out: string) => {
    let onmessage: ((chunk: string) => void) | null = null;
    ipc.commands.termSpawn.mockImplementationOnce(
      async (_options: unknown, channel: { onmessage: typeof onmessage }) => {
        onmessage = (chunk) => channel.onmessage?.(chunk);
        return { id: 5, title: "zsh" };
      },
    );
    const session = new TerminalSession({ key: "smart", cwd: "/repo", onChange() {}, onFocus() {} });
    await session.start();
    const shell = async (chunk: string) => {
      onmessage?.(chunk);
      await write(session, "");
    };
    await shell(out);
    const sent = () => ipc.commands.termWrite.mock.calls.map((c) => c[1] as string);
    return { session, shell, sent };
  };
  const PROMPT = "\x1b]133;OpenIDEA;Env;VIRTUAL_ENV=/repo/.venv\x07$ \x1b]133;B\x07";

  it("clears the shell's line, then runs the command with the terminal's folder and environment", async () => {
    const execute = vi.fn(() => true);
    const dispose = registerRunAnythingProvider({
      id: "smart-test",
      group: "Test",
      items: () => [],
      accepts: (line) => line === "pytest -q",
      execute,
    });
    const { session, shell, sent } = await started(`${PROMPT}pytest -q`);
    try {
      expect(session.hasRecognisedCommand).toBe(true);
      const running = session.runTypedCommand();
      await new Promise((r) => setTimeout(r, 30));
      expect(sent()).toEqual(["\x1b[9999~"]);
      expect(execute).not.toHaveBeenCalled();
      // The shell redraws an empty line.
      await shell("\r$ \x1b[K");
      expect(await running).toBe(true);
      expect(execute).toHaveBeenCalledWith("pytest -q", { cwd: "/repo", env: { VIRTUAL_ENV: "/repo/.venv" } });
      expect(session.hasRecognisedCommand).toBe(false);
    } finally {
      dispose();
      session.dispose();
    }
  });

  it("completes in cmd's folder, reading its syntax", async () => {
    const execute = vi.fn(() => true);
    const dispose = registerRunAnythingProvider({
      id: "smart-test",
      group: "Test",
      items: () => [],
      accepts: () => true,
      execute,
    });
    const mark = (data: string) => `\x1b]133;${data}\x1b\\`;
    const { session, shell } = await started(
      `${mark("OpenIDEA;History;cmd;")}${mark("OpenIDEA;Cwd;C:\\My Repo")}C:\\My Repo>${mark("B")}`,
    );
    ipc.commands.termCompletions.mockResolvedValue([]);
    try {
      expect(session.state.cwd).toBe("C:/My Repo");
      await shell("type src\\m");
      expect(session.completion.open()).toBe(true);
      expect(ipc.commands.termCompletions).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "C:/My Repo", word: "src/m", command: false }),
      );
      // cmd has no key that empties its line for the IDE.
      expect(session.hasRecognisedCommand).toBe(false);
    } finally {
      dispose();
      session.dispose();
    }
  });

  it("runs nothing when the shell keeps the line, and leaves other commands alone", async () => {
    const execute = vi.fn(() => true);
    const dispose = registerRunAnythingProvider({
      id: "smart-test",
      group: "Test",
      items: () => [],
      accepts: (line) => line === "pytest -q",
      execute,
    });
    const { session, shell, sent } = await started(`${PROMPT}ls -la`);
    try {
      expect(session.hasRecognisedCommand).toBe(false);
      expect(await session.runTypedCommand()).toBe(false);
      expect(sent()).toEqual([]);
      await shell("\r\x1b[K$ pytest -q");
      expect(await session.runTypedCommand()).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(workbench.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "warning" }));
    } finally {
      dispose();
      session.dispose();
    }
  });

  it("keeps the typed command when the buffer is cleared at the prompt", async () => {
    const dispose = registerRunAnythingProvider({
      id: "smart-test",
      group: "Test",
      items: () => [],
      accepts: () => true,
      execute: () => true,
    });
    const { session } = await started(`old\r\n${PROMPT}pytest -q`);
    try {
      session.clear();
      expect(session.hasRecognisedCommand).toBe(true);
    } finally {
      dispose();
      session.dispose();
    }
  });
});

describe("terminal clear output", () => {
  const write = (session: TerminalSession, data: string) =>
    new Promise<void>((resolve) => session.term.write(data, resolve));
  const create = () => {
    const session = new TerminalSession({ key: "clear", cwd: "/repo", onChange() {}, onFocus() {} });
    session.term.resize(20, 4);
    return session;
  };
  /** Disposed decorations xterm would still colour cells with. */
  const staleDecorations = (session: TerminalSession) => {
    const { _lineCache } = (
      session.term as unknown as {
        _core: { _decorationService: { _lineCache: { _decorationsByLine: Map<number, IDecoration[]> } } };
      }
    )._core._decorationService;
    return [..._lineCache._decorationsByLine.values()].flat().filter((d) => d.isDisposed).length;
  };
  const start = async (session: TerminalSession) => {
    let onmessage: ((chunk: string) => void) | null = null;
    ipc.commands.termSpawn.mockImplementationOnce(
      async (_options: unknown, channel: { onmessage: typeof onmessage }) => {
        onmessage = (chunk) => channel.onmessage?.(chunk);
        return { id: 42, title: "pwsh" };
      },
    );
    await session.start();
    return async (chunk: string) => {
      onmessage?.(chunk);
      await write(session, "");
    };
  };

  it.each(["\x1b[H\x1b[2J", "\x1b[H\x1b[J"])(
    "keeps scrollback when a program erases the viewport with %s",
    async (erase) => {
      const session = create();
      try {
        await write(session, "old-1\r\nold-2\r\nold-3\r\nold-4\r\nold-5\r\n");
        expect(session.term.buffer.active.baseY).toBeGreaterThan(0);
        await write(session, `${erase}new prompt`);
        await write(session, "");
        expect(session.term.buffer.active.baseY).toBeGreaterThan(0);
        expect(session.term.buffer.active.getLine(0)?.translateToString(true)).toBe("old-1");
      } finally {
        session.dispose();
      }
    },
  );

  it("keeps scrollback after ConPTY's full-screen row repaint", async () => {
    const session = create();
    try {
      const output = await start(session);
      await write(session, "old-1\r\nold-2\r\nold-3\r\nold-4\r\nold-5\r\n");
      session.term.resize(20, 5);
      await output("\x1b[Hrepaint\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K");
      expect(session.term.buffer.active.baseY).toBeGreaterThan(0);
      expect(session.term.buffer.active.getLine(0)?.translateToString(true)).toBe("old-1");
      await output("\x1b]133;OpenIDEA;ClearScrollback\x07\x1b[H\x1b[2Jnew prompt");
      expect(session.term.buffer.active.baseY).toBe(0);
      expect(session.term.buffer.active.getLine(0)?.translateToString(true)).toBe("new prompt");
    } finally {
      session.dispose();
    }
  });

  it("removes prompts left in the viewport after empty commands and cls", async () => {
    const session = create();
    try {
      const output = await start(session);
      await output(Array.from({ length: 8 }, () => "PS /repo> \r\n").join(""));
      await output("\x1b]133;OpenIDEA;ClearScrollback\x07\x1b[HPS /repo> \x1b[K");
      const lines = Array.from({ length: session.term.buffer.active.length }, (_, i) =>
        session.term.buffer.active.getLine(i)?.translateToString(true),
      );
      expect(lines).toEqual(["PS /repo> ", "", "", ""]);
      expect(session.term.buffer.active.baseY).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("clears old history in order and retains multi-screen output after a split marker", async () => {
    const session = create();
    try {
      const output = await start(session);
      await write(session, "old-1\r\nold-2\r\nold-3\r\nold-4\r\nold-5\r\n");
      await output("\x1b[H\x1b]133;OpenIDEA;Clear");
      await output("Scrollback\x07\x1b[2J" + Array.from({ length: 12 }, (_, i) => `new-${i}\r\n`).join(""));
      const lines = Array.from({ length: session.term.buffer.active.length }, (_, i) =>
        session.term.buffer.active.getLine(i)?.translateToString(true),
      );
      expect(lines).not.toContain("old-1");
      expect(lines).toContain("new-0");
      expect(lines).toContain("new-11");
    } finally {
      session.dispose();
    }
  });

  it.each(["\x1b[H\x1b[2J", "\x1b[H\x1b[2J\x1b[3J", "\x1b[H\x1b[J"])(
    "drops the decorations of the rows a program erases with %j (#12283)",
    async (erase) => {
      const session = create();
      const { term } = session;
      try {
        term.resize(20, 8);
        await write(session, "link\r\n".repeat(6));
        for (let y = 0; y < 6; y++) {
          const marker = term.registerMarker(y - term.buffer.active.cursorY)!;
          term.registerDecoration({ marker, x: 0, width: 4, foregroundColor: "#112233" });
        }
        await write(session, erase);
        await write(session, "text\r\n".repeat(6));
        expect(staleDecorations(session)).toBe(0);
      } finally {
        session.dispose();
      }
    },
  );

  it("drops decorations whose markers are disposed right after them, as the search addon does (#8547)", async () => {
    const session = create();
    const { term } = session;
    try {
      await write(session, "dede\r\ndede\r\n");
      const found = [0, 0, 1, 1].map((y, i) => {
        const marker = term.registerMarker(y - term.buffer.active.cursorY)!;
        return { marker, decoration: term.registerDecoration({ marker, x: i % 2, backgroundColor: "#112233" })! };
      });
      // The second one of a row first: its line turns -1 between the others while its deletion is pending.
      for (const i of [1, 0, 2, 3]) {
        found[i]!.decoration.dispose();
        found[i]!.marker.dispose();
      }
      expect(staleDecorations(session)).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("keeps scrollback for partial row erases and alternate-screen redraws", async () => {
    const session = create();
    try {
      await write(session, "old-1\r\nold-2\r\nold-3\r\nold-4\r\nold-5\r\n");
      const baseY = session.term.buffer.active.baseY;
      await write(session, "\x1b[Hnew prompt\x1b[K");
      expect(session.term.buffer.active.baseY).toBe(baseY);
      await write(session, "\x1b[?1049h\x1b[H\x1b[2J");
      await write(session, "\x1b[?1049l");
      expect(session.term.buffer.active.baseY).toBe(baseY);
    } finally {
      session.dispose();
    }
  });
});

describe("openFileLink", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens the resolved path when the directory lists it", async () => {
    ipc.commands.fsReadDir.mockResolvedValue([{ name: "main.php", kind: "file" }]);
    await openFileLink(fileLink("a/main.php:2"), "C:\\Users\\me\\proj");
    expect(ipc.commands.fsReadDir).toHaveBeenCalledWith("C:/Users/me/proj/a");
    expect(workbench.openFile).toHaveBeenCalledWith("C:/Users/me/proj/a/main.php", {
      selection: { line: 1, col: 0 },
      focus: true,
    });
    expect(ipc.commands.findFiles).not.toHaveBeenCalled();
  });

  it("ranks the link's directory over the bare name in the project-wide fallback (#705)", async () => {
    ipc.commands.fsReadDir.mockResolvedValue([]);
    ipc.commands.findFiles.mockImplementation(async (q: string) =>
      q === "a/main.php"
        ? [
            { path: "/p/b/main.php", relPath: "b/main.php" },
            { path: "/p/a/main.php", relPath: "a/main.php" },
          ]
        : [{ path: "/p/c/main.php", relPath: "c/main.php" }],
    );
    await openFileLink(fileLink("a/main.php:2"), "/p");
    expect(ipc.commands.findFiles).toHaveBeenCalledWith("a/main.php", 5);
    expect(workbench.openFile).toHaveBeenCalledWith("/p/a/main.php", {
      selection: { line: 1, col: 0 },
      focus: true,
    });
  });

  it("opens the file a Windows path names, not a same-named one", async () => {
    ipc.commands.fsReadDir.mockResolvedValue([]);
    ipc.commands.findFiles.mockImplementation(async (q: string) =>
      q === "a/main.php"
        ? [{ path: "C:/p/a/main.php", relPath: "a/main.php" }]
        : [{ path: "C:/p/c/main.php", relPath: "c/main.php" }],
    );
    await openFileLink(fileLink("PHP Warning in a\\main.php:2"), "C:\\p");
    expect(ipc.commands.fsReadDir).toHaveBeenCalledWith("C:/p/a");
    expect(workbench.openFile).toHaveBeenCalledWith("C:/p/a/main.php", { selection: { line: 1, col: 0 }, focus: true });

    vi.clearAllMocks();
    ipc.commands.fsReadDir.mockResolvedValue([{ name: "index.js", kind: "file" }]);
    await openFileLink(fileLink("at run (D:\\lib\\index.js:3:7)"), "C:\\p");
    expect(ipc.commands.fsReadDir).toHaveBeenCalledWith("D:/lib");
    expect(workbench.openFile).toHaveBeenCalledWith("D:/lib/index.js", { selection: { line: 2, col: 6 }, focus: true });
  });

  it("opens the file under a non-ASCII folder, not a same-named one elsewhere", async () => {
    ipc.commands.fsReadDir.mockImplementation(async (dir: string) =>
      dir === "/p/src/组件" ? [{ name: "App.tsx", kind: "file" }] : [],
    );
    ipc.commands.findFiles.mockResolvedValue([{ path: "/p/src/App.tsx", relPath: "src/App.tsx" }]);
    await openFileLink(fileLink("error at src/组件/App.tsx:12:5"), "/p");
    expect(workbench.openFile).toHaveBeenCalledWith("/p/src/组件/App.tsx", {
      selection: { line: 11, col: 4 },
      focus: true,
    });
    expect(ipc.commands.findFiles).not.toHaveBeenCalled();
  });

  it("falls back to the bare name for a basename-only link", async () => {
    ipc.commands.fsReadDir.mockResolvedValue([]);
    ipc.commands.findFiles.mockResolvedValue([{ path: "/p/x/main.php", relPath: "x/main.php" }]);
    await openFileLink(fileLink("main.php:1"), "/p");
    expect(ipc.commands.findFiles).toHaveBeenCalledTimes(1);
    expect(workbench.openFile).toHaveBeenCalledWith("/p/x/main.php", { selection: { line: 0, col: 0 }, focus: true });
  });

  it("opens a `~/` location under the remote host's home, not a same-named project file (#6246)", async () => {
    _resetTerminalHomeForTests();
    useRemote.setState({ session: { host: "Ubuntu", os: "linux", root: "/home/linux/p", commands: [] } as never });
    ipc.commands.runSystemEnv.mockResolvedValue({ HOME: "/home/linux" });
    ipc.commands.fsReadDir.mockResolvedValue([{ name: "050_loops.py", kind: "file" }]);
    ipc.commands.findFiles.mockResolvedValue([{ path: "/home/linux/p/old/050_loops.py", relPath: "old/050_loops.py" }]);
    try {
      await openFileLink(fileLink("~/projects/odin/python_how_to/050_loops.py:10:5"), "/home/linux/p");
    } finally {
      useRemote.setState({ session: null });
      _resetTerminalHomeForTests();
    }
    expect(ipc.commands.fsReadDir).toHaveBeenCalledWith("/home/linux/projects/odin/python_how_to");
    expect(workbench.openFile).toHaveBeenCalledWith("/home/linux/projects/odin/python_how_to/050_loops.py", {
      selection: { line: 9, col: 4 },
      focus: true,
    });
    expect(ipc.commands.findFiles).not.toHaveBeenCalled();
  });

  it("warns when nothing matches", async () => {
    ipc.commands.fsReadDir.mockResolvedValue([]);
    ipc.commands.findFiles.mockResolvedValue([]);
    await openFileLink(fileLink("gone.php:1"), "/p");
    expect(workbench.openFile).not.toHaveBeenCalled();
    expect(workbench.notify).toHaveBeenCalledWith({ level: "warning", title: "File not found", body: "gone.php" });
  });
});

describe("resolveStartCwd", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps a saved directory that still exists", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("dir");
    await expect(resolveStartCwd("/repo/logs", "/repo")).resolves.toBe("/repo/logs");
    expect(ipc.commands.fsEntryKind).toHaveBeenCalledWith("/repo/logs");
  });

  it("falls back to the project root when the saved directory is gone", async () => {
    ipc.commands.fsEntryKind.mockRejectedValue(new Error("not found"));
    await expect(resolveStartCwd("/repo/logs", "/repo")).resolves.toBe("/repo");
  });

  it("falls back when the saved path is a file rather than a directory", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("file");
    await expect(resolveStartCwd("/repo/logs", "/repo")).resolves.toBe("/repo");
  });

  it("does not touch the file system without a fallback or when the paths match", async () => {
    await expect(resolveStartCwd("/repo", "/repo")).resolves.toBe("/repo");
    await expect(resolveStartCwd("/anywhere", undefined)).resolves.toBe("/anywhere");
    expect(ipc.commands.fsEntryKind).not.toHaveBeenCalled();
  });
});

describe("terminal start directory fallback", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows rejected terminal input instead of silently discarding it", async () => {
    ipc.commands.termSpawn.mockResolvedValue({ id: 9, title: "zsh" });
    ipc.commands.termWrite.mockRejectedValueOnce(new Error("input queue full"));
    const session = new TerminalSession({
      key: "s-input-error",
      cwd: "/repo",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    await session.start();
    session.input("paste");
    await vi.waitFor(() =>
      expect(workbench.notify).toHaveBeenCalledWith({
        key: "terminal-write-s-input-error",
        level: "error",
        title: "Cannot write to terminal",
        body: "input queue full",
      }),
    );
    session.dispose();
  });

  it("shows one error per terminal while input keeps failing", async () => {
    const { notify, useNotifications } = await import("@/workbench/notificationStore");
    workbench.notify.mockImplementation(notify);
    ipc.commands.termSpawn.mockResolvedValue({ id: 9, title: "zsh" });
    ipc.commands.termWrite.mockRejectedValue(new Error("connection lost"));
    const open = (key: string) =>
      new TerminalSession({ key, cwd: "/repo", onChange: () => undefined, onFocus: () => undefined });
    const first = open("s-error-first");
    const second = open("s-error-second");
    const type = async (session: TerminalSession) => {
      const before = workbench.notify.mock.calls.length;
      session.input("x");
      await vi.waitFor(() => expect(workbench.notify).toHaveBeenCalledTimes(before + 1));
    };
    try {
      await first.start();
      await second.start();
      await type(first);
      await type(first);
      await type(first);
      await type(second);
      const shown = useNotifications.getState().items.filter((n) => n.title === "Cannot write to terminal");
      expect(shown).toHaveLength(2);
    } finally {
      useNotifications.setState({ items: [] });
      workbench.notify.mockReset();
      ipc.commands.termWrite.mockReset();
      first.dispose();
      second.dispose();
    }
  });

  it("sends keys typed during a write after it, in one write, in typing order (#9346)", async () => {
    ipc.commands.termSpawn.mockResolvedValue({ id: 9, title: "zsh" });
    const settle: Array<() => void> = [];
    ipc.commands.termWrite.mockImplementation(() => new Promise<void>((resolve) => settle.push(() => resolve())));
    const session = new TerminalSession({
      key: "s-write-order",
      cwd: "/repo",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    await session.start();
    for (const key of "sleep 5 &") session.input(key);
    const sent = () => ipc.commands.termWrite.mock.calls.map((c) => c[1] as string);
    expect(sent()).toEqual(["s"]);
    settle.shift()!();
    await vi.waitFor(() => expect(sent()).toEqual(["s", "leep 5 &"]));
    session.input("\r");
    expect(sent()).toHaveLength(2);
    settle.shift()!();
    await vi.waitFor(() => expect(sent()).toEqual(["s", "leep 5 &", "\r"]));
    settle.shift()!();
    ipc.commands.termWrite.mockReset();
    session.dispose();
  });

  it.each([
    { kind: "default shell", command: undefined, enabled: true },
    { kind: "shell profile", command: { program: "pwsh", args: [], shell: true }, enabled: true },
    { kind: "command tab", command: { program: "tool", args: [] }, enabled: false },
  ])(
    "applies the project SDK preference to a $kind independently of shell integration",
    async ({ command, enabled }) => {
      ipc.commands.fsEntryKind.mockResolvedValue("dir");
      ipc.commands.termSpawn.mockResolvedValue({ id: 9, title: "shell" });
      const settings = useProject.getState().settings;
      const session = new TerminalSession({ key: "sdk", cwd: "/repo", command, onChange() {}, onFocus() {} });
      try {
        useProject.setState({ settings: { terminal: { useProjectSdks: true, shellIntegration: false } } } as never);
        await session.start();
        expect(ipc.commands.termSpawn).toHaveBeenLastCalledWith(
          expect.objectContaining({ useProjectSdks: enabled, shellIntegration: false }),
          expect.anything(),
        );
      } finally {
        session.dispose();
        useProject.setState({ settings });
      }
    },
  );

  it("spawns a restored session in the project root when its saved directory is gone", async () => {
    ipc.commands.fsEntryKind.mockRejectedValue(new Error("gone"));
    ipc.commands.termSpawn.mockResolvedValue({ id: 7, title: "zsh" });
    const session = new TerminalSession({
      key: "s-fallback",
      cwd: "/repo/gone",
      fallbackRoot: "/repo",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    await session.start();
    expect(ipc.commands.termSpawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo" }), expect.anything());
    expect(session.state.cwd).toBe("/repo");
    expect(session.state.status).toBe("running");
    session.dispose();
    expect(ipc.commands.termKill).toHaveBeenCalledWith(7);
  });

  it("keeps spawning in a saved directory that still exists", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("dir");
    ipc.commands.termSpawn.mockResolvedValue({ id: 8, title: "zsh" });
    const session = new TerminalSession({
      key: "s-kept",
      cwd: "/repo/logs",
      fallbackRoot: "/repo",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    await session.start();
    expect(ipc.commands.termSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/repo/logs", useProjectSdks: false }),
      expect.anything(),
    );
    expect(session.state.cwd).toBe("/repo/logs");
    session.dispose();
  });
});

describe("terminal restart", () => {
  beforeEach(() => vi.clearAllMocks());

  it("restarts a session that failed to start on Shift+Enter's Esc+Return as on Enter", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("dir");
    ipc.commands.termSpawn.mockRejectedValueOnce(new Error("no shell")).mockRejectedValueOnce(new Error("no shell"));
    const session = new TerminalSession({
      key: "s-restart",
      cwd: "/repo",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    await session.start();
    expect(session.state.status).toBe("error");
    session.send("\x1b");
    expect(session.state.status).toBe("error");
    session.send("\x1b\r");
    await vi.waitFor(() => expect(ipc.commands.termSpawn).toHaveBeenCalledTimes(2));
    session.dispose();
  });
});

describe("terminal startup size", () => {
  beforeEach(() => vi.clearAllMocks());

  it("resizes a freshly spawned PTY to the grid reached while startup was pending", async () => {
    let release: ((value: { id: number; title: string }) => void) | undefined;
    ipc.commands.termSpawn.mockImplementationOnce(
      () =>
        new Promise<{ id: number; title: string }>((resolve) => {
          release = resolve;
        }),
    );
    const session = new TerminalSession({ key: "s-start-size", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      session.term.resize(80, 24);
      const starting = session.start();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(ipc.commands.termSpawn).toHaveBeenCalledWith(
        expect.objectContaining({ cols: 80, rows: 24 }),
        expect.anything(),
      );
      // Resize while startup is still pending.
      session.term.resize(100, 30);
      release!({ id: 12, title: "zsh" });
      await starting;
      expect(ipc.commands.termResize).toHaveBeenCalledWith(12, 100, 30);
    } finally {
      session.dispose();
    }
  });

  it("leaves the PTY alone when the grid did not change during startup", async () => {
    let release: ((value: { id: number; title: string }) => void) | undefined;
    ipc.commands.termSpawn.mockImplementationOnce(
      () =>
        new Promise<{ id: number; title: string }>((resolve) => {
          release = resolve;
        }),
    );
    const session = new TerminalSession({ key: "s-start-same", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      session.term.resize(80, 24);
      const starting = session.start();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      release!({ id: 13, title: "zsh" });
      await starting;
      expect(ipc.commands.termResize).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });
});

describe("terminal open", () => {
  afterEach(() => vi.useRealTimers());

  it("waits to open xterm until the pane has a size", () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const session = new TerminalSession({
      key: "s-open",
      cwd: "/tmp",
      onChange: () => undefined,
      onFocus: () => undefined,
    });
    let width = 0;
    let height = 0;
    Object.defineProperty(session.host, "offsetWidth", { configurable: true, get: () => width });
    Object.defineProperty(session.host, "offsetHeight", { configurable: true, get: () => height });
    // jsdom has no canvas, so xterm's real open() cannot build a renderer.
    const open = vi.spyOn(session.term, "open").mockImplementation(() => undefined);
    session.attach(container);
    session.focus();
    vi.advanceTimersToNextFrame();
    expect(open).not.toHaveBeenCalled();

    width = 400;
    height = 300;
    vi.advanceTimersByTime(FIT_SETTLE_MS);
    expect(open).toHaveBeenCalledTimes(1);
    session.dispose();
    container.remove();
  });
});

describe("deferred terminal focus", () => {
  function openable(key: string) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const session = new TerminalSession({ key, cwd: "/tmp", onChange: () => undefined, onFocus: () => undefined });
    Object.defineProperty(session.host, "offsetWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(session.host, "offsetHeight", { configurable: true, get: () => 300 });
    const textarea = document.createElement("textarea");
    vi.spyOn(session.term, "open").mockImplementation(() => undefined);
    Object.defineProperty(session.term, "textarea", { configurable: true, get: () => textarea });
    const focus = vi.spyOn(session.term, "focus").mockImplementation(() => undefined);
    return { container, session, focus };
  }

  afterEach(() => vi.useRealTimers());

  it("takes the caret once xterm opens when focus stayed put", () => {
    vi.useFakeTimers();
    const { container, session, focus } = openable("s-stay");
    session.focus();
    session.attach(container);
    vi.advanceTimersByTime(FIT_SETTLE_MS);
    expect(focus).toHaveBeenCalledTimes(1);
    session.dispose();
    container.remove();
  });

  it("leaves focus that moved elsewhere before xterm opened", () => {
    vi.useFakeTimers();
    const { container, session, focus } = openable("s-moved");
    const tree = document.createElement("div");
    tree.tabIndex = 0;
    document.body.appendChild(tree);
    session.focus();
    tree.focus();
    session.attach(container);
    vi.advanceTimersByTime(FIT_SETTLE_MS);
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(tree);
    session.dispose();
    container.remove();
    tree.remove();
  });
});

describe("terminal font zoom", () => {
  afterEach(() => {
    unbindTerminals();
    localStorage.clear();
    useProject.setState({ settings: null });
  });

  const wheel = (host: HTMLElement, init: WheelEventInit) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
    host.dispatchEvent(event);
    return event;
  };

  it("changes the font size with Ctrl+wheel when the editor's wheel zoom is on", () => {
    useProject.setState({
      settings: { terminal: { useEditorFont: false, fontSize: 14 }, editor: { general: { wheelZoom: true } } },
    } as never);
    syncTerminalProject("/wheel-zoom");
    const session = getSession(newTab("/wheel-zoom").session)!;
    const up = wheel(session.host, { ctrlKey: true, deltaY: -100 });
    expect(up.defaultPrevented).toBe(true);
    expect(session.term.options.fontSize).toBe(15);
    wheel(session.host, { metaKey: true, deltaY: 100 });
    wheel(session.host, { ctrlKey: true, deltaY: 100 });
    expect(session.term.options.fontSize).toBe(13);
    const plain = wheel(session.host, { deltaY: -100 });
    expect(plain.defaultPrevented).toBe(false);
    expect(session.term.options.fontSize).toBe(13);
    syncTerminalProject(null);
  });

  it("leaves Ctrl+wheel to the terminal when the editor's wheel zoom is off", () => {
    useProject.setState({ settings: { terminal: { useEditorFont: false, fontSize: 14 } } } as never);
    syncTerminalProject("/wheel-off");
    const session = getSession(newTab("/wheel-off").session)!;
    const event = wheel(session.host, { ctrlKey: true, deltaY: -100 });
    expect(event.defaultPrevented).toBe(false);
    expect(session.term.options.fontSize).toBe(14);
    syncTerminalProject(null);
  });

  it("keeps the offset through settings, refit and moving splits; fresh splits and restores start at the base", () => {
    const settings = (fontSize: number) => {
      useProject.setState({ settings: { terminal: { useEditorFont: false, fontSize } } } as never);
      for (const tab of useTerminals.getState().tabs)
        getSession(tab.session)?.applySettings(workflowSettings().terminal);
    };
    settings(14);
    syncTerminalProject("/font-zoom");
    const a = newTab("/font-zoom");
    const first = getSession(a.session)!;
    const b = newTab("/font-zoom");
    const second = getSession(b.session)!;
    first.stepFontSize(2);
    expect(first.term.options.fontSize).toBe(16);
    expect(second.term.options.fontSize).toBe(14);
    settings(18);
    expect(first.term.options.fontSize).toBe(20);
    first.refit();
    expect(first.term.options.fontSize).toBe(20);
    splitTab(a.id, "horizontal", true);
    expect(getSession(a.session)).toBe(first);
    expect(first.term.options.fontSize).toBe(20);
    const split = splitTab(a.id, "vertical")!;
    const splitTabInfo = useTerminals.getState().tabs.find((t) => t.id === split)!;
    expect(getSession(splitTabInfo.session)!.term.options.fontSize).toBe(18);
    first.stepFontSize(0);
    expect(first.term.options.fontSize).toBe(18);
    second.stepFontSize(3);
    expect(second.term.options.fontSize).toBe(21);
    expect(first.term.options.fontSize).toBe(18);
    syncTerminalProject(null);
    syncTerminalProject("/font-zoom");
    for (const tab of useTerminals.getState().tabs) expect(getSession(tab.session)!.term.options.fontSize).toBe(18);
  });
});

describe("terminal settings", () => {
  afterEach(() => {
    unbindTerminals();
    useProject.setState({ settings: null });
  });

  it("re-applies a line height below xterm's minimum without throwing", () => {
    useProject.setState({ settings: { terminal: { lineHeight: 0.8 } } } as never);
    syncTerminalProject("/line-height");
    const session = getSession(newTab("/line-height").session)!;
    // This runs in a settings listener: a throw there kept the window's later listeners (Appearance…) from applying.
    expect(() => applySettingsToAll()).not.toThrow();
    expect(session.term.options.lineHeight).toBe(1);
  });
});

describe("terminal tab spinner state (#3831)", () => {
  beforeEach(() => vi.clearAllMocks());

  const feed = async (session: TerminalSession, ...chunks: string[]) => {
    for (const chunk of chunks) {
      // oxlint-disable-next-line no-await-in-loop -- chunks are written to the terminal in order
      await new Promise<void>((resolve) => session.term.write(chunk, resolve));
    }
  };

  it("uses the current bell settings for BEL in a running session, ignoring OSC terminators", async () => {
    const session = new TerminalSession({ key: "s-bell", cwd: "/repo", onChange() {}, onFocus() {} });
    const { settings } = useProject.getState();
    try {
      useProject.setState({ settings: { terminal: { audibleBell: true } } } as never);
      await feed(session, "\x1b]9;4;3\x07", "\x07");
      expect(playTerminalBell).toHaveBeenCalledExactlyOnceWith(50);
      useProject.setState({ settings: { terminal: { bellVolume: 80 } } } as never);
      await feed(session, "\x07");
      expect(playTerminalBell).toHaveBeenLastCalledWith(80);
      useProject.setState({ settings: { terminal: { audibleBell: false, bellVolume: 80 } } } as never);
      await feed(session, "\x07");
      expect(playTerminalBell).toHaveBeenCalledTimes(2);
    } finally {
      useProject.setState({ settings });
      session.dispose();
    }
  });

  it("lets a program's OSC 9;4 progress decide the spinner over the OSC 133 boundaries", async () => {
    const session = new TerminalSession({ key: "s-progress", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      // An agent CLI is one command to the shell: C at launch, D only at exit.
      await feed(session, "\x1b]133;C\x07");
      expect(session.state).toMatchObject({ commandRunning: true, progress: null });
      // The agent works on a turn (indeterminate progress), then sits idle at its
      // own input prompt: the report clears while the command is still running.
      await feed(session, "\x1b]9;4;3\x07");
      expect(session.state).toMatchObject({ commandRunning: true, progress: "active" });
      await feed(session, "\x1b]9;4;0\x07");
      expect(session.state).toMatchObject({ commandRunning: true, progress: "cleared" });
      // The next turn reports again, with a progress value attached.
      await feed(session, "\x1b]9;4;1;75\x07");
      expect(session.state).toMatchObject({ progress: "active" });
      // The CLI exits: the command boundary clears the stale report too.
      await feed(session, "\x1b]133;D;0\x07");
      expect(session.state).toMatchObject({ commandRunning: false, progress: null });
    } finally {
      session.dispose();
    }
  });

  it("puts OSC 52 clipboard writes on the clipboard unless turned off, and never answers a read", async () => {
    const session = new TerminalSession({ key: "s-osc52", cwd: "/repo", onChange() {}, onFocus() {} });
    const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    try {
      clipboard.writeClipboardText.mockClear();
      await feed(session, `\x1b]52;c;${b64("复制 me")}\x07`);
      expect(clipboard.writeClipboardText).toHaveBeenCalledExactlyOnceWith("复制 me");
      await feed(session, "\x1b]52;c;?\x07");
      expect(clipboard.writeClipboardText).toHaveBeenCalledTimes(1);
      expect(ipc.commands.termWrite).not.toHaveBeenCalled();
      useProject.setState({ settings: { terminal: { osc52Clipboard: false } } } as never);
      await feed(session, `\x1b]52;c;${b64("off")}\x07`);
      expect(clipboard.writeClipboardText).toHaveBeenCalledTimes(1);
    } finally {
      useProject.setState({ settings: null });
      session.dispose();
    }
  });

  it("starts each command without the previous program's progress report", async () => {
    const session = new TerminalSession({ key: "s-progress-reset", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      await feed(session, "\x1b]133;C\x07", "\x1b]9;4;0\x07");
      expect(session.state.progress).toBe("cleared");
      await feed(session, "\x1b]133;D;0\x07", "\x1b]133;C\x07");
      expect(session.state).toMatchObject({ commandRunning: true, progress: null });
    } finally {
      session.dispose();
    }
  });

  it("leaves the spinner decision to OSC 133 for programs that never report progress", async () => {
    const session = new TerminalSession({ key: "s-progress-none", cwd: "/repo", onChange() {}, onFocus() {} });
    try {
      // OSC 9 payloads that are not progress reports (iTerm2 notifications, …)
      // and a malformed report change nothing.
      await feed(session, "\x1b]133;C\x07", "\x1b]9;notify: done\x07", "\x1b]9;4;\x07");
      expect(session.state).toMatchObject({ commandRunning: true, progress: null });
      await feed(session, "\x1b]133;D\x07");
      expect(session.state).toMatchObject({ commandRunning: false, progress: null });
    } finally {
      session.dispose();
    }
  });

  it("stops the spinner of a non-shell command tab when the process exits", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("dir");
    ipc.commands.termSpawn.mockResolvedValue({ id: 11, title: "claude" });
    const session = new TerminalSession({
      key: "s-custom-exit",
      cwd: "/repo",
      onChange() {},
      onFocus() {},
      command: { program: "claude", args: [] },
    });
    await session.start();
    expect(session.state).toMatchObject({ status: "running", commandRunning: true, progress: null });
    session.exited(0);
    expect(session.state).toMatchObject({ status: "exited", commandRunning: false, progress: null });
    session.dispose();
  });

  it("stops the spinner of a non-shell command tab that fails to start", async () => {
    ipc.commands.fsEntryKind.mockResolvedValue("dir");
    ipc.commands.termSpawn.mockRejectedValue(new Error("no claude"));
    const session = new TerminalSession({
      key: "s-custom-error",
      cwd: "/repo",
      onChange() {},
      onFocus() {},
      command: { program: "claude", args: [] },
    });
    await session.start();
    expect(session.state).toMatchObject({ status: "error", commandRunning: false, progress: null });
    session.dispose();
  });
});

describe("composed text", () => {
  const initialPlatform = usePlatform.getState();
  afterEach(() => {
    usePlatform.setState(initialPlatform);
    ipc.commands.termWrite.mockReset();
  });

  async function withTerminal(os: string, type: (textarea: HTMLTextAreaElement) => Promise<void> | void) {
    usePlatform.setState({ os });
    ipc.commands.termWrite.mockReset();
    ipc.commands.termSpawn.mockResolvedValue({ id: 9, title: "zsh" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const session = new TerminalSession({ key: `s-ime-${os}`, cwd: "/repo", onChange() {}, onFocus() {} });
    Object.defineProperty(session.host, "offsetWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(session.host, "offsetHeight", { configurable: true, get: () => 300 });
    // jsdom has no canvas for the marks beside the scrollbar.
    session.term.options.scrollbar = { width: 0 };
    try {
      session.attach(container);
      await session.start();
      await vi.waitFor(() => expect(session.term.textarea).toBeTruthy());
      await type(session.term.textarea!);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return ipc.commands.termWrite.mock.calls.map((c) => c[1] as string).join("");
    } finally {
      session.dispose();
      container.remove();
    }
  }

  function composition(textarea: HTMLTextAreaElement, type: string, data: string) {
    textarea.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
  }

  function insertText(textarea: HTMLTextAreaElement, data: string) {
    textarea.value += data;
    textarea.dispatchEvent(new InputEvent("input", { inputType: "insertText", data, bubbles: true, composed: true }));
  }

  function keyDown(textarea: HTMLTextAreaElement, key: string, keyCode: number) {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true, composed: true }));
  }

  it("does not send DEL after Enter clears a WebView2 commit with a preceding IME keydown", async () => {
    const sent = await withTerminal("windows", (textarea) => {
      insertText(textarea, "ab");
      keyDown(textarea, "Process", 229);
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", "文");
      textarea.value += "文";
      composition(textarea, "compositionend", "文");
      keyDown(textarea, "Enter", 13);
    });
    expect(sent).toBe("ab文\r");
  });

  it("does not resend punctuation that follows a WebView2 commit before xterm's timer", async () => {
    const sent = await withTerminal("windows", (textarea) => {
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", "你好");
      textarea.value = "你好";
      composition(textarea, "compositionend", "你好");
      insertText(textarea, "，");
    });
    expect(sent).toBe("你好，");
  });

  it("keeps the next WebView2 preedit out of a pending read after Latin text", async () => {
    const sent = await withTerminal("windows", async (textarea) => {
      insertText(textarea, "ab");
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", "中");
      textarea.value += "中";
      composition(textarea, "compositionend", "中");
      insertText(textarea, "cd");
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", "wen");
      textarea.value += "wen";
      await new Promise((resolve) => setTimeout(resolve, 0));
      textarea.value = textarea.value.slice(0, -3) + "文";
      composition(textarea, "compositionend", "文");
    });
    expect(sent).toBe("ab中cd文");
  });

  it.each(["windows", "linux", "macos"])("sends every one of the same syllables typed in a row on %s", async (os) => {
    const sent = await withTerminal(os, async (textarea) => {
      composition(textarea, "compositionstart", "");
      for (const last of [false, false, true]) {
        composition(textarea, "compositionupdate", "ㅋ");
        textarea.value += "ㅋ";
        composition(textarea, "compositionend", "ㅋ");
        // Korean input begins the next syllable right after the one it ends.
        if (!last) composition(textarea, "compositionstart", "");
        // oxlint-disable-next-line no-await-in-loop -- xterm sends each syllable from a timer
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    expect(sent).toBe("ㅋㅋㅋ");
  });

  it.each([
    ["再说一次", "再说一次"],
    ["zai", "再"],
    ["zai", ""],
  ])("sends only the WebView2 commit (%j → %j) and the next syllable before immediate Enter", async (shown, commit) => {
    const sent = await withTerminal("windows", async (textarea) => {
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", shown);
      textarea.value = shown;
      await new Promise((resolve) => setTimeout(resolve, 0));
      keyDown(textarea, "Meta", 91);
      textarea.value = commit;
      composition(textarea, "compositionend", commit);
      // Enter arrives before xterm's deferred composition updates and sends.
      composition(textarea, "compositionstart", "");
      composition(textarea, "compositionupdate", "完");
      textarea.value += "完";
      composition(textarea, "compositionend", "完");
      keyDown(textarea, "Enter", 13);
    });
    expect(sent).toBe(commit + "完\r");
  });
});
