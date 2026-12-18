import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { DuplicateGroup, Fragment } from "@/platform/ipc";
import type { MenuItem } from "@/ui";
import { useDuplicates } from "./duplicates";
import { DuplicatesHeaderActions, DuplicatesView } from "./DuplicatesView";

const mocks = vi.hoisted(() => ({ executeAction: vi.fn(), menu: vi.fn() }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.executeAction,
}));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

const fragment = (name: string, line: number, text: string): Fragment => ({
  path: `/p/src/${name}`,
  relPath: `src/${name}`,
  range: { start: { line, col: 0 }, end: { line: line + 1, col: 1 } },
  text,
});
const group = (...fragments: Fragment[]): DuplicateGroup => ({ tokens: 80, lines: 2, language: "go", fragments });
const a = fragment("a.go", 9, "x := 1\n}");
const b = fragment("b.go", 19, "y := 1\n}");
const c = fragment("c.go", 29, "z := 1\n}");

function show(groups: DuplicateGroup[], selected: number | null = 0) {
  act(() =>
    useDuplicates.setState({
      report: { groups, files: 3, tokens: 900, truncated: false, cancelled: false, elapsedMs: 1 },
      scopeLabel: "Project",
      selected,
      fragment: null,
    }),
  );
  render(
    <>
      <DuplicatesHeaderActions />
      <DuplicatesView />
    </>,
  );
}

const showDiff = () => screen.getByRole("button", { name: "Show Diff" });
const label = (f: Fragment) => `${f.relPath}:${f.range.start.line + 1}`;
const compared = (left: Fragment, right: Fragment) => [
  "diff.compareTexts",
  {
    // Not the file's path: the diff must not treat a fragment as the whole file (Jump to Source).
    path: `duplicates:${right.relPath}`,
    title: `${label(left)} ↔ ${label(right)}`,
    left: { text: left.text, label: label(left) },
    right: { text: right.text, label: label(right) },
  },
];

beforeEach(() => {
  mocks.executeAction.mockReset().mockResolvedValue(undefined);
  mocks.menu.mockReset();
});
afterEach(() => {
  cleanup();
  act(() => useDuplicates.setState({ report: null, selected: null, fragment: null }));
});

describe("Duplicates › Show Diff", () => {
  it("compares the selected group's first two fragments", () => {
    show([group(a, b, c)]);
    fireEvent.click(showDiff());
    expect(mocks.executeAction).toHaveBeenCalledExactlyOnceWith(...compared(a, b));
  });

  it("compares a selected fragment with the group's first one", () => {
    show([group(a, b, c)]);
    const tree = screen.getByRole("tree", { name: "Duplicate groups" });
    tree.focus();
    for (const key of ["Home", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown"]) fireEvent.keyDown(tree, { key });
    expect(within(tree).getAllByRole("treeitem")[3]).toHaveTextContent("c.go");
    expect(useDuplicates.getState()).toMatchObject({ selected: 0, fragment: 2 });
    fireEvent.click(showDiff());
    expect(mocks.executeAction).toHaveBeenLastCalledWith(...compared(a, c));
  });

  it("compares the first fragment with the second when the first is selected", () => {
    show([group(a, b, c)]);
    act(() => useDuplicates.setState({ fragment: 0 }));
    fireEvent.click(showDiff());
    expect(mocks.executeAction).toHaveBeenLastCalledWith(...compared(a, b));
  });

  it("is disabled with no group selected or a group of one fragment", () => {
    show([group(a, b), group(c)], null);
    expect(showDiff()).toBeDisabled();
    act(() => useDuplicates.setState({ selected: 1 }));
    expect(showDiff()).toBeDisabled();
    act(() => useDuplicates.setState({ selected: 0 }));
    expect(showDiff()).toBeEnabled();
  });

  it("offers Show Diff in a row's context menu", () => {
    show([group(a, b), group(c)]);
    const rows = screen.getAllByRole("treeitem");
    fireEvent.contextMenu(rows[0]!);
    let items = mocks.menu.mock.lastCall![1] as MenuItem[];
    expect(items).toEqual([expect.objectContaining({ label: "Show Diff", disabled: false })]);
    (items[0] as { run: () => void }).run();
    expect(mocks.executeAction).toHaveBeenLastCalledWith(...compared(a, b));
    fireEvent.contextMenu(rows[1]!);
    items = mocks.menu.mock.lastCall![1] as MenuItem[];
    expect(items).toEqual([expect.objectContaining({ label: "Show Diff", disabled: true })]);
  });

  it("compares the right-clicked row even when the store points at another one", () => {
    show([group(a, b, c), group(b, c)]);
    const tree = screen.getByRole("tree", { name: "Duplicate groups" });
    tree.focus();
    for (const key of ["Home", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown"]) fireEvent.keyDown(tree, { key });
    // A rerun resets the store's selection while the tree keeps its highlighted row.
    act(() => useDuplicates.setState({ selected: 1, fragment: null }));
    fireEvent.contextMenu(within(tree).getAllByRole("treeitem")[3]!);
    const items = mocks.menu.mock.lastCall![1] as MenuItem[];
    (items[0] as { run: () => void }).run();
    expect(mocks.executeAction).toHaveBeenLastCalledWith(...compared(a, c));
  });
});
