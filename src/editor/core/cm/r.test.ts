import { describe, expect, it } from "vitest";
import { closeBrackets } from "@codemirror/autocomplete";
import { getIndentation, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { completedSyntaxTree } from "@/test/syntax";
import { validateEditorExtras } from "@/platform/editorSettings";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";

const support = (await loadSupport(findLanguageDescription("R", "a.R")!))!;
const open = (doc: string) => EditorState.create({ doc, extensions: [support, indentUnit.of("  ")] });

/** The text of `state`'s strings; adjacent string tokens are one. */
function strings(state: EditorState): string[] {
  const spans: { from: number; to: number }[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) => {
    if (!style.includes("tok-string")) return;
    const last = spans[spans.length - 1];
    if (last?.to === from) last.to = to;
    else spans.push({ from, to });
  });
  return spans.map(({ from, to }) => state.sliceDoc(from, to));
}

describe("R raw strings", () => {
  // Each literal is one STR_CONST in R 4.4's getParseData().
  it.each([
    ["a quote in parentheses", `r"(a "b" c)"`],
    ["an odd number of quotes", `r"(a"b)"`],
    ["an apostrophe", `r"(it's)"`],
    ["single quotes and brackets", `R'[a']'`],
    ["braces", `R"{a"b}"`],
    ["dashes", `r"---(a)" )--" )---"`],
    ["a backslash before the end", `r"(C:\\dir\\)"`],
    ["brackets of its own kind", `r"((a"))"`],
    ["the other quote after the bracket", `r"(a)')"`],
    ["an empty string", `r"()"`],
  ])("ends with %s", (_, literal) => {
    expect(strings(open(`x <- ${literal}; y <- "z"`))).toEqual([literal, `"z"`]);
  });

  it("spans lines", () => {
    const state = open(`x <- r"(a "b\n\n) # 'c\n)"; y <- 1`);
    expect(strings(state)).toEqual([`r"(a "b`, `) # 'c`, `)"`]);
  });

  it.each([
    ["a name that ends in r", `bar"(a"; b`, [`"(a"`]],
    ["no opening bracket", `r"a"; b`, [`"a"`]],
    ["a space after r", `r "(a"; b`, [`"(a"`]],
    ["an escape before r in an ordinary string", `"\\tr"; (b)`, [`"\\tr"`]],
    ["an ordinary string that ends in r", `c("\\tr"[1], "b")`, [`"\\tr"`, `"b"`]],
    ["a comment", `# r"(\nb`, []],
  ])("does not start after %s", (_, source, expected) => {
    expect(strings(open(source))).toEqual(expected);
  });

  it("re-highlights the code below when the end is typed or removed", () => {
    let state = open(`x <- r"(a"b\ny <- 'c'`);
    expect(strings(state)).toEqual([`r"(a"b`, `y <- 'c'`]);
    state = state.update({ changes: { from: 11, insert: `)"` } }).state;
    expect(strings(state)).toEqual([`r"(a"b)"`, `'c'`]);
    state = state.update({ changes: { from: 12, to: 13 } }).state;
    expect(strings(state)).toEqual([`r"(a"b)`, `y <- 'c'`]);
  });

  it("keeps the indentation of the code around a raw string", () => {
    const indentOf = (doc: string) => getIndentation(open(doc), doc.length);
    for (const literal of [`r"(a)"`, `r"(a\n    b)"`]) {
      expect(indentOf(`f <- function() {\n  x <- ${literal}\n`)).toBe(2);
      expect(indentOf(`f <- function() {\n  if (a)\n    ${literal}\n`)).toBe(2);
    }
  });

  it.each([`x <- r"(a)"`, `R'[a]'`, `f(r"--{a}--", 'b')`, `x <- "a"; y <- 'bar'`])("types %s as written", (text) => {
    const prefs = validateEditorExtras({});
    const view = new EditorView({
      extensions: [
        support,
        prefsExtension({ prefs, path: "/a.R", language: "r", readOnly: false, hardWrapAt: 120 } as never),
        closeBrackets(),
      ],
    });
    for (const char of text) {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update(view.state.replaceSelection(char), { userEvent: "input.type" });
      if (!view.state.facet(EditorView.inputHandler).some((handle) => handle(view, from, to, char, insert)))
        view.dispatch(insert());
    }
    expect(view.state.sliceDoc()).toBe(text);
    view.destroy();
  });
});
