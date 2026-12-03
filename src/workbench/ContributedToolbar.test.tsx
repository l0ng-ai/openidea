import { afterEach, expect, it, vi } from "vitest";
import { render, screen, createEvent, fireEvent } from "@testing-library/react";
import { ContributedToolbar } from "./ContributedToolbar";
import { registerMenuSlotItem } from "./contributions";
import { registerAction } from "@/platform/actions";
import { TEXT_WHEN } from "@/editor/core/actions";
import { clearContext, setContext } from "@/platform/context";
const offs: (() => void)[] = [];
afterEach(() =>
  offs
    .splice(0)
    .reverse()
    .forEach((f) => f()),
);
it("renders toolbar slots with command icons and honors when clauses", () => {
  const run = vi.fn();
  offs.push(registerAction({ id: "test.pluginMenu", title: "Plugin action", icon: "run", run }));
  offs.push(
    registerMenuSlotItem("editor.title", {
      action: "test.pluginMenu",
      label: "Plugin action",
      icon: "run",
      when: "editorLang == sql",
    }),
  );
  setContext("editorLang", "sql");
  const r = render(<ContributedToolbar slot="editor.title" />);
  fireEvent.click(screen.getByRole("button", { name: /Plugin action/ }));
  expect(run).toHaveBeenCalledOnce();
  r.unmount();
  setContext("editorLang", "text");
  render(<ContributedToolbar slot="editor.title" />);
  expect(screen.queryByRole("button")).toBeNull();
});
it("keeps the editor's focus on mousedown, so a text action's click still runs", () => {
  const run = vi.fn();
  offs.push(registerAction({ id: "test.pluginFold", title: "Plugin Fold", when: TEXT_WHEN, run }));
  offs.push(registerMenuSlotItem("mainToolbar", { action: "test.pluginFold", label: "Plugin Fold" }));
  setContext("editorTextFocus", true);
  const r = render(<ContributedToolbar slot="mainToolbar" />);
  const button = screen.getByRole("button", { name: /Plugin Fold/ });
  // A press that moves focus blurs the editor, and the action's `editorTextFocus`
  // guard then rejects the click: the button silently does nothing.
  const down = createEvent.mouseDown(button);
  fireEvent(button, down);
  expect(down.defaultPrevented).toBe(true);
  fireEvent.click(button);
  expect(run).toHaveBeenCalledOnce();
  r.unmount();
  clearContext("editorTextFocus");
});
