import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import type { MenuItem } from "@/ui";
import { buildChangeTree, type ChangeNode } from "../changes";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

import { nodeMenu } from "../CommitView";

const file = (rel: string, unstaged: FileStatus["unstaged"] = "modified"): ChangeNode => {
  const f: FileStatus = {
    path: `/p/${rel}`,
    relPath: rel,
    staged: null,
    unstaged,
    renamedFrom: null,
  };
  return {
    key: f.path,
    type: "file",
    label: rel,
    group: "unversioned",
    files: [f],
    path: f.path,
  };
};

const item = (menu: MenuItem[], label: string) =>
  menu.find((m) => m.kind !== "separator" && "label" in m && m.label === label);

describe("Add to .gitignore in the changes view", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("offers both destinations in a submenu, as the project view's Git menu does", () => {
    const menu = nodeMenu([file("new.txt", "untracked")], ["/p"]);
    expect(item(menu, "Add to .gitignore")).toMatchObject({
      submenu: [
        {
          kind: "action",
          action: "vcs.ignoreShared",
          arg: ["/p/new.txt"],
          label: ".gitignore",
        },
        {
          kind: "action",
          action: "vcs.ignoreLocal",
          arg: ["/p/new.txt"],
          label: ".git/info/exclude",
        },
      ],
    });
  });

  it("targets only the unversioned files of a mixed selection", () => {
    const menu = nodeMenu([file("a.ts", "modified"), file("new.txt", "untracked")], ["/p"]);
    const parent = item(menu, "Add to .gitignore");
    expect(parent).toMatchObject({
      submenu: [
        { action: "vcs.ignoreShared", arg: ["/p/new.txt"] },
        { action: "vcs.ignoreLocal", arg: ["/p/new.txt"] },
      ],
    });
  });

  it.each([true, false])("ignores only files when selecting a parent repository group (separate: %s)", (separate) => {
    const status = [
      ...file("note/old.ts").files,
      ...file("note/new.txt", "untracked").files,
      ...file("datagrid/out/debug.log", "untracked").files,
    ];
    const tree = buildChangeTree(status, "/p/note", true, undefined, ["/p"], false, {}, true, separate);
    const group = tree.find((node) => node.group === (separate ? "unversioned" : "changes"))!;
    const menu = nodeMenu([group], ["/p"]);
    const paths = ["/p/datagrid/out/debug.log", "/p/note/new.txt"];
    expect(item(menu, "Add to .gitignore")).toMatchObject({
      submenu: [
        { action: "vcs.ignoreShared", arg: paths },
        { action: "vcs.ignoreLocal", arg: paths },
      ],
    });

    const folder = group.children!.find((node) => node.path === "/p/datagrid")!;
    expect(item(nodeMenu([folder], ["/p"]), "Add to .gitignore")).toMatchObject({
      submenu: [{ arg: ["/p/datagrid"] }, { arg: ["/p/datagrid"] }],
    });
  });

  it("requires an explicit selection for folders reported as single untracked entries", () => {
    const status = [...file("note/out/", "untracked").files, ...file("tmp/", "untracked").files];
    const [group] = buildChangeTree(status, "/p/note", true, undefined, ["/p"]);
    expect(item(nodeMenu([group!], ["/p"]), "Add to .gitignore")).toBeUndefined();

    const folder = group!.children!.find((node) => node.label === "tmp")!;
    expect(item(nodeMenu([folder], ["/p"]), "Add to .gitignore")).toMatchObject({
      submenu: [{ arg: ["/p/tmp"] }, { arg: ["/p/tmp"] }],
    });
  });

  it("offers nothing when no unversioned file is selected", () => {
    const menu = nodeMenu([file("a.ts", "modified")], ["/p"]);
    expect(item(menu, "Add to .gitignore")).toBeUndefined();
  });
});
