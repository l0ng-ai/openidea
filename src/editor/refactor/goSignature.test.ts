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
      hasComments: false,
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
      hasComments: false,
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

  it("reads parameters with comments beside them", () => {
    const parameters = (list: string) => {
      const header = parseGoDeclarationHeader(`func f(${list}) error {`, 0);
      return header && [header.parameters.map((p) => `${p.name} ${p.type}`), header.hasComments];
    };
    expect(parameters("\n\ta int, // first, (or not\n\tb string, // second\n")).toEqual([["a int", "b string"], true]);
    expect(parameters("\n\t// the a\n\ta int,\n\n\t/* the\n\tb */ b string,\n")).toEqual([["a int", "b string"], true]);
    expect(parameters("a, /* same */ b int /* both */, c/* tight */bool")).toEqual([
      ["a int", "b int", "c bool"],
      true,
    ]);
    expect(parameters("int /* id */, string // name\n,")).toEqual([["_0 int", "_1 string"], true]);
    expect(parameters(" /* nothing yet */ ")).toEqual([[], true]);
    expect(parameters("a int, /* gone */, b int")).toBeNull();
    expect(parameters("a int, b string")).toEqual([["a int", "b string"], false]);
  });

  it("reads a function without a body that ends in a comment", () => {
    expect(parseGoDeclarationHeader("func exit(code int) // in runtime\n", 0)).toEqual({
      name: "exit",
      parameters: [{ type: "int", name: "code", defaultValue: "", originalIndex: 0 }],
      returnType: "",
      hasComments: false,
    });
  });

  it("keeps comment markers in struct tags and the lines of a struct type", () => {
    const header = parseGoDeclarationHeader(
      'func f(s struct {\n\tu string `url:"http://x"` // the url\n\tn int\n}) {',
      0,
    );
    expect(header?.parameters.map((p) => p.type)).toEqual(['struct {\n\tu string `url:"http://x"` \n\tn int\n}']);
    const tag = parseGoDeclarationHeader('func f(s struct{ u string "a//b /* c */" }) {', 0);
    expect(tag?.parameters[0]?.type).toBe('struct{ u string "a//b /* c */" }');
    expect(tag?.hasComments).toBe(false);
  });

  it("finds the declaration under the caret, not a call", () => {
    expect(goDeclarationAtCaret(decl, 0)).toBe(0);
    expect(goDeclarationAtCaret(decl, 7)).toBe(0);
    const call = "func f() {\n\tCombine(first, second)\n}";
    expect(goDeclarationAtCaret(call, call.indexOf("Combine") + 2)).toBeNull();
  });
});
