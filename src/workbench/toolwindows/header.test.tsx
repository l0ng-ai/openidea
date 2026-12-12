import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PhoneStack } from "@/ui/PhoneStack";
import { Tabs } from "@/ui";
import { useI18n } from "@/platform/i18n";
import { registerToolWindow } from "../contributions";
import { installToolWindowActions } from "./actions";
import { isToolWindowVisible, resetToolWindowLayout, showToolWindow, useToolWindowLayout, viewModeOf } from "./store";
import { ToolWindowAsPage, ToolWindowLayout } from "./ToolWindows";

const Empty = () => null;
const closeContentTab = vi.fn();
let disposers: Array<() => void> = [];

beforeEach(() => {
  resetToolWindowLayout();
  closeContentTab.mockClear();
  disposers = [
    installToolWindowActions(),
    registerToolWindow({
      id: "run",
      title: "Run",
      icon: "terminal",
      anchor: "bottom",
      requiresProject: false,
      component: Empty,
    }),
    registerToolWindow({
      id: "problems",
      title: "Problems",
      icon: "file",
      anchor: "bottom",
      requiresProject: false,
      component: Empty,
      headerContent: () => (
        <div role="tablist" aria-label="Views">
          <Tabs items={[{ id: "file", label: "File" }]} activeId="file" onSelect={() => {}} onClose={closeContentTab} />
        </div>
      ),
    }),
  ];
});

afterEach(() => disposers.forEach((d) => d()));

const header = (id: string) => document.querySelector<HTMLElement>(`[data-toolwindow="${id}"] header`)!;

it("middle click on the header hides the tool window", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  expect(isToolWindowVisible("run")).toBe(true);
  fireEvent.mouseDown(header("run"), { button: 1 });
  expect(isToolWindowVisible("run")).toBe(false);
});

it("middle click on the header title hides the tool window", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  fireEvent.mouseDown(screen.getByText("Run"), { button: 1 });
  expect(isToolWindowVisible("run")).toBe(false);
});

it("shift-click on the header hides the tool window, as IDEA does", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  expect(isToolWindowVisible("run")).toBe(true);
  fireEvent.mouseDown(header("run"), { button: 0, shiftKey: true });
  expect(isToolWindowVisible("run")).toBe(false);
});

it("a plain left click on the header leaves the tool window open", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  fireEvent.mouseDown(header("run"), { button: 0 });
  expect(isToolWindowVisible("run")).toBe(true);
});

it("shift-click on a header button leaves the tool window open", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  fireEvent.mouseDown(screen.getByRole("button", { name: "Hide" }), { button: 0, shiftKey: true });
  expect(isToolWindowVisible("run")).toBe(true);
});

it("middle click on a header button leaves the tool window open", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  fireEvent.mouseDown(screen.getByRole("button", { name: "Hide" }), { button: 1 });
  expect(isToolWindowVisible("run")).toBe(true);
});

it("middle click on a header content tab closes the tab, not the window", () => {
  showToolWindow("problems");
  render(<ToolWindowLayout editor={null} />);
  const tab = screen.getByRole("tab", { name: "File" });
  fireEvent.mouseDown(tab, { button: 1 });
  fireEvent.mouseUp(tab, { button: 1 });
  expect(closeContentTab).toHaveBeenCalledWith("file");
  expect(isToolWindowVisible("problems")).toBe(true);
});

it("header double click hides the editor and restores its previous size", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={<input aria-label="Editor" />} />);
  const editor = screen.getByRole("textbox", { name: "Editor" });
  const sizes = useToolWindowLayout.getState().sizes;
  editor.focus();
  fireEvent.doubleClick(header("run"));
  expect(editor).not.toBeVisible();
  expect(editor).not.toHaveFocus();
  expect(useToolWindowLayout.getState().focusRequest?.id).toBe("run");
  fireEvent.doubleClick(header("run"));
  expect(editor).toBeVisible();
  expect(useToolWindowLayout.getState().sizes).toEqual(sizes);
});

it("View Mode › Undock lays the window over the editor and frees its track", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  const area = document.querySelector<HTMLElement>('[data-slot="bottom"]')!;
  const grid = area.closest<HTMLElement>('[data-anchor="bottom"]')!.parentElement!;
  expect(grid.style.getPropertyValue("--tw-bottom")).not.toBe("0px");

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View Mode" }));
  expect(screen.getByRole("menuitemcheckbox", { name: "Dock Pinned" })).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Undock" }));

  expect(viewModeOf("run")).toBe("undock");
  expect(isToolWindowVisible("run")).toBe(true);
  expect(grid.style.getPropertyValue("--tw-bottom")).toBe("0px");
  expect(area.style.getPropertyValue("--undock-size")).toBe(`${useToolWindowLayout.getState().sizes.bottom}px`);
  expect(screen.getByRole("separator", { name: "Resize undocked bottom tool window" })).toBeInTheDocument();
});

it("a menu opened from the header returns focus to the window, not the editor", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={<input aria-label="Editor" />} />);
  screen.getByRole("textbox", { name: "Editor" }).focus();
  const options = screen.getByRole("button", { name: "Options" });
  // Like WebKit, jsdom doesn't focus a clicked button.
  fireEvent.click(options);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(options);
});

it("shows the header title in a language chosen while the window is open", () => {
  showToolWindow("run");
  render(<ToolWindowLayout editor={null} />);
  expect(header("run").textContent).toContain("Run");
  const before = useI18n.getState().texts;
  try {
    act(() => useI18n.setState({ texts: { Run: "运行" } }));
    expect(header("run").textContent).toContain("运行");
  } finally {
    act(() => useI18n.setState({ texts: before }));
  }
});

it("skips hidden and inert focus targets when activating a tool window", () => {
  vi.useFakeTimers();
  const dispose = registerToolWindow({
    id: "hidden-inputs",
    title: "Hidden Inputs",
    icon: "file",
    anchor: "right",
    requiresProject: false,
    component: () => (
      <div>
        <input type="file" aria-label="Hidden file" style={{ display: "none" }} />
        <input type="hidden" value="secret" />
        <div hidden>
          <input aria-label="In hidden panel" data-autofocus="" />
        </div>
        <div inert>
          <input aria-label="In inert container" />
        </div>
        <div style={{ display: "none" }}>
          <input aria-label="In display-none wrapper" />
        </div>
        <textarea aria-label="Visible composer" />
      </div>
    ),
  });
  try {
    render(<ToolWindowLayout editor={<input aria-label="Editor" />} />);
    screen.getByRole("textbox", { name: "Editor" }).focus();
    act(() => showToolWindow("hidden-inputs", true));
    act(() => vi.runAllTimers());
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Visible composer" }));
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("falls back to the tool window body when only hidden focus targets exist", () => {
  vi.useFakeTimers();
  const dispose = registerToolWindow({
    id: "only-hidden",
    title: "Only Hidden",
    icon: "file",
    anchor: "right",
    requiresProject: false,
    component: () => (
      <div>
        <input type="file" aria-label="Hidden file" style={{ display: "none" }} />
        <button type="button">Action</button>
      </div>
    ),
  });
  try {
    render(<ToolWindowLayout editor={<input aria-label="Editor" />} />);
    screen.getByRole("textbox", { name: "Editor" }).focus();
    act(() => showToolWindow("only-hidden", true));
    act(() => vi.runAllTimers());
    const body = document.querySelector<HTMLElement>('[data-toolwindow="only-hidden"] [data-toolwindow-body]')!;
    expect(document.activeElement).toBe(body);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it("returning to a phone task list does not focus its search field", async () => {
  vi.useFakeTimers();
  const dispose = registerToolWindow({
    id: "phone-tasks",
    title: "Tasks",
    icon: "file",
    anchor: "right",
    requiresProject: false,
    component: function Tasks() {
      const [open, setOpen] = useState(true);
      return (
        <PhoneStack
          detail={
            open ? (
              <button type="button" onClick={() => setOpen(false)}>
                Back
              </button>
            ) : null
          }
        >
          <input aria-label="Search tasks" />
        </PhoneStack>
      );
    },
  });
  try {
    render(
      <ToolWindowAsPage.Provider value={true}>
        <ToolWindowLayout editor={null} />
      </ToolWindowAsPage.Provider>,
    );
    act(() => showToolWindow("phone-tasks", true));
    act(() => vi.advanceTimersToNextFrame());
    const body = document.querySelector<HTMLElement>('[data-toolwindow="phone-tasks"] [data-toolwindow-body]')!;
    expect(body).toHaveFocus();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
    });
    const search = screen.getByRole("textbox", { name: "Search tasks" });
    expect(body).toHaveFocus();

    act(() => showToolWindow("phone-tasks", true));
    act(() => vi.advanceTimersToNextFrame());
    expect(body).toHaveFocus();
    search.focus();
    expect(search).toHaveFocus();
  } finally {
    dispose();
    vi.useRealTimers();
  }
});
