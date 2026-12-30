/** Typing the math delimiters of LaTeX, `$`, `\(` and `\[`: loaded with the language. */
import { EditorSelection, Prec, type EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { editorPrefs } from "@/platform/editorSettings";
import { VIM_COMMAND_MODE } from "./smartKeys";

/** Styles of LaTeX tokens whose body LaTeX reads as text: comments, verbatim and URLs. */
const LATEX_RAW_TOKENS: Record<string, true> = { comment: true, monospace: true, link: true };

/** Whether LaTeX takes the text at `pos` literally: comment, verbatim body, inline verb or URL. */
function latexRawAt(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 50) ?? syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(Math.max(0, pos - 1), -1); node; node = node.parent)
    if (LATEX_RAW_TOKENS[node.type.name]) return true;
  return false;
}

/** Consecutive backslashes ending right before `pos`; an odd count escapes the next character. */
function backslashesBefore(state: EditorState, pos: number): number {
  let count = 0;
  while (pos - count > 0 && state.sliceDoc(pos - count - 1, pos - count) === "\\") count++;
  return count;
}

/** Which delimiters pair at `pos`: `$` with the quotes, `\(` and `\[` with the brackets of the Smart Keys settings. */
function pairsAt(state: EditorState, pos: number): { quotes: boolean; brackets: boolean } {
  const [pairing] = state.languageDataAt<{ brackets?: readonly string[] }>("closeBrackets", pos);
  const typed = pairing?.brackets ?? [];
  return { quotes: typed.includes('"'), brackets: typed.includes("(") };
}

const input = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main } = state.selection;
  if (state.readOnly || view.composing || view.compositionStarted || view.dom.matches(VIM_COMMAND_MODE)) return false;
  if (from !== main.from || to !== main.to) return false;
  if (text === "$") return pairsAt(state, from).quotes && latexDollar(view);
  if (text === "(" || text === "[") return pairsAt(state, from).brackets && latexOpener(view, text);
  if (text === ")" || text === "]") return pairsAt(state, from).brackets && latexCloser(view, `\\${text}`);
  return false;
});

/** Whether an unescaped `$` earlier on the line still waits for its closing one. */
function latexMathOpen(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  let open = false;
  for (let i = line.from; i < pos; i++) {
    const ch = line.text[i - line.from];
    if (ch === "\\") i++;
    else if (ch === "$") open = !open;
  }
  return open;
}

/** `$`: wraps a selection, steps over a `$` or pairs `$…$` where LaTeX reads math. */
function latexDollar(view: EditorView): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (ranges.some((r) => latexRawAt(state, r.from) || backslashesBefore(state, r.from) % 2 === 1)) return false;
  if (ranges.some((r) => !r.empty) && !editorPrefs().smartKeys.surroundSelection) return false;
  const transaction = state.changeByRange((range) => {
    if (!range.empty) {
      return {
        changes: [
          { from: range.from, insert: "$" },
          { from: range.to, insert: "$" },
        ],
        range: EditorSelection.range(range.anchor + 1, range.head + 1),
      };
    }
    const next = state.sliceDoc(range.head, range.head + 1);
    // Over the closing `$`, so typing `$$` leaves `$$`.
    if (next === "$")
      return {
        changes: { from: range.head, to: range.head + 1, insert: "$" },
        range: EditorSelection.cursor(range.head + 1),
      };
    // Before text it opens math that is there already; after an unclosed `$` it closes it.
    const pair = (!next || /[\s)\]}]/.test(next)) && !latexMathOpen(state, range.head);
    return {
      changes: { from: range.head, insert: pair ? "$$" : "$" },
      range: EditorSelection.cursor(range.head + 1),
    };
  });
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** `\(` / `\[`: types `(` or `[` right after a command backslash, closing with `\)` / `\]`. */
function latexOpener(view: EditorView, typed: "(" | "["): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (
    !ranges.every(
      (range) =>
        range.empty &&
        state.sliceDoc(range.head - 1, range.head) === "\\" &&
        backslashesBefore(state, range.head) % 2 === 1 &&
        !latexRawAt(state, range.head - 1),
    )
  )
    return false;
  const closer = typed === "(" ? "\\)" : "\\]";
  const transaction = state.changeByRange((range) => ({
    changes: { from: range.head, insert: typed + closer },
    range: EditorSelection.cursor(range.head + 1),
  }));
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** Typing `\)` / `\]` by hand steps over the closer the opener inserted instead of doubling it. */
function latexCloser(view: EditorView, closer: string): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (
    !ranges.every(
      (range) =>
        range.empty &&
        state.sliceDoc(range.head - 1, range.head) === "\\" &&
        state.sliceDoc(range.head, range.head + 2) === closer,
    )
  )
    return false;
  const transaction = state.changeByRange((range) => ({
    // The backslash typed just now goes; the caret lands after the closer.
    changes: { from: range.head - 1, to: range.head, insert: "" },
    range: EditorSelection.cursor(range.head + 1),
  }));
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** The pair around `head` that Backspace deletes as one change, or null. */
function latexPairDeletion(
  state: EditorState,
  head: number,
  options: { quotes: boolean; brackets: boolean },
): { from: number; to: number } | null {
  if (options.quotes && state.sliceDoc(head - 1, head) === "$" && state.sliceDoc(head, head + 1) === "$")
    return { from: head - 1, to: head + 1 };
  if (options.brackets) {
    const before = state.sliceDoc(head - 2, head);
    const after = state.sliceDoc(head, head + 2);
    if ((before === "\\(" && after === "\\)") || (before === "\\[" && after === "\\]"))
      return { from: head - 2, to: head + 2 };
  }
  return null;
}

/** Backspace between `$…$`, `\(…\)` or `\[…\]` deletes both delimiters. */
function latexPairBackspace(view: EditorView): boolean {
  const { state } = view;
  const options = pairsAt(state, state.selection.main.head);
  if (state.readOnly || state.selection.ranges.some((range) => !range.empty)) return false;
  if (state.selection.ranges.some((range) => !latexPairDeletion(state, range.head, options))) return false;
  const transaction = state.changeByRange((range) => {
    const deletion = latexPairDeletion(state, range.head, options)!;
    return {
      changes: { from: deletion.from, to: deletion.to, insert: "" },
      range: EditorSelection.cursor(deletion.from),
    };
  });
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
}

export const latexPairing = [
  Prec.highest(input),
  Prec.highest(keymap.of([{ key: "Backspace", run: latexPairBackspace }])),
];
