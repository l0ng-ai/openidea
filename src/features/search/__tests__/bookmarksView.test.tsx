import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "zustand";
import { commands } from "@/platform/ipc";
import * as actions from "@/platform/actions";
import {
  bookmarkGroups,
  registerBookmarkGroup,
  useBookmarkGroups,
  type BookmarkGroupContribution,
  type BookmarkGroupNode,
  type BookmarkGroupState,
} from "@/workbench/contributions";
import * as open from "../common/open";
import * as messages from "@/workbench/messages";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { PaneShownProvider } from "@/ui/paneShown";
import { BookmarkPopupsOverlay } from "../bookmarks/BookmarkPopups";
import { BookmarksActions, BookmarksView, useBookmarkGroupTrees } from "../bookmarks/BookmarksView";
import {
  BOOKMARK_AUTOSCROLL_KEY,
  BOOKMARK_PREVIEW_KEY,
  loadBookmarks,
  updateBookmarkData,
  useBookmarkPopups,
  useBookmarkTreeState,
  useBookmarks,
} from "../bookmarks/store";

const useTestGroup = create<BookmarkGroupState>(() => ({ nodes: [] }));

const testGroup = (overrides: Partial<BookmarkGroupContribution> = {}): BookmarkGroupContribution => ({
  id: "test.group",
  label: "Test Group",
  icon: "breakpoint",
  order: 100,
  useNodes: () => useTestGroup(),
  ...overrides,
});

const testNodes = () => {
  const custom: BookmarkGroupNode = {
    key: "tg:custom",
    label: "custom leaf",
    path: "/p/lib/group.ts",
    line: 4,
    render: () => <span data-testid="custom-group-row">Custom leaf</span>,
  };
  const plain: BookmarkGroupNode = {
    key: "tg:plain",
    label: "Plain leaf",
    icon: "bookmark",
    detail: "note",
    title: "Plain leaf tooltip",
    path: "/p/lib/group.ts",
    line: 9,
  };
  const file: BookmarkGroupNode = {
    key: "tg:file",
    label: "group.ts",
    title: "/p/lib/group.ts",
    detail: "lib",
    icon: "file-text",
    path: "/p/lib/group.ts",
    children: [custom, plain],
  };
  return { custom, plain, file };
};

vi.mock("../find/parts", () => ({
  CodePreview: ({ path, line }: { path: string | null; line: number }) => (
    <div data-testid="bookmark-preview">
      {path ?? "No file"}:{line}
    </div>
  ),
}));

const setup = () =>
  render(
    <>
      <BookmarksView />
      <BookmarksActions />
      <BookmarkPopupsOverlay />
    </>,
  );

function selectRow(name: RegExp | string) {
  fireEvent.mouseDown(screen.getByRole("treeitem", { name }), { button: 0, detail: 1 });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  act(() => hideContextMenu());
  useBookmarkGroups.setState({ groups: new Map() });
  useBookmarkGroupTrees.setState({ trees: {} });
  useBookmarkTreeState.setState({ selected: new Set(), expanded: new Set(), showPreview: false, autoscroll: false });
  useTestGroup.setState({ nodes: [] }, true);
});

describe("Bookmarks tool window actions", () => {
  beforeEach(() => {
    localStorage.removeItem(BOOKMARK_PREVIEW_KEY);
    localStorage.removeItem(BOOKMARK_AUTOSCROLL_KEY);
    useBookmarks.setState({
      scope: "/p",
      missing: new Set(),
      lists: [{ id: "default", name: "Bookmarks" }],
      defaultList: "default",
      paths: [
        { path: "/p/src", dir: true, list: "default", created: 1 },
        { path: "/p/src/a.ts", dir: false, list: "default", created: 2 },
      ],
      items: [{ path: "/p/src/a.ts", line: 0, text: "hello", list: "default", created: 3 }],
    });
    useBookmarkPopups.setState({ chooser: null, list: false, editing: null, naming: null });
    useBookmarkTreeState.setState({ selected: new Set(), expanded: new Set(), showPreview: false, autoscroll: false });
    useBookmarkGroups.setState({ groups: new Map() });
    useBookmarkGroupTrees.setState({ trees: {} });
    useTestGroup.setState({ nodes: [] }, true);
  });

  it("shows a right-side preview for the selected bookmark without opening an editor tab", () => {
    const openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
    setup();
    const previewButton = screen.getByRole("button", { name: "Editor Preview" });
    expect(previewButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(previewButton);
    expect(localStorage.getItem("openidea.bookmarks.previewEnabled.v1")).toBe("true");
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    selectRow(/hello/);
    expect(screen.getByTestId("bookmark-preview")).toHaveTextContent("/p/src/a.ts:0");
    expect(openLocation).not.toHaveBeenCalled();
    selectRow(/Bookmarks/);
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    fireEvent.click(previewButton);
    expect(localStorage.getItem("openidea.bookmarks.previewEnabled.v1")).toBe("false");
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
  });

  it("reveals a newly added bookmark in a collapsed tree", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByRole("treeitem", { name: /hello/ })).not.toBeInTheDocument();
    act(() =>
      updateBookmarkData((d) => ({
        ...d,
        items: [...d.items, { path: "/p/src/b.ts", line: 4, text: "added", list: "default", created: 3 }],
      })),
    );
    expect(screen.getByRole("treeitem", { name: /added/ })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /hello/ })).not.toBeInTheDocument();
  });

  it("keeps the list collapsed when an existing bookmark changes", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    act(() =>
      updateBookmarkData((d) => ({
        ...d,
        items: d.items.map((b) => ({ ...b, line: b.line + 1, text: "edited", description: "Existing bookmark" })),
      })),
    );
    expect(screen.getByRole("treeitem", { name: /Bookmarks/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("does not carry expansion into another project's bookmark tree", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    localStorage.setItem(
      "openidea.bookmarks.v1:/other",
      JSON.stringify([{ path: "/other/b.ts", line: 0, text: "another project", created: 4 }]),
    );
    try {
      act(() => loadBookmarks("/other"));
      expect(screen.getByRole("treeitem", { name: /^other/ })).toHaveAttribute("aria-expanded", "false");
    } finally {
      localStorage.removeItem("openidea.bookmarks.v1:/other");
    }
  });

  it("expands and collapses the bookmark tree from the header", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /hello/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByRole("treeitem", { name: /hello/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /hello/ })).toBeInTheDocument();
  });

  it("opens and saves the rename dialog for a selected bookmark", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    selectRow(/hello/);
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByText("Description:")).toBeInTheDocument();
    const input = screen.getByLabelText("Description");
    fireEvent.change(input, { target: { value: "my bookmark label" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useBookmarks.getState().items[0]!.description).toBe("my bookmark label");
  });

  it("uses the rename form layout for a selected bookmark list", () => {
    setup();
    selectRow(/Bookmarks/);
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByText("Name:")).toBeInTheDocument();
    const input = screen.getByLabelText("List name");
    fireEvent.change(input, { target: { value: "Review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useBookmarks.getState().lists[0]!.name).toBe("Review");
  });

  it("selects the selected bookmark's file in the project view", () => {
    const executeAction = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    selectRow(/a\.ts/);
    fireEvent.click(screen.getByRole("button", { name: "Select in Project View" }));
    expect(executeAction).toHaveBeenCalledWith("navigate.selectInProjectView", "/p/src/a.ts");
  });

  it("greys out bookmarks that are not on disk, opens nothing for them and still removes them", async () => {
    const openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
    const executeAction = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    useBookmarks.setState({ missing: new Set(["/p/src/", "/p/src/a.ts"]) });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    fireEvent.click(screen.getByRole("button", { name: "Editor Preview" }));
    for (const name of [/^src ?unavailable/, /^a\.ts.*unavailable/, /hello ?unavailable/]) {
      selectRow(name);
      fireEvent.doubleClick(screen.getByRole("treeitem", { name }));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Enter" });
      expect(screen.getByRole("button", { name: "Select in Project View" })).toBeDisabled();
      expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    }
    expect(openLocation).not.toHaveBeenCalled();
    expect(executeAction).not.toHaveBeenCalled();
    act(() => useBookmarks.setState({ missing: new Set() }));
    expect(screen.getByTestId("bookmark-preview")).toHaveTextContent("/p/src/a.ts:0");
    act(() => useBookmarks.setState({ missing: new Set(["/p/src/a.ts"]) }));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Delete" });
    expect(useBookmarks.getState().items).toEqual([]);
    render(<ContextMenuHost />);
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^a\.ts/ }));
    expect(await screen.findByRole("menuitem", { name: "Jump to Source" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete Bookmark/ }));
    await waitFor(() => expect(useBookmarks.getState().paths.map((p) => p.path)).toEqual(["/p/src"]));
  });

  it("looks for the files again when the tool window is shown again", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.spyOn(commands, "fsEntryKind").mockImplementation(async (path) => ({
      status: "ok",
      data: path === "/p/src" ? "dir" : "file",
    }));
    const view = (shown: boolean) => (
      <PaneShownProvider value={shown}>
        <BookmarksView />
      </PaneShownProvider>
    );
    const { rerender } = render(view(true));
    await act(async () => {});
    rerender(view(false));
    act(() => useBookmarks.setState({ missing: new Set(["/p/src/"]) }));
    rerender(view(true));
    await waitFor(() => expect(useBookmarks.getState().missing.size).toBe(0));
    vi.unstubAllGlobals();
  });

  it("shows two bookmarks of one line, which a rename can leave, as two rows", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    useBookmarks.setState((s) => ({ items: [...s.items, { ...s.items[0]!, description: "other", created: 9 }] }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    act(() => useBookmarkPopups.setState({ list: true }));
    selectRow(/other/);
    expect(screen.getAllByRole("treeitem", { selected: true })).toHaveLength(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("greys out a bookmark whose line is gone, and acts on it alone", async () => {
    const openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
    const gone = { path: "/p/src/a.ts", line: 0, text: "gone", list: "default", created: 9, lost: true as const };
    useBookmarks.setState((s) => ({ items: [...s.items, gone] }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Editor Preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /hello/ })).not.toHaveTextContent("unavailable");
    expect(screen.getByRole("treeitem", { name: /gone/ })).toHaveTextContent("unavailable");
    selectRow(/gone/);
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /gone/ }));
    await waitFor(() => expect(openLocation).toHaveBeenCalledWith("/p/src/a.ts", { line: 0, col: 0 }, undefined));
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "gone for now" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(useBookmarks.getState().items.map((b) => b.description)).toEqual([undefined, "gone for now"]);
    selectRow(/gone/);
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Delete" });
    expect(useBookmarks.getState().items.map((b) => b.text)).toEqual(["hello"]);
  });

  it("removes a folder's bookmark, not that of a file with its path", () => {
    useBookmarks.setState((s) => ({
      paths: [...s.paths, { path: "/p/src", dir: false, list: "default", created: 4 }],
    }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    fireEvent.mouseDown(screen.getAllByRole("treeitem", { name: /^src/ })[0]!, { button: 0, detail: 1 });
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Delete" });
    expect(useBookmarks.getState().paths.filter((p) => p.path === "/p/src")).toMatchObject([{ dir: false }]);
  });

  describe("Open All Bookmarked Files", () => {
    const LABEL = "Open All Bookmarked Files";
    const COMMIT = "git-log:%2Fp#abc1234";
    const opened = () => openLocation.mock.calls.map(([path, pos, options]) => [path, pos, options]);
    let openLocation: MockInstance<typeof open.openLocation>;
    let executeAction: MockInstance<typeof actions.executeAction>;

    beforeEach(() => {
      openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
      executeAction = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
      useBookmarks.setState({
        lists: [
          { id: "default", name: "Bookmarks" },
          { id: "list2", name: "Review" },
          { id: "list3", name: "Empty" },
        ],
        paths: [
          { path: "/p/src", dir: true, list: "default", created: 1 },
          { path: "/p/src/b.ts", dir: false, list: "default", created: 2 },
          { path: "/p/src/c.ts", dir: false, list: "list2", created: 3 },
        ],
        items: [
          { path: COMMIT, line: 0, text: "Fix totals", list: "default", created: 4 },
          { path: "/p/src/a.ts", line: 7, text: "hello", list: "default", created: 5 },
          { path: "/p/src/a.ts", line: 9, text: "again", list: "default", created: 6 },
          { path: "/p/src/b.ts", line: 1, text: "both", list: "list2", created: 7 },
        ],
      });
    });

    const menuOf = async (...names: RegExp[]) => {
      setup();
      render(<ContextMenuHost />);
      selectRow(names[0]!);
      for (const name of names.slice(1))
        fireEvent.mouseDown(screen.getByRole("treeitem", { name }), { button: 0, detail: 1, metaKey: true });
      fireEvent.contextMenu(screen.getByRole("treeitem", { name: names.at(-1) }));
      await screen.findByRole("menuitem", { name: /^Delete/ });
      return screen.queryByRole("menuitem", { name: new RegExp(LABEL) });
    };

    it("opens each file of the list once in a kept tab and focuses the last, without folders and commits", async () => {
      fireEvent.click((await menuOf(/^Bookmarks/))!);
      await waitFor(() => expect(openLocation).toHaveBeenCalledTimes(2));
      expect(opened()).toEqual([
        ["/p/src/a.ts", null, { preview: false, focus: false }],
        ["/p/src/b.ts", null, { preview: false, focus: true }],
      ]);
      expect(executeAction).not.toHaveBeenCalled();
    });

    it("opens the files of all selected lists, one in two lists once", async () => {
      fireEvent.click((await menuOf(/^Bookmarks/, /^Review/))!);
      await waitFor(() => expect(openLocation).toHaveBeenCalledTimes(3));
      expect(opened().map(([path]) => path)).toEqual(["/p/src/a.ts", "/p/src/b.ts", "/p/src/c.ts"]);
    });

    it("F4 opens the files of the selected lists, and on another row opens that row", async () => {
      useBookmarkTreeState.setState({ expanded: new Set(["l:default", "f:default:/p/src/a.ts"]) });
      setup();
      const tree = screen.getByRole("tree", { name: "Bookmarks" });
      selectRow(/hello/);
      fireEvent.keyDown(tree, { key: "F4" });
      expect(opened()).toEqual([["/p/src/a.ts", { line: 7, col: 0 }, undefined]]);
      openLocation.mockClear();
      // A deleted list can still be in the selection.
      act(() => useBookmarkTreeState.setState({ selected: new Set(["l:deleted"]) }));
      fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^Review/ }), { button: 0, detail: 1, metaKey: true });
      fireEvent.keyDown(tree, { key: "F4" });
      await waitFor(() => expect(openLocation).toHaveBeenCalledTimes(2));
      expect(opened().map(([path]) => path)).toEqual(["/p/src/b.ts", "/p/src/c.ts"]);
      // The key doesn't fold or unfold the list, as Enter does.
      expect(screen.getByRole("treeitem", { name: /^Review/ })).toHaveAttribute("aria-expanded", "false");
    });

    it("skips a file that is not on disk, and focuses the last one that is", async () => {
      useBookmarks.setState({ missing: new Set(["/p/src/b.ts"]) });
      fireEvent.click((await menuOf(/^Bookmarks/))!);
      await waitFor(() => expect(openLocation).toHaveBeenCalled());
      expect(opened()).toEqual([["/p/src/a.ts", null, { preview: false, focus: true }]]);
    });

    it("opens no more files once another project is open", async () => {
      openLocation.mockImplementationOnce(async () => loadBookmarks("/other"));
      fireEvent.click((await menuOf(/^Bookmarks/))!);
      await waitFor(() => expect(useBookmarks.getState().scope).toBe("/other"));
      await act(async () => {});
      expect(openLocation).toHaveBeenCalledTimes(1);
    });

    it("is disabled for a list without files or with only missing ones", async () => {
      expect(await menuOf(/^Empty/)).toHaveAttribute("aria-disabled", "true");
      cleanup();
      act(() => hideContextMenu());
      useBookmarks.setState({ missing: new Set(["/p/src/b.ts", "/p/src/c.ts"]) });
      expect(await menuOf(/^Review/)).toHaveAttribute("aria-disabled", "true");
    });

    it("is not offered when the selection has more than lists", async () => {
      useBookmarkTreeState.setState({ expanded: new Set(["l:default"]) });
      expect(await menuOf(/^a\.ts/, /^Bookmarks/)).toBeNull();
    });
  });

  it("asks for confirmation before removing all bookmarks", async () => {
    const confirm = vi.spyOn(messages, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setup();
    const button = screen.getByRole("button", { name: "Remove All Bookmarks" });

    fireEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(useBookmarks.getState().items).toHaveLength(1);
    expect(useBookmarks.getState().paths).toHaveLength(2);
    expect(confirm).toHaveBeenLastCalledWith({
      title: "Remove All Bookmarks",
      message: "All bookmarks will be removed. This cannot be undone.",
      ok: "Remove",
      icon: "warning",
    });

    fireEvent.click(button);
    await waitFor(() => expect(useBookmarks.getState().items).toHaveLength(0));
    expect(useBookmarks.getState().paths).toHaveLength(0);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("renders a registered group with its nodes and hides it when empty", () => {
    registerBookmarkGroup(testGroup());
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.queryByRole("treeitem", { name: /Test Group/ })).not.toBeInTheDocument();

    const { file, custom } = testNodes();
    act(() => useTestGroup.setState({ nodes: [file], detail: "2 items" }));
    expect(screen.getByRole("treeitem", { name: /Test Group/ })).toHaveTextContent("2 items");
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    const fileRow = screen.getByRole("treeitem", { name: /^group\.ts/ });
    expect(fileRow).toHaveTextContent("lib");
    expect(screen.getByTitle("/p/lib/group.ts")).toBeInTheDocument();
    const customRow = screen.getByRole("treeitem", { name: /Custom leaf/ });
    expect(customRow).toHaveTextContent(/^Custom leaf$/);
    expect(screen.queryByText("custom leaf")).not.toBeInTheDocument();
    expect(within(customRow).getByTestId("custom-group-row")).toBeInTheDocument();
    const plainRow = screen.getByRole("treeitem", { name: /Plain leaf/ });
    expect(plainRow).toHaveTextContent("note");
    expect(screen.getByTitle("Plain leaf tooltip")).toBeInTheDocument();
    expect(custom.icon).toBeUndefined();
  });

  it("shows a selected group node in the editor preview pane", () => {
    const executeAction = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    const { file } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    registerBookmarkGroup(testGroup());
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Editor Preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    selectRow(/Custom leaf/);
    expect(screen.getByTestId("bookmark-preview")).toHaveTextContent("/p/lib/group.ts:4");
    const selectInProject = screen.getByRole("button", { name: "Select in Project View" });
    expect(selectInProject).toBeEnabled();
    fireEvent.click(selectInProject);
    expect(executeAction).toHaveBeenCalledWith("navigate.selectInProjectView", "/p/lib/group.ts");
    selectRow(/Plain leaf/);
    expect(screen.getByTestId("bookmark-preview")).toHaveTextContent("/p/lib/group.ts:9");
    selectRow(/^group\.ts/);
    expect(screen.getByTestId("bookmark-preview")).toHaveTextContent("/p/lib/group.ts:0");
    selectRow(/Test Group/);
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select in Project View" })).toBeDisabled();
  });

  it("opens group nodes on double-click and Enter, and previews them on selection autoscroll", () => {
    const { file, custom, plain } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    const openGroup = vi.fn();
    registerBookmarkGroup(testGroup({ open: openGroup }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /Custom leaf/ }));
    expect(openGroup).toHaveBeenLastCalledWith(custom, undefined);
    selectRow(/Plain leaf/);
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Enter" });
    expect(openGroup).toHaveBeenLastCalledWith(plain, undefined);
    openGroup.mockClear();
    act(() => useBookmarkTreeState.setState({ autoscroll: true }));
    selectRow(/Custom leaf/);
    expect(openGroup).toHaveBeenCalledWith(custom, { preview: true });
    selectRow(/Test Group/);
    expect(openGroup).toHaveBeenCalledTimes(1);
  });

  it("doesn't preview a group node whose line is gone, but opens it", () => {
    const { file, custom } = testNodes();
    const gone = { ...custom, gone: true };
    useTestGroup.setState({ nodes: [{ ...file, children: [gone] }], detail: "1 item" });
    const openGroup = vi.fn();
    registerBookmarkGroup(testGroup({ open: openGroup }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Editor Preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    act(() => useBookmarkTreeState.setState({ autoscroll: true }));
    selectRow(/Custom leaf/);
    expect(screen.queryByTestId("bookmark-preview")).not.toBeInTheDocument();
    expect(openGroup).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /Custom leaf/ }));
    expect(openGroup).toHaveBeenLastCalledWith(gone, undefined);
  });

  it("offers Jump to Source, toggle and remove actions for group nodes", async () => {
    const { file, custom } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    const openGroup = vi.fn();
    const toggleRun = vi.fn();
    const removeRun = vi.fn();
    const toggle = vi.fn((nodes: readonly BookmarkGroupNode[]) =>
      nodes.some((n) => n.key === "tg:custom") ? { label: "Toggle Selected", run: toggleRun } : null,
    );
    const remove = vi.fn((nodes: readonly BookmarkGroupNode[]) =>
      nodes.some((n) => n.key === "tg:custom") ? { label: "Delete Selected", run: removeRun } : null,
    );
    registerBookmarkGroup(testGroup({ open: openGroup, toggle, remove }));
    setup();
    render(<ContextMenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    const row = () => screen.getByRole("treeitem", { name: /Custom leaf/ });

    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Jump to Source" }));
    expect(openGroup).toHaveBeenCalledWith(custom, undefined);
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Jump to Source" })).not.toBeInTheDocument());

    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Toggle Selected" }));
    expect(toggle).toHaveBeenCalledWith([custom]);
    expect(toggleRun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Toggle Selected" })).not.toBeInTheDocument());

    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete Selected" }));
    expect(remove).toHaveBeenCalledWith([custom]);
    expect(removeRun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Delete Selected" })).not.toBeInTheDocument());

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^group\.ts/ }));
    expect(await screen.findByRole("menuitem", { name: "Jump to Source" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Toggle Selected" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete Selected" })).not.toBeInTheDocument();
  });

  it("shows no context menu for a group root", () => {
    const { file } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    const toggle = vi.fn(() => ({ label: "Toggle Selected", run: vi.fn() }));
    registerBookmarkGroup(testGroup({ open: vi.fn(), toggle }));
    setup();
    render(<ContextMenuHost />);
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /Test Group/ }));
    expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("removes selected group nodes with the Delete key", () => {
    const { file, custom } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    const removeRun = vi.fn();
    const remove = vi.fn(() => ({ label: "Delete Selected", run: removeRun }));
    registerBookmarkGroup(testGroup({ remove }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    selectRow(/Custom leaf/);
    fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Delete" });
    expect(remove).toHaveBeenCalledWith([custom]);
    expect(removeRun).toHaveBeenCalledTimes(1);
  });

  it("expands group rows with Expand All", () => {
    const { file } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    registerBookmarkGroup(testGroup());
    setup();
    expect(screen.getByRole("treeitem", { name: /Test Group/ })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /^group\.ts/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /Custom leaf/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /Test Group/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("treeitem", { name: /^group\.ts/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("treeitem", { name: /Custom leaf/ })).toBeInTheDocument();
  });

  it("hides the empty state when only a group has nodes", () => {
    useBookmarks.setState({ items: [], paths: [] });
    const { file } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    registerBookmarkGroup(testGroup());
    setup();
    expect(screen.queryByText(/No bookmarks yet/)).not.toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /Test Group/ })).toHaveTextContent("2 items");
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /^group\.ts/ })).toBeInTheDocument();
  });

  it("drops a group's nodes when it unregisters", () => {
    const { file } = testNodes();
    useTestGroup.setState({ nodes: [file], detail: "2 items" });
    const dispose = registerBookmarkGroup(testGroup());
    setup();
    expect(screen.getByRole("treeitem", { name: /Test Group/ })).toBeInTheDocument();
    act(() => dispose());
    expect(screen.queryByRole("treeitem", { name: /Test Group/ })).not.toBeInTheDocument();
    expect(useBookmarkGroupTrees.getState().trees["test.group"]).toBeUndefined();
  });

  it("orders groups by order and id", () => {
    for (const group of [
      testGroup({ id: "b", order: 2 }),
      testGroup({ id: "a", order: 2 }),
      testGroup({ id: "c", order: 1 }),
    ])
      registerBookmarkGroup(group);
    expect(bookmarkGroups().map((group) => group.id)).toEqual(["c", "a", "b"]);
  });
});
