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
}));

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
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { acquirePopup } from "@/ui";
import { EditConfigsDialog } from "./EditConfigsDialog";
import { openRunConfigsWindow } from "./runConfigsWindow";
import { resetRuns, useRun } from "./store";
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
});
