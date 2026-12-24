import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { BookmarkPopupsOverlay, bookmarkRows } from "../bookmarks/BookmarkPopups";
import { bookmarkGutter } from "../bookmarks/gutter";
import {
  loadBookmarks,
  updateBookmarkData,
  updateBookmarks,
  useBookmarkPopups,
  useBookmarks,
  type Bookmark,
} from "../bookmarks/store";

beforeEach(() => {
  localStorage.clear();
  loadBookmarks("/p");
});

afterEach(() => {
  act(() => useBookmarkPopups.setState({ chooser: null, list: false, editing: null, naming: null }));
});

const set = (items: Bookmark[]) => act(() => updateBookmarks(() => items));

describe("mnemonic chooser", () => {
  it("a typed letter assigns that mnemonic (with the description) and closes", () => {
    set([{ path: "/p/b", line: 0, text: "b", created: 1, mnemonic: "K" }]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ chooser: { path: "/p/a", line: 2, text: "fun a()" } }));
    expect(screen.getByText("Add Mnemonic Bookmark")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "K" }).className).toMatch(/keyAssigned/);
    fireEvent.change(screen.getByLabelText("Bookmark description"), { target: { value: "entry" } });
    fireEvent.keyDown(screen.getByRole("button", { name: "1" }), { key: "k" });
    expect(useBookmarkPopups.getState().chooser).toBeNull();
    const items = useBookmarks.getState().items;
    expect(items.find((b) => b.path === "/p/a")).toMatchObject({ line: 2, mnemonic: "K", description: "entry" });
    expect(items.find((b) => b.path === "/p/b")?.mnemonic).toBeUndefined();
  });
});

describe("Bookmarks popup", () => {
  it("groups by file; Delete removes and F2 edits the description", () => {
    set([
      { path: "/p/a", line: 1, text: "one", created: 1 },
      { path: "/p/a", line: 5, text: "five", created: 2, mnemonic: "3" },
      { path: "/p/b", line: 0, text: "zero", created: 3 },
    ]);
    expect(bookmarkRows(useBookmarks.getState().items).map((r) => r.kind)).toEqual([
      "file",
      "mark",
      "mark",
      "file",
      "mark",
    ]);
    const { items, lists } = useBookmarks.getState();
    expect(bookmarkRows(items, [], lists).map((r) => r.kind)).toEqual(["list", "file", "mark", "mark", "file", "mark"]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    const list = screen.getByRole("listbox", { name: "Bookmarks" });
    expect(screen.getByText("five")).toBeInTheDocument();
    // The list header is selected first; ArrowDown skips the file section.
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Delete" });
    expect(useBookmarks.getState().items.map((b) => b.line)).toEqual([5, 0]);
    fireEvent.keyDown(list, { key: "F2" });
    expect(useBookmarkPopups.getState().editing).toMatchObject({ path: "/p/a", line: 5 });
    expect(screen.getByText("Description:")).toBeInTheDocument();
    const input = screen.getByLabelText("Description");
    expect(input.closest("form")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "main" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useBookmarks.getState().items[0]!.description).toBe("main");
  });

  it("greys out a bookmark that is not on disk; Enter keeps the popup open and Delete removes it", () => {
    set([{ path: "/p/a", line: 1, text: "one", created: 1 }]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarks.setState({ missing: new Set(["/p/a"]) }));
    act(() => useBookmarkPopups.setState({ list: true }));
    const list = screen.getByRole("listbox", { name: "Bookmarks" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("oneunavailable2");
    fireEvent.keyDown(list, { key: "Enter" });
    expect(useBookmarkPopups.getState().list).toBe(true);
    fireEvent.keyDown(list, { key: "Delete" });
    expect(useBookmarks.getState().items).toEqual([]);
  });

  it("selects list headers and skips non-selectable file rows", () => {
    set([
      { path: "/p/a", line: 0, text: "one", created: 1 },
      { path: "/p/b", line: 0, text: "two", created: 2 },
    ]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    const list = screen.getByRole("listbox", { name: "Bookmarks" });
    const options = () => screen.getAllByRole("option");
    expect(options()).toHaveLength(3);
    expect(options()[0]).toHaveTextContent("p");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(options()[1]).toHaveTextContent("one");
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(options()[2]).toHaveTextContent("two");
    expect(options()[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
  });

  it("cancels F2 list renaming without changing the selected list", () => {
    set([{ path: "/p/a", line: 0, text: "one", created: 1 }]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Bookmarks" }), { key: "F2" });
    expect(useBookmarkPopups.getState().naming).toEqual({ listId: "default" });
    const input = screen.getByLabelText("List name");
    expect(input).toHaveValue("p");
    fireEvent.change(input, { target: { value: "Discarded" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(useBookmarkPopups.getState().naming).toBeNull();
    expect(useBookmarks.getState().lists).toEqual([{ id: "default", name: "p" }]);
    expect(screen.getByRole("option", { name: "p", selected: true })).toBeInTheDocument();
  });

  it("renames a selected list header with F2 using its structural list id", () => {
    act(() =>
      updateBookmarkData((d) => ({
        ...d,
        lists: [...d.lists, { id: "list2", name: "Review" }],
        items: [
          { path: "/p/a", line: 0, text: "one", created: 1, list: "default" },
          { path: "/p/b", line: 0, text: "two", created: 2, list: "list2" },
        ],
      })),
    );
    const { items, lists } = useBookmarks.getState();
    expect(bookmarkRows(items, [], lists).filter((r) => r.kind === "list")).toEqual([
      { kind: "list", key: "l:default", listId: "default", name: "p" },
      { kind: "list", key: "l:list2", listId: "list2", name: "Review" },
    ]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    const review = screen.getByRole("option", { name: "Review" });
    fireEvent.mouseDown(review, { button: 0 });
    expect(review).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Bookmarks" }), { key: "F2" });
    expect(useBookmarkPopups.getState().naming).toEqual({ listId: "list2" });
    const input = screen.getByLabelText("List name");
    expect(input).toHaveValue("Review");
    fireEvent.change(input, { target: { value: "  Approved  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(useBookmarkPopups.getState().naming).toBeNull();
    expect(useBookmarks.getState().lists).toEqual([
      { id: "default", name: "p" },
      { id: "list2", name: "Approved" },
    ]);
    expect(useBookmarks.getState().items.find((b) => b.path === "/p/b")?.list).toBe("list2");
    expect(screen.getByRole("option", { name: "Approved", selected: true })).toBeInTheDocument();
  });
});

describe("Bookmarks popup with file and folder bookmarks", () => {
  it("Delete removes a folder's bookmark, not that of a file with its path", () => {
    const at = { path: "/p/config", list: "default", created: 1 };
    act(() =>
      updateBookmarkData((d) => ({
        ...d,
        paths: [
          { ...at, dir: true },
          { ...at, dir: false },
        ],
      })),
    );
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    const list = screen.getByRole("listbox", { name: "Bookmarks" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Delete" });
    expect(useBookmarks.getState().paths).toEqual([{ ...at, dir: false }]);
  });

  it("groups by list: folders, then files with their line bookmarks; folders select in the project view", async () => {
    const actions = await import("@/platform/actions");
    const run = vi.spyOn(actions, "executeAction").mockResolvedValue(undefined as never);
    act(() =>
      updateBookmarkData((d) => ({
        ...d,
        lists: [...d.lists, { id: "list2", name: "Review" }],
        items: [
          { path: "/p/a.ts", line: 3, text: "three", created: 1, list: "default" },
          { path: "/p/c.ts", line: 0, text: "zero", created: 1, list: "list2" },
        ],
        paths: [
          { path: "/p/src", dir: true, list: "default", created: 1 },
          { path: "/p/a.ts", dir: false, list: "default", created: 1 },
          { path: "/p/b.ts", dir: false, list: "list2", created: 1 },
        ],
      })),
    );
    const { items, paths, lists } = useBookmarks.getState();
    expect(bookmarkRows(items, paths, lists).map((r) => r.key)).toEqual([
      "l:default",
      "d:default:/p/src",
      "p:default:/p/a.ts",
      "b:/p/a.ts:3:1",
      "l:list2",
      "p:list2:/p/b.ts",
      "f:list2:/p/c.ts",
      "b:/p/c.ts:0:1",
    ]);
    render(<BookmarkPopupsOverlay />);
    act(() => useBookmarkPopups.setState({ list: true }));
    expect(screen.getByText("Review")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "p", selected: true })).toBeInTheDocument();
    // The list header is selected first; ArrowDown selects the folder.
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Bookmarks" }), { key: "ArrowDown" });
    vi.useFakeTimers();
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Bookmarks" }), { key: "Enter" });
    vi.runAllTimers();
    vi.useRealTimers();
    expect(run).toHaveBeenCalledWith("navigate.selectInProjectView", "/p/src");
    run.mockRestore();
  });
});

describe("bookmark gutter", () => {
  it("⌘/Ctrl-click in the gutter toggles a bookmark before other gutter handlers see it", () => {
    const toggle = vi.fn();
    const other = vi.fn();
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a\nb\n", extensions: bookmarkGutter("/p/a", toggle) }),
    });
    view.dom.addEventListener("mousedown", other);
    const gutter = view.dom.querySelector(".cm-gutters")!;
    gutter.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, metaKey: true, ctrlKey: true }));
    expect(toggle).toHaveBeenCalledWith(0);
    expect(other).not.toHaveBeenCalled();
    gutter.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("shows the mnemonic instead of the bookmark icon", async () => {
    set([{ path: "/p/a", line: 1, text: "b", created: 1, mnemonic: "Q" }]);
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a\nb\n", extensions: bookmarkGutter("/p/a", () => {}) }),
    });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(view.dom.querySelector(".cm-openidea-bookmarkMnemonic")?.textContent).toBe("Q");
    view.destroy();
  });

  it("renders an IntelliJ-style bookmark and shows its label in the hover tooltip", () => {
    set([
      { path: "/p/a", line: 0, text: "const answer = 42;", created: 1 },
      { path: "/p/a", line: 1, text: "return answer;", created: 2, mnemonic: "Q", description: "Main result" },
      { path: "/p/a", line: 2, text: "", created: 3 },
    ]);
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "const answer = 42;\nreturn answer;\n\nlast",
        extensions: bookmarkGutter("/p/a", () => {}),
      }),
    });

    const icon = view.dom.querySelector(".cm-openidea-bookmark");
    expect(icon?.tagName.toLowerCase()).toBe("svg");
    expect(icon?.getAttribute("width")).toBe("14");
    expect(view.dom.querySelector(".cm-openidea-bookmarkMarker")?.getAttribute("title")).toBe("const answer = 42;");
    expect(view.dom.querySelector(".cm-openidea-bookmarkMnemonic")?.getAttribute("title")).toBe("Main result");
    expect(view.dom.querySelectorAll("[title='(empty line)']")).toHaveLength(1);
    view.destroy();
  });
});
