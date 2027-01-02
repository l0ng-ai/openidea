import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";

const doc = Text.of(["name"]);
describe("Go semantic tokens", () => {
  it.each([
    [["readonly"], ["cm-sem-constant"]],
    [["static"], ["cm-sem-global", "cm-sem-static"]],
    [
      ["readonly", "static"],
      ["cm-sem-constant", "cm-sem-static"],
    ],
    [
      ["constant", "static"],
      ["cm-sem-constant", "cm-sem-static"],
    ],
  ])("classifies variable modifiers %j", (modifiers, classes) => {
    const ranges = semanticRanges(
      doc,
      {
        tokenTypes: ["variable"],
        tokenModifiers: modifiers,
        data: [0, 0, 4, 0, (1 << modifiers.length) - 1],
      },
      false,
      "go",
    );
    expect(ranges[0]?.className.split(" ").sort()).toEqual(classes);
  });

  it("keeps local constants out of rainbow coloring and scopes readonly to Go", () => {
    const tokens = { tokenTypes: ["variable"], tokenModifiers: ["readonly"], data: [0, 0, 4, 0, 1] };
    expect(semanticRanges(doc, tokens, true, "go")[0]?.className).toBe("cm-sem-constant");
    expect(semanticRanges(doc, tokens, false, "typescript")).toEqual([]);
    expect(semanticRanges(doc, { ...tokens, data: [0, 0, 4, 0, 0] }, true, "go")[0]?.className).toContain(
      "cm-sem-rainbow-",
    );
    expect(semanticRanges(doc, { ...tokens, tokenTypes: ["parameter"] }, true, "go")[0]?.className).toContain(
      "cm-sem-rainbow-",
    );
  });

  it.each([
    ["namespace", ["defaultLibrary"], "cm-sem-namespace cm-sem-builtin cm-sem-go-package"],
    ["property", [], "cm-sem-property"],
    ["function", [], "cm-sem-function cm-sem-go-call"],
    ["method", [], "cm-sem-function cm-sem-go-call"],
    ["function", ["definition"], "cm-sem-function cm-sem-declaration"],
    ["type", [], "cm-sem-type cm-sem-go-type"],
    ["struct", [], "cm-sem-type cm-sem-go-type"],
    ["typeParameter", [], "cm-sem-typeParameter cm-sem-go-type"],
    ["type", ["defaultLibrary"], "cm-sem-type cm-sem-builtin"],
    ["variable", [], "cm-sem-variable"],
  ])("colors %s with modifiers %j", (type, modifiers, expected) => {
    const tokens = { tokenTypes: [type], tokenModifiers: modifiers, data: [0, 0, 4, 0, modifiers.length ? 1 : 0] };
    expect(semanticRanges(doc, tokens, false, "go")[0]?.className).toBe(expected);
  });

  it("leaves branch labels and missing server tokens to syntax highlighting", () => {
    expect(
      semanticRanges(doc, { tokenTypes: ["label"], tokenModifiers: [], data: [0, 0, 4, 0, 0] }, false, "go"),
    ).toEqual([]);
    expect(semanticRanges(doc, { tokenTypes: [], tokenModifiers: [], data: [] }, true, "go")).toEqual([]);
  });
});
