import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _provideDocumentAttacher } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager, useDocMeta } from "@/editor/core/model/document";
import type { Settings } from "@/bindings";
import { registerVcsActions } from "../actions";
import { getContext, setContext } from "@/platform/context";
import { onActionExecuted, registerAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import { allInOneDiff, setAllInOneDiff } from "../allInOneDiff";
import { diffInput, type DiffData } from "../diffInput";

const mocks = vi.hoisted(() => ({
  aux: null as { kind: "diff" | "settings" | "comparison" | "editor" | "toolwindow"; parent: string } | null,
  tauri: true,
  settingsSet: vi.fn(),
  showDiffWindow: vi.fn(),
}));

vi.mock("@/platform/auxWindow", () => ({
  auxiliaryWindow: () => mocks.aux,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => mocks.tauri,
    commands: {
      ...real.commands,
      settingsSet: (...args: unknown[]) => mocks.settingsSet(...args),
      fsProbe: () => Promise.resolve({ status: "ok", data: { size: 3, binary: false, tooLarge: false } }),
      vcsFileAt: () => Promise.resolve({ status: "ok", data: "a\n" }),
      vcsStagedText: () => Promise.resolve({ status: "ok", data: { text: "a\n", version: "1", exists: true } }),
      fsReadText: () => Promise.resolve({ status: "ok", data: "b\n" }),
    },
  };
});

vi.mock("../DiffWindow", () => ({
  showDiffWindow: (...args: unknown[]) => mocks.showDiffWindow(...args),
}));

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile: vi.fn(), openInput: vi.fn() }),
}));

import { diffPlacementMenuItems } from "../diffPlacement";
import { DiffEditor } from "../DiffEditor";
import { StagingDiff } from "../StagingDiff";

const diffData: DiffData = {
  path: "/p/a.ts",
  left: { type: "rev", rev: "HEAD" },
  right: { type: "rev", rev: "abc123" },
};

const stagingData: DiffData = {
  path: "/p/a.ts",
  left: { type: "rev", rev: "HEAD" },
  middle: { type: "rev", rev: ":0" },
  right: { type: "rev", rev: "abc123" },
};

const cleanups: Array<() => void> = [];

function registerWindowAction() {
  const available = getContext().vcsAvailable;
  setContext("vcsAvailable", true);
  cleanups.push(() => setContext("vcsAvailable", available), registerVcsActions());
}

function setSettings(vcs?: Partial<{ diffAsEditorTab: boolean; commit: { nonModal?: boolean } }>) {
  useProject.setState({ settings: vcs ? ({ vcs } as Settings) : null });
}

beforeEach(() => {
  mocks.aux = null;
  mocks.tauri = true;
  mocks.showDiffWindow.mockReset().mockResolvedValue(true);
  mocks.settingsSet
    .mockReset()
    .mockImplementation((_scope: string, _key: string, json: string) =>
      Promise.resolve({ status: "ok", data: { vcs: { diffAsEditorTab: JSON.parse(json) } } }),
    );
  setSettings(undefined);
  setAllInOneDiff(false);
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  setSettings(undefined);
  setAllInOneDiff(false);
});

describe("Diff placement settings menu", () => {
  it("persists Separate Window globally, preserves all-in-one diff, opens the window and closes the tab", async () => {
    registerWindowAction();
    const executed = vi.fn();
    cleanups.push(onActionExecuted(executed));
    setAllInOneDiff(true);
    const onClose = vi.fn();
    render(
      <>
        <DiffEditor input={diffInput(diffData)} onClose={onClose} />
        <ContextMenuHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const move = await screen.findByRole("menuitem", { name: "Show Diff in Separate Window" });
    expect(move.querySelector("[data-menu-icon] svg")).not.toBeNull();
    expect(move.nextElementSibling?.nextElementSibling).toHaveTextContent("Show Whitespaces");
    expect(move.nextElementSibling).toHaveAttribute("role", "separator");
    expect(screen.queryByText("Show Diff in Editor Tab")).toBeNull();
    fireEvent.click(move);

    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "false");
    expect(allInOneDiff()).toBe(true);
    expect(executed.mock.calls.map(([id]) => id)).toContain("vcs.showDiffInNewWindow");
    expect(mocks.showDiffWindow.mock.calls[0]![0]).toBe(diffData);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hides the move when the existing window action is disabled", () => {
    registerWindowAction();
    setContext("vcsAvailable", false);
    expect(diffPlacementMenuItems({ data: diffData, onClose: vi.fn() })).toEqual([]);
  });

  it("keeps the editor tab open when opening the separate window fails", async () => {
    registerWindowAction();
    mocks.showDiffWindow.mockResolvedValueOnce(false);
    const onClose = vi.fn();
    const items = diffPlacementMenuItems({ data: diffData, onClose });
    const separate = items.find((i) => "id" in i && i.id === "vcs.showDiffInNewWindow") as { run: () => void };

    separate.run();
    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("updates a conflicting project-layer override when writing the global setting does not take effect", async () => {
    registerWindowAction();
    mocks.settingsSet
      .mockResolvedValueOnce({ status: "ok", data: { vcs: { diffAsEditorTab: true } } })
      .mockResolvedValueOnce({ status: "ok", data: { vcs: { diffAsEditorTab: false } } });

    const items = diffPlacementMenuItems({ data: diffData, onClose: vi.fn() });
    const separate = items.find((i) => "id" in i && i.id === "vcs.showDiffInNewWindow") as { run: () => void };
    separate.run();

    await waitFor(() => expect(mocks.settingsSet).toHaveBeenCalledTimes(2));
    expect(mocks.settingsSet).toHaveBeenNthCalledWith(1, "global", "vcs.diffAsEditorTab", "false");
    expect(mocks.settingsSet).toHaveBeenNthCalledWith(2, "project", "vcs.diffAsEditorTab", "false");
  });

  it("keeps the working copy open when the backend cannot confirm its edits", async () => {
    registerWindowAction();
    const onClose = vi.fn();
    const backend = createMemoryBackend({ [diffData.path]: "original" });
    const save = vi.spyOn(backend, "save");
    vi.spyOn(backend, "edit").mockRejectedValue(new Error("unreachable"));
    const snapshot = vi.spyOn(backend, "snapshot").mockRejectedValue(new Error("unreachable"));
    const manager = new DocumentManager(
      backend,
      { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() },
      () => {},
    );
    manager.start();
    _provideDocumentAttacher((path, options) => attachDocument(manager, path, options));
    cleanups.push(() => {
      manager.stop();
      _provideDocumentAttacher(null);
      useDocMeta.setState({}, true);
    });
    const input = diffInput({ ...diffData, right: { type: "worktree" } });
    render(
      <>
        <DiffEditor input={input} onClose={onClose} />
        <ContextMenuHost />
      </>,
    );
    const view = EditorView.findFromDOM(await screen.findByText("original"))!;
    act(() => view.dispatch({ changes: { from: 0, to: 8, insert: "draft" } }));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show Diff in Separate Window" }));
    await waitFor(() => expect(snapshot).toHaveBeenCalled());
    expect(view.state.doc.toString()).toBe("draft");
    expect(mocks.showDiffWindow).not.toHaveBeenCalled();
    expect(mocks.settingsSet).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("aborts moving to a separate window when flushing staged edits fails", async () => {
    registerWindowAction();
    const onClose = vi.fn();
    const items = diffPlacementMenuItems({
      data: diffData,
      beforeOpenWindow: () => Promise.reject(new Error("staged conflict")),
      onClose,
    });
    const separate = items.find((i) => "id" in i && i.id === "vcs.showDiffInNewWindow") as { run: () => void };
    separate.run();

    await Promise.resolve();
    expect(mocks.settingsSet).not.toHaveBeenCalled();
    expect(mocks.showDiffWindow).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("persists Editor Tab and moves the diff back when chosen inside a separate diff window", async () => {
    mocks.aux = { kind: "diff", parent: "main" };
    setSettings({ diffAsEditorTab: false });
    const toEditor = vi.fn();
    cleanups.push(registerAction({ id: "vcs.showDiffInEditorTab", title: "Show Diff in Editor Tab", run: toEditor }));

    const items = diffPlacementMenuItems({ data: diffData, onClose: vi.fn() });
    expect(items).toHaveLength(1);
    const inTab = items[0] as { label: string; run: () => void };
    expect(inTab.label).toBe("Show Diff in Editor Tab");
    inTab.run();
    await waitFor(() => expect(toEditor).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "true");
  });

  it("does not move a diff that the native window cannot reproduce", () => {
    registerWindowAction();
    setAllInOneDiff(true);
    const items = (data: DiffData) => diffPlacementMenuItems({ data, onClose: vi.fn() });
    expect(items({ ...diffData, chain: [diffData, diffData] })).toEqual([]);
    expect(items({ ...diffData, right: { type: "text", editable: true, label: "Blank", text: "" } })).toEqual([]);
    expect(items({ ...diffData, context: { kind: "github.pullRequest" } })).toEqual([]);
    mocks.tauri = false;
    expect(items(diffData)).toEqual([]);
  });

  it("omits placement options for embedded diffs, line-range diffs and the modal commit interface", () => {
    registerWindowAction();
    expect(diffPlacementMenuItems({ onClose: vi.fn(), data: { ...diffData, embedded: true } })).toEqual([]);
    expect(
      diffPlacementMenuItems({
        onClose: vi.fn(),
        data: {
          ...diffData,
          stagingRange: {
            indexVersion: "1",
            panes: [
              { start: 0, lines: 1, text: "a" },
              { start: 0, lines: 1, text: "a" },
              { start: 0, lines: 1, text: "b" },
            ],
          },
        },
      }),
    ).toEqual([]);
    setSettings({ commit: { nonModal: false } });
    expect(diffPlacementMenuItems({ data: diffData, onClose: vi.fn() })).toEqual([]);
  });

  it("exposes the same placement menu from the StagingDiff gear button", async () => {
    registerWindowAction();
    const onClose = vi.fn();
    render(
      <>
        <StagingDiff input={diffInput(stagingData)} onClose={onClose} />
        <ContextMenuHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const move = await screen.findByRole("menuitem", { name: "Show Diff in Separate Window" });
    expect(screen.queryByText("Show Diff in Editor Tab")).toBeNull();
    fireEvent.click(move);

    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "false");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
