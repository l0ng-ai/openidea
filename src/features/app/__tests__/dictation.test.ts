import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ tauri: true, start: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => ipc.tauri, commands: { ...real.commands, windowStartDictation: ipc.start } };
});

import { usePlatform } from "@/platform/platformInfo";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { appActions } from "../appActions";
import { canDictate, startDictation } from "../dictation";

afterEach(() => {
  ipc.tauri = true;
  ipc.start.mockReset();
  vi.unstubAllEnvs();
});

describe("dictation", () => {
  it.each([
    ["macos", true],
    ["windows", true],
    ["linux", false],
  ])("is available on %s: %s", (os, available) => {
    usePlatform.setState({ os });
    expect(canDictate()).toBe(available);
  });

  it.each(["macos", "windows"])("omits the action on phones paired with %s", (os) => {
    vi.stubEnv("VITE_OPENIDEA_PHONE", "1");
    usePlatform.setState({ os });
    expect(appActions().some((action) => action.id === "edit.startDictation")).toBe(false);
  });

  it("is not available outside the desktop app", () => {
    usePlatform.setState({ os: "macos" });
    ipc.tauri = false;
    expect(canDictate()).toBe(false);
  });

  it("says so when the system can't start it", async () => {
    ipc.start.mockResolvedValue({
      status: "error",
      error: { kind: "unavailable", message: "no text field accepts dictation" },
    });
    const notify = vi.fn<NotificationService["notify"]>();
    provideNotificationService({ notify });
    await startDictation();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: expect.stringContaining("no text field accepts dictation") }),
    );
  });
});
