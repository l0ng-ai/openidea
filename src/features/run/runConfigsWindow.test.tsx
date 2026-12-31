import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  tauri: true,
  remote: false,
  runSaveConfigs: vi.fn(async () => ({ status: "ok" as const, data: null })),
  runConfigs: vi.fn(async () => ({ status: "ok" as const, data: [] })),
  runTemplates: vi.fn(async () => ({ status: "ok" as const, data: [] })),
  runImportSources: vi.fn(async () => ({ status: "ok" as const, data: [] })),
  runWithoutDerived: vi.fn(async (configs: unknown) => ({ status: "ok" as const, data: configs })),
  runApplySettings: vi.fn(async (configs: unknown) => ({ status: "ok" as const, data: configs })),
  windowOpenRunConfigs: vi.fn(async () => ({ status: "ok" as const, data: null })),
  projectCurrent: vi.fn(async () => ({ root: "/test-run-configs-window", settings: {} })),
  buildModel: vi.fn(async () => ({ status: "ok" as const, data: null })),
  windowTakeLaunch: vi.fn(async () => null),
  runSelect: vi.fn(async () => ({ status: "ok" as const, data: null })),
  logFrontend: vi.fn(async () => undefined),
  emitTo: vi.fn(async () => {}),
  destroy: vi.fn(async () => {}),
  setTitle: vi.fn(async () => {}),
  ask: vi.fn(async (_request?: unknown) => ({ button: "cancel", checked: false })),
  closeRequested: null as null | ((event: { preventDefault(): void }) => void),
}));

vi.mock("@/workbench/messages", () => ({
  ask: mocks.ask,
}));

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: mocks.emitTo,
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: "run-configs-main",
    listen: async () => () => {},
    onCloseRequested: async (callback: typeof mocks.closeRequested) => {
      mocks.closeRequested = callback;
      return () => {};
    },
    setTitle: mocks.setTitle,
    destroy: mocks.destroy,
  }),
}));

vi.mock("@/workbench/OverlayHost", () => ({ OverlayHost: () => null }));
vi.mock("@/workbench/WindowResizeHandles", () => ({ WindowResizeHandles: () => null }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => mocks.tauri,
  commands: mocks,
}));

vi.mock("@/platform/remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => mocks.remote,
}));

import type { RunConfig } from "@/platform/ipc";
import { AUX_CLOSED } from "@/platform/auxWindow";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { acquirePopup } from "@/ui";
import { EditConfigsDialog } from "./EditConfigsDialog";
import {
  activateRunConfigsWindow,
  openRunConfigsWindow,
  RUN_CONFIGS_CHANGED,
  RUN_CONFIGS_CLOSED,
  RunConfigsWindow,
} from "./runConfigsWindow";
import { modifyTemporary, resetRuns, settlePendingModify, useRun } from "./store";
import { registerBuiltinTypes } from "./types";

const sampleConfig = (): RunConfig => ({
  id: "user:app",
  name: "My App",
  kind: "shell",
  command: "echo hi",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  params: { mode: "command", command: "echo hi" },
});

describe("Run/Debug Configurations standalone window", () => {
  const initialOs = usePlatform.getState().os;
  const initialOverlay = usePlatform.getState().overlayTitleBar;
  const initialFrameless = usePlatform.getState().framelessTitleBar;
  let disposeTypes: () => void;

  beforeEach(() => {
    mocks.tauri = true;
    mocks.remote = false;
    mocks.runSaveConfigs.mockClear();
    mocks.windowOpenRunConfigs.mockClear();
    mocks.emitTo.mockReset();
    mocks.emitTo.mockResolvedValue(undefined);
    mocks.destroy.mockReset();
    mocks.destroy.mockResolvedValue(undefined);
    mocks.setTitle.mockClear();
    mocks.ask.mockReset();
    mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    mocks.closeRequested = null;
    resetRuns();
    localStorage.clear();
    disposeTypes = registerBuiltinTypes();
    usePlatform.setState({ os: "macos", overlayTitleBar: true, framelessTitleBar: false });
    useProject.setState({ project: { root: "/test-run-configs-window" } as never });
    const cfg = sampleConfig();
    mocks.runConfigs.mockResolvedValue({ status: "ok", data: [cfg] } as never);
    useRun.setState({ configs: [cfg], loaded: true, selectedId: cfg.id });
  });

  afterEach(() => {
    cleanup();
    disposeTypes();
    useProject.setState({ project: null });
    usePlatform.setState({ os: initialOs, overlayTitleBar: initialOverlay, framelessTitleBar: initialFrameless });
  });

  it("renders window title bar and footer buttons without a page Dialog wrapper", () => {
    render(<EditConfigsDialog standalone initialTarget="user:app" onSaved={vi.fn()} onRequestClose={vi.fn()} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Run/Debug Configurations")).toBeInTheDocument();
    for (const label of ["Run", "Debug", "Cancel", "Apply", "OK"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
  });

  it("closes on Escape and Cmd+W unless a popup or nested dialog is open", () => {
    const onRequestClose = vi.fn();
    render(<EditConfigsDialog standalone initialTarget="user:app" onSaved={vi.fn()} onRequestClose={onRequestClose} />);

    const releasePopup = acquirePopup();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onRequestClose).not.toHaveBeenCalled();
    releasePopup();

    const nested = document.createElement("div");
    nested.setAttribute("role", "dialog");
    document.body.appendChild(nested);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onRequestClose).not.toHaveBeenCalled();
    nested.remove();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "w", metaKey: true });
    expect(onRequestClose).toHaveBeenCalledTimes(2);
  });

  it("calls onSaved once per Apply, OK, Run, and Debug with expected payloads", async () => {
    const onSaved = vi.fn();
    const onRequestClose = vi.fn();
    render(<EditConfigsDialog standalone initialTarget="user:app" onSaved={onSaved} onRequestClose={onRequestClose} />);

    // Edit name so Apply becomes enabled.
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "My App 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({}));
    expect(onRequestClose).not.toHaveBeenCalled();

    onSaved.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ selectedId: "user:app" }));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    onSaved.mockClear();
    onRequestClose.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({
        selectedId: "user:app",
        launch: { id: "user:app", debug: false },
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    onSaved.mockClear();
    onRequestClose.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    await waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({
        selectedId: "user:app",
        launch: { id: "user:app", debug: true },
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
  });

  it("gates openRunConfigsWindow on Tauri desktop non-remote windows", async () => {
    expect(await openRunConfigsWindow({ target: "user:app", dirty: true })).toBe(true);
    expect(mocks.windowOpenRunConfigs).toHaveBeenCalledWith("user:app", true, null, null);

    mocks.windowOpenRunConfigs.mockClear();
    mocks.remote = true;
    expect(await openRunConfigsWindow({ target: "user:app" })).toBe(false);
    expect(mocks.windowOpenRunConfigs).not.toHaveBeenCalled();

    mocks.remote = false;
    mocks.tauri = false;
    expect(await openRunConfigsWindow({ target: "user:app" })).toBe(false);
    expect(mocks.windowOpenRunConfigs).not.toHaveBeenCalled();
  });

  it("awaits RUN_CONFIGS_CLOSED before destroying on Cancel and ignores duplicate clicks", async () => {
    let resolveEmit!: () => void;
    mocks.emitTo.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveEmit = resolve;
        }),
    );

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(mocks.emitTo).toHaveBeenCalledTimes(1);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CLOSED, { saved: false });
    expect(mocks.destroy).not.toHaveBeenCalled();

    resolveEmit();
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("prevents native close until RUN_CONFIGS_CLOSED settles, then destroys the window", async () => {
    let resolveEmit!: () => void;
    mocks.emitTo.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveEmit = resolve;
        }),
    );

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(mocks.closeRequested).not.toBeNull());

    const preventDefault = vi.fn();
    mocks.closeRequested!({ preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CLOSED, { saved: false });
    expect(mocks.destroy).not.toHaveBeenCalled();

    resolveEmit();
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("reverts all consecutive pending modifyTemporary entries when standalone closes unsaved", () => {
    const first: RunConfig = { ...sampleConfig(), id: "context:file:a.ts", name: "a.ts", detected: true };
    const second: RunConfig = { ...sampleConfig(), id: "context:file:b.ts", name: "b.ts", detected: true };

    modifyTemporary(first);
    modifyTemporary(second);
    expect(useRun.getState().configs.find((c) => c.id === first.id)?.detected).toBe(false);
    expect(useRun.getState().configs.find((c) => c.id === second.id)?.detected).toBe(false);

    settlePendingModify(false);
    expect(useRun.getState().configs.find((c) => c.id === first.id)?.detected).toBe(true);
    expect(useRun.getState().configs.find((c) => c.id === second.id)?.detected).toBe(true);

    modifyTemporary({ ...first, id: "context:file:c.ts", name: "c.ts" });
    settlePendingModify(true);
    expect(useRun.getState().configs.find((c) => c.id === "context:file:c.ts")?.detected).toBe(false);
  });

  it("retries RUN_CONFIGS_CLOSED once when the first emit rejects, then destroys", async () => {
    let resolveRetry!: () => void;
    mocks.emitTo.mockRejectedValueOnce(new Error("transient ipc failure")).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledTimes(2));
    expect(mocks.destroy).not.toHaveBeenCalled();

    resolveRetry();
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("still destroys the window if both RUN_CONFIGS_CLOSED emit attempts fail", async () => {
    mocks.emitTo.mockRejectedValue(new Error("parent already gone"));

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("prompts on window close with unapplied edits and cancels parent close on Cancel", async () => {
    mocks.ask.mockResolvedValueOnce({ button: "cancel", checked: false });

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Edited App" } });
    const preventDefault = vi.fn();
    mocks.closeRequested!({ preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mocks.emitTo).toHaveBeenCalledWith("main", AUX_CLOSED, {
        label: "run-configs-main",
        closed: false,
        documents: [],
      }),
    );
    expect(mocks.runSaveConfigs).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
    dispose();
  });

  it("saves unapplied edits and closes when user chooses Save in the close prompt", async () => {
    mocks.ask.mockResolvedValueOnce({ button: "save", checked: false });

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Saved App" } });
    fireEvent.keyDown(window, { key: "w", metaKey: true });

    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.runSaveConfigs).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CHANGED, {}));
    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CLOSED, { saved: true }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("discards unapplied edits and closes when user chooses Don't Save in the close prompt", async () => {
    mocks.ask.mockResolvedValueOnce({ button: "discard", checked: false });

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Discarded App" } });
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CLOSED, { saved: false }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    expect(mocks.runSaveConfigs).not.toHaveBeenCalled();
    dispose();
  });

  it("omits Save in the close prompt when unapplied edits are invalid", async () => {
    mocks.ask.mockResolvedValueOnce({ button: "discard", checked: false });

    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "" } });
    mocks.closeRequested!({ preventDefault: vi.fn() });

    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    const req = mocks.ask.mock.calls[0]?.[0] as { buttons: Array<{ id: string }>; focusCancel?: boolean };
    expect(req.buttons.map((b) => b.id)).toEqual(["discard"]);
    expect(req.focusCancel).toBe(true);
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("closes without prompting after edits have been applied", async () => {
    const dispose = activateRunConfigsWindow("main");
    render(<RunConfigsWindow />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Applied App" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(mocks.runSaveConfigs).toHaveBeenCalledTimes(1));

    mocks.closeRequested!({ preventDefault: vi.fn() });
    await waitFor(() => expect(mocks.emitTo).toHaveBeenCalledWith("main", RUN_CONFIGS_CLOSED, { saved: true }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(1));
    expect(mocks.ask).not.toHaveBeenCalled();
    dispose();
  });
});
