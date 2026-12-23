import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";

const token = (text: string, type: string, modifiers: string[] = [], rainbow = false) =>
  semanticRanges(
    Text.of([text]),
    {
      tokenTypes: [type],
      tokenModifiers: modifiers,
      data: [0, 0, text.length, 0, (1 << modifiers.length) - 1],
    },
    rainbow,
    "rust",
  )[0]?.className.split(" ");

describe("Rust semantic tokens", () => {
  it("gives macros and `self` RustRover's own colours over the generic ones", () => {
    expect(token("println", "macro")).toEqual(["cm-sem-macro", "cm-sem-rust-macro"]);
    expect(token("self", "selfKeyword")).toEqual(["cm-sem-keyword", "cm-sem-rust-self"]);
  });

  it("leaves other tokens alone", () => {
    expect(token("greet", "function")).not.toContain("cm-sem-rust-macro");
  });

  it("colours the standard library as RustRover: no Predefined colour but for primitive types", () => {
    expect(token("size_of", "function", ["defaultLibrary"])).toEqual(["cm-sem-function"]);
    expect(token("into", "method", ["defaultLibrary", "trait"])).toEqual([
      "cm-sem-function",
      "cm-sem-rust-trait-method",
    ]);
    expect(token("u32", "builtinType")).toEqual(["cm-sem-type", "cm-sem-builtin"]);
  });

  it("gives attributes the metadata colour and derives their trait's or macro's", () => {
    expect(token("test", "builtinAttribute", ["defaultLibrary"])).toEqual(["cm-sem-annotation"]);
    expect(token("Debug", "derive", ["defaultLibrary"])).toEqual(["cm-sem-rust-trait"]);
    expect(token("Error", "derive")).toEqual(["cm-sem-rust-macro"]);
  });

  it("colours a format string's placeholder braces and the variable it names (#10824)", () => {
    expect(token("{", "formatSpecifier")).toEqual(["cm-sem-rust-format-specifier"]);
    // `info!("terminated by {code}")`: the variable lies inside the string literal.
    expect(token("code", "variable")).toEqual(["cm-sem-variable"]);
    expect(token("count", "variable", ["mutable"])).toEqual(["cm-sem-variable", "cm-sem-mutable"]);
  });

  it("tells doc comments, enums, variants and traits apart", () => {
    expect(token("/// Docs", "comment", ["documentation"])).toEqual(["cm-sem-rust-doc-comment"]);
    expect(token("// Note", "comment")).toBeUndefined();
    expect(token("AppError", "enum")).toEqual(["cm-sem-type", "cm-sem-rust-enum"]);
    expect(token("Io", "enumMember")).toEqual(["cm-sem-constant", "cm-sem-rust-enum-variant"]);
    expect(token("Display", "interface")).toEqual(["cm-sem-type", "cm-sem-rust-trait"]);
  });

  it("gives rust-analyzer's const and const parameter tokens the Constant colour (#11176)", () => {
    // `const MAX_RETRIES: u32 = 3;` and its uses.
    expect(token("MAX_RETRIES", "const", ["constant", "declaration"])).toEqual([
      "cm-sem-constant",
      "cm-sem-declaration",
    ]);
    expect(token("MAX_RETRIES", "const", ["constant"])).toEqual(["cm-sem-constant"]);
    // `Self::MAX` of `impl Limits { const MAX: u32 = 8; }`.
    expect(token("MAX", "const", ["constant", "associated", "static"])).toEqual(["cm-sem-constant"]);
    // `u32::MAX`: no Predefined colour, as for the rest of the standard library.
    expect(token("MAX", "const", ["constant", "associated", "static", "defaultLibrary"])).toEqual(["cm-sem-constant"]);
    // `fn take<const N: usize>()`.
    expect(token("N", "constParameter", ["declaration"])).toEqual(["cm-sem-constant", "cm-sem-declaration"]);
    // Never a rainbow local.
    expect(token("N", "constParameter", [], true)).toEqual(["cm-sem-constant"]);
    expect(token("MAX_RETRIES", "const", ["constant"], true)).toEqual(["cm-sem-constant"]);
  });
});
