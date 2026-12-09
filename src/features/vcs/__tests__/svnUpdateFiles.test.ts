/**
 * Issue #7433: Subversion › Update File / Update Directory runs `svn update` on the selected
 * paths only, one update per working copy, and leaves the files of a Git repository alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteOp } from "@/bindings";

const updates: Array<{ repo: string | null; op: RemoteOp }> = [];
/** Files `svn update` reports changing, per working copy. */
const changed: Record<string, number> = {};
const notified: string[] = [];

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
        return { status: "ok", data: repo === null ? null : { updatedFiles: changed[repo] ?? 0 } };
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
  provideNotificationService({ notify: (n) => void notified.push(n.title), expire: () => {} });
  useVcs.setState({ roots: [boot, antd, git], root: "/w", kinds: { [boot]: "subversion", [antd]: "subversion" } });
});

afterEach(() => {
  updates.length = 0;
  notified.length = 0;
  for (const repo of Object.keys(changed)) delete changed[repo];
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

  it("reports the files the updates changed, across working copies", async () => {
    Object.assign(changed, { [boot]: 2, [antd]: 1 });
    await svnUpdateFiles([`${boot}/a.txt`, `${boot}/src`, `${antd}/b.txt`]);
    // IntelliJ's balloon: "N Files Updated" (`update.notification.title.count.files.updated`).
    expect(notified.at(-1)).toBe("3 Files Updated");
  });

  it("says the files are up to date when an update changed none", async () => {
    await svnUpdateFiles([`${boot}/a.txt`]);
    expect(notified.at(-1)).toBe("All files are up-to-date");
  });
});
