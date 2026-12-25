import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  show: vi.fn(),
  read: vi.fn(),
  notify: vi.fn(),
  pick: vi.fn(),
  remote: vi.fn(),
  prompt: vi.fn(),
  openDiff: vi.fn(),
}));
vi.mock("../directoryCompareKind", async (original) => ({
  ...(await original<typeof import("../directoryCompareKind")>()),
  showDirectoryComparison: mocks.show,
}));
vi.mock("../dialogs", () => ({ promptText: mocks.prompt }));
vi.mock("../diffInput", () => ({ openDiff: mocks.openDiff, openVcsDiff: mocks.openDiff }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.pick }));
vi.mock("@/platform/remote", () => ({ isRemoteWindow: mocks.remote }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { fsEntryKind: mocks.read },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));
import { getAction, isActionEnabled } from "@/platform/actions";
import { provideProjectViewSelection } from "@/workbench/contributions";
import { registerCompareActions } from "../compare";
import { setFocusedDirectoryCompare, type DirectoryCompareController } from "../directoryCompareKind";

let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  dispose = registerCompareActions();
  mocks.remote.mockReturnValue(false);
  mocks.read.mockImplementation((path: string) =>
    Promise.resolve({ status: "ok", data: path.endsWith(".txt") ? "file" : "dir" }),
  );
});
afterEach(() => dispose());

describe("directory compare actions", () => {
  it("has a stable searchable action and resolves the selection for Find Action", async () => {
    const unselect = provideProjectViewSelection(() => ["/p/left", "/p/right"]);
    try {
      const action = getAction("diff.compareDirectories")!;
      expect(action.title).toBe("Compare Directories");
      expect(action.hidden).not.toBe(true);
      expect(isActionEnabled(action, { projectOpen: true })).toBe(true);
      await action.run({ ctx: { projectOpen: true } });
      expect(mocks.show).toHaveBeenCalledWith("/p/left", "/p/right");
      await action.run({ ctx: { projectOpen: true }, arg: { paths: ["/x/left", "/x/right"] } });
      expect(mocks.show).toHaveBeenLastCalledWith("/x/left", "/x/right");
    } finally {
      unselect();
    }
  });

  it("rejects mixed selections and does not start a directory comparison", async () => {
    await getAction("diff.compareDirectories")!.run({ ctx: {}, arg: ["/p/left", "/p/file.txt"] });
    expect(mocks.show).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Select two directories to compare" }));
  });

  it("compares the two files selected in the Project view from Find Action", async () => {
    const unselect = provideProjectViewSelection(() => ["/p/a.txt", "/p/b.txt"]);
    try {
      await getAction("diff.compareFiles")!.run({ ctx: { projectOpen: true } });
      expect(mocks.openDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/b.txt" }));
      expect(mocks.notify).not.toHaveBeenCalled();
    } finally {
      unselect();
    }
  });

  it("compares three selected files against the middle one as their base", async () => {
    await getAction("diff.compareFiles")!.run({
      ctx: { projectOpen: true },
      arg: ["/p/a.txt", "/p/base.txt", "/p/b.txt"],
    });
    expect(mocks.openDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/p/b.txt",
        left: expect.objectContaining({ path: "/p/a.txt" }),
        middle: expect.objectContaining({ path: "/p/base.txt" }),
      }),
    );
  });

  it("does not compare a selected directory as a file", async () => {
    const unselect = provideProjectViewSelection(() => ["/p/left", "/p/b.txt"]);
    try {
      await getAction("diff.compareFiles")!.run({ ctx: { projectOpen: true } });
      expect(mocks.openDiff).not.toHaveBeenCalled();
      expect(mocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Select two or three files to compare" }),
      );
    } finally {
      unselect();
    }
  });

  it("uses the native folder picker for Compare With on a local directory", async () => {
    mocks.pick.mockResolvedValue("/p/right");
    await getAction("diff.compareWith")!.run({ ctx: {}, arg: { path: "/p/left", directory: true } });
    expect(mocks.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(mocks.show).toHaveBeenCalledWith("/p/left", "/p/right");
    expect(mocks.openDiff).not.toHaveBeenCalled();
  });

  it("uses remote paths and validates the selected directory via the routed filesystem", async () => {
    mocks.remote.mockReturnValue(true);
    mocks.prompt.mockResolvedValue({ value: "/remote/right" });
    const unselect = provideProjectViewSelection(() => ["/remote/left"]);
    try {
      await getAction("diff.compareWith")!.run({ ctx: {} });
      expect(mocks.prompt).toHaveBeenCalledWith(
        expect.objectContaining({ label: "Directory path", initial: "/remote/left" }),
      );
      expect(mocks.pick).not.toHaveBeenCalled();
      expect(mocks.read).toHaveBeenCalledWith("/remote/right");
      expect(mocks.show).toHaveBeenCalledWith("/remote/left", "/remote/right");
    } finally {
      unselect();
    }
  });

  it("leaves file Compare With on the existing diff flow", async () => {
    mocks.pick.mockResolvedValue("/p/b.txt");
    await getAction("diff.compareWith")!.run({ ctx: {}, arg: "/p/a.txt" });
    expect(mocks.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: false }));
    expect(mocks.openDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/b.txt" }));
    expect(mocks.show).not.toHaveBeenCalled();
  });

  it("compares two archives (or an archive and a folder) as folders", async () => {
    mocks.read.mockImplementation((path: string) =>
      Promise.resolve({ status: "ok", data: /\.(jar|zip)$/.test(path) ? "file" : "dir" }),
    );
    await getAction("diff.compareDirectories")!.run({ ctx: {}, arg: ["/p/old.jar", "/p/new.zip"] });
    expect(mocks.show).toHaveBeenLastCalledWith("/p/old.jar", "/p/new.zip");
    await getAction("diff.compareDirectories")!.run({ ctx: {}, arg: ["/p/old.jar!/META-INF", "/p/folder"] });
    expect(mocks.show).toHaveBeenLastCalledWith("/p/old.jar!/META-INF", "/p/folder");
    expect(mocks.read).toHaveBeenCalledWith("/p/old.jar");
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("routes the Compare Directories actions and shared diff actions to the focused comparison", async () => {
    const controller = {
      showDiff: vi.fn(),
      canShowDiff: () => true,
      swapSides: vi.fn(),
      jumpToSource: vi.fn(),
      canJumpToSource: () => true,
      compareNewFiles: vi.fn(),
      canCompareNewFiles: () => false,
      synchronize: vi.fn(),
      canSynchronize: (scope: string) => scope === "all",
      setOperation: vi.fn(),
      canSetOperation: (setter: string) => setter === "mirrorToRight",
      undoOperation: vi.fn(),
      canUndoOperation: () => true,
    } satisfies DirectoryCompareController;
    setFocusedDirectoryCompare(controller);
    try {
      const ctx = { directoryCompareFocus: true, directoryCompareTableFocus: true };
      await getAction("diff.swapSides")!.run({ ctx });
      await getAction("diff.jumpToSource")!.run({ ctx });
      expect(controller.swapSides).toHaveBeenCalled();
      expect(controller.jumpToSource).toHaveBeenCalled();
      expect(isActionEnabled(getAction("diff.dirs.synchronizeAll")!, ctx)).toBe(true);
      expect(isActionEnabled(getAction("diff.dirs.synchronizeSelected")!, ctx)).toBe(false);
      expect(isActionEnabled(getAction("diff.dirs.compareNewFiles")!, ctx)).toBe(false);
      expect(isActionEnabled(getAction("diff.dirs.setMirrorToRight")!, ctx)).toBe(true);
      expect(isActionEnabled(getAction("diff.dirs.setDelete")!, ctx)).toBe(false);
      expect(isActionEnabled(getAction("diff.dirs.synchronizeAll")!, {})).toBe(false);
      await getAction("diff.dirs.synchronizeAll")!.run({ ctx });
      expect(controller.synchronize).toHaveBeenCalledWith("all");
      await getAction("diff.dirs.setMirrorToRight")!.run({ ctx });
      expect(controller.setOperation).toHaveBeenCalledWith("mirrorToRight");
      await getAction("diff.dirs.undoOperation")!.run({ ctx });
      expect(controller.undoOperation).toHaveBeenCalled();
      await getAction("diff.dirs.showDiff")!.run({ ctx });
      expect(controller.showDiff).toHaveBeenCalled();
    } finally {
      setFocusedDirectoryCompare(null);
    }
  });
});
