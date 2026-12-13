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

const { chooseOccurrences, introducedName, occurrenceVariants } = await import("./serverIntroduce");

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
