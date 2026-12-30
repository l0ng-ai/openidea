/**
 * Bracket pairing for input methods that compose even a plain `(`: `closeBrackets()` leaves
 * composed text alone, so the pair is completed once the bracket is committed. Quotes are not
 * covered: dead keys compose those on many layouts.
 */
import { insertBracket } from "@codemirror/autocomplete";
import type { EditorState } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import { isOverwrite } from "./overwrite";
import { pairsPlaceholder, stepsOverCloser } from "./smartKeys";

/** Edits `view` as typing `text` into `start` would have, when the commit only added `text`. */
function finishBracket(view: EditorView, start: EditorState, text: string) {
  const { state } = view;
  const { main, ranges } = start.selection;
  if (state.readOnly || view.compositionStarted || ranges.length > 1 || !main.empty) return;
  const committed = start.update({ ...start.replaceSelection(text), filter: false });
  if (!state.doc.eq(committed.newDoc) || !state.selection.eq(committed.newSelection)) return;
  const { head } = state.selection.main;
  const pair = insertBracket(start, text);
  if (stepsOverCloser(start, text) || pair?.newDoc.length === start.doc.length) {
    view.dispatch({ changes: { from: head, to: head + 1 }, userEvent: "input.type.compose" });
  } else if (text === "{" && pairsPlaceholder(start, main.head)) {
    view.dispatch({ changes: { from: head, insert: "}" }, userEvent: "input.type.compose" });
  } else if (pair?.newDoc.length === start.doc.length + 2) {
    view.dispatch({
      changes: { from: head, insert: pair.newDoc.sliceString(head, head + 1) },
      selection: pair.newSelection,
      effects: pair.effects,
      userEvent: "input.type.compose",
    });
  }
}

export const imeBrackets = ViewPlugin.fromClass(
  class {
    start: EditorState | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
    destroy() {
      clearTimeout(this.timer);
    }
  },
  {
    eventHandlers: {
      compositionstart(_event, view) {
        clearTimeout(this.timer);
        this.start = isOverwrite(view.state) ? undefined : view.state;
      },
      compositionend({ data }, view) {
        const { start } = this;
        this.start = undefined;
        if (!start || !/^[()[\]{}]$/.test(data ?? "")) return;
        // CodeMirror reads the commit from the DOM after this event (a microtask).
        this.timer = setTimeout(() => finishBracket(view, start, data), 0);
      },
    },
  },
);
