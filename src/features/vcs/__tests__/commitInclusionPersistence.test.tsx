import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

const auxiliary = vi.hoisted(() => ({ window: null as { kind: "diff"; parent: string } | null }));
vi.mock("@/platform/auxWindow", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  auxiliaryWindow: () => auxiliary.window,
}));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { ChangesTree } from "../CommitView";
import { useChangelists, initialChangelists, DEFAULT_LIST_ID } from "../changelists";
import { installCommitMessages, useCommit } from "../commitStore";
import { loadCommitInclusion } from "../commitInclusionStorage";
import { currentPlan } from "../commitSelection";
import { applyEntries, changedEntries, effectiveEntries } from "../inclusionSync";
import { useVcs } from "../store";

const change = (name: string): FileStatus => ({
  path: `/p/${name}`,
  relPath: name,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map(change);

function resetCommitState() {
  useCommit.setState({
    message: "",
    messageChangelist: DEFAULT_LIST_ID,
    amend: false,
    amendPreview: null,
    amendTarget: null,
    author: "",
    authorDate: null,
    groupByDir: false,
    groupByRepo: false,
    checks: new Map(),
    excludedHunks: new Map(),
    excludedHunkLines: new Map(),
    excludedStagedRepos: new Set(),
    selection: [],
    checkResult: null,
  });
}

describe("Commit inclusion across restarts", () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    localStorage.clear();
    useRemote.setState({ session: null });
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    useChangelists.setState({ root: null, loaded: false, state: initialChangelists() });
    resetCommitState();
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: files,
      statusLoaded: true,
      operations: {},
      branch: null,
      remoteBusy: null,
    });
    disposers.push(installCommitMessages());
  });

  afterEach(() => {
    disposers
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose());
    cleanup();
  });

  describe("with a diff window", () => {
    const included = () => currentPlan().included.map((f) => f.relPath);
    /** The window `run` acts in, started from what is saved. */
    const inWindow = <R,>(window: typeof auxiliary.window, run: () => R): R => {
      disposers.pop()!();
      auxiliary.window = window;
      resetCommitState();
      disposers.push(installCommitMessages());
      return run();
    };
    const diff = { kind: "diff", parent: "main" } as const;
    beforeEach(() => {
      const state = initialChangelists();
      useChangelists.setState({
        root: "/p",
        state: {
          ...state,
          lists: [...state.lists, { id: "f", name: "Feature", comment: "" }],
          files: { ...Object.fromEntries(files.map((f) => [f.relPath, DEFAULT_LIST_ID])), "b.ts": "f" },
        },
      });
      onTestFinished(() => void (auxiliary.window = null));
    });

    it("keeps another changelist's files included once that list is active", () => {
      const sent = effectiveEntries();
      inWindow(diff, () => applyEntries(sent));
      const { state } = useChangelists.getState();
      useChangelists.setState({ state: { ...state, active: "f" } });
      expect(inWindow(null, included)).toEqual(["b.ts"]);
    });

    it("commits and saves what is unticked there", () => {
      const sent = effectiveEntries();
      const edited = inWindow(diff, () => {
        applyEntries(sent);
        const before = useCommit.getState();
        useCommit.setState({ checks: new Map(before.checks).set("/p/a.ts", "none") });
        return changedEntries(before, useCommit.getState());
      });
      localStorage.clear();
      const rest = ["c.ts", "d.ts", "e.ts"];
      inWindow(null, () => applyEntries(edited));
      expect(included()).toEqual(rest);
      expect(inWindow(null, included)).toEqual(rest);
    });
  });

  it("restores unchecked files and block selection before the next status arrives", () => {
    const checks = new Map<string, "all" | "none" | "staged" | "hunks">([
      [files[2]!.path, "hunks"],
      [files[3]!.path, "none"],
      [files[4]!.path, "none"],
    ]);
    const excludedHunks = new Map([[files[2]!.path, new Set(["block-1"])]]);
    const excludedHunkLines = new Map([
      [files[2]!.path, new Map([["block-2", { old: new Set([1]), current: new Set([2, 3]) }]])],
    ]);
    act(() => useCommit.setState({ checks, excludedHunks, excludedHunkLines }));

    // Restart: the window's transient commit state is gone, and the status loads after opening.
    disposers.splice(0).forEach((dispose) => dispose());
    resetCommitState();
    useVcs.setState({ status: [], statusLoaded: false });
    disposers.push(installCommitMessages());

    const restored = useCommit.getState();
    expect(restored.checks).toEqual(checks);
    expect(restored.excludedHunks).toEqual(excludedHunks);
    expect(restored.excludedHunkLines).toEqual(excludedHunkLines);

    render(<ChangesTree mode="commit" />);
    expect(useCommit.getState().checks).toEqual(checks);

    act(() => useVcs.setState({ status: files, statusLoaded: true }));
    expect(useCommit.getState().checks).toEqual(checks);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.filter((box) => box.getAttribute("aria-checked") === "false")).toHaveLength(2);
    expect(boxes.filter((box) => box.getAttribute("aria-checked") === "mixed").length).toBeGreaterThanOrEqual(1);
  });

  it("forgets a restored file that is no longer changed once status arrives", () => {
    const checks = new Map([
      [files[3]!.path, "none" as const],
      [files[4]!.path, "none" as const],
    ]);
    act(() => useCommit.setState({ checks }));

    disposers.splice(0).forEach((dispose) => dispose());
    resetCommitState();
    useVcs.setState({ status: [], statusLoaded: false });
    disposers.push(installCommitMessages());
    render(<ChangesTree mode="commit" />);

    act(() => useVcs.setState({ status: files.slice(0, 4), statusLoaded: true }));
    expect(useCommit.getState().checks).toEqual(new Map([[files[3]!.path, "none"]]));
    expect(loadCommitInclusion("/p", null).checks).toEqual(new Map([[files[3]!.path, "none"]]));
  });
});
