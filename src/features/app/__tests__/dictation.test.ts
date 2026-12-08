import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ tauri: true, start: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => ipc.tauri, commands: { ...real.commands, windowStartDictation: ipc.start } };
});

import { usePlatform } from "@/platform/platformInfo";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { canDictate, startDictation } from "../dictation";

afterEach(() => {
  ipc.tauri = true;
  ipc.start.mockReset();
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
