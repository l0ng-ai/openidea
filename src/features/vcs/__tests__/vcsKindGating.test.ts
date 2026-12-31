import { describe, expect, it } from "vitest";
import { getAction, isActionEnabled, isActionVisible } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { resolveMenuItems } from "@/ui/Menu";
import { gitMenuItems, vcsMenuLabel } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { actionRows } from "../branches";
import { registerHistoryActions } from "../historyActions";
import { registerLogPaneActions } from "../logPaneActions";

const GIT = { vcsAvailable: true, vcsKind: "git", vcsAnyGit: true };
const SVN = { vcsAvailable: true, vcsKind: "subversion", vcsAnyGit: false };

function withActions(run: () => void) {
  const off = [registerVcsActions(), registerHistoryActions(), registerLogPaneActions()];
  try {
    run();
  } finally {
    off.forEach((dispose) => dispose());
    setContext("vcsKind", "git");
    setContext("vcsAnyGit", true);
  }
}

describe("the Git feature's actions for a Subversion working copy", () => {
  it("keeps what both systems have and hides what only Git has", () => {
    withActions(() => {
      for (const id of ["vcs.commit", "vcs.update", "vcs.rollback", "vcs.showLog", "vcs.annotate", "vcs.branches"]) {
        const action = getAction(id)!;
        expect(isActionVisible(action, SVN), id).toBe(true);
        expect(action.when ?? "", id).not.toContain("vcsKind");
      }
      const gitOnly = [
        "vcs.push",
        "vcs.pull",
        "vcs.fetch",
        "vcs.commitAndPush",
        "vcs.toggleAmend",
        "vcs.rebase",
        "vcs.merge",
        "vcs.newTag",
        "vcs.manageRemotes",
        "vcs.syncSubmodules",
        "vcs.lfsPull",
        "vcs.stageGutterChange",
        "vcs.unstageGutterChange",
        "vcs.revertResolved",
        "vcs.log.cherryPick",
        // Review #2: Git patches, Compare with Branch, History for Selection.
        "vcs.createPatch",
        "vcs.copyPatch",
        "vcs.applyPatch",
        "vcs.applyPatchFromClipboard",
        "vcs.log.createPatch",
        "vcs.log.changes.createPatch",
        "vcs.log.changes.copyPatch",
        "vcs.log.changes.apply",
        "vcs.compareWithBranch",
        "vcs.compareWithLatest",
        "vcs.showHistoryForSelection",
      ];
      for (const id of gitOnly) {
        const action = getAction(id);
        expect(action, id).toBeDefined();
        if (!action) continue;
        expect(isActionVisible(action, SVN), id).toBe(false);
        expect(isActionEnabled(action, SVN), id).toBe(false);
        expect(isActionVisible(action, GIT), id).toBe(true);
      }
      expect(getAction("vcs.push") && getAction("vcs.revertResolved")).toBeTruthy();
    });
  });

  it("goes by any Git repository for what spans the project", () => {
    withActions(() => {
      for (const id of ["vcs.stash", "vcs.unstash", "vcs.newWorktree", "vcs.worktrees"]) {
        const action = getAction(id)!;
        expect(isActionVisible(action, SVN), id).toBe(false);
        // A Subversion root selected in a project that also has a Git repository.
        expect(isActionVisible(action, { ...SVN, vcsAnyGit: true }), id).toBe(true);
      }
    });
  });

  it("offers Subversion's own actions only there", () => {
    withActions(() => {
      for (const id of [
        "svn.merge",
        "svn.revertRevision",
        "svn.updateFiles",
        "svn.cleanup",
        "svn.lock",
        "svn.unlock",
        "svn.relocate",
        "svn.properties",
        "svn.updateOptions",
        "svn.copyUrl",
        "svn.ignoreName",
        "svn.ignoreExtension",
      ]) {
        const action = getAction(id)!;
        expect(isActionVisible(action, SVN) && isActionEnabled(action, SVN), id).toBe(true);
        expect(isActionVisible(action, GIT), id).toBe(false);
        expect(isActionEnabled(action, GIT), id).toBe(false);
      }
    });
  });

  it("builds the shared submenu and the branch popup for the root's system", () => {
    withActions(() => {
      const labels = () =>
        resolveMenuItems(gitMenuItems({ paths: ["/wc/a.txt"], file: true, ignore: true }))
          .filter((item) => item.kind === "item")
          .map((item) => item.label);
      const popup = () =>
        actionRows(
          [
            { id: "vcs.update", label: "Update Project…", icon: "git-pull", group: "sync" },
            { id: "vcs.push", label: "Push…", icon: "git-push", group: "sync" },
            { id: "vcs.newWorktree", label: "New Worktree…", icon: "folder", group: "branch" },
            { id: "vcs.newBranch", label: "New Branch…", icon: "plus", group: "branch" },
          ],
          () => null,
          false,
        ).flatMap((row) => (row.type === "action" ? [row.action.id] : []));

      setContext("vcsAvailable", true);
      expect(vcsMenuLabel()).toBe("Git");
      expect(labels()).toEqual(expect.arrayContaining(["Push…", "Stash Changes…", "Annotate with Git Blame"]));
      expect(labels()).not.toContain("Cleanup");
      expect(popup()).toEqual(["vcs.update", "vcs.push", "vcs.newWorktree", "vcs.newBranch"]);

      setContext("vcsKind", "subversion");
      setContext("vcsAnyGit", false);
      expect(vcsMenuLabel()).toBe("Subversion");
      const svn = labels();
      expect(svn).toEqual(expect.arrayContaining(["Commit File…", "Annotate", "Rollback…", "Lock…", "Cleanup"]));
      for (const gone of ["Push…", "Pull…", "Fetch", "Merge…", "Rebase…", "New Tag…", "Stash Changes…"]) {
        expect(svn, gone).not.toContain(gone);
      }
      expect(popup()).toEqual(["vcs.update", "vcs.newBranch"]);
    });
  });

  it("names Update after the selection, right after Add, as IDEA does (issue #7433)", () => {
    withActions(() => {
      const labels = (paths: string[], dirs: boolean[]) =>
        resolveMenuItems(gitMenuItems({ paths, dirs, file: paths.length === 1 && !dirs[0] }))
          .filter((item) => item.kind === "item")
          .map((item) => item.label);
      setContext("vcsAvailable", true);
      expect(labels(["/repo/a.txt"], [false]).some((label) => label.startsWith("Update"))).toBe(false);

      setContext("vcsKind", "subversion");
      setContext("vcsAnyGit", false);
      expect(labels(["/wc/a.txt"], [false]).slice(0, 3)).toEqual(["Commit File…", "Add", "Update File"]);
      expect(labels(["/wc/dir"], [true])).toContain("Update Directory");
      expect(labels(["/wc/a.txt", "/wc/b.txt"], [false, false])).toContain("Update Files");
      expect(labels(["/wc/dir", "/wc/a.txt"], [true, false])).toContain("Update Directories");
    });
  });
});
