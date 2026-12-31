import { StateEffect, StateField, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { collapsedDiffLines } from "./collapsedDiffLines";
import { mergeField, type MergeChange } from "./mergeModel";

type Views = readonly [EditorView, EditorView, EditorView];
const expand = StateEffect.define<number>();
const context = 4;

class Unchanged extends WidgetType {
  constructor(
    readonly gap: number,
    readonly count: number,
    readonly reveal: () => void,
  ) {
    super();
  }

  toDOM(view: EditorView) {
    const row = document.createElement("div");
    row.className = "cm-collapsedLines";
    row.textContent = view.state.phrase("$ unchanged lines", this.count);
    row.addEventListener("click", this.reveal);
    return row;
  }

  get estimatedHeight() {
    return 27;
  }
}

function foldedRanges(ranges: Range<Decoration>[], reveal: (gap: number) => void): Extension {
  const field = StateField.define({
    create: () => Decoration.set(ranges),
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(expand)) value = value.update({ filter: (_, __, d) => d.spec.widget.gap !== effect.value });
      }
      if (!value.size || (!tr.docChanged && !tr.selection)) return value;
      const head = tr.newSelection.main.head;
      return value
        .update({
          filter: (from, to, d) => {
            if (
              tr.changes.touchesRange(from, to) ||
              (tr.selection && head >= tr.changes.mapPos(from) && head <= tr.changes.mapPos(to))
            ) {
              // Find or a keyboard edit can enter a fold without clicking its button.
              queueMicrotask(() => reveal(d.spec.widget.gap));
              return false;
            }
            return true;
          },
        })
        .map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return [field, collapsedDiffLines()];
}

/** Link folds by gap index, since insertions and deletions shift both lines and offsets. */
export function mergeFolds(views: Views, base: string, original: readonly MergeChange[]): Extension[] {
  const changes = views[1].state.field(mergeField);
  const ranges: Range<Decoration>[][] = [[], [], []];
  const reveal = (gap: number) => {
    for (const view of views) if (view.dom.isConnected) view.dispatch({ effects: expand.of(gap) });
  };
  for (let i = 0; i <= changes.length; i++) {
    const before = changes[i - 1];
    const after = changes[i];
    const result = views[1].state.doc;
    const from = before?.to ?? 0;
    const to = after?.from ?? result.length;
    // Never hide a manual edit in the space between two changes.
    if (from >= to || result.sliceString(from, to) !== base.slice(original[i - 1]?.to ?? 0, original[i]?.from))
      continue;
    const block = (doc: Text, start: number, end: number) => {
      const first = doc.lineAt(start).number + (before ? context : 0);
      const last = doc.lineAt(end - 1).number - (after ? context : 0);
      return { first, last, doc };
    };
    const left = views[0].state.doc;
    const right = views[2].state.doc;
    const blocks = [
      block(left, before?.leftRange[1] ?? 0, after?.leftRange[0] ?? left.length),
      block(result, from, to),
      block(right, before?.rightRange[1] ?? 0, after?.rightRange[0] ?? right.length),
    ];
    if (blocks.some(({ first, last }) => last <= first)) continue;
    blocks.forEach(({ first, last, doc }, pane) => {
      const widget = new Unchanged(i, last - first + 1, () => reveal(i));
      ranges[pane]!.push(Decoration.replace({ widget, block: true }).range(doc.line(first).from, doc.line(last).to));
    });
  }
  return ranges.map((group) => foldedRanges(group, reveal));
}
