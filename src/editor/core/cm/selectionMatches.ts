/**
 * Highlights other visible occurrences of the selected text (`.cm-selectionMatch`) and marks
 * those in the whole document on the overview lane, skipping selections that contain only
 * whitespace (spaces, tabs, newlines) so selecting indentation never floods the editor.
 */
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { SearchCursor } from "@codemirror/search";
import { scrollbarMarks, type ScrollbarMark } from "@/editor/api";

const MAX_SELECTION_LENGTH = 200;
const matchDeco = Decoration.mark({ class: "cm-selectionMatch" });
// A selection extended again within this time (a held Shift+arrow, a mouse drag) is still moving:
// re-marking every visible match on each step relayouts all those lines, which is slow on long
// highlighted ones. Clear the matches and search once the selection settles.
const SETTLE_MS = 150;
const settled = StateEffect.define<null>();
const setMarks = StateEffect.define<readonly number[]>();

/** Start offsets of the matches in the whole document, for the overview lane. */
const selectionMarks = StateField.define<readonly number[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    // A new selection's marks arrive once it settles; the old ones go at once.
    if (tr.selection && !tr.newSelection.eq(tr.startState.selection) && !tr.docChanged) return [];
    if (!v.length) return v;
    if (matchQuery(tr.state, 1) === null) return [];
    return tr.docChanged ? v.map((p) => tr.changes.mapPos(p)) : v;
  },
  provide: (f) =>
    scrollbarMarks.compute([f], (s): readonly ScrollbarMark[] =>
      s.field(f).map((from) => ({
        from,
        color: "var(--identifier-under-caret-stripe)",
      })),
    ),
});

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

function matchOffsets(state: EditorState, minSelectionLength: number, maxMatches: number): number[] {
  const query = matchQuery(state, minSelectionLength);
  if (query === null) return [];
  const range = state.selection.main;
  const offsets: number[] = [];
  const cursor = new SearchCursor(state.doc, query);
  while (offsets.length < maxMatches && !cursor.next().done) {
    const { from, to } = cursor.value;
    if (from >= range.to || to <= range.from) offsets.push(from);
  }
  return offsets;
}

/** Highlights non-whitespace selection occurrences: decorations when visible, lane marks everywhere. */
export function selectionMatches(options: SelectionMatchOptions = {}): Extension {
  const minSelectionLength = options.minSelectionLength ?? 2;
  const maxMatches = options.maxMatches ?? 500;
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      lastChange = 0;
      timer: ReturnType<typeof setTimeout> | undefined;
      marksTimer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        this.decorations = matchDecorations(view, minSelectionLength, maxMatches);
        this.scheduleMarks(view.state);
      }
      /** The full-document search waits for the selection and the text to settle. */
      scheduleMarks(state: EditorState) {
        clearTimeout(this.marksTimer);
        // Nothing to find dispatches nothing: a stray transaction would end a repeated ⌘/.
        if (matchQuery(state, minSelectionLength) === null) return;
        this.marksTimer = setTimeout(() => {
          const offsets = matchOffsets(this.view.state, minSelectionLength, maxMatches);
          if (offsets.length || this.view.state.field(selectionMarks).length)
            this.view.dispatch({ effects: setMarks.of(offsets) });
        }, SETTLE_MS);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || (u.selectionSet && !u.state.selection.eq(u.startState.selection)))
          this.scheduleMarks(u.state);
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
        clearTimeout(this.marksTimer);
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [selectionMarks, plugin];
}
