import { describe, expect, it } from "vitest";
import { blankSwift } from "./swiftSource";
import { swiftTargets } from "./targets";

/** The blanked source with each run of spaces shown as one `_`. */
const code = (src: string) => {
  const out = blankSwift(src);
  expect(out).toHaveLength(src.length);
  return out.replace(/ +/g, "_");
};

describe("blankSwift", () => {
  it.each([
    ["a one-line string", String.raw`f("{ \" {") }`, "f(_)_}"],
    ["a multi-line string", 'f("""\n{ "a": {\n""") }', "f(_\n_\n_)_}"],
    ["a quote escaped in a multi-line string", 'f("""\n\\""" {\n""") }', "f(_\n_\n_)_}"],
    ["a raw string", `f(#"a"{"#) }`, "f(_)_}"],
    ["a raw string of one quote", `f(#"""#) }`, "f(_)_}"],
    ["a raw multi-line string", 'f(#"""\n""" {\n"""#) }', "f(_\n_\n_)_}"],
    ["a backslash in a raw string", String.raw`f(#"\"#) }`, "f(_)_}"],
    ["strings in an interpolation", String.raw`f("\(m.map { "\($0(1)){" })") }`, "f(_)_}"],
    ["an interpolation in a raw string", String.raw`f(#"\#(g("{"#)) \("#) }`, "f(_)_}"],
    ["an interpolation over lines", 'f("""\n\\(g(\n"{"\n)) {\n""") }', "f(_\n_\n_\n_\n_)_}"],
    ["a line comment", 'a // { " /*\nb', "a_\nb"],
    ["nested block comments", 'a /* { /* " */ { */ }', "a_}"],
    ["comment marks in a string", `f("/*", "//") }`, "f(_,_)_}"],
    ["a regex literal", `f(#/[/*]"{/#) }`, "f(_)_}"],
    ["a quoted name", "func `a { /* b`() }", "func_`_`()_}"],
    ["a comment mark in a bare regex literal", String.raw`let r = /^\/*{/ }`, "let_r_=_}"],
    ["quotes in a bare regex literal", `f(/"""/) } // {`, "f(_)_}_"],
    ["a regex literal after a keyword", String.raw`if /^\/*{/ { }`, "if_{_}"],
    ["a regex literal after a prefix operator", `f(!/{/, a ? /{/ : b)`, "f(!_,_a_?_:_b)"],
    ["a regex literal after a comment", String.raw`f(/* { */ /\/*{/) }`, "f(_)_}"],
    ["parentheses in a regex literal", String.raw`f(/(a)[)]\)"{/) }`, "f(_)_}"],
    ["an escaped end in an extended regex literal", String.raw`f(#/a\/#[/*]{/#) }`, "f(_)_}"],
    ["an extended regex literal over lines", 'f(#/\n{ "\n/#) }', "f(_\n_\n_)_}"],
    ["no division", `x = a / b { c / d }`, "x_=_a_/_b_{_c_/_d_}"],
    ["no operator passed to a call", `f(1, /) { g(2, /) }`, "f(1,_/)_{_g(2,_/)_}"],
    ["CRLF line ends", 'f("""\r\n{\r\n""") }', "f(_\n_\n_)_}"],
  ])("blanks %s", (_, src, blanked) => {
    expect(code(src)).toBe(blanked);
  });

  it.each([
    ["a comment being typed", "a /* b {\n}"],
    ["an extended regex literal being typed", "f(#/ab {\n}\nf(1)"],
    ["a division after a forced unwrap", "guard n!/2 > 0 else { return c(x/y) }"],
    ["an operator passed before other arguments", "apply(/, 8) { print($0/2) }"],
    ["a string being typed", `f("abc {\n}`],
    ["an interpolation being typed", `f("\\(abc {\n}`],
  ])("keeps %s and the lines after it", (_, src) => {
    expect(blankSwift(src)).toBe(src);
  });

  it("blanks to the end of the file after an open multi-line string", () => {
    expect(code('a """\n{')).toBe("a_\n_");
  });
});

describe("swiftTargets", () => {
  const paths = (body: string) => swiftTargets(`import Testing\n${body}`).map((t) => t.path.join("."));

  it.each([
    ["a multi-line string", 'let a = """\n    { "a": {\n    """'],
    ["a closing brace in a multi-line string", 'let a = """\n    }\n    """'],
    ["a raw string", `let a = #"a"{"#`],
    ["a block comment", "/* { */"],
    ["a quote in a bare regex literal", `if s.contains(/"/) { // {\n    }`],
    ["a comment mark in a bare regex literal", String.raw`let r = /^\/*a/`],
    ["a block comment over lines", "/*\n    }\n    */"],
  ])("finds the tests after %s", (_, literal) => {
    expect(
      paths(`struct S {\n  @Test func t() {\n    ${literal}\n  }\n  @Test func u() {}\n}\n@Test func v() {}`),
    ).toEqual(["S", "S.t", "S.u", "v"]);
  });

  it("finds no target named after what follows a quoted type", () => {
    expect(paths("extension `Foo` where T: Equatable {\n  @Test func t() {}\n}")).toEqual([]);
  });

  it("takes XCTest methods without parameters only", () => {
    const xctest = `class A: XCTestCase {\n  func testRow(_ s: String) { check("a") }\n  func testAll() { testRow("b") }\n}`;
    expect(swiftTargets(`import XCTest\n${xctest}`).map((t) => t.name)).toEqual(["A", "A.testAll"]);
  });

  it("finds no tests in comments and strings", () => {
    expect(paths('/*\n@Test func a() {}\n*/\nlet s = """\n@Test func b() {}\n"""\n@Test func c() {}')).toEqual(["c"]);
  });
});
