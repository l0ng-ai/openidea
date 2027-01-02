/**
 * IDEA-style read-only feedback. `EditorState.readOnly` keeps the caret visible and
 * the text selectable/copyable while refusing every document change; this extension
 * only reports *attempted* edits with the usual caret balloon. It deliberately does
 * not use `EditorView.editable.of(false)`, which hides the caret and blocks focus.
 */
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";

const HINT_TIMEOUT = 2500;

function reportReadOnly(view: EditorView): boolean {
  if (!view.state.readOnly) return false;
  showHint(view, tx("File is read-only"), { tone: "warning", timeout: HINT_TIMEOUT });
  // Return false so CodeMirror's own read-only guards still refuse the actual edit.
  return false;
}

/** Raise "File is read-only" above the caret when the user tries to change a read-only document. */
export const readOnlyHintExtension: Extension = EditorView.domEventHandlers({
  beforeinput: (_event, view) => reportReadOnly(view),
  paste: (_event, view) => reportReadOnly(view),
  cut: (_event, view) => reportReadOnly(view),
  drop: (_event, view) => reportReadOnly(view),
});
