/**
 * Overwrite mode (Insert key, as in IDEA): typed characters replace the ones
 * after the caret (never the line break) and the caret is drawn as a block.
 */
import { codePointSize, EditorSelection, Prec, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

export const setOverwrite = StateEffect.define<boolean>();

export function isOverwrite(state: EditorState): boolean {
  return state.field(overwriteField, false) ?? false;
}

export function toggleOverwrite(view: EditorView): boolean {
  view.dispatch({ effects: setOverwrite.of(!isOverwrite(view.state)) });
  return true;
}

function overwriteEnd(state: EditorState, from: number, text: string) {
  let to = from;
  const line = state.doc.lineAt(from);
  // Match code points, but keep document offsets in UTF-16 units.
  for (const char of text) {
    if (to === line.to) break;
    const size = codePointSize(line.text.codePointAt(to - line.from)!);
    // A DOM diff may supply just the high surrogate and reuse the existing low one.
    to += size === 2 && /^[\ud800-\udbff]$/.test(char) ? 1 : size;
  }
  return to;
}

// Let CodeMirror replace and cancel IME previews. Only the committed text consumes characters.
const overwriteComposition = ViewPlugin.fromClass(
  class {
    start?: EditorState;
    timer?: ReturnType<typeof setTimeout>;
    constructor(readonly view: EditorView) {}
    destroy() {
      clearTimeout(this.timer);
    }
  },
  {
    eventHandlers: {
      compositionstart() {
        clearTimeout(this.timer);
        this.start = isOverwrite(this.view.state) ? this.view.state : undefined;
      },
      compositionend({ data }) {
        const start = this.start;
        if (!start) return;
        // CodeMirror may still have a pending DOM change when compositionend fires.
        this.timer = setTimeout(() => {
          this.start = undefined;
          const { state } = this.view;
          if (!data || /[\r\n]/.test(data) || state.readOnly || !isOverwrite(state)) return;
          const expected = start.update({ ...start.replaceSelection(data), filter: false });
          if (!state.doc.eq(expected.newDoc) || !state.selection.eq(expected.newSelection)) return;
          const changes = state.selection.ranges.flatMap((r, i, ranges) => {
            if (!start.selection.ranges[i]!.empty) return [];
            const next = ranges[i + 1];
            const end = overwriteEnd(state, r.head, data);
            return [{ from: r.head, to: next ? Math.min(end, next.head - data.length) : end }];
          });
          this.view.dispatch({ changes, userEvent: "input.type.compose" });
        }, 0);
      },
    },
  },
);

const overwriteInput = EditorView.inputHandler.of((view, _from, _to, text) => {
  const { state } = view;
  if (!isOverwrite(state) || state.readOnly || view.plugin(overwriteComposition)?.start || /[\r\n]/.test(text))
    return false;
  const tr = state.changeByRange((r) => {
    const to = r.empty ? overwriteEnd(state, r.head, text) : r.to;
    return { changes: { from: r.from, to, insert: text }, range: EditorSelection.cursor(r.from + text.length) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
});

export const overwriteField = StateField.define<boolean>({
  create: () => false,
  update: (on, tr) => tr.effects.reduce((acc, e) => (e.is(setOverwrite) ? e.value : acc), on),
  provide: (f) => [
    overwriteComposition,
    Prec.highest(overwriteInput),
    EditorView.editorAttributes.compute([f], (s): Record<string, string> =>
      s.field(f) ? { class: "cm-openidea-blockCaret" } : {},
    ),
  ],
});
