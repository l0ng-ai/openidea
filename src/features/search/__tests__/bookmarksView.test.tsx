import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import * as actions from "@/platform/actions";
import type { BreakpointEntry } from "@/features/debugger/breakpoints/model";
import { useBreakpoints } from "@/features/debugger/breakpoints/store";
import * as open from "../common/open";
import * as messages from "@/workbench/messages";
import { ContextMenuHost } from "@/ui";
import { PaneShownProvider } from "@/ui/paneShown";
import { BookmarkPopupsOverlay } from "../bookmarks/BookmarkPopups";
import { BookmarksActions, BookmarksView } from "../bookmarks/BookmarksView";
import { loadBookmarks, updateBookmarkData, useBookmarkPopups, useBookmarks } from "../bookmarks/store";

const bp = (id: string, line: number, props: Partial<BreakpointEntry> = {}): BreakpointEntry => ({
  id,
  line,
  enabled: true,
  condition: null,
  logMessage: null,
  hitCondition: null,
  ...props,
});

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

afterEach(() => vi.restoreAllMocks());

describe("Bookmarks tool window actions", () => {
  beforeEach(() => {
    localStorage.removeItem("openidea.bookmarks.previewEnabled.v1");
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
    useBreakpoints.setState({ root: null, byFile: {}, status: {}, muted: false });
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

  it("lists breakpoints grouped by file with their state and opens one at its line", () => {
    const openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
    useBreakpoints.setState({
      byFile: {
        "/p/lib/x.ts": [bp("one", 4, { condition: "i == 3" }), bp("two", 1, { enabled: false })],
        "/p/lib/y.ts": [bp("three", 0, { logMessage: "x={x}" })],
      },
    });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /Breakpoints/ })).toHaveTextContent("3 breakpoints");
    expect(screen.getByRole("treeitem", { name: /^x\.ts/ })).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /^y\.ts/ })).toBeInTheDocument();
    const conditional = screen.getByRole("treeitem", { name: /5:/ });
    expect(conditional).toHaveTextContent("i == 3");
    expect(within(conditional).getByRole("img", { name: "Enabled" })).toBeInTheDocument();
    const disabled = screen.getByRole("treeitem", { name: /2:/ });
    expect(within(disabled).getByRole("img", { name: "Disabled" })).toBeInTheDocument();
    const logged = screen.getByRole("treeitem", { name: /x=\{x\}/ });
    expect(logged).toHaveTextContent("1:");
    fireEvent.doubleClick(conditional);
    expect(openLocation).toHaveBeenCalledWith("/p/lib/x.ts", { line: 4, col: 0 }, undefined);
    act(() => useBreakpoints.setState({ muted: true }));
    expect(
      within(screen.getByRole("treeitem", { name: /5:/ })).getByRole("img", { name: "Muted" }),
    ).toBeInTheDocument();
  });

  it("toggles and deletes a breakpoint from its context menu", async () => {
    useBreakpoints.setState({ byFile: { "/p/lib/x.ts": [bp("one", 4, { condition: "i == 3" })] } });
    setup();
    render(<ContextMenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    const row = () => screen.getByRole("treeitem", { name: /5:/ });
    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Toggle Breakpoint Enabled" }));
    await waitFor(() => expect(useBreakpoints.getState().byFile["/p/lib/x.ts"]![0]!.enabled).toBe(false));
    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Toggle Breakpoint Enabled" }));
    await waitFor(() => expect(useBreakpoints.getState().byFile["/p/lib/x.ts"]![0]!.enabled).toBe(true));
    fireEvent.contextMenu(row());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete Breakpoint" }));
    await waitFor(() => expect(useBreakpoints.getState().byFile).toEqual({}));
    expect(screen.queryByRole("treeitem", { name: /Breakpoints/ })).not.toBeInTheDocument();
  });

  it("hides the breakpoints group without breakpoints and shows it beside no bookmarks", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.queryByRole("treeitem", { name: /Breakpoints/ })).not.toBeInTheDocument();
    act(() => {
      useBookmarks.setState({ items: [], paths: [] });
      useBreakpoints.setState({ byFile: { "/p/lib/x.ts": [bp("one", 2)] } });
    });
    expect(screen.queryByText(/No bookmarks yet/)).not.toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /Breakpoints/ })).toHaveTextContent("1 breakpoint");
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("treeitem", { name: /3:/ })).toBeInTheDocument();
  });
});
