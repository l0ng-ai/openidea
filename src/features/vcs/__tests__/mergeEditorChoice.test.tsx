import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { workflowSettings } from "@/platform/workflowSettings";
import { provideEditorService, registerMergeEditor, type EditorService } from "@/workbench/contributions";
import { mergeResolved, openMergeEditor } from "../conflictsUi";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const openInput = vi.fn(async () => {});
const chooseMergeEditor = (mergeEditor?: string) =>
  useProject.setState({ settings: (mergeEditor === undefined ? {} : { vcs: { mergeEditor } }) as Settings });

const conflicted = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
});

beforeEach(() => provideEditorService({ openInput } as unknown as EditorService));
afterEach(() => {
  provideEditorService(undefined);
  openInput.mockClear();
  useProject.setState({ settings: null });
  useVcs.setState({ roots: [], kinds: {}, status: [], root: null, repo: null });
});

describe("Resolve Conflicts' merge editor", () => {
  it("is the built-in one by default, even with a plugin's merge editor enabled", () => {
    chooseMergeEditor();
    expect(workflowSettings().vcs.mergeEditor).toBe("");
    const open = vi.fn();
    const dispose = registerMergeEditor({ id: "acme.merge", label: "Acme Merge", accepts: () => true, open });
    openMergeEditor("/p/a.ts");
    expect(open).not.toHaveBeenCalled();
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "merge", path: "/p/a.ts" }), {
      focus: true,
    });
    dispose();
  });

  it("runs the chosen plugin's merge editor with the conflicted file's path", () => {
    chooseMergeEditor("acme.merge");
    const open = vi.fn();
    const dispose = registerMergeEditor({ id: "acme.merge", label: "Acme Merge", accepts: () => true, open });
    openMergeEditor("/p/src/a.ts/");
    expect(open).toHaveBeenCalledWith("/p/src/a.ts");
    expect(openInput).not.toHaveBeenCalled();
    dispose();
  });

  it("falls back to the built-in one while the chosen plugin is disabled or uninstalled", () => {
    chooseMergeEditor("acme.merge");
    const open = vi.fn();
    registerMergeEditor({ id: "acme.merge", label: "Acme Merge", accepts: () => true, open })();
    openMergeEditor("/p/a.ts");
    expect(open).not.toHaveBeenCalled();
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "merge", path: "/p/a.ts" }), {
      focus: true,
    });
  });

  it("falls back to the built-in one for a file the plugin's `when` does not take", () => {
    chooseMergeEditor("acme.merge");
    const open = vi.fn();
    const dispose = registerMergeEditor({
      id: "acme.merge",
      label: "Acme Merge",
      accepts: (path) => !path.endsWith(".lock"),
      open,
    });
    openMergeEditor("/p/pnpm.lock");
    expect(open).not.toHaveBeenCalled();
    expect(openInput).toHaveBeenCalledTimes(1);
    dispose();
  });
});

describe("after a plugin's merge editor marked a file resolved", () => {
  it("ignores files of other projects", async () => {
    useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], kinds: { "/p": "git" }, status: [conflicted("/p/b.ts")] });
    render(<VcsDialogHost />);
    await act(() => mergeResolved("/elsewhere/a.ts"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("returns to the Conflicts dialog while the repository has other conflicts", async () => {
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      kinds: { "/p": "git" },
      status: [conflicted("/p/a.ts"), conflicted("/p/b.ts")],
    });
    render(<VcsDialogHost />);
    await act(() => mergeResolved("/p/a.ts"));
    expect(await screen.findByText("b.ts")).toBeInTheDocument();
  });
});
