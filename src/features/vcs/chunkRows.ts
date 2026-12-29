import { getChunks, getOriginalDoc, updateOriginalDoc, type Chunk } from "@codemirror/merge";
import { highlightingFor, language, type Language } from "@codemirror/language";
import {
  Prec,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { highlightTree } from "@lezer/highlight";
import { requestHighlights } from "@/editor/core/cm/backendHighlights";
import { hangingIndentStyle, hangsWrappedLines } from "@/editor/core/cm/lineInset";
import { highlightMarks } from "@/editor/core/cm/syntaxHighlight";
import type { SyntaxHighlights } from "@/platform/ipc";
import { hasInnerFragments } from "./diffOptions";

/** A longer text's rows are drawn without syntax colours. */
const MAX_HIGHLIGHT_LENGTH = 200_000;
const trees = new WeakMap<Text, { lang: Language; tree: ReturnType<Language["parser"]["parse"]> }>();

/** The syntax of the whole other side: rows parsed alone would lose what opens above them (`<?php`, a docstring). */
function originalTree(doc: Text, lang: Language) {
  const cached = trees.get(doc);
  if (cached?.lang === lang) return cached.tree;
  const tree = lang.parser.parse(doc.toString());
  trees.set(doc, { lang, tree });
  return tree;
}

const setOriginalHighlights = StateEffect.define<SyntaxHighlights>();

/** The other side's colours in a language without a CodeMirror mode (`backendHighlights`). */
const originalHighlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects) {
      if (e.is(updateOriginalDoc)) marks = marks.map(e.value.changes);
      else if (e.is(setOriginalHighlights)) marks = highlightMarks(tr.state, e.value, getOriginalDoc(tr.state).length);
    }
    return marks;
  },
});

/**
 * The unified view's rows from the other side of a chunk, which are not in the editor's document:
 * the old lines above a change, or (`cm-unified-left`) the working lines below it. One renderer for
 * both, in place of `@codemirror/merge`'s deletion widget (hidden by `cm-diffOwnRows`), so these
 * rows wrap like the editor's lines: at their indent, word highlights full height (`chunkWordLayer`).
 */
export class ChunkRows extends WidgetType {
  constructor(
    readonly text: string,
    readonly chunk: Chunk,
    readonly kind: "deleted" | "inserted",
    readonly words: boolean,
    readonly hang: boolean,
  ) {
    super();
  }

  eq(other: ChunkRows) {
    return (
      other.chunk === this.chunk &&
      other.text === this.text &&
      other.kind === this.kind &&
      other.words === this.words &&
      other.hang === this.hang
    );
  }

  toDOM(view: EditorView) {
    const block = document.createElement("div");
    block.className = `cm-diffChunkRows cm-diffChunkRows-${this.kind}`;
    if (hasInnerFragments(this.chunk)) block.classList.add("cm-diffChunkRows-fine");
    block.dataset.diffFirstLine = String(getOriginalDoc(view.state).lineAt(this.chunk.fromA).number);
    const layer = block.appendChild(document.createElement("div"));
    layer.className = "cm-diffChunkWordLayer";
    layer.setAttribute("aria-hidden", "true");
    const rows: HTMLElement[] = [];
    const makeRow = () => {
      const row = block.appendChild(document.createElement("div"));
      row.className = "cm-diffChunkRow";
      rows.push(row);
      return row;
    };
    let row = makeRow();
    const tokens: Array<{ from: number; to: number; classes: string }> = [];
    const lang = view.state.facet(language);
    const original = getOriginalDoc(view.state);
    const start = this.chunk.fromA;
    if (lang && original.length <= MAX_HIGHLIGHT_LENGTH)
      highlightTree(
        originalTree(original, lang),
        { style: (tags) => highlightingFor(view.state, tags) },
        (from, to, classes) => {
          tokens.push({ from: from - start, to: to - start, classes });
        },
        start,
        start + this.text.length,
      );
    else
      view.state.field(originalHighlights, false)?.between(start, start + this.text.length, (from, to, mark) => {
        tokens.push({ from: from - start, to: to - start, classes: mark.spec.class });
      });
    const words = this.words ? this.chunk.changes.filter((c) => c.fromA < c.toA) : [];
    let tokenIndex = 0;
    let wordIndex = 0;
    for (let at = 0; at < this.text.length;) {
      while (tokens[tokenIndex] && tokens[tokenIndex]!.to <= at) tokenIndex++;
      while (words[wordIndex] && words[wordIndex]!.toA <= at) wordIndex++;
      const token = tokens[tokenIndex];
      const word = words[wordIndex];
      const insideToken = token && token.from <= at;
      const insideWord = word && word.fromA <= at;
      const end = Math.min(
        this.text.length,
        (insideToken ? token.to : token?.from) ?? this.text.length,
        (insideWord ? word.toA : word?.fromA) ?? this.text.length,
      );
      const text = this.text.slice(at, end);
      const classes = [insideToken && token.classes, insideWord && "cm-diffChunkWord"].filter(Boolean).join(" ");
      for (const [index, part] of text.split("\n").entries()) {
        if (index) {
          if (!row.firstChild) row.appendChild(document.createElement("br"));
          row = makeRow();
        }
        if (!part) continue;
        if (classes) {
          const span = row.appendChild(document.createElement("span"));
          span.className = classes;
          span.textContent = part;
        } else row.append(part);
      }
      at = end;
    }
    if (!row.firstChild) row.appendChild(document.createElement("br"));
    if (this.hang) {
      const tab = view.state.tabSize;
      for (const each of rows) {
        const style = hangingIndentStyle(each.textContent ?? "", tab);
        if (style) each.setAttribute("style", style);
      }
    }
    drawnRows.set(block, this);
    return block;
  }
}

const drawnRows = new WeakMap<Element, ChunkRows>();

/**
 * Colours the rows already drawn in place once their colours arrive: a new widget would lose its
 * measured height, which moves the scroll position.
 */
const colourDrawnRows = EditorView.updateListener.of(({ view, transactions }) => {
  if (!transactions.some((tr) => tr.effects.some((e) => e.is(setOriginalHighlights)))) return;
  for (const block of view.contentDOM.querySelectorAll(".cm-diffChunkRows")) {
    const widget = drawnRows.get(block);
    if (!widget) continue;
    const rows = widget.toDOM(view).querySelectorAll(".cm-diffChunkRow");
    block.querySelectorAll(".cm-diffChunkRow").forEach((row, i) => {
      const next = rows[i];
      if (next) row.replaceChildren(...next.childNodes);
    });
  }
  view.requestMeasure();
});

/** Word rectangles of the visible `ChunkRows`, one per visual row of each word, full row height. */
const chunkWordLayer = ViewPlugin.define(
  (view) => {
    type Rect = { left: number; top: number; width: number; height: number };
    const measure = {
      key: "chunkWordLayer",
      read(): Array<{ layer: Element; rects: Rect[] }> {
        const scroll = view.scrollDOM.getBoundingClientRect();
        const lineHeight = view.defaultLineHeight;
        const fromY = scroll.top - lineHeight * 2;
        const toY = scroll.bottom + lineHeight * 2;
        const result: Array<{ layer: Element; rects: Rect[] }> = [];
        for (const block of view.contentDOM.querySelectorAll<HTMLElement>(".cm-diffChunkRows")) {
          const layer = block.querySelector(":scope > .cm-diffChunkWordLayer");
          if (!layer || !block.querySelector(".cm-diffChunkWord")) continue;
          const box = block.getBoundingClientRect();
          const rects: Rect[] = [];
          result.push({ layer, rects });
          if (box.bottom < fromY || box.top > toY) continue;
          const rows = block.querySelectorAll<HTMLElement>(":scope > .cm-diffChunkRow");
          // A block can hold thousands of rows: measure only those near the viewport.
          let from = 0;
          let to = rows.length;
          while (from < to) {
            const mid = (from + to) >>> 1;
            if (rows[mid]!.getBoundingClientRect().bottom < fromY) from = mid + 1;
            else to = mid;
          }
          for (let i = from; i < rows.length; i++) {
            const row = rows[i]!;
            const rowTop = row.getBoundingClientRect().top;
            if (rowTop > toY) break;
            for (const word of row.querySelectorAll(".cm-diffChunkWord")) {
              for (const r of word.getClientRects()) {
                if (!r.width) continue;
                const visualRow = Math.max(0, Math.floor(((r.top + r.bottom) / 2 - rowTop) / lineHeight));
                rects.push({
                  left: (r.left - box.left) / view.scaleX,
                  top: (rowTop + visualRow * lineHeight - box.top) / view.scaleY,
                  width: r.width / view.scaleX,
                  height: lineHeight / view.scaleY,
                });
              }
            }
          }
        }
        return result;
      },
      write(result: Array<{ layer: Element; rects: Rect[] }>) {
        for (const { layer, rects } of result) {
          layer.replaceChildren(
            ...rects.map(({ left, top, width, height }) => {
              const rect = document.createElement("div");
              rect.className = "cm-diffChunkWordRect";
              rect.style.cssText = `left: ${left}px; top: ${top}px; width: ${width}px; height: ${height}px`;
              return rect;
            }),
          );
        }
      },
    };
    const schedule = () => view.requestMeasure(measure);
    schedule();
    return {
      schedule,
      update(update: ViewUpdate) {
        if (update.geometryChanged || update.viewportChanged || update.docChanged) schedule();
      },
    };
  },
  {
    eventObservers: {
      scroll() {
        this.schedule();
      },
    },
  },
);

class ClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}
const changedLineMarker = new ClassMarker("cm-changedLineGutter");
const deletedRowsMarker = new ClassMarker("cm-deletedLineGutter");

/**
 * `@codemirror/merge`'s change gutter (`gutter: false` there): a bar beside each changed line, and
 * beside the old rows of `ChunkRows` instead of the library's hidden widget.
 */
function changeGutter(): Extension {
  let cached: { chunks: readonly Chunk[] | undefined; from: number; to: number; set: RangeSet<GutterMarker> } | null =
    null;
  return Prec.low(
    gutter({
      class: "cm-changeGutter",
      markers: (view) => {
        const chunks = getChunks(view.state)?.chunks;
        const { from, to } = view.viewport;
        if (cached && cached.chunks === chunks && cached.from === from && cached.to === to) return cached.set;
        const builder = new RangeSetBuilder<GutterMarker>();
        const { doc } = view.state;
        for (const chunk of chunks ?? []) {
          if (chunk.fromB >= to) break;
          if (chunk.toB <= from || chunk.fromB === chunk.toB) continue;
          for (let pos = chunk.fromB; pos < chunk.toB;) {
            const line = doc.lineAt(pos);
            builder.add(line.from, line.from, changedLineMarker);
            pos = line.to + 1;
          }
        }
        cached = { chunks, from, to, set: builder.finish() };
        return cached.set;
      },
      widgetMarker: (_view, widget) =>
        widget instanceof ChunkRows && widget.kind === "deleted" ? deletedRowsMarker : null,
    }),
  );
}

/**
 * The unified view's rows from the other side (`ChunkRows`): old lines above each change, or with
 * `onLeft` (the left text editable, CodeMirror's document) the working lines below it. Pair with
 * `unifiedMergeView({ gutter: false, syntaxHighlightDeletions: false })`: this draws both.
 */
export function unifiedChunkRows(onLeft: boolean, words: boolean): Extension {
  const kind = onLeft ? "inserted" : "deleted";
  const build = (state: EditorState): DecorationSet => {
    const original = getOriginalDoc(state);
    const hang = state.facet(hangsWrappedLines);
    return Decoration.set(
      (getChunks(state)?.chunks ?? []).flatMap((chunk) => {
        if (chunk.fromA === chunk.toA) return [];
        const widget = new ChunkRows(original.sliceString(chunk.fromA, chunk.endA), chunk, kind, words, hang);
        if (!onLeft) return [Decoration.widget({ widget, block: true, side: -1 }).range(chunk.fromB)];
        const hasIndexLines = chunk.fromB !== chunk.toB;
        const at = Math.min(state.doc.length, hasIndexLines ? chunk.endB : chunk.fromB);
        return [Decoration.widget({ widget, block: true, side: hasIndexLines ? 1 : -1 }).range(at)];
      }),
      true,
    );
  };
  const decorations = StateField.define<DecorationSet>({
    create: build,
    update: (value, tr) =>
      getChunks(tr.startState)?.chunks === getChunks(tr.state)?.chunks &&
      tr.startState.facet(hangsWrappedLines) === tr.state.facet(hangsWrappedLines) &&
      tr.startState.tabSize === tr.state.tabSize
        ? value
        : build(tr.state),
    provide: (field) => EditorView.decorations.from(field),
  });
  return [
    originalHighlights,
    requestHighlights(getOriginalDoc, setOriginalHighlights),
    colourDrawnRows,
    decorations,
    chunkWordLayer,
    onLeft ? [] : changeGutter(),
    EditorView.editorAttributes.of({ class: onLeft ? "cm-diffOwnRows cm-unified-left" : "cm-diffOwnRows" }),
  ];
}
