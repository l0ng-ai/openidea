import { expect, it } from "vitest";
import { CLIENT_SETTINGS_KEYS } from "./clientSettings";
import { EDITOR_EXTRA_DEFAULTS, validateEditorExtras } from "./editorSettings";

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

it("defaults rainbow YAML keys off and the palette to 5", () => {
  expect(EDITOR_EXTRA_DEFAULTS.rainbowYamlKeys).toBe(false);
  expect(EDITOR_EXTRA_DEFAULTS.rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras(undefined)).toMatchObject({ rainbowYamlKeys: false, rainbowYamlKeyColors: 5 });
  expect(validateEditorExtras({})).toMatchObject({
    rainbowYamlKeys: false,
    rainbowYamlKeyColors: 5,
    rainbowBrackets: false,
    rainbowBracketColors: 3,
    semanticHighlighting: false,
  });
});

it("keeps a chosen YAML key palette and normalizes one that is out of range", () => {
  expect(validateEditorExtras({ rainbowYamlKeys: true, rainbowYamlKeyColors: 2 }).rainbowYamlKeyColors).toBe(2);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 3 }).rainbowYamlKeyColors).toBe(3);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 4 }).rainbowYamlKeyColors).toBe(4);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 5 }).rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 1 }).rainbowYamlKeyColors).toBe(2);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 0 }).rainbowYamlKeyColors).toBe(2);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 9 }).rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 2.4 }).rainbowYamlKeyColors).toBe(2);
  expect(validateEditorExtras({ rainbowYamlKeyColors: 2.5 }).rainbowYamlKeyColors).toBe(3);
  expect(validateEditorExtras({ rainbowYamlKeyColors: Number.NaN }).rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras({ rainbowYamlKeyColors: Number.POSITIVE_INFINITY }).rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras({ rainbowYamlKeyColors: "4" }).rainbowYamlKeyColors).toBe(5);
  expect(validateEditorExtras({ rainbowYamlKeys: "yes" }).rainbowYamlKeys).toBe(false);
  expect(validateEditorExtras({ rainbowYamlKeys: 1 }).rainbowYamlKeys).toBe(false);
});

it("stores the YAML key switch apart from rainbow brackets", () => {
  const on = validateEditorExtras({ rainbowYamlKeys: true, rainbowYamlKeyColors: 4, rainbowBrackets: false });
  expect(on).toMatchObject({ rainbowYamlKeys: true, rainbowYamlKeyColors: 4, rainbowBrackets: false });
  const off = validateEditorExtras({ ...on, rainbowYamlKeys: false });
  expect(off.rainbowYamlKeys).toBe(false);
  expect(off.rainbowYamlKeyColors).toBe(4);
  expect(CLIENT_SETTINGS_KEYS).toEqual(
    expect.arrayContaining(["editor.rainbowYamlKeys", "editor.rainbowYamlKeyColors"]),
  );
});
