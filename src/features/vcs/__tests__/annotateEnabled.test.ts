import { afterEach, describe, expect, it } from "vitest";
import { getAction, isActionEnabled } from "@/platform/actions";
import { registerVcsActions } from "../actions";
import { useVcs } from "../store";

afterEach(() => useVcs.setState({ byPath: new Map(), roots: [] }));

const status = (path: string, staged: string | null, unstaged: string | null) =>
  [path, { path, relPath: path.slice(6), staged, unstaged, renamedFrom: null }] as const;

describe("Annotate with Git Blame", () => {
  it("is off for a file Git has no commit of, as in IDEA", () => {
    const unregister = registerVcsActions();
    try {
      useVcs.setState({
        roots: ["/repo"],
        byPath: new Map([
          status("/repo/new.py", null, "untracked"),
          status("/repo/ignored_test.py", null, "ignored"),
          status("/repo/added.py", "added", null),
          status("/repo/edited.py", null, "modified"),
        ]) as never,
      });
      const action = getAction("vcs.annotate")!;
      const enabled = (path: string) => isActionEnabled(action, { vcsAvailable: true }, path);
      expect(enabled("/repo/new.py")).toBe(false);
      expect(enabled("/repo/ignored_test.py")).toBe(false);
      expect(enabled("/repo/added.py")).toBe(false);
      expect(enabled("/repo/edited.py")).toBe(true);
      expect(enabled("/repo/clean.py")).toBe(true);
      // A Subversion working copy has no staging: a scheduled addition is an unstaged "added".
      useVcs.setState({ byPath: new Map([status("/repo/svn-added.py", null, "added")]) as never });
      expect(enabled("/repo/svn-added.py")).toBe(false);
    } finally {
      unregister();
    }
  });

  it("does not offer annotation for files outside a registered root without confirmed history", () => {
    const unregister = registerVcsActions();
    try {
      const path = "/repo/linked.txt";
      useVcs.setState({ roots: ["/repo"], byPath: new Map([status(path, null, "untracked")]) as never });
      const action = getAction("vcs.annotate")!;
      expect(isActionEnabled(action, { vcsAvailable: true }, "/outside/notes.txt")).toBe(false);
      expect(isActionEnabled(action, { projectOpen: true }, path)).toBe(false);
    } finally {
      unregister();
    }
  });
});
