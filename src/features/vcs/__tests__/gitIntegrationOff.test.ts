import { afterEach, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { useOtherVcsRoots } from "@/platform/gitEnabled";
import { useProject } from "@/platform/project";
import { hiddenMenuEntries } from "@/platform/workflowSettings";
import { registerVcsActions } from "../actions";
import { trackOtherVcsRoots, useVcs } from "../store";

let off: Array<() => void> = [];

afterEach(() => {
  off.reverse().forEach((dispose) => dispose());
  off = [];
  useVcs.setState({ roots: [], kinds: {}, repo: null });
  useProject.setState({ settings: null });
});

describe("Settings › Git › Enable Git integration off (Review #2 P1 14)", () => {
  it("keeps the shared version control UI for a Subversion working copy, and only for one", () => {
    useProject.setState({ settings: { vcs: { git: { enabled: false } } } as never });
    useVcs.setState({ root: "/p", roots: ["/p"], kinds: { "/p": "subversion" }, repo: "/p" });
    off = [trackOtherVcsRoots(), registerVcsActions()];
    for (const id of ["vcs.commit", "vcs.showLog", "vcs.annotate", "svn.cleanup", "svn.relocate"]) {
      expect(getAction(id), id).toBeDefined();
    }
    expect(hiddenMenuEntries(undefined, useOtherVcsRoots.getState().present)).toEqual(["vcs.cloneProject"]);

    // No working copy (and Git's repositories not looked for): nothing of it is left.
    useVcs.setState({ roots: [], kinds: {}, repo: null });
    expect(getAction("svn.cleanup")).toBeUndefined();
    expect(getAction("vcs.commit")).toBeUndefined();
    expect(hiddenMenuEntries(undefined, useOtherVcsRoots.getState().present)).toEqual(["git", "vcs.cloneProject"]);
  });
});
