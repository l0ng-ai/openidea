import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension, type SelectionRange } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { closeBrackets } from "@codemirror/autocomplete";
import { validateEditorExtras } from "@/platform/editorSettings";
import { prefsExtension } from "./prefs";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

/** `|` marks carets, `[`/`]` a selection. */
function make(text: string, extensions: Extension[]) {
  const ranges: SelectionRange[] = [];
  let doc = "";
  let anchor = -1;
  for (const ch of text) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "[") anchor = doc.length;
    else if (ch === "]") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges.length ? ranges : [EditorSelection.cursor(0)]),
      extensions: [EditorState.allowMultipleSelections.of(true), ...extensions],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  let out = doc.toString();
  for (const range of [...selection.ranges].sort((a, b) => b.from - a.from))
    out = range.empty
      ? out.slice(0, range.head) + "|" + out.slice(range.head)
      : out.slice(0, range.from) + "[" + out.slice(range.from, range.to) + "]" + out.slice(range.to);
  return out;
}

async function latexExtensions(smartKeys: Record<string, unknown> = {}): Promise<Extension[]> {
  const support = await loadSupport(findLanguageDescription("LaTeX", "a.tex")!);
  return [
    support!,
    closeBrackets(),
    prefsExtension({
      prefs: validateEditorExtras({ smartKeys }),
      path: "a.tex",
      showWhitespace: false,
      hardWrapAt: 120,
      readOnly: false,
      language: "latex",
    }),
  ];
}

/** Types `ch` through the editor's input handlers, as a keyboard does. */
function typeChar(view: EditorView, ch: string) {
  const range = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((handler) => handler(view, range.from, range.to, ch, insert)))
    view.dispatch(insert());
}

async function typed(text: string, chars: string, smartKeys: Record<string, unknown> = {}) {
  const view = make(text, await latexExtensions(smartKeys));
  for (const ch of chars) typeChar(view, ch);
  return show(view);
}

describe("LaTeX math delimiter pairing", () => {
  it("pairs $ and steps over the closing $, so typing $$ leaves $$", async () => {
    expect(await typed("|", "$")).toBe("$|$");
    expect(await typed("|", "$$")).toBe("$$|");
    expect(await typed("|", "$x$ and $y$")).toBe("$x$ and $y$|");
  });

  it("closes an unclosed $ with one", async () => {
    expect(await typed("costs \\$5 and $x|", "$")).toBe("costs \\$5 and $x$|");
  });

  it("pairs \\( and \\[ and steps over a manually typed closer", async () => {
    expect(await typed("|", "\\(")).toBe("\\(|\\)");
    expect(await typed("|", "\\[")).toBe("\\[|\\]");
    expect(await typed("|", "\\(\\)")).toBe("\\(\\)|");
    expect(await typed("|", "\\[\\]")).toBe("\\[\\]|");
  });

  it("surrounds a selection with $", async () => {
    expect(await typed("[x]", "$")).toBe("$[x]$");
  });

  it("deletes an empty pair with Backspace", async () => {
    const extensions = await latexExtensions();
    for (const [doc, head] of [
      ["$$", 1],
      ["\\(\\)", 2],
      ["\\[\\]", 2],
    ] as const) {
      const view = make("", extensions);
      view.dispatch({ changes: { from: 0, insert: doc }, selection: EditorSelection.cursor(head) });
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Backspace" }), "editor");
      expect(show(view)).toBe("|");
    }
  });

  it("does not pair in comments, verbatim bodies or after an escaping backslash", async () => {
    expect(await typed("% |", "$")).toBe("% $|");
    expect(await typed("|", "\\$")).toBe("\\$|");
    expect(await typed("\\begin{verbatim}\nfoo |\n\\end{verbatim}", "$")).toBe(
      "\\begin{verbatim}\nfoo $|\n\\end{verbatim}",
    );
    // Even backslash run: the dollar is not escaped and pairs.
    expect(await typed("|", "\\\\$")).toBe("\\\\$|$");
  });

  it("pairs plain brackets as before", async () => {
    expect(await typed("|", "(")).toBe("(|)");
    expect(await typed("|", "[")).toBe("[|]");
    expect(await typed("|", "{")).toBe("{|}");
  });

  it("honours the Smart Keys pairing options", async () => {
    expect(await typed("|", "$", { pairQuotes: false })).toBe("$|");
    expect(await typed("|", "\\(", { pairBrackets: false })).toBe("\\(|");
    expect(await typed("|", "$", { pairQuotes: false, pairBrackets: false })).toBe("$|");
  });

  it("does nothing in Vim Normal mode or while an input method composes", async () => {
    const vim = make("|", await latexExtensions());
    vim.dom.setAttribute("data-openidea-vim", "");
    vim.dom.setAttribute("data-vim-mode", "normal");
    typeChar(vim, "$");
    expect(show(vim)).toBe("$|");

    const composed = make("\\|", await latexExtensions());
    composed.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
    typeChar(composed, "(");
    expect(show(composed)).toBe("\\(|");
    composed.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { data: "(", bubbles: true }));
  });

  it("completes the pair at every caret, or none", async () => {
    expect(await typed("\\| \\|", "(")).toBe("\\(|\\) \\(|\\)");
  });
});
