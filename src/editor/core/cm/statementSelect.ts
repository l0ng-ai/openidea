import { syntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import { Direction, EditorView } from "@codemirror/view";
import { isColumnMode } from "./columnMode";

/** Only claim plain double-clicks in the whitespace after a statement's final semicolon. */
export const statementSelect = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.detail !== 2 || event.button !== 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
    return null;
  const { state } = view;
  if (isColumnMode(state)) return null;
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (pos == null) return null;
  const line = state.doc.lineAt(pos);
  const content = line.text.trimEnd();
  const end = line.from + content.length;
  if (pos < end || !content.endsWith(";")) return null;

  // The right half of the semicolon can map to the same offset as the space after it.
  if (pos === end) {
    const edge = view.coordsAtPos(end, -1);
    if (!edge) return null;
    const pastEnd =
      view.textDirectionAt(end) === Direction.RTL ? event.clientX <= edge.left : event.clientX >= edge.right;
    if (!pastEnd) return null;
  }

  // Require a real terminator and its immediate owner. Never climb to an enclosing loop or block.
  const token = syntaxTree(state).resolveInner(end, -1);
  const statement = token.parent;
  if (token.name !== ";" || !statement?.type.is("Statement") || statement.to !== end) return null;
  if (statement.parent?.name === "ForSpec") return null;
  const selection = EditorSelection.single(statement.from, statement.to);
  return { get: () => selection, update: () => false };
});
