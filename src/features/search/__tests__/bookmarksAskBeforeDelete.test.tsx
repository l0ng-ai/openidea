import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MessagesHost } from "@/workbench/messages";
import { registerBookmarkGroup, type BookmarkGroupContribution } from "@/workbench/contributions";
import { ContextMenuHost } from "@/ui";
import { BookmarksView } from "../bookmarks/BookmarksView";
import {
  BOOKMARK_ASK_BEFORE_DELETE_KEY,
  markKey,
  useBookmarkTreeState,
  useBookmarks,
  useBookmarksHeaderMenu,
  type Bookmark,
} from "../bookmarks/store";

vi.mock("../find/parts", () => ({ CodePreview: () => null }));

const mark = (path: string, line: number, created: number, list = "default"): Bookmark => ({
  path,
  line,
  text: `line ${line}`,
  created,
  list,
});
const cart3 = mark("/p/cart.ts", 3, 1);
const cart9 = mark("/p/cart.ts", 9, 2);
const main = mark("/p/main.ts", 0, 3);
const todo = mark("/p/todo.ts", 5, 4, "todo");
const later = mark("/p/later.ts", 6, 5, "later");

function Menu() {
  const item = useBookmarksHeaderMenu().find((i) => "id" in i && i.id === "askBeforeDelete");
  return item && "run" in item ? (
    <button type="button" aria-pressed={!!item.checked} onClick={() => item.run?.()}>
      {item.label}
    </button>
  ) : null;
}

const setup = () =>
  render(
    <>
      <Menu />
      <BookmarksView />
      <MessagesHost />
      <ContextMenuHost />
    </>,
  );
const option = () => screen.getByRole("button", { name: "Ask Before Deleting Multiple Bookmarks" });
const select = (...keys: string[]) => act(() => useBookmarkTreeState.setState({ selected: new Set(keys) }));
const pressDelete = () => fireEvent.keyDown(screen.getByRole("tree", { name: "Bookmarks" }), { key: "Delete" });
const dialog = () => screen.queryByRole("dialog", { name: /^Delete/ });
const click = (name: string) => act(async () => void fireEvent.click(within(dialog()!).getByRole("button", { name })));
const marks = () => useBookmarks.getState().items.map((b) => b.created);
const lists = () => useBookmarks.getState().lists.map((l) => l.id);

beforeEach(() => {
  localStorage.removeItem(BOOKMARK_ASK_BEFORE_DELETE_KEY);
  useBookmarks.setState({
    scope: "/p",
    missing: new Set(),
    lists: [
      { id: "default", name: "Bookmarks" },
      { id: "todo", name: "To do" },
      { id: "later", name: "Later" },
      { id: "empty", name: "Empty" },
    ],
    defaultList: "default",
    paths: [{ path: "/p/main.ts", dir: false, list: "default", created: 6 }],
    items: [cart3, cart9, main, todo, later],
  });
  useBookmarkTreeState.setState({
    selected: new Set(),
    expanded: new Set(["l:default", "l:todo", "l:later", "f:default:/p/cart.ts", "f:default:/p/main.ts"]),
    groupLines: true,
    askBeforeDelete: true,
  });
});

describe("Ask Before Deleting Multiple Bookmarks", () => {
  it("deletes a single bookmark without asking", () => {
    setup();
    select(markKey(cart3));
    pressDelete();
    expect(dialog()).toBeNull();
    expect(marks()).toEqual([2, 3, 4, 5]);
    // Its file has one bookmark left.
    select("f:default:/p/cart.ts");
    pressDelete();
    expect(dialog()).toBeNull();
    expect(marks()).toEqual([3, 4, 5]);
  });

  it("asks before deleting several bookmarks, and keeps them on Cancel", async () => {
    setup();
    select(markKey(cart3), markKey(main));
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete 2 bookmarks?");
    expect(marks()).toHaveLength(5);
    await click("Cancel");
    expect(dialog()).toBeNull();
    expect(marks()).toHaveLength(5);
    pressDelete();
    await click("Delete");
    expect(marks()).toEqual([2, 4, 5]);
  });

  it("asks for a file with several bookmarks, its own included", async () => {
    setup();
    select("f:default:/p/main.ts");
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete the 2 bookmarks of main.ts?");
    await click("Delete");
    expect(marks()).toEqual([1, 2, 4, 5]);
    expect(useBookmarks.getState().paths).toEqual([]);
  });

  it("counts a bookmark selected with its file once", async () => {
    setup();
    select("f:default:/p/cart.ts", markKey(cart3), markKey(cart9));
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete 2 bookmarks?");
    await click("Cancel");
  });

  it("asks for a list with a single bookmark, not for an empty one", async () => {
    setup();
    select("l:empty");
    pressDelete();
    expect(dialog()).toBeNull();
    expect(lists()).toEqual(["default", "todo", "later"]);
    select("l:todo");
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete the list 'To do' with its 1 bookmark?");
    await click("Delete");
    expect(lists()).toEqual(["default", "later"]);
    expect(marks()).toEqual([1, 2, 3, 5]);
  });

  it("deletes every selected list", async () => {
    setup();
    select("l:todo", "l:later");
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^To do/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete Lists/ }));
    await waitFor(() => expect(dialog()).toHaveTextContent("Delete the selected lists and all their bookmarks?"));
    await click("Delete");
    expect(lists()).toEqual(["default", "empty"]);
    expect(marks()).toEqual([1, 2, 3]);
  });

  it("deletes the selected lists together with the selected bookmarks of others", async () => {
    setup();
    select("l:todo", markKey(todo), markKey(cart3));
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete the selected lists and bookmarks?");
    await click("Delete");
    expect(lists()).toEqual(["default", "later", "empty"]);
    expect(marks()).toEqual([2, 3, 5]);
  });

  it("leaves one empty list when all are deleted", async () => {
    setup();
    select("l:default", "l:todo", "l:later", "l:empty");
    pressDelete();
    await click("Delete");
    expect(useBookmarks.getState()).toMatchObject({ items: [], paths: [], lists: [{ name: "p" }] });
    expect(lists()).toEqual([useBookmarks.getState().defaultList]);
  });

  it("is turned off by Don't ask again, and on again in the options menu", async () => {
    setup();
    expect(option()).toHaveAttribute("aria-pressed", "true");
    select(markKey(cart3), markKey(cart9));
    pressDelete();
    fireEvent.click(within(dialog()!).getByRole("checkbox", { name: "Don't ask again" }));
    // A cancelled question changes nothing.
    await click("Cancel");
    expect(option()).toHaveAttribute("aria-pressed", "true");
    pressDelete();
    fireEvent.click(within(dialog()!).getByRole("checkbox", { name: "Don't ask again" }));
    await click("Delete");
    expect(option()).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem(BOOKMARK_ASK_BEFORE_DELETE_KEY)).toBe("false");
    select("l:todo", "l:later");
    pressDelete();
    expect(dialog()).toBeNull();
    expect(marks()).toEqual([3]);
    fireEvent.click(option());
    expect(localStorage.getItem(BOOKMARK_ASK_BEFORE_DELETE_KEY)).toBe("true");
    select("l:default");
    pressDelete();
    expect(dialog()).not.toBeNull();
    await click("Cancel");
  });

  it("deletes nothing in a project opened while it asked", async () => {
    setup();
    select("l:default", "l:todo");
    pressDelete();
    act(() => useBookmarks.setState({ scope: "/other" }));
    await click("Delete");
    expect(marks()).toHaveLength(5);
    expect(lists()).toHaveLength(4);
  });

  it("deletes the selected bookmarks after they moved while it asked", async () => {
    setup();
    select(markKey(cart3), "f:default:/p/main.ts");
    pressDelete();
    // Lines are added above the bookmarks of cart.ts, and main.ts is renamed.
    act(() =>
      useBookmarks.setState((s) => ({
        items: s.items.map((b) =>
          b.path === "/p/cart.ts" ? { ...b, line: b.line + 6 } : b === main ? { ...b, path: "/p/app.ts" } : b,
        ),
        paths: s.paths.map((b) => ({ ...b, path: "/p/app.ts" })),
      })),
    );
    await click("Delete");
    // cart3 moved to where cart9 was, and cart9 stays.
    expect(marks()).toEqual([2, 4, 5]);
    expect(useBookmarks.getState().paths).toEqual([]);
  });

  it("keeps bookmarks it can't tell apart after they moved while it asked", async () => {
    const tab = (path: string) => ({ path, dir: false, list: "default", created: 8 });
    useBookmarks.setState({ items: [cart3], paths: [tab("/p/a.ts"), tab("/p/b.ts")] });
    setup();
    select("f:default:/p/a.ts", markKey(cart3));
    pressDelete();
    act(() => useBookmarks.setState({ paths: [tab("/q/a.ts"), tab("/q/b.ts")] }));
    await click("Delete");
    expect(marks()).toEqual([]);
    expect(useBookmarks.getState().paths).toHaveLength(2);
  });

  it("removes the nodes of other groups selected with bookmarks only once confirmed", async () => {
    const run = vi.fn();
    const state = { nodes: [{ key: "tg:1", label: "One" }] };
    const group: BookmarkGroupContribution = {
      id: "tg",
      label: "Test group",
      icon: "bookmark",
      order: 10,
      useNodes: () => state,
      remove: () => ({ label: "Delete", run }),
    };
    const off = registerBookmarkGroup(group);
    setup();
    select(markKey(cart3), "tg:1");
    pressDelete();
    expect(dialog()).toHaveTextContent("Delete all selected items?");
    await click("Cancel");
    expect(run).not.toHaveBeenCalled();
    pressDelete();
    await click("Delete");
    expect(run).toHaveBeenCalledOnce();
    expect(marks()).toEqual([2, 3, 4, 5]);
    off();
  });
});
