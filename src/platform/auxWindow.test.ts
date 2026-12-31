import { afterEach, describe, expect, it, vi } from "vitest";
import { AUX_CLOSED, auxiliaryWindow, closeDocumentWindows, type AuxCloseResult } from "./auxWindow";
import * as ipc from "./ipc";
import capability from "../../src-tauri/capabilities/default.json";
import bridgeCapability from "../../src-tauri/capabilities/e2e.json";

const winMocks = vi.hoisted(() => ({
  allWindows: [] as Array<{
    label: string;
    unminimize: ReturnType<typeof vi.fn>;
    show: ReturnType<typeof vi.fn>;
    setFocus: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  }>,
  parentListen: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: async () => winMocks.allWindows,
  getCurrentWindow: () => ({
    label: "main",
    listen: winMocks.parentListen,
  }),
}));

describe("auxiliaryWindow", () => {
  afterEach(() => {
    winMocks.allWindows = [];
    winMocks.parentListen.mockReset();
    vi.restoreAllMocks();
  });

  it("reads the kind and parent from the label", () => {
    expect(auxiliaryWindow("settings-main")).toEqual({ kind: "settings", parent: "main" });
    expect(auxiliaryWindow("settings-project-2")).toEqual({ kind: "settings", parent: "project-2" });
    expect(auxiliaryWindow("comparison-main-0")).toEqual({ kind: "comparison", parent: "main" });
    expect(auxiliaryWindow("comparison-project-2-14")).toEqual({ kind: "comparison", parent: "project-2" });
    expect(auxiliaryWindow("diff-main-0")).toEqual({ kind: "diff", parent: "main" });
    expect(auxiliaryWindow("diff-project-2-14")).toEqual({ kind: "diff", parent: "project-2" });
    expect(auxiliaryWindow("editor-main-0")).toEqual({ kind: "editor", parent: "main" });
    expect(auxiliaryWindow("editor-project-2-14")).toEqual({ kind: "editor", parent: "project-2" });
    expect(auxiliaryWindow("deployment-project-2")).toEqual({ kind: "deployment", parent: "project-2" });
    expect(auxiliaryWindow("new-project-main")).toEqual({ kind: "new-project", parent: "main" });
    expect(auxiliaryWindow("new-project-project-2")).toEqual({ kind: "new-project", parent: "project-2" });
    expect(auxiliaryWindow("clone-main")).toEqual({ kind: "clone", parent: "main" });
    expect(auxiliaryWindow("connect-project-2")).toEqual({ kind: "connect", parent: "project-2" });
    expect(auxiliaryWindow("run-configs-main")).toEqual({ kind: "run-configs", parent: "main" });
    expect(auxiliaryWindow("run-configs-project-2")).toEqual({ kind: "run-configs", parent: "project-2" });
  });

  it.each(["settings", "comparison", "diff", "editor", "deployment", "new-project", "clone", "connect", "run-configs"])(
    "grants %s windows permission to close",
    (kind) => {
      expect(capability.windows).toContain(`${kind}-*`);
      expect(bridgeCapability.windows).toContain(`${kind}-*`);
      expect(capability.permissions).toContain("core:window:allow-close");
      expect(capability.permissions).toContain("core:window:allow-destroy");
    },
  );

  it("leaves project windows and malformed labels alone", () => {
    for (const label of [
      "",
      "main",
      "project-1",
      "settings-",
      "run-configs-",
      "comparison-main",
      "comparison-main-x",
    ]) {
      expect(auxiliaryWindow(label)).toBeNull();
    }
  });

  it("asks run-configs-<parent> to close before closing the parent and aborts on cancel", async () => {
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    let auxClosedHandler: ((event: { payload: AuxCloseResult }) => void) | undefined;
    winMocks.parentListen.mockImplementation(async (event: string, cb: (e: { payload: AuxCloseResult }) => void) => {
      if (event === AUX_CLOSED) auxClosedHandler = cb;
      return () => {};
    });

    const settingsChild = {
      label: "settings-main",
      unminimize: vi.fn(async () => {}),
      show: vi.fn(async () => {}),
      setFocus: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      once: vi.fn(async () => () => {}),
    };
    const runConfigsChild = {
      label: "run-configs-main",
      unminimize: vi.fn(async () => {}),
      show: vi.fn(async () => {}),
      setFocus: vi.fn(async () => {}),
      close: vi.fn(async () => {
        auxClosedHandler?.({ payload: { label: "run-configs-main", closed: false, documents: [] } });
      }),
      once: vi.fn(async () => () => {}),
    };
    winMocks.allWindows = [settingsChild, runConfigsChild];

    expect(await closeDocumentWindows()).toBe(false);
    expect(settingsChild.close).not.toHaveBeenCalled();
    expect(runConfigsChild.unminimize).toHaveBeenCalledTimes(1);
    expect(runConfigsChild.show).toHaveBeenCalledTimes(1);
    expect(runConfigsChild.setFocus).toHaveBeenCalledTimes(1);
    expect(runConfigsChild.close).toHaveBeenCalledTimes(1);
  });
});
