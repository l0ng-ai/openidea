/**
 * Issue #7433: Subversion › Update File / Update Directory runs `svn update` on the selected
 * paths only, one update per working copy, and leaves the files of a Git repository alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteOp } from "@/bindings";

const updates: Array<{ repo: string | null; op: RemoteOp }> = [];

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (line: string) => void = () => {};
  },
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsRemote: async (repo: string | null, _request: unknown, op: RemoteOp) => {
        updates.push({ repo, op });
        return { status: "ok", data: null };
      },
      vcsMergeBase: async () => ({ status: "error", error: { kind: "invalid", message: "no upstream" } }),
      vcsBranchInfo: async () => ({ status: "error", error: { kind: "invalid", message: "not Git" } }),
      vcsFinishShelfBatch: async () => ({ status: "ok", data: null }),
      cancelRequest: async () => ({ status: "ok", data: null }),
    },
  };
});

import { provideNotificationService } from "@/workbench/contributions";
import { useNotifications } from "@/workbench/notificationStore";
import { useVcsConsole } from "../ops";
import { useVcs } from "../store";
import { svnUpdateFiles } from "../svn";

const [boot, antd, git] = ["/w/boot", "/w/antd", "/w/git"];

beforeEach(() => {
  provideNotificationService({ notify: () => {}, expire: () => {} });
  useVcs.setState({ roots: [boot, antd, git], root: "/w", kinds: { [boot]: "subversion", [antd]: "subversion" } });
});

afterEach(() => {
  updates.length = 0;
  useVcs.setState({ remoteBusy: null, roots: [], root: null, status: [], kinds: {} });
  useNotifications.setState({ items: [] });
});

const consoleSince = (earlier: number) =>
  useVcsConsole
    .getState()
    .lines.slice(earlier)
    .map(({ text }) => text);

describe("Subversion › Update File / Update Directory", () => {
  it("updates a file and a folder of one working copy, and nothing else", async () => {
    const earlier = useVcsConsole.getState().lines.length;
    await svnUpdateFiles([`${boot}/a.txt`, `${boot}/src`]);
    expect(updates).toEqual([{ repo: boot, op: { op: "updateFiles", paths: [`${boot}/a.txt`, `${boot}/src`] } }]);
    expect(consoleSince(earlier)).toContain("svn update");
  });

  it("runs one update per working copy for paths in two of them", async () => {
    const earlier = useVcsConsole.getState().lines.length;
    await svnUpdateFiles([`${boot}/a.txt`, `${antd}/b.txt`, `${boot}/lib`, `${antd}/c.txt`]);
    expect(updates).toEqual([
      { repo: boot, op: { op: "updateFiles", paths: [`${boot}/a.txt`, `${boot}/lib`] } },
      { repo: antd, op: { op: "updateFiles", paths: [`${antd}/b.txt`, `${antd}/c.txt`] } },
    ]);
    expect(consoleSince(earlier)).toEqual(expect.arrayContaining(["svn update (boot)", "svn update (antd)"]));
  });

  it("leaves the files of a Git repository out of a mixed selection", async () => {
    await svnUpdateFiles([`${git}/x.txt`, `${boot}/a.txt`, `${git}/y`]);
    expect(updates).toEqual([{ repo: boot, op: { op: "updateFiles", paths: [`${boot}/a.txt`] } }]);
    updates.length = 0;
    await svnUpdateFiles([`${git}/x.txt`]);
    expect(updates).toEqual([]);
  });
});
