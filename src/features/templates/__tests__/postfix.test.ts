import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription } from "@/editor/core/cm/languages";
import {
  candidatesFor,
  findPostfixTarget,
  isCompound,
  postfixTemplatesFor,
  scanExpressionStart,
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
    expect(isCompound("x > 0")).toBe(true);
  });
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

  it("returns null without a key position or expression", async () => {
    expect(await target("typescript", "foo")).toBeNull();
    expect(await target("typescript", "  .if")).toBeNull();
    expect(await target("typescript", "x = 1.")).toBeNull();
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
    for (const lang of ["typescript", "rust", "python", "go", "zig", "java", "kotlin", "csharp"]) {
      const keys = postfixTemplatesFor(lang).map((t) => t.key);
      for (const k of ["if", "not", "return", "par", "nn"].filter((k) => !(lang === "rust" && k === "nn")))
        expect(keys).toContain(k);
    }
    expect(postfixTemplatesFor("typescript", new Set(["ts.if"])).some((t) => t.key === "if")).toBe(false);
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
});
