/**
 * Syntax highlighting for the main editor, bounded to the horizontally visible
 * columns of long lines. Lezer's default highlighter decorates every visible
 * document range, including horizontal spans of 100k+ character lines (minified
 * files, SQL dumps). Those thousands of `<span>` nodes make the browser's native
 * selection collapse/extend O(line length) on every Shift+Arrow step.
 *
 * Here each unwrapped line only gets decorations for a window of columns around
 * `scrollDOM.scrollLeft` (one viewport of margin on both sides), rebuilt when
 * scrolling moves out of that margin. Wrapped lines have no horizontal scroll:
 * their visible rows are decorated in full.
 */
import { Prec, RangeSetBuilder, StateEffect, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import type { Tree } from "@lezer/common";
import { openideaHighlightStyle } from "./highlight";

const REBUILD = StateEffect.define<null>();

/** Columns relative to a line's start, in characters. */
export interface ColumnWindow {
  left: number;
  right: number;
}

function visibleColumns(view: EditorView): number {
  const charWidth = view.defaultCharacterWidth || 8;
  return Math.max(100, Math.ceil(view.scrollDOM.clientWidth / charWidth));
}

/** A viewport of visible columns plus one viewport of margin on each side. */
export function windowFor(view: EditorView): ColumnWindow {
  const charWidth = view.defaultCharacterWidth || 8;
  const visible = visibleColumns(view);
  const col = Math.floor(view.scrollDOM.scrollLeft / charWidth);
  return { left: Math.max(0, col - visible), right: col + 2 * visible };
}

/** Adds syntax mark decorations for a contiguous range `from..to`. */
export function addHighlightRange(
  builder: RangeSetBuilder<Decoration>,
  tree: Tree,
  from: number,
  to: number,
  markCache: Record<string, Decoration> = Object.create(null),
): void {
  if (to <= from) return;
  highlightTree(
    tree,
    [openideaHighlightStyle],
    (f, t, style) => {
      const clippedFrom = Math.max(f, from);
      const clippedTo = Math.min(t, to);
      if (clippedTo <= clippedFrom) return;
      const mark = markCache[style] ?? (markCache[style] = Decoration.mark({ class: style }));
      builder.add(clippedFrom, clippedTo, mark);
    },
    from,
    to,
  );
}

/** Decorations for the visible part of the document at `window`. Exported for tests. */
export function buildDecorations(
  view: EditorView,
  tree: Tree,
  window: ColumnWindow = windowFor(view),
  markCache: Record<string, Decoration> = Object.create(null),
): DecorationSet {
  if (!tree.length) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  if (view.lineWrapping) {
    // Wrapped lines have visible rows, not horizontal columns: decorate those rows in full.
    for (const { from, to } of view.visibleRanges) addHighlightRange(builder, tree, from, to, markCache);
  } else {
    for (const { from, to } of view.visibleRanges) {
      let pos = from;
      while (pos < to) {
        // `lineAt` can return the line ending at `pos` when `pos` sits on a newline:
        // always advance by at least one character so the scan cannot stall there.
        const line = view.state.doc.lineAt(pos);
        const start = Math.max(pos, line.from + window.left);
        const end = Math.min(to, line.from + window.right, line.to);
        if (end > start) addHighlightRange(builder, tree, start, end, markCache);
        if (end >= to) break;
        pos = Math.max(pos + 1, Math.min(to, line.to));
      }
    }
  }
  return builder.finish();
}

class BoundedTreeHighlighter {
  decorations: DecorationSet;
  private tree: Tree;
  private decoratedTo: number;
  private wrapping: boolean;
  private window: ColumnWindow;
  private markCache: Record<string, Decoration> = Object.create(null);

  constructor(private readonly view: EditorView) {
    this.tree = syntaxTree(view.state);
    this.wrapping = view.lineWrapping;
    this.window = windowFor(view);
    this.decorations = buildDecorations(view, this.tree, this.window, this.markCache);
    this.decoratedTo = view.viewport.to;
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
  }

  destroy() {
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
  }

  private onScroll = () => {
    if (this.view.lineWrapping) return;
    const charWidth = this.view.defaultCharacterWidth || 8;
    const visible = visibleColumns(this.view);
    const col = Math.floor(this.view.scrollDOM.scrollLeft / charWidth);
    const margin = Math.max(40, Math.floor(visible / 2));
    if (col >= this.window.left + margin && col + visible <= this.window.right - margin) return;
    this.window = windowFor(this.view);
    // A programmatic scroll can run during an update; defer the rebuild transaction.
    queueMicrotask(() => {
      if (this.view.dom.isConnected) this.view.dispatch({ effects: REBUILD.of(null) });
    });
  };

  update(update: ViewUpdate) {
    const tree = syntaxTree(update.state);
    const decoratedToMapped = update.changes.mapPos(this.decoratedTo, 1);
    const rebuild = update.transactions.some((tr) => tr.effects.some((e) => e.is(REBUILD)));
    if (tree.length < update.view.viewport.to && decoratedToMapped >= update.view.viewport.to && !rebuild) {
      this.decorations = this.decorations.map(update.changes);
      this.decoratedTo = decoratedToMapped;
    } else if (tree !== this.tree || update.viewportChanged || rebuild || update.view.lineWrapping !== this.wrapping) {
      this.tree = tree;
      this.wrapping = update.view.lineWrapping;
      this.decorations = buildDecorations(update.view, tree, this.window, this.markCache);
      this.decoratedTo = update.view.viewport.to;
    }
  }
}

export const boundedHighlightPlugin = ViewPlugin.fromClass(BoundedTreeHighlighter, {
  decorations: (v) => v.decorations,
});

/** `syntaxHighlighting` minus its unbounded `treeHighlighter` view plugin. */
export function boundedSyntaxHighlighting(): Extension {
  const base = syntaxHighlighting(openideaHighlightStyle) as Extension[];
  // The tree highlighter is the only precedence-wrapped extension in that list;
  // the other two register the style module and the highlighters facet (used by
  // `highlightingFor` and backend syntax highlights).
  return [Prec.high(boundedHighlightPlugin), ...base.filter((e) => !(e && typeof e === "object" && "prec" in e))];
}
