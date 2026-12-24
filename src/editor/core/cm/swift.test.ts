import { describe, expect, it } from "vitest";
import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getIndentation, indentUnit } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { enterInStringLiteral } from "./smartKeys";

const load = async () => (await loadSupport(findLanguageDescription("Swift", "a.swift")!))!;

/** Highlighted runs of `state`, adjacent ones of a style joined. */
function highlighted(state: EditorState) {
  const result: { text: string; style: string; to: number }[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) => {
    const last = result[result.length - 1];
    if (last && last.to === from && last.style === style) {
      last.text += state.sliceDoc(from, to);
      last.to = to;
    } else result.push({ text: state.sliceDoc(from, to), style, to });
  });
  return result.map(({ text, style }) => ({ text, style }));
}

const tokens = async (doc: string) => highlighted(EditorState.create({ doc, extensions: [await load()] }));

/** The string runs of `doc`, whose code after the strings must be coloured as it is alone. */
async function strings(doc: string) {
  const after = "\nlet after = call(1) // done";
  const out = await tokens(doc + after);
  const alone = await tokens(after);
  expect(out.slice(-alone.length)).toEqual(alone);
  return out.filter((t) => t.style === "tok-string").map((t) => t.text);
}

describe("Swift strings", () => {
  it.each([
    ["a backslash before the closing quote", String.raw`#"C:\"#`],
    ["quotes", `#"say "hi" now"#`],
    ["a quote and fewer pound signs than the delimiter", `##"a"#b"##`],
    ["an opening parenthesis after a plain backslash", String.raw`#"\(a"#`],
    ["an escaped delimiter", String.raw`#"a\#"#b"#`],
    ["nothing", `#""#`],
    ["one quote, which looks like a multi-line delimiter", `#"""#`],
    ["quotes at its start, on one line", `#"""a" b"#`],
    ["a multi-line delimiter with no pound sign", `#"""\nlet a = """\n  b "c\n""" d\n"""#`],
    ["an escaped multi-line delimiter", String.raw`"""` + "\n" + String.raw`a \""" b` + `\n"""`],
    ["blank lines", `#"""\n\n"""\n\n"""#`],
  ])("reads a string with %s as one string", async (_, literal) => {
    // Neither the pound signs around it nor line breaks carry a style.
    const text = literal.replace(/^#+|#+$/g, "");
    expect(await strings(`let a = ${literal}`)).toEqual(text.split("\n").filter(Boolean));
  });

  it("reads interpolation written with the string's pound signs as code", async () => {
    const out = await tokens(String.raw`let a = #"x \(no) \#(f((1), #"in"#)) y"# + b`);
    expect(out.filter((t) => t.style === "tok-string").map((t) => t.text)).toEqual([
      String.raw`"x \(no) \#(`,
      `"in"`,
      `) y"`,
    ]);
    expect(out).toContainEqual({ text: "1", style: "tok-number" });
  });

  it("keeps a comment inside interpolation from closing it", async () => {
    expect(await strings(String.raw`let a = "x \(b /* ) #" */) y"`)).toEqual([String.raw`"x \(`, `) y"`]);
  });

  it("does not open a string in a comment, or at a directive", async () => {
    expect(await strings(`/* #" /* """ */\n#""" */\n// #"""\n#if DEBUG\n#endif`)).toEqual([]);
  });

  it("ends an unterminated one-line string with its line", async () => {
    expect(await strings(`let a = #"open`)).toEqual([`"open`]);
    expect(await strings(`let a = "open \\`)).toEqual([`"open \\`]);
  });

  it("agrees with a fresh parse after an edit inside multi-line interpolation", async () => {
    const support = await load();
    const doc = `let a = #"""\n\\#(call(\n  1\n)) tail\n"""#\nlet after = 3`;
    let state = EditorState.create({ doc, extensions: [support] });
    const original = highlighted(state);
    const from = doc.indexOf("1");
    state = state.update({ changes: { from, to: from + 1, insert: "(2)" } }).state;
    expect(highlighted(state)).toEqual(highlighted(EditorState.create({ doc: state.doc, extensions: [support] })));
    state = state.update({ changes: { from, to: from + 3, insert: "1" } }).state;
    expect(highlighted(state)).toEqual(original);
  });

  it("leaves a pound sign before a quote in a regex literal to the pattern", async () => {
    expect(await strings(`if s.contains(/#"a"/) {} // "#`)).toEqual([`"a"`]);
    expect(await strings(`s.replacing(/##"a"/, with: "#b")`)).toEqual([`"a"`, `"#b"`]);
  });

  it.each([
    ["brackets in a raw string", `func f() {\n    let a = #"{ ( \\"#\n`],
    ["a string that starts the line", `let a = b +\n        c\n"x".forEach {\n`],
    ["a comment that ends on the line", `/*\n * doc\n */ func f() {\n`],
    ["a regex literal with a pound sign and a quote", `if s.contains(/#"a"/) {\n`],
  ])("indents a block by its own line with %s", async (_, doc) => {
    const state = EditorState.create({ doc, extensions: [await load(), indentUnit.of("    ")] });
    expect(getIndentation(state, doc.length)).toBe(4);
  });

  it("keeps Enter and quote pairing in a raw string as in a plain one", async () => {
    const at = async (doc: string) => {
      const parent = document.body.appendChild(document.createElement("div"));
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: doc.replace("|", ""),
          selection: { anchor: doc.indexOf("|") },
          extensions: [await load(), closeBrackets()],
        }),
      });
      completedSyntaxTree(view.state);
      return view;
    };
    const layout = await at(`let a = #"""|"""#`);
    expect(enterInStringLiteral("swift")(layout)).toBe(false);
    layout.destroy();
    const text = await at(`let a = #"say | now"#`);
    expect(insertBracket(text.state, '"')).toBeNull();
    text.destroy();
  });
});
