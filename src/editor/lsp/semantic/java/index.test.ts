import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { javaLanguage } from "@codemirror/lang-java";
import { semanticRanges } from "../index";
import type { SemanticRange } from "../languages";
import { javaKeywordRanges } from "./index";

const doc = Text.of(["name"]);
const token = (type: string, modifiers: string[], language: string) =>
  semanticRanges(
    doc,
    { tokenTypes: [type], tokenModifiers: modifiers, data: [0, 0, 4, 0, (1 << modifiers.length) - 1] },
    false,
    language,
  )[0]?.className.split(" ");

describe("Java semantic tokens", () => {
  it.each([
    ["class", ["cm-sem-type"]],
    ["interface", ["cm-sem-type", "cm-sem-java-interface"]],
    ["method", ["cm-sem-function"]],
  ])("colours JDK %s references like library and workspace ones", (type, classes) => {
    expect(token(type, ["defaultLibrary"], "java")).toEqual(classes);
    expect(token(type, ["defaultLibrary"], "java")).toEqual(token(type, [], "java"));
  });

  it.each([
    ["interface", [], "cm-sem-java-interface"],
    ["enum", [], "cm-sem-java-enum"],
    ["typeParameter", [], "cm-sem-java-type-parameter"],
    ["class", ["abstract"], "cm-sem-java-abstract-class"],
  ])("gives %s names IntelliJ's own colour (#6415)", (type, modifiers, cls) => {
    expect(token(type, modifiers, "java")).toContain(cls);
  });

  it("leaves concrete classes and abstract methods the class and method colours", () => {
    expect(token("class", [], "java")).toEqual(["cm-sem-type"]);
    expect(token("method", ["abstract"], "java")?.join(" ")).not.toMatch(/java-/);
  });

  it("keeps the other modifiers of JDK symbols", () => {
    expect(token("property", ["static", "defaultLibrary"], "java")?.sort()).toEqual([
      "cm-sem-java-static-field",
      "cm-sem-property",
      "cm-sem-static",
    ]);
  });

  it.each(["class", "interface", "enum", "record"])("does not italicise static nested %s names", (type) => {
    expect(token(type, ["static"], "java")).not.toContain("cm-sem-static");
  });

  it("keeps static methods italic", () => {
    expect(token("method", ["static"], "java")?.sort()).toEqual(["cm-sem-function", "cm-sem-static"]);
  });

  it.each([
    [[], "cm-sem-java-instance-field"],
    [["readonly"], "cm-sem-java-instance-final-field"],
    [["static"], "cm-sem-java-static-field"],
    [["static", "readonly"], "cm-sem-java-constant"],
  ])("gives a %j field its Class Fields kind (#7643)", (modifiers, kind) => {
    const classes = token("property", modifiers, "java");
    expect(classes).toContain(kind);
    expect(classes?.includes("cm-sem-static")).toBe(modifiers.includes("static"));
  });

  it.each([[["static", "readonly"]], [[]]])("colours a %j enum constant as a static final field", (modifiers) => {
    expect(token("enumMember", modifiers, "java")?.sort()).toEqual([
      "cm-sem-java-constant",
      "cm-sem-property",
      "cm-sem-static",
    ]);
  });

  it("keeps enum members constants in other languages", () => {
    expect(token("enumMember", [], "typescript")).toEqual(["cm-sem-constant"]);
  });

  it("keeps static types italic in other languages", () => {
    expect(token("class", ["static"], "python")).toContain("cm-sem-static");
  });

  it("leaves defaultLibrary colouring to other languages", () => {
    expect(token("function", ["defaultLibrary"], "python")).toContain("cm-sem-builtin");
  });
});

describe("Java contextual keywords", () => {
  const source = [
    "sealed interface Shape permits Circle, Square {}",
    "record Circle(double r) implements Shape {}",
    "non-sealed class Square implements Shape {}",
    "class T {",
    "  int area(Shape s, int yield, int when, int record) {",
    "    var a = 1;",
    "    yield = 2;",
    "    when = yield + when;",
    "    return switch (s) {",
    "      case Circle c when c.r() > 1 -> 3;",
    "      case Circle(double r) when r > 0 -> { yield -1; }",
    "      default -> { int x = record; yield x; }",
    "    };",
    "  }",
    "}",
  ];
  const doc = Text.of(source);
  const tree = javaLanguage.parser.parse(doc.toString());
  const words = (ranges: SemanticRange[]) =>
    ranges
      .filter((r) => r.className === "cm-sem-keyword")
      .map((r) => `${doc.lineAt(r.from).number}:${doc.sliceString(r.from, r.to)}`);

  it("colours them only where they are keywords, not names", () => {
    expect(words(javaKeywordRanges(tree, doc))).toEqual([
      "1:sealed",
      "1:permits",
      "2:record",
      "3:non-sealed",
      "6:var",
      "10:when",
      "11:when",
      "11:yield",
      "12:yield",
    ]);
  });

  it("colours them by their text, not by the name node's length", () => {
    const other = Text.of([
      "class T {",
      "  int f(Object o, int yields, int whenever) {",
      "    yields = 1;",
      "    return switch (o) {",
      "      case Integer i when whenever > 0 -> { yields++; yield whenever; }",
      "      default -> { yield 1; }",
      "    };",
      "  }",
      "}",
    ]);
    const ranges = javaKeywordRanges(javaLanguage.parser.parse(other.toString()), other);
    expect(ranges.map((r) => `${other.lineAt(r.from).number}:${other.sliceString(r.from, r.to)}`)).toEqual([
      "5:when",
      "5:yield",
      "6:yield",
    ]);
  });

  it("keeps them keywords over jdtls tokens", () => {
    const at = (line: number, word: string) => [line - 1, source[line - 1]!.indexOf(word), word.length];
    const data = [...at(1, "sealed"), 0, 0, ...at(3, "non-sealed"), 0, 0, ...at(6, "var"), 1, 0];
    const ranges = semanticRanges(
      doc,
      { tokenTypes: ["modifier", "type"], tokenModifiers: [], data },
      false,
      "java",
      tree,
    );
    expect(words(ranges)).toContain("3:non-sealed");
    expect(ranges.filter((r) => r.className.includes("cm-sem-type"))).toEqual([]);
    expect(
      semanticRanges(
        Text.of(["sealed"]),
        { tokenTypes: ["modifier"], tokenModifiers: [], data: [0, 0, 6, 0, 0] },
        false,
        "java",
      ),
    ).toEqual([{ from: 0, to: 6, className: "cm-sem-keyword" }]);
  });
});
