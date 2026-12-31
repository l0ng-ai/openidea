import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { _provideOpenEditorPaths } from "@/editor/api";
import { buildTabContextMenu } from "@/editor/core/contextMenus";
import type { Tab, TabsState } from "@/editor/core/model/tabs";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { activate } from "../index";
import { BookmarkPopupsOverlay } from "../bookmarks/BookmarkPopups";
import {
  DEFAULT_LIST_ID,
  createList,
  fileBookmarksInList,
  loadBookmarks,
  togglePathBookmarks,
  updateBookmarkData,
  useBookmarkPopups,
  useBookmarks,
  type BookmarkData,
} from "../bookmarks/store";

const data = (): BookmarkData => ({
  items: [],
  paths: [],
  lists: [{ id: DEFAULT_LIST_ID, name: "p" }],
  defaultList: DEFAULT_LIST_ID,
});

describe("fileBookmarksInList", () => {
  it("puts each file once into the list, moving a file bookmarked in another list and leaving line bookmarks", () => {
    const start: BookmarkData = {
      ...togglePathBookmarks(
        data(),
        [
          { path: "/p/b.ts", dir: false },
          { path: "/p/src", dir: true },
        ],
        1,
      ),
      items: [{ path: "/p/b.ts", line: 3, text: "b", created: 1, list: DEFAULT_LIST_ID }],
    };
    const { data: d0, id } = createList(start, "Tabs");
    const d = fileBookmarksInList(d0, ["/p/c.ts", "/p/b.ts", "/p/a.ts", "/p/c.ts"], id, 2);
    expect(d.paths).toEqual([
      { path: "/p/a.ts", dir: false, list: id, created: 2 },
      { path: "/p/b.ts", dir: false, list: id, created: 1 },
      { path: "/p/c.ts", dir: false, list: id, created: 2 },
      { path: "/p/src", dir: true, list: DEFAULT_LIST_ID, created: 1 },
    ]);
    expect(d.items).toEqual(start.items);
  });

  it("leaves the bookmark of a folder that had the file's path", () => {
    const { data: d0, id } = createList(togglePathBookmarks(data(), [{ path: "/p/a", dir: true }], 1), "Tabs");
    expect(fileBookmarksInList(d0, ["/p/a"], id, 2).paths).toEqual([
      { path: "/p/a", dir: true, list: DEFAULT_LIST_ID, created: 1 },
      { path: "/p/a", dir: false, list: id, created: 2 },
    ]);
  });

  it("changes nothing for an unknown list or no files", () => {
    const d = togglePathBookmarks(data(), [{ path: "/p/a.ts", dir: false }], 1);
    expect(fileBookmarksInList(d, ["/p/b.ts"], "nope")).toBe(d);
    expect(fileBookmarksInList(d, [], DEFAULT_LIST_ID)).toBe(d);
  });
});

describe("Bookmark Open Tabs…", () => {
  let dispose: (() => void) | null = null;
  let open: string[] = [];

  beforeEach(() => {
    localStorage.clear();
    loadBookmarks("/p");
    open = [];
    _provideOpenEditorPaths(() => open);
    useContextKeys.setState({ projectOpen: true }, true);
    dispose = activate() ?? null;
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
    act(() => useBookmarkPopups.setState({ chooser: null, list: false, editing: null, naming: null }));
    _provideOpenEditorPaths(() => []);
    useContextKeys.setState({}, true);
    useProject.setState({ project: null });
  });

  const createNamed = (name: string) => {
    const input = screen.getByLabelText("List name");
    fireEvent.change(input, { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  };

  it("puts the files of the open tabs into a new list named in the dialog", async () => {
    open = ["/p/src/b.ts", "/p/a.ts", "untitled:Untitled-1", "jdt://contents/rt.jar/java.lang/String.class"];
    render(<BookmarkPopupsOverlay />);
    await act(() => executeAction("bookmarks.bookmarkOpenTabs"));
    expect(screen.getByText("New Bookmark List")).toBeInTheDocument();
    act(() => createNamed("Review"));
    const { lists, paths, defaultList } = useBookmarks.getState();
    const review = lists.find((l) => l.name === "Review")!;
    expect(paths).toEqual([
      expect.objectContaining({ path: "/p/a.ts", dir: false, list: review.id }),
      expect.objectContaining({ path: "/p/src/b.ts", dir: false, list: review.id }),
    ]);
    // The new list doesn't become the default one.
    expect(defaultList).toBe(DEFAULT_LIST_ID);
  });

  it("bookmarks the tabs that were open when it was invoked", async () => {
    open = ["/p/a.ts"];
    render(<BookmarkPopupsOverlay />);
    await act(() => executeAction("bookmarks.bookmarkOpenTabs"));
    open = ["/p/a.ts", "/p/later.ts"];
    act(() => createNamed("Review"));
    expect(useBookmarks.getState().paths.map((p) => p.path)).toEqual(["/p/a.ts"]);
  });

  it("moves a file bookmarked in another list into the new one", async () => {
    act(() => updateBookmarkData((d) => togglePathBookmarks(d, [{ path: "/p/a.ts", dir: false }], 1)));
    open = ["/p/a.ts", "/p/b.ts"];
    render(<BookmarkPopupsOverlay />);
    await act(() => executeAction("bookmarks.bookmarkOpenTabs"));
    act(() => createNamed("Review"));
    const { lists, paths } = useBookmarks.getState();
    const review = lists.find((l) => l.name === "Review")!.id;
    expect(paths.map((p) => [p.path, p.list])).toEqual([
      ["/p/a.ts", review],
      ["/p/b.ts", review],
    ]);
  });

  it("adds nothing when the dialog is cancelled", async () => {
    open = ["/p/a.ts"];
    render(<BookmarkPopupsOverlay />);
    await act(() => executeAction("bookmarks.bookmarkOpenTabs"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useBookmarkPopups.getState().naming).toBeNull();
    expect(useBookmarks.getState().lists).toHaveLength(1);
    expect(useBookmarks.getState().paths).toEqual([]);
  });

  it("is disabled, and opens no dialog, without an open file tab", async () => {
    const action = getAction("bookmarks.bookmarkOpenTabs")!;
    open = ["untitled:Untitled-1"];
    expect(isActionEnabled(action)).toBe(false);
    await executeAction("bookmarks.bookmarkOpenTabs");
    expect(useBookmarkPopups.getState().naming).toBeNull();
    open = ["/p/a.ts"];
    expect(isActionEnabled(action)).toBe(true);
  });

  it("sits before Configure Editor Tabs… in the editor tab menu", () => {
    const tab: Tab = {
      id: "a",
      input: { kind: "file", key: "/p/a.ts", path: "/p/a.ts" },
      preview: false,
      pinned: false,
    };
    const state = {
      layout: { kind: "pane", id: "p1" },
      panes: { p1: { id: "p1", tabs: [tab], active: "a", mru: ["a"] } },
      activePane: "p1",
      closed: [],
    } as unknown as TabsState;
    useProject.setState({ project: { root: "/p" } as never });
    const host = {
      tabsState: () => state,
      tabText: () => undefined,
      canReturnTab: () => false,
    } as unknown as Parameters<typeof buildTabContextMenu>[0];
    const items = buildTabContextMenu(host, "p1", tab);
    const at = items.findIndex((i) => i.kind === "action" && i.action === "bookmarks.bookmarkOpenTabs");
    expect(at).toBeGreaterThan(-1);
    expect(items[at + 1]).toMatchObject({ kind: "action", action: "file.settings", label: "Configure Editor Tabs…" });
  });
});
