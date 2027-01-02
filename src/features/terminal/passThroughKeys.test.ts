import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTerminalKeys } from "./keys";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { registerAction } from "@/platform/actions";
import { setContext, clearContext } from "@/platform/context";
import { usePlatform } from "@/platform/platformInfo";

const mock = vi.hoisted(() => ({
  session: {
    hasSelection: false,
    send: vi.fn(),
    copySelection: vi.fn(),
    completion: { key: vi.fn((_key: string) => false), open: vi.fn(() => false) },
  },
  settings: { terminal: { overrideIdeShortcuts: true } },
}));
vi.mock("./loader", () => ({
  terminalRuntime: () => ({
    sessionFromElement: () => mock.session,
    // CLI editor tabs have no tool-window Close/Find of their own.
    cliSessionFromElement: () => undefined,
    isCliSession: () => false,
  }),
}));
vi.mock("@/platform/workflowSettings", () => ({ workflowSettings: () => mock.settings }));

beforeEach(() => usePlatform.setState({ os: "windows" }));
afterEach(() => usePlatform.setState({ os: "macos" }));
afterEach(() => vi.clearAllMocks());

describe("terminal pass-through keys (#8651)", () => {
  it.each([
    { os: "windows", preset: "intellij-windows", init: { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true } },
    { os: "macos", preset: "intellij-macos", init: { key: "t", code: "KeyT", metaKey: true } },
  ])(
    "gives New Terminal Tab's $os key to the terminal, not a user's Reopen Closed Tab",
    async ({ os, preset, init }) => {
      const terminalNew = vi.fn();
      const reopen = vi.fn();
      const removeTerminalNew = registerAction({
        id: "terminal.new",
        title: "New Terminal Tab",
        keyWhen: "terminalFocus",
        run: terminalNew,
      });
      const removeReopen = registerAction({ id: "editor.reopenClosedTab", title: "Reopen Closed Tab", run: reopen });
      mock.settings.terminal.overrideIdeShortcuts = true;
      const newTabBinding = os === "macos" ? ["Meta+T"] : ["Ctrl+Shift+T"];
      useKeymap.setState({
        preset,
        overrides: { "editor.reopenClosedTab": newTabBinding },
      });
      setContext("terminalFocus", true);
      const removeKeys = installTerminalKeys();
      const removeDispatcher = installKeyboardDispatcher();
      try {
        usePlatform.setState({ os });
        const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
        window.dispatchEvent(event);
        await Promise.resolve();
        expect(terminalNew).toHaveBeenCalledOnce();
        expect(reopen).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(true);
      } finally {
        removeDispatcher();
        removeKeys();
        removeReopen();
        removeTerminalNew();
        clearContext("terminalFocus");
        useKeymap.setState({ preset: useKeymap.getInitialState().preset, overrides: {} });
      }
    },
  );

  it.each([true, false])(
    "keeps the shell's Alt+Left and a passed key bound to no allowed action working, override %s",
    (override) => {
      mock.settings.terminal.overrideIdeShortcuts = override;
      useKeymap.setState({ preset: "intellij-windows", overrides: {} });
      const wordBack = vi.fn();
      const altF15 = vi.fn();
      const removePrevTab = registerAction({ id: "editor.prevTab", title: "Previous Tab", run: wordBack });
      useKeymap.setState({
        preset: "intellij-windows",
        overrides: { "editor.prevTab": ["Alt+Left"], "window.zoom": ["Alt+F15"] },
      });
      const removeZoom = registerAction({ id: "window.zoom", title: "Zoom", run: altF15 });
      const removeKeys = installTerminalKeys();
      const removeDispatcher = installKeyboardDispatcher();
      try {
        // Alt+Left is a shell word movement: the terminal sends it to the shell and keeps
        // the IDE's Previous Tab out.
        const altLeft = new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          code: "ArrowLeft",
          altKey: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(altLeft);
        expect(mock.session.send).toHaveBeenCalledWith("\x1bb");
        expect(wordBack).not.toHaveBeenCalled();
        expect(altLeft.defaultPrevented).toBe(true);

        // Alt+F15 is passed through and bound to no allowed terminal action: the IDE
        // binding still runs, as before.
        const f15 = new KeyboardEvent("keydown", {
          key: "F15",
          code: "F15",
          altKey: true,
          bubbles: true,
          cancelable: true,
        });
        window.dispatchEvent(f15);
        expect(altF15).toHaveBeenCalledOnce();
        expect(f15.defaultPrevented).toBe(true);
        expect(mock.session.send).toHaveBeenCalledTimes(1);
      } finally {
        removeDispatcher();
        removeKeys();
        removeZoom();
        removePrevTab();
        useKeymap.setState({ preset: useKeymap.getInitialState().preset, overrides: {} });
      }
    },
  );
});

describe("completion popup keys", () => {
  const press = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  let removeKeys: () => void;
  beforeEach(() => (removeKeys = installTerminalKeys()));
  afterEach(() => removeKeys());

  it("takes a plain key the popup uses and leaves the others to the shell", () => {
    const { completion } = mock.session;
    expect(press({ key: "Tab", code: "Tab" })).toBe(false);
    completion.key.mockReturnValueOnce(true);
    expect(press({ key: "Enter", code: "Enter" })).toBe(true);
    completion.key.mockClear();
    press({ key: "ArrowUp", code: "ArrowUp", shiftKey: true });
    expect(completion.key).not.toHaveBeenCalled();
  });

  it("opens the popup on Basic Completion at a prompt only", () => {
    useKeymap.setState({ preset: "intellij-windows" });
    const ctrlSpace = { key: " ", code: "Space", ctrlKey: true };
    try {
      expect(press(ctrlSpace)).toBe(false);
      mock.session.completion.open.mockReturnValueOnce(true);
      expect(press(ctrlSpace)).toBe(true);
    } finally {
      useKeymap.setState({ preset: useKeymap.getInitialState().preset });
    }
  });
});
