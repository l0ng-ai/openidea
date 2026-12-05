import { describe, expect, it } from "vitest";
import { IDEA_ACTIONS } from "../ideaActions";
import { PRESETS, PRESET_TITLES } from "../keymap";
import { netbeansWindows } from "./netbeans-windows";

describe("NetBeans keymap", () => {
  it("is available as a preset", () => {
    expect(PRESETS["netbeans-windows"]).toBe(netbeansWindows);
    expect(PRESET_TITLES["netbeans-windows"]).toBe("NetBeans");
  });

  it("uses Alt+Left / Alt+Right for navigation history", () => {
    expect(netbeansWindows["navigate.back"]).toEqual(["Alt+Left", "Button4"]);
    expect(netbeansWindows["navigate.forward"]).toEqual(["Alt+Right", "Button5"]);
    expect(netbeansWindows["editor.prevTab"]).toEqual(["Ctrl+PageUp"]);
    expect(netbeansWindows["editor.nextTab"]).toEqual(["Ctrl+PageDown"]);
  });

  it("leaves Ctrl+Y to CodeMirror's Redo and moves Delete Line to Ctrl+E", () => {
    expect(netbeansWindows["code.deleteLine"]).toEqual(["Ctrl+E"]);
    expect(netbeansWindows["db.deleteRows"]).toEqual(["Alt+Delete"]);
    const bound = Object.entries(netbeansWindows).flatMap(([, keys]) => keys);
    expect(bound).not.toContain("Ctrl+Y");
  });

  it("maps the IDEA Delete Line action for imported keymaps", () => {
    expect(IDEA_ACTIONS["EditorDeleteLine"]).toBe("code.deleteLine");
  });
});
