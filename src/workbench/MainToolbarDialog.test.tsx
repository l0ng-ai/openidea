import { StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { registerTitleItem } from "@/workbench/contributions";

const io = vi.hoisted(() => ({
  open: vi.fn<() => Promise<string | null>>(),
  read: vi.fn<(path: string, fresh?: boolean) => Promise<string | null>>(),
}));
vi.mock("@/platform/dialog", () => ({ open: io.open }));
vi.mock("./mainToolbar", async (original) => ({
  ...(await original<typeof import("./mainToolbar")>()),
  readIconFile: io.read,
}));
const { MainToolbarDialogHost, showCustomizeToolbar } = await import("./MainToolbarDialog");

const rowIcon = (list: HTMLElement, text: string) =>
  within(list).getByText(text).parentElement!.querySelector("svg")!.innerHTML;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
/** A single click as a browser sends it: the list highlights on mousedown. */
const press = (el: HTMLElement) => {
  fireEvent.mouseDown(el);
  fireEvent.click(el);
};
const chooser = () => screen.getByRole("dialog", { name: "Choose Action Icon" });
const search = () => within(chooser()).getByRole("combobox", { name: "Search icons" });
const highlighted = () => within(chooser()).getByRole("listbox").querySelector("[aria-selected=true]")?.textContent;

describe("Customize Main Toolbar", () => {
  let dispose: (() => void) | undefined;
  beforeEach(() => {
    io.open.mockReset();
    io.read.mockReset();
  });
  afterEach(() => dispose?.());

  function open() {
    dispose = registerActions([
      { id: "test.iconless", title: "Iconless Test Action", run: () => {} },
      { id: "test.bug", title: "Bug Test Action", icon: "debug", run: () => {} },
      { id: "test.close", title: "Close Test Action", icon: "close", run: () => {} },
    ]);
    render(
      <StrictMode>
        <MainToolbarDialogHost />
      </StrictMode>,
    );
    act(() => showCustomizeToolbar());
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    const picker = screen.getByRole("listbox", { name: "Actions and widgets to add" });
    const icons = { bug: rowIcon(picker, "Bug Test Action"), placeholder: rowIcon(picker, "Iconless Test Action") };
    fireEvent.click(within(picker).getByText("Iconless Test Action"), { detail: 2 });
    return { left: screen.getByRole("listbox", { name: "Left group" }), ...icons };
  }

  it("offers a widget left out of the default toolbar once, in place of the action it runs", () => {
    const offAction = registerActions([{ id: "test.listen", title: "Listen Test Action", run: () => {} }]);
    const offWidget = registerTitleItem({
      id: "test.listenWidget",
      title: "Listen Test Widget",
      align: "right",
      priority: 0,
      defaultVisible: false,
      action: "test.listen",
      component: () => null,
    });
    try {
      render(<MainToolbarDialogHost />);
      act(() => showCustomizeToolbar());
      expect(screen.queryByText("Listen Test Widget")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Add…" }));
      const picker = screen.getByRole("listbox", { name: "Actions and widgets to add" });
      expect(within(picker).getByText("Listen Test Widget")).toBeTruthy();
      expect(within(picker).queryByText("Listen Test Action")).toBeNull();
    } finally {
      offWidget();
      offAction();
    }
  });

  it("offers visible actions that have no icon of their own", () => {
    const { left } = open();
    expect(within(left).getByText("Iconless Test Action")).toBeTruthy();
  });

  it("changes an entry's icon in Choose Action Icon, and resets it with the action's own icon", () => {
    const { left, bug, placeholder } = open();
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    expect(highlighted()).toBe("Default icon");
    press(within(chooser()).getByText("Bug Test Action"));
    expect(highlighted()).toBe("Bug Test Action");
    expect(rowIcon(left, "Iconless Test Action")).toBe(placeholder);
    fireEvent.click(within(chooser()).getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("dialog", { name: "Choose Action Icon" })).toBeNull();
    expect(rowIcon(left, "Iconless Test Action")).toBe(bug);

    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    expect(highlighted()).toBe("Bug Test Action");
    press(within(chooser()).getByText("Find"));
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Choose Action Icon" })).toBeNull();
    expect(rowIcon(left, "Iconless Test Action")).toBe(bug);

    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    fireEvent.change(search(), { target: { value: "Default icon" } });
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Choose Action Icon" })).toBeNull();
    expect(rowIcon(left, "Iconless Test Action")).toBe(placeholder);
  });

  it("keeps the latest Browse… when an earlier file read finishes last", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    const slow = deferred<string | null>();
    const fast = deferred<string | null>();
    io.open.mockResolvedValueOnce("/icons/slow.svg").mockResolvedValueOnce("/icons/fast.svg");
    io.read.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    fireEvent.keyDown(search(), { key: "Enter", shiftKey: true });
    await act(async () => {});
    fireEvent.click(within(chooser()).getByRole("button", { name: "Browse…" }));
    await act(async () => fast.resolve("plus"));
    await act(async () => slow.resolve("minus"));
    expect(highlighted()).toBe("fast.svg");
    expect(within(chooser()).queryByText("slow.svg")).toBeNull();
    expect(io.read).toHaveBeenCalledWith("/icons/fast.svg", true);
  });

  it("refuses a file that can't be shown, and keeps nothing from a read that ends after closing", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    io.open.mockResolvedValueOnce("/icons/bad.png");
    io.read.mockResolvedValueOnce(null);
    fireEvent.click(within(chooser()).getByRole("button", { name: "Browse…" }));
    expect(await within(chooser()).findByRole("alert")).toBeTruthy();

    const late = deferred<string | null>();
    io.open.mockResolvedValueOnce("/icons/late.svg");
    io.read.mockReturnValueOnce(late.promise);
    fireEvent.click(within(chooser()).getByRole("button", { name: "Browse…" }));
    await act(async () => {});
    fireEvent.click(within(chooser()).getByRole("button", { name: "Cancel" }));
    await act(async () => late.resolve("plus"));
    expect(screen.queryByRole("dialog", { name: "Choose Action Icon" })).toBeNull();
  });

  it("waits for a file to read before OK, and refuses a file that no longer reads", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    const read = deferred<string | null>();
    io.open.mockResolvedValueOnce("/icons/a.svg");
    io.read.mockReturnValueOnce(read.promise);
    fireEvent.click(within(chooser()).getByRole("button", { name: "Browse…" }));
    await act(async () => {});
    const ok = within(chooser()).getByRole("button", { name: "OK" });
    expect(ok.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(chooser()).toBeTruthy();
    await act(async () => read.resolve("plus"));
    expect(highlighted()).toBe("a.svg");

    io.read.mockResolvedValueOnce(null);
    fireEvent.click(ok);
    expect(await within(chooser()).findByRole("alert")).toBeTruthy();
    expect(io.read).toHaveBeenLastCalledWith("/icons/a.svg", true);
  });

  it("keeps an icon no action offers any more, so OK alone changes nothing", () => {
    const { left, placeholder } = open();
    const off = registerActions([{ id: "test.plugin", title: "Plugin Test Action", icon: "terminal", run: () => {} }]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    press(within(chooser()).getByText("Plugin Test Action"));
    fireEvent.click(within(chooser()).getByRole("button", { name: "OK" }));
    const chosen = rowIcon(left, "Iconless Test Action");
    expect(chosen).not.toBe(placeholder);
    off();

    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    expect(highlighted()).toBe("terminal");
    fireEvent.click(within(chooser()).getByRole("button", { name: "OK" }));
    expect(rowIcon(left, "Iconless Test Action")).toBe(chosen);
  });

  it("lists an action's own icon even when it isn't offered to others", () => {
    open();
    const picker = () => screen.getByRole("listbox", { name: "Actions and widgets to add" });
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    fireEvent.click(within(picker()).getByText("Close Test Action"), { detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    expect(highlighted()).toBe("close");
    press(within(chooser()).getByText("Find"));
    fireEvent.click(within(chooser()).getByRole("button", { name: "OK" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Icon…" }));
    expect(highlighted()).toBe("Find");
    press(within(chooser()).getByText("close"));
    expect(highlighted()).toBe("close");
  });

  it("offers Edit Icon… only for an action that exists", () => {
    open();
    expect(screen.getByRole("button", { name: "Edit Icon…" }).hasAttribute("disabled")).toBe(false);
    act(() => dispose?.());
    dispose = undefined;
    expect(screen.getByRole("button", { name: "Edit Icon…" }).hasAttribute("disabled")).toBe(true);
  });

  it("adds a separator after the selected entry and removes it again", () => {
    const { left } = open();
    const separators = () => within(left).queryAllByRole("img", { name: "Separator" });
    fireEvent.click(screen.getByRole("button", { name: "Add Separator" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Separator" }));
    expect(separators()).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Edit Icon…" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(separators()).toHaveLength(1);
    // A removed separator is gone, not a widget to add back.
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    expect(
      within(screen.getByRole("listbox", { name: "Actions and widgets to add" })).queryByText("Separator"),
    ).toBeNull();
  });
});
