import { describe, expect, test } from "vitest";
import type { ChangelistState, FileStatus } from "@/bindings";
import { listable, reconcile, type Membership } from "./backendChangelists";
import { DEFAULT_LIST_ID, initialChangelists } from "./changelists";

const lists = (state: ChangelistState) => state.lists.map((l) => l.name);
const listOfFile = (state: ChangelistState, rel: string) =>
  state.lists.find((l) => l.id === (state.files?.[rel] ?? state.active))?.name;
const membership = (entries: Record<string, string>): Membership => new Map(Object.entries(entries));
const withList = (state: ChangelistState, id: string, name: string, files: Record<string, string> = {}) => ({
  ...state,
  lists: [...state.lists, { id, name, comment: "" }],
  files: { ...state.files, ...files },
});

describe("reconcile", () => {
  test("a list made with the svn CLI is shown at the first look", () => {
    const { state, moves } = reconcile(
      initialChangelists(),
      ["a.txt", "b.txt"],
      membership({ "a.txt": "from cli" }),
      null,
      new Set(),
    );
    expect(lists(state)).toEqual(["Changes", "from cli"]);
    expect(listOfFile(state, "a.txt")).toBe("from cli");
    expect(listOfFile(state, "b.txt")).toBe("Changes");
    expect(moves).toEqual([]);
  });

  test("names with spaces and other scripts come through as they are", () => {
    const { state } = reconcile(
      initialChangelists(),
      ["a.txt"],
      membership({ "a.txt": "my list 列表 🎉" }),
      null,
      new Set(),
    );
    expect(listOfFile(state, "a.txt")).toBe("my list 列表 🎉");
  });

  test("a move in the IDE is written to the working copy", () => {
    const state = withList(initialChangelists(), "ui", "ui", { "a.txt": "ui" });
    const { moves } = reconcile(state, ["a.txt", "b.txt"], membership({}), membership({}), new Set(["a.txt", "b.txt"]));
    expect(moves).toEqual([{ name: "ui", rels: ["a.txt"] }]);
  });

  test("a renamed list moves its files to the new name; a deleted one out of every list", () => {
    const renamed = withList(initialChangelists(), "ui", "UI", { "a.txt": "ui" });
    const before = membership({ "a.txt": "ui", "b.txt": "gone" });
    const seen = new Set(["a.txt", "b.txt"]);
    const { moves } = reconcile(renamed, ["a.txt", "b.txt"], before, before, seen);
    expect(moves).toEqual([
      { name: "UI", rels: ["a.txt"] },
      { name: null, rels: ["b.txt"] },
    ]);
  });

  test("a change made in the working copy since the last look wins over the IDE's", () => {
    const state = withList(withList(initialChangelists(), "x", "x", { "a.txt": "x" }), "y", "y");
    const { state: next, moves } = reconcile(
      state,
      ["a.txt"],
      membership({ "a.txt": "y" }),
      membership({ "a.txt": "x" }),
      new Set(["a.txt"]),
    );
    expect(listOfFile(next, "a.txt")).toBe("y");
    expect(moves).toEqual([]);
    // Taken out of its list there: back to the default list here.
    const out = reconcile(next, ["a.txt"], membership({}), membership({ "a.txt": "y" }), new Set(["a.txt"]));
    expect(listOfFile(out.state, "a.txt")).toBe("Changes");
    expect(out.moves).toEqual([]);
  });

  test("an svn list named like the IDE's default list is a list of its own, and stays", () => {
    const actual = membership({ "a.txt": "Changes" });
    const first = reconcile(initialChangelists(), ["a.txt", "b.txt"], actual, null, new Set());
    const own = first.state.lists.find((l) => l.name === "Changes" && l.id !== DEFAULT_LIST_ID);
    expect(own).toBeDefined();
    expect(first.state.files?.["a.txt"]).toBe(own!.id);
    const second = reconcile(first.state, ["a.txt", "b.txt"], actual, actual, new Set(["a.txt", "b.txt"]));
    expect(second.moves).toEqual([]);
  });

  test("files a commit took out of their lists are no candidates: nothing moves", () => {
    const state = withList(initialChangelists(), "ui", "ui", { "a.txt": "ui" });
    const { moves } = reconcile(state, [], membership({}), membership({ "a.txt": "ui" }), new Set(["a.txt"]));
    expect(moves).toEqual([]);
  });
});

describe("listable", () => {
  const file = (path: string, unstaged: FileStatus["unstaged"]): FileStatus => ({
    path,
    relPath: path.split("/").pop()!,
    staged: null,
    unstaged,
    renamedFrom: null,
  });
  test("versioned changes of working copies only: no unversioned files, no Git repositories", () => {
    const status = [
      file("/p/svn/m.txt", "modified"),
      file("/p/svn/c.txt", "conflicted"),
      file("/p/svn/new.txt", "untracked"),
      file("/p/svn/build", "ignored"),
      file("/p/git/g.txt", "modified"),
    ];
    const kinds = { "/p/svn": "subversion", "/p/git": "git" };
    expect(listable(status, kinds, ["/p/svn", "/p/git"]).map((f) => f.path)).toEqual(["/p/svn/m.txt", "/p/svn/c.txt"]);
  });
});
