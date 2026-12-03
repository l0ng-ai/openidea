import { afterEach, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ContributedToolbar } from "./ContributedToolbar";
import { registerMenuSlotItem } from "./contributions";
import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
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
it("takes focus on a click from a tool window only", async () => {
  const focused: (Element | null)[] = [];
  offs.push(
    registerAction({ id: "test.focus", title: "Act", run: () => void focused.push(document.activeElement) }),
    registerMenuSlotItem("editor.title", { action: "test.focus", label: "Act", icon: "run" }),
  );
  render(
    <>
      <textarea aria-label="Editor" />
      <ContributedToolbar slot="editor.title" />
    </>,
  );
  const editor = screen.getByRole("textbox", { name: "Editor" });
  const button = screen.getByRole("button", { name: "Act" });
  editor.focus();
  await userEvent.click(button);
  expect(focused).toEqual([editor]);
  expect(editor).toHaveFocus();
  // Editor actions are off while a tool window has focus, so there the button takes it.
  setContext("toolWindowFocus", true);
  offs.push(() => setContext("toolWindowFocus", false));
  await userEvent.click(button);
  expect(button).toHaveFocus();
});
