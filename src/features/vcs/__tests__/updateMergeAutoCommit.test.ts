import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileStatus, MergeOptions, ProjectInfo, RemoteOp } from "@/bindings";

const mocks = vi.hoisted(() => ({
  operations: [] as Array<{ root: string | null; op: unknown }>,
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (line: string) => void = () => {};
  },
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranchInfo: () =>
        ok({ head: "main", headCommit: "before", upstream: "origin/main", ahead: 0, behind: 0, operation: "merge" }),
      vcsRemote: () =>
        Promise.resolve({ status: "error" as const, error: { kind: "invalid", message: "Merge conflict" } }),
      vcsMergeBase: () => ok("source"),
      vcsLog: () => ok([{ id: "merge-commit", parents: ["before", "source"] }]),
      vcsFinishShelfBatch: () => ok(null),
      vcsOperation: async (root: string | null, _request: number, op: unknown) => {
        mocks.operations.push({ root, op });
        const s = useVcs.getState();
        const operations = { ...s.operations };
        delete operations[root ?? ""];
        useVcs.setState({
          operations,
          heads: { ...s.heads, [root ?? ""]: { head: "main", headCommit: "merge-commit" } },
        });
        return { status: "ok" as const, data: null };
      },
      cancelRequest: () => ok(null),
    },
  };
});

import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { runRemote } from "../ops";
import { applyStatus, useVcs } from "../store";

const project = { root: "/p", name: "p", isGit: true, trusted: true, settings: {} } as ProjectInfo;
const notify = vi.fn();

const pullFrom = (rebase: boolean | null, options: MergeOptions = {}): RemoteOp => ({
  op: "pullFrom",
  remote: "origin",
  branches: ["main"],
  rebase,
  options,
});
const pull = (rebase: boolean): RemoteOp => ({ op: "pull", rebase });

function conflict(path: string): FileStatus {
  return { path, relPath: path.slice(1), staged: null, unstaged: "conflicted", renamedFrom: null };
}

beforeEach(() => {
  mocks.operations = [];
  notify.mockClear();
  provideNotificationService({ notify, expire: vi.fn() } as never);
  useProject.setState({ project });
  useVcs.setState({
    available: false,
    root: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    repo: "/p",
    operations: { "/p": "merge" },
    heads: { "/p": { head: "main", headCommit: "before" } },
    status: [conflict("/p/a.txt")],
    statusLoaded: true,
    resolvedConflicts: new Set(),
  });
});

afterEach(() => {
  useProject.setState({ project: null });
  useVcs.setState({ operations: {}, heads: {}, status: [], statusLoaded: false, roots: [] });
});

async function startUpdateConflict(op: RemoteOp) {
  const resolve = vi.fn();
  const unregister = registerActions([{ id: "vcs.resolveConflicts", title: "Resolve Conflicts…", run: resolve }]);
  const ok = await runRemote(op, undefined, ["/p"]);
  return { ok, resolve, unregister };
}

it("commits an Update Project merge once its last conflict is resolved", async () => {
  const { ok, resolve, unregister } = await startUpdateConflict({ op: "updateProjectBranch", rebase: false });
  try {
    expect(ok).toBe(false);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ arg: { mergeRepo: "/p" } }));
    applyStatus([], null);
    await vi.waitFor(() => expect(mocks.operations).toHaveLength(1));
    expect(mocks.operations[0]).toEqual({
      root: "/p",
      op: { op: "finishMerge", branch: "main", head: "before", target: "source" },
    });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Merge committed" }));
  } finally {
    unregister();
  }
});

it.each([
  ["Pull", pullFrom(false)],
  ["rejected push update", pull(false)],
] as const)("commits a %s merge once its last conflict is resolved", async (_name, op) => {
  const { ok, resolve, unregister } = await startUpdateConflict(op);
  try {
    expect(ok).toBe(false);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ arg: { mergeRepo: "/p" } }));
    applyStatus([], null);
    await vi.waitFor(() => expect(mocks.operations).toHaveLength(1));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Merge committed" }));
  } finally {
    unregister();
  }
});

it.each([
  ["--no-commit", pullFrom(false, { noCommit: true })],
  ["--squash", pullFrom(false, { squash: true })],
  ["rebase", pullFrom(true)],
] as const)("does not commit a %s merge by itself", async (_name, op) => {
  const { ok, resolve, unregister } = await startUpdateConflict(op);
  try {
    expect(ok).toBe(false);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ arg: { repositories: ["/p"] } }));
    applyStatus([], null);
    expect(mocks.operations).toEqual([]);
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Merge committed" }));
  } finally {
    unregister();
  }
});
