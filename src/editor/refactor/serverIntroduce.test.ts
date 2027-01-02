import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction } from "@/bindings";

const { openPopup, applyCodeAction } = vi.hoisted(() => ({
  openPopup: vi.fn(),
  applyCodeAction: vi.fn(async () => {}),
}));
vi.mock("@/editor/lsp/popupStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/popupStore")>()),
  openPopup,
}));
vi.mock("@/editor/lsp/intentions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/intentions")>()),
  applyCodeAction,
}));

const { chooseOccurrences, introducedName, occurrenceVariants, renameIntroduced } = await import("./serverIntroduce");
const { lspDoc } = await import("@/editor/lsp/lsp");

const spansText = (text: string, spans: { from: number; to: number }[]) => spans.map((s) => text.slice(s.from, s.to));

describe("introducedName", () => {
  it("finds the server's variable: declaration and replaced occurrence", () => {
    const before = "function f() {\n  return price * 2 + 1;\n}\n";
    const after = "function f() {\n  const newLocal = price * 2;\n  return newLocal + 1;\n}\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("newLocal");
    expect(found.spans).toHaveLength(2);
    expect(spansText(after, found.spans)).toEqual(["newLocal", "newLocal"]);
  });

  it("ignores names that were already there and keywords / types written once", () => {
    const before = "void f() {\n  g(a.b(), a.b());\n}\n";
    const after = "void f() {\n  String b = a.b();\n  g(b, b);\n}\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("b");
    // `b` already existed in `a.b()`; only the three new tokens count.
    expect(found.spans.map((s) => after.slice(s.from - 1, s.to + 1))).toEqual([" b ", "(b,", " b)"]);
  });

  it("does not take the tail of a name that starts with a supplementary-plane letter", () => {
    // The changed region starts inside 𠮷b; `b` alone is not a new name.
    expect(introducedName("g(𠮷a);\n", "g(𠮷b);\nb(𠮷b);\n")).toBeNull();
  });

  it("handles an extracted function placed after its call", () => {
    const before = "fn main() {\n    let x = 1 + 2;\n}\n";
    const after = "fn main() {\n    let x = fun_name();\n}\n\nfn fun_name() -> i32 {\n    1 + 2\n}\n";
    expect(introducedName(before, after)?.name).toBe("fun_name");
  });

  it("finds tsserver's extracted type alias and interface", () => {
    const before = "function f(p: { a: string; b: number }) {}\n";
    const alias = "type NewType = { a: string; b: number };\n\nfunction f(p: NewType) {}\n";
    expect(spansText(alias, introducedName(before, alias)!.spans)).toEqual(["NewType", "NewType"]);
    const iface = "interface NewType {\n    a: string;\n    b: number;\n}\n\nfunction f(p: NewType) {}\n";
    expect(introducedName(before, iface)?.name).toBe("NewType");
  });

  it("finds tsserver's unique NewType_1 when NewType is taken", () => {
    // typescript's Extract to typedef output, verbatim: `typedef` is inserted twice too.
    const before =
      "/** @typedef {object} NewType */\n\n/** @param {{ a: number, b: number, c: number }} p */\nfunction f(p) {}\n";
    const after =
      "/**\n* @typedef {{a: number;b: number;c: number;}} NewType_1\n*/\n\n/** @typedef {object} NewType */\n\n/** @param {NewType_1} p */\nfunction f(p) {}\n";
    expect(spansText(after, introducedName(before, after)!.spans)).toEqual(["NewType_1", "NewType_1"]);
  });

  it("is null without a new name used twice", () => {
    expect(introducedName("a + b", "(a + b)")).toBeNull();
    expect(introducedName("x", "x")).toBeNull();
  });

  it("picks the declared variable, not a repeated type argument (postfix .var)", () => {
    // A whole-statement `.var` has no use of the new name — only the declaration.
    // The two `Object` type arguments must not be mistaken for it.
    const before = "    new HashMap<>();\n";
    const after = "    HashMap<Object, Object> hashMap = new HashMap<>();\n";
    const found = introducedName(before, after)!;
    expect(found?.name).toBe("hashMap");
    expect(spansText(after, found.spans)).toEqual(["hashMap"]);
    // Nested generics and repeated element types too.
    const after2 = "    Map<String, List<String>> map = new HashMap<>();\n";
    expect(introducedName("    new HashMap<>();\n", after2)?.name).toBe("map");
  });

  it("does not take a comparison's `<` for type arguments", () => {
    // The new method's declaration follows `n < 3`: it is still found.
    const before = "  void f(int n) {\n    print(n * 2);\n    if (n < 3) return;\n  }\n";
    const after =
      "  void f(int n) {\n    extracted(n);\n    if (n < 3) return;\n  }\n\n" +
      "  private void extracted(int n) {\n    print(n * 2);\n  }\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("extracted");
    expect(spansText(after, found.spans)).toEqual(["extracted", "extracted"]);
    // A `.var` on a comparison: the declared name, not the operand after `<`.
    expect(introducedName("    a < b;\n", "    boolean less = a < b;\n")?.name).toBe("less");
  });

  it("takes the variable, not a type whose import the server added (#11076)", () => {
    // java-analyzer imports the declared type: `Set` is new twice (import and declaration).
    const before =
      "import java.util.HashMap;\n\npublic class A {\n  void test() {\n    new HashMap().entrySet().clear();\n  }\n}\n";
    const after =
      "import java.util.HashMap;\nimport java.util.Set;\n\npublic class A {\n  void test() {\n" +
      "    Set entrySet = new HashMap().entrySet();\n    entrySet.clear();\n  }\n}\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("entrySet");
    expect(found.spans.map((s) => after.slice(s.from - 4, s.to + 2))).toEqual(["Set entrySet =", "    entrySet.c"]);
    // A postfix `.var` on the whole statement: the declared name alone.
    const statement = before.replace(".clear()", "");
    const declared = after.replace("    entrySet.clear();\n", "");
    expect(spansText(declared, introducedName(statement, declared)!.spans)).toEqual(["entrySet"]);
  });

  it("keeps an added import from widening the edit to the code above it", () => {
    // Another method's own `entrySet` sits between the import and the edit.
    const other = "  void other() {\n    Object entrySet = 1;\n    use(entrySet);\n  }\n";
    const filler = "  int f0() { return foo; }\n".repeat(1500);
    const before = `import java.util.HashMap;\n\nclass A {\n${other}${filler}  void test() {\n    new HashMap().entrySet().clear();\n  }\n}\n`;
    const after = before
      .replace("HashMap;\n", "HashMap;\nimport java.util.Set;\n")
      .replace(
        "    new HashMap().entrySet().clear();",
        "    Set entrySet = new HashMap().entrySet();\n    entrySet.clear();",
      );
    const found = introducedName(before, after)!;
    expect(found.name).toBe("entrySet");
    const edit = after.indexOf("void test()");
    expect(found.spans).toHaveLength(2);
    expect(found.spans.every((s) => s.from > edit && after.slice(s.from, s.to) === "entrySet")).toBe(true);
  });

  it("skips imports of every form a server adds", () => {
    const imported = (before: string, after: string) => introducedName(before, after)?.name;
    // The first import of a Java file.
    const java = "class A {\n  void m() {\n    g(f());\n  }\n}\n";
    const javaAfter = `import java.util.List;\n\n${java.replace("g(f());", "List items = f();\n    g(items);")}`;
    expect(imported(java, javaAfter)).toBe("items");
    expect(imported("g(f())\n", "import kotlin.collections.List\n\nval items: List<Int> = f()\ng(items)\n")).toBe(
      "items",
    );
    // Into an existing multi-line list: TypeScript, Python and Rust.
    const ts = (names: string) => `import {\n${names}} from "./list";\n\n`;
    expect(imported(`${ts("  A,\n")}g(f());\n`, `${ts("  A,\n  List,\n")}const items: List = f();\ng(items);\n`)).toBe(
      "items",
    );
    const py = (names: string) => `from m import (\n${names})\n\n`;
    expect(imported(`${py("    A,\n")}g(f())\n`, `${py("    A,\n    List,\n")}items: List = f()\ng(items)\n`)).toBe(
      "items",
    );
    const rs = (names: string) => `pub(crate) use std::collections::{\n${names}};\n\nfn m() {\n`;
    expect(
      imported(
        `${rs("    A,\n")}    g(f());\n}\n`,
        `${rs("    A,\n    HashSet,\n")}    let items: HashSet<u8> = f();\n    g(items);\n}\n`,
      ),
    ).toBe("items");
    expect(
      imported(
        "package main\n\nfunc m() {\n\tg(f())\n}\n",
        'package main\n\nimport (\n\t"list"\n)\n\nfunc m() {\n\titems := list.F()\n\tg(items)\n}\n',
      ),
    ).toBe("items");
  });

  it("skips a C# using", () => {
    const other = "  void Other() {\n    var count = 1;\n    Use(count);\n  }\n";
    const before = `using System;\n\nclass A {\n${other}  void M() {\n    G(new List<int>().Count);\n  }\n}\n`;
    const after = before
      .replace("using System;\n", "using System;\nusing System.Collections.Generic;\n")
      .replace("G(new List<int>().Count);", "int count = new List<int>().Count;\n    G(count);");
    const found = introducedName(before, after)!;
    expect(found.name).toBe("count");
    expect(found.spans.every((s) => s.from > after.indexOf("void M"))).toBe(true);
  });

  it("does not take code that starts like an import for one", () => {
    const sum = (before: string, after: string) => spansText(after, introducedName(before, after)?.spans ?? []);
    // Kotlin: a `use { }` block, `import` as a variable name, `from_path` / `user` in Python and Rust.
    expect(
      sum(
        "with(s) {\n  use {\n    g(a + b)\n  }\n}\n",
        "with(s) {\n  use {\n    val sum = a + b\n    g(sum)\n  }\n}\n",
      ),
    ).toEqual(["sum", "sum"]);
    expect(sum("import += g(a + b)\n", "val sum = a + b\nimport += g(sum)\n")).toEqual(["sum", "sum"]);
    expect(sum("  import  = a + b\n", "  val sum = a + b\n  import  = sum\n")).toEqual(["sum", "sum"]);
    expect(sum("    used = base + ext\n", "    from_path = base + ext\n    used = from_path\n")).toEqual([
      "from_path",
      "from_path",
    ]);
    expect(sum("  g(a + b);\n", "  let user = a + b;\n  g(user);\n")).toEqual(["user", "user"]);
    // A bracket in a comment inside an import list does not swallow the code after it.
    const list = "from m import (\n    A,  # (legacy\n    B,\n)\n\n";
    expect(sum(`${list}def f():\n    g(a + b)\n`, `${list}def f():\n    total = a + b\n    g(total)\n`)).toEqual([
      "total",
      "total",
    ]);
  });

  it("takes the field after the receiver from pylsp-rope's convert local variable to field", () => {
    const before = "def set_price(self):\n        price = 10\n        return price * 2\n";
    const after = "def set_price(self):\n        self.price = 10\n        return self.price * 2\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("price");
    expect(spansText(after, found.spans)).toEqual(["price", "price"]);
    expect(found.spans.map((s) => after.slice(s.from - 5, s.from))).toEqual(["self.", "self."]);
  });

  it("takes the field for a single converted occurrence", () => {
    const before = "def set_price(self):\n        price = 10\n";
    const after = "def set_price(self):\n        self.price = 10\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("price");
    expect(spansText(after, found.spans)).toEqual(["price"]);
  });

  it("takes the field after a class-method receiver too", () => {
    const before = "class A:\n    @classmethod\n    def make(cls):\n        name = 1\n        return name\n";
    const after = "class A:\n    @classmethod\n    def make(cls):\n        cls.name = 1\n        return cls.name\n";
    const found = introducedName(before, after)!;
    expect(found.name).toBe("name");
    expect(spansText(after, found.spans)).toEqual(["name", "name"]);
  });

  it("does not rename the receiver when the properties differ", () => {
    const before = "def f(self):\n        a = 10\n        b = 20\n        return a + b\n";
    const after = "def f(self):\n        self.a = 10\n        self.b = 20\n        return self.a + self.b\n";
    expect(introducedName(before, after)).toBeNull();
    // A receiver that is not a keyword goes through `byName`; it is not renamed either.
    const objBefore = "def f(obj):\n        a = 10\n        b = 20\n        return a + b\n";
    const objAfter = "def f(obj):\n        obj.a = 10\n        obj.b = 20\n        return obj.a + obj.b\n";
    expect(introducedName(objBefore, objAfter)).toBeNull();
  });
});

describe("introducedName with imports", () => {
  const name = (before: string, after: string) => introducedName(before, after)?.name;

  it("drops an added list whose closing line matches an existing one", () => {
    const other = "def other():\n    items = 1\n    use(items)\n\n";
    const before = `from a import (\n    X,\n)\n\n${other}def m():\n    g(f())\n`;
    const after = before
      .replace("    X,\n)\n", "    X,\n)\nfrom b import (\n    List,\n)\n")
      .replace("    g(f())", "    items: List = f()\n    g(items)");
    const found = introducedName(before, after)!;
    expect(found.name).toBe("items");
    expect(found.spans.every((s) => s.from > after.indexOf("def m"))).toBe(true);
  });

  it("finds lists that open after a default import or a comment, nest, or close mid-line", () => {
    const code = "\nconst items: List = f();\ng(items);\n";
    const ts = (names: string) => `import React, {\n  useState,\n${names}} from "react";\n`;
    expect(name(`${ts("")}\ng(f());\n`, ts("  List,\n") + code)).toBe("items");
    const tsInline = (names: string) => `import {\n  A${names} } from "a";\n`;
    expect(name(`${tsInline("")}\ng(f());\n`, tsInline(", List") + code)).toBe("items");
    const py = (names: string) => `from m import (  # noqa\n    A,\n${names}    B)\n\n`;
    expect(name(`${py("")}g(f())\n`, `${py("    List,\n")}items: List = f()\ng(items)\n`)).toBe("items");
    const rs = (names: string) => `use std::{\n    collections::{\n        HashMap,\n    },\n    A,\n${names}};\n\n`;
    expect(
      name(
        `${rs("")}fn m() {\n    g(f());\n}\n`,
        `${rs("    HashSet,\n")}fn m() {\n    let items: HashSet<u8> = f();\n    g(items);\n}\n`,
      ),
    ).toBe("items");
  });

  it("drops the blank line added with a first import or a new import group", () => {
    const other = "  void other() {\n    Object entrySet = 1;\n    use(entrySet);\n  }\n";
    const body = `class A {\n${other}  void test() {\n    new HashMap().entrySet().clear();\n  }\n}\n`;
    const edit = (text: string) =>
      text.replace(
        "    new HashMap().entrySet().clear();",
        "    Set entrySet = new HashMap().entrySet();\n    entrySet.clear();",
      );
    for (const [before, after] of [
      [`package p;\n\n${body}`, `package p;\n\nimport java.util.Set;\n\n${edit(body)}`],
      [`import org.foo.Bar;\n\n${body}`, `import java.util.Set;\n\nimport org.foo.Bar;\n\n${edit(body)}`],
    ]) {
      const found = introducedName(before!, after!)!;
      expect(found.name).toBe("entrySet");
      expect(found.spans.every((s) => s.from > after!.indexOf("void test"))).toBe(true);
    }
  });

  it("never falls back to the imported type", () => {
    // A `.var` with a type annotation has no `name =` to find: no rename rather than `List`.
    expect(introducedName("f()\n", "import kotlin.collections.List\n\nval items: List<Int> = f()\n")).toBeNull();
  });

  it("does not take a dynamic import( for an import list", () => {
    const before = 'import { A } from "a";\n\nimport(\n  "./x"\n).then((m) => {\n  g(a + b);\n});\n';
    const after = before
      .replace('import { A } from "a";', 'import { A } from "a";\nimport { List } from "list";')
      .replace("  g(a + b);", "  const sum: List = a + b;\n  g(sum);");
    expect(spansText(after, introducedName(before, after)!.spans)).toEqual(["sum", "sum"]);
  });
});

describe("occurrenceVariants", () => {
  const action = (title: string): CodeAction => ({
    title,
    kind: "refactor.extract.variable",
    isPreferred: false,
    disabledReason: null,
    edit: null,
    command: null,
    data: null,
    server: 1,
  });

  it("pairs the single and the all-occurrences action", () => {
    const one = action("Extract to local variable");
    const all = action("Extract to local variable (replace all occurrences)");
    expect(occurrenceVariants([one, all])).toEqual({ one, all });
    expect(occurrenceVariants([one])).toBeNull();
    expect(occurrenceVariants([one, action("Extract to field"), all])).toBeNull();
    // rope's "similar statements" are the other occurrences.
    const rope = action("Extract variable");
    const similar = action("Extract variable including similar statements");
    expect(occurrenceVariants([similar, rope])).toEqual({ one: rope, all: similar });
  });
});

describe("chooseOccurrences", () => {
  const action = (title: string) => ({ title, kind: "refactor.extract.variable", server: 1 }) as CodeAction;
  const one = action("Extract to local variable");
  const all = action("Extract to local variable (replace all occurrences)");
  const viewOf = (doc: string, selected: string) => {
    const from = doc.indexOf(selected);
    return new EditorView({
      state: EditorState.create({ doc, selection: { anchor: from, head: from + selected.length } }),
    });
  };

  it("asks when the selected expression occurs more than once", () => {
    openPopup.mockClear();
    expect(chooseOccurrences(viewOf("f(a + b); g(a + b);", "a + b"), [one, all], "extractVariable")).toBe(true);
    expect(openPopup).toHaveBeenCalledWith(expect.objectContaining({ title: "Multiple occurrences found" }));
  });

  it("introduces it directly when it occurs once", async () => {
    openPopup.mockClear();
    applyCodeAction.mockClear();
    expect(chooseOccurrences(viewOf("f(a + b); g(c);", "a + b"), [one, all], "extractVariable")).toBe(true);
    expect(openPopup).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(applyCodeAction).toHaveBeenCalledWith(expect.anything(), one));
  });
});

describe("renameIntroduced", () => {
  const renamed = (language: string, name: string) => {
    const doc = "x = f(); g(x)";
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [lspDoc.of({ doc: 1, path: "/p/a", language, uiMode: null, readOnly: false })],
      }),
    });
    const spans = [0, 11].map((from) => ({ from, to: from + 1 }));
    renameIntroduced(view, spans, "x", name);
    const text = view.state.doc.toString();
    view.destroy();
    return text;
  };

  it("takes a name reserved only in other languages and keeps the old one for a keyword", () => {
    expect(renamed("typescript", "end")).toBe("end = f(); g(end)");
    expect(renamed("ruby", "end")).toBe("x = f(); g(x)");
    expect(renamed("go", "range")).toBe("x = f(); g(x)");
    expect(renamed("python", "range")).toBe("range = f(); g(range)");
  });
});
