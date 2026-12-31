import { EditorSelection, type Text } from "@codemirror/state";
import { Direction, EditorView } from "@codemirror/view";
import type { EditorExtras } from "@/platform/editorSettings";
import { isColumnMode } from "./columnMode";

type LineMode = Exclude<EditorExtras["general"]["doubleClickSelection"], "word">;

/** Use logical lines even when wrapped. A whitespace-only line has empty content at its end. */
export function lineBounds(doc: Text, pos: number, mode: LineMode) {
  const line = doc.lineAt(pos);
  if (mode === "entireLine") return { from: line.from, to: Math.min(doc.length, line.to + 1) };
  const content = line.text.trimStart();
  const from = line.to - content.length;
  return { from, to: from + content.trimEnd().length };
}

/** A click on the last glyph can resolve to the same offset as a click in the space beyond it. */
function atLineEnd(view: EditorView, pos: number, x: number) {
  const line = view.state.doc.lineAt(pos);
  const end = line.from + line.text.trimEnd().length;
  if (pos !== end) return pos > end;
  const edge = view.coordsAtPos(end, -1);
  if (!edge) return false;
  return view.textDirectionAt(end) === Direction.RTL ? x <= edge.left : x >= edge.right;
}

/** Only claim plain double-clicks in trailing whitespace or past the last glyph. */
export function doubleClickLine(mode: LineMode) {
  return EditorView.mouseSelectionStyle.of((view, event) => {
    if (event.detail !== 2 || event.button !== 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
      return null;
    let anchor = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    if (isColumnMode(view.state) || !atLineEnd(view, anchor, event.clientX)) return null;
    return {
      get(current) {
        const doc = view.state.doc;
        const head = view.posAtCoords({ x: current.clientX, y: current.clientY }, false);
        const start = lineBounds(doc, anchor, mode);
        const end = lineBounds(doc, head, mode);
        return end.from < start.from
          ? EditorSelection.single(start.to, end.from)
          : EditorSelection.single(start.from, end.to);
      },
      update(update) {
        if (update.docChanged) anchor = update.changes.mapPos(anchor);
      },
    };
  });
}
