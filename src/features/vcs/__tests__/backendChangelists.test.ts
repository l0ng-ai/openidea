import { describe, expect, it } from "vitest";
import type { ChangelistState, FileStatus } from "@/bindings";
import { listable, reconcile } from "../backendChangelists";
import { DEFAULT_LIST_ID, initialChangelists } from "../changelists";

const state = (lists: [id: string, name: string][], files: Record<string, string>, active = DEFAULT_LIST_ID) =>
  ({
    lists: [...initialChangelists().lists, ...lists.map(([id, name]) => ({ id, name, comment: "" }))],
    active,
    files,
  }) satisfies ChangelistState;
const none = new Set<string>();
const membership = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("changelists of a Subversion working copy", () => {
  it("shows a list made outside the IDE", () => {
    const result = reconcile(state([], {}), ["a.txt", "b.txt"], membership({ "a.txt": "from cli" }), null, none);
    const list = result.state.lists.find((l) => l.name === "from cli")!;
    expect(result.state.files).toEqual({ "a.txt": list.id });
    expect(result.moves).toEqual([]);
  });

  it("lets the working copy win on the first look", () => {
    // The IDE kept a.txt in "ui"; the working copy has it in no list.
    const result = reconcile(state([["ui", "ui"]], { "a.txt": "ui" }), ["a.txt"], membership({}), null, none);
    expect(result.state.files).toEqual({ "a.txt": DEFAULT_LIST_ID });
    expect(result.moves).toEqual([]);
  });

  it("writes a move made in the Commit window", () => {
    const before = membership({});
    const moved = state([["ui", "ui"]], { "a.txt": "ui", "b.txt": DEFAULT_LIST_ID });
    const result = reconcile(moved, ["a.txt", "b.txt"], before, before, new Set(["a.txt", "b.txt"]));
    expect(result.state).toBe(moved);
    expect(result.moves).toEqual([{ name: "ui", rels: ["a.txt"] }]);
  });

  it("moves the files of a renamed list and frees those of a deleted one", () => {
    const actual = membership({ "a.txt": "ui", "b.txt": "old" });
    const seen = new Set(["a.txt", "b.txt"]);
    // "ui" renamed to "UI"; "old" deleted, its file back in the default list.
    const edited = state([["ui", "UI"]], { "a.txt": "ui", "b.txt": DEFAULT_LIST_ID });
    expect(reconcile(edited, ["a.txt", "b.txt"], actual, actual, seen).moves).toEqual([
      { name: "UI", rels: ["a.txt"] },
      { name: null, rels: ["b.txt"] },
    ]);
  });

  it("takes a change made in the working copy since the last look over the IDE's list", () => {
    const before = membership({ "a.txt": "ui" });
    const now = membership({ "a.txt": "other" });
    const result = reconcile(state([["ui", "ui"]], { "a.txt": "ui" }), ["a.txt"], now, before, new Set(["a.txt"]));
    expect(result.state.lists.map((l) => l.name)).toContain("other");
    expect(result.state.files?.["a.txt"]).toBe(result.state.lists.find((l) => l.name === "other")!.id);
    expect(result.moves).toEqual([]);
  });

  it("puts a newly changed file in the active list, unless the working copy lists it", () => {
    const before = membership({});
    const active = state([["ui", "ui"]], {}, "ui");
    // new.txt just became changed: the IDE's active list is where it goes.
    expect(reconcile(active, ["new.txt"], before, before, none).moves).toEqual([{ name: "ui", rels: ["new.txt"] }]);
    // It already is in a list there: that list is shown and nothing is written.
    const listed = reconcile(active, ["new.txt"], membership({ "new.txt": "cli" }), before, none);
    expect(listed.moves).toEqual([]);
    expect(listed.state.lists.map((l) => l.name)).toContain("cli");
  });

  it("keeps a list named like the IDE's default list as a list of its own", () => {
    // Merged into the default list, it would be "in no list" and taken apart in svn.
    const actual = membership({ "a.txt": "Changes" });
    const first = reconcile(state([], {}), ["a.txt"], actual, null, none);
    const own = first.state.lists.find((l) => l.name === "Changes" && l.id !== DEFAULT_LIST_ID)!;
    expect(first.state.files).toEqual({ "a.txt": own.id });
    expect(reconcile(first.state, ["a.txt"], actual, actual, new Set(["a.txt"])).moves).toEqual([]);
  });

  it("takes list names with spaces and other scripts as they are", () => {
    const result = reconcile(state([], {}), ["a.txt"], membership({ "a.txt": "my list 列表 🎉" }), null, none);
    expect(result.state.lists.map((l) => l.name)).toContain("my list 列表 🎉");
  });

  it("moves nothing for files a commit took out of their lists", () => {
    const before = membership({ "a.txt": "ui" });
    expect(
      reconcile(state([["ui", "ui"]], { "a.txt": "ui" }), [], membership({}), before, new Set(["a.txt"])).moves,
    ).toEqual([]);
  });

  it("leaves Git files, unversioned files and unchanged files to the IDE", () => {
    const file = (path: string, unstaged: FileStatus["unstaged"]): FileStatus => ({
      path,
      relPath: path,
      staged: null,
      unstaged,
      renamedFrom: null,
    });
    const status: FileStatus[] = [
      file("/p/wc/a.txt", "modified"),
      file("/p/wc/c.txt", "conflicted"),
      { ...file("/p/wc/dir", "modified"), dir: true },
      file("/p/wc/new.txt", "untracked"),
      file("/p/wc/build", "ignored"),
      file("/p/git/g.txt", "modified"),
    ];
    const kinds = { "/p/wc": "subversion", "/p/git": "git" };
    expect(listable(status, kinds, ["/p/wc", "/p/git"]).map((f) => f.path)).toEqual(["/p/wc/a.txt", "/p/wc/c.txt"]);
  });
});
