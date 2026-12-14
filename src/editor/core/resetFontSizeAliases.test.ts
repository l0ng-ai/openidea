import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { registerEditorActions } from "./actions";

const RESET_ACTIONS: [string, string, string][] = [
  ["EditorResetFontSize", "editor.resetFontSize", "Reset Font Size"],
  ["EditorResetFontSizeGlobal", "editor.resetFontSizeAll", "Reset Font Size in All Editors"],
];

let dispose: (() => void) | undefined;

beforeAll(() => {
  dispose = registerEditorActions();
});

afterAll(() => dispose?.());

describe("Reset Font Size IDEA aliases", () => {
  it.each(RESET_ACTIONS)("maps IDEA's %s to the registered %s action", (ideaId, id, title) => {
    expect(IDEA_ACTIONS[ideaId]).toBe(id);
    expect(getAction(id)).toMatchObject({ id, title, category: "View" });
  });

  it.each([intellijMacos, intellijWindows])("lists both reset actions in the %s keymap", (keymap) => {
    for (const [, id] of RESET_ACTIONS) expect(keymap[id]).toEqual([]);
  });
});
