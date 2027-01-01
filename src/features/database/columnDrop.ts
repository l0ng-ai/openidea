/**
 * Drag & drop of the Database tool window's column rows into a text editor: the dropped
 * column names go to the drop position — or, when the editor has several carets, one name
 * per caret, the excess joined at the drop position.
 */
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { activeEditor, useEditorRegistry } from "@/editor/api";
import { useTabs } from "@/editor/core/controller";
import { useDocMeta } from "@/editor/core/model/document";
import type { LineEnding } from "@/platform/ipc";
import type { EditorDropTarget } from "@/workbench/contributions";
import styles from "./Database.module.css";

/** Columns dragged from the Database tool window: `payload` is the JSON list of their names. */
export const DB_COLUMNS_DRAG = "application/x-openidea-db-columns";

const LINE_BREAKS: Record<LineEnding, string> = { lf: "\n", crLf: "\r\n", cr: "\r" };

/**
 * Inserts the dropped column names into `view`: a single caret (or selection) takes all names
 * joined with the file's line break at the drop position `at`; several carets take one name
 * each, in document order, and the excess is joined at `at`. A null `at` falls back to the
 * main caret.
 */
export function insertColumnNames(
  view: EditorView,
  names: readonly string[],
  at: number | null,
  lineBreak: string,
): void {
  const { state } = view;
  const ranges = state.selection.ranges;
  const drop = at ?? state.selection.main.head;
  if (ranges.length <= 1) {
    const range = ranges[0];
    // Dropping inside the selection replaces it, as a text drag does.
    const replace = !!range && !range.empty && range.from <= drop && drop <= range.to;
    const from = replace && range ? range.from : drop;
    const to = replace && range ? range.to : drop;
    const insert = names.join(lineBreak);
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      userEvent: "input.drop",
    });
    return;
  }
  const changes: { from: number; to: number; insert: string }[] = [];
  const count = Math.min(names.length, ranges.length);
  for (let i = 0; i < count; i++) {
    const range = ranges[i];
    const name = names[i];
    if (!range || name === undefined) break;
    changes.push({ from: range.from, to: range.to, insert: name });
  }
  if (names.length > ranges.length)
    changes.push({ from: drop, to: drop, insert: names.slice(ranges.length).join(lineBreak) });
  changes.sort((a, b) => a.from - b.from);
  view.dispatch({ changes, userEvent: "input.drop" });
}

/** The text editor a drop lands in: the one of `target`'s pane when it shows one, else the active editor. */
function editorFor(target: EditorDropTarget | undefined) {
  const tabId = target ? (useTabs.getState().panes[target.paneId]?.active ?? null) : null;
  if (tabId) for (const editor of useEditorRegistry.getState().editors) if (editor.tabId === tabId) return editor;
  return activeEditor();
}

/**
 * The insertion caret shown while a column drag hovers an editor: where the dropped text lands.
 * A floating element (the drag never reaches CodeMirror's own drop handling), hidden on drop,
 * leave, Escape or release.
 */
let cursor: HTMLElement | null = null;

function onEscapeKey(ev: KeyboardEvent) {
  if (ev.key === "Escape") hideDropCursor();
}

/** Shows or moves the insertion caret at the position `target`'s drop would land on. */
export function showDropCursor(target: EditorDropTarget): void {
  const editor = target.x != null && target.y != null ? editorFor(target) : null;
  const pos = editor ? editor.view.posAtCoords({ x: target.x!, y: target.y! }) : null;
  if (!editor || pos == null) return hideDropCursor();
  const coords = editor.view.coordsAtPos(pos);
  if (!coords) return hideDropCursor();
  if (!cursor) {
    cursor = document.createElement("div");
    cursor.className = styles.dropCursor!;
    cursor.dataset.dropCursor = "";
    cursor.setAttribute("aria-hidden", "true");
    document.body.appendChild(cursor);
    window.addEventListener("pointerup", hideDropCursor);
    window.addEventListener("pointercancel", hideDropCursor);
    window.addEventListener("keydown", onEscapeKey);
  }
  Object.assign(cursor.style, {
    left: `${coords.left}px`,
    top: `${coords.top}px`,
    height: `${Math.max(coords.bottom - coords.top, 1)}px`,
  });
}

/** Hides the insertion caret and detaches its escape/release listeners. */
export function hideDropCursor(): void {
  if (!cursor) return;
  cursor.remove();
  cursor = null;
  window.removeEventListener("pointerup", hideDropCursor);
  window.removeEventListener("pointercancel", hideDropCursor);
  window.removeEventListener("keydown", onEscapeKey);
}

/** Handles a column drag dropped on an editor pane: inserts the names where the pointer was. */
export function dropColumnNames(payload: string, target?: EditorDropTarget): void {
  hideDropCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  const names = parsed.filter((name): name is string => typeof name === "string" && name.length > 0);
  if (!names.length) return;
  const handle = editorFor(target);
  if (!handle) return;
  const { view } = handle;
  const at = target && target.x != null && target.y != null ? view.posAtCoords({ x: target.x, y: target.y }) : null;
  const lineEnding = useDocMeta.getState()[handle.ctx.path]?.lineEnding ?? "lf";
  insertColumnNames(view, names, at, LINE_BREAKS[lineEnding]);
  view.focus();
}
