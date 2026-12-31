import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEmbeddedTerminal } from "./embedded";
import { installTerminalKeys } from "./keys";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { registerAction } from "@/platform/actions";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import type { ITerminalOptions } from "@xterm/xterm";

const terminal = vi.hoisted(() => ({
  selection: "selected run output",
  handler: (_e: KeyboardEvent): boolean => true,
  input: vi.fn(),
  written: [] as string[],
  options: {} as ITerminalOptions,
  osc: new Map<number, (data: string) => boolean>(),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    unicode = { activeVersion: "6" };
    cols = 80;
    rows = 24;
    options = {};
    parser = {
      registerOscHandler: (id: number, handler: (data: string) => boolean) => {
        terminal.osc.set(id, handler);
        return { dispose() {} };
      },
    };
    constructor(options: ITerminalOptions) {
      terminal.options = options;
    }
    textarea?: HTMLTextAreaElement;
    hasSelection() {
      return !!terminal.selection;
    }
    getSelection() {
      return terminal.selection;
    }
    attachCustomKeyEventHandler(handler: typeof terminal.handler) {
      terminal.handler = handler;
    }
    loadAddon() {}
    onWriteParsed() {}
    input(data: string) {
      terminal.input(data);
    }
    write(data: string) {
      terminal.written.push(data);
    }
    reset() {}
    open(host: HTMLElement) {
      this.textarea = document.createElement("textarea");
      host.append(this.textarea);
    }
    dispose() {}
    onData() {
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    registerLinkProvider() {
      return { dispose() {} };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("./session", () => ({
  fontFor: () => ({}),
  LINK_HANDLER: {},
  createLinkHandler: vi.fn(() => ({})),
  openExternal: vi.fn(),
  openFileLink: vi.fn(),
}));
vi.mock("./theme", () => ({
  readTerminalTheme: () => ({}),
  readLinkColor: () => "#000000",
  remeasureWhenFontsLoad: vi.fn(),
  MIN_CONTRAST_RATIO: 1,
}));
vi.mock("./linkHighlights", () => ({
  installLinkHighlights: () => ({ refresh() {}, update() {}, dispose() {} }),
  xtermLinksAt: vi.fn(),
}));
vi.mock("./fit", () => ({
  fitScheduler: () => ({ schedule() {}, cancel() {} }),
  settledResize: () => ({ resized() {}, cancel() {} }),
}));

beforeEach(() => usePlatform.setState({ os: "windows", windowsBuildNumber: null }));
afterEach(() => usePlatform.setState({ os: "macos", windowsBuildNumber: null }));
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it.each([
  ["windows", 19045, { backend: "conpty", buildNumber: 19045 }, false],
  ["windows", 22631, { backend: "conpty", buildNumber: 22631 }, true],
  ["windows", null, { backend: "conpty", buildNumber: undefined }, false],
  ["macos", null, undefined, false],
  ["linux", null, undefined, false],
] as const)("configures embedded terminals for %s build %s", (os, windowsBuildNumber, expected, reflowCursorLine) => {
  usePlatform.setState({ os, windowsBuildNumber });
  const term = createEmbeddedTerminal(document.createElement("div"), { onData() {}, onResize() {} });
  try {
    expect(terminal.options.windowsPty).toEqual(expected);
    expect(terminal.options.reflowCursorLine).toBe(reflowCursorLine);
    expect(terminal.options.scrollbar).toEqual({ width: 10 });
  } finally {
    term.dispose();
  }
});

it("paces Run console output by Max FPS (#5897)", () => {
  vi.useFakeTimers();
  const term = createEmbeddedTerminal(document.createElement("div"), { onData() {}, onResize() {} });
  try {
    terminal.written = [];
    term.write("a");
    expect(terminal.written).toEqual(["a"]);
    useProject.setState({ settings: { terminal: { maxFps: "10" } } as never });
    term.write("b");
    term.write("c");
    term.write("d");
    // One frame after the last paint, the three chunks arrive as one write.
    expect(terminal.written).toEqual(["a"]);
    vi.advanceTimersByTime(100);
    expect(terminal.written).toEqual(["a", "bcd"]);
    term.write("e");
    term.clear();
    vi.advanceTimersByTime(200);
    // Clearing drops what was still waiting for a frame.
    expect(terminal.written.join("")).toBe("abcd");
  } finally {
    term.dispose();
    useProject.setState({ settings: {} as never });
    vi.useRealTimers();
  }
});

it("lets a program in an embedded terminal copy, such as a sign-in link", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const term = createEmbeddedTerminal(document.createElement("div"), { onData() {}, onResize() {} });
  terminal.osc.get(52)!(`c;${btoa("https://a.dev/login")}`);
  expect(writeText).toHaveBeenCalledWith("https://a.dev/login");
  term.dispose();
});

it("copies embedded Run terminal selections before xterm can send Ctrl+C", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const host = document.createElement("div");
  host.className = "xterm";
  document.body.append(host);
  const term = createEmbeddedTerminal(host, { onData: vi.fn(), onResize: vi.fn() });
  const globalCopy = vi.fn();
  const disposeAction = registerAction({ id: "edit.copy", title: "Copy", run: globalCopy });
  useKeymap.setState({ preset: "intellij-windows", overrides: {} });
  const disposeKeys = installTerminalKeys();
  const disposeDispatcher = installKeyboardDispatcher();
  const shell = vi.fn();
  host.addEventListener("keydown", (event) => {
    if (terminal.handler(event)) shell();
  });
  try {
    terminal.selection = "selected run output";
    for (const modifiers of [{ ctrlKey: true }, { ctrlKey: true, shiftKey: true }, { metaKey: true }]) {
      host.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "c",
          code: "KeyC",
          bubbles: true,
          cancelable: true,
          ...modifiers,
        }),
      );
    }
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(writeText).toHaveBeenCalledWith("selected run output");
    expect(shell).not.toHaveBeenCalled();
    expect(globalCopy).not.toHaveBeenCalled();
    terminal.handler(new KeyboardEvent("keyup", { key: "c", code: "KeyC", ctrlKey: true }));
    expect(writeText).toHaveBeenCalledTimes(3);
    terminal.selection = "";
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", ctrlKey: true, bubbles: true }));
    expect(shell).toHaveBeenCalledOnce();
    expect(globalCopy).not.toHaveBeenCalled();
  } finally {
    disposeDispatcher();
    disposeKeys();
    disposeAction();
    term.dispose();
  }
});

it("leaves paste strokes in embedded Run terminals to the native paste", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const term = createEmbeddedTerminal(host, { onData: vi.fn(), onResize: vi.fn() });
  try {
    for (const init of [{ ctrlKey: true }, { ctrlKey: true, shiftKey: true }]) {
      const paste = new KeyboardEvent("keydown", { key: "v", code: "KeyV", cancelable: true, ...init });
      expect(terminal.handler(paste)).toBe(false);
      expect(paste.defaultPrevented).toBe(false);
    }
  } finally {
    term.dispose();
  }
});

it("delivers input-method commits to the owner on macOS as the terminal sessions do", () => {
  usePlatform.setState({ os: "macos" });
  const host = document.createElement("div");
  document.body.append(host);
  const onData = vi.fn();
  const term = createEmbeddedTerminal(host, { onData, onResize: vi.fn() });
  const textarea = host.querySelector("textarea")!;
  const keydown = new KeyboardEvent("keydown", { key: "1", bubbles: true });
  Object.defineProperty(keydown, "keyCode", { value: 229 });
  textarea.dispatchEvent(keydown);
  const input = new InputEvent("input", { inputType: "insertText", data: "1", bubbles: true });
  textarea.dispatchEvent(input);
  expect(onData).toHaveBeenCalledWith("1");
  term.dispose();
});

it("sends Shift+Enter in embedded Run terminals as Esc+Return", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onData = vi.fn();
  const term = createEmbeddedTerminal(host, { onData, onResize: vi.fn() });
  try {
    const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true, cancelable: true });
    expect(terminal.handler(shiftEnter)).toBe(false);
    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(terminal.handler(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", shiftKey: true }))).toBe(false);
    expect(terminal.input).toHaveBeenCalledExactlyOnceWith("\x1b\r");
    for (const init of [{}, { altKey: true }, { ctrlKey: true, shiftKey: true }, { shiftKey: true, isComposing: true }])
      expect(terminal.handler(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ...init }))).toBe(true);
    expect(terminal.input).toHaveBeenCalledOnce();
  } finally {
    term.dispose();
  }
});

it("keeps embedded sign-in terminals out of URL handlers unless allowUrlHandlers is opted in", async () => {
  const { createLinkHandler, LINK_HANDLER } = await import("./session");
  const signIn = createEmbeddedTerminal(document.createElement("div"), { onData: vi.fn(), onResize: vi.fn() });
  try {
    expect(terminal.options.linkHandler).toBe(LINK_HANDLER);
    expect(createLinkHandler).not.toHaveBeenCalled();
  } finally {
    signIn.dispose();
  }

  const consoleTerm = createEmbeddedTerminal(document.createElement("div"), {
    onData: vi.fn(),
    onResize: vi.fn(),
    allowUrlHandlers: true,
  });
  try {
    expect(createLinkHandler).toHaveBeenCalledWith(true);
  } finally {
    consoleTerm.dispose();
  }
});
