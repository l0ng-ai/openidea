/**
 * IDEA's Quick Evaluate feedback: while a value popup is open, the evaluated
 * expression stays underlined in the text. Quick Evaluate sets the range; the
 * popup closing (Escape, a click, the program resuming) clears it again.
 */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { hintField } from "@/editor/lsp/hint";
import styles from "./editor.module.css";

const setUnderline = StateEffect.define<{ from: number; to: number } | null>();

const underlineMark = Decoration.mark({ class: styles.evalUnderline });

const underlineField = StateField.define<{ deco: DecorationSet; hadHint: boolean }>({
  create: () => ({ deco: Decoration.none, hadHint: false }),
  update(value, tr) {
    let deco = value.deco;
    let hadHint = value.hadHint;
    for (const e of tr.effects) {
      if (e.is(setUnderline)) {
        // A fresh underline: its hint has not opened yet, so "hint closed" cannot apply to it.
        deco =
          e.value && e.value.from < e.value.to
            ? Decoration.set([underlineMark.range(e.value.from, e.value.to)])
            : Decoration.none;
        hadHint = false;
      }
    }
    const hint = tr.state.field(hintField, false);
    if (deco !== Decoration.none && hint != null) hadHint = true;
    // The popup closed (Escape, a click, the program resuming): the underline goes with it.
    if (deco !== Decoration.none && hadHint && hint === null) {
      deco = Decoration.none;
      hadHint = false;
    }
    return { deco: tr.docChanged ? deco.map(tr.changes) : deco, hadHint };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/** Underlines the evaluated expression while its value popup is open. */
export function underlineExpression(view: EditorView, from: number, to: number) {
  view.dispatch({ effects: setUnderline.of({ from, to }) });
}

/** Clears the underline: called when the value popup closes. */
export function clearExpressionUnderline(view: EditorView) {
  view.dispatch({ effects: setUnderline.of(null) });
}

/** The underlined range while a value popup is open, for tests and the popup itself. */
export function expressionUnderline(view: EditorView): { from: number; to: number } | null {
  const set = view.state.field(underlineField).deco;
  for (const it = set.iter(); it.value; it.next()) return { from: it.from, to: it.to };
  return null;
}

export function expressionHighlight(): Extension {
  return underlineField;
}
