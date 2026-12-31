/**
 * The parts of a document written in a script language inside another (CFScript in a CFML page),
 * as the backend reports them (`doc_script_ranges`): `//` is a comment there, and in the markup
 * around it prints on the page. Refreshed with folding; in between, the ranges follow the edits.
 */
import { StateEffect, StateField, type EditorState } from "@codemirror/state";

/** Languages whose files have script ranges the editor asks the backend for. */
export const SCRIPT_RANGE_LANGUAGES: ReadonlySet<string> = new Set(["cfml"]);

/** `[from, to]` offset pairs, flattened. */
export const setScriptRanges = StateEffect.define<number[]>();

export const scriptRangesField = StateField.define<number[]>({
  create: () => [],
  update(ranges, tr) {
    for (const e of tr.effects) if (e.is(setScriptRanges)) return e.value;
    if (!tr.docChanged || !ranges.length) return ranges;
    // A range grows with typing at either end.
    return ranges.map((offset, i) => tr.changes.mapPos(offset, i % 2 === 0 ? -1 : 1));
  },
});

/**
 * Whether `pos` is inside a script range, its first and last character included. The ranges span the
 * script's tokens, not the tags around them, so the indentation before the first token and the
 * whitespace after the last one on their lines count as script too.
 */
export function inScriptRange(state: EditorState, pos: number): boolean {
  const ranges = state.field(scriptRangesField, false);
  if (!ranges) return false;
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    if (pos >= startWithIndent(state, ranges[i]!) && pos <= endWithTrailingSpace(state, ranges[i + 1]!)) return true;
  }
  return false;
}

function startWithIndent(state: EditorState, from: number): number {
  const line = state.doc.lineAt(from);
  const indent = /[ \t]*$/.exec(state.sliceDoc(line.from, from))![0];
  return from - indent.length;
}

function endWithTrailingSpace(state: EditorState, to: number): number {
  const line = state.doc.lineAt(to);
  const trailing = /^[ \t]*/.exec(state.sliceDoc(to, line.to))![0];
  return to + trailing.length;
}
