/** Reformat table (⌥↵ in a Markdown table): aligned columns and borders on both sides, as in IDEA. */
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Line } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { visibleWidth } from "@/editor/core/cm/visibleColumn";
import { tx } from "@/platform/i18n";

const PARSE_BUDGET_MS = 50;
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

/** The column after `text` at the start of a line; Markdown's tab stops are 4 apart whatever the editor's are. */
const columnAt = (text: string) => visibleWidth(text, 4);

interface Cell {
  from: number;
  to: number;
  text: string;
}
interface Row {
  from: number;
  to: number;
  cells: Cell[];
  /** Where its pipes are, the outer ones included. */
  pipes: readonly number[];
}
export interface Table {
  /** The header, then the rows below the delimiter row. */
  rows: Row[];
  delimiter: Row;
}

/** The table on the line of `pos`. */
function tableAt(state: EditorState, pos: number): SyntaxNode | null {
  const { doc } = state;
  const line = doc.lineAt(pos);
  // A blank line ends a table, so the tree has all of it once parsed that far.
  let last = line.number;
  while (last < doc.lines && /[^ \t]/.test(doc.line(last + 1).text)) last++;
  let table: SyntaxNode | null = null;
  ensureSyntaxTree(state, doc.line(last).to, PARSE_BUDGET_MS)?.iterate({
    from: line.from,
    to: line.to,
    enter: (node) => {
      if (node.name === "Table") table = node.node;
      return !table;
    },
  });
  return table;
}

/** The cells of a row, which `pipes` separate; blank text outside the outer pipes is no cell. */
function rowOf(state: EditorState, node: SyntaxNode, pipes: readonly number[]): Row {
  const cells: Cell[] = [];
  let from = node.from;
  for (const to of [...pipes, node.to]) {
    const raw = state.sliceDoc(from, to);
    const text = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    // A blank cell starts after its first space, as a formatted one does.
    const start = from + (text ? raw.indexOf(text) : Math.min(1, raw.length));
    cells.push({ from: start, to: start + text.length, text });
    from = to + 1;
  }
  if (pipes.length && !cells[0]!.text) cells.shift();
  if (pipes.length && cells.length && !cells.at(-1)!.text) cells.pop();
  return { from: node.from, to: node.to, cells, pipes };
}

/**
 * Whether the line of the table with text at `from` is still part of it in Markdown. The editor's syntax goes on
 * to the next blank line, past indented code, some list items and text outside the table's quote or list item.
 */
function continuesTable(state: EditorState, table: SyntaxNode, from: number): boolean {
  if (from === table.from) return true;
  const { doc } = state;
  const line = doc.lineAt(from);
  if (LIST_MARKER.test(doc.sliceString(from, line.to))) return false;
  const prefix = line.text.slice(0, from - line.from);
  const header = doc.lineAt(table.from);
  const quotes = (text: string) => text.split(">").length;
  if (quotes(prefix) !== quotes(header.text.slice(0, table.from - header.from))) return false;
  const mark = table.parent?.name === "ListItem" ? table.parent.getChild("ListMark") : null;
  const container = mark ? contentColumn(doc.lineAt(mark.from), mark.to) : columnAt(/^(?:.*> ?)?/.exec(prefix)![0]);
  const indent = columnAt(prefix) - container;
  return indent >= 0 && indent < 4;
}

/** The column where the content of a list item starts, given the end of its marker. */
function contentColumn(line: Line, markTo: number): number {
  const marker = line.text.slice(0, markTo - line.from);
  const space = /^[ \t]*(?=[^ \t])/.exec(line.text.slice(marker.length))?.[0] ?? "";
  const width = columnAt(marker + space) - columnAt(marker);
  return columnAt(marker) + (width > 4 ? 1 : Math.max(1, width));
}

function pad(text: string, width: number, align: string, tabSize: number): [before: string, after: string] {
  const space = Math.max(0, width - visibleWidth(text, tabSize));
  const before = !text ? 0 : align === "right" ? space : align === "center" ? space >> 1 : 0;
  return [" ".repeat(before), " ".repeat(space - before)];
}

/** The rows of the table on the line of `pos`, null without one. */
export function readTable(state: EditorState, pos: number): Table | null {
  const table = tableAt(state, pos);
  if (!table) return null;
  const rows: Row[] = [];
  let delimiter: Row | null = null;
  for (let node = table.firstChild; node; node = node.nextSibling) {
    if (node.name === "QuoteMark") continue;
    if (!continuesTable(state, table, node.from)) break;
    if (node.name === "TableDelimiter") {
      const { from } = node;
      const pipes = [...state.sliceDoc(from, node.to).matchAll(/\|/g)].map((m) => from + m.index);
      delimiter = rowOf(state, node, pipes);
    } else if (node.name === "TableHeader" || node.name === "TableRow") {
      const pipes = node.getChildren("TableDelimiter").map((pipe) => pipe.from);
      rows.push(rowOf(state, node, pipes));
    }
  }
  // The editor's syntax also takes a header with fewer cells (`a|` over `-|-`); in Markdown that is no table.
  if (!delimiter || rows[0]?.cells.length !== delimiter.cells.length) return null;
  const end = Math.max(delimiter.to, rows.at(-1)!.to);
  return state.doc.lineAt(pos).from > end ? null : { rows, delimiter };
}

/** The edits that reformat the table on the line of `pos`: none when it is already formatted, null without a table. */
export function reformatTableChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  const table = readTable(state, pos);
  if (!table) return null;
  const { rows, delimiter } = table;
  const { tabSize } = state;
  const columns = delimiter.cells.map(({ text }, i) => {
    const [left, right] = [text.startsWith(":"), text.endsWith(":")];
    return {
      left,
      right,
      align: right ? (left ? "center" : "right") : "left",
      width: rows.reduce((max, row) => Math.max(max, visibleWidth(row.cells[i]?.text ?? "", tabSize)), 3),
    };
  });

  const changes: ChangeSpec[] = [];
  const replace = (from: number, to: number, insert: string) => {
    if (state.sliceDoc(from, to) !== insert) changes.push({ from, to, insert });
  };
  // Only the space and pipes between the cells change, so a caret in a cell stays where it is.
  for (const { from, to, cells } of rows) {
    let at = from;
    let gap = "| ";
    // Cells past the last column aren't rendered; they are kept rather than lost.
    const count = Math.max(columns.length, cells.length);
    for (let i = 0; i < count; i++) {
      const cell = cells[i];
      const column = columns[i];
      const [before, after] = column ? pad(cell?.text ?? "", column.width, column.align, tabSize) : ["", ""];
      gap += before;
      if (cell) {
        replace(at, cell.from, gap);
        at = cell.to;
        gap = "";
      }
      gap += `${after} |`;
      if (i < count - 1) gap += " ";
    }
    replace(at, to, gap);
  }
  const dashes = columns.map(
    ({ left, right, width }) => (left ? ":" : "-") + "-".repeat(width - 2) + (right ? ":" : "-"),
  );
  replace(delimiter.from, delimiter.to, `| ${dashes.join(" | ")} |`);
  return changes;
}

export function reformatTableIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || !reformatTableChanges(state, state.selection.main.head)?.length) return [];
  return [
    {
      id: "markdown.reformatTable",
      label: tx`Reformat table`,
      run: () => {
        if (view.state.readOnly) return;
        const changes = reformatTableChanges(view.state, view.state.selection.main.head);
        if (changes?.length) view.dispatch({ changes, userEvent: "format", annotations: isolateHistory.of("full") });
      },
    },
  ];
}
