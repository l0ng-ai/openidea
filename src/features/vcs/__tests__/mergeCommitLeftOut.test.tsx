import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());
const pendingPatch = vi.hoisted(() => vi.fn());
const fileAt = vi.hoisted(() => vi.fn());
const readText = vi.hoisted(() => vi.fn());
const diffHunks = vi.hoisted(() => vi.fn());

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
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: {
      ...real.commands,
      vcsCommit: commit.mockImplementation(() => ok("commit1")),
      vcsPendingPatch: pendingPatch.mockImplementation(() => ok("diff --git a/f b/f\n")),
      vcsConfigGet: () => ok("configured"),
      vcsFileAt: fileAt,
      fsReadText: readText,
      vcsDiffHunks: diffHunks,
    },
  };
});

import type { BranchInfo, CommitOptions, FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { maybeCommitService, provideNotificationService } from "@/workbench/contributions";
import { MessagesHost } from "@/workbench/messages";
import { checkCommitChanges, commitChanges } from "../changeOps";
import { useChangelists } from "../changelists";
import { provideCommit } from "../commitSelection";
import { useCommit } from "../commitStore";
import { hunkKeys } from "../hunks";
import { useVcs } from "../store";

const TITLE = "Changes Excluded from Merge Commit";

const file = (path: string, staged: FileStatus["staged"], unstaged: FileStatus["unstaged"] = null): FileStatus => ({
  path,
  relPath: path.replace(/^\/(p\/lib|p)\//, ""),
  staged,
  unstaged,
  renamedFrom: null,
});

// What a merge with one resolved conflict leaves: f.txt resolved, g.txt and n.txt merged by Git.
const incoming = [file("/p/f.txt", "modified"), file("/p/g.txt", "modified"), file("/p/n.txt", "added")];

const branch = (operation: string | null) => ({ head: "main", operation }) as BranchInfo;
const settings = (vcs: object) => useProject.setState({ settings: { vcs } as never });
const uncheck = (...paths: string[]) => useCommit.setState({ checks: new Map(paths.map((p) => [p, "none" as const])) });
const sent = (call = 0) => commit.mock.calls[call]?.[2] as CommitOptions;
const notify = vi.fn();

/** Starts the commit; the returned function answers the dialog, which must be showing, and ends it. */
async function startCommit() {
  let result: ReturnType<typeof commitChanges>;
  await act(async () => {
    result = commitChanges();
    for (let i = 0; i < 40; i++) {
      // oxlint-disable-next-line no-await-in-loop -- each await flushes one microtask turn; the number of turns is the point
      await Promise.resolve();
    }
  });
  return {
    asked: () => screen.queryByText(TITLE) !== null,
    answer: async (act_: () => void) => {
      await act(async () => {
        act_();
        await result;
      });
      return result;
    },
    result: async () => result,
  };
}
const press = (name: string) => () => fireEvent.click(screen.getByRole("button", { name }));

let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  commit.mockClear();
  pendingPatch.mockClear();
  notify.mockClear();
  provideNotificationService({ notify } as never);
  useProject.setState({ settings: null });
  useChangelists.setState({
    state: { lists: [{ id: "default", name: "Changes", comment: "" }], active: "default", files: {} },
  });
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    status: incoming,
    branch: branch("merge"),
    operations: { "/p": "merge" },
    heads: {},
  });
  useCommit.setState({
    message: "Merge branch 'topic'",
    amend: false,
    checks: new Map(),
    excludedHunks: new Map(),
    excludedHunkLines: new Map(),
    checkResult: null,
    operation: null,
  });
  dispose = provideCommit();
  render(<MessagesHost />);
});

afterEach(() => {
  dispose();
  cleanup();
});

describe("a merge commit with nothing checked", () => {
  beforeEach(() => settings({ commit: { includeChangesByDefault: false } }));

  it("takes the merge as it is", async () => {
    const started = await startCommit();
    expect(started.asked()).toBe(false);
    expect(await started.result()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(sent()).toMatchObject({ stage: [], exclude: [], partial: [] });
  });

  it("is the same when the user unchecked every file", async () => {
    settings({});
    uncheck(...incoming.map((f) => f.path));
    const started = await startCommit();
    expect(started.asked()).toBe(false);
    expect(await started.result()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(sent().exclude).toEqual([]);
  });

  it("is what plugins see", async () => {
    const service = maybeCommitService()!;
    expect((await service.selection())!.repositories[0]!.options.exclude).toEqual([]);
    expect((await service.changes())!.patch).toContain("diff --git");
    expect(pendingPatch.mock.calls[0]?.[1]).toMatchObject({ stage: [], exclude: [], partial: [] });
  });

  it("commits nothing outside a merge", async () => {
    useVcs.setState({ branch: branch(null), operations: {} });
    expect(await (await startCommit()).result()).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No changes selected for commit" }));
  });

  it("commits nothing in a rebase", async () => {
    useVcs.setState({ branch: branch("rebase"), operations: { "/p": "rebase" } });
    expect(await (await startCommit()).result()).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
  });

  it("still leaves the staged files out of an amended commit's message change", async () => {
    useVcs.setState({ branch: branch(null), operations: {} });
    useCommit.setState({ amend: true });
    expect(await (await startCommit()).result()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(sent().exclude).toEqual(incoming.map((f) => f.path));
  });
});

describe("a merge commit with some changes left out", () => {
  it("asks first, with Cancel as the default, and Cancel leaves everything as it was", async () => {
    uncheck("/p/g.txt");
    const checks = useCommit.getState().checks;
    const started = await startCommit();
    expect(started.asked()).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("g.txt");
    expect(dialog.textContent).not.toContain("n.txt");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));

    expect(await started.answer(press("Cancel"))).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(useCommit.getState()).toMatchObject({ checks, message: "Merge branch 'topic'", operation: null });
    expect(useVcs.getState().status).toBe(incoming);
  });

  it("is cancelled by Enter and Escape", async () => {
    uncheck("/p/g.txt");
    for (const key of ["Enter", "Escape"]) {
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time
      const started = await startCommit();
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time
      expect(await started.answer(() => fireEvent.keyDown(screen.getByRole("dialog"), { key }))).toBeUndefined();
    }
    expect(commit).not.toHaveBeenCalled();
  });

  it("goes on as the user chose with Commit Anyway", async () => {
    uncheck("/p/g.txt");
    const started = await startCommit();
    expect(await started.answer(press("Commit Anyway"))).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(sent().exclude).toEqual(["/p/g.txt"]);
  });

  it("names the files of another change list", async () => {
    useChangelists.setState({
      state: {
        lists: [
          { id: "default", name: "Changes", comment: "" },
          { id: "other", name: "Other", comment: "" },
        ],
        active: "default",
        files: { "n.txt": "other" },
      },
    });
    const started = await startCommit();
    expect(started.asked()).toBe(true);
    expect(screen.getByRole("dialog").textContent).toContain("n.txt");
    await started.answer(press("Cancel"));
  });

  it("asks about a file with only some of its blocks checked", async () => {
    const hunk = { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "old\n" } as const;
    fileAt.mockResolvedValue({ status: "ok", data: "old\nsame\n" });
    readText.mockResolvedValue({ status: "ok", data: "new\nsame\n" });
    diffHunks.mockResolvedValue([hunk]);
    useCommit.setState({
      checks: new Map([["/p/g.txt", "hunks"]]),
      excludedHunks: new Map([["/p/g.txt", new Set(hunkKeys("new\nsame\n", [hunk]))]]),
    });
    let started = await startCommit();
    expect(started.asked()).toBe(true);
    expect(screen.getByRole("dialog").textContent).toContain("g.txt");
    await started.answer(press("Cancel"));
    expect(commit).not.toHaveBeenCalled();

    // Every block is checked again: the file goes in whole.
    useCommit.setState({ excludedHunks: new Map() });
    started = await startCommit();
    expect(started.asked()).toBe(false);
    await started.result();
    expect(sent()).toMatchObject({ stage: ["/p/g.txt"], exclude: [], partial: [] });
  });

  it("does not ask about local edits that are not part of the merge, or with everything checked", async () => {
    useVcs.setState({ status: [...incoming, file("/p/local.txt", null, "modified"), file("/p/u", null, "untracked")] });
    uncheck("/p/local.txt");
    const started = await startCommit();
    expect(started.asked()).toBe(false);
    expect(await started.result()).toEqual([{ repo: "/p", id: "commit1" }]);
    expect(sent().exclude).toEqual([]);
  });

  it("does not ask outside a merge, in a rebase, or when only the checks run", async () => {
    uncheck("/p/g.txt");
    await act(async () => checkCommitChanges());
    expect(screen.queryByText(TITLE)).toBeNull();
    for (const operation of [null, "rebase"]) {
      useVcs.setState({ branch: branch(operation), operations: operation ? { "/p": operation } : {} });
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time
      const started = await startCommit();
      expect(started.asked()).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time
      expect(await started.result()).toEqual([{ repo: "/p", id: "commit1" }]);
    }
    expect(sent(1).exclude).toEqual(["/p/g.txt"]);
  });

  it("asks only for the repositories that are merging and take part in the commit", async () => {
    const lib = [file("/p/lib/a.txt", "modified"), file("/p/lib/b.txt", "modified")];
    useVcs.setState({
      roots: ["/p", "/p/lib"],
      kinds: { "/p": "git", "/p/lib": "git" },
      status: [...incoming, ...lib],
      operations: { "/p": "merge" },
    });
    uncheck("/p/g.txt", "/p/lib/b.txt");
    let started = await startCommit();
    expect(screen.getByRole("dialog").textContent).toContain("g.txt");
    expect(screen.getByRole("dialog").textContent).not.toContain("b.txt");
    expect(await started.answer(press("Commit Anyway"))).toHaveLength(2);
    expect(commit.mock.calls.map(([root, , options]) => [root, options.exclude])).toEqual([
      ["/p/lib", ["/p/lib/b.txt"]],
      ["/p", ["/p/g.txt"]],
    ]);

    // The merging repository has nothing checked: it is not committed at all.
    commit.mockClear();
    uncheck(...incoming.map((f) => f.path));
    started = await startCommit();
    expect(started.asked()).toBe(false);
    expect(await started.result()).toEqual([{ repo: "/p/lib", id: "commit1" }]);
  });
});

describe("unresolved conflicts", () => {
  const conflict = file("/p/c.txt", null, "conflicted");
  const refused = expect.objectContaining({ title: "Resolve merge conflicts before committing", body: "c.txt" });

  it("refuse the commit before anything is asked, checked or not", async () => {
    useVcs.setState({ status: [...incoming, conflict] });
    uncheck("/p/g.txt", "/p/c.txt");
    const started = await startCommit();
    expect(started.asked()).toBe(false);
    expect(await started.result()).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(refused);
  });

  it("of a repository that is not committed are no obstacle", async () => {
    useVcs.setState({
      roots: ["/p", "/p/lib"],
      kinds: { "/p": "git", "/p/lib": "git" },
      status: [conflict, file("/p/lib/a.txt", "modified")],
    });
    expect(await (await startCommit()).result()).toEqual([{ repo: "/p/lib", id: "commit1" }]);
  });

  it("left unchecked in a Subversion working copy are no obstacle", async () => {
    useVcs.setState({
      kinds: { "/p": "subversion" },
      operations: {},
      branch: null,
      status: [file("/p/a.txt", null, "modified"), conflict],
    });
    expect(await (await startCommit()).result()).toEqual([{ repo: "/p", id: "commit1" }]);
  });

  it("left unchecked do not stop the checks from running on their own", async () => {
    useVcs.setState({ status: [...incoming, conflict] });
    await act(async () => checkCommitChanges());
    expect(notify).not.toHaveBeenCalledWith(refused);
  });
});
