import "./index";
import { describe, expect, it } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { completedSyntaxState } from "@/test/syntax";
import { languageSemantics, semanticRanges } from "../index";

const rust = await loadSupport(findLanguageDescription("Rust", "lib.rs")!);

describe("Rust Generate", () => {
  function rangeOf(source: string) {
    const anchor = source.indexOf("|");
    const doc = source.replace("|", "");
    const head = doc.includes("|") ? doc.indexOf("|") : anchor;
    const state = completedSyntaxState(
      EditorState.create({ doc: doc.replace("|", ""), selection: { anchor, head }, extensions: [rust!] }),
    );
    const range = languageSemantics("rust")?.generateRange?.(state);
    return range && state.sliceDoc(range.from, range.to);
  }

  it("keeps the start at the struct name and covers the fields for rust-analyzer's getter assist", () => {
    expect(rangeOf("mod m { pub struct |User<T> { id: u32, data: T } struct Next; }")).toBe(
      "User<T> { id: u32, data: T }",
    );
    expect(rangeOf("struct Us|er { id: u32 }")).toBe("er { id: u32 }");
    expect(rangeOf("struct |User| { id: u32 }")).toBe("User { id: u32 }");
  });

  it.each([
    "|struct User { id: u32, name: String }|",
    "|    struct User { id: u32, name: String }\n|",
    "|#[derive(Debug)]\nstruct User { id: u32, name: String }|",
    "struct User { i|d: u32, name: String }",
    "struct User { |id: u32|, name: String }",
    "struct User { id: u32, |name: String }",
    "struct User { id: u32, name: String } impl Us|er {}",
    "struct User { id: u32, name: String } impl User {} impl User {\n|\n}",
    "mod inner { #[derive(Debug)] struct User { id: u32, name: String } #[cfg(test)] impl User { | } }",
    "impl User { | } struct User { id: u32, name: String }",
  ])("asks for the struct actions from %s", (source) => {
    expect(rangeOf(source)).toBe("User { id: u32, name: String }");
  });

  it("matches lifetime, bounded type and const parameters", () => {
    expect(
      rangeOf(
        "struct S<'a, T: Copy, const N: usize> { x: &'a [T; N] } impl<'a, T: Copy, const N: usize> S<'a,T,N> { | }",
      ),
    ).toBe("S<'a, T: Copy, const N: usize> { x: &'a [T; N] }");
  });

  it("resolves a generic impl inside the same module", () => {
    expect(rangeOf("struct S { x: u32 } mod m { struct S<T> { y: T } impl<T> S<T> { | } }")).toBe("S<T> { y: T }");
  });

  it.each([
    "struct S<T> { x:T } impl S<u8> { | }",
    "struct S<T> { x:T } impl<U> S<U> { | }",
    "impl Trait for User { | } struct User { id: u32 }",
    "mod a { struct User { id: u32 } } mod b { impl User { | } }",
    "struct User { id: u32 } impl other::User { | }",
    "struct User { id: u32 } impl User { |",
    "struct |User { id: u32|, name: String }",
    "|struct Id; struct User { id: u32 }|",
    "struct Id|(u32);",
    "struct Un|it;",
    "struct Em|pty {}",
    "struct Un|finished { id: u32,",
    "enum Kind { Us|er { id: u32 } }",
  ])("keeps the original range for %s", (source) => {
    expect(rangeOf(source)).toBeUndefined();
  });
});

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
