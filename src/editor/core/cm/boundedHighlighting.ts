/**
 * Syntax highlighting for the main editor. It decorates what CodeMirror draws, except in very
 * long unwrapped lines (minified files, SQL dumps): CodeMirror draws thousands of characters
 * around the visible part of each, and that many `<span>` nodes make every Shift+Arrow step of
 * the browser's selection slow. Those lines are decorated only around their visible part.
 */
import { Prec, RangeSetBuilder, StateEffect, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import type { Tree } from "@lezer/common";
import { openideaHighlightStyle } from "./highlight";

/** From this length on CodeMirror stops drawing whole lines. */
const LONG_LINE = 4000;

const REBUILD = StateEffect.define<null>();

interface Span {
  from: number;
  to: number;
}

type MarkCache = Record<string, Decoration>;

function addHighlightRange(
  builder: RangeSetBuilder<Decoration>,
  tree: Tree,
  from: number,
  to: number,
  marks: MarkCache,
) {
  if (to <= from) return;
  highlightTree(
    tree,
    [openideaHighlightStyle],
    (start, end, style) => {
      const clippedFrom = Math.max(start, from);
      const clippedTo = Math.min(end, to);
      if (clippedTo > clippedFrom)
        builder.add(clippedFrom, clippedTo, (marks[style] ??= Decoration.mark({ class: style })));
    },
    from,
    to,
  );
}

/**
 * Where the visible part of a line should be, with a viewport of margin on both sides. Wide
 * characters, tabs, folds and inlays move it: `measureVisible` finds the real place.
 */
function estimatedSpan(view: EditorView, line: Span): Span {
  const charWidth = view.defaultCharacterWidth || 8;
  const visible = Math.max(100, Math.ceil(view.scrollDOM.clientWidth / charWidth));
  const column = Math.floor(view.scrollDOM.scrollLeft / charWidth);
  return { from: line.from + column - visible, to: line.from + column + 2 * visible };
}

/** The visible part of every long line in the viewport, from the layout. */
function measureVisible(view: EditorView): Span[] {
  if (view.lineWrapping) return [];
  const rect = view.scrollDOM.getBoundingClientRect();
  if (!rect.width) return [];
  const out: Span[] = [];
  for (const block of view.viewportLineBlocks) {
    if (block.length < LONG_LINE) continue;
    const y = view.documentTop + (block.top + block.bottom) / 2;
    const a = view.posAtCoords({ x: rect.left + 1, y }, false);
    const b = view.posAtCoords({ x: rect.right - 1, y }, false);
    // A fold can join the start of one line to the end of another.
    const first = view.state.doc.lineAt(Math.min(a, b));
    const last = view.state.doc.lineAt(Math.max(a, b));
    if (first.length >= LONG_LINE) out.push({ from: Math.min(a, b), to: Math.min(first.to, Math.max(a, b)) });
    if (last.from !== first.from && last.length >= LONG_LINE) out.push({ from: last.from, to: Math.max(a, b) });
  }
  return out;
}

class BoundedTreeHighlighter {
  decorations: DecorationSet = Decoration.none;
  /** The decorated part of each long line. */
  private spans: Span[] = [];
  private tree: Tree;
  private decoratedTo: number;
  private wrapping: boolean;
  private marks: MarkCache = Object.create(null);

  constructor(private readonly view: EditorView) {
    this.tree = syntaxTree(view.state);
    this.wrapping = view.lineWrapping;
    this.decoratedTo = view.viewport.to;
    this.build();
    view.scrollDOM.addEventListener("scroll", this.checkSpans, { passive: true });
    this.checkSpans();
  }

  destroy() {
    this.view.scrollDOM.removeEventListener("scroll", this.checkSpans);
  }

  /** Decorates again when the visible part of a long line gets close to the end of its colours. */
  private checkSpans = () => {
    if (!this.spans.length) return;
    this.view.requestMeasure({
      key: this,
      read: measureVisible,
      write: (visible, view) => {
        let stale = false;
        const next = visible.map((part) => {
          const line = view.state.doc.lineAt(part.from);
          const size = Math.max(100, part.to - part.from);
          const have = this.spans.find((s) => s.from >= line.from && s.from <= line.to);
          const covered =
            have &&
            have.from <= Math.max(line.from, part.from - size / 2) &&
            have.to >= Math.min(line.to, part.to + size / 2);
          if (covered) return have;
          stale = true;
          return { from: Math.max(line.from, part.from - size), to: Math.min(line.to, part.to + size) };
        });
        if (!stale) return;
        this.spans = next;
        // An update cannot start inside a measure.
        queueMicrotask(() => {
          if (view.dom.isConnected) view.dispatch({ effects: REBUILD.of(null) });
        });
      },
    });
  };

  private build() {
    const { view, tree } = this;
    const { doc } = view.state;
    const known = this.spans;
    this.spans = [];
    if (!tree.length) {
      this.decorations = Decoration.none;
      return;
    }
    const builder = new RangeSetBuilder<Decoration>();
    for (const { from, to } of view.visibleRanges) {
      let start = from;
      while (!view.lineWrapping && start < to) {
        // Decorate up to the next long line in one go, then that line's own part.
        let line = doc.lineAt(start);
        while (line.length < LONG_LINE && line.to < to) line = doc.lineAt(line.to + 1);
        if (line.length < LONG_LINE) break;
        addHighlightRange(builder, tree, start, line.from, this.marks);
        let span = this.spans.at(-1);
        // A line with folds or undrawn parts has several visible ranges.
        if (!span || span.from < line.from) {
          const wanted = known.find((s) => s.from >= line.from && s.from <= line.to) ?? estimatedSpan(view, line);
          span = {
            from: Math.min(line.to, Math.max(line.from, wanted.from)),
            to: Math.max(line.from, Math.min(line.to, wanted.to)),
          };
          this.spans.push(span);
        }
        addHighlightRange(builder, tree, Math.max(start, span.from), Math.min(to, span.to), this.marks);
        start = line.to + 1;
      }
      addHighlightRange(builder, tree, start, to, this.marks);
    }
    const { viewport } = view;
    for (const s of known) {
      if (s.from < viewport.from || s.from > viewport.to) continue;
      const line = doc.lineAt(s.from);
      if (!this.spans.some((have) => have.from >= line.from && have.from <= line.to)) this.spans.push(s);
    }
    this.decorations = builder.finish();
  }

  update(update: ViewUpdate) {
    const { view } = update;
    const tree = syntaxTree(update.state);
    const decoratedTo = update.changes.mapPos(this.decoratedTo, 1);
    const rebuild = update.transactions.some((tr) => tr.effects.some((e) => e.is(REBUILD)));
    if (update.docChanged)
      this.spans = this.spans.map((s) => ({
        from: update.changes.mapPos(s.from, -1),
        to: update.changes.mapPos(s.to, 1),
      }));
    if (tree.length < view.viewport.to && tree.type === this.tree.type && decoratedTo >= view.viewport.to && !rebuild) {
      this.decorations = this.decorations.map(update.changes);
      this.decoratedTo = decoratedTo;
    } else if (tree !== this.tree || update.viewportChanged || rebuild || view.lineWrapping !== this.wrapping) {
      this.tree = tree;
      this.wrapping = view.lineWrapping;
      this.build();
      this.decoratedTo = view.viewport.to;
    }
    if (update.geometryChanged || update.viewportChanged) this.checkSpans();
  }
}

const boundedHighlightPlugin = ViewPlugin.fromClass(BoundedTreeHighlighter, { decorations: (v) => v.decorations });

/** `syntaxHighlighting` with this plugin in place of its own tree highlighter. */
export function boundedSyntaxHighlighting(): Extension {
  const base = syntaxHighlighting(openideaHighlightStyle) as Extension[];
  // The tree highlighter is the only precedence-wrapped extension in that list; the other two
  // register the style module and the highlighters facet (used by `highlightingFor`).
  return [Prec.high(boundedHighlightPlugin), ...base.filter((e) => !("prec" in e))];
}
