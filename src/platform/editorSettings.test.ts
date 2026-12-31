import { expect, expectTypeOf, it } from "vitest";
import type { EditorSettings_Serialize } from "@/bindings";
import { EDITOR_EXTRA_DEFAULTS, editorPrefs, validateEditorExtras, type EditorExtras } from "./editorSettings";

/** The options of `Ui` that `Stored` has no field for: the settings store drops them on save. */
type Unstored<Ui, Stored> = {
  [K in keyof Ui]: K extends keyof Stored
    ? NonNullable<Ui[K]> extends readonly unknown[]
      ? never
      : NonNullable<Ui[K]> extends object
        ? Exclude<keyof NonNullable<Ui[K]>, keyof NonNullable<Stored[K]>>
        : never
    : K;
}[keyof Ui];

it("has a stored field for every editor option (checked by `pnpm typecheck`)", () => {
  expectTypeOf<Unstored<EditorExtras, EditorSettings_Serialize>>().toEqualTypeOf<never>();
});

it("defaults missing or invalid double-click settings to word selection", () => {
  expect(validateEditorExtras({}).general.doubleClickSelection).toBe("word");
  for (const mode of ["lineContent", "entireLine", "word", "unknown", null]) {
    const prefs = validateEditorExtras({ general: { doubleClickSelection: mode } });
    expect(prefs.general.doubleClickSelection).toBe(mode === "unknown" || mode === null ? "word" : mode);
  }
});

it("reads whole-number code insight limits from 1 to 50 MiB and defaults to 5", () => {
  expect(validateEditorExtras(undefined).maxCodeInsightFileSizeMb).toBe(5);
  for (const value of [1, 10, 50]) {
    expect(validateEditorExtras({ maxCodeInsightFileSizeMb: value }).maxCodeInsightFileSizeMb).toBe(value);
  }
  for (const value of [0, 51, 3.5, "10"]) {
    expect(validateEditorExtras({ maxCodeInsightFileSizeMb: value }).maxCodeInsightFileSizeMb).toBe(5);
  }
});

it("has no encoding mappings unless the settings name some", () => {
  expect(EDITOR_EXTRA_DEFAULTS.encodings.mappings).toEqual({});
  expect(validateEditorExtras(undefined).encodings.mappings).toEqual({});
  expect(validateEditorExtras({ encodings: { mappings: "gbk" } }).encodings.mappings).toEqual({});
});

it("keeps the encoding mappings that name a label", () => {
  const raw = {
    encodings: { project: "gbk", mappings: { "src/main/java": "iso-8859-15", "src/A.java": 5, lib: null } },
  };
  const { encodings } = validateEditorExtras(raw);
  expect(encodings.mappings).toEqual({ "src/main/java": "iso-8859-15" });
  expect(encodings.project).toBe("gbk");
});

it("defaults to whole-line copy, copied-line selection, and paste above", () => {
  expect(validateEditorExtras(undefined).smartKeys).toMatchObject({
    copyLineWhenNoSelection: true,
    selectCopiedLine: true,
    linePasteMode: "above",
  });
});

it("validates every line clipboard option", () => {
  expect(
    validateEditorExtras({
      smartKeys: { copyLineWhenNoSelection: false, selectCopiedLine: false, linePasteMode: "trim" },
    }).smartKeys,
  ).toMatchObject({ copyLineWhenNoSelection: false, selectCopiedLine: false, linePasteMode: "trim" });
  expect(validateEditorExtras({ smartKeys: { linePasteMode: "caret" } }).smartKeys.linePasteMode).toBe("caret");
  expect(validateEditorExtras({ smartKeys: { linePasteMode: "sideways" } }).smartKeys.linePasteMode).toBe("above");
  expect(
    validateEditorExtras({ smartKeys: { copyLineWhenNoSelection: "no", selectCopiedLine: 0 } }).smartKeys,
  ).toMatchObject({ copyLineWhenNoSelection: true, selectCopiedLine: true });
});

it("defaults Show import popup off and preferred import style to from", () => {
  expect(validateEditorExtras(undefined).autoImport).toEqual({
    addUnambiguous: false,
    optimizeOnTheFly: false,
    importsOnPaste: "ask",
    showImportPopup: false,
    preferredImportStyle: "from",
  });
});

it("validates Show import popup and preferred import style", () => {
  for (const preferredImportStyle of ["from", "import"])
    expect(validateEditorExtras({ autoImport: { preferredImportStyle } }).autoImport.preferredImportStyle).toBe(
      preferredImportStyle,
    );
  for (const preferredImportStyle of ["both", 4, null])
    expect(validateEditorExtras({ autoImport: { preferredImportStyle } }).autoImport.preferredImportStyle).toBe("from");
  expect(validateEditorExtras({ autoImport: { showImportPopup: true } }).autoImport.showImportPopup).toBe(true);
  for (const showImportPopup of ["yes", 1, null])
    expect(validateEditorExtras({ autoImport: { showImportPopup } }).autoImport.showImportPopup).toBe(false);
  expect(
    validateEditorExtras({ autoImport: { addUnambiguous: true, importsOnPaste: "always", showImportPopup: true } })
      .autoImport,
  ).toMatchObject({ addUnambiguous: true, importsOnPaste: "always", showImportPopup: true });
});

it("keeps the import popup off in Power Save Mode", () => {
  const settings = { editor: { autoImport: { showImportPopup: true } }, general: { powerSaveMode: true } };
  expect(editorPrefs(settings).autoImport.showImportPopup).toBe(false);
  expect(editorPrefs(settings).autoImport.preferredImportStyle).toBe("from");
});
