import { afterEach, describe, expect, it, vi } from "vitest";

const fileAt = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fsReadText: () => Promise.resolve({ status: "error", error: { kind: "invalid", message: "is a directory" } }),
      vcsFileAt: (path: string, rev: string) => {
        fileAt(path, rev);
        return Promise.resolve({ status: "ok", data: "svn:ignore = target\n" });
      },
    },
  };
});

import { readDiffSide } from "../diffInput";
import { useVcs } from "../store";

afterEach(() => {
  fileAt.mockReset();
  useVcs.setState({ roots: [], kinds: {}, repo: null });
});

// Issue #7433: the row of a working copy's folder (its properties changed) compared nothing on
// the working side, as a folder has no text on disk.
describe("the working side of a folder", () => {
  it("is the folder's properties in a Subversion working copy", async () => {
    useVcs.setState({ roots: ["/p/boot"], kinds: { "/p/boot": "subversion" }, repo: "/p/boot" });
    expect(await readDiffSide("/p/boot", { type: "worktree" })).toBe("svn:ignore = target\n");
    expect(fileAt).toHaveBeenCalledExactlyOnceWith("/p/boot", "WT");
  });

  it("stays unreadable in a Git repository", async () => {
    useVcs.setState({ roots: ["/p/app"], kinds: { "/p/app": "git" }, repo: "/p/app" });
    expect(await readDiffSide("/p/app/src", { type: "worktree" })).toBeNull();
    expect(fileAt).not.toHaveBeenCalled();
  });
});
