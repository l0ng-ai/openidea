import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "./index";

const doc = Text.of(["name"]);
const classesOf = (type: string) =>
  semanticRanges(doc, { tokenTypes: [type], tokenModifiers: [], data: [0, 0, 4, 0, 0] }, false, "csharp")[0]?.className;

describe("Roslyn semantic token types", () => {
  it.each([
    ["recordClass", "cm-sem-type"],
    ["recordStruct", "cm-sem-type"],
    ["delegate", "cm-sem-type"],
    ["extensionMethod", "cm-sem-function"],
    ["field", "cm-sem-property"],
    ["constant", "cm-sem-constant"],
  ])("colours %s like the standard type it extends", (type, className) => {
    expect(classesOf(type)).toBe(className);
  });
});
