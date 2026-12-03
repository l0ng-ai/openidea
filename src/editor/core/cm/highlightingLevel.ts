/**
 * IDEA's per-editor highlighting level (HighlightingLevelManager): All Problems (the
 * default), Syntax (colouring without diagnostics) and None (plain text). The level is
 * transient — it lives in the editor state and is never persisted.
 */
import { StateEffect, StateField, type EditorState } from "@codemirror/state";

export type HighlightingLevel = "inspections" | "syntax" | "none";

/** The chooser's items in IDEA's order and wording. */
export const HIGHLIGHTING_LEVEL_ITEMS: readonly { id: HighlightingLevel; label: string }[] = [
  { id: "none", label: "None" },
  { id: "syntax", label: "Syntax" },
  { id: "inspections", label: "All Problems" },
];

export const highlightingLevelLabel = (level: HighlightingLevel): string =>
  HIGHLIGHTING_LEVEL_ITEMS.find((item) => item.id === level)?.label ?? "All Problems";

export const setHighlightingLevel = StateEffect.define<HighlightingLevel>();
export const highlightingLevelField = StateField.define<HighlightingLevel>({
  create: () => "inspections",
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setHighlightingLevel)) value = effect.value;
    return value;
  },
});

/** The level of the editor `state` belongs to; anything without the field highlights everything. */
export function highlightingLevelOf(state: EditorState | undefined): HighlightingLevel {
  return state?.field(highlightingLevelField, false) ?? "inspections";
}
