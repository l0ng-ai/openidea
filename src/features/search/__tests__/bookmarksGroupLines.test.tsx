import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import * as open from "../common/open";
import { BookmarksActions, BookmarksView, buildBookmarkTree } from "../bookmarks/BookmarksView";
import {
  BOOKMARK_GROUP_LINES_KEY,
  markKey,
  updateBookmarks,
  useBookmarkTreeState,
  useBookmarks,
  useBookmarksHeaderMenu,
  type Bookmark,
} from "../bookmarks/store";

vi.mock("../find/parts", () => ({
  CodePreview: ({ path, line }: { path: string; line: number }) => <div data-testid="preview">{`${path}:${line}`}</div>,
}));

const COMMIT = "git-log:%2Fp#abc1234";
const mark = (path: string, line: number, text: string, created: number): Bookmark => ({
  path,
  line,
  text,
  created,
  list: "default",
});
const total = mark("/p/src/cart.ts", 3, "let total = 0;", 3);
const items = [
  mark("/p/main.ts", 0, "run();", 6),
  total,
  mark("/p/src/cart.ts", 11, "return total;", 4),
  mark(COMMIT, 0, "Fix totals", 5),
];

function Menu() {
  const item = useBookmarksHeaderMenu().find((i) => "id" in i && i.id === "groupLines");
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
      <BookmarksActions />
      <ContextMenuHost />
    </>,
  );
const toggle = () => screen.getByRole("button", { name: "Group Line Bookmarks by File" });
const row = (name: RegExp) => screen.getByRole("treeitem", { name });
const select = (name: RegExp) => fireEvent.mouseDown(row(name), { button: 0, detail: 1 });
const rows = () => screen.getAllByRole("treeitem").map((el) => el.getAttribute("data-tree-key"));

let openLocation: MockInstance<typeof open.openLocation>;

beforeEach(() => {
  localStorage.removeItem(BOOKMARK_GROUP_LINES_KEY);
  useProject.setState({ project: { root: "/p", name: "p" } as never });
  openLocation = vi.spyOn(open, "openLocation").mockResolvedValue();
  useBookmarks.setState({
    scope: "/p",
    missing: new Set(),
    lists: [{ id: "default", name: "Bookmarks" }],
    defaultList: "default",
    paths: [
      { path: "/p/src", dir: true, list: "default", created: 1 },
      { path: "/p/src/cart.ts", dir: false, list: "default", created: 2 },
    ],
    items,
  });
  useBookmarkTreeState.setState({
    selected: new Set(),
    expanded: new Set(["l:default"]),
    showPreview: false,
    autoscroll: false,
    groupLines: true,
  });
});

afterEach(() => {
  act(() => hideContextMenu());
  vi.restoreAllMocks();
  localStorage.removeItem(BOOKMARK_GROUP_LINES_KEY);
  useBookmarkTreeState.setState({ groupLines: true });
  useProject.setState({ project: null });
});

describe("Bookmarks › Group Line Bookmarks by File", () => {
  it("is on by default, a ⋮ menu toggle that is remembered", () => {
    setup();
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem(BOOKMARK_GROUP_LINES_KEY)).toBe("false");
    fireEvent.click(toggle());
    expect(localStorage.getItem(BOOKMARK_GROUP_LINES_KEY)).toBe("true");
  });

  it("off, lists line bookmarks in place of their files, which stay only when bookmarked themselves", () => {
    setup();
    expect(rows()).toEqual([
      "l:default",
      "d:default:/p/src",
      "f:default:/p/main.ts",
      "f:default:/p/src/cart.ts",
      `f:default:${COMMIT}`,
    ]);
    fireEvent.click(toggle());
    expect(rows()).toEqual([
      "l:default",
      "d:default:/p/src",
      markKey(items[0]!),
      "f:default:/p/src/cart.ts",
      ...items.slice(1).map(markKey),
    ]);
    expect(row(/^cart\.ts/)).not.toHaveAttribute("aria-expanded");
  });

  it("names the file, line and folder of an ungrouped bookmark", () => {
    useBookmarkTreeState.setState({ groupLines: false });
    setup();
    expect(row(/let total/)).toHaveTextContent(/^let total = 0;cart\.ts:4\s+src$/);
    expect(row(/run\(\)/)).toHaveTextContent(/^run\(\);main\.ts:1$/);
    expect(row(/Fix totals/)).toHaveTextContent(/Fix totals$/);
  });

  it("keeps the selected bookmark in view when it goes under its file", () => {
    useBookmarkTreeState.setState({ groupLines: false });
    setup();
    select(/let total/);
    fireEvent.click(toggle());
    expect(row(/let total/)).toHaveAttribute("aria-selected", "true");
    expect(row(/^cart\.ts/)).toHaveAttribute("aria-expanded", "true");
    expect(row(/^main\.ts/)).toHaveAttribute("aria-expanded", "false");
  });

  it("finds an ungrouped bookmark by its file name", () => {
    useBookmarkTreeState.setState({ groupLines: false });
    setup();
    select(/^Bookmarks/);
    for (const key of "main") fireEvent.keyDown(screen.getByRole("tree"), { key });
    expect(row(/run\(\)/)).toHaveAttribute("aria-selected", "true");
  });

  it("previews and opens an ungrouped bookmark", () => {
    useBookmarkTreeState.setState({ groupLines: false, showPreview: true });
    setup();
    select(/return total/);
    expect(screen.getByTestId("preview")).toHaveTextContent("/p/src/cart.ts:11");
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Enter" });
    expect(openLocation).toHaveBeenCalledWith("/p/src/cart.ts", { line: 11, col: 0 }, undefined);
  });

  it("deletes a bookmarked file without its line bookmarks, and a line bookmark alone", () => {
    useBookmarkTreeState.setState({ groupLines: false });
    setup();
    select(/^cart\.ts/);
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete" });
    expect(useBookmarks.getState().paths.map((b) => b.path)).toEqual(["/p/src"]);
    expect(useBookmarks.getState().items).toHaveLength(4);
    select(/let total/);
    fireEvent.keyDown(screen.getByRole("tree"), { key: "Delete" });
    expect(useBookmarks.getState().items).toEqual(items.filter((b) => b !== total));
  });

  it("Open All Bookmarked Files still opens the files of line bookmarks, each once and without commits", async () => {
    useBookmarkTreeState.setState({ groupLines: false });
    setup();
    select(/^Bookmarks/);
    fireEvent.contextMenu(row(/^Bookmarks/));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Open All Bookmarked Files/ }));
    await waitFor(() => expect(openLocation).toHaveBeenCalledTimes(2));
    expect(openLocation.mock.calls.map(([path]) => path)).toEqual(["/p/main.ts", "/p/src/cart.ts"]);
  });

  it("shows a bookmark added while ungrouped", () => {
    useBookmarkTreeState.setState({ groupLines: false, expanded: new Set() });
    setup();
    act(() => updateBookmarks((list) => [...list, { ...mark("/p/z.ts", 1, "added", 9), list: undefined }]));
    expect(row(/added/)).toHaveTextContent("z.ts:2");
  });

  it("keeps each list's bookmarks in their list", () => {
    const { paths } = useBookmarks.getState();
    const lists = [
      { id: "default", name: "Bookmarks" },
      { id: "list2", name: "Review" },
    ];
    const moved = items.map((b) => (b === total ? { ...b, list: "list2" } : b));
    const tree = buildBookmarkTree({ items: moved, paths, lists, defaultList: "default" }, false);
    expect(tree.map((n) => (n.kind === "list" ? n.children.map((c) => c.key) : []))).toEqual([
      ["d:default:/p/src", markKey(items[0]!), "f:default:/p/src/cart.ts", markKey(items[2]!), markKey(items[3]!)],
      [markKey(total)],
    ]);
  });
});
