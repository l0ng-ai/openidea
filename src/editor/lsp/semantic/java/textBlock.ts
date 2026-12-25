/**
 * Replace with regular string literal: turns the text block at the caret into a string literal, or
 * into a concatenation with one line of its text per literal.
 */
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { literalAt, literalSeparator, startsLiteral, TIGHTER } from "./breakString";
import { textBlockLines } from "./copyString";

/**
 * Escapes that would mean something else in a string literal: `\u0022` and other Unicode escapes for
 * a quote, a backslash or white space, which Java reads before it splits the code into tokens, and an
 * octal escape that the next line's digit would join (`\1\` + line break + `2`).
 */
const UNSAFE =
  /\\u+(?:00(?:22|5c|0[9a-d]|1[c-f]|20)|1680|20(?:0[0-689a]|2[89]|5f)|3000)|\\[0-7]{1,2}(?:\\\n)+(?:[0-7]|\\u+003[0-7])/i;

/** Null when there is no text block at `pos` or its text can't be carried over as it is written. */
function regularString(state: EditorState, pos: number): ChangeSpec | null {
  const block = literalAt(state, pos, "TextBlock");
  if (!block) return null;
  const { from, to, parent } = block;
  const lines = textBlockLines(state.sliceDoc(from, to));
  // The grammar ends a block at an escaped `\"""`: the node's last quotes are no delimiter then.
  if (!lines || endsInEscape(lines.at(-1)!) || !startsLiteral(state, from)) return null;
  const text = lines.join("\n");
  if (UNSAFE.test(text)) return null;

  // `\` at the end of a line joins it with the next one.
  const joined = text.replace(/\\[^]|"/g, (m) => (m === "\\\n" ? "" : m === '"' ? '\\"' : m));
  const pieces = joined.split("\n").map((line, i, all) => (i < all.length - 1 ? `${line}\\n` : line));
  // The closing delimiter on its own line adds no text after the last line break.
  if (pieces.length > 1 && !pieces.at(-1)) pieces.pop();
  const insert = pieces.map((piece) => `"${piece}"`).join(literalSeparator(state, from));
  return { from, to, insert: pieces.length > 1 && TIGHTER.has(parent?.name ?? "") ? `(${insert})` : insert };
}

const endsInEscape = (line: string) => /\\$/.test(line.replace(/\\\\/g, ""));

export function javaTextBlockIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!regularString(state, state.selection.main.head)) return [];
  return [
    {
      id: "java.textBlockToString",
      label: tx`Replace with regular string literal`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = regularString(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
