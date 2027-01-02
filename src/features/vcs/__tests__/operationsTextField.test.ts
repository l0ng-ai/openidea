import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as DialogsModule from "../dialogs";
import { clearContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { registerVcsActions } from "../actions";

const openDialog = vi.hoisted(() => vi.fn());
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof DialogsModule>()),
  openDialog,
}));

const initialKeymap = useKeymap.getState();
let uninstall: (() => void) | null = null;
let dispose: () => void;

beforeEach(() => {
  openDialog.mockClear();
  setContext("projectOpen", true);
  useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: initialKeymap.extensions });
  dispose = registerVcsActions();
  uninstall = installKeyboardDispatcher(window);
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  dispose();
  clearContext("projectOpen");
  useKeymap.setState({
    preset: initialKeymap.preset,
    overrides: initialKeymap.overrides,
    extensions: initialKeymap.extensions,
  });
});

function pressCtrlV(target: HTMLElement) {
  const event = new KeyboardEvent("keydown", {
    key: "v",
    code: "KeyV",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("VCS Operations shortcut in text fields", () => {
  it("leaves Ctrl+V to the text field instead of opening VCS Operations", () => {
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      field.focus();
      const event = pressCtrlV(field);
      expect(event.defaultPrevented).toBe(false);
      expect(openDialog).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });

  it("still opens VCS Operations from Ctrl+V outside a text field", () => {
    const tree = document.body.appendChild(document.createElement("div"));
    tree.tabIndex = 0;
    try {
      tree.focus();
      const event = pressCtrlV(tree);
      expect(event.defaultPrevented).toBe(true);
      expect(openDialog).toHaveBeenCalledOnce();
    } finally {
      tree.remove();
    }
  });
});
