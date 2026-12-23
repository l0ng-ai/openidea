import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { javaLanguage } from "@codemirror/lang-java";
import { semanticRanges } from "../index";
import { javaDeclarationRanges } from "./declarations";

const SRC = `class A {
  private int count, total = 1;
  static String name;
  private final int code = 0;
  final static long SERIAL = 1L;
  public static final int MAX = 10;
  A() {}
  static void helper() { int local = 0; count = local; }
  <T> T id(T t) { return t; }
  enum Level { LOW, HIGH(2) { void f() {} }; Level() {} }
  interface I { int C = 1; void m(); static void s() {} }
}`;

const tree = javaLanguage.parser.parse(SRC);
const doc = Text.of(SRC.split("\n"));
const named = (ranges: Array<{ from: number; to: number; className: string }>) =>
  Object.fromEntries(ranges.map((r) => [SRC.slice(r.from, r.to), r.className]));

describe("javaDeclarationRanges", () => {
  it.each([
    "class A { void (){} }",
    "class A { () {} }",
    "class A { static int = 1; }",
    "class A { int x, = 2; }",
    "interface I { int = 1; }",
    "record R() { void (){} }",
  ])("does not color zero-width recovery nodes in %j", (source) => {
    const ranges = javaDeclarationRanges(javaLanguage.parser.parse(source));
    expect(ranges.filter((range) => range.from >= range.to)).toEqual([]);
  });

  it("colours declaration names as jdtls does, and nothing else", () => {
    expect(named(javaDeclarationRanges(tree))).toEqual({
      count: "cm-sem-property cm-sem-declaration cm-sem-java-instance-field",
      total: "cm-sem-property cm-sem-declaration cm-sem-java-instance-field",
      name: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-static-field",
      code: "cm-sem-property cm-sem-declaration cm-sem-java-instance-final-field",
      SERIAL: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-constant",
      MAX: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-constant",
      A: "cm-sem-function cm-sem-declaration",
      helper: "cm-sem-function cm-sem-static cm-sem-declaration",
      id: "cm-sem-function cm-sem-declaration",
      LOW: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-constant",
      HIGH: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-constant",
      f: "cm-sem-function cm-sem-declaration",
      Level: "cm-sem-function cm-sem-declaration",
      C: "cm-sem-property cm-sem-static cm-sem-declaration cm-sem-java-constant",
      m: "cm-sem-function cm-sem-declaration",
      s: "cm-sem-function cm-sem-static cm-sem-declaration",
    });
  });

  it("is shown without server tokens and gives way to them", () => {
    const empty = { data: [], tokenTypes: [], tokenModifiers: [] };
    expect(named(semanticRanges(doc, empty, false, "java", tree)).count).toBe(
      "cm-sem-property cm-sem-declaration cm-sem-java-instance-field",
    );
    // A jdtls token over `count` (line 1, col 14) replaces the fallback.
    const tokens = { data: [1, 14, 5, 0, 0], tokenTypes: ["property"], tokenModifiers: [] };
    const count = semanticRanges(doc, tokens, false, "java", tree).filter((r) => SRC.slice(r.from, r.to) === "count");
    expect(count.map((r) => r.className)).toEqual(["cm-sem-property cm-sem-java-instance-field"]);
  });

  it("matches the classes of jdtls's own declaration tokens", () => {
    // MAX (line 5, col 26), C (line 10, col 20) and the enum constant LOW (line 9, col 15), as jdtls sends them;
    // IDEA colours `static final` fields as static fields.
    const mods = ["static", "readonly", "declaration"];
    const tokens = {
      data: [5, 26, 3, 0, 7, 10, 20, 1, 0, 7, 9, 15, 3, 1, 7],
      tokenTypes: ["property", "enumMember"],
      tokenModifiers: mods,
    };
    const fallback = named(javaDeclarationRanges(tree));
    const server = named(semanticRanges(doc, tokens, false, "java", tree).filter((r) => !("source" in r)));
    expect(server).toEqual({ MAX: fallback.MAX, C: fallback.C, LOW: fallback.LOW });
  });
});
