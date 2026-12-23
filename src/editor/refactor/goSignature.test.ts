import { describe, expect, it } from "vitest";
import { goDeclarationAtCaret, goNewSignature, parseGoDeclarationHeader, parseGoParameters } from "./goSignature";

describe("Go change signature", () => {
  const decl = "func Combine(first, second string) (Result, error) {\n}";

  it("reads a declaration's name, parameters and results", () => {
    const header = parseGoDeclarationHeader(decl, 0);
    expect(header).toEqual({
      name: "Combine",
      parameters: [
        { type: "string", name: "first", defaultValue: "", originalIndex: 0 },
        { type: "string", name: "second", defaultValue: "", originalIndex: 1 },
      ],
      returnType: "(Result, error)",
    });
    expect(goNewSignature(header!.parameters.slice(0, 1), header!.returnType)).toBe(
      "func(first string) (Result, error)",
    );
  });

  it("reads methods, unnamed parameters and complex types", () => {
    const method = 'func (o *builder) Label() string {\n\treturn ""\n}';
    expect(parseGoDeclarationHeader(method, 0)).toEqual({
      name: "Label",
      parameters: [],
      returnType: "string",
    });
    expect(parseGoParameters("int, string")).toEqual([
      { type: "int", name: "_0", defaultValue: "", originalIndex: 0 },
      { type: "string", name: "_1", defaultValue: "", originalIndex: 1 },
    ]);
    expect(parseGoParameters("_, x *T")).toEqual([
      { type: "*T", name: "_0", defaultValue: "", originalIndex: 0 },
      { type: "*T", name: "x", defaultValue: "", originalIndex: 1 },
    ]);
    expect(parseGoParameters("a map[string]int, b ...any")).toEqual([
      { type: "map[string]int", name: "a", defaultValue: "", originalIndex: 0 },
      { type: "...any", name: "b", defaultValue: "", originalIndex: 1 },
    ]);
    const text = "func f(a map[string]int) func() error {\n}";
    expect(parseGoDeclarationHeader(text, 0)?.returnType).toBe("func() error");
  });

  it("finds the declaration under the caret, not a call", () => {
    expect(goDeclarationAtCaret(decl, 0)).toBe(0);
    expect(goDeclarationAtCaret(decl, 7)).toBe(0);
    const call = "func f() {\n\tCombine(first, second)\n}";
    expect(goDeclarationAtCaret(call, call.indexOf("Combine") + 2)).toBeNull();
  });
});
