import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "./actions";
import { queueEarlyKeys } from "./earlyKeys";
import { installKeyboardDispatcher, useKeymap } from "./keymap";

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
