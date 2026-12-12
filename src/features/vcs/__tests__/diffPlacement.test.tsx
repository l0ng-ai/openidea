import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Settings } from "@/bindings";
import { registerAction } from "@/platform/actions";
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

function register(id: string, title: string, run: () => void = () => {}) {
  cleanups.push(registerAction({ id, title, run }));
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
  it("shows both options in the DiffEditor gear menu with the active default checked", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    render(
      <>
        <DiffEditor input={diffInput(diffData)} />
        <ContextMenuHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const inTab = await screen.findByRole("menuitemcheckbox", { name: "Show Diff in Editor Tab" });
    const inWindow = screen.getByRole("menuitemcheckbox", { name: "Show Diff in Separate Window" });
    expect(inTab).toHaveAttribute("aria-checked", "true");
    expect(inWindow).toHaveAttribute("aria-checked", "false");
  });

  it("persists Separate Window globally, turns off all-in-one diff, opens the window and closes the tab", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    setAllInOneDiff(true);
    const onClose = vi.fn();
    render(
      <>
        <DiffEditor input={diffInput(diffData)} onClose={onClose} />
        <ContextMenuHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Show Diff in Separate Window" }));

    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "false");
    expect(allInOneDiff()).toBe(false);
    expect(mocks.showDiffWindow.mock.calls[0]![0]).toMatchObject({ path: "/p/a.ts" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the editor tab open when opening the separate window fails", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    mocks.showDiffWindow.mockResolvedValueOnce(false);
    const onClose = vi.fn();
    const items = diffPlacementMenuItems({ data: diffData, onClose });
    const separate = items.find((i) => "id" in i && i.id === "diffInSeparateWindow") as { run: () => void };

    separate.run();
    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("clears a project-layer override when writing the global setting does not take effect", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    mocks.settingsSet
      .mockResolvedValueOnce({ status: "ok", data: { vcs: { diffAsEditorTab: true } } })
      .mockResolvedValueOnce({ status: "ok", data: { vcs: { diffAsEditorTab: false } } });

    const items = diffPlacementMenuItems({ data: diffData });
    const separate = items.find((i) => "id" in i && i.id === "diffInSeparateWindow") as { run: () => void };
    separate.run();

    await waitFor(() => expect(mocks.settingsSet).toHaveBeenCalledTimes(2));
    expect(mocks.settingsSet).toHaveBeenNthCalledWith(1, "global", "vcs.diffAsEditorTab", "false");
    expect(mocks.settingsSet).toHaveBeenNthCalledWith(2, "project", "vcs.diffAsEditorTab", "null");
  });

  it("aborts moving to a separate window when flushing staged edits fails", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    const onClose = vi.fn();
    const items = diffPlacementMenuItems({
      data: diffData,
      beforeOpenWindow: () => Promise.reject(new Error("staged conflict")),
      onClose,
    });
    const separate = items.find((i) => "id" in i && i.id === "diffInSeparateWindow") as { run: () => void };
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
    register("vcs.showDiffInEditorTab", "Show Diff in Editor Tab", toEditor);

    const items = diffPlacementMenuItems({ data: diffData });
    const inTab = items.find((i) => "id" in i && i.id === "diffInEditorTab") as { checked: boolean; run: () => void };
    const inWindow = items.find((i) => "id" in i && i.id === "diffInSeparateWindow") as { checked: boolean };
    expect(inTab.checked).toBe(false);
    expect(inWindow.checked).toBe(true);

    inTab.run();
    await waitFor(() => expect(toEditor).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "true");
  });

  it("keeps the current separate window in place when making Separate Window the default from inside it", async () => {
    mocks.aux = { kind: "diff", parent: "main" };
    setSettings({ diffAsEditorTab: true });
    register("vcs.showDiffInEditorTab", "Show Diff in Editor Tab");

    const items = diffPlacementMenuItems({ data: diffData });
    const inWindow = items.find((i) => "id" in i && i.id === "diffInSeparateWindow") as { run: () => void };
    inWindow.run();

    await waitFor(() => expect(mocks.settingsSet).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledWith("global", "vcs.diffAsEditorTab", "false");
    expect(mocks.showDiffWindow).not.toHaveBeenCalled();
  });

  it("omits placement options for embedded diffs, line-range diffs and the modal commit interface", () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    expect(diffPlacementMenuItems({ data: { ...diffData, embedded: true } })).toEqual([]);
    expect(
      diffPlacementMenuItems({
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
    expect(diffPlacementMenuItems({ data: diffData })).toEqual([]);
  });

  it("exposes the same placement menu from the StagingDiff gear button", async () => {
    register("vcs.showDiffInNewWindow", "Show Diff in New Window");
    const onClose = vi.fn();
    render(
      <>
        <StagingDiff input={diffInput(stagingData)} onClose={onClose} />
        <ContextMenuHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Show Diff in Separate Window" }));

    await waitFor(() => expect(mocks.showDiffWindow).toHaveBeenCalledOnce());
    expect(mocks.settingsSet).toHaveBeenCalledExactlyOnceWith("global", "vcs.diffAsEditorTab", "false");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
