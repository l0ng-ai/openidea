/**
 * CodeMirror setup for the VCS viewers (diff, merge, local history): token
 * based theme + syntax colours and lazy language loading through the editor's
 * language pipeline, so colours match the editor.
 */
import { indentOnInput, indentUnit, syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  Compartment,
  EditorSelection,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Line,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  RectangleMarker,
  ViewPlugin,
  gutter,
  gutterLineClass,
  highlightActiveLine,
  keymap,
  layer,
  lineNumberMarkers,
  lineNumberWidgetMarker,
  lineNumbers,
  showPanel,
  tooltips,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { getChunks, mergeViewSiblings, type Chunk } from "@codemirror/merge";
import { search, searchKeymap } from "@codemirror/search";
import { scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { editorBaseKeymap, embeddedEditorKeys } from "@/editor/core/cm/baseKeymap";
import { imeSyllableSpaces } from "@/editor/core/cm/imeCommit";
import { openideaHighlightStyle } from "@/editor/core/cm/highlight";
import { inlineBackground } from "@/editor/core/cm/inlineBg";
import { languageAndModeFor, languagesForPath, loadSupport } from "@/editor/core/cm/languages";
import { occurrenceSearch } from "@/editor/core/cm/editing";
import { findExtension } from "@/editor/core/cm/find";
import { overviewLane } from "@/editor/core/cm/lanes";
import { LINE_INSET, LINE_INSET_VAR } from "@/editor/core/cm/lineInset";
import { growToLineBoxes, rowBoxes } from "@/editor/core/cm/selectionLayer";
import { caretExtension, fontZoom as fontZoomField, richTextCopyExtension } from "@/editor/core/cm/prefs";
import { braceMatching, effectiveIndent, fontExtension, tooltipBounds } from "@/editor/core/cm/setup";
import { tabKeymap } from "@/editor/core/cm/smartKeys";
import { useDocMeta, useOutline } from "@/editor/core/model/document";
import { symbolChain } from "@/editor/core/view/outline";
import { tx } from "@/platform/i18n";
import {
  bracketStyles,
  caretStyles,
  EDITOR_BRACE,
  findLocals,
  findStyles,
  markWidgetStyles,
  overviewStyles,
} from "@/editor/core/cm/theme";
import { fileTabSizeExtension } from "@/editor/core/fileTabSize";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { call, commands } from "@/platform/ipc";
import { setSyntaxHighlights, syntaxHighlightField } from "@/editor/core/cm/syntaxHighlight";
import { getDiffInsights, hasInnerFragments } from "./diffOptions";

/** IDEA's change types (TextDiffType): both sides have text, only the new side, only the old side. */
export type DiffKind = "modified" | "inserted" | "deleted";

const kindOf = (hasA: boolean, hasB: boolean): DiffKind => (hasA && hasB ? "modified" : hasA ? "deleted" : "inserted");

/** A chunk's type (DiffUtil.getLineDiffType), by the sides it has lines on. */
export const chunkKind = (chunk: Chunk): DiffKind => kindOf(chunk.fromA !== chunk.toA, chunk.fromB !== chunk.toB);

const KINDS: readonly DiffKind[] = ["modified", "inserted", "deleted"];

const byKind = <T>(make: (kind: DiffKind) => T) =>
  Object.fromEntries(KINDS.map((k) => [k, make(k)])) as Record<DiffKind, T>;

/**
 * Text-area diff backgrounds stay translucent so the selection layer, painted
 * below the content, shows through them; opaque line colours hide it. Gutters
 * have no selection and keep the full colour.
 */
const diffTint = (kind: DiffKind, pct: number) => `color-mix(in srgb, var(--diff-${kind}) ${pct}%, transparent)`;

/** Line backgrounds by type; `fine` ones (words compared) are lighter. */
const lineDecos = byKind((kind) => ({
  coarse: Decoration.line({ class: `cm-diffLine cm-diffLine-${kind}` }),
  fine: Decoration.line({ class: `cm-diffLine cm-diffLine-${kind} cm-diffLine-fine` }),
}));

/** A word on the other side only: a thin bar where it would be (DiffEmptyHighlighterRenderer). */
class EmptyWordMarker extends WidgetType {
  constructor(readonly kind: DiffKind) {
    super();
  }
  eq(other: EmptyWordMarker) {
    return other.kind === this.kind;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-diffWordEmpty cm-diffWord-${this.kind}`;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

const emptyWordDecos = byKind((kind) => Decoration.widget({ widget: new EmptyWordMarker(kind), side: 1 }));

/**
 * Calls `f` for the changed lines of a side-by-side pane between `vpFrom` and
 * `vpTo`, with the type of their chunk (DiffUtil.getLineDiffType): a chunk
 * with lines on both sides is modified as a whole, however its words changed.
 */
function forChangedLines(
  state: EditorState,
  vpFrom: number,
  vpTo: number,
  f: (line: Line, kind: DiffKind, fine: boolean) => void,
) {
  const info = getChunks(state);
  if (!info || !info.side) return;
  const isA = info.side === "a";
  const { doc } = state;
  for (const chunk of info.chunks) {
    const from = isA ? chunk.fromA : chunk.fromB;
    const to = isA ? chunk.toA : chunk.toB;
    if (from > vpTo) break;
    if (from === to || to < vpFrom) continue;
    const kind = chunkKind(chunk);
    const fine = hasInnerFragments(chunk);
    // A line starting at `vpTo` is still in view (the empty last line).
    for (let line = doc.lineAt(Math.max(from, vpFrom)); line.from < to && line.from <= vpTo;) {
      f(line, kind, fine);
      if (line.number === doc.lines) break;
      line = doc.line(line.number + 1);
    }
  }
}

/**
 * Line backgrounds in the colour of their chunk's type
 * (DiffDrawUtil.LineHighlighterBuilder). The unified view shows every new
 * line as inserted, below the old ones as deleted (createUnifiedChunkHighlighters).
 */
function lineDeco(view: EditorView): DecorationSet {
  const unified = !mergeViewSiblings(view);
  const builder = new RangeSetBuilder<Decoration>();
  forChangedLines(view.state, view.viewport.from, view.viewport.to, (line, kind, fine) => {
    const decos = lineDecos[unified ? "inserted" : kind];
    builder.add(line.from, line.from, fine ? decos.fine : decos.coarse);
  });
  return builder.finish();
}

/** A piece of an inner fragment within one line, in the colour of its type. */
export interface DiffWordPiece {
  from: number;
  to: number;
  kind: DiffKind;
}

/**
 * The inner fragments of chunks whose words were compared, each in the colour of its own type
 * (SimpleDiffChangeUi.createInlineHighlighter), cut at line ends; `empty` gets the fragments empty
 * on this side. The unified view's are the words of its own lines, all of one type.
 */
export function diffWordPieces(view: EditorView, empty?: (pos: number, kind: DiffKind) => void): DiffWordPiece[] {
  const info = getChunks(view.state);
  const unified = !mergeViewSiblings(view);
  if (!info || (!unified && !info.side)) return [];
  const isA = info.side === "a";
  const unifiedKind: DiffKind = view.dom.classList.contains("cm-unified-left") ? "deleted" : "inserted";
  const { from: vpFrom, to: vpTo } = view.viewport;
  const { doc } = view.state;
  const pieces: DiffWordPiece[] = [];
  const add = (from: number, to: number, kind: DiffKind) => {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      const end = Math.min(to, line.to);
      if (end > pos) pieces.push({ from: pos, to: end, kind });
      pos = line.to + 1;
    }
  };
  const moved = getDiffInsights(info.chunks)
    .moves.map((m) => (isA ? { from: m.fromA, to: m.toA } : { from: m.fromB, to: m.toB }))
    .sort((a, b) => a.from - b.from);
  let moveIndex = 0;
  for (const chunk of info.chunks) {
    const base = isA ? chunk.fromA : chunk.fromB;
    if (base > vpTo) break;
    if ((isA ? chunk.toA : chunk.toB) < vpFrom || !hasInnerFragments(chunk)) continue;
    for (const c of chunk.changes) {
      const [from, to] = isA ? [c.fromA, c.toA] : [c.fromB, c.toB];
      const kind = unified ? unifiedKind : kindOf(c.fromA !== c.toA, c.fromB !== c.toB);
      let cursor = base + from;
      const end = base + to;
      while (moveIndex < moved.length && moved[moveIndex]!.to <= cursor) moveIndex++;
      if (from === to) {
        if (!moved[moveIndex] || moved[moveIndex]!.from > cursor) empty?.(cursor, kind);
        continue;
      }
      // Moved ranges have their own comparison against the actual counterpart.
      for (let i = moveIndex; i < moved.length && moved[i]!.from < end; i++) {
        const move = moved[i]!;
        if (move.from > cursor) add(cursor, Math.min(move.from, end), kind);
        cursor = Math.max(cursor, move.to);
      }
      if (cursor < end) add(cursor, end, kind);
    }
  }
  return pieces;
}

/** The thin bars of fragments empty on this side of a side-by-side pane. */
function emptyWordDeco(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (mergeViewSiblings(view)) diffWordPieces(view, (pos, kind) => builder.add(pos, pos, emptyWordDecos[kind]));
  return builder.finish();
}

/**
 * The word backgrounds, drawn under the text as IDEA paints its highlighters: full line height,
 * one rectangle per visual row so a soft-wrapped fragment covers only its text. Painted, not
 * marked: a mark that fills the line height has to be an inline-block, which wraps as one box and
 * so ignores the line's hanging indent.
 */
const wordLayer = layer({
  above: false,
  class: "cm-diffWordLayer",
  markers(view) {
    const out: RectangleMarker[] = [];
    const rows = rowBoxes(view);
    for (const { from, to, kind } of diffWordPieces(view)) {
      const className = `cm-diffWord cm-diffWord-${kind}`;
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
    u.docChanged ||
    u.viewportChanged ||
    u.geometryChanged ||
    getChunks(u.startState)?.chunks !== getChunks(u.state)?.chunks,
});

class LineClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}

const gutterMarkers = byKind((kind) => ({
  coarse: new LineClassMarker(`cm-diffChangedGutter cm-diffGutter-${kind}`),
  fine: new LineClassMarker(`cm-diffChangedGutter cm-diffGutter-${kind} cm-diffGutter-fine`),
}));

/** The line background of changed lines carried into the gutters (line numbers, inclusion boxes), as in IDEA. */
export const changedLineGutters = StateField.define<RangeSet<GutterMarker>>({
  create: (state) => changedGutterMarkers(state),
  update: (value, tr) =>
    tr.docChanged || getChunks(tr.startState)?.chunks !== getChunks(tr.state)?.chunks
      ? changedGutterMarkers(tr.state)
      : value,
  provide: (f) => gutterLineClass.from(f),
});

function changedGutterMarkers(state: EditorState): RangeSet<GutterMarker> {
  const builder = new RangeSetBuilder<GutterMarker>();
  forChangedLines(state, 0, state.doc.length, (line, kind, fine) =>
    builder.add(line.from, line.from, fine ? gutterMarkers[kind].fine : gutterMarkers[kind].coarse),
  );
  return builder.finish();
}

/** Recomputes `build` when the document, viewport or chunks change. */
export const chunkDecorations = (build: (view: EditorView) => DecorationSet) =>
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          getChunks(update.startState)?.chunks !== getChunks(update.state)?.chunks
        )
          this.decorations = build(update.view);
      }
    },
    { decorations: (value) => value.decorations },
  );

const changedLines = chunkDecorations(lineDeco);

/** Stripe colours by type (TextDiffType.getMarkerColor: the keys' ERROR_STRIPE_COLOR). */
const stripeColor = byKind((kind) => `var(--diff-${kind}-stripe)`);

/** The diff viewer's layouts, as the overview lane sees them. */
export type DiffLayout = "split" | "unified";

/**
 * The changes on the overview lane as marks across its width, after IDEA's diff error stripe
 * (DiffDrawUtil.LineHighlighterBuilder): a side-by-side pane marks each chunk's lines in the
 * chunk's type, an empty side a point where the lines would be. The unified view has no modified type: the old lines are marked deleted and the
 * new ones inserted (createUnifiedChunkHighlighters); the old lines sit above the new ones in a
 * widget, so their mark is a point on top of the inserted lines.
 */
export function diffScrollbarMarks(state: EditorState, unified: boolean, unifiedOnLeft = false): ScrollbarMark[] {
  const info = getChunks(state);
  if (!info) return [];
  if (unified)
    return info.chunks.flatMap((c) => {
      const marks: ScrollbarMark[] = [];
      if (c.fromB !== c.toB)
        marks.push({
          from: c.fromB,
          to: c.endB,
          color: stripeColor[unifiedOnLeft ? "deleted" : "inserted"],
          kind: "full",
        });
      if (c.fromA !== c.toA)
        marks.push({
          from: unifiedOnLeft ? c.endB : c.fromB,
          color: stripeColor[unifiedOnLeft ? "inserted" : "deleted"],
          kind: "full",
          priority: 1,
        });
      return marks;
    });
  const isA = info.side === "a";
  return info.chunks.map((c) => ({
    from: isA ? c.fromA : c.fromB,
    to: isA ? c.endA : c.endB,
    color: stripeColor[chunkKind(c)],
    kind: "full",
  }));
}

type ChunkMarks = { chunks: readonly Chunk[] | undefined; marks: readonly ScrollbarMark[] };

/** Recomputed when the chunks change, which can happen without a document change (MergeView, `updateOriginalDoc`). */
const chunkMarks = (unified: boolean, unifiedOnLeft: boolean) =>
  StateField.define<ChunkMarks>({
    create: (state) => ({ chunks: getChunks(state)?.chunks, marks: diffScrollbarMarks(state, unified, unifiedOnLeft) }),
    update: (value, tr) => {
      const chunks = getChunks(tr.state)?.chunks;
      return chunks === value.chunks ? value : { chunks, marks: diffScrollbarMarks(tr.state, unified, unifiedOnLeft) };
    },
    provide: (f) => scrollbarMarks.from(f, (v) => v.marks),
  });

/**
 * The overview lane with the diff's changes, over the pane's scrollbar. Every
 * diff pane scrolls itself, so each carries its own lane.
 */
export function diffOverview(layout: DiffLayout, unifiedOnLeft = false): Extension {
  return [chunkMarks(layout === "unified", unifiedOnLeft), overviewLane];
}

/**
 * IDEA's "Highlight words" for a side-by-side pane: the inner fragments of
 * chunks whose words were compared, over their lighter line background.
 */
export const diffWords: Extension = [
  wordLayer,
  chunkDecorations(emptyWordDeco),
  EditorView.editorAttributes.of({ class: "cm-diffWords" }),
];

export const viewerTheme = EditorView.theme(
  {
    ...overviewStyles,
    ...bracketStyles,
    "&.cm-editor": { height: "100%" },
    "&": {
      // The editor colour scheme's surface and text, as the regular editor (a scheme other than
      // the theme's own changes these, not the UI's `--bg-app` / `--fg`).
      backgroundColor: "var(--bg-editor, var(--bg-island, var(--bg-app)))",
      color: "var(--fg-editor, var(--fg))",
      fontSize: "var(--openidea-editor-font-size, var(--fs-code))",
      ...findLocals,
      "--editor-brace": EDITOR_BRACE,
    },
    ".cm-scroller": {
      backgroundColor: "inherit",
      fontFamily: "var(--openidea-editor-font, var(--font-mono))",
      fontWeight: "var(--fw-code, 400)",
      lineHeight: "var(--openidea-editor-line-height, var(--lh-code))",
    },
    ".cm-content": {
      padding: "0 0 4px",
      caretColor: "var(--caret, var(--fg-strong))",
      cursor: "text",
      WebkitUserSelect: "text",
      userSelect: "text",
    },
    ".cm-line": { [LINE_INSET_VAR]: `${LINE_INSET}px`, padding: `0 2px 0 var(${LINE_INSET_VAR})` },
    // The overview lane lies over the scrollbar and the right end of the text: the end of the
    // longest line, or of the unified view's old lines, stays clear of it.
    ".cm-line, .cm-diffChunkRow": { paddingRight: "calc(2px + var(--cm-overview-width, 0px))" },
    ...caretStyles,
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "var(--bg-selected-strong)",
      // Unset (the default `inherit`): the declaration drops and the syntax colours show through.
      color: "var(--fg-editor-selection)",
    },
    ".cm-openidea-selected, &.cm-focused .cm-openidea-selected": {
      "--openidea-selected-bg": "var(--bg-selected-strong)",
      color: "var(--fg-editor-selection)",
    },
    ".cm-activeLine": { backgroundColor: "var(--bg-current-line)" },
    ".cm-gutters": {
      backgroundColor: "var(--bg-editor-gutter, var(--bg-editor, var(--bg-island, var(--bg-app))))",
      color: "var(--fg-gutter)",
      border: "none",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px", minWidth: "32px" },
    ".cm-gutters-after .cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 8px" },
    // A mirrored pane's overview lane has its own column on the outer edge, clear of the text and
    // of the gutters by the divider.
    "&.cm-diffMirrored .cm-openidea-overview": { right: "auto", left: "0" },
    "&.cm-diffMirrored.cm-openidea-withOverview .cm-scroller": { marginInlineStart: "var(--cm-overview-width)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--fg-secondary)" },
    // Side-by-side panes colour lines by their chunk's type (changedLines) instead of the library's tint.
    "&.cm-merge-a .cm-changedLine, &.cm-merge-b .cm-changedLine": { backgroundColor: "transparent" },
    // The unified view's own line tint (cm-inlineChangedLine), keyed to the inserted colour.
    ".cm-inlineChangedLine": { backgroundColor: diffTint("inserted", 70) },
    // `ChunkRows` draws these rows instead.
    "&.cm-diffOwnRows .cm-deletedChunk": { display: "none" },
    "&.cm-unified-left .cm-inlineChangedLine, &.cm-unified-left .cm-diffLine-inserted": {
      backgroundColor: diffTint("deleted", 70),
    },
    "&.cm-unified-left .cm-inlineChangedLine.cm-diffLine-fine": { backgroundColor: diffTint("deleted", 28) },
    "&.cm-unified-left .cm-changedText": { background: diffTint("deleted", 85) },
    ".cm-line.cm-diffLine-modified": { backgroundColor: diffTint("modified", 70) },
    ".cm-line.cm-diffLine-inserted": { backgroundColor: diffTint("inserted", 70) },
    ".cm-line.cm-diffLine-deleted": { backgroundColor: diffTint("deleted", 70) },
    ".cm-diffGutter-modified": { backgroundColor: "var(--diff-modified)" },
    ".cm-diffGutter-inserted": { backgroundColor: "var(--diff-inserted)" },
    ".cm-diffGutter-deleted": { backgroundColor: "var(--diff-deleted)" },
    // Chunks whose words were compared take the lighter colour (TextDiffType.getIgnoredColor), their
    // fragments the full one; lines translucent so the selection shows through, gutters opaque.
    ...Object.assign(
      {},
      ...KINDS.flatMap((k) => [
        {
          [`.cm-line.cm-diffLine-fine.cm-diffLine-${k}`]: {
            backgroundColor: `color-mix(in srgb, var(--diff-${k}) 28%, transparent)`,
          },
        },
        {
          [`.cm-diffGutter-fine.cm-diffGutter-${k}`]: {
            backgroundColor: `color-mix(in srgb, var(--diff-${k}) 40%, var(--bg-editor, var(--bg-app)))`,
          },
        },
      ]),
    ),
    ".cm-diffWord-modified": { backgroundColor: diffTint("modified", 85) },
    ".cm-diffWord-inserted": { backgroundColor: diffTint("inserted", 85) },
    ".cm-diffWord-deleted": { backgroundColor: diffTint("deleted", 85) },
    // The word layer sits under the lines' translucent tint of the same colour, so it paints the
    // colour whole: seen through the tint it reads as a word highlight drawn over the line.
    ...Object.fromEntries(
      KINDS.map((k) => [`.cm-diffWordLayer .cm-diffWord-${k}`, { backgroundColor: `var(--diff-${k})` }]),
    ),
    // The unified view's own word marks: the word layer paints them.
    "&.cm-diffWords .cm-line .cm-changedText": { background: "none" },
    ".cm-diffWordEmpty": {
      display: "inline-block",
      width: "2px",
      height: "1lh",
      margin: "0 -1px",
      verticalAlign: "top",
    },
    // The unified view: old lines deleted, new lines inserted. The old lines of a chunk whose words
    // were compared sit right above its first new line and take the lighter colour too.
    // Rows start at the column of the document's lines (`.cm-line` insets `LINE_INSET`).
    ".cm-diffChunkRows": {
      [LINE_INSET_VAR]: `${LINE_INSET}px`,
      position: "relative",
      // The word layer's negative z-index stays inside the block, above its tint.
      isolation: "isolate",
    },
    ".cm-diffChunkRow": { paddingLeft: `var(${LINE_INSET_VAR})` },
    ...Object.fromEntries(
      (["deleted", "inserted"] as const).flatMap((k) => [
        [`.cm-diffChunkRows-${k}`, { backgroundColor: diffTint(k, 70) }],
        [`&.cm-diffWords .cm-diffChunkRows-${k}.cm-diffChunkRows-fine`, { backgroundColor: diffTint(k, 28) }],
        [`.cm-diffChunkRows-${k} .cm-diffChunkWordRect`, { backgroundColor: diffTint(k, 85) }],
      ]),
    ),
    ".cm-diffChunkWordLayer": { position: "absolute", inset: "0", zIndex: "-1", pointerEvents: "none" },
    ".cm-diffChunkWordRect": { position: "absolute" },
    ".cm-content .cm-line.cm-unified-commit-selected, .cm-diffChunkRows > .cm-unified-commit-selected": {
      backgroundColor: "var(--bg-editor-selection)",
      color: "var(--fg-editor-selection)",
    },
    "&.cm-merge-a .cm-changedText": { background: diffTint("deleted", 85) },
    "&.cm-merge-b .cm-changedText": { background: diffTint("inserted", 85) },
    ".cm-changeGutter": { width: "3px", paddingLeft: "0" },
    "&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter": { background: "var(--gutter-deleted)" },
    "&.cm-merge-b .cm-changedLineGutter": { background: "var(--gutter-modified)" },
    ".cm-collapsedLines": {
      WebkitUserSelect: "none",
      userSelect: "none",
      minHeight: "max(27px, var(--openidea-editor-line-height, var(--lh-code)))",
      padding: "0",
      background: "var(--bg-editor)",
    },
    ".cm-collapsedLines > button": {
      display: "flex",
      alignItems: "center",
      gap: "var(--space-1)",
      width: "100%",
      minHeight: "inherit",
      padding: "0 var(--space-3)",
      color: "var(--fg-secondary)",
      fontFamily: "var(--font-ui)",
      fontSize: "var(--fs-ui)",
      lineHeight: "1.4",
      textAlign: "start",
    },
    ".cm-collapsedLines > button:hover, .cm-collapsedLines > button:focus-visible": {
      backgroundColor: "var(--bg-hover)",
      color: "var(--fg-strong)",
    },
    ".cm-collapsedLines > button:focus-visible": { outlineOffset: "-2px" },
    ".cm-collapsedLines > button::after": {
      content: '""',
      flex: "1",
      height: "var(--space-1)",
      marginInlineStart: "var(--space-2)",
      background: "repeating-linear-gradient(-45deg, var(--diff-separator-wave) 0 1px, transparent 1px 5px)",
    },
    ".cm-diffCollapseLabel": {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    ".cm-collapsedLines:before": { content: "none" },
    ".cm-collapsedLines:after": { content: "none" },
    ".cm-panels": { backgroundColor: "var(--bg-elev)", color: "var(--fg)" },
    ".cm-searchMatch": inlineBackground("color-mix(in srgb, var(--accent) 22%, transparent)"),
    ...findStyles,
    ...markWidgetStyles,
  },
  { dark: true },
);

const caretSlot = new Compartment();
const fontSlot = new Compartment();
const braceSlot = new Compartment();

const braceExtension = (): Extension => (editorPrefs().codeEditing.highlightBraces ? braceMatching : []);

const editorSettings = () => useProject.getState().settings?.editor;

/**
 * The editor's caret (Settings › Editor › General › Appearance), font
 * (Settings › Editor › Font) and brace highlight, kept in step with the settings.
 */
function viewerEditorLook(): Extension {
  return [
    caretSlot.of(caretExtension(editorPrefs())),
    fontSlot.of(fontExtension(editorSettings())),
    braceSlot.of(braceExtension()),
    ViewPlugin.define((view) => {
      let appearance = editorPrefs().appearance;
      let editor = editorSettings();
      let braces = editorPrefs().codeEditing.highlightBraces;
      const unsubscribe = useProject.subscribe(() => {
        const effects: StateEffect<unknown>[] = [];
        const next = editorPrefs();
        if (JSON.stringify(next.appearance) !== JSON.stringify(appearance)) {
          appearance = next.appearance;
          effects.push(caretSlot.reconfigure(caretExtension(next)));
        }
        if (editorSettings() !== editor) {
          editor = editorSettings();
          effects.push(fontSlot.reconfigure(fontExtension(editor)));
        }
        if (next.codeEditing.highlightBraces !== braces) {
          braces = next.codeEditing.highlightBraces;
          effects.push(braceSlot.reconfigure(braceExtension()));
        }
        if (effects.length) view.dispatch({ effects });
      });
      return { destroy: unsubscribe };
    }),
  ];
}

export class LineNumber extends GutterMarker {
  constructor(readonly number: string) {
    super();
  }
  eq(other: LineNumber) {
    return this.number === other.number;
  }
  toDOM() {
    return document.createTextNode(this.number);
  }
}

export function maxLineNumber(lines: number): number {
  let last = 9;
  while (last < lines) last = last * 10 + 9;
  return last;
}

/**
 * Line numbers after the text, facing the divider: IDEA mirrors the left editor of a
 * side-by-side diff (TwosideTextDiffViewer moves its scrollbar to the left, and a mirrored
 * editor draws its gutter on the right). `lineNumbers()` has no `side`, so this is its gutter.
 */
const lineNumbersAfter: Extension = gutter({
  class: "cm-lineNumbers",
  side: "after",
  renderEmptyElements: false,
  markers: (view) => view.state.facet(lineNumberMarkers),
  lineMarker: (view, line, others) =>
    others.some((m) => m.toDOM) ? null : new LineNumber(String(view.state.doc.lineAt(line.from).number)),
  widgetMarker: (view, widget, block) => {
    for (const marker of view.state.facet(lineNumberWidgetMarker)) {
      const result = marker(view, widget, block);
      if (result) return result;
    }
    return null;
  },
  initialSpacer: (view) => new LineNumber(String(maxLineNumber(view.state.doc.lines))),
  updateSpacer: (spacer, update) => {
    const max = String(maxLineNumber(update.view.state.doc.lines));
    return (spacer as LineNumber).number === max ? spacer : new LineNumber(max);
  },
});

/** The mirrored editor: its gutter on the right, its overview lane on the left (`viewerTheme`). */
const mirrored: Extension = [lineNumbersAfter, EditorView.editorAttributes.of({ class: "cm-diffMirrored" })];

/**
 * Editing keys and input rules an editable viewer pane shares with the text
 * editor: auto-closing brackets, indent on input and Tab with the file's indent
 * width (a template expansion or an open completion gets Tab first).
 */
function editableViewerExtensions(path?: string): Extension[] {
  const metaIndent = path ? useDocMeta.getState()[path]?.indent : undefined;
  const info = path ? languagesForPath(path)?.[0] : undefined;
  const indent = effectiveIndent(useProject.getState().settings?.editor, info);
  const width = metaIndent
    ? metaIndent.insertSpaces
      ? metaIndent.tabSize
      : 0
    : indent.insertSpaces
      ? (indent.indentSize ?? indent.tabSize)
      : 0;
  return [
    closeBrackets(),
    indentOnInput(),
    indentUnit.of(width > 0 ? " ".repeat(width) : "\t"),
    tabKeymap,
    keymap.of(closeBracketsKeymap),
  ];
}

/**
 * Base extensions for a read-only (or editable) viewer pane. `findBar`: the
 * viewer shows the editor's find bar (FindPanel) instead of CodeMirror's panel.
 * `lineNumbers: "after"` puts them on the right, for the left pane of a side-by-side diff.
 * `path`: the file shown, whose tab size the pane draws tabs with.
 */
export function viewerBase(opts: {
  readOnly: boolean;
  lineNumbers?: boolean | "after";
  findBar?: boolean;
  path?: string;
  fontZoom?: number;
}): Extension[] {
  return [
    opts.lineNumbers === false ? [] : opts.lineNumbers === "after" ? mirrored : lineNumbers(),
    viewerEditorLook(),
    opts.path === undefined ? [] : fileTabSizeExtension(opts.path),
    fontZoomField.init(() => opts.fontZoom ?? 0),
    highlightActiveLine(),
    opts.findBar
      ? [findExtension(), keymap.of(editorBaseKeymap)]
      : [search({ top: true }), keymap.of([...searchKeymap, ...editorBaseKeymap])],
    embeddedEditorKeys,
    syntaxHighlighting(openideaHighlightStyle),
    viewerTheme,
    changedLines,
    EditorState.readOnly.of(opts.readOnly),
    EditorView.editable.of(!opts.readOnly),
    // Input-method commits typed into an editable pane, as in the editor.
    opts.readOnly ? [] : imeSyllableSpaces,
    opts.readOnly ? [] : editableViewerExtensions(opts.path),
    // Add Selection for Next Occurrence, Clone Caret: several carets, as in the editor.
    EditorState.allowMultipleSelections.of(true),
    occurrenceSearch,
    richTextCopyExtension(editorPrefs().general.richTextCopy),
    // Non-editable revision panes still need keyboard selection and copy.
    opts.readOnly ? EditorView.contentAttributes.of({ tabindex: "0" }) : [],
  ];
}

/** A pane's own enclosing symbols, using its revision or working-copy outline. */
export function diffBreadcrumbs(path: string | undefined, placement: "top" | "bottom" | "hidden"): Extension {
  if (!path || placement === "hidden") return [];
  return showPanel.of((view) => {
    const owner = view.dom.ownerDocument;
    const dom = owner.createElement("nav");
    dom.className = "cm-diffBreadcrumbs";
    dom.setAttribute("aria-label", tx("Code breadcrumbs"));
    let previous = "";
    const update = () => {
      const head = view.state.selection.main.head;
      const line = view.state.doc.lineAt(head);
      const chain = symbolChain(useOutline.getState()[path] ?? [], line.number - 1, head - line.from);
      const key = JSON.stringify(chain.map((item) => [item.name, item.selection_range.start]));
      if (key === previous) return;
      previous = key;
      dom.replaceChildren(
        ...chain.map((item) => {
          const button = owner.createElement("button");
          button.type = "button";
          button.textContent = item.name;
          button.title = item.detail ?? item.name;
          button.onclick = () => {
            const { line: row, col } = item.selection_range.start;
            if (row >= view.state.doc.lines) return;
            const source = view.state.doc.line(row + 1);
            const anchor = Math.min(source.to, source.from + col);
            view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
            view.focus();
          };
          return button;
        }),
      );
    };
    const unsubscribe = useOutline.subscribe((state, before) => {
      if (state[path] !== before[path]) update();
    });
    update();
    return { dom, top: placement === "top", update, destroy: unsubscribe };
  });
}

/**
 * Tooltips of a pane showing an open document (quick docs, ⌘-hover info), parented to the
 * body as the editor's are, so the pane neither clips them nor keeps them under the tool
 * window stripes, and they move left to fit.
 */
export const documentTooltips: Extension = tooltips({
  parent: typeof document === "undefined" ? undefined : document.body,
  tooltipSpace: tooltipBounds,
});

/** The first line of a side's text, which decides hashbang-only scripts' language. */
export const firstLineOf = (text: string): string => text.slice(0, text.search(/\r?\n|$/));

/** A language without a CodeMirror mode, coloured by the backend (`backendHighlights`). */
const BACKEND = Symbol("backend highlights");
const extLangCache = new Map<string, LanguageSupport | null | typeof BACKEND>();

/** Texts past this stay uncoloured rather than being sent to the backend after every edit. */
const MAX_BACKEND_HIGHLIGHT_CHARS = 2_000_000;
const backendHighlighting = new Map<string, Extension>();

/**
 * The colours an editor of `path` gets from the backend when its language has no CodeMirror
 * mode (a plugin's syntax provider, a grammar-only language): asked for the pane's own text
 * (`text_highlights`), and again a moment after it changes.
 */
function backendHighlights(path: string): Extension {
  let extension = backendHighlighting.get(path);
  if (extension) return extension;
  extension = [
    syntaxHighlightField,
    ViewPlugin.define((view) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ticket = 0;
      let shown = false;
      const request = () => {
        const mine = ++ticket;
        const doc = view.state.doc;
        if (doc.length > MAX_BACKEND_HIGHLIGHT_CHARS) return;
        void call(commands.textHighlights(path, doc.toString())).then(
          (highlights) => {
            if (mine !== ticket || (!shown && !highlights.data.length)) return;
            shown = true;
            view.dispatch({ effects: setSyntaxHighlights.of(highlights) });
          },
          () => {},
        );
      };
      request();
      return {
        update(u: ViewUpdate) {
          if (!u.docChanged) return;
          clearTimeout(timer);
          timer = setTimeout(request, 300);
        },
        destroy() {
          clearTimeout(timer);
          ticket++;
        },
      };
    }),
  ];
  if (backendHighlighting.size > 100) backendHighlighting.clear();
  backendHighlighting.set(path, extension);
  return extension;
}

function cacheExt(path: string, firstLine?: string | null): string | null {
  if (firstLine?.startsWith("#!")) return null;
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  if (dot <= slash + 1) return null;
  return path.slice(dot + 1).toLowerCase();
}

/** Synchronously returns a previously resolved language for `path`'s extension, if cached. */
export function cachedLanguageFor(path: string, firstLine?: string | null): Extension | null | undefined {
  const ext = cacheExt(path, firstLine);
  if (ext === null || !extLangCache.has(ext)) return undefined;
  const cached = extLangCache.get(ext)!;
  return cached === BACKEND ? backendHighlights(path) : cached;
}

/**
 * Loads the language `path` is shown with in the editor (`languageDescriptionFor`: Override
 * File Type, File Types patterns, hashbangs, framework modes, then the extension) through
 * the editor's pipeline (`loadSupport`): the same modes, tag patches and `data-language`
 * attribute, so colours match. `firstLine` is the shown text's (`firstLineOf`); without it
 * the file's own counts. A language without a mode is coloured by the backend, as its editor is.
 */
export async function languageFor(path: string, firstLine?: string | null): Promise<Extension | null> {
  const ext = cacheExt(path, firstLine);
  try {
    const { language, desc } = await languageAndModeFor(path, firstLine ?? undefined);
    const support = desc ? await loadSupport(desc) : language && language !== "plaintext" ? BACKEND : null;
    if (ext !== null) extLangCache.set(ext, support);
    return support === BACKEND ? backendHighlights(path) : support;
  } catch {
    return null;
  }
}
