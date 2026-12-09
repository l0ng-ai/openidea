/**
 * Highlights other visible occurrences of the selected text (`.cm-selectionMatch`),
 * skipping selections that contain only whitespace (spaces, tabs, newlines) so
 * selecting indentation never floods the editor with match highlights.
 */
import { StateEffect, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { SearchCursor } from "@codemirror/search";

const MAX_SELECTION_LENGTH = 200;
const matchDeco = Decoration.mark({ class: "cm-selectionMatch" });
// A selection extended again within this time (a held Shift+arrow, a mouse drag) is still moving:
// re-marking every visible match on each step relayouts all those lines, which is slow on long
// highlighted ones. Clear the matches and search once the selection settles.
const SETTLE_MS = 150;
const settled = StateEffect.define<null>();

interface SelectionMatchOptions {
  minSelectionLength?: number;
  maxMatches?: number;
}

/** The selected text to look for, or null when this selection highlights nothing. */
function matchQuery(state: EditorState, minSelectionLength: number): string | null {
  const sel = state.selection;
  if (sel.ranges.length > 1) return null;
  const range = sel.main;
  const len = range.to - range.from;
  if (range.empty || len < minSelectionLength || len > MAX_SELECTION_LENGTH) return null;
  const query = state.sliceDoc(range.from, range.to);
  return query.trim() ? query : null;
}

function matchDecorations(view: EditorView, minSelectionLength: number, maxMatches: number): DecorationSet {
  const { state } = view;
  const query = matchQuery(state, minSelectionLength);
  if (query === null) return Decoration.none;
  const range = state.selection.main;

  const deco: Range<Decoration>[] = [];
  for (const part of view.visibleRanges) {
    const cursor = new SearchCursor(state.doc, query, part.from, part.to);
    while (!cursor.next().done) {
      const { from, to } = cursor.value;
      if (from >= range.to || to <= range.from) {
        deco.push(matchDeco.range(from, to));
        if (deco.length > maxMatches) return Decoration.none;
      }
    }
  }
  return Decoration.set(deco);
}

/** Highlights non-whitespace selection occurrences in visible ranges. */
export function selectionMatches(options: SelectionMatchOptions = {}): Extension {
  const minSelectionLength = options.minSelectionLength ?? 2;
  const maxMatches = options.maxMatches ?? 500;
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      lastChange = 0;
      timer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        this.decorations = matchDecorations(view, minSelectionLength, maxMatches);
      }
      update(u: ViewUpdate) {
        const settling = u.transactions.some((tr) => tr.effects.some((e) => e.is(settled)));
        if (!(u.selectionSet || u.docChanged || u.viewportChanged || settling)) return;
        // Scrolling (a drag autoscrolls every 50ms) leaves the pending search alone; it reads the new viewport.
        if (this.timer !== undefined && !u.selectionSet && !u.docChanged && !settling) return;
        clearTimeout(this.timer);
        this.timer = undefined;
        const now = Date.now();
        // A transaction that sets the same selection again (as the comment command does) does not move it.
        const moved = u.selectionSet && !u.state.selection.eq(u.startState.selection);
        const moving =
          moved &&
          !u.docChanged &&
          !u.startState.selection.main.empty &&
          now - this.lastChange < SETTLE_MS &&
          matchQuery(u.state, minSelectionLength) !== null;
        if (moved) this.lastChange = now;
        if (moving) {
          this.decorations = Decoration.none;
          this.timer = setTimeout(() => this.view.dispatch({ effects: settled.of(null) }), SETTLE_MS);
        } else {
          this.decorations = matchDecorations(u.view, minSelectionLength, maxMatches);
        }
      }
      destroy() {
        clearTimeout(this.timer);
      }
    },
    { decorations: (v) => v.decorations },
  );
}
