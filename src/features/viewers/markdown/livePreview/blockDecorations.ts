/**
 * Block-level CodeMirror 6 decorations (`StateField`) for Markdown Live Preview:
 * - Phase 2: Display math (`$$...$$`, fenced `math`) & Mermaid diagrams (` ```mermaid `)
 *   with live preview below source while editing
 * - Phase 3: Interactive in-place GFM table widgets (`TableWidget`)
 *
 * Multi-line `Decoration.replace({ block: true })` must be supplied by a `StateField`
 * rather than a `ViewPlugin` in CodeMirror 6.
 */
import { Prec, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { HEAVY_LIMIT } from "@/editor/api";
import {
  activeTableCellField,
  findBlockMathRanges,
  livePreviewConfig,
  markdownLivePreviewField,
  rawTableField,
  selectionCrossesOutside,
  selectionOverlapsLines,
  setActiveTableCell,
} from "./state";
import { parseMarkdownTable } from "./tableModel";
import { TableWidget } from "./tableWidget";
import { MathWidget, MermaidWidget, RawTableBannerWidget } from "./widgets";

export interface BlockDecorationState {
  decorations: DecorationSet;
  /** Document ranges currently replaced by block widgets (skipped by inline decorations). */
  replaced: readonly { from: number; to: number }[];
  /** Rendered (non-raw) GFM tables in document order, for keyboard entry from adjacent lines. */
  tables: readonly { from: number; to: number; rows: number }[];
}

const EMPTY_BLOCK_STATE: BlockDecorationState = {
  decorations: Decoration.none,
  replaced: [],
  tables: [],
};

function fencedBody(state: EditorState, nodeFrom: number, nodeTo: number): { body: string; innerPos: number } {
  const doc = state.doc;
  const startLine = doc.lineAt(nodeFrom);
  const endLine = doc.lineAt(nodeTo);
  if (endLine.number <= startLine.number) {
    return { body: "", innerPos: nodeFrom };
  }
  const firstBodyLine = doc.line(startLine.number + 1);
  const closingIsFence = /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(endLine.text);
  const lastBodyLineNo = closingIsFence ? endLine.number - 1 : endLine.number;
  if (lastBodyLineNo < firstBodyLine.number) {
    return { body: "", innerPos: firstBodyLine.from };
  }
  const lastBodyLine = doc.line(lastBodyLineNo);
  return {
    body: doc.sliceString(firstBodyLine.from, lastBodyLine.to),
    innerPos: firstBodyLine.from,
  };
}

function buildBlockDecorations(state: EditorState): BlockDecorationState {
  if (!state.field(markdownLivePreviewField, false) || state.doc.length > HEAVY_LIMIT) {
    return EMPTY_BLOCK_STATE;
  }

  const config = state.facet(livePreviewConfig);
  const readOnly = Boolean(config.readOnly || state.readOnly);
  const activeCell = state.field(activeTableCellField, false) ?? null;
  const rawTable = state.field(rawTableField, false) ?? null;

  const decos: Range<Decoration>[] = [];
  const replaced: Array<{ from: number; to: number }> = [];
  const tables: Array<{ from: number; to: number; rows: number }> = [];
  const skipMathRanges: Array<{ from: number; to: number }> = [];

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Table") {
        skipMathRanges.push({ from: node.from, to: node.to });
        const source = state.sliceDoc(node.from, node.to);
        const parsed = parseMarkdownTable(source, node.from);
        if (!parsed) return false;

        if (rawTable === node.from) {
          decos.push(
            Decoration.widget({
              widget: new RawTableBannerWidget(node.from),
              block: true,
              side: -1,
            }).range(node.from),
          );
          return false;
        }

        if (selectionCrossesOutside(state, node.from, node.to)) {
          return false;
        }

        const isActive = activeCell !== null && activeCell.tableFrom === node.from;
        const activeRow = isActive ? activeCell.row : -1;
        const activeCol = isActive ? activeCell.col : -1;
        decos.push(
          Decoration.replace({
            widget: new TableWidget(node.from, node.to, source, activeRow, activeCol, readOnly),
            block: true,
          }).range(node.from, node.to),
        );
        replaced.push({ from: node.from, to: node.to });
        tables.push({ from: node.from, to: node.to, rows: parsed.rows.length });
        return false;
      }

      if (node.name === "FencedCode") {
        skipMathRanges.push({ from: node.from, to: node.to });
        const infoNode = node.node.getChild("CodeInfo");
        const lang = infoNode ? state.sliceDoc(infoNode.from, infoNode.to).trim().split(/\s+/)[0]?.toLowerCase() : "";
        if (lang !== "mermaid" && lang !== "math") return false;

        const { body, innerPos } = fencedBody(state, node.from, node.to);
        const focused = selectionOverlapsLines(state, node.from, node.to);

        if (lang === "mermaid") {
          if (!focused && body.trim()) {
            decos.push(
              Decoration.replace({
                widget: new MermaidWidget(body, innerPos, false),
                block: true,
              }).range(node.from, node.to),
            );
            replaced.push({ from: node.from, to: node.to });
          } else if (body.trim()) {
            decos.push(
              Decoration.widget({
                widget: new MermaidWidget(body, innerPos, true),
                block: true,
                side: 1,
              }).range(node.to),
            );
          }
          return false;
        }

        if (lang === "math") {
          const tex = body.trim();
          if (!focused && tex) {
            decos.push(
              Decoration.replace({
                widget: new MathWidget(tex, true, innerPos, false),
                block: true,
              }).range(node.from, node.to),
            );
            replaced.push({ from: node.from, to: node.to });
          } else if (tex) {
            decos.push(
              Decoration.widget({
                widget: new MathWidget(tex, true, innerPos, true),
                block: true,
                side: 1,
              }).range(node.to),
            );
          }
          return false;
        }
        return false;
      }
    },
  });

  // Display math blocks (`$$...$$` single-line or multi-line)
  const mathBlocks = findBlockMathRanges(state.doc, skipMathRanges);
  for (const m of mathBlocks) {
    const focused = selectionOverlapsLines(state, m.from, m.to);
    const innerPos = Math.min(m.to, m.from + 2);
    if (!focused) {
      decos.push(
        Decoration.replace({
          widget: new MathWidget(m.tex, true, innerPos, false),
          block: true,
        }).range(m.from, m.to),
      );
      replaced.push({ from: m.from, to: m.to });
    } else {
      decos.push(
        Decoration.widget({
          widget: new MathWidget(m.tex, true, innerPos, true),
          block: true,
          side: 1,
        }).range(m.to),
      );
    }
  }

  return {
    decorations: Decoration.set(decos, true),
    replaced,
    tables,
  };
}

export const blockDecorationsField = StateField.define<BlockDecorationState>({
  create: (state) => buildBlockDecorations(state),
  update(value, tr) {
    const wasEnabled = tr.startState.field(markdownLivePreviewField, false);
    const isEnabled = tr.state.field(markdownLivePreviewField, false);
    if (!isEnabled) return wasEnabled ? EMPTY_BLOCK_STATE : value;
    if (
      !wasEnabled ||
      tr.docChanged ||
      tr.selection ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.startState.field(activeTableCellField, false) !== tr.state.field(activeTableCellField, false) ||
      tr.startState.field(rawTableField, false) !== tr.state.field(rawTableField, false)
    ) {
      return buildBlockDecorations(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/** Allows stepping into a rendered GFM table with ArrowDown from the line above or ArrowUp from below. */
export const tableNavigationKeymap = Prec.high(
  keymap.of([
    {
      key: "ArrowDown",
      run(view) {
        if (!view.state.field(markdownLivePreviewField, false)) return false;
        const sel = view.state.selection.main;
        if (!sel.empty) return false;
        const curLine = view.state.doc.lineAt(sel.head);
        const tables = view.state.field(blockDecorationsField, false)?.tables ?? [];
        const nextLineStart = curLine.number < view.state.doc.lines ? view.state.doc.line(curLine.number + 1).from : -1;
        if (nextLineStart < 0) return false;
        const target = tables.find((t) => t.from === nextLineStart);
        if (!target) return false;
        view.dispatch({ effects: setActiveTableCell.of({ tableFrom: target.from, row: 0, col: 0 }) });
        return true;
      },
    },
    {
      key: "ArrowUp",
      run(view) {
        if (!view.state.field(markdownLivePreviewField, false)) return false;
        const sel = view.state.selection.main;
        if (!sel.empty) return false;
        const curLine = view.state.doc.lineAt(sel.head);
        if (curLine.number <= 1) return false;
        const prevLineEnd = view.state.doc.line(curLine.number - 1).to;
        const tables = view.state.field(blockDecorationsField, false)?.tables ?? [];
        const target = tables.find((t) => t.to === prevLineEnd);
        if (!target) return false;
        view.dispatch({
          effects: setActiveTableCell.of({ tableFrom: target.from, row: Math.max(0, target.rows - 1), col: 0 }),
        });
        return true;
      },
    },
  ]),
);
