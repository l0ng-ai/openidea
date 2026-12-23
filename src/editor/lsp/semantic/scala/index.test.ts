import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";

const token = (line: string, text: string, type: string, modifiers: string[] = [], rainbow = false) => {
  const from = line.indexOf(text);
  return semanticRanges(
    Text.of([line]),
    {
      tokenTypes: [type],
      tokenModifiers: modifiers,
      data: [0, from, text.length, 0, (1 << modifiers.length) - 1],
    },
    rainbow,
    "scala",
  )[0]?.className.split(" ");
};

describe("Scala semantic tokens", () => {
  it("maps Metals' types onto Scala's declaration colours", () => {
    expect(token("final class Greeter", "Greeter", "class")).toEqual(["cm-sem-scala-class"]);
    expect(token("object Main", "Main", "class")).toEqual(["cm-sem-scala-object"]);
    expect(token("trait Named {", "Named", "interface", ["abstract"])).toEqual(["cm-sem-scala-trait"]);
    expect(token("enum Color", "Color", "enum", ["abstract"])).toEqual(["cm-sem-scala-enum"]);
    expect(token("  case Red", "Red", "enum")).toEqual(["cm-sem-scala-enum-entry"]);
    expect(token("type Alias = Int", "Alias", "type", ["definition"])).toEqual([
      "cm-sem-type",
      "cm-sem-declaration",
      "cm-sem-scala-type-alias",
    ]);
    expect(token("class Box[T]", "T", "typeParameter", ["definition", "abstract"])).toEqual([
      "cm-sem-typeParameter",
      "cm-sem-declaration",
      "cm-sem-scala-type-parameter",
    ]);
  });

  it("marks implicit parameters and leaves ordinary parameters as parameters", () => {
    expect(token("def f(implicit ctx: Context)", "ctx", "parameter", ["declaration", "readonly"])).toEqual([
      "cm-sem-parameter",
      "cm-sem-declaration",
      "cm-sem-scala-implicit-parameter",
    ]);
    expect(token("def f(name: String)", "name", "parameter", ["declaration", "readonly"])).toEqual([
      "cm-sem-parameter",
      "cm-sem-declaration",
    ]);
  });

  it("keeps the generic calls, variables and keywords", () => {
    expect(token("  def greet", "greet", "method", ["definition"])).toEqual(["cm-sem-function", "cm-sem-declaration"]);
    expect(token("  val local = 1", "local", "variable", ["definition", "readonly"])).toEqual(["cm-sem-declaration"]);
    expect(token("  if x then", "if", "keyword")).toBeUndefined();
  });
});
