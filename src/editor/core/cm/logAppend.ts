import { Text, type ChangeSpec, type EditorState } from "@codemirror/state";

/** Characters a streaming log keeps, newline-free output included. */
export const LOG_MAX_CHARS = 1 << 20;
/** Lines a streaming log keeps. */
export const LOG_MAX_LINES = 5000;

/**
 * Changes that append `text` to the log in `state` and drop its oldest output, so it keeps at
 * most {@link LOG_MAX_CHARS} characters and {@link LOG_MAX_LINES} lines. With `keep` false the
 * current document (a placeholder) is replaced instead. Only `text` is copied: the retained
 * output is never turned back into a string, so a busy stream costs the size of what arrives.
 */
export function boundedAppend(state: EditorState, text: string, keep = true): ChangeSpec {
  const base = keep ? state.doc : Text.empty;
  const next = base.append(state.toText(text));
  let cut = Math.max(0, next.length - LOG_MAX_CHARS);
  // Don't start on the second half of a surrogate pair.
  if (/^[\uDC00-\uDFFF]/.test(next.sliceString(cut, cut + 1))) cut++;
  const last = next.lines;
  if (last - next.lineAt(cut).number + 1 > LOG_MAX_LINES) cut = next.line(last - LOG_MAX_LINES + 1).from;
  if (keep && cut <= base.length) {
    return [
      { from: 0, to: cut },
      { from: base.length, insert: next.slice(base.length) },
    ];
  }
  return { from: 0, to: state.doc.length, insert: next.slice(cut) };
}
