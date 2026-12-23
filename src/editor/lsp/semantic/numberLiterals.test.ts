import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../lsp";
import { ensureLanguageSemantics, languageSemantics } from "./languages";

const views: EditorView[] = [];

await Promise.all(["java", "typescript"].map(ensureLanguageSemantics));

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `|`, or the text between two of them selected. */
function mount(marked: string, language: string, readOnly = false) {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const ctx: EditorDocContext = { doc: 3, path: "/p/a", language, uiMode: language, readOnly };
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    extensions: [lspDoc.of(ctx), language === "java" ? java() : javascript({ typescript: true })],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const numberIntentions = (view: EditorView, language: string) =>
  (languageSemantics(language)?.intentions?.(view) ?? []).filter((i) => i.id.startsWith("number."));

/** Every number intention offered in `marked`, with the text it leaves. */
function results(marked: string, language: string): Record<string, string> {
  return Object.fromEntries(
    numberIntentions(mount(marked, language), language).map(({ id }) => {
      const view = mount(marked, language);
      void numberIntentions(view, language)
        .find((i) => i.id === id)!
        .run();
      return [id.slice("number.".length), view.state.doc.toString()];
    }),
  );
}

/** The same for the literal alone, as an initializer. */
function rewrites(literal: string, language: string) {
  const [before, after] = language === "java" ? ["class X { Object a = ", "; }"] : ["const a = ", ";"];
  return Object.fromEntries(
    Object.entries(results(`${before}|${literal}${after}`, language)).map(([id, doc]) => {
      expect(doc.startsWith(before) && doc.endsWith(after), doc).toBe(true);
      return [id, doc.slice(before.length, -after.length)];
    }),
  );
}

describe("number literal intentions in Java", () => {
  it("writes an integer in the other bases", () => {
    expect(rewrites("255", "java")).toEqual({ toHex: "0xff", toBinary: "0b11111111", toOctal: "0377" });
    expect(rewrites("0XfF", "java")).toEqual({ toDecimal: "255", toBinary: "0b11111111", toOctal: "0377" });
    expect(rewrites("0b101", "java")).toEqual({ toDecimal: "5", toHex: "0x5", toOctal: "05" });
    expect(rewrites("017", "java")).toEqual({ toDecimal: "15", toHex: "0xf", toBinary: "0b1111" });
  });

  it("keeps the suffix of a long and regroups underscores", () => {
    expect(rewrites("0xFFFF_FFFFL", "java")).toEqual({
      toDecimal: "4_294_967_295L",
      toBinary: "0b1111_1111_1111_1111_1111_1111_1111_1111L",
      toOctal: "037_777_777_777L",
      removeUnderscores: "0xFFFFFFFFL",
    });
    expect(rewrites("10l", "java")).toMatchObject({ toHex: "0xal" });
  });

  it("does not write a negative value as decimal", () => {
    expect(rewrites("0x7fffffff", "java").toDecimal).toBe("2147483647");
    expect(rewrites("0x80000000", "java")).toEqual({
      toBinary: `0b1${"0".repeat(31)}`,
      toOctal: "020000000000",
      insertUnderscores: "0x8000_0000",
    });
    expect(rewrites("0x8000000000000000L", "java").toDecimal).toBeUndefined();
    expect(results("class X { int a = -|2147483648; }", "java").toHex).toBe("class X { int a = -0x80000000; }");
  });

  it("does not convert a number that is too large for its type", () => {
    expect(rewrites("2147483649", "java")).toEqual({ insertUnderscores: "2_147_483_649" });
    expect(rewrites("0x1_0000_0000", "java")).toEqual({ removeUnderscores: "0x100000000" });
  });

  it("adds underscores to integers and to both sides of a decimal point", () => {
    const inserted = (literal: string) => rewrites(literal, "java").insertUnderscores;
    expect(inserted("1000000")).toBe("1_000_000");
    expect(inserted("0xCAFEBABE")).toBe("0xCAFE_BABE");
    expect(inserted("01234")).toBe("01_234");
    expect(inserted("12345.67891f")).toBe("12_345.678_91f");
    expect(inserted("10000e10")).toBe("10_000e10");
    expect(inserted("1000d")).toBe("1_000d");
    expect(inserted(".12345")).toBe(".123_45");
    for (const literal of ["999", "0xFFFF", "0777", "1.125", "1e1000", "0x12345.8p3"])
      expect(inserted(literal), literal).toBeUndefined();
  });

  it("does not rewrite part of a number the grammar cuts short", () => {
    for (const literal of ["0x1__0", "0xFF__FF", "0b1__1"]) expect(rewrites(literal, "java"), literal).toEqual({});
  });

  it("does not convert zero or a floating-point number", () => {
    for (const literal of ["0", "0L", "0x0", "1.5", "10f", "1e3"])
      expect(rewrites(literal, "java"), literal).toEqual({});
  });
});

describe("number literal intentions in TypeScript", () => {
  it("writes octal numbers with 0o and keeps the suffix of a BigInt", () => {
    expect(rewrites("493", "typescript")).toEqual({ toHex: "0x1ed", toBinary: "0b111101101", toOctal: "0o755" });
    expect(rewrites("0o755", "typescript").toDecimal).toBe("493");
    expect(rewrites("0xffffffffffffffffffn", "typescript").toDecimal).toBe("4722366482869645213695n");
  });

  it("leaves legacy octal numbers alone", () => {
    for (const literal of ["01234", "0891"]) expect(rewrites(literal, "typescript"), literal).toEqual({});
  });

  it("does not put a decimal number in front of a member access", () => {
    expect(results("const a = |0xff.toString();", "typescript")).toEqual({
      toBinary: "const a = 0b11111111.toString();",
      toOctal: "const a = 0o377.toString();",
    });
  });

  it("adds underscores to a decimal number followed by a member access", () => {
    expect(rewrites("1234.5678", "typescript")).toEqual({ insertUnderscores: "1_234.567_8" });
    expect(results("const a = |1000..toFixed();", "typescript")).toEqual({
      insertUnderscores: "const a = 1_000..toFixed();",
    });
  });
});

describe("where number literal intentions are offered", () => {
  it("takes the literal the caret is in or touches and keeps the caret on it", () => {
    for (const marked of ["f(|255, 7)", "f(2|55, 7)", "f(255|, 7)"])
      expect(results(marked, "typescript").toHex, marked).toBe("f(0xff, 7)");
    const view = mount("f(0b11111111|, 7)", "typescript");
    void numberIntentions(view, "typescript")[0]!.run();
    expect(view.state.doc.toString()).toBe("f(255, 7)");
    expect(view.state.selection.main).toMatchObject({ from: 5, to: 5 });
  });

  it("is not offered in text, with a selection or in a read-only file", () => {
    for (const marked of ['f("2|55")', "f() // 2|55", "a2|55()", "f(|255|)"])
      expect(results(marked, "typescript"), marked).toEqual({});
    expect(numberIntentions(mount("f(|255)", "typescript", true), "typescript")).toEqual([]);
  });

  it("does nothing when the number is gone by the time it runs", () => {
    const view = mount("f(|255)", "typescript");
    const [toHex] = numberIntentions(view, "typescript");
    view.dispatch({ changes: { from: 2, to: 5, insert: "x" } });
    void toHex!.run();
    expect(view.state.doc.toString()).toBe("f(x)");
  });
});
