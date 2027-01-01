/**
 * Gutter icon groups and an editor's local appearance overrides, apart from the editor
 * preferences so gutter providers can read them without loading the editor setup.
 */
import { Facet, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { editorPrefs, gutterIconGroupOn, type EditorExtras } from "@/platform/editorSettings";

/**
 * Gutter icon groups of Settings › Editor › General › Gutter Icons. A hidden group sets
 * `cm-openidea-hideGutter-<id>` on the editor (the theme hides the bookmark, color and
 * script/compose run columns by it); the icon area's run and inheritance icons read the
 * setting themselves.
 */
export const GUTTER_ICON_GROUPS = [
  { id: "run" },
  { id: "bookmarks" },
  { id: "inheritors" },
  { id: "supers" },
  { id: "colors" },
  { id: "springRequests" },
  { id: "recursion" },
  { id: "lambda" },
] as const;

export type GutterIconGroup = (typeof GUTTER_ICON_GROUPS)[number]["id"];

type GroupPrefs = Pick<EditorExtras, "showGutterIcons" | "gutterIconsDisabled"> &
  Partial<Pick<EditorExtras, "gutterIconsEnabled">>;

/** The four IDEA decoration switches that can be overridden on one editor. */
export interface EffectiveAppearance {
  lineNumbers: boolean;
  whitespaces: boolean;
  gutterIcons: boolean;
  indentGuides: boolean;
}

export type LocalAppearanceKey = keyof EffectiveAppearance;
export type LocalAppearanceOverride = Partial<EffectiveAppearance>;

/** Per-editor decoration overrides live in EditorState, outside the reconfigurable compartments. */
export const setLocalAppearance = StateEffect.define<LocalAppearanceOverride | null>();
export const localAppearanceField = StateField.define<LocalAppearanceOverride | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setLocalAppearance)) value = effect.value;
    return value;
  },
});

/** Gutter providers use the editor's effective value, including a local override. */
export function gutterIconsOn(
  state: EditorState | undefined,
  group?: GutterIconGroup,
  prefs: GroupPrefs = editorPrefs(),
): boolean {
  const local = state?.field(localAppearanceField, false)?.gutterIcons;
  return (local ?? prefs.showGutterIcons) && (!group || gutterIconGroupOn(prefs, group));
}

/** Settings › Editor › General › Appearance › Show CSS color preview as background. */
export const colorPreviewBackground = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

/**
 * The editor's highlighting level (IDEA's Configure Current File Analysis): All Problems
 * (the default), Syntax (colouring without problems) and None (plain text). It lives in
 * the editor state and is not saved.
 */
export type HighlightingLevel = "inspections" | "syntax" | "none";

/** The chooser's items in IDEA's order and wording. */
export const HIGHLIGHTING_LEVEL_ITEMS: readonly { id: HighlightingLevel; label: string }[] = [
  { id: "none", label: "None" },
  { id: "syntax", label: "Syntax" },
  { id: "inspections", label: "All Problems" },
];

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
