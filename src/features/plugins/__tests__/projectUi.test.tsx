import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { provideRevisionComparisonService } from "@/workbench/gitActions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";

const { nativeOpen, nativeSave } = vi.hoisted(() => ({ nativeOpen: vi.fn(), nativeSave: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: nativeOpen, save: nativeSave }));
vi.mock("@/platform/ipc", async (original) => ({ ...(await original<object>()), isTauri: () => true }));
const answerPrompt = vi.fn().mockResolvedValue(undefined);
let notes: Parameters<NotificationService["notify"]>[0][];
let dispose: (() => void) | undefined;
const originalProject = useProject.getState().project;
beforeEach(() => {
  vi.clearAllMocks();
  dispose = undefined;
  notes = [];
  provideNotificationService({ notify: (note) => void notes.push(note) });
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerPrompt });
});
afterEach(() => {
  dispose?.();
  useProject.setState({ project: originalProject });
});
const ask = (id: string) =>
  handleRuntimeEvent({
    type: "promptRequested",
    pluginId: "p",
    promptId: id,
    prompt: { kind: "pickDirectory", title: "Clone target", initial: "C:/work" },
  });

describe("project UI requests", () => {
  it.each([false, true])("chooses a file on the calling host (save=%s)", async (save) => {
    const picker = save ? nativeSave : nativeOpen;
    picker.mockResolvedValueOnce("C:\\work\\data.parquet").mockResolvedValueOnce(null);
    const filters = [{ name: "Data", extensions: ["parquet", "csv"] }];
    const request = (id: string) =>
      handleRuntimeEvent({
        type: "promptRequested",
        pluginId: "p",
        promptId: id,
        prompt: { kind: "pickFile", title: "Choose data", save, name: "result.parquet", filters },
      });
    request("chosen");
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("chosen", ["C:/work/data.parquet"]));
    expect(picker).toHaveBeenCalledWith(
      save
        ? { title: "Choose data", filters, defaultPath: "result.parquet" }
        : { title: "Choose data", filters, directory: false, multiple: false, defaultPath: undefined },
    );
    request("dismissed");
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("dismissed", null));
  });

  it("returns an absolute directory as an IPC path using the supplied title and initial path", async () => {
    nativeOpen.mockResolvedValue("C:\\work\\repo");
    ask("directory");
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("directory", ["C:/work/repo"]));
    expect(nativeOpen).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: "Clone target",
      defaultPath: "C:/work",
    });
  });
  it("reports cancellation and picker errors without leaving the plugin waiting", async () => {
    nativeOpen.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("picker unavailable"));
    ask("cancel");
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("cancel", null));
    ask("failed");
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("failed", null));
    expect(notes).toMatchObject([
      { level: "error", title: "Cannot choose a directory", body: "Error: picker unavailable" },
    ]);
  });
  it("ignores a native result after the host closes its prompt", async () => {
    let finish!: (path: string) => void;
    nativeOpen.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    ask("late");
    await waitFor(() => expect(nativeOpen).toHaveBeenCalled());
    handleRuntimeEvent({ type: "promptClosed", promptId: "late" });
    finish("C:/work/late");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answerPrompt).not.toHaveBeenCalled();
  });
  it("routes project opens through the normal window action", async () => {
    const run = vi.fn();
    dispose = registerAction({ id: "file.openProjectPath", title: "Open Project Path", run });
    for (const newWindow of [false, true]) {
      handleRuntimeEvent({ type: "openProject", pluginId: "p", path: "/work/repo", newWindow });
      await waitFor(() =>
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: { path: "/work/repo", newWindow } })),
      );
    }
  });
});

it("acknowledges database connection only after the normal project action succeeds", async () => {
  const run = vi.fn().mockResolvedValue(undefined);
  dispose = registerAction({ id: "db.pluginConnect", title: "Connect Plugin Data Source", run });
  const answerCommand = vi.fn().mockResolvedValue(true);
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerCommand });
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "db",
    request: { kind: "databaseConnect", id: "owned" },
  });
  await waitFor(() => expect(answerCommand).toHaveBeenCalledWith("db", { kind: "value", value: null }));
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: "owned" }));
  run.mockRejectedValueOnce(new Error("offline"));
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "failed",
    request: { kind: "databaseConnect", id: "owned" },
  });
  await waitFor(() =>
    expect(answerCommand).toHaveBeenCalledWith("failed", { kind: "failed", value: "Error: offline" }),
  );
});

it.each(["window", "editor", "sidebar"] as const)("answers after a %s comparison opens", async (location) => {
  const project = "/work";
  useProject.setState({ project: location === "window" ? null : ({ root: project } as never) });
  let finish!: () => void;
  const open = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  dispose = provideRevisionComparisonService(open);
  const answerCommand = vi.fn().mockResolvedValue(true);
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerCommand });
  const comparison = {
    repository: "/work/repo",
    left: "1".repeat(40),
    right: "2".repeat(40),
    leftLabel: "Merge base",
    rightLabel: null,
  };
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "compare",
    request: { kind: "revisionComparison", comparison, location, project },
  });
  await waitFor(() => expect(open).toHaveBeenCalledWith(comparison, location));
  expect(answerCommand).not.toHaveBeenCalled();
  finish();
  await waitFor(() => expect(answerCommand).toHaveBeenCalledWith("compare", { kind: "value", value: null }));

  open.mockRejectedValueOnce(new Error("repository closed"));
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "failed-compare",
    request: { kind: "revisionComparison", comparison, location, project },
  });
  await waitFor(() =>
    expect(answerCommand).toHaveBeenCalledWith("failed-compare", {
      kind: "failed",
      value: "Error: repository closed",
    }),
  );
});

const sharedComparison = {
  repository: "/work/shared",
  left: "1".repeat(40),
  right: "2".repeat(40),
  leftLabel: null,
  rightLabel: null,
};

it.each(["editor", "sidebar"] as const)("rejects a %s comparison from a different project", async (location) => {
  useProject.setState({ project: { root: "/work/second" } as never });
  const open = vi.fn().mockResolvedValue(undefined);
  dispose = provideRevisionComparisonService(open);
  const answerCommand = vi.fn().mockResolvedValue(undefined);
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerCommand });
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "late-comparison",
    request: {
      kind: "revisionComparison",
      location,
      project: "/work/first",
      comparison: sharedComparison,
    },
  });
  await waitFor(() =>
    expect(answerCommand).toHaveBeenCalledWith("late-comparison", { kind: "failed", value: expect.any(String) }),
  );
  expect(open).not.toHaveBeenCalled();
});

it("opens a legacy comparison request with no location or project in a window", async () => {
  useProject.setState({ project: { root: "/work" } as never });
  const open = vi.fn().mockResolvedValue(undefined);
  dispose = provideRevisionComparisonService(open);
  const answerCommand = vi.fn().mockResolvedValue(true);
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerCommand });
  handleRuntimeEvent({
    type: "windowRequest",
    pluginId: "p",
    requestId: "legacy-comparison",
    request: { kind: "revisionComparison", comparison: sharedComparison } as never,
  });
  await waitFor(() => expect(answerCommand).toHaveBeenCalledWith("legacy-comparison", { kind: "value", value: null }));
  expect(open).toHaveBeenCalledExactlyOnceWith(sharedComparison, "window");
});

it("handles a closed window when trying to send a failed revision comparison answer", async () => {
  const project = "/work";
  useProject.setState({ project: { root: project } as never });
  dispose = provideRevisionComparisonService(vi.fn().mockRejectedValue(new Error("project closed")));
  const answerCommand = vi.fn().mockRejectedValue(new Error("project no longer trusted"));
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerCommand });
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    handleRuntimeEvent({
      type: "windowRequest",
      pluginId: "p",
      requestId: "close-during-comparison",
      request: {
        kind: "revisionComparison",
        location: "editor",
        project,
        comparison: sharedComparison,
      },
    });
    await waitFor(() => expect(warned).toHaveBeenCalled());
    expect(answerCommand).toHaveBeenCalledExactlyOnceWith("close-during-comparison", {
      kind: "failed",
      value: "Error: project closed",
    });
  } finally {
    warned.mockRestore();
  }
});
