import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";

const token = (text: string, type: string, modifiers: string[]) =>
  semanticRanges(
    Text.of([text]),
    { tokenTypes: [type], tokenModifiers: modifiers, data: [0, 0, text.length, 0, (1 << modifiers.length) - 1] },
    false,
    "csharp",
  )[0]?.className.split(" ");

describe("C# semantic tokens", () => {
  it.each([
    ["interface", [], "cm-sem-csharp-interface"],
    ["enum", [], "cm-sem-csharp-enum"],
    ["struct", [], "cm-sem-csharp-struct"],
    ["typeParameter", [], "cm-sem-csharp-type-parameter"],
  ])("gives %s names Rider's own colour", (type, modifiers, cls) => {
    expect(token("IRepository", type, modifiers)).toContain(cls);
  });

  it("keeps the class name's colour under the new attributes, so schemes without them look as today", () => {
    expect(token("IRepository", "interface", [])).toContain("cm-sem-type");
    expect(token("T", "typeParameter", [])).toContain("cm-sem-typeParameter");
    expect(token("Repository", "class", [])).toEqual(["cm-sem-type"]);
    expect(token("Repository", "class", ["defaultLibrary"])).toEqual(["cm-sem-type", "cm-sem-builtin"]);
  });

  it("colours predefined types as keywords", () => {
    expect(token("int", "class", ["defaultLibrary"])).toEqual(["cm-sem-csharp-predefined-type"]);
    expect(token("string", "type", [])).toEqual(["cm-sem-csharp-predefined-type"]);
    expect(token("bool", "struct", [])).toEqual(["cm-sem-csharp-predefined-type"]);
  });

  it("colours predefined types csharp-ls 0.28 reports as keyword tokens", () => {
    expect(token("int", "keyword", [])).toEqual(["cm-sem-csharp-predefined-type"]);
    expect(token("string", "keyword", [])).toEqual(["cm-sem-csharp-predefined-type"]);
    expect(token("bool", "keyword", [])).toEqual(["cm-sem-csharp-predefined-type"]);
  });

  it("leaves other keyword tokens alone", () => {
    expect(token("static", "keyword", [])).toBeUndefined();
    expect(token("using", "keyword", [])).toBeUndefined();
    expect(token("integerQueue", "keyword", [])).toBeUndefined();
  });

  it("leaves type names that merely contain a predefined word alone", () => {
    expect(token("integerQueue", "class", [])).toEqual(["cm-sem-type"]);
    expect(token("Console", "class", ["defaultLibrary"])).toEqual(["cm-sem-type", "cm-sem-builtin"]);
  });

  it.each([
    "if",
    "else",
    "for",
    "foreach",
    "while",
    "switch",
    "case",
    "return",
    "break",
    "continue",
    "throw",
    "try",
    "catch",
    "finally",
    "yield",
    "goto",
  ])("gives the control-flow keyword %s its own colour", (word) => {
    expect(token(word, "keyword", [])).toEqual(["cm-sem-csharp-control-flow"]);
  });

  it("leaves other keywords on the Keyword colour", () => {
    expect(token("public", "keyword", [])).toBeUndefined();
    expect(token("class", "keyword", [])).toBeUndefined();
    expect(token("get", "keyword", [])).toBeUndefined();
    expect(token("integerQueue", "keyword", [])).toBeUndefined();
  });
});
