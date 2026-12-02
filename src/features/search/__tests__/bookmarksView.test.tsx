import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as actions from "@/platform/actions";
import * as open from "../common/open";
import * as messages from "@/workbench/messages";
import { BookmarkPopupsOverlay } from "../bookmarks/BookmarkPopups";
import { BookmarksActions, BookmarksView } from "../bookmarks/BookmarksView";
import { loadBookmarks, updateBookmarkData, useBookmarkPopups, useBookmarks } from "../bookmarks/store";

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
      lists: [{ id: "default", name: "Bookmarks" }],
      defaultList: "default",
      paths: [
        { path: "/p/src", dir: true, list: "default", created: 1 },
        { path: "/p/src/a.ts", dir: false, list: "default", created: 2 },
      ],
      items: [{ path: "/p/src/a.ts", line: 0, text: "hello", list: "default", created: 3 }],
    });
    useBookmarkPopups.setState({ chooser: null, list: false, editing: null, naming: null });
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
});
