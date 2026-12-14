import { afterEach, describe, expect, it, vi } from "vitest";
import { invokeRuntime } from "@/platform/tauriCore";
import { installAndroidSystemBars } from "./systemBars";

vi.mock("@/platform/tauriCore", () => ({ invokeRuntime: vi.fn().mockResolvedValue(null) }));

describe("Android system bars", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(invokeRuntime).mockClear();
    document.body.style.backgroundColor = "";
    document.documentElement.removeAttribute("data-theme");
  });

  it("updates the native bars on theme changes, not on viewport resizes", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
    document.body.style.backgroundColor = "rgb(233, 234, 238)";
    const dispose = installAndroidSystemBars();
    try {
      expect(invokeRuntime).toHaveBeenCalledWith("phone_system_bars", { color: [233, 234, 238] });
      document.documentElement.style.height = "400px";
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenCalledTimes(1);
      document.body.style.backgroundColor = "rgb(38, 40, 44)";
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenLastCalledWith("phone_system_bars", { color: [38, 40, 44] });
    } finally {
      dispose();
      document.documentElement.style.height = "";
    }
  });

  it("matches a full-screen gate or sheet and returns to the frame when it closes", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
    document.body.style.backgroundColor = "rgb(38, 40, 44)";
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const gate = document.createElement("div");
    gate.dataset.phoneBarSurface = "";
    gate.style.backgroundColor = "rgb(25, 26, 28)";
    const backdrop = document.createElement("div");
    const sheet = document.createElement("div");
    sheet.dataset.phoneBarSurface = "";
    sheet.style.backgroundColor = "rgb(31, 32, 34)";
    backdrop.append(sheet);
    const dispose = installAndroidSystemBars();
    try {
      root.append(gate);
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenLastCalledWith("phone_system_bars", { color: [25, 26, 28] });
      document.body.append(backdrop);
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenLastCalledWith("phone_system_bars", { color: [31, 32, 34] });
      backdrop.remove();
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenLastCalledWith("phone_system_bars", { color: [25, 26, 28] });
      gate.remove();
      await Promise.resolve();
      expect(invokeRuntime).toHaveBeenLastCalledWith("phone_system_bars", { color: [38, 40, 44] });
    } finally {
      dispose();
      root.remove();
      backdrop.remove();
    }
  });

  it("does not invoke Android-only commands on iOS", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    installAndroidSystemBars()();
    expect(invokeRuntime).not.toHaveBeenCalled();
  });
});
