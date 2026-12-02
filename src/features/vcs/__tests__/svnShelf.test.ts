/**
 * Issue #7433: the Shelf of a Subversion working copy. Shelve, Unshelve and Show Shelf are
 * offered for it, its Shelf tab shows without Git, and Stash stays Git's.
 */
import { describe, expect, it } from "vitest";
import { getAction, isActionEnabled, isActionVisible } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { registerVcsActions } from "../actions";
import { gitTabs, stashTabs } from "../gitTabs";
import { registerHistoryActions } from "../historyActions";
import { registerLogPaneActions } from "../logPaneActions";

const SVN = { vcsAvailable: true, vcsKind: "subversion", vcsAnyGit: false };
const PERFORCE = { vcsAvailable: true, vcsKind: "perforce", vcsAnyGit: false };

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

describe("the Shelf of a Subversion working copy", () => {
  it("offers Shelve, Unshelve and Show Shelf, and not Stash", () => {
    withActions(() => {
      for (const id of ["vcs.shelve", "vcs.shelveSilently", "vcs.unshelve", "vcs.showShelf"]) {
        const action = getAction(id)!;
        expect(isActionVisible(action, SVN), id).toBe(true);
        expect(isActionEnabled(action, SVN), id).toBe(true);
        // The host shelves Git repositories and Subversion working copies only.
        expect(isActionEnabled(action, PERFORCE), id).toBe(false);
      }
      for (const id of ["vcs.stash", "vcs.unstash", "vcs.showStashes", "vcs.stashSelected"]) {
        expect(isActionEnabled(getAction(id)!, SVN), id).toBe(false);
      }
    });
  });

  it("shows the Shelf tab without a Git repository, and no Stash tab", () => {
    const input = { combine: false, shelfCount: 2, stashCount: 0, tab: "changes", noGit: true };
    expect(stashTabs(input)).toEqual([{ id: "shelf", label: "Shelf", count: 2 }]);
    // Shown while selected (Show Shelf), even when empty.
    expect(stashTabs({ ...input, shelfCount: 0, tab: "shelf" }).map((t) => t.id)).toEqual(["shelf"]);
    // "Combine stashes and shelves" needs Git's stashes.
    expect(stashTabs({ ...input, combine: true }).map((t) => t.id)).toEqual(["shelf"]);
    const tabs = gitTabs({ ...input, modal: true, logTabs: [] }).map((t) => t.id);
    expect(tabs).toEqual(["changes", "shelf", "log", "console"]);
  });
});
