import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { parseIdeaKeymap } from "@/platform/ideaKeymap";
import { registerEditorActions } from "./actions";

/** IDEA's editor actions (`intellij.platform.ide.impl.actions.xml`) that OpenIDEA registers under its own ids. */
const ALIASES: [string, string, string][] = [
  ["EditorDuplicate", "code.duplicateLine", "Duplicate Line or Selection"],
  ["EditorJoinLines", "code.joinLines", "Join Lines"],
  ["EditorToggleCase", "code.toggleCase", "Toggle Case"],
  ["EditorSortLines", "code.sortLines", "Sort Lines"],
  ["EditorReverseLines", "code.reverseLines", "Reverse Lines"],
  ["EditorToggleInsertState", "editor.toggleInsertState", "Toggle Insert/Overwrite"],
  ["EditorIncreaseFontSize", "editor.increaseFontSize", "Increase Font Size"],
  ["EditorDecreaseFontSize", "editor.decreaseFontSize", "Decrease Font Size"],
];

let dispose: (() => void) | undefined;

beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose?.());

describe("IDEA editor action aliases", () => {
  it.each(ALIASES)("maps IDEA's %s to the registered %s action", (ideaId, id, title) => {
    expect(IDEA_ACTIONS[ideaId]).toBe(id);
    expect(getAction(id)).toMatchObject({ id, title });
  });

  it("imports their shortcuts from an IDEA keymap instead of listing them as unknown", () => {
    const actions = ALIASES.map(
      ([ideaId], i) => `<action id="${ideaId}"><keyboard-shortcut first-keystroke="ctrl alt F${i + 1}"/></action>`,
    ).join("");
    const k = parseIdeaKeymap(`<keymap name="Edit" parent="$default">${actions}</keymap>`);
    expect(k.unknownActions).toEqual([]);
    expect(k.applied).toBe(ALIASES.length);
    ALIASES.forEach(([, id], i) => expect(k.overrides[id]).toEqual([`Ctrl+Alt+F${i + 1}`]));
  });

  it("removes the parent's shortcut when the keymap lists the action without one", () => {
    const k = parseIdeaKeymap(`<keymap name="Edit" parent="$default">
      <action id="EditorDuplicate"/>
      <action id="EditorToggleCase"/>
    </keymap>`);
    expect(k.unknownActions).toEqual([]);
    expect(k.overrides["code.duplicateLine"]).toEqual([]);
    expect(k.overrides["code.toggleCase"]).toEqual([]);
  });
});
