import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  HIGHLIGHTING_LEVEL_ITEMS,
  highlightingLevelField,
  highlightingLevelLabel,
  highlightingLevelOf,
  setHighlightingLevel,
} from "./highlightingLevel";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

describe("highlightingLevelField", () => {
  it("starts at All Problems and switches through the three levels", () => {
    let state = EditorState.create({ doc: "const x = 1;", extensions: [highlightingLevelField] });
    expect(highlightingLevelOf(state)).toBe("inspections");
    for (const level of ["syntax", "none", "inspections"] as const) {
      state = state.update({ effects: setHighlightingLevel.of(level) }).state;
      expect(highlightingLevelOf(state)).toBe(level);
    }
  });

  it("labels the three levels in IDEA's order and wording", () => {
    expect(HIGHLIGHTING_LEVEL_ITEMS.map((item) => item.label)).toEqual(["None", "Syntax", "All Problems"]);
    expect(highlightingLevelLabel("none")).toBe("None");
    expect(highlightingLevelLabel("syntax")).toBe("Syntax");
    expect(highlightingLevelLabel("inspections")).toBe("All Problems");
  });

  it("reports All Problems for a state without the field", () => {
    expect(highlightingLevelOf(EditorState.create({ doc: "x" }))).toBe("inspections");
  });
});
