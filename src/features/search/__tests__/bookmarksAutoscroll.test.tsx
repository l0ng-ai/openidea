import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import * as open from "../common/open";
import { BookmarksView } from "../bookmarks/BookmarksView";
import { useBookmarkTreeState, useBookmarks, useBookmarksHeaderMenu } from "../bookmarks/store";

vi.mock("../find/parts", () => ({ CodePreview: () => null }));

function MenuProbe() {
  const item = useBookmarksHeaderMenu().find((i) => "id" in i && i.id === "autoscroll");
  return item && "run" in item ? (
    <button type="button" aria-pressed={!!item.checked} onClick={() => item.run?.()}>
      {item.label}
    </button>
  ) : null;
}

const row = (name: RegExp | string) => screen.getByRole("treeitem", { name });
const select = (name: RegExp | string, init: MouseEventInit = {}) =>
  fireEvent.mouseDown(row(name), { button: 0, detail: 1, ...init });

const COMMIT = "git-log:%2Fp#abc1234";
const keyRow = (key: string) => document.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`)!;

let openLocation: MockInstance<typeof open.openLocation>;

beforeEach(() => {
  openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
  useBookmarks.setState({
    scope: "/p",
    lists: [{ id: "default", name: "Bookmarks" }],
    defaultList: "default",
    paths: [
      { path: "/p/src", dir: true, list: "default", created: 1 },
      { path: "/p/src/cart.ts", dir: false, list: "default", created: 2 },
    ],
    items: [
      { path: "/p/src/cart.ts", line: 3, text: "let total = 0;", list: "default", created: 3 },
      { path: "/p/src/cart.ts", line: 11, text: "return total;", list: "default", created: 4 },
      { path: COMMIT, line: 0, text: "Fix totals", list: "default", created: 5 },
    ],
  });
  useBookmarkTreeState.setState({
    selected: new Set(),
    expanded: new Set(["l:default", "f:default:/p/src/cart.ts", `f:default:${COMMIT}`]),
    autoscroll: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem("openidea.bookmarks.autoscrollToSource.v1");
});

describe("Bookmarks › Autoscroll to Source", () => {
  it("is off by default, a ⋮ menu toggle that is remembered", () => {
    render(<MenuProbe />);
    const toggle = screen.getByRole("button", { name: "Autoscroll to Source" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(useBookmarkTreeState.getState().autoscroll).toBe(true);
    expect(localStorage.getItem("openidea.bookmarks.autoscrollToSource.v1")).toBe("true");
    expect(screen.getByRole("button", { name: "Autoscroll to Source" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Autoscroll to Source" }));
    expect(localStorage.getItem("openidea.bookmarks.autoscrollToSource.v1")).toBe("false");
  });

  it("when on, selecting a line bookmark opens it without taking the focus, and arrow keys follow", () => {
    useBookmarkTreeState.setState({ autoscroll: true });
    render(<BookmarksView />);
    select(/let total = 0;/);
    expect(openLocation).toHaveBeenCalledTimes(1);
    expect(openLocation).toHaveBeenLastCalledWith(
      "/p/src/cart.ts",
      { line: 3, col: 0 },
      { focus: false, preview: true },
    );
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "ArrowDown" });
    expect(openLocation).toHaveBeenCalledTimes(2);
    expect(openLocation).toHaveBeenLastCalledWith(
      "/p/src/cart.ts",
      { line: 11, col: 0 },
      { focus: false, preview: true },
    );
  });

  it("when on, selecting a file opens it without moving its caret", () => {
    useBookmarkTreeState.setState({ autoscroll: true });
    render(<BookmarksView />);
    select(/^cart\.ts/);
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/src/cart.ts", null, { focus: false, preview: true });
  });

  it("reopens nothing for the same row, and a toggle back to one row opens that row", () => {
    useBookmarkTreeState.setState({ autoscroll: true });
    render(<BookmarksView />);
    select(/let total = 0;/);
    select(/let total = 0;/);
    expect(openLocation).toHaveBeenCalledTimes(1);
    openLocation.mockClear();
    select(/return total;/, { metaKey: true });
    select(/return total;/, { metaKey: true });
    expect(useBookmarkTreeState.getState().selected).toEqual(new Set(["b:/p/src/cart.ts:3:3"]));
    expect(openLocation).toHaveBeenCalledExactlyOnceWith(
      "/p/src/cart.ts",
      { line: 3, col: 0 },
      { focus: false, preview: true },
    );
  });

  it("opens nothing for lists, folders and commit bookmarks", () => {
    useBookmarkTreeState.setState({ autoscroll: true });
    render(<BookmarksView />);
    select(/^Bookmarks/);
    select(/^src/);
    fireEvent.mouseDown(keyRow(`f:default:${COMMIT}`), { button: 0, detail: 1 });
    select(/Fix totals/);
    expect(useBookmarkTreeState.getState().selected).toEqual(new Set([`b:${COMMIT}:0:5`]));
    expect(openLocation).not.toHaveBeenCalled();
  });

  it("opens nothing for a multi-selection or a right-click", () => {
    useBookmarkTreeState.setState({ autoscroll: true });
    render(<BookmarksView />);
    select(/let total = 0;/);
    openLocation.mockClear();
    select(/return total;/, { shiftKey: true });
    expect(useBookmarkTreeState.getState().selected.size).toBe(2);
    fireEvent.mouseDown(row(/^cart\.ts/), { button: 2 });
    expect(openLocation).not.toHaveBeenCalled();
  });

  it("when off, selecting leaves the editor alone; turning it on takes effect in the open view", () => {
    render(<BookmarksView />);
    select(/let total = 0;/);
    expect(openLocation).not.toHaveBeenCalled();
    act(() => useBookmarkTreeState.setState({ autoscroll: true }));
    select(/return total;/);
    expect(openLocation).toHaveBeenCalledExactlyOnceWith(
      "/p/src/cart.ts",
      { line: 11, col: 0 },
      { focus: false, preview: true },
    );
  });
});
