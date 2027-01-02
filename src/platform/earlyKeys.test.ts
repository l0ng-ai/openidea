import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "./actions";
import { queueEarlyKeys } from "./earlyKeys";
import { installKeyboardDispatcher, useKeymap } from "./keymap";
import { beginFeaturesReady, finishFeaturesReady } from "./startupReadiness";

const initialKeymap = useKeymap.getState();
let cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.forEach((d) => d());
  cleanups = [];
  useKeymap.setState(initialKeymap);
  vi.restoreAllMocks();
});

describe("early keys", () => {
  it("replays a shortcut pressed while features load once the dispatcher installs", () => {
    const run = vi.fn();
    const disposeAction = registerAction({ id: "test.earlyShortcut", title: "Early", run });
    useKeymap.setState({ overrides: { "test.earlyShortcut": ["F13"] } });
    const keys = queueEarlyKeys(window);
    cleanups.push(keys.cancel, disposeAction);
    const press = () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F13", code: "F13", bubbles: true, cancelable: true }));

    press();
    expect(run).not.toHaveBeenCalled();
    const uninstall = installKeyboardDispatcher(window);
    cleanups.push(uninstall);
    keys.release();
    expect(run).toHaveBeenCalledOnce();
  });

  it("holds a shortcut whose feature is still loading and runs it once that registered it", async () => {
    const run = vi.fn();
    const delivered = vi.fn();
    beginFeaturesReady();
    try {
      useKeymap.setState({ overrides: { "test.lateShortcut": ["F14"] } });
      const keys = queueEarlyKeys(window);
      cleanups.push(keys.cancel);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F14", code: "F14", bubbles: true, cancelable: true }));
      window.addEventListener("keydown", delivered);
      cleanups.push(() => window.removeEventListener("keydown", delivered));
      const uninstall = installKeyboardDispatcher(window);
      cleanups.push(uninstall);
      keys.release();
      // No feature registered the action yet: the key is neither dropped nor passed on.
      expect(delivered).not.toHaveBeenCalled();
      cleanups.push(registerAction({ id: "test.lateShortcut", title: "Late", run }));
      finishFeaturesReady();
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(delivered).not.toHaveBeenCalled();
    } finally {
      finishFeaturesReady();
    }
  });

  it("replays the pressed event itself, so its key code and modifiers are the user's", async () => {
    useKeymap.setState({ overrides: { "test.heldShortcut": ["Ctrl+Shift+F16"] } });
    beginFeaturesReady();
    try {
      // A real press carries `keyCode`; a copy only does when it is made with care.
      const pressed = new KeyboardEvent("keydown", {
        key: "F16",
        code: "F16",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(pressed, "keyCode", { value: 127 });
      const dispatched: KeyboardEvent[] = [];
      // Registered after the dispatcher, so it sees what the dispatcher lets past it.
      const seen = (e: KeyboardEvent) => void dispatched.push(e);
      window.addEventListener("keydown", seen, true);
      cleanups.push(() => window.removeEventListener("keydown", seen, true));
      const uninstall = installKeyboardDispatcher(window);
      cleanups.push(uninstall);
      window.dispatchEvent(pressed);
      finishFeaturesReady();
      await vi.waitFor(() => expect(dispatched).toHaveLength(2));
      expect(dispatched[1]).toBe(pressed);
      expect(dispatched[1]).toMatchObject({ keyCode: 127, ctrlKey: true, shiftKey: true, key: "F16", code: "F16" });
    } finally {
      finishFeaturesReady();
    }
  });

  it("replays after feature capture handlers so terminal and Vim keep precedence", () => {
    const calls: string[] = [];
    const keys = queueEarlyKeys(window);
    cleanups.push(keys.cancel);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "r", code: "KeyR", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(calls).toEqual([]);
    const feature = (e: KeyboardEvent) => {
      calls.push("terminal");
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", feature, true);
    cleanups.push(() => window.removeEventListener("keydown", feature, true));
    const uninstall = installKeyboardDispatcher(window);
    cleanups.push(uninstall);
    keys.release();
    expect(calls).toEqual(["terminal"]);
  });
});
