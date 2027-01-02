import { describe, expect, it } from "vitest";
import { PRESETS, PRESET_TITLES } from "../keymap";

describe("IntelliJ IDEA Classic (macOS)", () => {
  const classic = PRESETS["intellij-classic-macos"]!;

  it("is offered as IDEA names it", () => {
    expect(PRESET_TITLES["intellij-classic-macos"]).toBe("IntelliJ IDEA Classic");
  });

  it("uses the classic Mac bindings where they differ from macOS", () => {
    expect(classic["navigate.gotoClass"]).toEqual(["Meta+N"]);
    expect(classic["project.newFile"]).toEqual(["Ctrl+N", "Ctrl+Enter"]);
    expect(classic["navigate.declaration"]).toContain("Meta+B");
    expect(classic["code.deleteLine"]).toEqual(["Meta+Y"]);
    expect(classic["code.extendSelection"]).toEqual(["Meta+W"]);
    expect(classic["run.run"]).toEqual(["Shift+F10"]);
    expect(classic["find.usagesInFile"]).toEqual(["Ctrl+F7"]);
  });

  it("keeps the macOS keys of everything else", () => {
    expect(classic["navigate.searchEverywhere"]).toEqual(PRESETS["intellij-macos"]!["navigate.searchEverywhere"]);
    expect(Object.keys(classic).sort()).toEqual(Object.keys(PRESETS["intellij-macos"]!).sort());
  });
});
