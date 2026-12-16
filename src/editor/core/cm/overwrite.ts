/**
 * Overwrite mode (Insert key, as in IDEA): typed characters replace the ones
 * after the caret (never the line break) and the caret is drawn as a block.
 */
import { codePointSize, EditorSelection, Prec, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export const setOverwrite = StateEffect.define<boolean>();

export function isOverwrite(state: EditorState): boolean {
  return state.field(overwriteField, false) ?? false;
}

export function toggleOverwrite(view: EditorView): boolean {
  view.dispatch({ effects: setOverwrite.of(!isOverwrite(view.state)) });
  return true;
}

const overwriteInput = EditorView.inputHandler.of((view, _from, _to, text) => {
  const { state } = view;
  if (!isOverwrite(state) || state.readOnly || /[\r\n]/.test(text)) return false;
  const tr = state.changeByRange((r) => {
    let to = r.to;
    if (r.empty) {
      const line = state.doc.lineAt(r.head);
      // Match code points, but keep document offsets in UTF-16 units.
      for (const char of text) {
        if (to === line.to) break;
        const size = codePointSize(line.text.codePointAt(to - line.from)!);
        // A DOM diff may supply just the high surrogate and reuse the existing low one.
        to += size === 2 && /^[\ud800-\udbff]$/.test(char) ? 1 : size;
      }
    }
    return { changes: { from: r.from, to, insert: text }, range: EditorSelection.cursor(r.from + text.length) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
});

export const overwriteField = StateField.define<boolean>({
  create: () => false,
  update: (on, tr) => tr.effects.reduce((acc, e) => (e.is(setOverwrite) ? e.value : acc), on),
  provide: (f) => [
    Prec.highest(overwriteInput),
    EditorView.editorAttributes.compute([f], (s): Record<string, string> =>
      s.field(f) ? { class: "cm-openidea-blockCaret" } : {},
    ),
  ],
});
