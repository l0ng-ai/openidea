import { beforeEach, describe, expect, it } from "vitest";
import type { BreakpointEntry } from "@/features/debugger/breakpoints/model";
import { breakpointText, buildBookmarkTree, buildBreakpointsTree, groupBreakpoints } from "../bookmarks/BookmarksView";
import {
  DEFAULT_LIST_ID,
  createList,
  deleteList,
  loadBookmarks,
  moveBookmarks,
  renameList,
  setDefaultList,
  toggleBookmark,
  togglePathBookmarks,
  updateBookmarkData,
  updateBookmarks,
  useBookmarks,
  validateListName,
  type BookmarkData,
} from "../bookmarks/store";

const data = (): BookmarkData => ({
  items: [{ path: "/p/a.ts", line: 1, text: "a", created: 1, list: DEFAULT_LIST_ID }],
  paths: [],
  lists: [{ id: DEFAULT_LIST_ID, name: "p" }],
  defaultList: DEFAULT_LIST_ID,
});

describe("bookmark lists", () => {
  it("creates, renames and validates lists", () => {
    const { data: d, id } = createList(data(), " Review ");
    expect(d.lists).toEqual([
      { id: DEFAULT_LIST_ID, name: "p" },
      { id, name: "Review" },
    ]);
    expect(validateListName(d.lists, "Review")).toMatch(/already exists/);
    expect(validateListName(d.lists, "Review", id)).toBeNull();
    expect(validateListName(d.lists, " ")).toMatch(/empty/);
    expect(renameList(d, id, "Later").lists[1]!.name).toBe("Later");
  });

  it("moves bookmarks between lists and changes the default", () => {
    const { data: d0, id } = createList(data(), "Two");
    let d = togglePathBookmarks(d0, [{ path: "/p/src", dir: true }], 5);
    d = moveBookmarks(
      d,
      [
        { path: "/p/a.ts", line: 1 },
        { path: "/p/src", dir: true },
      ],
      id,
    );
    expect(d.items[0]!.list).toBe(id);
    expect(d.paths[0]!.list).toBe(id);
    // Unknown target lists are ignored.
    expect(moveBookmarks(d, [{ path: "/p/src" }], "nope")).toBe(d);
    d = setDefaultList(d, id);
    expect(d.defaultList).toBe(id);
    d = togglePathBookmarks(d, [{ path: "/p/b.ts", dir: false }], 6);
    expect(d.paths.find((p) => p.path === "/p/b.ts")!.list).toBe(id);
  });

  it("deletes a list with its bookmarks, keeping a default", () => {
    const { data: d0, id } = createList(data(), "Two");
    const d = deleteList(setDefaultList(moveBookmarks(d0, [{ path: "/p/a.ts", line: 1 }], id), id), id, "p");
    expect(d.items).toEqual([]);
    expect(d.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    expect(d.defaultList).toBe(DEFAULT_LIST_ID);
    const last = deleteList(d, DEFAULT_LIST_ID, "fresh");
    expect(last.lists).toEqual([{ id: DEFAULT_LIST_ID, name: "fresh" }]);
  });

  it("toggles file / folder bookmarks together", () => {
    let d = togglePathBookmarks(data(), [{ path: "/p/x.ts", dir: false }], 1);
    d = togglePathBookmarks(
      d,
      [
        { path: "/p/x.ts", dir: false },
        { path: "/p/dir", dir: true },
      ],
      2,
    );
    expect(d.paths.map((p) => p.path)).toEqual(["/p/dir", "/p/x.ts"]);
    d = togglePathBookmarks(d, [
      { path: "/p/x.ts", dir: false },
      { path: "/p/dir", dir: true },
    ]);
    expect(d.paths).toEqual([]);
  });

  it("tells a file from a folder that has its path on another branch", () => {
    const file = { path: "/p/config", dir: false };
    const folder = { path: "/p/config", dir: true };
    const { data: d0, id } = createList(togglePathBookmarks(data(), [file], 1), "Other");
    const both = togglePathBookmarks(d0, [folder], 2);
    expect(both.paths).toMatchObject([file, folder]);
    expect(moveBookmarks(both, [folder], id).paths.map((b) => b.list)).toEqual([DEFAULT_LIST_ID, id]);
    expect(togglePathBookmarks(both, [folder]).paths).toMatchObject([file]);
  });

  it("groups a list's folders, bookmarked files and line bookmarks", () => {
    const d = togglePathBookmarks(
      data(),
      [
        { path: "/p/a.ts", dir: false },
        { path: "/p/lib", dir: true },
      ],
      1,
    );
    const [list] = buildBookmarkTree(d);
    expect(list).toMatchObject({ kind: "list", isDefault: true, count: 3 });
    const children = list!.kind === "list" ? list!.children : [];
    expect(children.map((n) => n.kind)).toEqual(["folder", "file"]);
    expect(children[1]).toMatchObject({ kind: "file", bookmarked: true });
  });
});

describe("breakpoint tree", () => {
  const bp = (id: string, line: number, props: Partial<BreakpointEntry> = {}): BreakpointEntry => ({
    id,
    line,
    enabled: true,
    condition: null,
    logMessage: null,
    hitCondition: null,
    ...props,
  });

  it("groups breakpoints by file, sorted by path and line", () => {
    expect(buildBreakpointsTree({})).toBeNull();
    expect(buildBreakpointsTree({ "/p/empty.ts": [] })).toBeNull();
    const tree = buildBreakpointsTree({
      "/p/src/b.ts": [bp("b2", 3), bp("b1", 1)],
      "/p/src/a.ts": [bp("a1", 7)],
    });
    expect(tree).toMatchObject({ kind: "breakpoints", count: 3 });
    const files = tree?.kind === "breakpoints" ? tree.children : [];
    expect(files.map((f) => (f.kind === "bpFile" ? [f.name, f.dir, f.children.length] : null))).toEqual([
      ["a.ts", "/p/src", 1],
      ["b.ts", "/p/src", 2],
    ]);
    const lines = files.map((f) =>
      f.kind === "bpFile" ? f.children.map((c) => (c.kind === "breakpoint" ? c.breakpoint.line : -1)) : [],
    );
    expect(lines).toEqual([[7], [1, 3]]);
    expect(groupBreakpoints({ "/p/a.ts": [] })).toEqual([]);
  });

  it("shows a breakpoint's condition, log text or hit condition", () => {
    expect(breakpointText(bp("a", 0, { condition: " i == 3 " }))).toBe("i == 3");
    expect(breakpointText(bp("b", 0, { logMessage: "x={x}" }))).toBe("x={x}");
    expect(breakpointText(bp("c", 0, { logExpression: "order.total" }))).toBe("order.total");
    expect(breakpointText(bp("d", 0, { hitCondition: ">= 2" }))).toBe(">= 2");
    expect(breakpointText(bp("e", 0))).toBe("");
  });
});

describe("bookmark list persistence", () => {
  beforeEach(() => localStorage.clear());

  it("reads bookmarks saved before lists into the default list", () => {
    localStorage.setItem(
      "openidea.bookmarks.v1:/proj",
      JSON.stringify([{ path: "/proj/a", line: 2, text: "", created: 1 }]),
    );
    loadBookmarks("/proj");
    const s = useBookmarks.getState();
    expect(s.lists).toEqual([{ id: DEFAULT_LIST_ID, name: "proj" }]);
    expect(s.items[0]!.list).toBe(DEFAULT_LIST_ID);
  });

  it("persists lists, the default and file bookmarks; new line bookmarks join the default list", () => {
    loadBookmarks("/q");
    let id = "";
    updateBookmarkData((d) => {
      const made = createList(d, "Two");
      id = made.id;
      return togglePathBookmarks(setDefaultList(made.data, made.id), [{ path: "/q/f", dir: false }]);
    });
    updateBookmarks((l) => toggleBookmark(l, "/q/a", 0, "x"));
    loadBookmarks("/other");
    loadBookmarks("/q");
    const s = useBookmarks.getState();
    expect(s.lists.map((l) => l.name)).toEqual(["q", "Two"]);
    expect(s.defaultList).toBe(id);
    expect(s.paths).toMatchObject([{ path: "/q/f", list: id }]);
    expect(s.items).toMatchObject([{ path: "/q/a", list: id }]);
    // Line bookmarks stay readable by older versions (same key, plain array).
    expect(JSON.parse(localStorage.getItem("openidea.bookmarks.v1:/q")!)).toHaveLength(1);
  });

  it("ignores corrupt list storage", () => {
    localStorage.setItem(
      "openidea.bookmarkLists.v1:/c",
      JSON.stringify({ lists: [{ id: 3 }], defaultList: "x", paths: [1] }),
    );
    loadBookmarks("/c");
    const s = useBookmarks.getState();
    expect(s.lists).toEqual([{ id: DEFAULT_LIST_ID, name: "c" }]);
    expect(s.defaultList).toBe(DEFAULT_LIST_ID);
    expect(s.paths).toEqual([]);
  });
});
