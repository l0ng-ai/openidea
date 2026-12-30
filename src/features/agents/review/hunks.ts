/** The pending hunks of one editor's file, moved along with its edits until the next answer. */
import {
  RangeSet,
  StateEffect,
  StateField,
  type ChangeDesc,
  type EditorState,
  type Range,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutterLineClass,
  gutterWidgetClass,
  type DecorationSet,
} from "@codemirror/view";
import type { LineHunk } from "@/bindings";
import { isExternalChange, scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { reviewContext } from "./context";
import { HunkButtons } from "./hunkButtons";
import { RemovedLines } from "./removedLines";
import { queuedElsewhere } from "./store";

export interface ReviewHunk extends LineHunk {
  /** Offsets in the current document; equal for a pure deletion. */
  from: number;
  to: number;
  /** Where the hunk started, and its text, when the backend answered. */
  at: number;
  newText: string;
  /** A deletion after the last line: its removed lines go below that line. */
  below: boolean;
}

interface ReviewState {
  revision: number;
  hunks: ReviewHunk[];
  /** Edits since the answer, to place what was computed for its texts. */
  since: ChangeDesc | null;
  /** Whether the document has been replaced from outside this editor since the answer. */
  external: boolean;
  current: number;
  /** A change of this file still waits to learn who made it. */
  pending: boolean;
  /** Another file of the queue has changes to go to. */
  elsewhere: boolean;
  blocks: DecorationSet;
}

export const setPending = StateEffect.define<boolean>();
export const setElsewhere = StateEffect.define<boolean>();

export const setReview = StateEffect.define<{ revision: number; hunks: readonly LineHunk[] }>();

const EMPTY: ReviewState = {
  revision: 0,
  hunks: [],
  since: null,
  external: false,
  current: -1,
  pending: false,
  elsewhere: false,
  blocks: Decoration.none,
};

export function place(h: LineHunk, doc: Text): ReviewHunk {
  const offset = (line: number) => (line < doc.lines ? doc.line(line + 1).from : doc.length);
  const from = offset(h.start);
  const to = h.lines ? offset(h.start + h.lines) : from;
  return { ...h, from, to, at: from, newText: doc.sliceString(from, to), below: h.start >= doc.lines };
}

/** The hunk under the caret, else the nearest one below, wrapping to the first. */
function currentIndex(hunks: readonly ReviewHunk[], state: EditorState): number {
  if (!hunks.length) return -1;
  const caret = state.doc.lineAt(state.selection.main.head).from;
  const at = hunks.findIndex((h) => h.to > caret || h.from >= caret);
  return Math.max(at, 0);
}

function blocks(hunks: readonly ReviewHunk[], current: number, pending: boolean, doc: Text): DecorationSet {
  const out: Range<Decoration>[] = [];
  hunks.forEach((h, i) => {
    if (h.oldText) {
      const widget = new RemovedLines(h.oldText, h.newText, i === current);
      out.push(Decoration.widget({ widget, block: true, side: h.below ? 1 : -2 }).range(h.from));
    }
    if (pending) return;
    // Right under the hunk: its last line, or the removed lines of a deletion.
    const buttons = new HunkButtons(i);
    const at = h.to > h.from ? doc.lineAt(h.to - 1).to : h.from;
    const side = h.to > h.from ? 1 : h.below ? 2 : -1;
    out.push(Decoration.widget({ widget: buttons, block: true, side }).range(at));
  });
  return Decoration.set(out, true);
}

function scrollMarks({ hunks }: ReviewState): ScrollbarMark[] {
  return hunks.map((h) => ({
    from: h.from,
    // To the start of the next line: a one-line hunk is as tall as its line, not a hairline.
    to: h.to,
    color: "var(--accent)",
    kind: "full",
    // Over the Git change marks, under the diagnostics.
    priority: 1,
    tooltip: tx("Agent change"),
  }));
}

/** Classes on the gutter cells beside a hunk, where its bar is drawn. */
class BarMarker extends GutterMarker {
  constructor(current: boolean) {
    super();
    this.elementClass = current ? "cm-openidea-reviewGutter cm-openidea-reviewCurrent" : "cm-openidea-reviewGutter";
  }
}
const barMarker = new BarMarker(false);
const currentBarMarker = new BarMarker(true);

function lineBars({ hunks, current }: ReviewState, doc: Text): RangeSet<GutterMarker> {
  const out: Range<GutterMarker>[] = [];
  hunks.forEach((h, i) => {
    if (h.to <= h.from) return;
    const last = doc.lineAt(h.to - 1).number;
    for (let n = doc.lineAt(h.from).number; n <= last; n++)
      out.push((i === current ? currentBarMarker : barMarker).range(doc.line(n).from));
  });
  return RangeSet.of(out, true);
}

export const reviewField = StateField.define<ReviewState>({
  // Known from the start: a bar that came a moment after the text would push it down.
  create: (state) => {
    const path = state.facet(reviewContext)?.path;
    return path && queuedElsewhere(path) ? { ...EMPTY, elsewhere: true } : EMPTY;
  },
  update(value, tr) {
    let { pending, elsewhere } = value;
    for (const effect of tr.effects) {
      if (effect.is(setPending)) pending = effect.value;
      else if (effect.is(setElsewhere)) elsewhere = effect.value;
    }
    for (const effect of tr.effects) {
      if (!effect.is(setReview)) continue;
      const hunks = effect.value.hunks.map((h) => place(h, tr.state.doc));
      const current = currentIndex(hunks, tr.state);
      const next = {
        revision: effect.value.revision,
        hunks,
        since: null,
        external: false,
        current,
        pending,
        elsewhere,
      };
      return { ...next, blocks: blocks(hunks, current, pending, tr.state.doc) };
    }
    const reconfigured = pending !== value.pending || elsewhere !== value.elsewhere;
    if (!reconfigured && (!value.hunks.length || (!tr.docChanged && !tr.selection))) return value;
    let { hunks, since, external } = value;
    if (tr.docChanged) {
      external ||= isExternalChange(tr);
      since = since ? since.composeDesc(tr.changes.desc) : tr.changes.desc;
      const { length } = tr.startState.doc;
      hunks = hunks.map((h) => {
        const from = tr.changes.mapPos(h.from, -1);
        // Text typed at the start of the following line stays outside; text appended
        // to an unterminated last line belongs to it.
        const atEnd = h.to === length && h.to > h.from && tr.startState.sliceDoc(h.to - 1, h.to) !== "\n";
        const to = h.to === h.from ? from : Math.max(from, tr.changes.mapPos(h.to, atEnd ? 1 : -1));
        return { ...h, from, to };
      });
    }
    const current = currentIndex(hunks, tr.state);
    if (!reconfigured && !tr.docChanged && current === value.current) return value;
    return {
      ...value,
      hunks,
      since,
      external,
      current,
      pending,
      elsewhere,
      blocks: blocks(hunks, current, pending, tr.state.doc),
    };
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.blocks),
    scrollbarMarks.compute([f], (state) => scrollMarks(state.field(f))),
    gutterLineClass.compute([f], (state) => lineBars(state.field(f), state.doc)),
    gutterWidgetClass.of((_view, widget) =>
      widget instanceof RemovedLines ? (widget.current ? currentBarMarker : barMarker) : null,
    ),
  ],
});

/**
 * Dispatches a change of the review with the caret's line, the one being worked on, staying
 * where it is on screen: rows above it come and go. With the caret off screen the text the user
 * reads stays instead, but for a file shown from its top, whose first line no bar may cover.
 */
export function holdingCaretLine(view: EditorView, dispatch: () => void) {
  const screenTop = () => view.coordsAtPos(view.state.selection.main.head)?.top;
  const pane = view.scrollDOM.getBoundingClientRect();
  const before = screenTop();
  dispatch();
  if (before === undefined || before < pane.top || before >= pane.bottom) {
    if (view.scrollDOM.scrollTop > 0)
      view.requestMeasure({
        read: () => view.scrollDOM.getBoundingClientRect().top - pane.top,
        write: (moved) => {
          if (moved) view.scrollDOM.scrollTop += moved;
        },
      });
    return;
  }
  view.requestMeasure({
    read: () => ({ after: screenTop(), top: view.scrollDOM.getBoundingClientRect().top }),
    // The panel takes from the pane's top: a line it would cover moves down with the pane instead.
    write: ({ after, top }) => {
      if (after === undefined) return;
      const covered = before < top ? top - pane.top : 0;
      view.scrollDOM.scrollTop += after - before - covered;
    },
  });
}

export function reviewHunks(state: EditorState): readonly ReviewHunk[] {
  return state.field(reviewField, false)?.hunks ?? [];
}

/** The hunk the caret is in; a deletion holds the line its removed lines stand above. */
export function hunkAtCaret(state: EditorState): ReviewHunk | undefined {
  const caret = state.doc.lineAt(state.selection.main.head).from;
  return reviewHunks(state).find((h) =>
    h.to > h.from ? h.from <= caret && caret < h.to : state.doc.lineAt(h.from).from === caret,
  );
}
