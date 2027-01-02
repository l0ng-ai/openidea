import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => vi.fn());
const reloadLog = vi.hoisted(() => vi.fn());
const pendingPatch = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: string; data?: unknown; error?: { message: string } }>) => {
      const r = await p;
      if (r.status !== "ok") throw new Error(r.error?.message ?? "failed");
      return r.data;
    },
    commands: {
      ...real.commands,
      vcsCommit: commit.mockImplementation(() => ok("2")),
      vcsPendingPatch: pendingPatch.mockImplementation(() => ok("diff --git a/a.txt b/a.txt\n")),
      // A Subversion root is no Git repository: reading Git's config there fails.
      vcsConfigGet: () => Promise.resolve({ status: "error", error: { message: "not a git repository" } }),
    },
  };
});
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: refresh,
}));
vi.mock("../logStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logStore")>()),
  reloadLog,
}));
vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  openDialog: dialog,
}));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { maybeCommitService } from "@/workbench/contributions";
import { commitChanges } from "../changeOps";
import { currentPlan, installDraftRevision, provideCommit } from "../commitSelection";
import { installCommitMessages, useCommit } from "../commitStore";
import { useVcs } from "../store";

const file = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

let disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ settings: null });
  commit.mockClear();
  refresh.mockReset();
  dialog.mockClear();
  reloadLog.mockClear();
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p/wc",
    roots: ["/p/wc"],
    kinds: { "/p/wc": "subversion" },
    status: [file("/p/wc/a.txt"), file("/p/wc/b.txt")],
    branch: null,
    operations: {},
    heads: {},
  });
  useCommit.setState({
    message: "Fix the sensor",
    amend: false,
    groupByRepo: true,
    excludedStagedRepos: new Set(),
    checks: new Map([["/p/wc/b.txt", "none" as const]]),
    excludedHunks: new Map(),
    checkResult: null,
  });
  disposers = [installDraftRevision(), provideCommit()];
});

afterEach(() => {
  disposers.reverse().forEach((d) => d());
  useVcs.setState({ kinds: {}, roots: [], repo: null, status: [] });
});

describe("Commit from the Commit window to a Subversion root", () => {
  it("commits the checked files without asking for a Git identity", async () => {
    await commitChanges();
    expect(dialog).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledTimes(1);
    const [root, message, options] = commit.mock.calls[0]!;
    expect([root, message, options.stage]).toEqual(["/p/wc", "Fix the sensor", ["/p/wc/a.txt"]]);
    // The new revision shows in the Log: a working copy has no HEAD whose move reloads it.
    expect(reloadLog).toHaveBeenCalledWith({ preserve: true });
  });

  it("commits nothing when no file is checked, even with Amend left on from a Git root", async () => {
    useCommit.setState({
      amend: true,
      checks: new Map([
        ["/p/wc/a.txt", "none" as const],
        ["/p/wc/b.txt", "none" as const],
      ]),
    });
    // No target at all: the backend is never asked to commit "nothing chosen".
    expect(currentPlan().repositories).toEqual([]);
    await commitChanges();
    expect(commit).not.toHaveBeenCalled();
  });

  it("reads the changes to describe in one call, however many files are checked", async () => {
    const changes = await maybeCommitService()!.changes();
    expect(changes?.patch).toBe("diff --git a/a.txt b/a.txt\n");
    expect(pendingPatch).toHaveBeenCalledTimes(1);
    expect(pendingPatch.mock.calls[0]).toEqual(["/p/wc", expect.objectContaining({ stage: ["/p/wc/a.txt"] })]);
  });

  it("does not submit a Subversion commit when refresh retargets an active Git Amend", async () => {
    const gitFile = file("/p/app/main.ts");
    const svnFile = file("/p/wc/a.txt");
    useVcs.setState({
      roots: ["/p/app", "/p/wc"],
      kinds: { "/p/app": "git", "/p/wc": "subversion" },
      status: [gitFile],
    });
    useCommit.setState({ amend: true });
    expect(currentPlan().repositories).toEqual(["/p/app"]);

    refresh.mockImplementationOnce(async () => {
      useVcs.setState({ status: [svnFile] });
      expect(currentPlan().repositories).toEqual(["/p/wc"]);
    });

    await commitChanges();
    expect(refresh).toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("turns Amend off when a Subversion root is selected", () => {
    useVcs.setState({ roots: ["/p/app", "/p/wc"], kinds: { "/p/app": "git", "/p/wc": "subversion" }, repo: "/p/app" });
    const dispose = installCommitMessages();
    try {
      useCommit.setState({ amend: true });
      useVcs.setState({ repo: "/p/wc" });
      expect(useCommit.getState().amend).toBe(false);
    } finally {
      dispose();
    }
  });
});
