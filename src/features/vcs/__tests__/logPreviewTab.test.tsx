import type { ChangedFile, Commit, Settings } from "@/bindings";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vcsCommitFiles = vi.fn();
const vcsCommitsChanges = vi.fn();
const vcsFileAt = vi.fn();
const svnRepositoryFileAt = vi.fn();
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsCommitFiles: (repo: unknown, id: string) => vcsCommitFiles(repo, id),
      vcsCommitsChanges: (repo: unknown, ids: string[]) => vcsCommitsChanges(repo, ids),
      vcsFileAt: (path: string, rev: string) => vcsFileAt(path, rev),
      svnRepositoryFileAt: (repo: string, path: string, rev: string) => svnRepositoryFileAt(repo, path, rev),
      vcsTags: () => ok([]),
      vcsLog: () => ok([]),
      vcsConfigGet: () => ok(null),
    },
  };
});

import { useProject } from "@/platform/project";
import { provideEditorService, type EditorInput } from "@/workbench/contributions";
import { diffInput, diffWindowShows, readDiffSide, type DiffData } from "../diffInput";
import { CommitDetails } from "../log/CommitDetails";
import { toLogChanges } from "../logChanges";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { commitKey } from "../multiRoot";
import { useVcs } from "../store";

const commit: Commit = {
  id: "c".repeat(40),
  shortId: "c".repeat(8),
  parents: ["p".repeat(40)],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: "Change",
  message: "Change",
  refs: [],
};

const files: ChangedFile[] = [
  { path: "src/a.ts", kind: "modified", oldPath: null },
  { path: "src/b.ts", kind: "modified", oldPath: null },
];

/** The preview tab of the first file, as the editor would report it. */
const shownInput = diffInput(toLogChanges(files, commit, "/repo")[0]!.diff);
const openInput = vi.fn(async (_input: EditorInput) => undefined);
const activeInput = vi.fn(() => shownInput);
const closeInput = vi.fn(async (_key: string) => true);
provideEditorService({ activeInput, openInput, closeInput } as never);

const diffAsEditorTab = (on: boolean) =>
  useProject.setState({ settings: { vcs: { diffAsEditorTab: on } } as Settings });

beforeEach(() => {
  useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"], kinds: {}, available: true, branchesLoaded: true });
  useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id], filters: emptyFilters() });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
  vcsCommitFiles.mockReset().mockResolvedValue({ status: "ok", data: files });
  vcsCommitsChanges.mockReset();
  vcsFileAt.mockReset();
  svnRepositoryFileAt.mockReset();
  openInput.mockClear();
  closeInput.mockClear();
  activeInput.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.removeItem("openidea.diff.allInOne");
  useGitLog.setState({ commits: [], selection: [], selected: null, filters: emptyFilters() });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
  useProject.setState({ settings: null });
});

/** Selects the second file and lets the 120 ms preview delay pass. */
async function selectSecondFile() {
  const row = await screen.findByText("b.ts");
  vi.useFakeTimers();
  fireEvent.mouseDown(row);
  await act(async () => {
    vi.advanceTimersByTime(200);
    await Promise.resolve();
  });
}

describe("Git Log selection preview", () => {
  it("compares a single SVN file history revision with the path's previous revision", async () => {
    const path = "/repo/src/MainA.java";
    const revision = { ...commit, id: "30", shortId: "30", parents: [], repo: "/repo" };
    const selected = commitKey(revision);
    useVcs.setState({ kinds: { "/repo": "subversion" } });
    useGitLog.setState({
      commits: [revision],
      selected,
      selection: [selected],
      filters: { ...emptyFilters(), path },
    });
    vcsCommitsChanges.mockResolvedValue({
      status: "ok",
      data: [{ path: "src/MainA.java", kind: "modified", before: "29", after: "30" }],
    });
    diffAsEditorTab(true);
    render(<CommitDetails commits={[revision]} />);
    const row = await screen.findByText("MainA.java");
    fireEvent.doubleClick(row);
    expect(vcsCommitsChanges).toHaveBeenCalledWith("/repo", ["30"]);
    expect(openInput).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          path,
          left: expect.objectContaining({ type: "rev", rev: "29" }),
          right: expect.objectContaining({ type: "rev", rev: "30" }),
        }),
      }),
      expect.anything(),
    );
  });

  it("loads diffs for both files when the SVN log is scoped to one working copy", async () => {
    const a = "/workspace/projA";
    const b = "/workspace/projB";
    const outside = "/trunk/projA/MainA.java";
    const revision = { ...commit, id: "35", shortId: "35", parents: [], repo: b };
    const selected = commitKey(revision);
    useVcs.setState({ root: "/workspace", repo: b, roots: [a, b], kinds: { [a]: "subversion", [b]: "subversion" } });
    useGitLog.setState({
      commits: [revision],
      selected,
      selection: [selected],
      filters: { ...emptyFilters(), repositories: [b] },
    });
    vcsCommitsChanges.mockResolvedValue({
      status: "ok",
      data: [
        { path: outside, kind: "modified", before: "30", after: "35" },
        { path: "MainB.java", kind: "modified", before: "33", after: "35" },
      ],
    });
    svnRepositoryFileAt.mockImplementation(async (_repo, _path, rev) => ({ status: "ok", data: `A r${rev}` }));
    vcsFileAt.mockImplementation(async (_path, rev) => ({ status: "ok", data: `B r${rev}` }));
    diffAsEditorTab(true);
    render(<CommitDetails commits={[revision]} />);
    const checkDiff = async (file: string, expected: string[]) => {
      fireEvent.doubleClick(await screen.findByText(file));
      const data = openInput.mock.lastCall![0].data as DiffData;
      await expect(
        Promise.all([readDiffSide(data.path, data.left), readDiffSide(data.path, data.right)]),
      ).resolves.toEqual(expected);
    };
    await checkDiff("MainA.java", ["A r30", "A r35"]);
    await checkDiff("MainB.java", ["B r33", "B r35"]);
    expect(svnRepositoryFileAt.mock.calls).toEqual([
      [b, outside, "30"],
      [b, outside, "35"],
    ]);
    expect(vcsFileAt.mock.calls).toEqual([
      [`${b}/MainB.java`, "33"],
      [`${b}/MainB.java`, "35"],
    ]);
  });

  it("opens no preview tab when diffs open in a separate window", async () => {
    diffAsEditorTab(false);
    render(<CommitDetails commits={[commit]} />);
    await selectSecondFile();
    expect(activeInput).toHaveBeenCalled();
    expect(openInput).not.toHaveBeenCalled();
  });

  it("previews the selected file in a tab when diffs open as editor tabs", async () => {
    diffAsEditorTab(true);
    render(<CommitDetails commits={[commit]} />);
    await selectSecondFile();
    expect(openInput).toHaveBeenCalledTimes(1);
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "diff" }), {
      preview: true,
      focus: false,
    });
  });

  it("still previews when an all-in-one diff opens a tab despite the setting", async () => {
    diffAsEditorTab(false);
    localStorage.setItem("openidea.diff.allInOne", "true");
    render(<CommitDetails commits={[commit]} />);
    await selectSecondFile();
    expect(openInput).toHaveBeenCalledTimes(1);
  });

  it("selects the file a diff window moves to, as it does for a diff tab", async () => {
    render(<CommitDetails commits={[commit]} />);
    const row = (name: string) => screen.getByText(name).closest("[data-row]");
    await screen.findByText("b.ts");
    expect(row("a.ts")).toHaveAttribute("aria-selected", "true");

    act(() => diffWindowShows(toLogChanges(files, commit, "/repo")[1]!.diff));
    expect(row("b.ts")).toHaveAttribute("aria-selected", "true");
    expect(row("a.ts")).toHaveAttribute("aria-selected", "false");

    // Another commit's diff of the same file leaves the selection alone.
    act(() => diffWindowShows(toLogChanges(files, { ...commit, id: "d".repeat(40) }, "/repo")[0]!.diff));
    expect(row("b.ts")).toHaveAttribute("aria-selected", "true");
    expect(openInput).not.toHaveBeenCalled();
  });

  describe("when another commit is selected", () => {
    const next: Commit = { ...commit, id: "d".repeat(40), shortId: "d".repeat(8) };
    const last: Commit = { ...commit, id: "e".repeat(40), shortId: "e".repeat(8) };
    const commits = [commit, next, last];
    const diffOf = (c: Commit, file = 0) => diffInput(toLogChanges(files, c, "/repo")[file]!.diff);
    // As in GitLog, the selection is the pane's key.
    const pane = (c: Commit) => <CommitDetails key={c.id} commits={commits} />;
    const select = (c: Commit) => useGitLog.setState({ commits, selected: c.id, selection: [c.id] });
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });

    beforeEach(() => {
      diffAsEditorTab(true);
      select(commit);
    });
    afterEach(() => {
      activeInput.mockImplementation(() => shownInput);
      useGitLog.setState({ revealFile: null });
    });

    async function move(...to: Commit[]) {
      const view = render(pane(commit));
      await screen.findByText("b.ts");
      for (const c of to) {
        act(() => select(c));
        view.rerender(pane(c));
      }
      await screen.findByText("b.ts");
      await settle();
    }

    it("moves the open diff on to the commit's first file, without taking focus", async () => {
      await move(next);
      expect(openInput).toHaveBeenCalledTimes(1);
      expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ key: diffOf(next).key }), {
        preview: true,
        focus: false,
      });
    });

    it("opens only the diff of the commit the selection settles on", async () => {
      await move(next, last);
      expect(openInput.mock.calls.map(([input]) => input.key)).toEqual([diffOf(last).key]);
    });

    it("moves the open diff on to the combined changes of several commits", async () => {
      vcsCommitsChanges.mockResolvedValue({ status: "ok", data: files });
      const view = render(pane(commit));
      await screen.findByText("b.ts");
      act(() => useGitLog.setState({ commits, selected: last.id, selection: [next.id, last.id] }));
      view.rerender(<CommitDetails key="several" commits={commits} />);
      await screen.findByText("b.ts");
      await settle();
      expect(openInput).toHaveBeenCalledTimes(1);
      expect(openInput.mock.calls[0]![0].key).not.toBe(shownInput.key);
      expect(closeInput).not.toHaveBeenCalled();
    });

    it("closes the open diff when the commit has no changes", async () => {
      const view = render(pane(commit));
      await screen.findByText("b.ts");
      vcsCommitFiles.mockResolvedValue({ status: "ok", data: [] });
      act(() => select(next));
      view.rerender(pane(next));
      await waitFor(() => expect(closeInput.mock.calls).toEqual([[shownInput.key]]));
      expect(openInput).not.toHaveBeenCalled();
    });

    it("leaves a tab that does not show the log's diff alone", async () => {
      const view = render(pane(commit));
      await screen.findByText("b.ts");
      activeInput.mockImplementation(() => diffOf({ ...commit, id: "f".repeat(40) }));
      act(() => select(next));
      view.rerender(pane(next));
      await screen.findByText("b.ts");
      await settle();
      expect(openInput).not.toHaveBeenCalled();
    });

    it("does nothing with Show Diff Preview off", async () => {
      useLogOptions.setState({ diffPreview: false });
      await move(next);
      expect(openInput).not.toHaveBeenCalled();
    });

    it("does not open the first file when a blame click asks for another one", async () => {
      useGitLog.setState({ revealFile: { id: next.id, path: "/repo/src/b.ts" } });
      await move(next);
      expect(openInput.mock.calls.map(([input]) => input.key)).not.toContain(diffOf(next).key);
    });
  });
});
