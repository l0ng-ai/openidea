import { createRef } from "react";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getContext } from "@/platform/context";
import { applyKeymapSettings, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { CombinedDiffView, type CombinedDiffHandle, type CombinedDiffItem } from "../CombinedDiff";
import { registerCompareActions } from "../compare";
import { focusedDiffNavigator } from "../diffNavigator";

vi.mock("../imageDiffFrames", () => ({ loadImageFrames: async () => [{ kind: "absent" }, { kind: "absent" }] }));

const text = (value: string) => ({ type: "text" as const, text: value, label: "Revision" });
const entry = (key: string, gap = 8): CombinedDiffItem => {
  const context = "unchanged\n".repeat(gap);
  return {
    key,
    data: {
      path: `/r/${key}.txt`,
      left: text(`start\nold\n${context}old\n`),
      right: text(`start\nnew\n${context}new\n`),
    },
  };
};
const items = ["one", "two", "three"].map((key) => entry(key));
const block = (key: string) => screen.getByRole("region", { name: `${key}.txt` });
const panes = (key: string) =>
  [...block(key).querySelectorAll<HTMLElement>(".cm-content")].map((el) => EditorView.findFromDOM(el)!);
const line = (view: EditorView) => view.state.doc.lineAt(view.state.selection.main.head).number;
const keyDown = (options: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement!, { key: "F7", code: "F7", ...options });
const previous = () => keyDown({ shiftKey: true });
const focusedLine = async (key: string, expected: number) => {
  await waitFor(() => {
    const view = panes(key).find((v) => v.hasFocus);
    expect(view && line(view)).toBe(expected);
  });
};
const original = useKeymap.getState();
beforeEach(() => {
  applyKeymapSettings("intellij-macos", {});
  const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const unregister = registerCompareActions();
  const uninstall = installKeyboardDispatcher(window);
  return () => {
    scroll.mockRestore();
    uninstall();
    unregister();
    useKeymap.setState(original);
  };
});
afterEach(() => localStorage.removeItem("openidea.vcs.diffOptions"));

it("leaves the first hunk from inside a changed line instead of wrapping within that file", async () => {
  render(<CombinedDiffView items={items} tabKey="changes" />);
  await waitFor(() => expect(panes("two")).toHaveLength(2));
  const view = panes("two")[1]!;
  act(() => {
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 1 } });
    view.focus();
  });
  previous();
  await focusedLine("one", 11);
});

it("mounts the next unfolded file and returns to the previous file's last difference", async () => {
  const files = Array.from({ length: 22 }, (_, index) => entry(String(index)));
  const collapsed = new Set(files.slice(1, 16).map((item) => item.key));
  render(<CombinedDiffView items={files} collapsed={collapsed} tabKey="changes" />);
  const scroller = document.querySelector<HTMLElement>("[data-combined-scroll]")!;
  Object.defineProperty(scroller, "scrollHeight", {
    get: () => Number.parseFloat((scroller.firstElementChild as HTMLElement).style.height),
  });
  scroller.scrollTo = (options?: number | ScrollToOptions) => {
    scroller.scrollTop = typeof options === "number" ? options : (options?.top ?? 0);
    scroller.dispatchEvent(new Event("scroll"));
  };
  scroller.scrollBy = (options?: number | ScrollToOptions) => {
    scroller.scrollTo({ top: scroller.scrollTop + (typeof options === "number" ? options : (options?.top ?? 0)) });
  };
  await waitFor(() => expect(line(panes("0")[1]!)).toBe(2));
  expect(screen.queryByRole("region", { name: "16.txt" })).toBeNull();
  act(() => panes("0")[1]!.focus());
  keyDown();
  await focusedLine("0", 11);
  keyDown();
  await focusedLine("16", 2);
  expect(scroller.scrollTop).toBeGreaterThan(0);
  expect(screen.queryByRole("region", { name: "0.txt" })).toBeNull();
  previous();
  await focusedLine("0", 11);
});

it("steps between adjacent folded headers without moving focus into a difference", () => {
  const active = vi.fn();
  render(
    <CombinedDiffView
      items={items}
      collapsed={new Set(items.map((item) => item.key))}
      tabKey="changes"
      onActiveChange={active}
    />,
  );
  const next = screen.getByRole("button", { name: "Next File" });
  next.focus();
  fireEvent.click(next);
  expect(active).toHaveBeenLastCalledWith("two");
  expect(next).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Previous File" }));
  expect(active).toHaveBeenLastCalledWith("one");
});

it.each(["button", "editor", "outside"])("keeps focus when removing a block with focus on %s", async (where) => {
  const view = (entries: CombinedDiffItem[]) => (
    <>
      <button>Outside</button>
      <CombinedDiffView items={entries} toolbarNavigation="differences" tabKey="changes" />
    </>
  );
  const { rerender } = render(view(items));
  await waitFor(() => expect(panes("two")).toHaveLength(2));
  const outside = screen.getByRole("button", { name: "Outside" });
  act(() => {
    if (where === "editor") panes("two")[1]!.focus();
    else within(block("two")).getByRole("button", { name: "Collapse File" }).focus();
    if (where === "outside") outside.focus();
  });
  rerender(view(items.filter((item) => item.key !== "two")));
  expect(where === "outside" ? outside : document.querySelector("[data-combined-scroll]")).toHaveFocus();
});

it.each(["split", "unified"])(
  "steps from the scroller through %s differences and back across a folded file",
  async (mode) => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode }));
    const boundary = vi.fn();
    const active = vi.fn();
    const mounted = render(
      <CombinedDiffView items={items} tabKey="changes" onBoundary={boundary} onActiveChange={active} />,
    );
    await waitFor(() => expect(line(panes("one").at(-1)!)).toBe(2));
    fireEvent.click(within(block("two")).getByRole("button", { name: "Collapse File" }));
    act(() => document.querySelector<HTMLElement>("[data-combined-scroll]")!.focus());
    keyDown();
    await focusedLine("one", 11);
    keyDown();
    await focusedLine("three", 2);
    expect(active).toHaveBeenLastCalledWith("three");
    previous();
    await focusedLine("one", 11);
    previous();
    await focusedLine("one", 2);
    previous();
    expect(boundary).toHaveBeenCalledExactlyOnceWith(-1);
    mounted.unmount();
    expect(focusedDiffNavigator()).toBeNull();
    expect(getContext().diffEditorFocus).toBe(false);
  },
);

it("uses the focused split pane and the current keymap, leaving focus outside the diff alone", async () => {
  render(
    <>
      <button>Outside</button>
      <CombinedDiffView items={items} tabKey="changes" />
    </>,
  );
  await waitFor(() => expect(panes("one")).toHaveLength(2));
  const left = panes("one")[0]!;
  act(() => {
    left.dispatch({ selection: { anchor: left.state.doc.line(11).from } });
    left.focus();
  });
  applyKeymapSettings("eclipse-macos", {});
  keyDown();
  expect(left.hasFocus).toBe(true);
  keyDown({ ctrlKey: true });
  await focusedLine("two", 2);
  applyKeymapSettings("intellij-macos", { "diff.prevDifference": ["Alt+F9"] });
  previous();
  expect(panes("two").some((v) => v.hasFocus)).toBe(true);
  keyDown({ key: "F9", code: "F9", altKey: true });
  await focusedLine("one", 11);
  act(() => screen.getByRole("button", { name: "Outside" }).focus());
  expect(getContext().diffEditorFocus).toBe(false);
  keyDown();
  expect(document.activeElement?.textContent).toBe("Outside");
});

it("shares the difference toolbar with a host that controls folding and selects another file", async () => {
  const handle = createRef<CombinedDiffHandle>();
  const fold = vi.fn();
  const boundary = vi.fn();
  const view = (entries: CombinedDiffItem[]) => (
    <CombinedDiffView
      items={entries}
      tabKey="changes"
      handle={handle}
      collapsed={new Set(["two"])}
      onCollapsedChange={fold}
      headerEnd={(item) => <span>{item.key}</span>}
      toolbarNavigation="differences"
      onBoundary={boundary}
    />
  );
  const { rerender } = render(view(items));
  expect(within(block("two")).getByText("two")).toBeTruthy();
  fireEvent.click(within(block("two")).getByRole("button", { name: "Expand File" }));
  expect(fold).toHaveBeenCalledWith(new Set());
  const next = screen.getByRole("button", { name: "Next Difference" });
  expect(screen.queryByRole("button", { name: "Next File" })).toBeNull();
  await waitFor(() => expect(line(panes("one").at(-1)!)).toBe(2));
  fireEvent.click(next);
  await focusedLine("one", 11);
  fireEvent.click(next);
  await focusedLine("three", 2);
  act(() => handle.current!.step(1));
  await focusedLine("three", 11);
  fireEvent.click(next);
  expect(boundary).toHaveBeenCalledExactlyOnceWith(1);
  rerender(view([entry("long", 19_997)]));
  act(() => handle.current!.reveal("long", "last"));
  await focusedLine("long", 20_000);
  act(() => handle.current!.reveal("long", "first"));
  await focusedLine("long", 2);
});

it("treats an image as one stop between a deletion and a three-way diff", async () => {
  const deleted = entry("deleted");
  deleted.data.right = { ...text(""), absent: true };
  const image: CombinedDiffItem = {
    key: "image",
    data: { path: "/r/badge.png", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } },
  };
  const staged = entry("staged");
  staged.data.middle = { ...text("start\nnew\n" + "unchanged\n".repeat(8) + "new\n"), label: "Staged" };
  staged.data.right = { ...staged.data.middle, label: "Working" };
  render(<CombinedDiffView items={[deleted, image, staged]} tabKey="changes" />);
  await waitFor(() => expect(panes("staged")).toHaveLength(3));
  expect(panes("staged").some((v) => v.hasFocus)).toBe(false);
  act(() => panes("deleted")[0]!.focus());
  keyDown();
  const badge = screen.getByRole("region", { name: "badge.png" });
  await waitFor(() => expect(badge.contains(document.activeElement)).toBe(true));
  keyDown();
  await focusedLine("staged", 2);
  keyDown();
  await focusedLine("staged", 11);
  previous();
  await focusedLine("staged", 2);
  previous();
  await waitFor(() => expect(badge.contains(document.activeElement)).toBe(true));
  previous();
  await focusedLine("deleted", 1);
});
