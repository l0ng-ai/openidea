import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import type { Branch } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { clearContext, getContext, setContext } from "@/platform/context";
import { resolveMenuItems } from "@/ui/Menu";
import {
  openRevisionComparison,
  provideRevisionComparisonService,
  registerGitBranchAction,
} from "@/workbench/gitActions";
import { branchMenu, inRepo, mergedBranchMenu } from "../branchMenu";
import { openGitRevisionComparison } from "../operations";
import { useCompareTool } from "../compareTool";
import { useVcs } from "../store";
import { installVcsArgContext } from "../vcsArgContext";

const initial = useVcs.getState();
const first = "/work/repo";
const second = "/work/another";
const svn = "/work/working-copy";
const remote: Branch = {
  name: "origin/topic/release",
  remote: true,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: null,
};
const title = "Compare Clicked Branch";
const id = "plugin.example.compare";

afterEach(() => {
  clearMocks();
  useVcs.setState(initial);
});

describe("Git plugin branch menus", () => {
  it("captures the clicked remote ref and repository independently of the selected repository", async () => {
    useVcs.setState({ roots: [first, second], repo: first });
    const run = vi.fn();
    const done = vi.fn();
    const offAction = registerAction({ id, title, run });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title });
    try {
      const items = inRepo(second, branchMenu(remote, "main", done, { repo: second }));
      const item = items.find((i) => "label" in i && i.label === title);
      expect(item).toMatchObject({ verbatim: true });
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            arg: {
              gitAction: {
                repositories: [second],
                branch: { name: remote.name, fullRef: "refs/remotes/origin/topic/release", remote: true },
              },
            },
          }),
        ),
      );
      expect(useVcs.getState().repo).toBe(first);
    } finally {
      offMenu();
      offAction();
    }
  });

  it("passes a common local branch and only its Git roots, respecting the menu when expression", async () => {
    useVcs.setState({ roots: [first, second, svn], repo: svn, kinds: { [svn]: "subversion" } });
    const previous = getContext().vcsKind;
    setContext("vcsKind", "subversion");
    const offContext = installVcsArgContext();
    const run = vi.fn();
    const offAction = registerAction({ id, title, when: "vcsKind == git", run });
    const offHiddenAction = registerAction({ id: "plugin.example.hidden", title: "Hidden", run: vi.fn() });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title: "Delete", when: "vcsKind == git" });
    const hidden = registerGitBranchAction("git.branch.context", {
      id: "plugin.example.hidden",
      title: "Hidden",
      when: "false",
    });
    try {
      const branch = { name: "topic/release", remote: false, current: true, favorite: false, upstream: false };
      const local = { ...remote, name: branch.name, remote: false, current: true };
      const menu = mergedBranchMenu(local, branch, [first, second, svn], branch.name, [
        { repo: first, branch: local },
        { repo: second, branch: { ...local, name: "another-branch" } },
      ]);
      const item = menu.find((i) => i.kind === "action" && i.action === id);
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            ctx: expect.objectContaining({ vcsKind: "git" }),
            arg: {
              gitAction: {
                repositories: [first, second],
                branch: { name: branch.name, fullRef: "refs/heads/topic/release", remote: false },
              },
            },
          }),
        ),
      );
      expect(menu.some((i) => "label" in i && i.label === "Hidden")).toBe(false);
      expect(
        branchMenu(remote, "main", undefined, { repo: svn }).some((i) => i.kind === "action" && i.action === id),
      ).toBe(false);
    } finally {
      hidden();
      offHiddenAction();
      offMenu();
      offAction();
      offContext();
      if (previous === undefined) clearContext("vcsKind");
      else setContext("vcsKind", previous);
    }
  });
});

it("opens a Compare tool window tab for the named Git repository", () => {
  useVcs.setState({ roots: [first, second, svn], repo: first, kinds: { [svn]: "subversion" } });
  mockWindows("main");
  const off = provideRevisionComparisonService(openGitRevisionComparison);
  try {
    const left = "a".repeat(40);
    const right = "b".repeat(40);
    openRevisionComparison({ repository: second, left, right, leftLabel: "Merge base" });
    const { tabs, activeId } = useCompareTool.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({
      id: activeId,
      repo: second,
      from: { rev: left, label: "Merge base" },
      to: { rev: right, label: "bbbbbbbb" },
    });
    expect(() => openRevisionComparison({ repository: svn, left, right })).toThrow();
    expect(() => openRevisionComparison({ repository: "/unmapped", left, right })).toThrow();
    expect(useCompareTool.getState().tabs).toHaveLength(1);
  } finally {
    off();
    useCompareTool.getState().close();
  }
});
