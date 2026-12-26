import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import * as ipc from "@/platform/ipc";
import { useProject } from "@/platform/project";
import * as services from "@/workbench/contributions";
import { registerShellActions } from "@/workbench/shellActions";
import { installCloseGuard, type CloseDeps } from "../closeGuard";

const native = vi.hoisted(() => ({
  close: undefined as ((event: { preventDefault: () => void }) => Promise<void>) | undefined,
  closed: false,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: async () => [],
  getCurrentWindow: () => ({
    label: "main",
    listen: async () => () => {},
    onCloseRequested: async (callback: typeof native.close) => {
      native.close = callback;
      return () => {};
    },
    // A close request runs the close guard; the window closes unless it prevents that.
    close: async () => {
      let prevented = false;
      await native.close!({ preventDefault: () => (prevented = true) });
      native.closed = !prevented;
    },
    unminimize: async () => {},
    show: async () => {},
    setFocus: async () => {},
  }),
}));

const initialProject = useProject.getState();
const dispose: (() => void)[] = [];
let deps: CloseDeps;
let dirty: number[] = [];

const closeProjectAction = () => executeAction("file.closeProject");

function context(windows: number) {
  vi.spyOn(ipc.commands, "windowCloseContext").mockResolvedValue({
    quitting: false,
    windows,
    hasDocumentWindows: false,
    batch: false,
  });
}

beforeEach(async () => {
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  vi.spyOn(ipc, "onIdeEvent").mockReturnValue(() => {});
  vi.spyOn(ipc.commands, "windowBeginPrompt").mockResolvedValue(true);
  vi.spyOn(ipc.commands, "windowEndPrompt").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "windowReadyToClose").mockResolvedValue(true);
  vi.spyOn(ipc.commands, "windowGroupCancelClose").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "windowGroupKeepUntilClose").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "closeProject").mockResolvedValue(undefined);
  vi.spyOn(services, "maybeEditorService").mockReturnValue({
    forgetSavedTabs: vi.fn(),
    keepSavedTabs: vi.fn(),
    flushSession: vi.fn(),
    dirtyDocumentIds: () => dirty,
    cancelClose: vi.fn(),
  } as never);
  deps = {
    ask: vi.fn(async () => ({ button: "cancel", checked: false })),
    saveAll: vi.fn(async () => {}),
    disableConfirmExit: vi.fn(async () => {}),
    disableConfirmTerminate: vi.fn(async () => {}),
    runningProcesses: vi.fn(async () => []),
    onSaveFailed: vi.fn(),
  };
  useProject.setState({ project: { root: "/project", name: "project" }, lightEdit: false, settings: {} } as never);
  setContext("projectOpen", true);
  dispose.push(installCloseGuard(deps), registerShellActions(), () => clearContext("projectOpen"));
  await vi.waitFor(() => expect(native.close).toBeDefined());
});

afterEach(() => {
  dispose.splice(0).forEach((f) => f());
  native.close = undefined;
  native.closed = false;
  dirty = [];
  useProject.setState(initialProject, true);
  vi.restoreAllMocks();
});

it("closes the project, then this window, when another project window is open", async () => {
  context(2);
  await closeProjectAction();
  expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
  expect(native.closed).toBe(true);
  // It stays a tab of its group until then: a full-screen one must not move to a Space of its own first.
  expect(ipc.commands.windowGroupKeepUntilClose).toHaveBeenCalledBefore(vi.mocked(ipc.commands.closeProject));
  // The window has no project left, so closing it asks nothing more.
  expect(deps.ask).not.toHaveBeenCalled();
});

it("shows Welcome when this is the only window", async () => {
  context(1);
  await closeProjectAction();
  expect(native.closed).toBe(false);
  expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
  expect(ipc.commands.windowGroupKeepUntilClose).not.toHaveBeenCalled();
});

it("leaves its tab group as usual again when closing the project fails", async () => {
  context(2);
  vi.mocked(ipc.commands.closeProject).mockRejectedValueOnce(new Error("busy"));
  await closeProjectAction();
  expect(ipc.commands.windowGroupCancelClose).toHaveBeenCalledOnce();
  expect(native.closed).toBe(false);
});

it.each([1, 2])("keeps the project open when the unsaved-changes prompt is cancelled (%i windows)", async (windows) => {
  context(windows);
  dirty = [7];
  await closeProjectAction();
  expect(deps.ask).toHaveBeenCalled();
  expect(native.closed).toBe(false);
  expect(ipc.commands.closeProject).not.toHaveBeenCalled();
  expect(useProject.getState().project?.root).toBe("/project");
});

it("ignores a phone close for a project this window no longer shows", async () => {
  await executeAction("file.closeProject", "/other");
  expect(deps.saveAll).not.toHaveBeenCalled();
  expect(ipc.commands.closeProject).not.toHaveBeenCalled();
});

it("saves on a confirmed phone close and keeps the project open if saving fails", async () => {
  context(1);
  dirty = [7];
  const error = new Error("disk full");
  vi.mocked(deps.saveAll).mockRejectedValueOnce(error);
  await executeAction("file.closeProject", "/project");
  expect(deps.onSaveFailed).toHaveBeenCalledWith(error);
  expect(ipc.commands.closeProject).not.toHaveBeenCalled();
  vi.mocked(deps.saveAll).mockImplementationOnce(async () => {
    dirty = [];
  });
  await executeAction("file.closeProject", "/project");
  expect(deps.ask).not.toHaveBeenCalled();
  expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
});

it("still checks unsaved documents when a phone keeps the project open", async () => {
  dirty = [7];
  deps.projectShared = async () => true;
  await closeProjectAction();
  expect(deps.ask).toHaveBeenCalledOnce();
  expect(ipc.commands.closeProject).not.toHaveBeenCalled();
});
