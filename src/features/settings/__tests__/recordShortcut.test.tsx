import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RecordShortcutDialog } from "../keymap/RecordShortcutDialog";
import { MessagesHost } from "@/workbench/messages";
import { usePlatform } from "@/platform/platformInfo";

afterEach(cleanup);
const originalPlatform = usePlatform.getState();
afterEach(() => usePlatform.setState(originalPlatform));

const target = { id: "my.action", title: "My Action", category: "Code", when: "editorFocus" };
const existing = { id: "code.duplicateLine", title: "Duplicate Line", category: "Code", when: "editorFocus" };

describe("Keyboard Shortcut dialog", () => {
  it.each([
    [{ key: "Escape", code: "Escape" }, "Escape"],
    [{ key: "Escape", code: "Escape", shiftKey: true }, "Shift+Escape"],
    [{ key: "Tab", code: "Tab" }, "Tab"],
    [{ key: "Tab", code: "Tab", shiftKey: true }, "Shift+Tab"],
  ])("records %j without closing the dialog or stealing focus", (init, expected) => {
    usePlatform.setState({ os: "windows" });
    const onCancel = vi.fn();
    const onSubmit = vi.fn();
    render(
      <RecordShortcutDialog
        action={target}
        actions={[target]}
        draft={{ preset: "intellij-windows", overrides: {} }}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    );
    const first = screen.getByRole("textbox", { name: "First stroke" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, init);
    expect(onCancel).not.toHaveBeenCalled();
    expect(first).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onSubmit).toHaveBeenCalledWith(expected, [], false);
  });

  it("moves focus between first and second stroke recorders when toggling Second stroke", () => {
    usePlatform.setState({ os: "windows" });
    const onSubmit = vi.fn();
    render(
      <RecordShortcutDialog
        action={target}
        actions={[target]}
        draft={{ preset: "intellij-windows", overrides: {} }}
        onCancel={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const first = screen.getByRole("textbox", { name: "First stroke" });
    const second = screen.getByRole("textbox", { name: "Second stroke" });
    const checkbox = screen.getByRole("checkbox", { name: "Second stroke:" });

    fireEvent.keyDown(first, { key: "k", code: "KeyK", ctrlKey: true });
    fireEvent.click(checkbox);
    expect(second).toHaveFocus();

    // Unchecking returns focus to the first stroke recorder.
    fireEvent.click(checkbox);
    expect(first).toHaveFocus();

    fireEvent.click(checkbox);
    expect(second).toHaveFocus();

    fireEvent.keyDown(second, { key: "c", code: "KeyC", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onSubmit).toHaveBeenCalledWith("Ctrl+K Ctrl+C", [], false);
  });

  it("ignores trackpad page swipes in the second stroke recorder", () => {
    usePlatform.setState({ os: "windows" });
    render(
      <RecordShortcutDialog
        action={target}
        actions={[target]}
        draft={{ preset: "intellij-windows", overrides: {} }}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    const first = screen.getByRole("textbox", { name: "First stroke" });
    const second = screen.getByRole("textbox", { name: "Second stroke" });
    const checkbox = screen.getByRole("checkbox", { name: "Second stroke:" });

    fireEvent.keyDown(first, { key: "k", code: "KeyK", ctrlKey: true });
    fireEvent.click(checkbox);
    second.focus();
    fireEvent(window, new CustomEvent("ide:page-swipe", { detail: "SwipeLeft" }));
    fireEvent(window, new CustomEvent("ide:page-swipe", { detail: "SwipeRight" }));
    expect(second).toHaveTextContent("Press a shortcut");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("advances focus from first stroke to second stroke when second stroke is already enabled", () => {
    usePlatform.setState({ os: "windows" });
    render(
      <RecordShortcutDialog
        action={target}
        actions={[target]}
        draft={{ preset: "intellij-windows", overrides: {} }}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    const first = screen.getByRole("textbox", { name: "First stroke" });
    const second = screen.getByRole("textbox", { name: "Second stroke" });
    const checkbox = screen.getByRole("checkbox", { name: "Second stroke:" });

    fireEvent.click(checkbox);
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "k", code: "KeyK", ctrlKey: true });
    expect(second).toHaveFocus();
  });

  it("supports 3-way conflict resolution: Cancel keeps dialog open, Remove and Leave submit choice", async () => {
    usePlatform.setState({ os: "macos" });
    const onSubmit = vi.fn();
    render(
      <>
        <RecordShortcutDialog
          action={target}
          actions={[target, existing]}
          draft={{ preset: "intellij-macos", overrides: {} }}
          onCancel={() => {}}
          onSubmit={onSubmit}
        />
        <MessagesHost />
      </>,
    );
    const recorder = screen.getByRole("dialog", { name: "Keyboard Shortcut: My Action" });
    const first = within(recorder).getByRole("textbox", { name: "First stroke" });
    fireEvent.keyDown(first, { key: "d", code: "KeyD", metaKey: true });
    expect(within(recorder).getByText("Duplicate Line")).toBeVisible();

    // 1. Cancel leaves the shortcut dialog open and does not submit.
    fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
    let warning = await screen.findByRole("dialog", { name: "Warning" });
    await act(async () => {
      fireEvent.click(within(warning).getByRole("button", { name: "Cancel" }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Keyboard Shortcut: My Action" })).toBeVisible();

    // 2. Remove passes removeConflicts = true.
    fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
    warning = await screen.findByRole("dialog", { name: "Warning" });
    await act(async () => {
      fireEvent.click(within(warning).getByRole("button", { name: "Remove" }));
    });
    expect(onSubmit).toHaveBeenCalledWith("Meta+D", [expect.objectContaining({ actionId: existing.id })], true);

    // 3. Leave passes removeConflicts = false.
    onSubmit.mockClear();
    fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
    warning = await screen.findByRole("dialog", { name: "Warning" });
    await act(async () => {
      fireEvent.click(within(warning).getByRole("button", { name: "Leave" }));
    });
    expect(onSubmit).toHaveBeenCalledWith("Meta+D", [expect.objectContaining({ actionId: existing.id })], false);
  });
});
