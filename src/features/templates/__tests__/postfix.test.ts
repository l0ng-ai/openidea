import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription } from "@/editor/core/cm/languages";
import {
  POSTFIX_TEMPLATES,
  bindsLooserThanComparison,
  candidatesFor,
  findPostfixTarget,
  isCompound,
  postfixTemplatesFor,
  scanExpressionStart,
  type CustomPostfixTemplate,
  type PostfixTemplate,
  type PostfixTemplateOverride,
} from "../postfix/model";
import { expandTemplate } from "../live/model";

const MODES: Record<string, string> = {
  typescript: "TypeScript",
  rust: "Rust",
  python: "Python",
  go: "Go",
  java: "Java",
  kotlin: "Kotlin",
  csharp: "C#",
  c: "C",
  cpp: "C++",
  "objective-c": "Objective-C",
  php: "PHP",
};

async function target(language: string, doc: string) {
  const desc = findLanguageDescription(MODES[language]!, "")!;
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [await desc.load()] }));
  return findPostfixTarget(state, doc.length, language);
}

const scan = (text: string, language: string) => text.slice(scanExpressionStart(text, text.length, language));

describe("expression scanning", () => {
  it("handles call chains, indexing, strings and generics", () => {
    expect(scan("const x = foo.bar(1, (2)).baz[0]", "typescript")).toBe("foo.bar(1, (2)).baz[0]");
    expect(scan('return "a.b".length', "typescript")).toBe('"a.b".length');
    expect(scan("let v = vec![1, 2].iter().map(|x| x * 2)", "rust")).toBe("vec![1, 2].iter().map(|x| x * 2)");
    expect(scan("    file.read()?", "rust")).toBe("file.read()?");
    expect(scan("x = Foo::<u8>::new()", "rust")).toBe("Foo::<u8>::new()");
    expect(scan("var a = new ArrayList<String>()", "java")).toBe("new ArrayList<String>()");
    expect(scan("val n = user?.name!!", "kotlin")).toBe("user?.name!!");
    expect(scan("print(len(xs))", "python")).toBe("print(len(xs))");
    expect(scan("x = 𠮷v", "java")).toBe("𠮷v");
    expect(scan("x = a𠮷", "java")).toBe("a𠮷");
    expect(scan("x = 吉r`hi`", "typescript")).toBe("`hi`");
    expect(scan("x = 𠮷r`hi`", "typescript")).toBe("`hi`");
    expect(scan("a + b", "go")).toBe("b");
    expect(scan("  f(", "go")).toBe("");
  });

  it("detects compound expressions", () => {
    expect(isCompound("a + b")).toBe(true);
    expect(isCompound("a.b(c + d)")).toBe(false);
    expect(isCompound("Foo::new()")).toBe(false);
    expect(isCompound("user?.name")).toBe(false);
    expect(isCompound("rows?[0]")).toBe(false);
    expect(isCompound("p->next")).toBe(false);
    expect(isCompound("(Foo &)x")).toBe(true);
    expect(isCompound("(*f)(x)")).toBe(false);
    expect(isCompound("p-- > 0")).toBe(true);
    expect(isCompound("x > 0")).toBe(true);
  });

  it.each([
    "a ?? b",
    "a || b",
    "ok ? a : b",
    "ok?a:b",
    "a?.b ?? c",
    "a ?: b",
    "a == b",
    "a < b",
    "a<b",
    "a & mask",
    "line = r.readLine()",
    "x as Foo",
    "a or b",
    "a if ok else b",
    "not a",
    "x instanceof Foo",
  ])("%s needs parentheses next to a comparison", (expr) => expect(bindsLooserThanComparison(expr)).toBe(true));

  it.each([
    "a",
    "a?.b?.[0]",
    "rows?[0]",
    "f(a ?? b)[i || j]",
    'f("a || b")',
    '"a or b"',
    "a + b * 2",
    "1 << n",
    "n >> 1",
    "<-ch",
    "p->next",
    "await load()",
    "new Map<String, List<T>>()",
    "load<T>(x)",
    "this.is.as(x)",
    "not_found",
    "user!!",
    "(a || b)",
  ])("%s needs none", (expr) => expect(bindsLooserThanComparison(expr)).toBe(false));
});

describe("postfix target", () => {
  it("TypeScript: call chain and wider binary expression", async () => {
    const t = (await target("typescript", "items.filter(Boolean).for"))!;
    expect(t.key).toBe("for");
    expect(t.candidates.map((c) => c.text)).toEqual(["items.filter(Boolean)"]);
    expect(t.candidates[0]!.statement).toBe(true);

    const b = (await target("typescript", "a + b.if"))!;
    expect(b.candidates.map((c) => c.text)).toEqual(["b", "a + b"]);
    const tpl = postfixTemplatesFor("typescript").find((x) => x.key === "if")!;
    expect(candidatesFor(tpl, b).map((c) => c.text)).toEqual(["a + b"]);
  });

  it("Rust: method chain with ?", async () => {
    const t = (await target("rust", "fn f() {\n    std::fs::read(path)?.len().let"))!;
    expect(t.key).toBe("let");
    expect(t.candidates[0]!.text).toBe("std::fs::read(path)?.len()");
  });

  it("Python: not a statement inside a call", async () => {
    const t = (await target("python", "print(xs.len"))!;
    expect(t.candidates[0]!.text).toBe("xs");
    expect(t.candidates[0]!.statement).toBe(false);
    const ifT = postfixTemplatesFor("python").find((x) => x.key === "if")!;
    expect(candidatesFor(ifT, t)).toEqual([]);
  });

  it("Go, Java, Kotlin", async () => {
    expect((await target("go", "func f() {\n\tos.Open(name).var"))!.candidates[0]!.text).toBe("os.Open(name)");
    expect((await target("java", "class A { void f() {\n  new Foo(1).var"))!.candidates[0]!.text).toBe("new Foo(1)");
    expect((await target("kotlin", "fun f() {\n  user?.name.nn"))!.candidates[0]!.text).toBe("user?.name");
  });

  it("C#: string literals, null-forgiving chains, generic types and prefixes", async () => {
    const texts = async (code: string) =>
      (await target("csharp", `class A { void F() {\n  ${code}`))?.candidates.map((c) => c.text) ?? null;
    expect(await texts('$"hi {name}".return')).toEqual(['$"hi {name}"']);
    expect(await texts('$@"a\\b".return')).toEqual(['$@"a\\b"']);
    expect(await texts('"a".Length.var')).toEqual(['"a".Length']);
    expect(await texts('"""raw""".par')).toBeNull();
    expect(await texts('@"say ""hi""".par')).toBeNull();
    expect(await texts("user!.Name.nn")).toEqual(["user!.Name"]);
    expect(await texts("user?.if")).toBeNull();
    expect(await texts("x = List<int>.typeof")).toEqual(["List<int>"]);
    expect(await texts("a > b.par")).toEqual(["b"]);
    expect(await texts("await client.GetAsync(url).var")).toEqual([
      "client.GetAsync(url)",
      "await client.GetAsync(url)",
    ]);
    expect(await texts("!(await IsOpenAsync()).if")).toEqual(["(await IsOpenAsync())", "!(await IsOpenAsync())"]);
    expect(await texts("!ok.if")).toEqual(["ok", "!ok"]);
    expect(await texts('$"{user.Name.par')).toEqual(["user.Name"]);
    expect(await texts("notawait x.if")).toEqual(["x"]);
  });

  const widestCsharp = async (code: string) =>
    (await target("csharp", `class A { void F() {\n  ${code}.par`))?.candidates.at(-1)!.text ?? null;

  it.each([
    "new Person { Name = n }",
    "new Person(new Id(1))\n  {\n    Name = n\n  }",
    "new List<int> { 1 }.Count",
    "new[] { 1, 2 }",
    "new { a, b }",
    "client\n    .GetAsync(url)",
    "items\n    ?.Where(x => x > 0)\n    .ToList()",
    "new List<(int Id, string Name)>()",
    "List<(int, string)>",
    'map?["key"]',
    "items?[0]!.Name",
    "@event.Name",
    '"abc"u8.ToArray()',
    "1.5f",
    "client.\n    GetAsync(url)",
    "user!",
  ])("C#: takes %s as a whole", async (code) => {
    expect(await widestCsharp(code)).toBe(code);
  });

  it.each([
    "p with { Name = n }",
    "x switch { _ => 1 }",
    '$"{map["key"]}"',
    "a // the list\n    .ToList()",
    "a /* all */\n    .ToList()",
    "if (ok) { }",
    "return .5f",
    "stackalloc int[3]",
  ])("C#: offers nothing for a part of %s", async (code) => {
    expect(await widestCsharp(code)).toBeNull();
  });

  const cppTexts = async (code: string, key = "par") =>
    (await target("cpp", `void f() {\n  ${code}.${key}`))?.candidates.map((c) => c.text) ?? null;

  it.each([
    "p->next->value",
    "std::vector<int>",
    "std::map<std::string, std::vector<int *>>",
    "std::function<void(int)>",
    "std::make_unique<Foo>(1)",
    "::getpid()",
    "Point{1, 2}",
    "std::vector<int>{1, 2}.size()",
    "[&](int a) { return a; }(3)",
    "[] { return 1; }()",
    "new Foo(1)",
    "builder\n    .name(x)\n    ->build()",
    "builder.\n    build()",
    'L"wide"',
    'u8"text"',
    '"text"sv',
    "'c'",
    "1.5f",
    "(*it).first",
    "this->items_[i]",
    "static_cast<int>(x)",
    "parser.template Take<int>(10)",
    "[](int a) -> int { return a; }(3)",
    "std::get<N - 1>(t)",
    "Foo<N + 1>::value",
    "Foo<decltype(a->b)>::value",
    "sleep(1'000)",
    "1'000u",
    "1e-5f",
    'f("//x").\n    b()',
    "builder->\n    build()",
    "unsigned int",
    "typename T::type",
    "名1.size()",
  ])("C++: takes %s as a whole", async (code) => {
    expect((await cppTexts(code))?.[0]).toBe(code);
  });

  it.each([
    "if (a) { }",
    "else { }",
    "return {1, 2}",
    "x = {1, 2}",
    "a() /* c */->b()",
    "a()\n    // go.\n    .b()",
    "[](int a) mutable { return a; }(3)",
    'R"(say "hi")"',
    "return .5f",
    "a // first\n    .b()",
    "i++",
  ])("C++: offers nothing for a part of %s", async (code) => {
    expect((await cppTexts(code))?.filter((t) => t !== code) ?? []).toEqual([]);
  });

  it("C++: widens to operators, and not into the text around the expression", async () => {
    expect(await cppTexts("// It is open.\n  open()")).toEqual(["open()"]);
    expect(await cppTexts("return ::getpid()")).toEqual(["::getpid()"]);
    expect(await cppTexts("*it")).toEqual(["it", "*it"]);
    expect(await cppTexts("auto z = a + b")).toEqual(["b", "a + b"]);
  });

  const cppReturn = async (code: string) => (await target("cpp", `void f() {\n  ${code}.return`))!.candidates;

  it.each(["!ok", "a == b", "a < b", "i < n && ok", "*p", "-x", "~x", "foo * bar", "a ? b : c"])(
    "C++: takes %s before a key that is a keyword",
    async (code) => {
      expect((await cppReturn(code)).at(-1)).toMatchObject({ text: code, statement: true });
    },
  );

  it.each([
    "return a == b",
    "int y = a < b",
    "if (a) b",
    "else b",
    "f(a, b",
    "auto x = b",
    "int t = a\n    - b",
    "int x = a &&\n    b == c",
    "int x = a &&\n    b",
    "FILE *f = fopen(a, b)",
    "Foo &r = get()",
    "std::vector<Foo> v = make()",
    "int t = foo(x)\n    - b",
    "int v = a ? b :\n    c",
    "int a[] = {\n    x",
    "enum Kind {\n    x",
  ])("C++: no statement starts inside %s", async (code) => {
    expect((await cppReturn(code)).some((c) => c.statement)).toBe(false);
  });

  it.each([
    "g(); // go\n  // and",
    "if (a)",
    "if (a) b(); else",
    "#ifdef DEBUG",
    "case 1:",
    "case '?':",
    "{",
    "/* a */",
  ])("C++: a statement starts after %s", async (before) => {
    expect((await cppReturn(`${before}\n  *p`)).at(-1)).toMatchObject({ text: "*p", statement: true });
  });

  it("C++: works without a loaded language", () => {
    const doc = "return x.par";
    expect(findPostfixTarget(EditorState.create({ doc }), doc.length, "cpp")!.candidates).toHaveLength(1);
  });

  it("Objective-C: message sends, literals and negation", async () => {
    const texts = async (code: string) =>
      (await target("objective-c", `void f() {\n  ${code}.if`))?.candidates.map((c) => c.text) ?? null;
    expect(await texts("[list containsObject:x]")).toEqual(["[list containsObject:x]"]);
    expect(await texts("![list containsObject:x]")).toEqual(["[list containsObject:x]", "![list containsObject:x]"]);
    expect(await target("objective-c", "#import <Foundation/Foundation.")).toBeNull();
    const literals = ['@"text"', "@[a, b]", "@selector(foo)", "@(1)"];
    expect(await Promise.all(literals.map(texts))).toEqual(literals.map((code) => [code]));
  });

  it("C#: follows a chain wrapped after a line with // in a string", async () => {
    expect(await widestCsharp('f("//x").\n    b()')).toBe('f("//x").\n    b()');
    expect(await widestCsharp('x.A(@"\\\\srv//\\").\n    Foo()')).toBe('x.A(@"\\\\srv//\\").\n    Foo()');
    expect(await widestCsharp("// It is open.\n    Open()")).toBe("Open()");
  });

  it("returns null without a key position or expression", async () => {
    expect(await target("typescript", "foo")).toBeNull();
    expect(await target("typescript", "  .if")).toBeNull();
    expect(await target("typescript", "x = 1.")).toBeNull();
    expect(await target("python", "def is_prime(origin_number):\n    origin_number < 2.")).toBeNull();
  });

  it("widens expressions ending with a numeric literal when a postfix key follows (#14275)", async () => {
    const pyIf = postfixTemplatesFor("python").find((x) => x.key === "if")!;
    const pyBooleanIf: PostfixTemplate = { ...pyIf, expressionTypes: ["boolean"] };
    const pyTargets = await Promise.all(
      ["i", "if"].map((suffix) => target("python", `def is_prime(origin_number):\n    origin_number < 2.${suffix}`)),
    );
    for (const pyTarget of pyTargets) {
      expect(pyTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
        ["2", false, "number"],
        ["origin_number < 2", true, "boolean"],
      ]);
      expect(candidatesFor(pyIf, pyTarget!).map((c) => c.text)).toEqual(["origin_number < 2"]);
      expect(candidatesFor(pyBooleanIf, pyTarget!).map((c) => c.text)).toEqual(["origin_number < 2"]);
    }

    const javaIf = postfixTemplatesFor("java").find((x) => x.key === "if")!;
    const javaBooleanIf: PostfixTemplate = { ...javaIf, expressionTypes: ["boolean"] };
    const javaTargets = await Promise.all(
      ["i", "if"].map((suffix) => target("java", `class A { void f(int x) {\n  x < 2.${suffix}`)),
    );
    for (const javaTarget of javaTargets) {
      expect(javaTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
        ["2", false, "number"],
        ["x < 2", true, "boolean"],
      ]);
      expect(candidatesFor(javaIf, javaTarget!).map((c) => c.text)).toEqual(["x < 2"]);
      expect(candidatesFor(javaBooleanIf, javaTarget!).map((c) => c.text)).toEqual(["x < 2"]);
    }

    const tsTarget = await target("typescript", "x < 2.if");
    expect(tsTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
      ["2", false, "number"],
      ["x < 2", true, "boolean"],
    ]);

    const goTarget = await target("go", "func f(x int) {\n\tx < 2.if");
    expect(goTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
      ["2", false, "number"],
      ["x < 2", true, "boolean"],
    ]);

    const rustTarget = await target("rust", "fn f(x: i32) {\n    x < 2.if");
    expect(rustTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
      ["2", false, "number"],
      ["x < 2", true, "boolean"],
    ]);

    const kotlinTarget = await target("kotlin", "fun f(x: Int) {\n  x < 2.if");
    expect(kotlinTarget?.candidates.map((c) => [c.text, c.statement, c.expressionType])).toEqual([
      ["2", false, "number"],
      ["x < 2", true, "boolean"],
    ]);

    // Trailing lines after the caret must not prevent widening when the lexer reads `2.` as a float.
    const pySupport = await findLanguageDescription("Python", "")!.load();
    const pyPrefix = "def is_prime(origin_number):\n    origin_number < 2.if";
    const pyWithAfter = completedSyntaxState(
      EditorState.create({ doc: `${pyPrefix}\n    return True`, extensions: [pySupport] }),
    );
    expect(findPostfixTarget(pyWithAfter, pyPrefix.length, "python")?.candidates.map((c) => c.text)).toEqual([
      "2",
      "origin_number < 2",
    ]);

    const javaSupport = await findLanguageDescription("Java", "")!.load();
    const javaPrefix = "class A { void f(int x) {\n  x < 2.if";
    const javaWithAfter = completedSyntaxState(
      EditorState.create({ doc: `${javaPrefix}\n  return;\n} }`, extensions: [javaSupport] }),
    );
    expect(findPostfixTarget(javaWithAfter, javaPrefix.length, "java")?.candidates.map((c) => c.text)).toEqual([
      "2",
      "x < 2",
    ]);
  });

  it("expands with $EXPR$ and a suggested name", () => {
    const tpl = postfixTemplatesFor("typescript").find((x) => x.key === "const")!;
    const e = expandTemplate(tpl, {
      predefined: { EXPR: "user.getName()" },
      fns: { suggestVariableName: () => "name" },
    });
    expect(e.snippet).toBe("const ${1:name} = user.getName();${0}");
  });

  it("Zig: optional unwrap and expansion", () => {
    const doc = "const value = maybe.nn";
    const target = findPostfixTarget(EditorState.create({ doc }), doc.length, "zig")!;
    expect(target.key).toBe("nn");
    expect(target.candidates[0]!.text).toBe("maybe");
    const tpl = postfixTemplatesFor("zig").find((x) => x.key === "nn")!;
    const e = expandTemplate(tpl, { predefined: { EXPR: "maybe" } });
    expect(e.snippet).toBe("if (maybe) |${1:item}| \\{\n\t${0}\n\\}");
  });

  it("every language has the core keys", () => {
    for (const lang of [
      "typescript",
      "rust",
      "python",
      "go",
      "zig",
      "java",
      "kotlin",
      "csharp",
      "c",
      "cpp",
      "objective-c",
      "objective-cpp",
      "php",
    ]) {
      const keys = postfixTemplatesFor(lang).map((t) => t.key);
      for (const k of ["if", "not", "return", "par", "nn"].filter((k) => !(lang === "rust" && k === "nn")))
        expect(keys).toContain(k);
    }
    expect(postfixTemplatesFor("typescript", new Set(["ts.if"])).some((t) => t.key === "if")).toBe(false);
  });

  const phpTarget = (code: string) => target("php", `<?php\nfunction f() {\n  ${code}`);
  const phpTexts = async (code: string) => (await phpTarget(`${code}.par`))?.candidates.map((c) => c.text) ?? null;

  it.each([
    "$user",
    "$user->getName()->first",
    "$user?->address?->city",
    "$rows['a.b'][0]",
    "$this->{$name}",
    "User::find($id)",
    "User::$cache",
    "\\App\\Models\\User::find($id)",
    "App\\helper($x)",
    "new \\App\\User(1)",
    "$this->users\n    ->where('id', 1)\n    ->first()",
    "[1, 2]",
    "'it\\'s'",
    "\"a $b {$c['d']}\"",
    '"{$a["b"]}"',
    "$a->b() // see\n    ->c()",
    "match ($k) { 1 => 2 }",
    "FOO",
  ])("PHP: %s is one expression", async (code) => {
    expect(await phpTexts(code)).toEqual([code]);
    expect((await phpTarget(`${code}.return`))!.candidates[0]!.statement).toBe(true);
  });

  it("PHP: widens to operators, with the concatenation dot as one", async () => {
    expect(await phpTexts("$a && $b")).toEqual(["$b", "$a && $b"]);
    expect(await phpTexts("$a.$b")).toEqual(["$b", "$a.$b"]);
    expect(await phpTexts("$a instanceof User")).toEqual(["$a instanceof User"]);
    expect(await phpTexts("$a ?? $b ? 1 : $c")).toEqual(["$c", "$a ?? $b ? 1 : $c"]);
    expect(await phpTexts("$x = $a > $b")).toEqual(["$b", "$a > $b", "$x = $a > $b"]);
    expect(await phpTexts("$x = function () { return 1; }")).toEqual([
      "function () { return 1; }",
      "$x = function () { return 1; }",
    ]);
    expect(await phpTexts("$x && $a instanceof User")).toEqual(["$a instanceof User", "$x && $a instanceof User"]);
    expect((await phpTarget("count($a) > 0.if"))!.candidates.map((c) => c.text)).toEqual(["0", "count($a) > 0"]);
    expect(await phpTexts("$a instanceof $b")).toEqual(["$b", "$a instanceof $b"]);
    const open = ["if (", "$x[", "match (", "$x = [\n  ", "while (!f(", "$x = ['k' => "];
    expect(await Promise.all(open.map((before) => phpTexts(`${before}$a`)))).toEqual(open.map(() => ["$a"]));
    expect(await phpTexts("return !$a")).toEqual(["$a", "!$a"]);
    expect(await phpTexts("f($a, $b")).toEqual(["$b"]);
    expect(isCompound("$a.$b", "php")).toBe(true);
    expect(isCompound("$a?->b", "php")).toBe(false);
    expect(isCompound("$a * 1.5", "php")).toBe(true);
    expect(isCompound("f(1.5)", "php")).toBe(false);
  });

  it("PHP: nothing in the HTML around the code", async () => {
    expect(await target("php", "<p>hello.if")).toBeNull();
    expect(await target("php", "hello.if")).toBeNull();
    expect(await target("php", '<?php f(); ?>\n<a href="x.if')).toBeNull();
    expect(await target("php", "<script>\n  user.if")).toBeNull();
    expect((await target("php", "<p><?= $a.not"))!.candidates[0]!.text).toBe("$a");
  });

  it.each(["$a && $b", "$a === null", "$a = f()", "$a ?? $b", "$a > FOO", "!$a", "$a->b", "$a . 'b'"])(
    "PHP: %s is found whole with code after it",
    async (code) => {
      const support = await findLanguageDescription("PHP", "")!.load();
      for (const key of ["if", "else", "var", "throw", "return", "nn"])
        for (const after of ["\n}", "\n  foo();\n}", ";\n  $x = 1;\n}", "\n  if ($c) {\n  }\n}"]) {
          const doc = `<?php\nfunction f() {\n  $z = 1;\n  ${code}.${key}`;
          const state = completedSyntaxState(EditorState.create({ doc: doc + after, extensions: [support] }));
          const last = findPostfixTarget(state, doc.length, "php")?.candidates.at(-1);
          expect([key, after, last]).toMatchObject([key, after, { text: code, statement: true }]);
        }
    },
  );

  it("PHP: a statement starts after a condition or an opening tag, not after <?=", async () => {
    const statement = async (doc: string) => (await target("php", `${doc}$a.return`))!.candidates[0]!.statement;
    expect(await statement("<?php ")).toBe(true);
    expect(await statement("<?php if ($x) ")).toBe(true);
    expect(await statement("<?php switch ($x) { case 1: ")).toBe(true);
    expect(await statement("<?php switch ($x) { case ")).toBe(false);
    expect(await statement("<?= ")).toBe(false);
    expect(await statement("<?= /* c */ ")).toBe(false);
    expect(await statement("<?= $x, ")).toBe(false);
    expect(await statement("<?= $x ?>\n<?php ")).toBe(true);
    expect(await statement("<?php return ")).toBe(false);
    expect(await statement("<?php $x = 'a' .\n  ")).toBe(false);
  });

  it("PHP: offers isset only for what it takes", async () => {
    const isset = postfixTemplatesFor("php").find((t) => t.key === "isset")!;
    const texts = async (code: string) => candidatesFor(isset, (await phpTarget(`${code}.isset`))!).map((c) => c.text);
    expect(await texts("$a")).toEqual(["$a"]);
    expect(await texts("$a->b")).toEqual(["$a->b"]);
    expect(await texts("$a['b']")).toEqual(["$a['b']"]);
    expect(await texts("f($a->b()['c']")).toEqual(["$a->b()['c']"]);
    expect(await texts("$a->b()")).toEqual([]);
    expect(await texts("$x = $a->b")).toEqual(["$a->b"]);
    expect(await texts("fn($x) => $x")).toEqual(["$x"]);
    expect(await texts("User::$cache")).toEqual(["User::$cache"]);
    const never = ["FOO", "User::FOO", "User::class", "$a instanceof User", "$a.'b'"];
    expect((await Promise.all(never.map(texts))).flat()).toEqual([]);
    expect(await texts("'text'")).toEqual([]);
  });

  it("PHP: expands with dollar signs on the variables", () => {
    const snippet = (key: string, expression: string, name = "") => {
      const t = postfixTemplatesFor("php").find((x) => x.key === key)!;
      return expandTemplate(t, {
        predefined: { EXPR: expression, ...t.values?.(expression) },
        fns: { suggestVariableName: () => name },
      }).preview;
    };
    expect(snippet("var", "$user->getName()", "name")).toBe("$name = $user->getName();");
    expect(snippet("var", "$a and $b", "x")).toBe("$x = ($a and $b);");
    expect(snippet("foreach", "$users")).toBe("foreach ($users as $item) {\n\t\n}");
    expect(snippet("forek", "$users")).toBe("foreach ($users as $key => $item) {\n\t\n}");
    expect(snippet("fori", "count($a)")).toBe("for ($i = 0; $i < count($a); $i++) {\n\t\n}");
    expect(snippet("try", "f()")).toBe("try {\n\tf();\n} catch (\\Exception $e) {\n\tthrow $e;\n}");
  });

  it("puts the user's templates first, for the languages of their group", () => {
    const custom = [
      { id: "custom.ts.a", group: "ts", key: "if", description: "mine", body: "when($EXPR$)$END$" },
      { id: "custom.ts.b", group: "ts", key: "bad key", description: "", body: "$EXPR$" },
    ];
    const ts = postfixTemplatesFor("typescriptreact", new Set(), custom);
    expect(ts.find((t) => t.key === "if")?.description).toBe("mine");
    expect(ts.some((t) => t.key === "bad key")).toBe(false);
    expect(postfixTemplatesFor("rust", new Set(), custom).find((t) => t.key === "if")?.id).toBe("rust.if");
    expect(postfixTemplatesFor("typescript", new Set(["custom.ts.a"]), custom).find((t) => t.key === "if")?.id).toBe(
      "ts.if",
    );
  });

  it("classifies candidate expressions locally for type filters", async () => {
    const type = async (language: string, expression: string) =>
      (await target(language, `${expression}.x`))?.candidates[0]?.expressionType;
    expect(await type("typescript", "'text'")).toBe("string");
    expect(await type("typescript", "`text`")).toBe("string");
    expect(await type("typescript", "(42)")).toBe("number");
    expect(await type("typescript", "true")).toBe("boolean");
    expect(await type("typescript", "null")).toBe("null");
    expect(await type("typescript", "[1, 2]")).toBe("array");
    expect(await type("typescript", "({ a: 1 })")).toBe("object");
    expect(await type("typescript", "(x => x)")).toBe("function");
    expect(await type("typescript", "load(1)")).toBe("call");
    expect(await type("typescript", "user.name")).toBe("member");
    expect(await type("typescript", "user")).toBe("identifier");
    expect(await type("python", "None")).toBe("null");
    expect(await type("rust", "vec![1, 2]")).toBe("array");
    expect(await type("csharp", '$@"hi"')).toBe("string");
  });

  it("widens and classifies Kotlin's infix expressions", async () => {
    const notIs = (await target("kotlin", "fun f() {\n  x !is T.if"))!;
    expect(notIs.candidates.map((c) => [c.text, c.expressionType])).toEqual([
      ["T", "identifier"],
      ["x !is T", "boolean"],
    ]);
    const notIn = (await target("kotlin", "fun f() {\n  x !in list.if"))!;
    expect(notIn.candidates.map((c) => [c.text, c.expressionType])).toEqual([
      ["list", "identifier"],
      ["x !in list", "boolean"],
    ]);
    const isCheck = (await target("kotlin", "fun f() {\n  x is T.if"))!;
    expect(isCheck.candidates.map((c) => [c.text, c.expressionType])).toEqual([
      ["T", "identifier"],
      ["x is T", "boolean"],
    ]);
    const andCheck = (await target("kotlin", "fun f() {\n  x and y.if"))!;
    expect(andCheck.candidates.map((c) => [c.text, c.expressionType])).toEqual([
      ["y", "identifier"],
      ["x and y", "boolean"],
    ]);

    const ifT = postfixTemplatesFor("kotlin").find((x) => x.key === "if")!;
    const booleanOverride: PostfixTemplateOverride = {
      key: ifT.key,
      description: ifT.description,
      body: ifT.body,
      statement: ifT.statement,
      expressionTypes: ["boolean"],
    };
    const booleanIf = postfixTemplatesFor("kotlin", new Set(), [], { [ifT.id]: booleanOverride }).find(
      (t) => t.id === ifT.id,
    )!;
    expect(candidatesFor(booleanIf, notIs).map((c) => c.text)).toEqual(["x !is T"]);
    expect(candidatesFor(booleanIf, notIn).map((c) => c.text)).toEqual(["x !in list"]);
    const parT = postfixTemplatesFor("kotlin").find((x) => x.key === "par")!;
    const booleanPar: PostfixTemplate = { ...parT, expressionTypes: ["boolean"] };
    expect(candidatesFor(booleanPar, notIs).map((c) => c.text)).toEqual(["x !is T"]);
  });

  it("widens C# pattern checks as boolean", async () => {
    const pattern = (await target("csharp", "class A { void F() {\n  x is not T.if"))!;
    expect(pattern.candidates.map((c) => [c.text, c.expressionType])).toContainEqual(["x is not T", "boolean"]);
  });

  it("keeps a duplicated built-in template's behavior fields", () => {
    const copyOf = (id: string, group: string): CustomPostfixTemplate => {
      const source = POSTFIX_TEMPLATES.find((t) => t.id === id)!;
      return {
        id: `custom.${id}`,
        group,
        sourceId: id,
        key: source.key,
        description: source.description,
        body: source.body,
        variables: source.variables,
        statement: source.statement,
      };
    };
    const ts = postfixTemplatesFor("typescript", new Set(), [copyOf("ts.not", "ts")]).find(
      (t) => t.id === "custom.ts.not",
    )!;
    expect(ts.wrapCompound).toBe(true);
    const go = postfixTemplatesFor("go", new Set(), [copyOf("go.rr", "go")]).find((t) => t.id === "custom.go.rr")!;
    expect(go.values?.("err")).toEqual({ ERROR: "err", RETURN: "return err" });
    const java = postfixTemplatesFor("java", new Set(), [copyOf("java.var", "java")]).find(
      (t) => t.id === "custom.java.var",
    )!;
    expect(java.action).toBe("refactor.extractVariable");
  });

  it("filters templates by expression type and applies built-in overrides", async () => {
    const ifT = postfixTemplatesFor("typescript").find((x) => x.key === "if")!;
    const comparison = (await target("typescript", "name == value.if"))!;
    expect(comparison.candidates.map((c) => [c.text, c.expressionType])).toEqual([
      ["value", "identifier"],
      ["name == value", "boolean"],
    ]);
    expect(candidatesFor(ifT, comparison).map((c) => c.text)).toEqual(["name == value"]);
    const stringT: PostfixTemplate = { ...ifT, expressionTypes: ["string"] };
    expect(candidatesFor(stringT, comparison)).toEqual([]);

    const custom: CustomPostfixTemplate[] = [
      {
        id: "custom.ts.shout",
        group: "ts",
        key: "shout",
        description: "Text upper case",
        body: "$EXPR$.toUpperCase()$END$",
        expressionTypes: ["string"],
      },
    ];
    const shout = postfixTemplatesFor("typescript", new Set(), custom).find((t) => t.id === "custom.ts.shout");
    expect(shout?.expressionTypes).toEqual(["string"]);
    const edited = postfixTemplatesFor("typescript", new Set(), [], {
      "ts.if": { key: "when", description: "when expr", body: "when ($EXPR$)$END$" },
    }).find((t) => t.id === "ts.if")!;
    expect(edited).toEqual({ ...ifT, key: "when", description: "when expr", body: "when ($EXPR$)$END$" });
    expect(
      postfixTemplatesFor("typescript", new Set(), [], {
        "ts.if": { key: "bad key", description: "when expr", body: "when ($EXPR$)$END$" },
      }).some((t) => t.id === "ts.if"),
    ).toBe(false);
  });
});
