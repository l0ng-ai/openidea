import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const backend = vi.hoisted(() => {
  const stage = vi.fn(async (_paths: string[]) => ({ status: "ok" as const, data: null }));
  const unstage = vi.fn(async (_paths: string[]) => ({ status: "ok" as const, data: null }));
  return { stage, unstage };
});

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsStage: backend.stage,
      vcsUnstage: backend.unstage,
      vcsStatus: async () => ({ status: "ok", data: [] }),
      vcsBranchInfo: async () => ({ status: "ok", data: null }),
      vcsRoots: async () => ({ status: "ok", data: [{ root: "/p", operation: null }] }),
    },
  };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import { useProject } from "@/platform/project";
import { FILES_DRAG, dragSession } from "@/ui";
import { ChangesTree } from "../CommitView";
import { buildChangeTree } from "../changes";
import { initialChangelists, useChangelists } from "../changelists";
import { useCommit } from "../commitStore";
import { stagingDropPlan } from "../staging";
import { useVcs } from "../store";

const file = (
  rel: string,
  staged: FileStatus["staged"],
  unstaged: FileStatus["unstaged"],
  extra?: Partial<FileStatus>,
): FileStatus => ({
  path: `/p/${rel}`,
  relPath: rel,
  staged,
  unstaged,
  renamedFrom: null,
  ...extra,
});

function useStagingSettings(stagingArea = true, nonModal = true) {
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: { vcs: { git: { stagingArea }, commit: { nonModal } } } as never,
  });
}

function rowByLabel(name: string, index = 0): HTMLElement {
  const labels = screen.getAllByText(name, { exact: true });
  const label = labels[index];
  if (!label) throw new Error(`no label ${name} at index ${index}`);
  const r = label.closest("span[class*='nodeRow']");
  if (!r) throw new Error(`no node row for ${name}`);
  return r as HTMLElement;
}

function treeItemByLabel(name: string, index = 0): HTMLElement {
  const labels = screen.getAllByText(name, { exact: true });
  const item = labels[index]?.closest('[role="treeitem"]');
  if (!item) throw new Error(`no treeitem for ${name} at index ${index}`);
  return item as HTMLElement;
}

function isHighlighted(row: HTMLElement): boolean {
  return Array.from(row.classList).some((c) => c.includes("dropTarget"));
}

function startHover(source: HTMLElement, target: HTMLElement) {
  document.elementFromPoint = () => target;
  fireEvent(source, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
  act(() => {
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 60, clientY: 60 }));
  });
}

function finishDrop() {
  act(() => {
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 60, clientY: 60 }));
  });
}

function drag(source: HTMLElement, target: HTMLElement) {
  startHover(source, target);
  finishDrop();
}

describe("dragging changed files between Staged Changes and Unstaged Changes", () => {
  const originalElementFromPoint = document.elementFromPoint;

  const stagedFile = file("src/Staged.kt", "modified", null);
  const unstagedFile = file("src/Unstaged.kt", null, "modified");
  const extraUnstaged = file("src/Other.kt", null, "modified");

  beforeEach(() => {
    backend.stage.mockClear();
    backend.unstage.mockClear();
    localStorage.clear();
    useStagingSettings(true, true);
    useCommit.setState({
      groupByDir: false,
      groupByStaging: false,
      groupByRepo: true,
      showUnversionedSeparately: true,
      showUnversionedSeparatelyStaging: false,
      checks: new Map(),
      selection: [],
    });
    useChangelists.setState({ state: initialChangelists() });
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      kinds: { "/p": "git" },
      heads: {},
      status: [stagedFile, unstagedFile, extraUnstaged],
    });
  });

  afterEach(() => {
    document.elementFromPoint = originalElementFromPoint;
  });

  it("stages an unstaged file dropped onto Staged Changes and highlights while hovering", async () => {
    render(<ChangesTree mode="commit" />);
    const source = rowByLabel("Unstaged.kt");
    const target = rowByLabel("Staged Changes");

    startHover(source, target);
    expect(isHighlighted(target)).toBe(true);
    await act(async () => finishDrop());

    expect(isHighlighted(target)).toBe(false);
    expect(backend.stage).toHaveBeenCalledTimes(1);
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Unstaged.kt"]);
    expect(backend.unstage).not.toHaveBeenCalled();
  });

  it("unstages a staged file dropped onto Unstaged Changes and highlights while hovering", async () => {
    render(<ChangesTree mode="commit" />);
    const source = rowByLabel("Staged.kt");
    const target = rowByLabel("Unstaged Changes");

    startHover(source, target);
    expect(isHighlighted(target)).toBe(true);
    await act(async () => finishDrop());

    expect(isHighlighted(target)).toBe(false);
    expect(backend.unstage).toHaveBeenCalledTimes(1);
    expect(backend.unstage).toHaveBeenCalledWith(["/p/src/Staged.kt"]);
    expect(backend.stage).not.toHaveBeenCalled();
  });

  it("ignores dropping a file onto the group it already belongs to without highlighting", async () => {
    render(<ChangesTree mode="commit" />);
    const stagedRow = rowByLabel("Staged.kt");
    const stagedGroup = rowByLabel("Staged Changes");
    const unstagedRow = rowByLabel("Unstaged.kt");
    const unstagedGroup = rowByLabel("Unstaged Changes");

    startHover(stagedRow, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());

    startHover(unstagedRow, unstagedGroup);
    expect(isHighlighted(unstagedGroup)).toBe(false);
    await act(async () => finishDrop());

    expect(backend.stage).not.toHaveBeenCalled();
    expect(backend.unstage).not.toHaveBeenCalled();
  });

  it("stages all files of a dragged directory dropped onto Staged Changes", async () => {
    useCommit.setState({ groupByDir: true });
    useVcs.setState({
      status: [
        stagedFile,
        file("pkg/A.kt", null, "modified"),
        file("pkg/B.kt", null, "modified"),
        file("other/C.kt", null, "modified"),
      ],
    });
    render(<ChangesTree mode="commit" />);

    const folder = rowByLabel("pkg");
    const target = rowByLabel("Staged Changes");
    await act(async () => drag(folder, target));

    expect(backend.stage).toHaveBeenCalledTimes(1);
    expect(backend.stage.mock.calls[0]![0]).toEqual(["/p/pkg/A.kt", "/p/pkg/B.kt"]);
  });

  it("unstages all files of a dragged directory dropped onto Unstaged Changes", async () => {
    useCommit.setState({ groupByDir: true });
    useVcs.setState({
      status: [file("pkg/A.kt", "modified", null), file("pkg/B.kt", "modified", null), unstagedFile],
    });
    render(<ChangesTree mode="commit" />);

    const folder = rowByLabel("pkg");
    const target = rowByLabel("Unstaged Changes");
    await act(async () => drag(folder, target));

    expect(backend.unstage).toHaveBeenCalledTimes(1);
    expect(backend.unstage.mock.calls[0]![0]).toEqual(["/p/pkg/A.kt", "/p/pkg/B.kt"]);
  });

  it("handles multi-selection and filters out files already in the target group", async () => {
    render(<ChangesTree mode="commit" />);
    act(() => fireEvent.mouseDown(treeItemByLabel("Staged.kt")));
    act(() => fireEvent.mouseDown(treeItemByLabel("Unstaged.kt"), { metaKey: true }));
    act(() => fireEvent.mouseDown(treeItemByLabel("Other.kt"), { metaKey: true }));

    await act(async () => drag(rowByLabel("Other.kt"), rowByLabel("Staged Changes")));
    expect(backend.stage).toHaveBeenCalledTimes(1);
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Unstaged.kt", "/p/src/Other.kt"]);
    expect(backend.unstage).not.toHaveBeenCalled();

    backend.stage.mockClear();
    await act(async () => drag(rowByLabel("Other.kt"), rowByLabel("Unstaged Changes")));
    expect(backend.unstage).toHaveBeenCalledTimes(1);
    expect(backend.unstage).toHaveBeenCalledWith(["/p/src/Staged.kt"]);
    expect(backend.stage).not.toHaveBeenCalled();
  });

  it("respects the source group for partially staged files", async () => {
    const partial = file("src/Partial.kt", "modified", "modified");
    useVcs.setState({ status: [partial] });
    render(<ChangesTree mode="commit" />);

    // Partial.kt appears first under Staged Changes, second under Unstaged Changes.
    const stagedPartial = rowByLabel("Partial.kt", 0);
    const unstagedPartial = rowByLabel("Partial.kt", 1);
    const stagedGroup = rowByLabel("Staged Changes");
    const unstagedGroup = rowByLabel("Unstaged Changes");

    // Dropping Staged Partial onto Staged Changes is a no-op (no highlight).
    startHover(stagedPartial, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());

    // Dropping Unstaged Partial onto Unstaged Changes is a no-op (no highlight).
    startHover(unstagedPartial, unstagedGroup);
    expect(isHighlighted(unstagedGroup)).toBe(false);
    await act(async () => finishDrop());

    expect(backend.stage).not.toHaveBeenCalled();
    expect(backend.unstage).not.toHaveBeenCalled();

    // Dragging Unstaged Partial onto Staged Changes stages it.
    await act(async () => drag(unstagedPartial, stagedGroup));
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Partial.kt"]);

    // Dragging Staged Partial onto Unstaged Changes unstages it.
    await act(async () => drag(stagedPartial, unstagedGroup));
    expect(backend.unstage).toHaveBeenCalledWith(["/p/src/Partial.kt"]);
  });

  it("stages unversioned files dropped onto Staged Changes and rejects them on Unstaged Changes", async () => {
    useCommit.setState({ showUnversionedSeparatelyStaging: true });
    useVcs.setState({
      status: [stagedFile, unstagedFile, file("src/New.kt", null, "untracked")],
    });
    render(<ChangesTree mode="commit" />);

    const unversionedGroup = rowByLabel("Unversioned Files");
    const stagedGroup = rowByLabel("Staged Changes");
    const unstagedGroup = rowByLabel("Unstaged Changes");

    // Dropping Unversioned Files onto Unstaged Changes does nothing and does not highlight.
    startHover(unversionedGroup, unstagedGroup);
    expect(isHighlighted(unstagedGroup)).toBe(false);
    await act(async () => finishDrop());
    expect(backend.stage).not.toHaveBeenCalled();
    expect(backend.unstage).not.toHaveBeenCalled();

    // Dragging Unversioned Files header onto Staged Changes stages it.
    startHover(unversionedGroup, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(true);
    await act(async () => finishDrop());
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/New.kt"]);
  });

  it("includes both rename endpoints when unstaging a staged rename", async () => {
    const renamed = file("src/Renamed.kt", "renamed", null, { renamedFrom: "src/Old.kt" });
    useVcs.setState({ status: [renamed, unstagedFile] });
    render(<ChangesTree mode="commit" />);

    await act(async () => drag(rowByLabel("Renamed.kt"), rowByLabel("Unstaged Changes")));
    expect(backend.unstage).toHaveBeenCalledWith(["/p/src/Renamed.kt", "/p/src/Old.kt"]);
  });

  it("drags group headers between Staged Changes and Unstaged Changes", async () => {
    render(<ChangesTree mode="commit" />);
    const stagedGroup = rowByLabel("Staged Changes");
    const unstagedGroup = rowByLabel("Unstaged Changes");

    await act(async () => drag(unstagedGroup, stagedGroup));
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Unstaged.kt", "/p/src/Other.kt"]);

    await act(async () => drag(stagedGroup, unstagedGroup));
    expect(backend.unstage).toHaveBeenCalledWith(["/p/src/Staged.kt"]);
  });

  it("highlights the target group header when hovering a file inside the target group", async () => {
    render(<ChangesTree mode="commit" />);
    const stagedGroup = rowByLabel("Staged Changes");
    const stagedRow = rowByLabel("Staged.kt");
    const unstagedRow = rowByLabel("Unstaged.kt");

    startHover(unstagedRow, stagedRow);
    expect(isHighlighted(stagedGroup)).toBe(true);
    await act(async () => finishDrop());

    expect(isHighlighted(stagedGroup)).toBe(false);
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Unstaged.kt"]);
  });

  it("rejects non-Git files, conflicted files, and Project view file drags", async () => {
    useVcs.setState({
      roots: ["/p", "/svn"],
      kinds: { "/p": "git", "/svn": "subversion" },
      status: [
        stagedFile,
        unstagedFile,
        file("conflict.kt", "conflicted", "conflicted"),
        { path: "/svn/Svn.kt", relPath: "Svn.kt", staged: null, unstaged: "modified", renamedFrom: null },
      ],
    });
    render(<ChangesTree mode="commit" />);
    const stagedGroup = rowByLabel("Staged Changes");
    const unstagedGroup = rowByLabel("Unstaged Changes");

    // Conflicted file rejected on both groups.
    startHover(rowByLabel("conflict.kt"), stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());
    startHover(rowByLabel("conflict.kt"), unstagedGroup);
    expect(isHighlighted(unstagedGroup)).toBe(false);
    await act(async () => finishDrop());

    // Subversion file rejected on both groups.
    startHover(rowByLabel("Svn.kt"), stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());
    startHover(rowByLabel("Svn.kt"), unstagedGroup);
    expect(isHighlighted(unstagedGroup)).toBe(false);
    await act(async () => finishDrop());

    // Non-CHANGES_DRAG (Project view FILES_DRAG) rejected on both groups.
    const session = dragSession({ type: FILES_DRAG, payload: "/p/src/Unstaged.kt", paths: ["/p/src/Unstaged.kt"] });
    document.elementFromPoint = () => stagedGroup;
    expect(session.move(10, 10)).toBe(false);
    expect(isHighlighted(stagedGroup)).toBe(false);
    expect(session.drop(10, 10)).toBe(false);

    expect(backend.stage).not.toHaveBeenCalled();
    expect(backend.unstage).not.toHaveBeenCalled();
  });

  it("filters out untracked non-Git files in Unversioned Files via the index check", async () => {
    useCommit.setState({ showUnversionedSeparatelyStaging: true });
    useVcs.setState({
      roots: ["/p", "/svn"],
      kinds: { "/p": "git", "/svn": "subversion" },
      status: [
        stagedFile,
        unstagedFile,
        file("src/GitNew.kt", null, "untracked"),
        { path: "/svn/SvnNew.kt", relPath: "SvnNew.kt", staged: null, unstaged: "untracked", renamedFrom: null },
      ],
    });
    render(<ChangesTree mode="commit" />);

    const unversionedHeader = rowByLabel("Unversioned Files");
    const stagedGroup = rowByLabel("Staged Changes");

    // Expand Unversioned Files to drag the untracked Subversion file directly.
    act(() => {
      fireEvent.mouseDown(treeItemByLabel("Unversioned Files").querySelector("[data-tree-toggle]")!);
    });
    const svnUntracked = rowByLabel("SvnNew.kt");
    startHover(svnUntracked, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());
    expect(backend.stage).not.toHaveBeenCalled();

    // Dragging the shared Unversioned Files header stages only the Git untracked file.
    startHover(unversionedHeader, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(true);
    await act(async () => finishDrop());
    expect(backend.stage).toHaveBeenCalledTimes(1);
    expect(backend.stage).toHaveBeenCalledWith(["/p/src/GitNew.kt"]);
  });

  it("works when Group By Staging State is enabled without the staging area setting", async () => {
    useStagingSettings(false, true);
    useCommit.setState({ groupByStaging: true });
    render(<ChangesTree mode="commit" />);

    const target = rowByLabel("Staged Changes");
    startHover(rowByLabel("Unstaged.kt"), target);
    expect(isHighlighted(target)).toBe(true);
    await act(async () => finishDrop());

    expect(backend.stage).toHaveBeenCalledWith(["/p/src/Unstaged.kt"]);
  });

  it("clears the drop highlight and does nothing when cancelled with Escape", async () => {
    render(<ChangesTree mode="commit" />);
    const target = rowByLabel("Staged Changes");

    startHover(rowByLabel("Unstaged.kt"), target);
    expect(isHighlighted(target)).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(isHighlighted(target)).toBe(false);
    expect(backend.stage).not.toHaveBeenCalled();
  });

  it("skips staging if status changed externally before drop", async () => {
    render(<ChangesTree mode="commit" />);
    const target = rowByLabel("Staged Changes");

    startHover(rowByLabel("Unstaged.kt"), target);
    expect(isHighlighted(target)).toBe(true);

    // File was already staged externally before release.
    act(() => {
      useVcs.setState({
        status: [stagedFile, file("src/Unstaged.kt", "modified", null), extraUnstaged],
      });
    });
    await act(async () => finishDrop());

    expect(backend.stage).not.toHaveBeenCalled();
  });

  it("does not start a row drag when pressing the row's Stage button", async () => {
    render(<ChangesTree mode="commit" />);
    const stageButtons = screen.getAllByRole("button", { name: "Stage" });
    const fileStageButton = stageButtons[stageButtons.length - 1]!;
    const stagedGroup = rowByLabel("Staged Changes");

    startHover(fileStageButton, stagedGroup);
    expect(isHighlighted(stagedGroup)).toBe(false);
    await act(async () => finishDrop());

    expect(backend.stage).not.toHaveBeenCalled();
  });
});

describe("stagingDropPlan edge cases", () => {
  it("handles unstaged renames, added-then-deleted, intent-to-add, and ignores amend nodes", () => {
    const unstagedRename = file("src/NewName.kt", null, "renamed", { renamedFrom: "src/OldName.kt" });
    const addedThenDeleted = file("src/Ephemeral.kt", "added", "deleted");
    const intentToAdd = file("src/Intent.kt", null, "added");
    const status = [unstagedRename, addedThenDeleted, intentToAdd];
    const roots = buildChangeTree(status, "/p", false, undefined, [], true);
    const stagedGroup = roots.find((n) => n.group === "staged")!;
    const unstagedGroup = roots.find((n) => n.group === "unstaged")!;

    expect(stagingDropPlan([unstagedGroup], "staged", status, () => true)).toEqual({
      side: "staged",
      count: 3,
      paths: ["/p/src/NewName.kt", "/p/src/OldName.kt", "/p/src/Ephemeral.kt", "/p/src/Intent.kt"],
    });
    expect(stagingDropPlan([stagedGroup], "unstaged", status, () => true)).toEqual({
      side: "unstaged",
      count: 1,
      paths: ["/p/src/Ephemeral.kt"],
    });

    const amendNode = {
      key: "amend:/p/src/Old.kt",
      type: "file" as const,
      label: "Old.kt",
      group: "amend" as const,
      files: [file("src/Old.kt", "modified", "modified")],
      path: "/p/src/Old.kt",
    };
    expect(stagingDropPlan([amendNode], "staged", undefined, () => true)).toBeNull();
    expect(stagingDropPlan([amendNode], "unstaged", undefined, () => true)).toBeNull();
  });
});
