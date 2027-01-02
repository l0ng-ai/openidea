import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus, MergeVersions } from "@/bindings";
import { commands } from "@/platform/ipc";
import { provideEditorService, type EditorService, type OpenEditorTab } from "@/workbench/contributions";
import { MergeEditor, mergeInput } from "../MergeEditor";
import { registerMergeActions } from "../mergeActions";
import {
  conflictStateInVcs,
  installMergeTabSync,
  mergeDraft,
  setMergeDraft,
  isConflictResolvedInVcs,
  trackMountedMergeEditor,
} from "../mergeSync";
import { applyStatus, useVcs } from "../store";

const FILE_PATH = "/repo/requests.go";
const OTHER_PATH = "/repo/other.go";

const conflicted = (path: string): FileStatus => ({
  path,
  relPath: path.replace("/repo/", ""),
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
});

const modified = (path: string): FileStatus => ({
  path,
  relPath: path.replace("/repo/", ""),
  staged: "modified",
  unstaged: null,
  renamedFrom: null,
});

const versions: MergeVersions = {
  binary: false,
  base: "line1\nbase\nline3\n",
  ours: "line1\nours\nline3\n",
  theirs: "line1\ntheirs\nline3\n",
  merged: null,
  sides: {
    operation: "merge",
    reversed: false,
    branch: "fix/permission-system",
    otherBranch: "main",
    commit: "deadbeef",
  },
};

function setConflictedRepo(files: FileStatus[] = [conflicted(FILE_PATH)]) {
  useVcs.setState({
    available: true,
    root: "/repo",
    repo: "/repo",
    roots: ["/repo"],
    unavailableRoots: [],
    kinds: { "/repo": "git" },
    operations: files.some((f) => f.unstaged === "conflicted") ? { "/repo": "merge" } : {},
    status: [],
    byPath: new Map(),
    statusLoaded: false,
  });
  applyStatus(files, { head: "fix/permission-system", operation: "merge" } as never, "/repo");
}

function resetVcs() {
  useVcs.setState({
    available: false,
    root: null,
    repo: null,
    roots: [],
    unavailableRoots: [],
    kinds: {},
    operations: {},
    status: [],
    byPath: new Map(),
    statusLoaded: false,
  });
}

describe("MergeEditor external conflict resolution", () => {
  const closeInput = vi.fn(async (_key: string) => true);
  const openFile = vi.fn(async () => {});
  let tabs: OpenEditorTab[] = [];
  let unregisterActions: (() => void) | null = null;

  beforeEach(() => {
    unregisterActions = registerMergeActions();
    closeInput.mockClear();
    openFile.mockClear();
    tabs = [
      {
        input: mergeInput(FILE_PATH),
        title: "Merge: requests.go",
        icon: "branch",
        lastActive: 1,
      },
    ];
    provideEditorService({
      closeInput,
      openFile,
      openTabs: () => tabs,
    } as unknown as EditorService);
    vi.spyOn(commands, "vcsConflictVersions").mockResolvedValue({ status: "ok", data: versions });
  });

  afterEach(() => {
    unregisterActions?.();
    unregisterActions = null;
    provideEditorService(undefined);
    setMergeDraft(mergeInput(FILE_PATH).key, null);
    resetVcs();
    vi.restoreAllMocks();
  });

  it("keeps decisions and manual edits when switching away and back to the merge tab", async () => {
    setConflictedRepo();
    const input = mergeInput(FILE_PATH);
    const tab = render(<MergeEditor input={input} />);
    await screen.findByText("No changes, 1 conflict", {}, { timeout: 5000 });
    fireEvent.click(document.querySelector(".cm-merge-accept")!, { metaKey: true });
    await screen.findByText("All conflicts resolved");
    const result = () =>
      EditorView.findFromDOM(screen.getByRole("region", { name: "Result" }).querySelector(".cm-content")!)!;
    act(() => result().dispatch({ changes: { from: 0, insert: "manual\n" } }));
    const edited = result().state.doc.toString();
    expect(edited).toContain("manual\nline1\nours\n");

    tab.unmount();
    expect(mergeDraft(input.key)).toBeDefined();
    render(<MergeEditor input={input} />);
    await screen.findByRole("region", { name: "Result" });
    await waitFor(() => expect(result().state.doc.toString()).toBe(edited));
    expect(screen.getByText("All conflicts resolved")).toBeInTheDocument();
    act(() => {
      undo(result());
    });
    expect(result().state.doc.toString()).toBe(versions.ours);
    act(() => {
      undo(result());
    });
    expect(result().state.doc.toString()).toBe(versions.base);
    expect(mergeDraft(input.key)).toBeUndefined();
  });

  it("keeps an unmounted draft read-only for Apply after the conflict changes", async () => {
    setConflictedRepo();
    const input = mergeInput(FILE_PATH);
    const tab = render(<MergeEditor input={input} />);
    await screen.findByText("No changes, 1 conflict");
    fireEvent.click(document.querySelector(".cm-merge-accept")!, { metaKey: true });
    await screen.findByText("All conflicts resolved");
    tab.unmount();
    vi.mocked(commands.vcsConflictVersions).mockResolvedValue({ status: "ok", data: { ...versions, ours: "changed" } });
    render(<MergeEditor input={input} />);
    await screen.findByText("Merge conflicts changed on disk.");
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(mergeDraft(input.key)?.result.doc.toString()).toBe(versions.ours);
  });

  it("closes the merge editor tab when the conflict is resolved and committed externally", async () => {
    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });

    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key));
  });

  it("closes the merge editor tab when the conflict is resolved and staged externally", async () => {
    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    act(() => {
      applyStatus([modified(FILE_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
    });

    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key));
  });

  it("closes a binary merge editor tab when the conflict is resolved externally", async () => {
    vi.spyOn(commands, "vcsConflictVersions").mockResolvedValue({
      status: "ok",
      data: { ...versions, binary: true, base: null, ours: null, theirs: null },
    });
    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("Binary file. Choose which version to keep.");

    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });

    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key));
  });

  it("preserves unsaved result edits, warns, and disables stale merge actions when resolved externally", async () => {
    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    // Make an edit in the Result pane by resolving the conflict via both gutter controls.
    const accept = document.querySelector(".cm-merge-accept") as HTMLElement | null;
    expect(accept).not.toBeNull();
    fireEvent.click(accept!, { metaKey: true });
    await screen.findByText("All conflicts resolved");

    // External tool resolves and commits the merge.
    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });

    await screen.findByText("This file no longer has merge conflicts.");
    expect(screen.getByText("No merge conflicts")).toBeInTheDocument();
    expect(closeInput).not.toHaveBeenCalled();
    expect(screen.queryByText("All changes have been processed.")).toBeNull();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Accept Yours" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Accept Theirs" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload from Disk" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Open File" }));
    expect(openFile).toHaveBeenCalledWith(FILE_PATH, { focus: true });

    // Temporary repository unavailability does not clear the stale warning.
    act(() => {
      useVcs.setState({ roots: [], unavailableRoots: ["/repo"] });
    });
    expect(screen.getByText("This file no longer has merge conflicts.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();

    // If the same conflict reopens (e.g. Revert Resolved), re-reading confirms it and clears the warning.
    act(() => {
      useVcs.setState({ roots: ["/repo"], unavailableRoots: [], operations: { "/repo": "merge" } });
      applyStatus([conflicted(FILE_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
    });
    await waitFor(() => expect(screen.queryByText("This file no longer has merge conflicts.")).toBeNull());
    expect(commands.vcsConflictVersions).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();

    // Resolve externally again and use "Discard and Close".
    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });
    await screen.findByText("This file no longer has merge conflicts.");
    fireEvent.click(screen.getByRole("button", { name: "Discard and Close" }));
    expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key);
  });

  it("prompts reload when a dirty merge tab becomes conflicted with different versions", async () => {
    const newVersions: MergeVersions = {
      ...versions,
      ours: "line1\nnew-ours\nline3\n",
      theirs: "line1\nnew-theirs\nline3\n",
      sides: { ...versions.sides, commit: "cafebabe" },
    };
    const spy = vi.spyOn(commands, "vcsConflictVersions");
    spy.mockResolvedValueOnce({ status: "ok", data: versions });

    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    const accept = document.querySelector(".cm-merge-accept") as HTMLElement | null;
    expect(accept).not.toBeNull();
    fireEvent.click(accept!, { metaKey: true });
    await screen.findByText("All conflicts resolved");

    // External tool resolves and commits the first merge.
    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });
    await screen.findByText("This file no longer has merge conflicts.");

    // A later merge conflicts on the same file with different versions.
    spy.mockResolvedValue({ status: "ok", data: newVersions });
    act(() => {
      useVcs.setState({ operations: { "/repo": "merge" } });
      applyStatus([conflicted(FILE_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
    });

    await screen.findByText("Merge conflicts changed on disk.");
    expect(screen.getByText("Conflicts changed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Accept Yours" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Accept Theirs" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload from Disk" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Discard and Reload" })).toBeEnabled();
    expect(document.body.textContent).not.toContain("new-ours");

    // If that conflict resolves again before reloading, revert to the resolved warning.
    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });
    await screen.findByText("This file no longer has merge conflicts.");
    expect(screen.getByRole("button", { name: "Reload from Disk" })).toBeDisabled();

    // Re-conflict with the new versions again, then reload explicitly.
    act(() => {
      useVcs.setState({ operations: { "/repo": "merge" } });
      applyStatus([conflicted(FILE_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
    });
    await screen.findByText("Merge conflicts changed on disk.");

    fireEvent.click(screen.getByRole("button", { name: "Discard and Reload" }));
    await waitFor(() => expect(screen.queryByText("Merge conflicts changed on disk.")).toBeNull());
    await screen.findByText("No changes, 1 conflict");
    expect(document.body.textContent).toContain("new-ours");
    expect(document.body.textContent).toContain("new-theirs");
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
  });

  it("keeps merge actions disabled if version recheck fails and reloads into a binary conflict when requested", async () => {
    const spy = vi.spyOn(commands, "vcsConflictVersions");
    spy.mockResolvedValueOnce({ status: "ok", data: versions });

    setConflictedRepo();
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    const accept = document.querySelector(".cm-merge-accept") as HTMLElement | null;
    fireEvent.click(accept!, { metaKey: true });
    await screen.findByText("All conflicts resolved");

    act(() => {
      useVcs.setState({ operations: {} });
      applyStatus([], { head: "fix/permission-system", operation: null } as never, "/repo");
    });
    await screen.findByText("This file no longer has merge conflicts.");

    // Recheck fails when the file re-conflicts: stay guarded and let the user reload.
    spy.mockResolvedValueOnce({
      status: "error",
      error: { code: "vcs_failed", message: "index locked" },
    } as never);
    act(() => {
      useVcs.setState({ operations: { "/repo": "merge" } });
      applyStatus([conflicted(FILE_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
    });

    await screen.findByText("Merge conflicts changed on disk.");
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();

    // Reloading switches cleanly to a binary conflict if the file became binary.
    spy.mockResolvedValueOnce({
      status: "ok",
      data: { ...versions, binary: true, base: null, ours: null, theirs: null },
    });
    fireEvent.click(screen.getByRole("button", { name: "Discard and Reload" }));
    await screen.findByText("Binary file. Choose which version to keep.");
  });

  it("closes cleanly instead of showing three empty panes when vcsConflictVersions has no conflict stages", async () => {
    vi.spyOn(commands, "vcsConflictVersions").mockResolvedValue({
      status: "ok",
      data: { ...versions, binary: false, base: null, ours: null, theirs: null },
    });
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);

    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key));
    expect(screen.getByText("requests.go has no merge conflicts.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("does not close while another file resolves, before status loads, or when the repository is unavailable", async () => {
    // Before VCS loads (like standalone e2e harnesses): stays open.
    const { unmount } = render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");
    expect(closeInput).not.toHaveBeenCalled();
    unmount();

    // Two conflicted files; resolving only the other file keeps this merge tab open.
    setConflictedRepo([conflicted(FILE_PATH), conflicted(OTHER_PATH)]);
    render(<MergeEditor input={mergeInput(FILE_PATH)} />);
    await screen.findByText("No changes, 1 conflict");

    act(() => {
      applyStatus(
        [conflicted(FILE_PATH), modified(OTHER_PATH)],
        { head: "fix/permission-system", operation: "merge" } as never,
        "/repo",
      );
    });
    expect(closeInput).not.toHaveBeenCalled();

    // Repository becomes temporarily unavailable (removed from roots): does not falsely close.
    act(() => {
      useVcs.setState({ roots: [], unavailableRoots: ["/repo"] });
      applyStatus([], null, null);
    });
    expect(closeInput).not.toHaveBeenCalled();
  });

  it("installMergeTabSync closes background merge tabs while deferring mounted and still-conflicted tabs", async () => {
    const fileTab: OpenEditorTab = {
      input: { kind: "file", key: `file:${FILE_PATH}`, path: FILE_PATH },
      title: "requests.go",
      icon: "file",
      lastActive: 3,
    };
    const otherMergeTab: OpenEditorTab = {
      input: mergeInput(OTHER_PATH),
      title: "Merge: other.go",
      icon: "branch",
      lastActive: 2,
    };
    const mountedTab: OpenEditorTab = {
      input: mergeInput("/repo/mounted.go"),
      title: "Merge: mounted.go",
      icon: "branch",
      lastActive: 4,
    };
    tabs = [tabs[0]!, otherMergeTab, mountedTab, fileTab];

    setConflictedRepo([conflicted(FILE_PATH), conflicted(OTHER_PATH), conflicted("/repo/mounted.go")]);
    const untrack = trackMountedMergeEditor(mountedTab.input.key);
    const dispose = installMergeTabSync();
    try {
      expect(closeInput).not.toHaveBeenCalled();

      // Resolve requests.go and mounted.go, leaving other.go conflicted.
      act(() => {
        applyStatus([conflicted(OTHER_PATH)], { head: "fix/permission-system", operation: "merge" } as never, "/repo");
      });

      await waitFor(() => expect(closeInput).toHaveBeenCalledTimes(1));
      expect(closeInput).toHaveBeenCalledWith(mergeInput(FILE_PATH).key);
      expect(closeInput).not.toHaveBeenCalledWith(otherMergeTab.input.key);
      expect(closeInput).not.toHaveBeenCalledWith(mountedTab.input.key);
      expect(closeInput).not.toHaveBeenCalledWith(fileTab.input.key);
    } finally {
      dispose();
      untrack();
    }
  });

  it("conflictStateInVcs and isConflictResolvedInVcs handle trailing slashes and unloaded state", () => {
    expect(
      conflictStateInVcs(
        { available: false, statusLoaded: true, roots: ["/repo"], byPath: new Map() },
        "/repo/requests.go",
      ),
    ).toBe("unknown");
    expect(
      conflictStateInVcs(
        { available: true, statusLoaded: false, roots: ["/repo"], byPath: new Map() },
        "/repo/requests.go",
      ),
    ).toBe("unknown");
    expect(
      conflictStateInVcs(
        {
          available: true,
          statusLoaded: true,
          roots: ["/repo"],
          byPath: new Map([[FILE_PATH, conflicted(FILE_PATH)]]),
        },
        "/repo/requests.go/",
      ),
    ).toBe("conflicted");
    expect(
      isConflictResolvedInVcs(
        { available: true, statusLoaded: true, roots: ["/repo"], byPath: new Map() },
        "/repo/requests.go/",
      ),
    ).toBe(true);
  });
});
