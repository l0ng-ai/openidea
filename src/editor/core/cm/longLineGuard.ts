/**
 * Protects WebKit / CodeMirror from freezing or crashing when a document contains
 * single lines spanning tens of thousands to tens of millions of characters (e.g.
 * minified bundles or self-contained HTML reports with embedded base64 images).
 *
 * Excess characters past a safe preview prefix are replaced before layout via a
 * `StateField`-provided `Decoration.replace` widget, so neither CodeMirror's
 * height map nor the browser DOM ever materializes multi-megabyte lines while
 * `EditorState.doc` stays completely intact. Clicking the chip expands the line
 * incrementally in bounded chunks.
 */
import { RangeSetBuilder, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { tx } from "@/platform/i18n";

/** Lines longer than this many UTF-16 code units are folded in the DOM. */
export const LONG_LINE_LIMIT = 10_000;
/**
 * Initial prefix kept visible when a line exceeds `LONG_LINE_LIMIT`.
 * Stays compact so soft-wrapped lines render in a few visual rows and the
 * placeholder chip stays inside CodeMirror's unwrapped horizontal clip range.
 */
export const LONG_LINE_PREVIEW = 1_000;
/** Additional characters revealed each time the user clicks the placeholder chip. */
export const LONG_LINE_EXPAND_STEP = 10_000;

interface ExpandPayload {
  /** Document offset at the start of the line to expand. */
  lineFrom: number;
  step: number;
}

export const expandLongLine = StateEffect.define<ExpandPayload>();

/** Per-line expanded visible prefix lengths, keyed by the line's start offset. */
const expandedLinePrefixes = StateField.define<ReadonlyMap<number, number>>({
  create: () => new Map(),
  update(prev, tr) {
    let next: Map<number, number> | null = null;
    if (tr.docChanged && prev.size > 0) {
      next = new Map();
      for (const [pos, limit] of prev) {
        const mapped = tr.changes.mapPos(pos, -1);
        const line = tr.state.doc.lineAt(Math.min(mapped, tr.state.doc.length));
        if (line.length > LONG_LINE_LIMIT) next.set(line.from, Math.max(next.get(line.from) ?? 0, limit));
      }
    }
    for (const effect of tr.effects) {
      if (!effect.is(expandLongLine)) continue;
      const { lineFrom, step } = effect.value;
      if (lineFrom < 0 || lineFrom > tr.state.doc.length) continue;
      const line = tr.state.doc.lineAt(lineFrom);
      const base = (next ?? prev).get(line.from) ?? LONG_LINE_PREVIEW;
      const updated = base + step;
      if (!next) next = new Map(prev);
      next.set(line.from, updated >= line.length ? Number.MAX_SAFE_INTEGER : updated);
    }
    return next ?? prev;
  },
});

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

class LongLineWidget extends WidgetType {
  constructor(
    readonly omitted: number,
    readonly lineFrom: number,
  ) {
    super();
  }

  override eq(other: LongLineWidget) {
    return other.omitted === this.omitted && other.lineFrom === this.lineFrom;
  }

  toDOM(view: EditorView) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-longLinePlaceholder";
    const omittedText = formatCount(this.omitted);
    btn.textContent = tx`… ${omittedText} characters hidden`;
    const label = tx("Show more characters on this line");
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ effects: expandLongLine.of({ lineFrom: this.lineFrom, step: LONG_LINE_EXPAND_STEP }) });
    });
    return btn;
  }

  override ignoreEvent() {
    return true;
  }
}

/**
 * Finds all `[lineFrom, lineTo]` spans whose length exceeds `LONG_LINE_LIMIT`
 * without allocating full-line strings.
 */
function findLongLines(doc: Text): Array<[number, number]> {
  if (doc.length <= LONG_LINE_LIMIT) return [];
  const out: Array<[number, number]> = [];
  const iter = doc.iter();
  let lineFrom = 0;
  let offset = 0;
  while (!iter.next().done) {
    if (iter.lineBreak) {
      if (offset - lineFrom > LONG_LINE_LIMIT) out.push([lineFrom, offset]);
      offset += iter.value.length;
      lineFrom = offset;
    } else {
      offset += iter.value.length;
    }
  }
  if (offset - lineFrom > LONG_LINE_LIMIT) out.push([lineFrom, offset]);
  return out;
}

function buildDecorations(doc: Text, expanded: ReadonlyMap<number, number>): DecorationSet {
  const longLines = findLongLines(doc);
  if (!longLines.length) return Decoration.none;
  const b = new RangeSetBuilder<Decoration>();
  for (const [lineFrom, lineTo] of longLines) {
    const length = lineTo - lineFrom;
    const visibleLimit = expanded.get(lineFrom) ?? LONG_LINE_PREVIEW;
    if (length > visibleLimit) {
      const cut = lineFrom + visibleLimit;
      const omitted = lineTo - cut;
      b.add(cut, lineTo, Decoration.replace({ widget: new LongLineWidget(omitted, lineFrom) }));
    }
  }
  return b.finish();
}

function changeTouchesLongLine(
  doc: Text,
  tr: { changes: { iterChangedRanges: (f: (fromA: number, toA: number, fromB: number, toB: number) => void) => void } },
): boolean {
  let hit = false;
  tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
    if (hit) return;
    const first = doc.lineAt(Math.min(fromB, doc.length));
    const last = doc.lineAt(Math.min(toB, doc.length));
    for (let n = first.number; n <= last.number; n++) {
      if (doc.line(n).length > LONG_LINE_LIMIT) {
        hit = true;
        return;
      }
    }
  });
  return hit;
}

const longLineDecorations = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(state.doc, state.field(expandedLinePrefixes));
  },
  update(prev, tr) {
    const prevExp = tr.startState.field(expandedLinePrefixes);
    const nextExp = tr.state.field(expandedLinePrefixes);
    if (!tr.docChanged && prevExp === nextExp) return prev;
    if (prev === Decoration.none && prevExp === nextExp && !changeTouchesLongLine(tr.state.doc, tr)) {
      return prev;
    }
    return buildDecorations(tr.state.doc, nextExp);
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

export const longLineGuard: Extension = [expandedLinePrefixes, longLineDecorations];
