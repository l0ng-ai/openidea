/**
 * Editor behaviour driven by Settings › Editor (General, Appearance, Smart
 * Keys, Code Editing, Code Style). Everything here is rebuilt into the
 * `prefs` compartment when settings change.
 */
import {
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Line,
  type SelectionRange,
  type Text,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  drawSelection,
  keymap,
  scrollPastEnd,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import {
  getIndentUnit,
  getIndentation,
  indentRange,
  indentString,
  indentUnit,
  language,
  syntaxTree,
} from "@codemirror/language";
import {
  cursorLineStart,
  deleteCharBackwardStrict,
  insertNewlineKeepIndent,
  selectLineBoundaryForward,
  selectLineStart,
} from "@codemirror/commands";
import { templateStringOnBrace } from "./templateString";
import { markdownImages } from "./markdownImages";
import { verticalScrollOffset } from "./scrollOffset";
import { selectionMarks } from "./selectionMarks";
import { seamlessSelection } from "./selectionLayer";
import { changeMarkerDisplay, useEditorRegistry } from "@/editor/api";
import { editorPrefs, gutterIconGroupOn, wordMoveMode, type EditorExtras } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { linesInRawStrings } from "./goIndent";
import { reformatOnBrace } from "./reformatOnBrace";
import { openideaHighlightStyle } from "./highlight";
import { syntaxHighlightField } from "./syntaxHighlight";
import { deleteHumpBackward, deleteHumpForward, deleteWordBackward, moveByWord } from "./editing";
import { enterAfterDocLineComment, enterInLineComment, lineCommentStyle, type LineCommentStyle } from "./comments";
import {
  closeJavadocTag,
  enterInBlockComment,
  enterInDocComment,
  enterInDocstring,
  spaceInPhpDocComment,
} from "./docComment";
import { renderDocComments } from "./renderedDocs";
import {
  cursorLineEnd,
  replaceQuotes,
  rustLifetimeQuote,
  skipClosingBracket,
  enterInStringLiteral,
  semicolonAtStatementEnd,
  skipClosingQuote,
  tripleQuotePairs,
  smartAngleBrackets,
  smartBackspace,
  smartBackspaceApplies,
  tabOut,
  placeholderBrace,
  templateBrace,
} from "./smartKeys";
import { enterAfterJsonProperty, JSON_LANGUAGES, jsonNameQuotes } from "./jsonTyping";
import { lineLiteralAt } from "./literals";
import { linkedTags } from "./linkedTags";
import { emptyTag } from "./emptyTag";
import { splitTag } from "./splitTag";
import { attributeTag } from "./attributeTag";
import { cdata } from "./cdata";
import { injectLanguage } from "./injectLanguage";
import { imeBrackets } from "./imeBrackets";
import { rubyInterpolation } from "./rubyInterpolation";
import { attributeQuotes } from "./attributeQuotes";
import { pythonSelf } from "./pythonSelf";
import { enterInPythonStatement } from "./pythonEnter";
import { tagAttributes } from "./tagAttributes";
import { backspaceYamlMarker, enterInYamlSequence } from "./yamlSequence";
import { textDrag } from "./textDrag";
import { indentedPaste, stringClipboard } from "./stringClipboard";
import { yamlKeySequencePaste, yamlListPaste } from "./yamlPaste";
import { filterCopiedText } from "./clipboard";
import { closeTagTyping } from "./closeTagTyping";
import { clipboardHistoryExtension } from "../clipboardHistory";
import { columnWidth, hangingIndentStyle, hangsWrappedLines, LINE_INSET } from "./lineInset";
import { codeLensPositions } from "./codeLens";
import { stickyMove } from "./stickySelection";
import { wheelZoomStep } from "@/platform/wheelZoom";
export {
  gutterIconsOn,
  localAppearanceField,
  setLocalAppearance,
  type EffectiveAppearance,
  type LocalAppearanceKey,
  type LocalAppearanceOverride,
} from "./localAppearance";
import {
  colorPreviewBackground,
  GUTTER_ICON_GROUPS,
  type EffectiveAppearance,
  type LocalAppearanceOverride,
} from "./localAppearance";
import { shownLineNumbers } from "./lineNumberOptions";
import { indentationBased, languageInfo } from "./languages";

// --- soft wraps ---------------------------------------------------------------

/** `*.md; *.txt` style patterns matched against the file name (`*` alone matches everything). */
export function matchesFilePatterns(patterns: string, path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return patterns
    .split(/[;,]/)
    .map((p) => p.trim())
    .filter(Boolean)
    .some((p) => {
      const re = new RegExp(
        `^${p
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".")}$`,
        "i",
      );
      return re.test(name);
    });
}

export function softWrapActive(softWrap: boolean | undefined, prefs: EditorExtras, path: string): boolean {
  return (softWrap ?? true) && matchesFilePatterns(prefs.general.softWrapFiles || "*", path);
}

const wrapIndentCache = new Map<string, Decoration>();
function wrapIndentDeco(style: string) {
  let d = wrapIndentCache.get(style);
  if (!d) {
    d = Decoration.line({ attributes: { style } });
    wrapIndentCache.set(style, d);
  }
  return d;
}

/**
 * CodeMirror draws a wrapped line whole, however long it is. WebKit needs half a second for this
 * many characters, ten for a million, and its process dies at several million. A line that isn't
 * wrapped is drawn only where it is visible.
 */
const MAX_WRAPPED_LINE = 200_000;

function hasOverlongLine(doc: Text): boolean {
  if (doc.length <= MAX_WRAPPED_LINE) return false;
  const lines = doc.iterLines();
  while (!lines.next().done) if (lines.value.length > MAX_WRAPPED_LINE) return true;
  return false;
}

/** Whether a line is too long to wrap: then the document isn't wrapped. */
const overlong = StateField.define<boolean>({
  create: (state) => hasOverlongLine(state.doc),
  update(was, tr) {
    if (!tr.docChanged) return was;
    if (was) return hasOverlongLine(tr.newDoc);
    let found = false;
    tr.changes.iterChangedRanges((_fromA, _toA, from, to) => {
      for (let pos = from; !found && pos <= to;) {
        const line = tr.newDoc.lineAt(pos);
        found = line.length > MAX_WRAPPED_LINE;
        pos = line.to + 1;
      }
    });
    return found;
  },
});

const lineWraps: Extension = [
  overlong,
  EditorView.contentAttributes.compute([overlong], (state): Record<string, string> =>
    state.field(overlong) ? {} : { class: "cm-lineWrapping" },
  ),
];

/** "Use original line's indent for wrapped parts": a hanging indent per visible line. */
const wrapIndent = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view);
    }
    build(view: EditorView): DecorationSet {
      if (view.state.field(overlong)) return Decoration.none;
      const b = new RangeSetBuilder<Decoration>();
      const tab = view.state.tabSize;
      for (const { from, to } of view.visibleRanges) {
        for (let pos = from; pos <= to;) {
          const line = view.state.doc.lineAt(pos);
          const style = hangingIndentStyle(line.text, tab);
          if (style) b.add(line.from, line.from, wrapIndentDeco(style));
          pos = line.to + 1;
        }
      }
      return b.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

/**
 * Soft wraps of a code view (the editor, diff panes, notebook cells): the one place wrapping is
 * built, so every code view gets "Use original line's indent for wrapped parts" (`indent`) and
 * no wraps in a document with an overlong line.
 * Plain-text views (logs, prompts, fields) use `EditorView.lineWrapping`; `softWrapGuard.test.ts`
 * keeps it out of code views.
 */
export function codeSoftWraps(on: boolean, indent: boolean): Extension {
  return on ? (indent ? WRAPS_INDENTED : WRAPS) : [];
}
// One value per state, so reconfiguring to the same wraps is a no-op.
const WRAPS: Extension = [lineWraps];
const WRAPS_INDENTED: Extension = [
  lineWraps,
  wrapIndent,
  hangsWrappedLines.of(true),
  // An inline-block inherits the line's negative `text-indent` and would draw its text left of
  // its box (diff word highlights, inlay hints); only the line itself hangs.
  EditorView.baseTheme({ ".cm-line *": { textIndent: "0" } }),
];

// --- whitespace ---------------------------------------------------------------

const spaceMark = Decoration.mark({ class: "cm-highlightSpace" });
const tabMark = Decoration.mark({ class: "cm-highlightTab" });

/** Show whitespaces with IDEA's Leading / Inner / Trailing filters. */
export function whitespaceMarks(o: { leading: boolean; inner: boolean; trailing: boolean }): Extension {
  const decorator = new MatchDecorator({
    regexp: /[ \t]/g,
    decorate: (add, from, to, match, view) => {
      const line = view.state.doc.lineAt(from);
      const col = from - line.from;
      const lead = line.text.length - line.text.trimStart().length;
      const trail = line.text.trimEnd().length;
      const kind = col < lead ? "leading" : col >= trail ? "trailing" : "inner";
      // Whitespace-only lines count as leading.
      if (lead === line.length ? !o.leading && !o.trailing : !o[kind]) return;
      add(from, to, match[0] === "\t" ? tabMark : spaceMark);
    },
  });
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = decorator.createDeco(view);
      }
      update(u: ViewUpdate) {
        this.decorations = decorator.updateDeco(u, this.decorations);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// --- right margin / visual guides --------------------------------------------

/** Vertical lines at the hard-wrap column and the visual guides (`ch` columns of the mono font). */
export function marginGuides(columns: readonly number[]): Extension {
  const cols = [...new Set(columns.filter((c) => c > 0 && c < 1000))].sort((a, b) => a - b);
  if (!cols.length) return [];
  // 1px layers placed by position, not hard colour stops: WebKit paints a band's colour over the
  // whole content once the band ends past its right edge (content narrower than the guide).
  const line = "linear-gradient(var(--border-right-margin, var(--border)), var(--border-right-margin, var(--border)))";
  const style = [
    `background-image: ${cols.map(() => line).join(", ")}`,
    `background-position: ${cols.map((c) => `calc(${LINE_INSET}px + ${columnWidth(c)}) 0`).join(", ")}`,
    "background-size: 1px 100%",
    "background-repeat: no-repeat",
  ].join("; ");
  return EditorView.contentAttributes.of({ style });
}

const wrapMargins = new Map<number, Extension>();
/**
 * Soft-wrapped lines break at `column`, where `marginGuides` draws its line, or at the editor's edge
 * when that is nearer. Line padding takes the space past the column, so backgrounds and clicks still
 * reach the edge. A theme, as CodeMirror measures wrapped lines again only when the theme changes.
 */
export function softWrapMargin(column: number): Extension {
  let ext = wrapMargins.get(column);
  if (!ext) {
    // 1px spare: a full row must not wrap early when the column's position rounds down.
    const width = `calc(${LINE_INSET + 1}px + ${column}ch)`;
    ext = EditorView.theme({
      // WebKit counts the lines' padding, measured at the old width, as the least width when the pane shrinks.
      // `--cm-wrap-column` (patches/@codemirror__view.patch): the height estimate of lines not drawn yet.
      "& > .cm-scroller > .cm-content.cm-lineWrapping": { minWidth: "0", "--cm-wrap-column": `${column}` },
      "& > .cm-scroller > .cm-content.cm-lineWrapping > .cm-line": {
        paddingRight: `max(var(--openidea-line-end-inset, calc(16px + var(--cm-corner-inset, 0px))), calc(100% - ${width}))`,
      },
    });
    wrapMargins.set(column, ext);
  }
  return ext;
}

// --- method separators --------------------------------------------------------

/** Lines (0-based) that start a function / method, from the document outline. */
export const setMethodLines = StateEffect.define<number[]>();

/**
 * Whether method separators are enabled; gates the decoration provider so the default-off feature
 * builds no RangeSets.
 */
const methodSeparatorsOn = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

const separatorDeco = Decoration.line({ class: "cm-openidea-methodSeparator" });

const methodLines = StateField.define<number[]>({
  create: () => [],
  update(lines, tr) {
    for (const e of tr.effects)
      if (e.is(setMethodLines)) {
        // A pure outline refresh with unchanged line numbers keeps the old reference (provider does
        // not rebuild). Do not reuse on docChanged: line start offsets moved and the view does not
        // map a compute-provider's cached DecorationSet.
        if (!tr.docChanged && lines.length === e.value.length && lines.every((l, i) => l === e.value[i])) return lines;
        return e.value;
      }
    if (!tr.docChanged || !lines.length) return lines;
    const oldDoc = tr.startState.doc;
    return lines
      .filter((l) => l + 1 <= oldDoc.lines)
      .map((l) => tr.state.doc.lineAt(tr.changes.mapPos(oldDoc.line(l + 1).from, 1)).number - 1);
  },
  provide: (f) =>
    EditorView.decorations.compute([f, methodSeparatorsOn], (state) => {
      if (!state.facet(methodSeparatorsOn)) return Decoration.none;
      const lines = state.field(f);
      if (!lines.length) return Decoration.none;
      const b = new RangeSetBuilder<Decoration>();
      for (const l of [...new Set(lines)].sort((a, c) => a - c))
        if (l > 0 && l + 1 <= state.doc.lines) {
          const line = state.doc.line(l + 1);
          b.add(line.from, line.from, separatorDeco);
        }
      return b.finish();
    }),
});

/** Kept in every editor so outline refreshes can always deliver separators. */
export const methodLinesField = methodLines;

// --- paste --------------------------------------------------------------------

function leadingColumns(text: string, tabSize: number): number {
  let col = 0;
  for (const ch of text) {
    if (ch === " ") col++;
    else if (ch === "\t") col += tabSize - (col % tabSize);
    else break;
  }
  return col;
}

/** Indentation of the nearest non-empty line above `line` (1-based), for pastes onto a blank line in languages without an indent engine. */
function previousLineIndent(state: EditorState, line: number): number | null {
  for (let n = line - 1; n >= 1; n--) {
    const prev = state.doc.line(n);
    if (/\S/.test(prev.text)) return leadingColumns(prev.text, state.tabSize);
  }
  return null;
}

/**
 * 1-based line number whose column-0 position the user explicitly chose by removing
 * leading indentation (or by pressing Enter from such a line). Cleared as soon as the
 * caret leaves the line or the line stops being empty, so clicking onto a pre-existing
 * blank line still inherits the previous line's indent (#4474) while clearing auto-indent
 * before pasting keeps column 0 (#7388).
 */
const explicitZeroIndentLine = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    const sel = tr.state.selection;
    if (sel.ranges.length !== 1 || !sel.main.empty) return null;
    const line = tr.state.doc.lineAt(sel.main.head);
    if (!tr.docChanged) {
      return value !== null && line.number === value && line.text.length === 0 ? value : null;
    }
    if (line.text.length !== 0) return null;

    if (tr.isUserEvent("delete")) {
      let clearedIndent = false;
      let valid = true;
      tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
        if (inserted.length > 0) {
          valid = false;
          return;
        }
        const oldLine = tr.startState.doc.lineAt(fromA);
        if (
          toA <= oldLine.to &&
          oldLine.text.length > 0 &&
          /^[ \t]+$/.test(oldLine.text) &&
          fromB === line.from &&
          toB === line.from
        ) {
          clearedIndent = true;
        } else {
          valid = false;
        }
      });
      return valid && clearedIndent ? line.number : null;
    }

    if (value !== null && tr.isUserEvent("input") && !tr.isUserEvent("input.paste")) {
      const oldSel = tr.startState.selection;
      if (oldSel.ranges.length === 1 && oldSel.main.empty) {
        const oldLine = tr.startState.doc.lineAt(oldSel.main.head);
        if (oldLine.number === value && oldLine.text.length === 0) {
          let onlyNewline = false;
          let valid = true;
          tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            if (fromA === oldLine.from && toA === oldLine.to && inserted.toString() === "\n") {
              onlyNewline = true;
            } else {
              valid = false;
            }
          });
          if (valid && onlyNewline) return line.number;
        }
      }
    }

    return null;
  },
});

/** A YAML line's `- ` markers, its key, and what the key opens: a block scalar's header, or nothing beside it. */
const YAML_KEY =
  /^(?<markers>(?:- +)*)(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?!#)(?:(?!:\s|\s#).)+?)\s*:(?:(?<opens>(?:\s+[&!]\S*)*(?:\s+(?<scalar>[|>][-+\d]{0,2}))?)(?:\s+#.*|\s*)$|\s)/;

/**
 * The column a YAML block was copied from when its first line `first` came without its indentation and
 * holds a script (`run: |`) or starts a list item with more keys. `null` leaves other blocks to the common rule.
 */
function yamlBlockColumn(first: string, rest: string[], tabSize: number, unitCols: number): number | null {
  const { markers = "", opens, scalar } = YAML_KEY.exec(first)?.groups ?? {};
  const columns = rest.map((l) => leadingColumns(l, tabSize));
  const base = Math.min(...columns);
  if (scalar) {
    if (columns[0] === base) return Math.max(0, base - unitCols - markers.length);
    // Below the script: the next item, the next key of the same item, or a key at the dash's column.
    const next = rest[columns.indexOf(base)]!;
    const sibling = !/^\s*(?:-\s|#)/.test(next) && columns[0]! - base <= markers.length;
    return sibling ? Math.max(0, base - markers.length) : base;
  }
  // The next item, below what the first key of this one holds.
  if (markers && opens !== undefined && columns[0]! > base && !/^\s*#/.test(rest[0]!))
    if (/^\s*-(?:\s|$)/.test(rest[columns.indexOf(base)]!)) return base;
  if (!markers || columns[0] !== base || /^\s*(?:-(?:\s|$)|#)/.test(rest[0]!) || /[[{][^\]}]*$/.test(first))
    return null;
  // Under `- key:` a 4-space file counts its step from the dash.
  if (opens !== undefined) return Math.max(0, base - unitCols - (unitCols > markers.length ? 0 : markers.length));
  return Math.max(0, base - markers.length);
}

/** Whether a paste at `pos`, with `above` the nearest line with text, goes into the YAML block scalar there or after it. */
function yamlScalarAt(state: EditorState, pos: number, above: Line): "in" | "after" | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(Math.min(pos, above.to), -1);
  while (node && node.name !== "BlockLiteral") node = node.parent;
  if (!node) return null;
  // More of its text follows.
  if (state.sliceDoc(above.to, node.to).trim()) return "in";
  const line = state.doc.lineAt(pos);
  const column = leadingColumns(state.sliceDoc(line.from, pos), state.tabSize);
  const header = state.doc.lineAt(node.from).text;
  // The text of `- |` is deeper than the dash, that of `- key: |` deeper than the key.
  const markers = YAML_KEY.exec(header.trimStart())?.groups?.markers?.length ?? 0;
  return column && column <= leadingColumns(header, state.tabSize) + markers ? "after" : "in";
}

/** Reformat on paste › Indent Block: re-indents a pasted block to the caret's indentation. */
export function indentPastedText(
  text: string,
  targetCol: number,
  unit: string,
  tabSize: number,
  unitCols = tabSize,
  yaml = false,
): string {
  const lines = text.split("\n");
  if (lines.length < 2) return text;
  const rest = lines.slice(1).filter((l) => l.trim());
  if (!rest.length) return text;
  // A first line copied with its indentation defines the block's base; one copied from
  // mid-line does not, so the following lines do.
  const firstIndented = /^[ \t]/.test(lines[0]!);
  let base = Math.min(...(firstIndented ? [lines[0]!, ...rest] : rest).map((l) => leadingColumns(l, tabSize)));
  // A block opener copied from mid-line ("if x:", "fn f() {") sat one level above its body.
  const column = yaml && !firstIndented ? yamlBlockColumn(lines[0]!, rest, tabSize, unitCols) : null;
  if (column !== null) base = column;
  else if (!firstIndented && base > 0 && /[:{([]\s*$/.test(lines[0]!)) base = Math.max(0, base - unitCols);
  const delta = targetCol - base;
  const pad = (n: number) =>
    unit === "\t" ? "\t".repeat(Math.floor(n / tabSize)) + " ".repeat(n % tabSize) : " ".repeat(n);
  return lines
    .map((l, i) => {
      if (i === 0) return l.trimStart();
      if (!l.trim()) return "";
      return pad(Math.max(0, leadingColumns(l, tabSize) + delta)) + l.trimStart();
    })
    .join("\n");
}

/**
 * Reformat on paste. `indentBlock` shifts the pasted block to the paste
 * column; `indentEachLine` (IDEA's default) then gives each pasted line the
 * language's indentation, where the language can compute one. A paste
 * after nothing but whitespace starts at the line's proper indentation.
 * In YAML a paste inside an empty key stays inside it, one after a script
 * (`run: |`) stays out of it, and a pasted script keeps its own layout.
 * In indentation-based languages (Python, GDScript) a block keeps the column
 * it is pasted at and its own structure, in both modes; after a line that
 * opens a block it becomes that block's body.
 */
export function pasteReindentFilter(mode: "indentBlock" | "indentEachLine", languageId?: string): Extension {
  const blocksByIndent = indentationBased(languageId);
  return [
    explicitZeroIndentLine,
    EditorState.transactionFilter.of((tr: Transaction) => {
      if (!tr.isUserEvent("input.paste") || !tr.docChanged || tr.annotation(indentedPaste)) return tr;
      const start = tr.startState;
      const changes: Array<{ from: number; to: number; text: string }> = [];
      tr.changes.iterChanges((from, to, _fb, _tb, inserted) => changes.push({ from, to, text: inserted.toString() }));
      if (changes.length !== 1) return tr;
      let { from } = changes[0]!;
      const { to, text } = changes[0]!;
      if (!text.trim()) return tr;
      // The indentation inside a Go raw string is part of its value.
      const strings = languageId === "go" ? linesInRawStrings(start.sliceDoc(0, from), text) : [];
      if (strings[0]) return tr;
      const line = start.doc.lineAt(from);
      const before = start.doc.sliceString(line.from, from);
      const atIndent = /^\s*$/.test(before);
      const tabSize = start.tabSize;
      const unitCols = getIndentUnit(start) || tabSize;
      const useTabs = start.facet(indentUnit)[0] === "\t";
      let above = line;
      while (above.number > 1 && !above.text.trim()) above = start.doc.line(above.number - 1);
      const isYaml = start.facet(language)?.name === "yaml";
      // A language without a CodeMirror mode gets its indentation from
      // `fallbackIndent`, which guesses from the previous line — for a pasted
      // block that guess cannot know where the block's structure ends, so the
      // paste column is kept and the block is not re-indented line by line.
      const modelessIndent = start.languageDataAt<boolean>("indentFromFallback", from).some(Boolean);
      // The body of a block that has none yet is certain: it goes one level in.
      const emptyBlock = blocksByIndent && above !== line && /:\s*(?:#.*)?$/.test(above.text);
      const keepColumn = (modelessIndent || blocksByIndent) && !emptyBlock;
      const scalar = isYaml ? yamlScalarAt(start, from, above) : null;
      const yaml = isYaml && scalar !== "in";
      let targetCol = leadingColumns(atIndent ? before : line.text, tabSize);
      let prefix = "";
      if (atIndent && !keepColumn) {
        let proper = getIndentation(start, line.from);
        if (emptyBlock && !proper) proper = leadingColumns(above.text, tabSize) + unitCols;
        // With a comment after the key the language can't tell its children's column.
        const parent = yaml && above !== line && /:\s*$/.test(above.text) && YAML_KEY.exec(above.text.trimStart());
        const parentCol = parent ? leadingColumns(above.text, tabSize) + (parent.groups?.markers?.length ?? 0) : null;
        // Items may stand at the key's own column.
        const inside =
          parentCol !== null && targetCol > parentCol && (proper ?? 0) <= parentCol && !/^\s*-\s/.test(text);
        if (inside || scalar === "after") proper = targetCol;
        const clearedZero = start.field(explicitZeroIndentLine, false) === line.number;
        if (!targetCol && !proper && !clearedZero) {
          const above = previousLineIndent(start, line.number);
          if (above) proper = above;
        }
        if (proper !== null && proper !== targetCol && !(targetCol > 0 && proper === 0 && isYaml)) {
          targetCol = proper;
          prefix = indentString(start, proper);
          from = line.from;
        }
      }
      const indented = indentPastedText(text, targetCol, useTabs ? "\t" : " ", tabSize, unitCols, yaml);
      const copied = strings.includes(true) ? text.split("\n") : null;
      const block = copied
        ? indented
            .split("\n")
            .map((l, i) => (strings[i] ? copied[i] : l))
            .join("\n")
        : indented;
      const out = prefix + (prefix ? block.trimStart() : block);
      const formatted = start.changes({ from, to, insert: out });
      const first: TransactionSpec = {
        changes: formatted,
        // Keep line-wise paste carets on their original text after reformatting.
        selection: tr.newSelection.map(tr.changes.invertedDesc, 1).map(formatted, 1),
        userEvent: "input.paste",
        scrollIntoView: true,
      };
      // The language would pull a script's lines out of it.
      const script = yaml && /\n/.test(text.trim()) && YAML_KEY.exec(text.split("\n", 1)[0]!)?.groups?.scalar;
      if (mode !== "indentEachLine" || modelessIndent || blocksByIndent || script)
        return out === text && from === changes[0]!.from ? tr : first;
      // Lines whose start lies in the pasted text, plus the paste line when it was pasted at its indentation.
      const pasted = start.update({ ...first, filter: false }).state;
      const end = from + out.length;
      const firstLine = pasted.doc.lineAt(from);
      const lineStart = atIndent ? firstLine.from : firstLine.to + 1;
      const lastLine = pasted.doc.lineAt(end);
      const lineEnd = lastLine.from === end && end > from ? end - 1 : end;
      if (lineStart > lineEnd) return first;
      const reindent = indentRange(pasted, lineStart, lineEnd);
      if (reindent.empty) return first;
      return [first, { changes: reindent, selection: pasted.selection.map(reindent, 1), sequential: true }];
    }),
  ];
}

// --- rich-text copy -----------------------------------------------------------

// Rich-text paste targets may discard the pre wrapper, so encode line breaks explicitly.
const clipboardHtmlText = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r\n?|\n/g, "<br>");

/**
 * Calls `emit` with each piece of `[from, to)` and the inline style of its syntax colour ("" when it
 * has the editor's own), in order. Returns the inline style of the element around the pieces.
 */
export function eachColoredText(
  view: EditorView,
  from: number,
  to: number,
  emit: (text: string, style: string) => void,
): string {
  const state = view.state;
  const styleOf = new Map<string, string>();
  const probe = document.createElement("span");
  view.contentDOM.appendChild(probe);
  // Bold = heavier than the editor's main weight (Typography Settings).
  const regular = Number(getComputedStyle(view.contentDOM).fontWeight) || 400;
  const resolve = (cls: string) => {
    let s = styleOf.get(cls);
    if (s === undefined) {
      probe.className = cls;
      const cs = getComputedStyle(probe);
      s = `color:${cs.color};${cs.fontStyle !== "normal" ? `font-style:${cs.fontStyle};` : ""}${Number(cs.fontWeight) > regular ? "font-weight:bold;" : ""}`;
      styleOf.set(cls, s);
    }
    return s;
  };
  let bg = "";
  const emitTree = (a: number, b: number) => {
    let pos = a;
    highlightTree(
      syntaxTree(state),
      openideaHighlightStyle,
      (start, end, cls) => {
        const s = Math.max(start, pos);
        const e = Math.min(end, b);
        if (e <= s) return;
        if (s > pos) emit(state.sliceDoc(pos, s), "");
        emit(state.sliceDoc(s, e), resolve(cls));
        pos = e;
      },
      a,
      b,
    );
    if (pos < b) emit(state.sliceDoc(pos, b), "");
  };
  try {
    // As in the editor, the backend's highlights (Elixir, Kotlin…) win over the tree's.
    let at = from;
    state.field(syntaxHighlightField, false)?.between(from, to, (start, end, mark) => {
      const s = Math.max(start, at);
      const e = Math.min(end, to);
      if (e <= s) return;
      if (s > at) emitTree(at, s);
      emit(state.sliceDoc(s, e), resolve(mark.spec.class as string));
      at = e;
    });
    if (at < to) emitTree(at, to);
    // Appearance › Glass makes the editor itself transparent.
    probe.className = "";
    probe.style.backgroundColor = "var(--bg-editor, var(--bg-island, var(--bg-app)))";
    bg = getComputedStyle(probe).backgroundColor;
  } finally {
    probe.remove();
  }
  const cs = getComputedStyle(view.contentDOM);
  return `font-family:${cs.fontFamily.replace(/"/g, "'")};font-size:${cs.fontSize};color:${cs.color};background:${bg}`;
}

/** HTML of `[from, to)` with the editor's syntax colours inlined (Copy as rich text). */
export function richTextHtml(view: EditorView, from: number, to: number): string {
  let html = "";
  const style = eachColoredText(view, from, to, (text, color) => {
    const escaped = clipboardHtmlText(text);
    html += color ? `<span style="${color}">${escaped}</span>` : escaped;
  });
  return `<pre style="${style}">${html}</pre>`;
}

/** The format Copy as Plain Text / Copy as Rich Text forces on the copy in progress. */
let forcedCopyFormat: "plain" | "rich" | null = null;

/** Edit › Copy as Plain Text / Copy as Rich Text: one copy in `format`, whatever Rich-Text Copy is set to. */
export function copyAs(view: EditorView, format: "plain" | "rich"): void {
  forcedCopyFormat = format;
  try {
    view.focus();
    document.execCommand("copy");
  } finally {
    forcedCopyFormat = null;
  }
}

const richCopy = (byDefault: boolean) =>
  EditorView.domEventHandlers({
    copy(e, view) {
      if ((forcedCopyFormat ?? (byDefault ? "rich" : "plain")) === "plain") return false;
      const sel = view.state.selection;
      if (sel.ranges.length !== 1 || sel.main.empty || !e.clipboardData) return false;
      const { from, to } = sel.main;
      const text = view.state.sliceDoc(from, to);
      if (filterCopiedText(view.state, text) !== text) return false;
      try {
        const html = richTextHtml(view, from, to);
        e.clipboardData.clearData();
        e.clipboardData.setData("text/plain", view.state.sliceDoc(from, to));
        e.clipboardData.setData("text/html", html);
        e.preventDefault();
        return true;
      } catch {
        return false;
      }
    },
  });
const richCopyByDefault = richCopy(true);
const plainCopyByDefault = richCopy(false);

export function richTextCopyExtension(byDefault: boolean): Extension {
  return byDefault ? richCopyByDefault : plainCopyByDefault;
}

// --- caret / scrolling / mouse ----------------------------------------------

const SHARED_FONT_ZOOM_KEY = "openidea.editorFontZoom";
const clampFontZoom = (zoom: number) => Math.max(-6, Math.min(36, zoom));

/**
 * Font zoom new editors start from, also after a restart. ⌘/Ctrl+wheel keeps every open editor
 * on the same value (#2480), so editors opened afterwards match the others.
 */
let sharedFontZoom = clampFontZoom(Number(localStorage.getItem(SHARED_FONT_ZOOM_KEY)) || 0);
let sharedFontZoomVersion = 0;
const sharedFontZoomListeners = new Set<(zoom: number, reset: boolean) => void>();

export function getSharedFontZoom(): number {
  return sharedFontZoom;
}

export function subscribeSharedFontZoom(listener: (zoom: number, reset: boolean) => void): () => void {
  sharedFontZoomListeners.add(listener);
  return () => void sharedFontZoomListeners.delete(listener);
}

function storeSharedFontZoom(zoom: number): void {
  sharedFontZoom = zoom;
  sharedFontZoomVersion++;
  if (zoom) localStorage.setItem(SHARED_FONT_ZOOM_KEY, String(zoom));
  else localStorage.removeItem(SHARED_FONT_ZOOM_KEY);
}

/** Changes whenever all editors are zoomed: a tab hidden meanwhile takes the zoom when it is shown (`showSharedFontZoom`). */
export const fontZoomVersion = (): number => sharedFontZoomVersion;

/** Gives `view`, hidden since `version`, the zoom all editors were set to meanwhile. */
export function showSharedFontZoom(view: EditorView, version: number): void {
  if (version === sharedFontZoomVersion || view.state.field(fontZoom, false) === undefined) return;
  if (view.state.field(fontZoom) !== sharedFontZoom) view.dispatch({ effects: setFontZoom.of(sharedFontZoom) });
}

/** Updates the shared font zoom (for `wheelZoomScope === "all"`) across all open editors and listeners. */
export function setSharedFontZoom(value: number): void {
  const next = clampFontZoom(value);
  const changed = next !== sharedFontZoom;
  storeSharedFontZoom(next);
  for (const ed of useEditorRegistry.getState().editors) {
    if (ed.view.state.field(fontZoom, false) === undefined) continue;
    if (ed.view.state.field(fontZoom) !== next) ed.view.dispatch({ effects: setFontZoom.of(next) });
  }
  if (changed) for (const listener of sharedFontZoomListeners) listener(next, false);
}

const fontZoomListeners = new WeakMap<EditorView, (zoom: number | null) => void>();
let activeFontZoomListener: ((zoom: number | null) => void) | undefined;

export function observeEditorFontZoom(view: EditorView, listener: (zoom: number | null) => void) {
  fontZoomListeners.set(view, listener);
  return () => {
    fontZoomListeners.delete(view);
    if (activeFontZoomListener === listener) activeFontZoomListener = undefined;
  };
}

/** Font zoom of one editor (⌘ + wheel), in px relative to the configured size. */
export const setFontZoom = StateEffect.define<number>();
export const fontZoom = StateField.define<number>({
  create: () => sharedFontZoom,
  update: (v, tr) => tr.effects.reduce((acc, e) => (e.is(setFontZoom) ? e.value : acc), v),
  // Highest precedence: its style comes after the configured font size, which it scales.
  provide: (f) =>
    Prec.highest(
      EditorView.editorAttributes.compute([f], (s) => {
        const z = s.field(f);
        const attrs: Record<string, string> = {};
        if (z) {
          const prefs = editorPrefs();
          const editor = useProject.getState().settings?.editor;
          const configuredSize = editor?.fontSize || 13;
          const baseLine = editor?.lineHeight || 22;
          // A line-height multiplier follows the font size; the pixel setting keeps IDEA's 1.6 step.
          const lineStep = prefs.lineSpacing > 0 ? Math.round((baseLine / configuredSize) * 100) / 100 : 1.6;
          attrs.style = `--openidea-editor-font-size: calc(var(--openidea-presentation-size, var(--openidea-editor-base-size, var(--fs-code))) + ${z}px); --openidea-editor-line-height: calc(var(--openidea-presentation-line, var(--openidea-editor-base-line, var(--lh-code))) + ${Math.round(z * lineStep * 100) / 100}px)`;
        }
        return attrs;
      }),
    ),
});

/** Steps an editor's font zoom by `delta` px, kept within -6..36. */
export function stepFontZoom(view: EditorView, delta: number): void {
  const z = view.state.field(fontZoom, false);
  if (z === undefined) return;
  const next = clampFontZoom(z + delta);
  if (next !== z) view.dispatch({ effects: setFontZoom.of(next) });
}

/**
 * Steps the font zoom of every open editor to the same value, so ⌘/Ctrl+wheel
 * resizes all editor areas together (#2480) instead of only the focused one.
 */
export function stepAllEditorsFontZoom(origin: EditorView, delta: number): void {
  const current = origin.state.field(fontZoom, false);
  if (current === undefined) return;
  const next = clampFontZoom(current + delta);
  if (next === current) return;
  setSharedFontZoom(next);
}

/** Sets the font zoom of every open editor, and the value new editors start from. */
function setEveryEditorFontZoom(zoom: number): void {
  setSharedFontZoom(zoom);
}

/** Resets one editor's font zoom to 0. */
export function resetEditorFontZoom(view: EditorView): void {
  if (view.state.field(fontZoom, false)) view.dispatch({ effects: setFontZoom.of(0) });
  const listener = fontZoomListeners.get(view);
  if (listener && activeFontZoomListener === listener) {
    activeFontZoomListener = undefined;
    listener(null);
  }
}

/** Resets every open editor's font zoom, and the value new editors start from. */
export function resetAllEditorsFontZoom(): void {
  storeSharedFontZoom(0);
  for (const ed of useEditorRegistry.getState().editors) resetEditorFontZoom(ed.view);
  for (const listener of sharedFontZoomListeners) listener(0, true);
}

/** Dismisses whichever editor's font zoom indicator is currently visible. */
export function dismissActiveEditorFontZoom(): void {
  activeFontZoomListener?.(null);
  activeFontZoomListener = undefined;
}

/** Steps font zoom according to `editor.general.wheelZoomScope` (`active` editor by default, or `all` editors). */
export function stepConfiguredEditorsFontZoom(
  origin: EditorView,
  delta: number,
  options?: { notify?: boolean },
): boolean {
  const before = origin.state.field(fontZoom, false);
  if (editorPrefs().general.wheelZoomScope === "all") stepAllEditorsFontZoom(origin, delta);
  else stepFontZoom(origin, delta);
  const after = origin.state.field(fontZoom, false);
  if (options?.notify === false) {
    dismissActiveEditorFontZoom();
  } else {
    showFontZoom(origin, before);
  }
  return after !== undefined && after !== before;
}

/**
 * Increase / Decrease Font Size in All Editors: sets every open editor, whatever `wheelZoomScope`
 * says, to `origin`'s zoom stepped by `delta`, or to the zoom new editors start with stepped by
 * `delta` when `origin` has none.
 */
export function stepEveryEditorFontZoom(origin: EditorView | null, delta: number): void {
  const before = origin?.state.field(fontZoom, false);
  const next = clampFontZoom((before ?? sharedFontZoom) + delta);
  // A notebook cell is not in the registry.
  if (before !== undefined && before !== next) origin!.dispatch({ effects: setFontZoom.of(next) });
  setEveryEditorFontZoom(next);
  if (origin && before !== undefined && fontZoomListeners.has(origin)) showFontZoom(origin, before);
  else {
    activeFontZoomListener?.(null);
    activeFontZoomListener = undefined;
  }
}

/** Shows `origin`'s zoom in its indicator after a step from `before`, hiding the one shown elsewhere. */
function showFontZoom(origin: EditorView, before: number | undefined): void {
  const zoom = origin.state.field(fontZoom, false);
  const listener = fontZoomListeners.get(origin);
  if (zoom === undefined || zoom === before || !listener) return;
  if (activeFontZoomListener !== listener) activeFontZoomListener?.(null);
  activeFontZoomListener = listener;
  listener(zoom);
}

/** Resets font zoom according to `editor.general.wheelZoomScope` (`active` editor by default, or `all` editors). */
export function resetConfiguredEditorsFontZoom(origin: EditorView): void {
  if (editorPrefs().general.wheelZoomScope === "all") resetAllEditorsFontZoom();
  else resetEditorFontZoom(origin);
}

/** Exported for tests: the ⌘/Ctrl+wheel handler of the prefs compartment. */
export const wheelZoom = EditorView.domEventHandlers({
  wheel(e, view) {
    const step = wheelZoomStep(e);
    if (step === null) return false;
    e.preventDefault();
    if (step) stepConfiguredEditorsFontZoom(view, step);
    return true;
  },
});

const noTextDrag = EditorView.domEventHandlers({
  dragstart(e, view) {
    if (!view.contentDOM.contains(e.target as Node)) return false;
    e.preventDefault();
    return true;
  },
});

/** "Prefer scrolling editor canvas to keep caret line centered". */
const centerCaret = EditorState.transactionExtender.of((tr) => {
  if (!tr.selection || tr.docChanged || tr.isUserEvent("select.pointer") || !tr.isUserEvent("select")) return null;
  return { effects: EditorView.scrollIntoView(tr.newSelection.main.head, { y: "center" }) };
});

// --- smart keys ----------------------------------------------------------------

const OPENERS: Record<string, true> = { "(": true, "[": true, "{": true, '"': true, "'": true, "`": true };

/** Typing a bracket / quote over a selection replaces it instead of wrapping it. */
const noSurround = EditorView.inputHandler.of((view, from, to, text) => {
  if (!OPENERS[text] || from === to || view.state.selection.ranges.length !== 1) return false;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: EditorSelection.cursor(from + 1),
    userEvent: "input.type",
  });
  return true;
});

/**
 * Typing `<` over a selection wraps it in `<>` in any language, as IDEA does. `closeBrackets()`
 * can't: with `<` in its bracket list it would also pair the `<` of a comparison. A selected
 * operator (`>=`, `!=`) is replaced instead, except in a string or comment.
 */
const surroundWithAngles = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (text !== "<" || state.readOnly || view.composing || from !== main.from || to !== main.to) return false;
  if (ranges.some((r) => r.empty)) return false;
  const operator = (r: SelectionRange) =>
    /^[<>=!]{1,3}$/.test(state.sliceDoc(r.from, r.to)) && !lineLiteralAt(state, r.from);
  if (ranges.some(operator)) return false;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: [
        { from: r.from, insert: "<" },
        { from: r.to, insert: ">" },
      ],
      range: EditorSelection.range(r.anchor + 1, r.head + 1),
    })),
    { scrollIntoView: true, userEvent: "input.type" },
  );
  return true;
});

/**
 * Languages whose parser builds `@lezer/html`, `@lezer/xml`, or JSX / TSX
 * tag trees, where simultaneous `<tag></tag>` editing, splitting or joining a
 * tag's attributes and collapsing or expanding an empty tag work from the syntax
 * tree without a language server.
 * Angular and Thymeleaf templates carry the `html` backend id; token-based
 * modes (`erb`, `blade`) have no syntax tree and stay out.
 */
const MARKUP_LANGUAGES = new Set([
  "html",
  "xml",
  "axaml",
  "uxml",
  "vue",
  "svelte",
  "jsp",
  "gsp",
  "django-html",
  "jinja-html",
  "gohtml",
  "twig",
  "freemarker",
  "php",
  "astro",
  "razor",
  "typescriptreact",
  "javascriptreact",
]);

/** Languages that are XML documents; HTML has no CDATA sections. */
const XML_LANGUAGES = new Set(["xml", "axaml", "uxml"]);

/** Editor settings values after applying this editor's optional local overrides. */
export function effectiveAppearance(
  prefs: EditorExtras,
  showWhitespace: boolean | undefined,
  override?: LocalAppearanceOverride | null,
): EffectiveAppearance {
  return {
    lineNumbers: override?.lineNumbers ?? shownLineNumbers(prefs.appearance).lineNumbers,
    whitespaces: override?.whitespaces ?? !!showWhitespace,
    gutterIcons: override?.gutterIcons ?? prefs.showGutterIcons,
    indentGuides: override?.indentGuides ?? prefs.appearance.indentGuides,
  };
}

export interface PrefsOptions {
  prefs: EditorExtras;
  path: string;
  /** Rendered doc comments toggled for the file, overriding `appearance.renderDocComments`. */
  renderedDocsOverride?: boolean | null;
  /** Decoration switches toggled on this editor only; unset keys follow the global settings. */
  appearanceOverride?: LocalAppearanceOverride | null;
  showWhitespace: boolean | undefined;
  /** Hard wrap column for this file's language. */
  hardWrapAt: number;
  readOnly: boolean;
  /** Distraction Free Mode: no right margin / visual guides beside the centred column. */
  distractionFree?: boolean;
  /** Language id of the document (per-language smart-key behaviour). */
  language?: string;
  /** Code Style › Comment Code of the document's language. */
  commentStyle?: LineCommentStyle;
}

function caretOnScreen(view: EditorView, pos: number): boolean {
  const c = view.coordsAtPos(pos);
  if (!c) return false;
  const r = view.scrollDOM.getBoundingClientRect();
  return c.top >= r.top && c.bottom <= r.bottom;
}

/** Movement in px that turns an editor press into a drag rather than a click. */
export const POINTER_DRAG_SLOP = 4;

/** The caret position transitions the glide adds; nothing else on a caret is ours to cancel. */
const CARET_MOVE_PROPERTIES = new Set(["left", "top", "width", "height"]);

/**
 * Use smooth caret movement. The cursor layer reuses its caret elements, so a
 * CSS transition on their position animates a move (matching VS Code's
 * `cursorSmoothCaretAnimation: "on"`). Navigation, clicks, typing and edits
 * glide smoothly while the caret stays on screen; a changed number of carets,
 * scrolling, off-screen jumps, layout-only shifts and pointer drags put the
 * caret in place at once (a drag moves the selection end on every mousemove,
 * so a transition would leave it trailing).
 */
const caretGlide = ViewPlugin.fromClass(
  class {
    on = false;
    private measureId = 0;
    private readonly win: Window;
    /** The pointer is down over the editor, and how far it moved since it went down. */
    private pointerDown = false;
    private pointerDragged = false;
    private pointerOrigin = { x: 0, y: 0 };
    constructor(readonly view: EditorView) {
      this.win = view.dom.ownerDocument.defaultView ?? window;
      // Capture on the window: this plugin is built before CodeMirror's mouse selection and the
      // gutter's drag, so the movement is already known when their `select.pointer` updates arrive.
      view.dom.addEventListener("mousedown", this.onMouseDown, true);
      this.win.addEventListener("mousemove", this.onMouseMove, true);
      this.win.addEventListener("mouseup", this.onMouseUp, true);
      this.win.addEventListener("blur", this.onMouseUp);
    }
    onMouseDown = (e: MouseEvent) => {
      this.pointerDown = true;
      this.pointerDragged = false;
      this.pointerOrigin = { x: e.clientX, y: e.clientY };
    };
    onMouseMove = (e: MouseEvent) => {
      if (!this.pointerDown) return;
      if (Math.hypot(e.clientX - this.pointerOrigin.x, e.clientY - this.pointerOrigin.y) > POINTER_DRAG_SLOP)
        this.pointerDragged = true;
    };
    onMouseUp = () => {
      this.pointerDown = false;
      this.pointerDragged = false;
    };
    destroy() {
      // The cursor layer outlives the plugin (e.g. when the setting is reconfigured).
      this.measureId++;
      this.cancelMoves();
      this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer")?.classList.remove("cm-openidea-caretGlide");
      this.view.dom.removeEventListener("mousedown", this.onMouseDown, true);
      this.win.removeEventListener("mousemove", this.onMouseMove, true);
      this.win.removeEventListener("mouseup", this.onMouseUp, true);
      this.win.removeEventListener("blur", this.onMouseUp);
    }
    update(u: ViewUpdate) {
      if (!u.selectionSet) {
        if (u.docChanged || u.geometryChanged) {
          this.measureId++;
          this.set(false);
        }
        return;
      }
      const from = u.startState.selection;
      const to = u.state.selection;
      const dragging =
        this.pointerDown && this.pointerDragged && u.transactions.some((tr) => tr.isUserEvent("select.pointer"));
      if (from.ranges.length !== to.ranges.length || dragging) {
        // A drag can start before the click's measure runs; its write must not turn the
        // transition back on after the caret has moved (#5928).
        this.measureId++;
        this.set(false);
        return;
      }
      // Enable glide synchronously before requestMeasure so drawSelection's LayerView.draw can
      // never move the caret ahead of us if its measureReq was already queued earlier in the frame.
      this.set(true);
      const measureId = ++this.measureId;
      const fromPos = u.changes.mapPos(from.main.head, -1);
      const scrollTop = u.view.scrollDOM.scrollTop;
      const scrollLeft = u.view.scrollDOM.scrollLeft;
      // Cancel the glide if the editor scrolled or either endpoint is off screen.
      u.view.requestMeasure({
        key: this,
        read: (view) =>
          view.scrollDOM.scrollTop === scrollTop &&
          view.scrollDOM.scrollLeft === scrollLeft &&
          caretOnScreen(view, fromPos) &&
          caretOnScreen(view, to.main.head),
        write: (on) => {
          if (measureId === this.measureId && !on) this.set(false);
        },
      });
    }
    /**
     * WebKit keeps a caret's CSS transition running after the class that declares it is
     * removed, so a drag that starts mid-move would keep the caret travelling to the
     * click. Cancelling the running animations lands it at once (#5928).
     */
    private cancelMoves() {
      const layer = this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer");
      if (!layer) return;
      for (const caret of layer.querySelectorAll(".cm-cursor"))
        for (const animation of caret.getAnimations?.() ?? []) {
          const property = (animation as CSSTransition).transitionProperty;
          if (property && CARET_MOVE_PROPERTIES.has(property)) animation.cancel();
        }
    }
    set(on: boolean) {
      if (on === this.on) return;
      this.on = on;
      if (!on) this.cancelMoves();
      const layer = this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer");
      if (!layer) return;
      layer.classList.toggle("cm-openidea-caretGlide", on);
      if (on) {
        // Commit the transition rule at each caret's current position before drawSelection writes
        // the new coordinates, so engines like WebKit animate the first move after a drag or scroll.
        for (const caret of layer.querySelectorAll(".cm-cursor")) {
          const style = this.win.getComputedStyle(caret);
          void style.left;
          void style.top;
        }
      }
    }
  },
);

/** How long after the last scroll event the caret blinks again. */
export const CARET_BLINK_RESUME_MS = 150;

/**
 * The caret does not blink while the editor scrolls. Its blink is a CSS animation on the cursor
 * layer, and a running animation has the browser recalculate styles on every frame. On the
 * frames that also draw the lines a scroll brings into view, that cost pushed the frame past
 * its refresh interval (a 20k-line file wheel-scrolled lost 5.6% of its frames, 0.9% without
 * the blink). The caret shows solid while scrolling and blinks again shortly after.
 */
const caretBlinkPause = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    }
    onScroll = () => {
      this.view.dom.classList.add("cm-openidea-scrolling");
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.view.dom.classList.remove("cm-openidea-scrolling"), CARET_BLINK_RESUME_MS);
    };
    destroy() {
      clearTimeout(this.timer);
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      this.view.dom.classList.remove("cm-openidea-scrolling");
    }
  },
);

/**
 * Restarts VS Code–style smooth caret blink animations (`smooth` / `phase` / `expand`) on every
 * selection change by alternating a class on the cursor layer, matching CodeMirror's `cm-blink` /
 * `cm-blink2` reset so the caret stays solid while typing or moving.
 */
const caretBlinkRestart = ViewPlugin.fromClass(
  class {
    private alt = false;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      if (!u.transactions.some((tr) => tr.selection)) return;
      this.alt = !this.alt;
      this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer")?.classList.toggle("cm-openidea-blinkAlt", this.alt);
    }
    destroy() {
      this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer")?.classList.remove("cm-openidea-blinkAlt");
    }
  },
);

type CaretBlinkStyle = "smooth" | "phase" | "expand";

function caretBlinkStyleOf(style: string | undefined): CaretBlinkStyle {
  return style === "phase" || style === "expand" ? style : "smooth";
}

export function caretExtension(prefs: EditorExtras): Extension {
  const a = prefs.appearance;
  const period = Math.max(100, Math.min(5000, a.caretBlinkPeriod));
  const smoothBlink = a.caretBlinking && a.smoothCaretBlinking;
  const classes = [
    a.blockCaret && "cm-openidea-blockCaret",
    a.smoothCaretBlinking && "cm-openidea-smoothCaretBlink",
    smoothBlink && `cm-openidea-caretBlink-${caretBlinkStyleOf(a.caretBlinkStyle)}`,
    a.smoothCaretMovement && `cm-openidea-caretMotion-${a.caretMovementStyle === "gliding" ? "gliding" : "snappy"}`,
  ].filter(Boolean);
  const attrs: Record<string, string> = {};
  if (classes.length) attrs.class = classes.join(" ");
  if (smoothBlink) attrs.style = `--openidea-caret-blink-period: ${period}ms`;
  return [
    // Before drawSelection: its measure request must run before the cursor layer redraws.
    a.smoothCaretMovement ? caretGlide : [],
    a.caretBlinking ? caretBlinkPause : [],
    smoothBlink ? caretBlinkRestart : [],
    drawSelection({ cursorBlinkRate: a.caretBlinking ? period * 2 : 0 }),
    selectionMarks,
    seamlessSelection(),
    attrs.class || attrs.style ? EditorView.editorAttributes.of(attrs) : [],
  ];
}

/** Template literals and raw strings open with a backtick. */
const BACKTICK_LANGS = new Set([
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "vue",
  "svelte",
  "astro",
  "go",
]);
const PYTHON_PREFIXES = ["f", "r", "u", "b", "fr", "rf", "br", "rb"].flatMap((p) =>
  p.length === 1 ? [p, p.toUpperCase()] : [p, p.toUpperCase(), p[0]!.toUpperCase() + p[1], p[0] + p[1]!.toUpperCase()],
);

/** The quotes that pair in `language`, and the string prefixes that may come before them. */
function languageQuotes(language: string | undefined): { quotes: string[]; prefixes?: string[] } {
  if (language === "python") return { quotes: ["'", '"', "'''", '"""'], prefixes: PYTHON_PREFIXES };
  if (language === "r") return { quotes: ["'", '"'], prefixes: ["r", "R"] };
  const quotes = BACKTICK_LANGS.has(language ?? "") ? ["'", '"', "`"] : ["'", '"'];
  // A definition's `[editing]` pairs (plugin languages): triple quotes and string prefixes.
  const editing = language ? languageInfo(language)?.editing : undefined;
  if (!editing?.pairs?.length && !editing?.stringPrefixes?.length) return { quotes };
  const extra = (editing.pairs ?? []).filter((q) => !quotes.includes(q));
  const prefixes = editing.stringPrefixes?.length ? editing.stringPrefixes : undefined;
  return { quotes: [...quotes, ...extra], prefixes };
}

/**
 * The pairing of `prefsExtension` (Smart Keys brackets and quotes with their input handlers),
 * shared with notebook code cells, which do not get the full prefs extension.
 */
export function pairingExtension(o: {
  prefs: EditorExtras;
  language: string | undefined;
  readOnly: boolean;
}): Extension[] {
  const k = o.prefs.smartKeys;
  const out: Extension[] = [];
  // Pairing: closeBrackets() reads the brackets list from language data; ours comes first.
  const quotes = k.pairQuotes ? languageQuotes(o.language) : null;
  const brackets = [...(k.pairBrackets ? ["(", "[", "{"] : []), ...(quotes?.quotes ?? [])];
  const pairing = { brackets, ...(quotes?.prefixes ? { stringPrefixes: quotes.prefixes } : {}) };
  out.push(Prec.highest(EditorState.languageData.of(() => [{ closeBrackets: pairing }])));
  // `<` pairs where the syntax says a generic type list starts, as in IDEA — no separate option.
  if (k.pairBrackets && !o.readOnly) out.push(smartAngleBrackets(o.language));
  // Before the pairing of `${`, which would keep the quotes.
  if (k.templateStringOnBrace && !o.readOnly)
    out.push(Prec.highest(templateStringOnBrace(o.language ?? "", k.pairBrackets)));
  if (k.pairBrackets && !o.readOnly) out.push(Prec.highest(templateBrace(o.language ?? "")));
  if (k.pairBrackets && !o.readOnly) out.push(Prec.highest(placeholderBrace(o.language ?? "")));
  if (k.rubyInterpolationOnHash && !o.readOnly && o.language === "ruby") out.push(Prec.highest(rubyInterpolation));
  // Ahead of the handlers that wrap or replace the selection.
  if (!o.readOnly && (k.pairQuotes || k.surroundSelection))
    out.push(Prec.highest(replaceQuotes({ quote: k.pairQuotes, text: k.surroundSelection })));
  if (!k.surroundSelection) out.push(Prec.highest(noSurround));
  else if (!o.readOnly) out.push(surroundWithAngles);
  // Before the closing quote handler, which would step over the pair's second quote.
  if (k.pairQuotes && !o.readOnly) out.push(attributeQuotes(o.language));
  if (k.pairQuotes) out.push(Prec.highest(skipClosingQuote));
  if (k.pairQuotes && !o.readOnly && o.language)
    out.push(Prec.highest(tripleQuotePairs(languageInfo(o.language)?.editing?.pairs ?? [])));
  if (k.pairQuotes && !o.readOnly && o.language === "rust") out.push(Prec.highest(rustLifetimeQuote));
  if (!o.readOnly && k.insertPythonSelf && o.language === "python") out.push(pythonSelf);
  if (k.pairBrackets && !o.readOnly) out.push(Prec.highest(skipClosingBracket), imeBrackets);
  return out;
}

export function prefsExtension(o: PrefsOptions): Extension[] {
  const { prefs } = o;
  const g = prefs.general;
  const k = prefs.smartKeys;
  const appearance = effectiveAppearance(prefs, o.showWhitespace, o.appearanceOverride);
  const out: Extension[] = [
    codeLensPositions.of({
      usages: prefs.inlay.codeVisionUsagesPosition,
      inheritors: prefs.inlay.codeVisionInheritorsPosition,
      author: prefs.inlay.codeVisionAuthorPosition,
    }),
  ];
  if (!o.readOnly)
    out.push(markdownImages({ path: o.path, folder: g.markdownImageFolder, pattern: g.markdownImageNamePattern }));
  if (g.scrollPastEnd) out.push(scrollPastEnd());
  if (appearance.whitespaces) {
    const a = prefs.appearance;
    out.push(
      whitespaceMarks({ leading: a.whitespaceLeading, inner: a.whitespaceInner, trailing: a.whitespaceTrailing }),
    );
  }
  if (prefs.appearance.hardWrapGuides && !o.distractionFree)
    out.push(marginGuides([o.hardWrapAt, ...prefs.codeStyle.visualGuides]));
  if (g.softWrapAtMargin) out.push(softWrapMargin(o.hardWrapAt));
  if (prefs.appearance.methodSeparators)
    out.push(EditorView.editorAttributes.of({ class: "cm-openidea-methodSeparators" }), methodSeparatorsOn.of(true));
  if (o.renderedDocsOverride ?? prefs.appearance.renderDocComments) out.push(renderDocComments.of(true));
  if (prefs.appearance.colorPreviewBackground) out.push(colorPreviewBackground.of(true));
  const hidden = GUTTER_ICON_GROUPS.filter((grp) => !appearance.gutterIcons || !gutterIconGroupOn(prefs, grp.id));
  if (hidden.length)
    out.push(
      EditorView.editorAttributes.of({ class: hidden.map((grp) => `cm-openidea-hideGutter-${grp.id}`).join(" ") }),
    );
  if (g.wheelZoom) out.push(wheelZoom);
  out.push(g.dragAndDrop ? textDrag : noTextDrag);
  if (g.caretScroll === "center") out.push(centerCaret);
  if (g.verticalScrollOffset) out.push(verticalScrollOffset(g.verticalScrollOffset));
  // Before rich-text copy: record selections, but own no-selection line copies and cuts.
  out.push(clipboardHistoryExtension(k));
  out.push(richTextCopyExtension(g.richTextCopy));
  if (!g.highlightModifiedLines || !g.highlightModifiedLinesInScrollbar)
    out.push(
      changeMarkerDisplay.of({
        gutter: g.highlightModifiedLines,
        scrollbar: g.highlightModifiedLines && g.highlightModifiedLinesInScrollbar,
      }),
    );
  if (k.escapeOnPaste) out.push(stringClipboard(o.language));
  if (!o.readOnly && k.yamlExpandKeysOnPaste && o.language === "yaml") out.push(yamlKeySequencePaste);
  if (!o.readOnly && o.language === "yaml") out.push(yamlListPaste(indentPastedText));
  if (!o.readOnly && (k.reformatOnPaste === "indentBlock" || k.reformatOnPaste === "indentEachLine"))
    out.push(pasteReindentFilter(k.reformatOnPaste, o.language));

  // Pairing and quote handling, also shared with notebook code cells.
  out.push(...pairingExtension({ prefs, language: o.language, readOnly: o.readOnly }));
  if (k.tabOutOfPair) out.push(tabOut);
  if (!o.readOnly && k.semicolonAtStatementEnd) out.push(semicolonAtStatementEnd(o.language));
  // After the input handlers that only watch typing: a macro being recorded must see the `>`.
  if (!o.readOnly && k.closeJavadocTags && o.language === "java") out.push(Prec.low(closeJavadocTag));
  const json = !o.readOnly && JSON_LANGUAGES.has(o.language ?? "");
  if (json && k.jsonQuoteNames) out.push(jsonNameQuotes);
  // Simultaneous `<tag></tag>` editing, from the syntax tree: every mode backed by
  // `@lezer/html` or `@lezer/xml` (HTML, XML, Avalonia XAML, UXML, Vue, Svelte, Angular,
  // Thymeleaf, JSP, GSP, Django, Jinja, Twig, FreeMarker, PHP, Razor, Astro), and JSX / TSX.
  // Token-based modes (ERB, Blade) have no syntax tree, so they stay out.
  if (!o.readOnly && k.simultaneousTagEditing && MARKUP_LANGUAGES.has(o.language ?? "")) out.push(linkedTags);
  if (!o.readOnly && o.language && MARKUP_LANGUAGES.has(o.language))
    out.push(tagAttributes, emptyTag(o.language), closeTagTyping);
  if (!o.readOnly && o.language) out.push(splitTag(o.language));
  if (!o.readOnly && XML_LANGUAGES.has(o.language ?? "")) out.push(cdata);
  if (!o.readOnly) out.push(injectLanguage);
  // XAML writes a property as `<Button.Content>`: a tag with the attribute's name is another element.
  if (!o.readOnly && o.language === "xml" && !/\.xaml$/i.test(o.path)) out.push(attributeTag);
  if (!o.readOnly && k.reformatBlockOnTypingBrace) {
    const cs = prefs.codeStyle;
    out.push(
      reformatOnBrace({
        path: o.path,
        language: o.language,
        guard: {
          doNotFormat: cs.doNotFormat,
          formatterTagsEnabled: cs.formatterTagsEnabled,
          formatterOffTag: cs.formatterOffTag,
          formatterOnTag: cs.formatterOnTag,
          formatterTagsRegexp: cs.formatterTagsRegexp,
        },
      }),
    );
  }
  if (o.commentStyle) out.push(lineCommentStyle.of(o.commentStyle));

  const keys = [];
  const wordMoves = wordMoveMode(prefs);
  if (wordMoves.camelHumps || wordMoves.stops !== "current")
    for (const side of ["left", "right"] as const) {
      const arrow = side === "left" ? "ArrowLeft" : "ArrowRight";
      keys.push({
        key: `Mod-${arrow}`,
        mac: `Alt-${arrow}`,
        run: moveByWord(side, false, wordMoves),
        shift: moveByWord(side, true, wordMoves),
        preventDefault: true,
      });
    }
  if (k.camelHumps) keys.push({ key: "Mod-Delete", mac: "Alt-Delete", run: deleteHumpForward });
  // Delete to Word Start: the whitespace before the caret and the word before it.
  keys.push({
    key: "Mod-Backspace",
    mac: "Alt-Backspace",
    run: k.camelHumps ? deleteHumpBackward : deleteWordBackward,
  });
  if (!k.smartHome)
    keys.push(
      { key: "Home", run: cursorLineStart, shift: selectLineStart, preventDefault: true },
      { mac: "Mod-ArrowLeft", run: cursorLineStart, shift: selectLineStart, preventDefault: true },
    );
  if (!o.readOnly && k.endOnBlankLine)
    keys.push(
      { key: "End", run: cursorLineEnd, shift: selectLineBoundaryForward, preventDefault: true },
      { mac: "Mod-ArrowRight", run: cursorLineEnd, shift: selectLineBoundaryForward, preventDefault: true },
    );
  if (!o.readOnly && k.insertDocStub) keys.push({ key: "Enter", run: enterInDocComment(o.language) });
  if (!o.readOnly && k.insertDocStub && o.language === "php") keys.push({ key: "Space", run: spaceInPhpDocComment });
  if (!o.readOnly && k.insertDocStub && o.language === "python")
    keys.push({
      key: "Enter",
      run: enterInDocstring(
        () => editorPrefs().docstringFormat,
        () => editorPrefs().docstringTypePlaceholders,
      ),
    });
  if (!o.readOnly)
    keys.push(
      { key: "Enter", run: enterInBlockComment },
      // Before the plain line comment, which would continue a split C# or Java `///` line as `//`.
      { key: "Enter", run: enterAfterDocLineComment(o.language ?? "") },
      { key: "Enter", run: enterInLineComment },
      { key: "Enter", run: enterInStringLiteral(o.language ?? "") },
    );
  if (json && k.jsonCommaOnEnter) keys.push({ key: "Enter", run: enterAfterJsonProperty(k.smartIndent) });
  if (!o.readOnly && o.language === "yaml") {
    if (k.smartIndent) keys.push({ key: "Enter", run: enterInYamlSequence });
    keys.push({ key: "Backspace", run: backspaceYamlMarker });
  }
  if (!o.readOnly && o.language === "python")
    keys.push({ key: "Enter", run: enterInPythonStatement(k.parenthesizePythonOnEnter, k.smartIndent) });
  if (!k.smartIndent) keys.push({ key: "Enter", run: insertNewlineKeepIndent });
  if (k.backspaceUnindent === "none") keys.push({ key: "Backspace", run: deleteCharBackwardStrict });
  else if (smartBackspaceApplies(k.backspaceUnindent, o.language)) keys.push({ key: "Backspace", run: smartBackspace });
  if (keys.length) out.push(Prec.high(keymap.of(keys.map(stickyMove))));
  return out;
}
