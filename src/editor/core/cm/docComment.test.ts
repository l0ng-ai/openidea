import { afterEach, describe, expect, it } from "vitest";
import { resetCodeTemplate, saveCodeTemplate } from "@/features/templates/files/store";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo, history } from "@codemirror/commands";
import { java } from "@codemirror/lang-java";
import { languages } from "@codemirror/language-data";
import {
  enterInBlockComment,
  enterInDocComment,
  enterInDocstring,
  cDocTags,
  javaDocTags,
  jsDocTags,
  phpDocTags,
  phpVarDocTarget,
  spaceInPhpDocComment,
  pythonDocStub,
  type PythonDocFormat,
} from "./docComment";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const slashStar = EditorState.languageData.of(() => [
  { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
]);
const hash = EditorState.languageData.of(() => [{ commentTokens: { line: "#" } }]);
/** What Lezer PHP reports right after `<?php\n/**`: the HTML around it. */
const html = EditorState.languageData.of(() => [{ commentTokens: { block: { open: "<!--", close: "-->" } } }]);

/** `|` marks the caret. */
function enter(text: string, language = "php", tokens = slashStar) {
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(at),
      extensions: [tokens, history()],
    }),
  });
  views.push(view);
  const handled = enterInDocComment(language)(view);
  const s = view.state;
  const caret = s.selection.main.head;
  return { handled, view, text: s.doc.sliceString(0, caret) + "|" + s.doc.sliceString(caret) };
}

describe("Enter after /**", () => {
  it("lists a PHP function's parameters and return type, caret on the summary line", () => {
    const r = enter("/**|\nfunction f(int $a, $b): string {}\n/**\n * old\n */\nfunction g() {}");
    expect(r.handled).toBe(true);
    expect(r.text).toBe(
      "/**\n * |\n * @param int $a\n * @param $b\n * @return string\n */\nfunction f(int $a, $b): string {}\n/**\n * old\n */\nfunction g() {}",
    );
    undo(r.view);
    expect(r.view.state.doc.toString()).toBe(
      "/**\nfunction f(int $a, $b): string {}\n/**\n * old\n */\nfunction g() {}",
    );
  });

  it("uses the indentation of the /** line inside a class", () => {
    expect(
      enter("class A {\n    /**|\n    public static function make(?array $o = [], string ...$rest): ?static {}\n}")
        .text,
    ).toBe(
      "class A {\n    /**\n     * |\n     * @param ?array $o\n     * @param string ...$rest\n     * @return ?static\n     */\n    public static function make(?array $o = [], string ...$rest): ?static {}\n}",
    );
  });

  it("gives constructors and void methods no @return; promoted parameters keep their type", () => {
    expect(phpDocTags("public function __construct(private int $a, #[Attr] readonly Foo&Bar $b) {}")).toEqual([
      "@param int $a",
      "@param Foo&Bar $b",
    ]);
    expect(phpDocTags("function __construct(public private(set) string $a, protected(set) int $b = 1) {}")).toEqual([
      "@param string $a",
      "@param int $b",
    ]);
    expect(phpDocTags("function run(array &$x = array(1, 2), &$y): void {}")).toEqual(["@param array $x", "@param $y"]);
    expect(phpDocTags("abstract protected function find(int|string $id): ?Model;")).toEqual([
      "@param int|string $id",
      "@return ?Model",
    ]);
  });

  it("closes the comment with an empty summary above anything else, and in other /* */ languages", () => {
    expect(enter("/**|\nclass A {}").text).toBe("/**\n * |\n */\nclass A {}");
    expect(enter("  /**|\n\nconst x = 1;", "javascript").text).toBe("  /**\n   * |\n   */\n\nconst x = 1;");
    expect(enter('/**|\nfunction f(a = "x", ...b) { return a; }', "javascript").text).toBe(
      '/**\n * |\n * @param {string} a\n * @param ...b\n * @returns\n */\nfunction f(a = "x", ...b) { return a; }',
    );
    expect(enter("/**|\nfunction f(a):{x:number}{ return a; }", "typescript").text).toBe(
      "/**\n * |\n * @param a\n * @returns\n */\nfunction f(a):{x:number}{ return a; }",
    );
    expect(enter('/**|\nfunction f(a = "x") { return a; }', "typescriptreact").text).toBe(
      '/**\n * |\n * @param a\n * @returns\n */\nfunction f(a = "x") { return a; }',
    );
  });

  it.each([
    [
      "php",
      "function wrap(string $s, string $open = '(', string $close = ')'): string {}",
      ["@param string $s", "@param string $open", "@param string $close", "@return string"],
    ],
    [
      "php",
      "function f(int $a, // the first (of two\n  int $b): int {}",
      ["@param int $a", "@param int $b", "@return int"],
    ],
    ["javascript", 'function f(a = ")", b = 1) {}', ["@param {string} a", "@param {number} b"]],
    ["typescript", "function f(a: string /* :) */, b = '}'): string {", ["@param a", "@param b", "@returns"]],
    ["javascript", 'function f(re = /[/"]/, b = "x") {}', ["@param re", "@param {string} b"]],
    ["javascript", "function f(url, re = /^https?:\\/\\//) {}", ["@param url", "@param re"]],
    [
      "typescript",
      "constructor(\n  /** The indent (columns), if any. */\n  readonly indent: number,\n  // Its text.\n  text: string,\n) {",
      ["@param indent", "@param text"],
    ],
    [
      "javascript",
      'function f(cb = (s) => /"/.test(s), res = [/"/, /x/], b = "x") {}',
      ["@param cb", "@param {Array} res", "@param {string} b"],
    ],
    [
      "javascript",
      "function f(a) { g('x'/* one */, 1); if (a) return a; h('y'/* two */, 2); }",
      ["@param a", "@returns"],
    ],
    ["java", 'int f(@Named(")") int a, /* in, ms */ int b) {', ["@param a", "@param b", "@return"]],
    [
      "java",
      '@Operation(description = """\n  See "[docs](https://example.com)".\n  """)\nint f(int a) {',
      ["@param a", "@return"],
    ],
    [
      "cpp",
      "int f(char open = '(', int n = 1'000, int m = 2'000);",
      ["@param open", "@param n", "@param m", "@return"],
    ],
    ["cpp", 'void f(const char *q = R"x(")")x", int n = 0);', ["@param q", "@param n"]],
    ["cpp", "void f(const Event /*event*/, unsigned int /*flags*/ = 0, const char /*buf*/[16]) {", []],
    ["c", "void f(int a, // in\n  int b // out (may be 0)\n);", ["@param a", "@param b"]],
    ["cpp", "void f(_In_ HINSTANCE /*app*/, _In_opt_ HINSTANCE, _In_ LPWSTR cmd /*line*/);", ["@param cmd"]],
    ["c", "void f(int a /* in */, sqlite3 **db /* out, may be 0 */\n);", ["@param a", "@param db"]],
  ])("reads no brackets or commas inside literals and comments of a %s signature: %s", (language, code, tags) => {
    expect(enter(`/**|\n${code}`, language).text).toBe(
      `/**\n * |\n${tags.map((t) => ` * ${t}\n`).join("")} */\n${code}`,
    );
  });

  it("lists nothing when another comment comes first", () => {
    for (const comment of ["/** Adds. */", "// Adds."])
      expect(enter(`/**|\n\n${comment}\nfunction f(a) {}`, "javascript").text).toBe(
        `/**\n * |\n */\n\n${comment}\nfunction f(a) {}`,
      );
  });

  it("only breaks the line in an existing doc block, after other text, or without /* */ comments", () => {
    expect(enter("/**|\n * old\n */\nfunction f() {}").handled).toBe(false);
    expect(enter("$a = 1; /**|").handled).toBe(false);
    expect(enter("/** x|").handled).toBe(false);
    expect(enter("/**|", "python", hash).handled).toBe(false);
  });
});

describe("Enter after /// in Java", () => {
  const enterJava = (text: string) => enter(text, "java", java().extension);
  const METHOD = "    int f(String a, int b) throws IOException;\n}";

  it("lists the declaration's tags on /// lines, caret on the summary line", () => {
    const expected = `interface A {\n    /// |\n    /// @param a\n    /// @param b\n    /// @return\n    /// @throws IOException\n${METHOD}`;
    for (const typed of ["///|", "/// |", "///|  "]) {
      const r = enterJava(`interface A {\n    ${typed}\n${METHOD}`);
      expect(r.text, typed).toBe(expected);
      undo(r.view);
      expect(r.view.state.doc.toString()).toBe(`interface A {\n    ${typed.replace("|", "")}\n${METHOD}`);
    }
    expect(enterJava("///|\nrecord P<T>(int x) {}").text).toBe(
      "/// |\n/// @param x\n/// @param <T>\nrecord P<T>(int x) {}",
    );
  });

  it("adds nothing without tags, with text, inside a comment or in other languages", () => {
    const f = "class A {\n@X public A(int a) {}\n}";
    expect(enterJava(f.replace("@X", "///|\n@X")).handled).toBe(true);
    for (const text of [
      "///|\nclass A {}",
      "///|",
      f.replace("@X", "/// Summary|\n@X"),
      f.replace("@X", "//|/\n@X"),
      f.replace("@X", "////|\n@X"),
      f.replace("@X", "/// Summary\n///|\n@X"),
      f.replace("@X", "///|\n/// @param a the a\n@X"),
    ])
      expect(enterJava(text).handled, text).toBe(false);
    expect(enter("///|\nint f(int a);", "cpp").handled).toBe(false);
  });

  it("adds nothing above code that only looks like a declaration, or in a text block", () => {
    for (const text of [
      "enum Color {\n    ///|\n    RED(255, 0, 0);\n}",
      "class A { void f() {\n    ///|\n    if (ready) {}\n} }",
      "class A { void f() {\n    ///|\n    work(a, b);\n} }",
      'class A { String s = """\n    ///|\n    int f(int a);\n    """; }',
    ])
      expect(enterJava(text).handled, text).toBe(false);
  });
});

/** Enter through `enterInBlockComment`, in a parsed Java document. */
function enterBlock(text: string) {
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(at),
      extensions: [java()],
    }),
  });
  views.push(view);
  const handled = enterInBlockComment(view);
  const s = view.state;
  const caret = s.selection.main.head;
  return { handled, text: s.doc.sliceString(0, caret) + "|" + s.doc.sliceString(caret) };
}

describe("Enter after /** in PHP files and C / C++", () => {
  it("closes the stub in a PHP file where the parser reports HTML comments", () => {
    const r = enter("<?php\n/**|\nfunction add(int $a, int $b): int { return $a + $b; }", "php", html);
    expect(r.text).toBe(
      "<?php\n/**\n * |\n * @param int $a\n * @param int $b\n * @return int\n */\nfunction add(int $a, int $b): int { return $a + $b; }",
    );
  });

  it("lists a C or C++ function's parameters and return value", () => {
    expect(enter("<p>/**|</p>", "html", html).handled).toBe(false);
    expect(enter("/**|\nint add(int a, int b) { return a + b; }", "c").text).toBe(
      "/**\n * |\n * @param a\n * @param b\n * @return\n */\nint add(int a, int b) { return a + b; }",
    );
    expect(cDocTags("static const char *name(const struct S *s, size_t n[]);")).toEqual([
      "@param s",
      "@param n",
      "@return",
    ]);
    expect(cDocTags("void run(void) {}")).toEqual([]);
    expect(cDocTags("void *alloc(size_t size, int flags = 0) {}")).toEqual(["@param size", "@param flags", "@return"]);
    expect(cDocTags("template <typename T> std::vector<T> Box<T>::take(const T &x, ...) const {")).toEqual([
      "@param x",
      "@return",
    ]);
    expect(cDocTags("explicit Widget(int w) : w_(w) {}")).toEqual(["@param w"]);
    expect(cDocTags("Widget(int w) {}")).toEqual(["@param w"]);
    expect(cDocTags("struct S { int a; };")).toEqual([]);
    expect(cDocTags("return add(a, b);")).toEqual([]);
    expect(cDocTags('printf("%d", x);')).toEqual([]);
  });

  it.each([
    ["void f(unsigned int, const Foo, struct S, const ns::Foo &, long long, char *const, Args &&...);", []],
    ["void f(std::map<int, Foo>, const std::vector<int>, [[maybe_unused]] Foo);", []],
    [
      "void f(unsigned flags, const Foo foo, struct S s, ns::Foo &&ref, char *const p, Args &&...args);",
      ["@param flags", "@param foo", "@param s", "@param ref", "@param p", "@param args"],
    ],
    [
      "void f([[maybe_unused]] int n, std::enable_if_t<N == 1, int> m, const std::map<int, Foo>&byId);",
      ["@param n", "@param m", "@param byId"],
    ],
  ])("lists only the named parameters of %s", (code, tags) => {
    expect(cDocTags(code)).toEqual(tags);
  });

  it.each([
    ["void f(int (*cmp)(int, int), int n);", ["@param cmp", "@param n"]],
    [
      "void f(int (*const table[4])(void), int (&row)[3], int (Foo::*method)(int) const);",
      ["@param table", "@param row", "@param method"],
    ],
    ["void f(void (^done)(int code), void (*)(int code), int (*)[3]);", ["@param done"]],
    ["void f(std::function<void (*(int))(int)> make, void (*cb)(int) = nullptr);", ["@param make", "@param cb"]],
    ["void f(decltype((*fn)()) result, int each(int (*inner)(int)), int n);", ["@param result", "@param n"]],
  ])("names function pointers and pointers to arrays in %s", (code, tags) => {
    expect(cDocTags(code)).toEqual(tags);
  });

  it.each([
    "unsigned f(int a);",
    "static long f(int a) {",
    "short f(int a);",
    "unsigned long long f(int a);",
    "virtual int f(int a) const = 0;",
    "int f(int a) const noexcept override final;",
    "virtual int f(int a) = 0;",
  ])("adds @return to %s", (code) => {
    expect(cDocTags(code)).toEqual(["@param a", "@return"]);
  });

  it("adds no @return to a deleted constructor, and nothing to a variable", () => {
    expect(cDocTags("Widget(const Widget &other) = delete;")).toEqual(["@param other"]);
    expect(cDocTags("unsigned x = f(a);")).toEqual([]);
    expect(cDocTags("static unsigned count(0);")).toEqual([]);
    expect(cDocTags('std::string s("a", n);')).toEqual([]);
    expect(cDocTags("unsigned (*f)(int a);")).toEqual([]);
  });
});

describe("Enter in a /* */ comment", () => {
  it("starts the new line with a leading asterisk aligned under the comment's", () => {
    expect(enterBlock("/**\n * xxxx|\n **/\nclass A {}").text).toBe("/**\n * xxxx\n * |\n **/\nclass A {}");
    expect(enterBlock("class A {\n    /**\n     * a|b\n     */\n}").text).toBe(
      "class A {\n    /**\n     * a\n     * |b\n     */\n}",
    );
    expect(enterBlock("class A {\n  /* note|\n  */\n}").text).toBe("class A {\n  /* note\n   * |\n  */\n}");
  });

  it("keeps the closing */ on its own line", () => {
    expect(enterBlock("/** summary |*/\nclass A {}").text).toBe("/** summary\n * |\n */\nclass A {}");
  });

  it("leaves Enter alone outside a comment, before its asterisk, and in a string", () => {
    expect(enterBlock("/* a */ int x;|").handled).toBe(false);
    expect(enterBlock("/**\n|  * a\n */").handled).toBe(false);
    expect(enterBlock('class A { String s = "/* x|"; }').handled).toBe(false);
    expect(enterBlock("// a /* b|").handled).toBe(false);
  });
});

describe("JavaScript / TypeScript documentation stub tags", () => {
  it("lists parameters, and @returns for a declared non-void result", () => {
    expect(jsDocTags("function sum(a: number, b: number): number { return a+b; }")).toEqual([
      "@param a",
      "@param b",
      "@returns",
    ]);
    expect(jsDocTags("export async function load(url, ...rest) {")).toEqual(["@param url", "@param ...rest"]);
    expect(jsDocTags("const f = async (x: Map<string, number>, y = 2): Promise<void> => {")).toEqual([
      "@param x",
      "@param y",
    ]);
    expect(jsDocTags("  private static parse<T>(input: string): T {")).toEqual(["@param input", "@returns"]);
    expect(jsDocTags("constructor(private readonly db: Db) {")).toEqual(["@param db"]);
  });

  it("adds the {type} of a default value in JavaScript only", () => {
    const f = 'function f(name = "x", n = 3, ok = true, list = [], opts = {}, m = new Map(), other) {}';
    expect(jsDocTags(f, true)).toEqual([
      "@param {string} name",
      "@param {number} n",
      "@param {boolean} ok",
      "@param {Array} list",
      "@param {Object} opts",
      "@param {Map} m",
      "@param other",
    ]);
    expect(jsDocTags(f)).toEqual([
      "@param name",
      "@param n",
      "@param ok",
      "@param list",
      "@param opts",
      "@param m",
      "@param other",
    ]);
  });

  it("names destructured parameters options and keeps the ... of rest parameters", () => {
    expect(jsDocTags('function f({ a = "x", b } = {}, [c, d], ...args) {}', true)).toEqual([
      "@param {Object} options",
      "@param options1",
      "@param ...args",
    ]);
    expect(jsDocTags("function f({ a, b }: Opts, ...args: string[]) {}")).toEqual(["@param options", "@param ...args"]);
  });

  it("adds @returns when the body returns a value", () => {
    expect(jsDocTags("function f(a) { if (a) { return a; } }")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("const f = function (a) { return a; }")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("const f = (a, b) => a + b;")).toEqual(["@param a", "@param b", "@returns"]);
    expect(jsDocTags("export const f = x => x * 2;")).toEqual(["@param x", "@returns"]);
    expect(jsDocTags("  async load(url) { return fetch(url); }")).toEqual(["@param url", "@returns"]);
  });

  it("leaves out @returns without a result, for nested returns and for constructors", () => {
    expect(jsDocTags("function f(a) { if (a) { return; } }")).toEqual(["@param a"]);
    expect(jsDocTags("const f = async x => { await x; };")).toEqual(["@param x"]);
    expect(jsDocTags("function f(a) { const s = 'return 1'; // return 2\n}")).toEqual(["@param a"]);
    expect(
      jsDocTags(
        "function f(a) { const g = () => { return 1; }; a.map(function (x) { return x; }); ({ m() { return 1; } }); }",
      ),
    ).toEqual(["@param a"]);
    expect(jsDocTags("constructor(a, b = 1) { this.a = a; return; }", true)).toEqual(["@param a", "@param {number} b"]);
    expect(jsDocTags("  set value(v: number) { this.v = v; }")).toEqual(["@param v"]);
  });

  it("reads object literal return types", () => {
    expect(jsDocTags("m(a):{ok:boolean}{ return a; }")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("function f(a):{x:number}{")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("function f(a): { x: number } {")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("const f = (a): {x: 1} => a;")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("function f(a): A | { x: () => void } {")).toEqual(["@param a", "@returns"]);
    expect(jsDocTags("function f(a): Promise<void> { return g(a); }")).toEqual(["@param a"]);
  });

  it("counts a return inside for await", () => {
    expect(jsDocTags("async function f(xs) { for await (const x of xs) { return x; } }")).toEqual([
      "@param xs",
      "@returns",
    ]);
  });

  it("finds nothing for calls and statements", () => {
    expect(jsDocTags("foo(a, b);")).toEqual([]);
    expect(jsDocTags("if (x) {")).toEqual([]);
    expect(jsDocTags("const x = 1;")).toEqual([]);
  });
});

describe("Python docstring stub", async () => {
  const python = await languages.find((mode) => mode.name === "Python")!.load();
  const stub = (header: string, body: string[], format: PythonDocFormat, types = false) => {
    const text = [header, ...body].join("\n");
    return pythonDocStub(text, python.language.parser.parse(text).topNode.firstChild!, format, types);
  };
  const header = "def greet(self, name: str, *args, times=2, **kw) -> str:";
  const body = [
    "    if not name:",
    "        raise ValueError('empty')",
    "    def inner():",
    "        raise KeyError",
    "    raise errors.GreetError from None",
    "    raise",
    "    return name",
  ];

  it("lists parameters (not self), their types, the return value and raised exceptions in reST", () => {
    expect(stub(header, body, "rest", true)).toEqual([
      ":param name:",
      ":type name: str",
      ":param args:",
      ":param times:",
      ":param kw:",
      ":return:",
      ":rtype: str",
      ":raises ValueError:",
      ":raises errors.GreetError:",
    ]);
    expect(stub("def __init__(self, x):", [], "rest")).toEqual([":param x:"]);
    expect(stub("async def run() -> None:", [], "rest")).toEqual([]);
  });

  it("reads non-ASCII names, strings and lambdas in parameters, and raise after a colon", () => {
    expect(
      stub(
        "def größe(self, maß: int, s='a,b', t=\")\", key=lambda a, b: a, *, ä=1) -> int:",
        ["    if maß: raise MyÄrger()", "    raise ÄError", "    raise größe_fehler"],
        "rest",
        true,
      ),
    ).toEqual([
      ":param maß:",
      ":type maß: int",
      ":param s:",
      ":param t:",
      ":param key:",
      ":param ä:",
      ":return:",
      ":rtype: int",
      ":raises MyÄrger:",
      ":raises ÄError:",
      ":raises größe_fehler:",
    ]);
  });

  it("writes Epytext, Google and NumPy sections", () => {
    const h = "def f(a, b) -> int:";
    const raising = ["    raise ValueError"];
    expect(stub(h, raising, "epytext", true)).toEqual([
      "@param a:",
      "@param b:",
      "@return:",
      "@rtype: int",
      "@raise ValueError:",
    ]);
    expect(stub(h, raising, "google", true)).toEqual([
      "",
      "Args:",
      "    a:",
      "    b:",
      "",
      "Returns:",
      "    int:",
      "",
      "Raises:",
      "    ValueError:",
    ]);
    expect(stub(h, raising, "numpy", true)).toEqual([
      "",
      "Parameters",
      "----------",
      "a",
      "b",
      "",
      "Returns",
      "-------",
      "int",
      "",
      "Raises",
      "------",
      "ValueError",
    ]);
    expect(stub(h, raising, "plain")).toEqual([]);
    expect(stub("def g(self) -> None:", [], "google")).toEqual([]);
  });

  it("leaves annotations out of the stub while type placeholders are off", () => {
    expect(stub(header, body, "rest")).toEqual([
      ":param name:",
      ":param args:",
      ":param times:",
      ":param kw:",
      ":return:",
      ":raises ValueError:",
      ":raises errors.GreetError:",
    ]);
    expect(stub("def f(a: int, b) -> str:", [], "epytext")).toEqual(["@param a:", "@param b:", "@return:"]);
    expect(stub("def f(a: int, b) -> str:", [], "google")).toEqual([
      "",
      "Args:",
      "    a:",
      "    b:",
      "",
      "Returns:",
      "",
    ]);
    expect(stub("def f(a: int, b) -> str:", [], "numpy")).toEqual([
      "",
      "Parameters",
      "----------",
      "a",
      "b",
      "",
      "Returns",
      "-------",
      "",
    ]);
  });

  it("writes annotated parameters and returns in Epytext, Google and NumPy", () => {
    const h = "def f(id: int = 0, *args: str, **kwargs: Any) -> list[int]:";
    expect(stub(h, [], "epytext", true)).toEqual([
      "@param id:",
      "@type id: int",
      "@param args:",
      "@type args: str",
      "@param kwargs:",
      "@type kwargs: Any",
      "@return:",
      "@rtype: list[int]",
    ]);
    expect(stub(h, [], "google", true)).toEqual([
      "",
      "Args:",
      "    id (int):",
      "    args (str):",
      "    kwargs (Any):",
      "",
      "Returns:",
      "    list[int]:",
    ]);
    expect(stub(h, [], "numpy", true)).toEqual([
      "",
      "Parameters",
      "----------",
      "id : int",
      "args : str",
      "kwargs : Any",
      "",
      "Returns",
      "-------",
      "list[int]",
    ]);
  });

  it("skips annotated self and cls, and reads string, qualified, union and generic annotations", () => {
    expect(
      stub("def f(self: 'F', cls: type, x, y: models.Model = None, *args, **kwargs) -> \"Bar\":", [], "rest", true),
    ).toEqual([
      ":param x:",
      ":param y:",
      ":type y: models.Model",
      ":param args:",
      ":param kwargs:",
      ":return:",
      ':rtype: "Bar"',
    ]);
    expect(stub('def g(a: "Foo", b: int | None, c: list[int], d: dict[str, int]) -> "Baz":', [], "rest", true)).toEqual(
      [
        ":param a:",
        ':type a: "Foo"',
        ":param b:",
        ":type b: int | None",
        ":param c:",
        ":type c: list[int]",
        ":param d:",
        ":type d: dict[str, int]",
        ":return:",
        ':rtype: "Baz"',
      ],
    );
  });

  it("writes no return type for __init__, -> None or an unannotated return, and keeps unannotated parameters typeless", () => {
    const none = "def f(x: int) -> None:";
    expect(stub(none, [], "rest", true)).toEqual([":param x:", ":type x: int"]);
    expect(stub(none, [], "epytext", true)).toEqual(["@param x:", "@type x: int"]);
    expect(stub(none, [], "google", true)).toEqual(["", "Args:", "    x (int):"]);
    expect(stub(none, [], "numpy", true)).toEqual(["", "Parameters", "----------", "x : int"]);
    expect(stub("def __init__(self, x: str) -> None:", [], "rest", true)).toEqual([":param x:", ":type x: str"]);
    const unannotated = "def g(a, b=2, *args, **kwargs):";
    expect(stub(unannotated, [], "rest", true)).toEqual([
      ":param a:",
      ":param b:",
      ":param args:",
      ":param kwargs:",
      ":return:",
    ]);
    expect(stub(unannotated, [], "epytext", true)).toEqual([
      "@param a:",
      "@param b:",
      "@param args:",
      "@param kwargs:",
      "@return:",
    ]);
    expect(stub(unannotated, [], "google", true)).toEqual([
      "",
      "Args:",
      "    a:",
      "    b:",
      "    args:",
      "    kwargs:",
      "",
      "Returns:",
      "",
    ]);
    expect(stub(unannotated, [], "numpy", true)).toEqual([
      "",
      "Parameters",
      "----------",
      "a",
      "b",
      "args",
      "kwargs",
      "",
      "Returns",
      "-------",
      "",
    ]);
  });

  const enter = (doc: string, format: PythonDocFormat = "rest", types = false) => {
    const at = doc.indexOf("|");
    const view = new EditorView({
      state: EditorState.create({ doc: doc.replace("|", ""), selection: { anchor: at }, extensions: [python] }),
    });
    const handled = enterInDocstring(
      () => format,
      () => types,
    )(view);
    const s = view.state;
    const h = s.selection.main.head;
    const out = s.sliceDoc(0, h) + "|" + s.sliceDoc(h);
    view.destroy();
    return handled ? out : null;
  };

  it("expands Enter between the quotes under a def", () => {
    expect(enter('def greet(name):\n    """|"""')).toBe(
      'def greet(name):\n    """\n    |\n    :param name:\n    :return:\n    """',
    );
  });

  it("expands Enter with the signature's annotation types when type placeholders are on", () => {
    expect(enter('def greet(name: str, times: int = 1) -> str:\n    """|"""', "rest", true)).toBe(
      [
        "def greet(name: str, times: int = 1) -> str:",
        '    """',
        "    |",
        "    :param name:",
        "    :type name: str",
        "    :param times:",
        "    :type times: int",
        "    :return:",
        "    :rtype: str",
        '    """',
      ].join("\n"),
    );
  });

  it("expands Enter without annotation types while type placeholders are off", () => {
    expect(enter('def greet(name: str, times: int = 1) -> str:\n    """|"""')).toBe(
      [
        "def greet(name: str, times: int = 1) -> str:",
        '    """',
        "    |",
        "    :param name:",
        "    :param times:",
        "    :return:",
        '    """',
      ].join("\n"),
    );
  });

  it("reads raised exceptions from the body below and follows the format", () => {
    expect(enter('def check(x) -> None:\n    """|\n    if x:\n        raise TypeError(x)\n\ny = 1', "google")).toBe(
      'def check(x) -> None:\n    """\n    |\n\n    Args:\n        x:\n\n    Raises:\n        TypeError:\n    """\n    if x:\n        raise TypeError(x)\n\ny = 1',
    );
  });

  it("uses Python syntax for multiline parameters and finds only actual raises", () => {
    const header = "async def f(\n    a=1 < 2,  # comment\n    b=sentinel,\n) -> (None):";
    expect(
      stub(
        header,
        [
          '    print(": raise FakeError")',
          '    text = """\n    raise AlsoFake\n    """',
          "    class Nested: raise NestedError",
          "    a = 1; raise (errors.RealError)()",
        ],
        "rest",
      ),
    ).toEqual([":param a:", ":param b:", ":raises errors.RealError:"]);
  });

  it("skips strings that are not a docstring and accepts comments before a docstring", () => {
    expect(enter('def f():\n    if True:\n        """|"""')).toBeNull();
    expect(enter('def f():\n    print(1)\n    """|"""')).toBeNull();
    expect(enter('class C:\n    # explanation\n    """|')).toBe('class C:\n    # explanation\n    """\n    |\n    """');
  });

  it("closes a class docstring with only the summary line", () => {
    expect(enter('class Greeter(Base):\n    """|"""')).toBe('class Greeter(Base):\n    """\n    |\n    """');
  });

  it("leaves a docstring that is not under a def or class alone", () => {
    expect(enter('x = 1\n"""|')).toBeNull();
  });
});

describe("Java documentation stub tags", () => {
  it("lists a method's parameters, return value and exceptions", () => {
    expect(javaDocTags("public String greet(String name, int times) {")).toEqual([
      "@param name",
      "@param times",
      "@return",
    ]);
    expect(
      javaDocTags(
        '@Override\n@SuppressWarnings({"a", "b"})\npublic static <K, V extends Comparable<V>> Map<K, List<V>> group(final Map<K, V> in, String... rest) throws IOException, java.sql.SQLException {',
      ),
    ).toEqual([
      "@param in",
      "@param rest",
      "@param <K>",
      "@param <V>",
      "@return",
      "@throws IOException",
      "@throws java.sql.SQLException",
    ]);
  });

  it("gives void methods and constructors no @return", () => {
    expect(javaDocTags("void run() {")).toEqual([]);
    expect(javaDocTags("public App(int port, String[] args) {")).toEqual(["@param port", "@param args"]);
  });

  it("lists a generic type's parameters and a record's components", () => {
    expect(javaDocTags("public final class Box<T extends Number> {")).toEqual(["@param <T>"]);
    expect(javaDocTags("public record Point<T>(int x, T y) {")).toEqual(["@param x", "@param y", "@param <T>"]);
    expect(javaDocTags("class Plain {")).toEqual([]);
  });

  it("finds nothing for fields and statements", () => {
    expect(javaDocTags("private int count = 0;")).toEqual([]);
    expect(javaDocTags("return foo(x);")).toEqual([]);
  });

  it.each([
    "RED(1),",
    "RED(DEFAULT);",
    'RED("", 0xff0000),',
    "RED(Color.BLUE, null) {",
    "@Deprecated RED(1),",
    "PLUS((a, b) -> a + b),",
    "PLUS(Integer::sum),",
    "NAMES(new String[] {}, String[]::new),",
    "BIG(x instanceof Foo, (byte) 1, -1),",
    "LIST(new ArrayList<String>()),",
  ])("reads the arguments of the enum constant %s as no parameters", (code) => {
    expect(javaDocTags(code)).toEqual([]);
  });

  it.each([
    ["App(Map<String, List<Integer>> m, int... rest) {", ["m", "rest"]],
    ["App(String[] a, int b[], char[]c) {", ["a", "b", "c"]],
    ["App(final Outer<T>.Inner x) {", ["x"]],
    ["App(@Size(min = min(1, 2)) @NonNull String s) {", ["s"]],
    ["App(@Parameter(content = @Content(schema = @Schema(type = min(1)))) String body) {", ["body"]],
    ["App(String @Nullable [] a) {", ["a"]],
    ["App(Map.@Nullable Entry<K, V> entry) {", ["entry"]],
    ["App(java.util.List<?> list) throws IOException {", ["list"]],
    ["App(int\n    port) {", ["port"]],
  ])("still lists the parameters of the constructor %s", (code, names) => {
    expect(javaDocTags(code).filter((t) => t.startsWith("@param"))).toEqual(names.map((n) => `@param ${n}`));
  });

  it("keeps the exceptions of a constructor with a comment after its parameter", () => {
    expect(javaDocTags("App(int port /**/) throws IOException {")).toContain("@throws IOException");
  });

  it.each([
    ["void f(int a /* x */, int b) {", ["@param a", "@param b"]],
    ["void f(int a, // first\n      int b // second\n) {", ["@param a", "@param b"]],
    ["void f(int /* width */ a, int[] b /* sizes */ []) {", ["@param a", "@param b"]],
    ["App(int a /* x */) {", ["@param a"]],
    ["record P(int x /* px */, int y /* px */) {", ["@param x", "@param y"]],
    ["int f(/* nothing */) throws A /* x */, B {", ["@return", "@throws A", "@throws B"]],
  ])("reads past the comments in %s", (code, tags) => {
    const { text } = enter(`/**|\n${code}`, "java", java().extension);
    expect(text).toBe(`/**\n * |${tags.map((t) => `\n * ${t}`).join("")}\n */\n${code}`);
  });

  it("keeps $ and letters outside ASCII in names", () => {
    expect(javaDocTags("void f(List<String> $list, int a$b, String имя, int größe) throws Ошибка {")).toEqual([
      "@param $list",
      "@param a$b",
      "@param имя",
      "@param größe",
      "@throws Ошибка",
    ]);
    expect(javaDocTags("@Größe App(@Größe int a) {")).toEqual(["@param a"]);
    expect(javaDocTags("public Größe größe(int e\u0301) {")).toEqual(["@param e\u0301", "@return"]);
    expect(javaDocTags("record Größe<Ж, $T>(int $x) {")).toEqual(["@param $x", "@param <Ж>", "@param <$T>"]);
  });

  it("does not list the receiver parameter", () => {
    expect(javaDocTags("void f(@A Foo this, int a) {")).toEqual(["@param a"]);
    expect(javaDocTags("Inner(Outer Outer.this, int a) {")).toEqual(["@param a"]);
  });

  it("adds only the summary line above an enum constant with arguments", () => {
    expect(enter("enum Color {\n  /**|\n  RED(1),\n  GREEN(2);\n}", "java", java().extension).text).toBe(
      "enum Color {\n  /**\n   * |\n   */\n  RED(1),\n  GREEN(2);\n}",
    );
  });
});

describe("editable JavaDoc code templates", () => {
  const names = [
    "JavaDoc Class",
    "JavaDoc Constructor",
    "JavaDoc Field",
    "JavaDoc Method",
    "JavaDoc Overriding Method",
  ];
  afterEach(() => names.forEach(resetCodeTemplate));

  it("follows a custom method template with extra fields", () => {
    saveCodeTemplate(
      "JavaDoc Method",
      "$COMMENT_PREFIX @author Alice\n#foreach($param in $PARAMS)\n $COMMENT_PREFIX @param $param\n#end\n",
    );
    expect(enter("/**|\nvoid run(int a) {", "java", java().extension).text).toBe(
      "/**\n * |\n * @author Alice\n * @param a\n */\nvoid run(int a) {",
    );
  });

  it("fills in variables in every spelling", () => {
    saveCodeTemplate(
      "JavaDoc Field",
      "$COMMENT_PREFIX @a $YEAR$\n$COMMENT_PREFIX @b ${YEAR}\n$COMMENT_PREFIX @c $YEAR-x\n",
    );
    const year = new Date().getFullYear();
    expect(enter("/**|\nint count;", "java", java().extension).text).toBe(
      `/**\n * |\n * @a ${year}\n * @b ${year}\n * @c ${year}-x\n */\nint count;`,
    );
  });

  it("chooses overriding-method and field templates", () => {
    saveCodeTemplate("JavaDoc Overriding Method", "$COMMENT_PREFIX @since 1.0\n");
    saveCodeTemplate("JavaDoc Field", "$COMMENT_PREFIX @see Foo\n");
    expect(enter("/**|\n@Override\npublic String f(int a) {", "java", java().extension).text).toBe(
      "/**\n * |\n * @since 1.0\n */\n@Override\npublic String f(int a) {",
    );
    expect(enter("/**|\nprivate int count;", "java", java().extension).text).toBe(
      "/**\n * |\n * @see Foo\n */\nprivate int count;",
    );
  });
});

describe("Space after /** above a PHP variable", () => {
  function space(text: string) {
    const at = text.indexOf("|");
    const view = new EditorView({
      state: EditorState.create({ doc: text.replace("|", ""), selection: EditorSelection.cursor(at) }),
    });
    views.push(view);
    const handled = spaceInPhpDocComment(view);
    const s = view.state;
    const caret = s.selection.main.head;
    return { handled, text: s.doc.sliceString(0, caret) + "|" + s.doc.sliceString(caret) };
  }

  it.each([
    ["$element = $repository->find($id);", "$element"],
    ["  $total ??= 0;", "$total"],
    ["foreach ($elements as $element) {", "$element"],
    ["foreach ($this->items() as $key => $element):", "$element"],
    ["foreach ($rows as &$row) {", "$row"],
  ])("documents the variable of %s", (code, name) => {
    expect(space(`  /**|\n${code}`)).toEqual({ handled: true, text: `  /** @var | ${name} */\n${code}` });
  });

  it("replaces a closing */ the editor already added", () => {
    expect(space("/**| */\n$a = 1;").text).toBe("/** @var | $a */\n$a = 1;");
  });

  it.each([
    ["/**|\nfunction f() {}"],
    ["/**|\n$a == 1;"],
    ["/**|\nforeach ($rows as [$a, $b]) {"],
    ["$x = 1; /**|\n$a = 1;"],
    ["/**|"],
  ])("leaves the space to the editor: %s", (text) => {
    expect(space(text).handled).toBe(false);
  });

  it("reads no variable from other statements", () => {
    expect(phpVarDocTarget("return $a = 1;")).toBeNull();
    expect(phpVarDocTarget("$a => 1,")).toBeNull();
  });
});
