/** The line break of Enter and of the commands built on it. */
import { insertNewlineAndIndent } from "@codemirror/commands";
import { getIndentation, IndentContext } from "@codemirror/language";
import type { ChangeSpec, EditorState, Line, StateCommand } from "@codemirror/state";

/** The indent Enter gives the line after the text of `line`; null when the language has no rules for it. */
export function indentAfter(state: EditorState, { from, text }: Line): number | null {
  const end = from + text.trimEnd().length;
  return getIndentation(new IndentContext(state, { simulateBreak: end }), end);
}

/**
 * CodeMirror's `insertNewlineAndIndent`, but as in IDEA the indent before a caret stays on the line the
 * caret leaves. CodeMirror removes it when the line has nothing else there, and ↑ then finds an empty
 * line and puts the caret at its start. Saving strips it like other trailing spaces.
 */
export const newlineAndIndent: StateCommand = ({ state, dispatch }) =>
  insertNewlineAndIndent({
    state,
    dispatch(tr) {
      const removed = new Map<number, ChangeSpec>();
      for (const { from } of state.selection.ranges) {
        const line = state.doc.lineAt(from);
        const insert = line.text.slice(0, from - line.from);
        const start = tr.changes.mapPos(line.from, -1);
        if (!insert || removed.has(start) || /\S/.test(insert) || tr.newDoc.lineAt(start).length) continue;
        removed.set(start, { from: start, insert });
      }
      if (!removed.size) dispatch(tr);
      // `tr` has been through the filters already.
      else dispatch(state.update(tr, { changes: [...removed.values()], sequential: true, filter: false }));
    },
  });
