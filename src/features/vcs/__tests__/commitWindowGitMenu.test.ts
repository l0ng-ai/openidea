import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import type { MenuItem } from "@/ui";
import { resolveMenuItems } from "@/ui/Menu";
import { setContext } from "@/platform/context";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

import { listMenu, nodeMenu } from "../CommitView";
import { registerVcsActions } from "../actions";
import { installVcsArgContext } from "../vcsArgContext";
import type { ChangeNode } from "../changes";
import { useVcs } from "../store";

const fs = (
  rel: string,
  staged: FileStatus["staged"] = null,
  unstaged: FileStatus["unstaged"] = "modified",
): FileStatus => ({
  path: `/p/${rel}`,
  relPath: rel,
  staged,
  unstaged,
  renamedFrom: null,
});

const node = (f: FileStatus): ChangeNode => ({
  key: f.path,
  type: "file",
  label: f.relPath,
  group: "changes",
  files: [f],
  path: f.path,
});

let off: Array<() => void> = [];

beforeEach(() => {
  off = [registerVcsActions(), installVcsArgContext()];
  useVcs.setState({
    available: true,
    root: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    repo: null,
    status: [fs("a.txt")],
  });
  setContext("vcsAvailable", true);
  setContext("vcsAnyGit", true);
});

afterEach(() => {
  off.reverse().forEach((dispose) => dispose());
  setContext("vcsKind", "git");
  useVcs.setState({ roots: [], kinds: {}, repo: null, status: [] });
});

const submenu = (items: MenuItem[], label: string): MenuItem[] | null => {
  for (const i of items) {
    if (i.kind === "separator" || i.kind === "action" || i.kind === "header") continue;
    if (i.label === label && "submenu" in i) return i.submenu as MenuItem[];
  }
  return null;
};

const labels = (items: MenuItem[] | null): string[] =>
  items
    ? resolveMenuItems(items)
        .filter((r) => r.kind === "item")
        .map((r) => r.label)
    : [];

describe("the Commit window's Git submenu", () => {
  it("offers Stash Changes… and Unstash Changes… on a change list's header", () => {
    const menu = listMenu("list-1", true, [fs("a.txt"), fs("b.txt", "modified", null)]);
    expect(labels(submenu(menu, "Git"))).toEqual(expect.arrayContaining(["Stash Changes…", "Unstash Changes…"]));
  });

  it("offers them on a change's menu too", () => {
    const menu = nodeMenu([node(fs("a.txt"))], ["/p"]);
    expect(labels(submenu(menu, "Git"))).toEqual(expect.arrayContaining(["Stash Changes…", "Unstash Changes…"]));
  });

  it("keeps the submenu empty of Git's rows for a Subversion working copy", () => {
    useVcs.setState({ roots: ["/p/wc"], kinds: { "/p/wc": "subversion" }, repo: "/p/wc" });
    setContext("vcsKind", "subversion");
    setContext("vcsAnyGit", false);
    const svnFile = fs("notes.txt");
    svnFile.path = "/p/wc/notes.txt";
    const menu = nodeMenu([node(svnFile)], ["/p/wc"]);
    const svn = submenu(menu, "Subversion");
    const svnLabels = labels(svn);
    expect(svnLabels).toEqual(expect.arrayContaining(["Cleanup"]));
    expect(svnLabels).not.toContain("Stash Changes…");
  });
});
