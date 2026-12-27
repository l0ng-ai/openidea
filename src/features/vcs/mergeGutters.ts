/**
 * The merge editor's per-change controls, as in IntelliJ: an Accept arrow and an Ignore
 * cross beside each change in the side panes, a magic wand beside a conflict of the
 * result that can be resolved without a decision, and every change painted in the colour of
 * its type (inserted, deleted, modified, conflict) in the three panes.
 */
import {
  EditorSelection,
  RangeSet,
  StateEffect,
  StateField,
  Text,
  type EditorState,
  type Extension,
  type Range,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  RectangleMarker,
  WidgetType,
  gutter,
  gutterLineClass,
  gutterWidgetClass,
  layer,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { Chunk } from "@codemirror/merge";
import { scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { overviewLane } from "@/editor/core/cm/lanes";
import { growToLineBoxes, rowBoxes } from "@/editor/core/cm/selectionLayer";
import { hasPrimaryModifier } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui";
import type { MergeIgnore } from "./mergeOptions";
import type { DiffKind } from "./cm";
import { hasInnerFragments, ideaChunks } from "./diffOptions";
import {
  canResolveAutomatically,
  changesSide,
  isConflict,
  isResolved,
  mergeField,
  type MergeChange,
  type MergeSide,
} from "./mergeModel";

/** What the controls do; `resolve` is set when the platform's modifier key is held. */
export interface MergeControls {
  accept(index: number, side: MergeSide, resolve: boolean): void;
  ignore(index: number, side: MergeSide, resolve: boolean): void;
  resolveAutomatically(index: number): void;
}

/** Tells a side pane how the changes stand, whenever the result moves them on. */
export const syncSide = StateEffect.define<readonly MergeChange[]>();

const sideChanges = StateField.define<readonly MergeChange[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(syncSide)) return e.value;
    return value;
  },
});

function button(className: string, title: string, icon: string, press: (e: MouseEvent) => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = iconMarkup(icon, 14) ?? "";
  b.addEventListener("mousedown", (e) => {
    // Pointer presses keep the editor's focus and selection.
    e.preventDefault();
    e.stopPropagation();
  });
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    press(e);
  });
  return b;
}

class SideMarker extends GutterMarker {
  constructor(
    readonly index: number,
    readonly side: MergeSide,
    readonly oneside: boolean,
    readonly controls: MergeControls,
  ) {
    super();
  }
  eq(other: SideMarker) {
    return other.index === this.index && other.side === this.side && other.oneside === this.oneside;
  }
  toDOM() {
    const box = document.createElement("div");
    box.className = "cm-merge-ops";
    const toward = this.side === "left" ? "right" : "left";
    const arrow = this.oneside ? `diff-arrow-${toward}-down` : `diff-arrow-${toward}`;
    box.append(
      button(
        "cm-merge-op cm-merge-accept",
        tx("Accept (hold the modifier key to resolve using this side)"),
        arrow,
        (e) => this.controls.accept(this.index, this.side, hasPrimaryModifier(e)),
      ),
      button(
        "cm-merge-op cm-merge-ignore",
        tx("Ignore (hold the modifier key to ignore both sides)"),
        "diff-remove",
        (e) => this.controls.ignore(this.index, this.side, hasPrimaryModifier(e)),
      ),
    );
    return box;
  }
}

/** Accept and Ignore beside each change of a side pane that is still to be decided. */
export function sideControls(side: MergeSide, controls: MergeControls): Extension {
  return [
    sideChanges,
    gutter({
      class: "cm-merge-gutter",
      // Next to the divider: the left pane's gutter is on its right.
      side: side === "left" ? "after" : "before",
      lineMarker(view, line) {
        const doc = view.state.doc;
        const changes = view.state.field(sideChanges);
        const index = changes.findIndex((c) => {
          if (!changesSide(c, side) || c.done[side]) return false;
          const from = (side === "left" ? c.leftRange : c.rightRange)[0];
          return doc.lineAt(Math.min(from, doc.length)).from === line.from;
        });
        return index < 0 ? null : new SideMarker(index, side, changes[index]!.oneside, controls);
      },
      lineMarkerChange: (update) => update.transactions.some((tr) => tr.effects.some((e) => e.is(syncSide))),
    }),
  ];
}

class WandMarker extends GutterMarker {
  constructor(
    readonly index: number,
    readonly controls: MergeControls,
  ) {
    super();
  }
  eq(other: WandMarker) {
    return other.index === this.index;
  }
  toDOM() {
    const box = document.createElement("div");
    box.className = "cm-merge-ops";
    box.append(
      button("cm-merge-op cm-merge-wand", tx("Resolve Automatically"), "diff-magic", () =>
        this.controls.resolveAutomatically(this.index),
      ),
    );
    return box;
  }
}

/** Whether the changes of the result moved, were decided or were edited. */
export const mergeChanged = (u: ViewUpdate) =>
  u.docChanged || u.startState.field(mergeField) !== u.state.field(mergeField);

/** The wand beside a conflict of the result that needs no decision. */
export function resultControls(controls: MergeControls): Extension {
  return gutter({
    class: "cm-merge-gutter",
    lineMarker(view, line) {
      const doc = view.state.doc;
      const found = view.state
        .field(mergeField)
        .findIndex(
          (c) =>
            isConflict(c) &&
            canResolveAutomatically(doc, c, "base") &&
            doc.lineAt(Math.min(c.from, doc.length)).from === line.from,
        );
      return found < 0 ? null : new WandMarker(found, controls);
    },
    lineMarkerChange: mergeChanged,
  });
}

/** A change's type (MergeConflictType): a conflict, else how the changed side(s) differ from the base. */
export type MergeChangeType = "conflict" | DiffKind;

/** The type a change is painted in, the same in the three panes and the bands between them. */
export function mergeChangeType(c: MergeChange): MergeChangeType {
  if (isConflict(c)) return "conflict";
  const changed = c.kind === "right" ? c.right : c.left;
  return c.base === "" ? "inserted" : changed === "" ? "deleted" : "modified";
}

/** Each side's differences from the base by IDEA's rules (line fragments and the words inside them). */
export interface MergeWords {
  readonly left: readonly Chunk[];
  readonly right: readonly Chunk[];
}

export const setMergeWords = StateEffect.define<MergeWords | null>();
const wordHighlights = StateField.define<MergeWords | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMergeWords)) return e.value;
    return value;
  },
});

const textOf = (s: string) => Text.of(s.split(/\r\n?|\n/));

/** Compares each side with the base once, for the panes' word highlighting. */
export function mergeWords(base: string, left: string, right: string, ignore: MergeIgnore = "none"): MergeWords {
  const baseText = textOf(base);
  return {
    left: ideaChunks(baseText, textOf(left), ignore, "words"),
    right: ideaChunks(baseText, textOf(right), ignore, "words"),
  };
}

const sideRange = (c: MergeChange, side: MergeSide) => (side === "left" ? c.leftRange : c.rightRange);

/** Whether `side` still shows its words for `c` (a decided side paints nothing, as in IDEA). */
function sideHasWords(words: MergeWords | null, c: MergeChange, side: MergeSide): boolean {
  if (!words || !changesSide(c, side) || c.done[side]) return false;
  const [from, to] = sideRange(c, side);
  return words[side].some(
    (chunk) => hasInnerFragments(chunk) && chunk.fromB < Math.max(to, from + 1) && chunk.toB > from,
  );
}

/**
 * Whether a change's lines take the lighter colour, its words the full one (TextDiffType.getIgnoredColor,
 * DiffViewerHighlighters: `ignored` once the change has inner fragments). One answer for the change, so
 * it reads the same in every pane.
 */
const hasWords = (words: MergeWords | null, c: MergeChange) =>
  sideHasWords(words, c, "left") || sideHasWords(words, c, "right");

/** A change without lines in a pane: a thin line in its colour shows where they would be. */
class PointWidget extends WidgetType {
  constructor(readonly type: MergeChangeType) {
    super();
  }
  eq(other: PointWidget) {
    return other.type === this.type;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-merge-point cm-merge-point-${this.type}`;
    return el;
  }
}

const lineClass = (type: MergeChangeType, fine: boolean) =>
  fine ? `cm-mergeLine cm-mergeLine-${type} cm-mergeLine-fine` : `cm-mergeLine cm-mergeLine-${type}`;

class ChangedGutter extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}

/** The point's line carried across the gutters, as IDEA draws an empty range (DiffLineMarkerRenderer). */
const pointGutters = Object.fromEntries(
  (["inserted", "deleted", "modified", "conflict"] as const).map((t) => [t, new ChangedGutter(`cm-mergeGutter-${t}`)]),
) as Record<MergeChangeType, GutterMarker>;
const pointGutter = gutterWidgetClass.of((_view, widget) =>
  widget instanceof PointWidget ? pointGutters[widget.type] : null,
);

/** The lines of a change in its colour, in the text and the gutters, or a point where it has none. */
function paintChange(
  doc: Text,
  from: number,
  to: number,
  type: MergeChangeType,
  fine: boolean,
  lines: Range<Decoration>[],
  gutters: Range<GutterMarker>[],
) {
  if (to > from) {
    const deco = Decoration.line({ class: lineClass(type, fine) });
    const marker = new ChangedGutter(fine ? `cm-mergeGutter-${type} cm-mergeGutter-fine` : `cm-mergeGutter-${type}`);
    const last = doc.lineAt(Math.min(to - 1, doc.length)).number;
    for (let n = doc.lineAt(Math.min(from, doc.length)).number; n <= last; n++) {
      const at = doc.line(n).from;
      lines.push(deco.range(at));
      gutters.push(marker.range(at));
    }
  } else {
    lines.push(
      Decoration.widget({ widget: new PointWidget(type), block: true, side: -1 }).range(Math.min(from, doc.length)),
    );
  }
}

/** The words of a side pane that differ from the base, cut at line ends, in their change's colour. */
interface WordPiece {
  from: number;
  to: number;
  type: MergeChangeType;
}

interface Paint {
  lines: DecorationSet;
  gutters: RangeSet<GutterMarker>;
  words: readonly WordPiece[];
}

const painted = (lines: Range<Decoration>[], gutters: Range<GutterMarker>[], words: WordPiece[] = []): Paint => ({
  // Manual edits can make the mapped ranges of distinct changes overlap.
  lines: Decoration.set(lines, true),
  gutters: RangeSet.of(gutters, true),
  words,
});

/** Repaints a pane's changes when `changed` says they moved, into its text and its gutters. */
const paintField = (paint: (state: EditorState) => Paint, changed: (tr: Transaction) => boolean) =>
  StateField.define<Paint>({
    create: paint,
    update: (value, tr) =>
      tr.docChanged || changed(tr) || tr.startState.field(wordHighlights) !== tr.state.field(wordHighlights)
        ? paint(tr.state)
        : value,
    provide: (f) => [
      EditorView.decorations.from(f, (p) => p.lines),
      gutterLineClass.from(f, (p) => p.gutters),
      pointGutter,
    ],
  });

/**
 * The changes in the result, each in the colour of its type until it is resolved; a resolved one
 * keeps its lines dimmed.
 */
export function resultMarks(initial: MergeWords | null): Extension {
  const paint = (state: EditorState): Paint => {
    const words = state.field(wordHighlights);
    const lines: Range<Decoration>[] = [];
    const gutters: Range<GutterMarker>[] = [];
    const doc = state.doc;
    for (const c of state.field(mergeField)) {
      if (!isResolved(c)) {
        paintChange(doc, c.from, c.to, mergeChangeType(c), hasWords(words, c), lines, gutters);
      } else if (c.to > c.from) {
        const last = doc.lineAt(c.to - 1).number;
        for (let n = doc.lineAt(c.from).number; n <= last; n++) lines.push(resolvedLine.range(doc.line(n).from));
      }
    }
    return painted(lines, gutters);
  };
  return [
    wordHighlights.init(() => initial),
    paintField(paint, (tr) => tr.startState.field(mergeField) !== tr.state.field(mergeField)),
  ];
}

const resolvedLine = Decoration.line({ class: "cm-merge-resolved" });

/**
 * The words of `side` inside its open changes (`open`, in document order like the chunks), in the
 * colour of their change; a word only the base has becomes a thin bar in `empty`.
 */
function sideWordPieces(
  doc: Text,
  side: MergeSide,
  chunks: readonly Chunk[],
  open: readonly MergeChange[],
  pieces: WordPiece[],
  empty: Range<Decoration>[],
) {
  let next = 0;
  for (const chunk of chunks) {
    if (!hasInnerFragments(chunk)) continue;
    for (const inner of chunk.changes) {
      const from = chunk.fromB + inner.fromB;
      const to = chunk.fromB + inner.toB;
      while (next < open.length && sideRange(open[next]!, side)[1] < to) next++;
      const owner = open[next];
      if (!owner || sideRange(owner, side)[0] > from) continue;
      const type = mergeChangeType(owner);
      if (from === to) {
        empty.push(emptyWord[type].range(Math.min(from, doc.length)));
        continue;
      }
      for (let pos = from; pos < to;) {
        const line = doc.lineAt(pos);
        const end = Math.min(to, line.to);
        if (end > pos) pieces.push({ from: pos, to: end, type });
        pos = line.to + 1;
      }
    }
  }
}

/** A word only the base has: a thin bar where it would be (DiffEmptyHighlighterRenderer). */
class EmptyWord extends WidgetType {
  constructor(readonly type: MergeChangeType) {
    super();
  }
  eq(other: EmptyWord) {
    return other.type === this.type;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-mergeWordEmpty cm-mergeWord-${this.type}`;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

const TYPES: readonly MergeChangeType[] = ["inserted", "deleted", "modified", "conflict"];
const emptyWord = Object.fromEntries(
  TYPES.map((t) => [t, Decoration.widget({ widget: new EmptyWord(t), side: 1 })]),
) as Record<MergeChangeType, Decoration>;

/**
 * A side pane's changes in the colour of their type, as IDEA's merge viewer paints them: only the
 * side's own text, with a point where the side removed lines, and its words that differ from the
 * base. A side that was accepted or ignored paints nothing.
 */
export function sideMarks(side: MergeSide, initial: MergeWords | null): Extension {
  const paint = (state: EditorState): Paint => {
    const words = state.field(wordHighlights);
    const lines: Range<Decoration>[] = [];
    const gutters: Range<GutterMarker>[] = [];
    const pieces: WordPiece[] = [];
    const open = state.field(sideChanges).filter((c) => changesSide(c, side) && !c.done[side]);
    for (const c of open) {
      const [from, to] = sideRange(c, side);
      paintChange(state.doc, from, to, mergeChangeType(c), sideHasWords(words, c, side), lines, gutters);
    }
    if (words) sideWordPieces(state.doc, side, words[side], open, pieces, lines);
    return painted(lines, gutters, pieces);
  };
  const field = paintField(paint, (tr) => tr.startState.field(sideChanges) !== tr.state.field(sideChanges));
  const wordLayer = layer({
    above: false,
    class: "cm-mergeWordLayer",
    markers(view) {
      const out: RectangleMarker[] = [];
      const rows = rowBoxes(view);
      const { from: vpFrom, to: vpTo } = view.viewport;
      for (const { from, to, type } of view.state.field(field).words) {
        if (to < vpFrom || from > vpTo) continue;
        const className = `cm-mergeWord cm-mergeWord-${type}`;
        for (let start = from; start < to;) {
          const rowEnd = Math.min(to, view.moveToLineBoundary(EditorSelection.cursor(start, 1), true, true).head);
          if (rowEnd <= start) break;
          const glyphs = RectangleMarker.forRange(view, className, EditorSelection.range(start, rowEnd));
          out.push(...growToLineBoxes(glyphs, className, rows));
          start = rowEnd;
        }
      }
      return out;
    },
    update: (u) =>
      u.docChanged || u.viewportChanged || u.geometryChanged || u.startState.field(field) !== u.state.field(field),
  });
  return [sideChanges, wordHighlights.init(() => initial), field, wordLayer];
}

const stripeMark = (c: MergeChange, from: number, to: number): ScrollbarMark => {
  const type = mergeChangeType(c);
  return {
    from,
    to: to > from ? to - 1 : from,
    color: `var(--diff-${type}-stripe)`,
    kind: "full",
    priority: type === "conflict" ? 1 : 0,
  };
};

/**
 * The open changes on a pane's overview lane, as IDEA's merge viewer: the result marks each
 * change until it is resolved, a side pane the changes of that side until that side is accepted
 * or ignored (TextMergeChange: a resolved side paints no background, so no stripe either).
 */
export function mergeStripe(pane: MergeSide | "result"): Extension {
  const marks =
    pane === "result"
      ? scrollbarMarks.compute([mergeField], (state): readonly ScrollbarMark[] =>
          state.field(mergeField).flatMap((c) => (isResolved(c) ? [] : [stripeMark(c, c.from, c.to)])),
        )
      : scrollbarMarks.compute([sideChanges], (state): readonly ScrollbarMark[] =>
          state.field(sideChanges).flatMap((c) => {
            if (!changesSide(c, pane) || c.done[pane]) return [];
            const [from, to] = pane === "left" ? c.leftRange : c.rightRange;
            return [stripeMark(c, from, to)];
          }),
        );
  return [marks, overviewLane];
}

export const mergeTheme = EditorView.baseTheme({
  // A fixed width, so the text does not shift as controls come and go while scrolling.
  ".cm-merge-gutter": { minWidth: "34px" },
  ".cm-merge-ops": { display: "flex", alignItems: "center", justifyContent: "center", height: "100%" },
  ".cm-merge-op": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "14px",
    height: "14px",
    padding: 0,
    border: "none",
    borderRadius: "var(--radius-small)",
    color: "var(--fg-secondary)",
    background: "transparent",
  },
  ".cm-merge-op:hover": { color: "var(--fg-strong)", background: "var(--bg-control-hover)" },
  ".cm-merge-resolved": { color: "var(--fg-subtle)" },
  ".cm-merge-point": { height: "2px", margin: "0", pointerEvents: "none" },
  ".cm-mergeWordEmpty": {
    display: "inline-block",
    width: "2px",
    height: "1lh",
    margin: "0 -1px",
    verticalAlign: "top",
  },
  // The diff viewer's colours (cm.ts viewerTheme) for the four types: lines translucent so the
  // selection shows through, lighter where words are marked, words and gutters in the full colour.
  ...Object.fromEntries(
    TYPES.flatMap((t) => [
      [`.cm-line.cm-mergeLine-${t}`, { backgroundColor: `color-mix(in srgb, var(--diff-${t}) 70%, transparent)` }],
      [
        `.cm-line.cm-mergeLine-fine.cm-mergeLine-${t}`,
        { backgroundColor: `color-mix(in srgb, var(--diff-${t}) 28%, transparent)` },
      ],
      [`.cm-merge-point-${t}, .cm-mergeWord-${t}, .cm-mergeGutter-${t}`, { backgroundColor: `var(--diff-${t})` }],
      [
        `.cm-mergeGutter-fine.cm-mergeGutter-${t}`,
        { backgroundColor: `color-mix(in srgb, var(--diff-${t}) 40%, var(--bg-editor, var(--bg-app)))` },
      ],
    ]),
  ),
});
