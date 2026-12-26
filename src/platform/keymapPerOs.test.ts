import { afterEach, describe, expect, it } from "vitest";
import { usePlatform } from "./platformInfo";
import { keymapSettingForOs, keymapOs, resolveKeymapSetting } from "./keymap";
import { validateSettings } from "@/features/settings/model/schema";

const initial = usePlatform.getState();
afterEach(() => usePlatform.setState(initial));

describe("per-OS active keymap setting (#14083)", () => {
  it("reports the host OS", () => {
    usePlatform.setState({ os: "macos" });
    expect(keymapOs()).toBe("macos");
    usePlatform.setState({ os: "windows" });
    expect(keymapOs()).toBe("windows");
    usePlatform.setState({ os: "linux" });
    expect(keymapOs()).toBe("linux");
  });

  it("a plain id applies to every OS", () => {
    for (const os of ["macos", "windows", "linux"] as const) {
      usePlatform.setState({ os });
      expect(resolveKeymapSetting("eclipse-windows")).toBe("eclipse-windows");
    }
  });

  it("the entry of the running OS wins", () => {
    usePlatform.setState({ os: "macos" });
    expect(resolveKeymapSetting({ macos: "custom.m", windows: "vscode-windows" })).toBe("custom.m");
    usePlatform.setState({ os: "windows" });
    expect(resolveKeymapSetting({ macos: "custom.m", windows: "vscode-windows" })).toBe("vscode-windows");
    usePlatform.setState({ os: "linux" });
    expect(resolveKeymapSetting({ macos: "custom.m", windows: "vscode-windows" })).toBe("intellij-windows");
  });

  it("selecting a keymap writes only the running OS's entry", () => {
    usePlatform.setState({ os: "windows" });
    expect(keymapSettingForOs({ macos: "custom.m" }, "vscode-windows")).toEqual({
      macos: "custom.m",
      windows: "vscode-windows",
    });
    // A legacy plain string has no per-OS entries yet: the selection starts them.
    expect(keymapSettingForOs("intellij-macos", "eclipse-windows")).toEqual({ windows: "eclipse-windows" });
  });

  it("settings validation keeps per-OS entries and drops unknown or empty ones", () => {
    expect(validateSettings({ keymap: { macos: "custom.m", windows: "", linux: 3, ios: "x" } }).keymap).toEqual({
      macos: "custom.m",
    });
    expect(validateSettings({ keymap: "vscode-macos" }).keymap).toBe("vscode-macos");
    expect(validateSettings({ keymap: "  " }).keymap).toBe("intellij-macos");
  });
});
