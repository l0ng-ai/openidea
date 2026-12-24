/**
 * Break string on '\n': splits the string literal at the caret into a concatenation with one
 * line of its text per literal.
 */
import { getIndentUnit, indentString, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

/** Parents that bind tighter than `+`: `"a\nb".length()`, `(Object) "a\nb"`. */
export const TIGHTER = new Set(["MethodInvocation", "FieldAccess", "MethodReference", "CastExpression"]);

/** Comments and literals, each up to its real end. */
const LEXEMES = /\/\/.*|\/\*[^]*?\*\/|"""(?:[^\\"]|\\[^]|"(?!""))*"""|"(?:[^\\"\n]|\\.)*"|'(?:[^\\'\n]|\\.)*'/g;

/** `@lezer/java` ends a text block at an escaped `\"""` and reads quotes in the rest of it as literals. */
export function startsLiteral(state: EditorState, pos: number): boolean {
  for (const { index, 0: lexeme } of state.doc.toString().matchAll(LEXEMES))
    if (index + lexeme.length > pos) return index === pos;
  return false;
}

/** The literal of the given kind at `pos`; a string template (`STR."…"`), which the grammar doesn't know, isn't one. */
export function literalAt(state: EditorState, pos: number, kind: "StringLiteral" | "TextBlock"): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    // Unlike `resolveInner`, this doesn't enter a language embedded in the literal.
    const node = syntaxTree(state).resolve(pos, side);
    if (node.name === kind) return state.sliceDoc(Math.max(0, node.from - 1), node.from) !== "." ? node : null;
  }
  return null;
}

/** What separates the literals of a concatenation that replaces the literal at `from`: `+` and a line break. */
export function literalSeparator(state: EditorState, from: number): string {
  const line = state.doc.lineAt(from);
  const before = line.text.slice(0, from - line.from);
  const unit = indentString(state, getIndentUnit(state));
  // A literal that starts its line is indented already; otherwise the same indent as Enter in a string.
  const indent = /^\s*/.exec(before)![0] + (/^\s*(\+\s*)?$/.test(before) ? "" : unit + unit);
  return ` +${state.lineBreak}${indent}`;
}

/** Null when the literal at `pos` has no `\n` before its last character. */
function breakString(state: EditorState, pos: number): ChangeSpec[] | null {
  const literal = literalAt(state, pos, "StringLiteral");
  if (!literal) return null;
  const { from, to, parent } = literal;
  const text = state.sliceDoc(from + 1, to - 1);
  const breaks = [...text.matchAll(/\\./g)]
    .filter((escape) => escape[0] === "\\n" && escape.index + 2 < text.length)
    .map((escape) => from + 1 + escape.index + 2);
  if (!breaks.length || !startsLiteral(state, from)) return null;

  const insert = `"${literalSeparator(state, from)}"`;
  const changes: ChangeSpec[] = breaks.map((at) => ({ from: at, insert }));
  return TIGHTER.has(parent?.name ?? "") ? [{ from, insert: "(" }, ...changes, { from: to, insert: ")" }] : changes;
}

export function javaBreakStringIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!breakString(state, state.selection.main.head)) return [];
  return [
    {
      id: "java.breakString",
      label: tx("Break string on '\\n'"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = breakString(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
