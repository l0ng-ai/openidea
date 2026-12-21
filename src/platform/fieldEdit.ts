import type { Action } from "./actions";

/** The event the keyboard dispatcher sends an editor-based text field (`TextField`) for a `fieldEdit`. */
export const FIELD_EDIT_EVENT = "openidea:field-edit";

/**
 * The change an editor action's `fieldEdit` makes to a text field: on its selection, or on the
 * word at its caret. Null when there is nothing to change.
 */
export function fieldEditChange(
  value: string,
  from: number,
  to: number,
  { edit, word }: NonNullable<Action["fieldEdit"]>,
): { from: number; to: number; text: string } | null {
  const isWord = (at: number) => at >= 0 && at < value.length && word.test(value[at]!);
  if (from === to) {
    while (isWord(from - 1)) from--;
    while (isWord(to)) to++;
  }
  if (from === to) return null;
  const text = edit(value.slice(from, to));
  if (text === null || text === value.slice(from, to)) return null;
  return { from, to, text };
}
