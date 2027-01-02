/**
 * Result / table data grid: virtualised rows, resizable columns, rectangular
 * cell selection (click, ⇧-click, arrows, ⌘A), copy as TSV / CSV / One-Row,
 * `<null>` rendering, sortable headers and type-aware in-place editing
 * (booleans toggle, enums pick from their values, Set NULL / Set DEFAULT).
 */
import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { notifications } from "@/workbench/contributions";
import { gridClipboardRows, writeGridClipboard } from "./gridClipboard";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { Checkbox, Dialog, Icon, lockDragCursor, Popup, SelectListbox, showContextMenu, T, type MenuItem } from "@/ui";
import { exportData, exportFormats, exportOrReport, isOwnFormat, type ExportFormat, type SqlFormat } from "./export";
import { isNumericColumn, parseGridPaste, toCsv, toOneRow, toTsv, type Cell, type GridEditRow } from "./model";
import { columnIcon } from "./nodes";
import { parseInsertPaste } from "./pasteInsert";
import { literalKind, sqlLiteral } from "./sqlLiteral";
import { initialJsonText, isJsonColumn, isJsonValue } from "./jsonValue";
import { JsonValueWindow } from "./JsonValueEditor";
import styles from "./Database.module.css";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { formatBinding, hasPrimaryModifier, hostBinding } from "@/platform/keymap";
import { CELL_PREVIEW_LIMIT, cellPreview, hasLineBreak } from "./cellPreview";
import {
  booleanLiterals,
  defaultLiteralOf,
  cellFormat,
  displayedCell,
  enumValuesOfType,
  isBooleanType,
  NULL_INPUT,
  toBooleanLiteral,
  writtenCell,
  type BooleanLiterals,
} from "./cellEditors";
import {
  cellGridChanged,
  COPY_AS,
  copyAggregate,
  registerCellGrid,
  type CellActions,
  type CopyReferenceTarget,
} from "./cellActions";
import { AGGREGATE_ROWS, aggregateText, aggregates } from "./resultView";
import { useEditorFontSize } from "@/workbench/presentationMode";
import { useProject } from "@/platform/project";
import { booleanPosition, heatAt, heatPosition, heatRanges, type Heat } from "./heatmap";
import { alternateRowColors, colorBooleanColumns, tableColorMapping, tableColorMappingScope } from "./store";
import type { DbColumnGeneration, DbDriver } from "@/platform/ipc";

export interface GridColumn {
  name: string;
  type: string;
  comment?: string | null;
  primaryKey?: boolean;
  foreignKey?: boolean;
  /** Whether the column accepts SQL NULL (`undefined`: unknown — the editor assumes it does). */
  nullable?: boolean;
  /** The column's introspected default expression (Set DEFAULT); `null` when it has none. */
  default?: string | null;
  /** How the database fills the column by itself (SQL INSERT and UPDATE can leave it out). */
  generation?: DbColumnGeneration | null;
  /** The column's allowed values (a caller that knows them; else parsed from the type string). */
  enumValues?: readonly string[];
}

export { isNumericColumn } from "./model";

/** The class of each Table Color Mapping wash; the cell sets its share of the wash in `--heat`. */
const HEAT_CLASS: Record<Heat["end"], string | undefined> = {
  low: styles.cellHeatLow,
  high: styles.cellHeatHigh,
};

/** The grid's own copy formats (the extractor drop-down chooses one for plain ⌘C). */
export type CopyFormat = Exclude<ExportFormat, SqlFormat> | "tsvHeader" | "csvHeader";

/** SQL extractors format a selection using table metadata supplied by the data view. */
export type SelectionFormatter = (rows: number[], cols: number[]) => Promise<string | null>;

export interface GridProps {
  columns: readonly GridColumn[];
  rowCount: number;
  /** Displayed value (pending edits applied). */
  value: (row: number, col: number) => Cell;
  /**
   * The loaded rows, when `value` shows them filtered or sorted: Table Color Mapping takes its ranges from
   * them, so a filter does not recolour the cells left. A function that changes only with the data, which
   * keeps the ranges from being worked out again on every render. Without it: `value` over `rowCount`.
   */
  loadedValue?: (row: number, col: number) => Cell;
  loadedRowCount?: number;
  /** The whole length (UTF-16 units) of a cell shown cut short (a page carries only the start of a large value); `null` when it is whole. */
  truncated?: (row: number, col: number) => number | null;
  /** Reads the whole values of cut cells (the resolved values follow `cells`); `null` when they could not be read. */
  loadFull?: (cells: ReadonlyArray<{ row: number; col: number }>) => Promise<Cell[] | null>;
  /** The format plain ⌘C copies in (the toolbar's extractor; TSV by default). */
  copyFormat?: CopyFormat | SelectionFormatter;
  rowState?: (row: number) => "deleted" | "inserted" | null;
  isModified?: (row: number, col: number) => boolean;
  editable?: boolean;
  onEdit?: (row: number, col: number, value: Cell) => void;
  /** Stage a rectangle in one operation, including new rows beyond the visible page. */
  onPasteRows?: (left: number, rows: GridEditRow[]) => void;
  /** A value started (`true`) or stopped (`false`) being typed, before `onEdit` gets it. */
  onEditingChange?: (editing: boolean) => void;
  /** Cells are plain text (a CSV file): the menu leaves out Set NULL and Set DEFAULT. */
  plainText?: boolean;
  /** The data source's driver: which literals boolean editors write (`t`/`f`, `1`/`0`…). */
  driver?: DbDriver;
  /** Target table of Copy as SQL INSERT; a pasted single-row INSERT of it fills an added row by column name. */
  pasteInsertTarget?: string;
  /** Columns a pasted Copy as INSERT may fill (default every grid column). */
  pasteInsertColumns?: readonly string[];
  /** Omit an inserted cell from the INSERT, so its database default applies. */
  onResetCell?: (row: number, col: number) => void;
  sort?: ReadonlyArray<{ column: string; descending: boolean }>;
  onSort?: (column: string, add: boolean) => void;
  /** Extra context menu items for the selected rows. */
  /** Extra context-menu items for the selected rows (and columns). */
  rowMenu?: (rows: number[], cols: number[]) => MenuItem[];
  /** SQL statements use whole rows. WHERE uses the selected columns. */
  copyAs?: (copy: (format: SelectionFormatter) => void) => MenuItem[];
  /** Copy Reference of the selected cell's column; absent on grids without table columns. */
  columnReference?: (column: string) => string | null;
  /** Row number shown for row 0 (paging). */
  firstRowNumber?: number;
  /** Row number shown for a row (local sort / filter reorder them); `firstRowNumber + row` otherwise. */
  rowNumber?: (row: number) => number;
  /**
   * The caller's loaded row a displayed row shows (local sort / filter reorder them); the row itself
   * otherwise. Row actions run from a shortcut or Find Action read the selection through it, so they
   * act on the same rows as the row menu.
   */
  loadedRow?: (row: number) => number;
  /** The selected range changed (the Record / Value / Aggregates panel follows it). */
  onSelectionChange?: (range: GridRange | null) => void;
  /** Opens the Aggregates panel beside the grid (the status bar's aggregate offers it). */
  onShowAggregates?: () => void;
  /** The header's filter button (IDEA's local filter); `filtered` marks the columns with one. */
  onFilter?: (col: number, anchor: HTMLElement) => void;
  /** A header was dragged onto column `to` (IDEA's CSV table editor): the file's columns are reordered. */
  onMoveColumn?: (from: number, to: number) => void;
  filtered?: (col: number) => boolean;
  /** Cells matching the search bar's query. */
  isMatch?: (row: number, col: number) => boolean;
  /** The search bar's current match: selected and scrolled into view when it changes. */
  currentMatch?: { row: number; col: number } | null;
  /** ⌘F / Ctrl+F in the grid (opens the search bar). */
  onFind?: () => void;
  /** Go to Column: a new object selects that column's cell in the current row, scrolls to it and focuses the grid. */
  revealColumn?: { col: number } | null;
  /** A new object selects that cell, scrolls to it and focuses the grid (a navigation into the text behind it). */
  revealCell?: { row: number; col: number } | null;
  /** Horizontal scroll offset to restore on mount, when a caller keeps view state across mounts. */
  initialScrollLeft?: number;
  /** Reports horizontal scroll changes to a caller that keeps view state across mounts. */
  onHorizontalScroll?: (left: number) => void;
  /** Fired when the user scrolls near the bottom of the grid (partial preview auto-loading). */
  onReachEnd?: () => void;
  /** Empty height after the last row, for a control that floats over the bottom of the grid (`useFloatingPager`). */
  endRoom?: number;
  "aria-label"?: string;
}

/** Reports a value as being typed until `editing` ends or its field unmounts. */
export function useEditingReport(editing: boolean, report: GridProps["onEditingChange"]) {
  useEffect(() => {
    if (!editing || !report) return;
    report(true);
    return () => report(false);
  }, [editing, report]);
}

/** A selected block of cells, inclusive; `lead` is the cell last moved to. */
export interface GridRange {
  top: number;
  bottom: number;
  left: number;
  right: number;
  lead: { row: number; col: number };
  /** Further whole rows selected with ⌘/Ctrl-click, besides `top`..`bottom`. */
  rows?: number[];
}

interface Sel {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
  /** Whole rows added with ⌘/Ctrl-click on their numbers, besides the block above. */
  rows?: number[];
  /** Whole rows selected by their numbers or Select All have no active cell column. */
  wholeRows?: boolean;
}

const ROW_H = 24;

/**
 * A row's height: the theme's 24px, or taller when Editor › Font › Size is larger, so a bigger
 * font is not clipped (#8625).
 */
export function gridRowHeight(fontSize: number | undefined): number {
  return fontSize ? Math.max(ROW_H, Math.round(fontSize * 1.6)) : ROW_H;
}

let measureContext: CanvasRenderingContext2D | null | undefined;
/** The width of a text in the font `el` shows it in. */
function textMeasurer(el: Element | null): (text: string) => number {
  measureContext ??= document.createElement("canvas").getContext("2d");
  const context = measureContext;
  if (!context || !el) return (text) => text.length * 8;
  const { fontSize, fontFamily } = getComputedStyle(el);
  context.font = `${fontSize} ${fontFamily}`;
  return (text) => context.measureText(text).width;
}

/** Wide enough for the whole header (icon, name, filter, sort) and the widest sampled value. */
function initialWidth(c: GridColumn, sample: Cell[], decorations: number, measure: (text: string) => number): number {
  const header = measure(c.name) + 36 + decorations;
  const widest = Math.max(...sample.map((v) => measure((v ?? "<null>").slice(0, 60))), 0) + 20;
  return Math.max(64, Math.min(360, Math.ceil(Math.max(header, widest))));
}

/** SQLite renders whole REALs as `3108.0`; IDEA shows `3108`. */
const displayed = (v: string, numeric: boolean) => (numeric && /^-?\d+\.0$/.test(v) ? v.slice(0, -2) : v);

/** A cell's text on one line: each line break shows as a muted `↵`. */
function cellText(value: string) {
  const parts = cellPreview(value).split(/\r\n|\r|\n/);
  if (parts.length === 1) return parts[0];
  return parts.flatMap((part, i) =>
    i === 0
      ? [part]
      : [
          // oxlint-disable-next-line react/no-array-index-key -- repeated blank lines produce identical markers; position is the identity
          <span key={i} className={styles.lineBreak}>
            ↵
          </span>,
          part,
        ],
  );
}

/**
 * The selection after a click on row `r`'s number: the whole row, a range of whole rows with
 * Shift, or (⌘/Ctrl) that row added to or removed from the selected rows.
 */
export function rowNumberClick(
  sel: Sel | null,
  r: number,
  last: number,
  mods: { shift: boolean; add: boolean },
): Sel | null {
  if (mods.shift && sel) return { ...sel, r1: r, c1: last, wholeRows: true };
  if (!mods.add || !sel) return { r0: r, c0: 0, r1: r, c1: last, wholeRows: true };
  const n = norm(sel);
  const block = Array.from({ length: n.bottom - n.top + 1 }, (_, i) => n.top + i);
  const rows = [...new Set([...(sel.rows ?? []), ...block])];
  if (!rows.includes(r)) return { r0: r, c0: 0, r1: r, c1: last, rows, wholeRows: true };
  // ⌘-click on a selected row deselects it; the last remaining row leads.
  const rest = rows.filter((x) => x !== r);
  const lead = rest.at(-1);
  if (lead === undefined) return null;
  return { r0: lead, c0: 0, r1: lead, c1: last, rows: rest.slice(0, -1), wholeRows: true };
}

function norm(s: Sel) {
  return {
    top: Math.min(s.r0, s.r1),
    bottom: Math.max(s.r0, s.r1),
    left: Math.min(s.c0, s.c1),
    right: Math.max(s.c0, s.c1),
  };
}

/** Keeps a selection inside `rowCount × colCount`, dropping rows/columns that vanished. */
function boundSelection(sel: Sel | null, rowCount: number, colCount: number): Sel | null {
  if (!sel || rowCount <= 0 || colCount <= 0) return null;
  const lastRow = rowCount - 1;
  const lastCol = colCount - 1;
  const keptRows = sel.rows?.filter((r) => r >= 0 && r < rowCount);
  const rowsChanged = sel.rows !== undefined && keptRows!.length !== sel.rows.length;
  const n = norm(sel);
  if (n.top < rowCount && n.bottom >= 0 && n.left < colCount && n.right >= 0) {
    const r0 = Math.max(0, Math.min(sel.r0, lastRow));
    const r1 = Math.max(0, Math.min(sel.r1, lastRow));
    const c0 = Math.max(0, Math.min(sel.c0, lastCol));
    const c1 = Math.max(0, Math.min(sel.c1, lastCol));
    if (!rowsChanged && r0 === sel.r0 && r1 === sel.r1 && c0 === sel.c0 && c1 === sel.c1) return sel;
    return {
      r0,
      c0,
      r1,
      c1,
      ...(sel.wholeRows ? { wholeRows: true } : {}),
      ...(keptRows?.length ? { rows: keptRows } : {}),
    };
  }
  if (!keptRows?.length) return null;
  const lead = keptRows.at(-1)!;
  const rest = keptRows.slice(0, -1);
  return {
    r0: lead,
    c0: 0,
    r1: lead,
    c1: lastCol,
    wholeRows: true,
    ...(rest.length ? { rows: rest } : {}),
  };
}

/** The rows of a selection, top to bottom: its block's rows and the whole rows ⌘/Ctrl-click added. */
export function rangeRows(range: Pick<GridRange, "top" | "bottom" | "rows">): number[] {
  const block = Array.from({ length: range.bottom - range.top + 1 }, (_, i) => range.top + i);
  if (!range.rows?.length) return block;
  return [...new Set([...range.rows, ...block])].sort((a, b) => a - b);
}

/** Keeps a reported `GridRange` inside `rowCount × colCount` before `Grid`'s effect syncs it. */
export function boundRange(range: GridRange | null, rowCount: number, colCount: number): GridRange | null {
  if (!range || rowCount <= 0 || colCount <= 0) return null;
  const lastRow = rowCount - 1;
  const lastCol = colCount - 1;
  const keptRows = range.rows?.filter((r) => r >= 0 && r < rowCount);
  const rowsChanged = range.rows !== undefined && keptRows!.length !== range.rows.length;
  if (range.top < rowCount && range.bottom >= 0 && range.left < colCount && range.right >= 0) {
    const top = Math.max(0, range.top);
    const bottom = Math.min(range.bottom, lastRow);
    const left = Math.max(0, range.left);
    const right = Math.min(range.right, lastCol);
    const leadRow = Math.max(top, Math.min(range.lead.row, bottom));
    const leadCol = Math.max(left, Math.min(range.lead.col, right));
    if (
      !rowsChanged &&
      top === range.top &&
      bottom === range.bottom &&
      left === range.left &&
      right === range.right &&
      leadRow === range.lead.row &&
      leadCol === range.lead.col
    )
      return range;
    return {
      top,
      bottom,
      left,
      right,
      lead: { row: leadRow, col: leadCol },
      ...(keptRows?.length ? { rows: keptRows } : {}),
    };
  }
  if (!keptRows?.length) return null;
  const lead = keptRows.at(-1)!;
  const rest = keptRows.slice(0, -1);
  return {
    top: lead,
    bottom: lead,
    left: 0,
    right: lastCol,
    lead: { row: lead, col: lastCol },
    ...(rest.length ? { rows: rest } : {}),
  };
}

export function Grid(props: GridProps) {
  const {
    columns,
    rowCount,
    value,
    editable,
    onEdit,
    sort,
    onSort,
    rowMenu,
    firstRowNumber = 1,
    copyFormat = "tsv",
  } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowH = gridRowHeight(useEditorFontSize());
  const striped = useProject((s) => alternateRowColors(s.settings));
  const colorMapping = useProject((s) => tableColorMapping(s.settings));
  const colorMappingScope = useProject((s) => tableColorMappingScope(s.settings));
  const booleansColored = useProject((s) => colorBooleanColumns(s.settings));
  const numberWidth = Math.max(40, String(firstRowNumber + rowCount - 1).length * 8 + 8);
  const [rawSel, setSel] = useState<Sel | null>(null);
  const sel = useMemo(() => boundSelection(rawSel, rowCount, columns.length), [rawSel, rowCount, columns.length]);
  /** A drag that started on a cell extends the block; one on a row number extends whole rows. */
  const dragging = useRef<"cells" | "rows" | false>(false);
  useEffect(() => {
    const stop = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);
  const [rawEditing, setEditing] = useState<{
    row: number;
    col: number;
    text: string;
    json: boolean;
    dialog: boolean;
    readOnly: boolean;
  } | null>(null);
  const liveEditRef = useRef({ rowCount, columns, sel, editable, rowState: props.rowState });
  useLayoutEffect(() => {
    liveEditRef.current = { rowCount, columns, sel, editable, rowState: props.rowState };
  });
  const editLoadSeq = useRef(0);
  const editLoad = useRef<{ token: number; row: number } | null>(null);
  useEffect(
    () => () => {
      editLoad.current = null;
    },
    [],
  );
  const editing =
    rawEditing &&
    rawEditing.row >= 0 &&
    rawEditing.row < rowCount &&
    rawEditing.col >= 0 &&
    rawEditing.col < columns.length
      ? rawEditing
      : null;
  useEditingReport(!!editing && !editing.readOnly, props.onEditingChange);
  /** The inline editor is being replaced or closed: its blur must not commit again. */
  const skipBlurCommit = useRef(false);
  useEffect(() => {
    if (!editing?.dialog) skipBlurCommit.current = false;
  }, [editing?.dialog]);
  const columnKey = columns.map((c) => c.name).join("\u0000");
  /** The caller reorders columns by dragging a header onto another one. */
  const movable = typeof props.onMoveColumn === "function";
  // Only the source and destination affect rendering. The pointer offset goes straight
  // to CSS so moving within a column never re-renders the virtualized rows.
  const [columnDrag, setColumnDrag] = useState<{ from: number; to: number } | null>(null);
  const cancelColumnDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelColumnDrag.current?.(), [columnKey, movable]);
  const columnClass = (index: number) => {
    if (!columnDrag) return;
    const { from, to } = columnDrag;
    if (index === from) return styles.columnLifted;
    if (index > from && index <= to) return styles.columnLeft;
    if (index < from && index >= to) return styles.columnRight;
  };
  const [widths, setWidths] = useState<number[]>([]);
  const [numeric, setNumeric] = useState<boolean[]>([]);
  /** Boolean columns edit as a checkbox; enum columns offer their allowed values. */
  const bools = columns.map((c) => isBooleanType(c.type, props.driver));
  const enums = columns.map((c) => c.enumValues ?? enumValuesOfType(c.type));
  /** Table Color Mapping: the ranges of the loaded rows (null: off). A boolean column is no numeric one, whatever its driver stores. */
  const heatValue = props.loadedValue ?? value;
  const heatRowCount = props.loadedRowCount ?? rowCount;
  const heatRange = useMemo(
    () =>
      colorMapping === "off"
        ? null
        : heatRanges(
            numeric.map((isNumeric, c) => isNumeric && !isBooleanType(columns[c]?.type ?? "", props.driver)),
            heatRowCount,
            heatValue,
          ),
    [colorMapping, numeric, columns, props.driver, heatRowCount, heatValue],
  );
  const booleanText = booleanLiterals(props.driver);
  /** The text shown for a value of column `c` (its stored value is what edits and SQL use). */
  const formats = useMemo(() => columns.map((c) => cellFormat(c.type, props.driver)), [columns, props.driver]);
  const shownValue = <T extends Cell>(c: number, v: T) => (v === null ? v : (formats[c]?.(v) ?? v));
  useEffect(() => {
    const sampleRows = Math.min(rowCount, 50);
    const samples = columns.map((_, ci) => Array.from({ length: sampleRows }, (_, r) => shownValue(ci, value(r, ci))));
    const decorations = (props.onFilter ? 20 : 0) + (onSort ? 20 : 0);
    const measure = textMeasurer(scrollRef.current);
    setWidths(columns.map((c, ci) => initialWidth(c, samples[ci]!, decorations, measure)));
    setNumeric(columns.map((c, ci) => isNumericColumn(c.type, samples[ci]!)));
    setSel(null);
    setEditing(null);
    editLoad.current = null;
    // Re-measure only when the column set changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnKey]);

  useEffect(() => {
    if (editLoad.current && editLoad.current.row >= rowCount) editLoad.current = null;
  }, [rowCount]);

  useEffect(() => {
    if (sel !== rawSel) setSel((s) => (s === rawSel ? sel : boundSelection(s, rowCount, columns.length)));
  }, [sel, rawSel, rowCount, columns.length]);
  useEffect(() => {
    if (editing !== rawEditing)
      setEditing((e) =>
        e === rawEditing
          ? editing
          : e && e.row >= 0 && e.row < rowCount && e.col >= 0 && e.col < columns.length
            ? e
            : null,
      );
  }, [editing, rawEditing, rowCount, columns.length]);

  const { onSelectionChange } = props;
  useEffect(() => {
    onSelectionChange?.(sel ? { ...norm(sel), lead: { row: sel.r1, col: sel.c1 }, rows: sel.rows } : null);
  }, [sel, onSelectionChange]);

  const endRoom = props.endRoom ?? 0;
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH,
    overscan: 12,
    // Rows are drawn one header row lower than the virtualizer places them, and a horizontal
    // scrollbar takes the bottom of the viewport: keep a revealed row clear of both.
    scrollPaddingEnd:
      rowH + endRoom + (scrollRef.current ? scrollRef.current.offsetHeight - scrollRef.current.clientHeight : 0),
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowH, virtualizer]);
  /** Scrolls sideways so column `c` is visible (the first one with the row numbers). */
  const scrollColumnIntoView = (c: number) => {
    const el = scrollRef.current;
    if (!el || c < 0 || c >= widths.length) return;
    const left = c ? numberWidth + widths.slice(0, c).reduce((a, b) => a + b, 0) : 0;
    const right = numberWidth + widths.slice(0, c + 1).reduce((a, b) => a + b, 0);
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.min(left, right - el.clientWidth);
  };
  const { currentMatch } = props;
  useEffect(() => {
    if (!currentMatch) return;
    const { row, col } = currentMatch;
    if (row < 0 || row >= rowCount || col < 0 || col >= columns.length) return;
    setSel({ r0: row, c0: col, r1: row, c1: col });
    virtualizer.scrollToIndex(row, { align: "auto" });
    scrollColumnIntoView(col);
    // Follows the match only, not the virtualizer's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMatch?.row, currentMatch?.col]);
  // Focused once the cell is selected: focusing with no selection yet selects the first cell.
  const focusRevealed = useRef(false);
  const { revealColumn } = props;
  // A grid that just mounted measures its columns first: the request waits for the widths.
  const measured = widths.length === columns.length;
  const revealedColumn = useRef<typeof revealColumn>(null);
  useEffect(() => {
    if (!revealColumn || revealedColumn.current === revealColumn || !rowCount || !measured) return;
    revealedColumn.current = revealColumn;
    const { col } = revealColumn;
    if (col < 0 || col >= columns.length) return;
    const row = sel ? sel.r1 : 0;
    setSel({ r0: row, c0: col, r1: row, c1: col });
    virtualizer.scrollToIndex(row, { align: "auto" });
    scrollColumnIntoView(col);
    focusRevealed.current = true;
    // Runs once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealColumn, measured]);
  const { revealCell } = props;
  useEffect(() => {
    if (
      !revealCell ||
      revealCell.row < 0 ||
      revealCell.row >= rowCount ||
      revealCell.col < 0 ||
      revealCell.col >= columns.length
    )
      return;
    const { row, col } = revealCell;
    setSel({ r0: row, c0: col, r1: row, c1: col });
    focusRevealed.current = true;
    virtualizer.scrollToIndex(row, { align: "center" });
    scrollColumnIntoView(col);
    // Runs once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealCell]);
  useEffect(() => {
    if (!focusRevealed.current || !sel) return;
    focusRevealed.current = false;
    scrollRef.current?.focus({ preventScroll: true });
  }, [sel]);
  const totalWidth = useMemo(() => numberWidth + widths.reduce((a, b) => a + b, 0), [numberWidth, widths]);
  const template = `${numberWidth}px ${widths.map((w) => `${w}px`).join(" ")}`;
  // Retried as columns are measured, until the content is wide enough to reach the offset.
  const pendingScrollLeft = useRef(props.initialScrollLeft);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const left = pendingScrollLeft.current;
    if (!el || !left) return;
    el.scrollLeft = left;
    if (el.scrollLeft >= left - 1) pendingScrollLeft.current = undefined;
  }, [totalWidth]);

  const selected = (r: number, c: number) => {
    if (!sel) return false;
    const n = norm(sel);
    return (r >= n.top && r <= n.bottom && c >= n.left && c <= n.right) || !!sel.rows?.includes(r);
  };

  /**
   * The wash of a plain cell under Table Color Mapping. The cell loop asks for none for a selected, matched
   * or edited cell, which keep their own colours.
   */
  const heatOfCell = (c: number, val: Cell): Heat | null => {
    if (colorMapping === "off" || !heatRange) return null;
    if (bools[c]) {
      const isTrue = val === booleanText.t;
      return booleansColored && (isTrue || val === booleanText.f)
        ? heatAt(booleanPosition(isTrue), colorMapping)
        : null;
    }
    // As in IDEA, a column without a range of its own stays plain under the whole table's range too.
    const own = heatRange.columns[c];
    if (!own) return null;
    const position = heatPosition(val, colorMappingScope === "column" ? own : heatRange.table);
    return position === null ? null : heatAt(position, colorMapping);
  };

  const shownRowNumber = (r: number): number => props.rowNumber?.(r) ?? firstRowNumber + r;
  const selectedRows = (): number[] => (sel ? rangeRows({ ...norm(sel), rows: sel.rows }) : []);
  const selectedCols = (): number[] => {
    if (!sel) return [];
    const n = norm(sel);
    return Array.from({ length: n.right - n.left + 1 }, (_, i) => n.left + i);
  };
  /** The selected cells as shown, row by row: the block's columns of every selected row (as the Aggregates panel). */
  const selectedCells = (): Cell[] => {
    if (!sel) return [];
    const n = norm(sel);
    return selectedRows().flatMap((r) =>
      Array.from({ length: n.right - n.left + 1 }, (_, i) => shownValue(n.left + i, value(r, n.left + i))),
    );
  };
  const rowSelected = (() => {
    const rows = new Set(selectedRows());
    return (r: number) => rows.has(r);
  })();

  const copy = (format: CopyFormat | SelectionFormatter, wholeRows = false) =>
    exportOrReport(() => copyCells(format, wholeRows));

  const copyCells = async (format: CopyFormat | SelectionFormatter, wholeRows: boolean) => {
    if (!sel) return;
    const n = norm(sel);
    const cols =
      wholeRows || sel.rows?.length
        ? columns.map((_, i) => i)
        : Array.from({ length: n.right - n.left + 1 }, (_, i) => n.left + i);
    const picked = selectedRows();
    const rows = picked.map((r) => cols.map((c) => value(r, c)));
    // A cut cell copies as its whole value.
    const cut = picked.flatMap((row, i) =>
      cols.flatMap((col, j) =>
        !props.isModified?.(row, col) && props.truncated?.(row, col) != null ? [{ row, col, i, j }] : [],
      ),
    );
    if (cut.length) {
      const full = await props.loadFull?.(cut);
      if (!full) return;
      cut.forEach(({ i, j }, k) => (rows[i]![j] = full[k]!));
    }
    const write = (text: string) => (props.plainText ? writeClipboardText(text) : writeGridClipboard(text, rows));
    if (typeof format === "function") {
      const text = await format(picked, cols);
      if (text) await write(text);
      return;
    }
    // Use the grid snapshot to keep row order, pending edits and full values without loading the entire page.
    if (
      format !== "tsv" &&
      format !== "tsvHeader" &&
      format !== "csv" &&
      format !== "csvHeader" &&
      format !== "onerow"
    ) {
      const text = exportData(format, {
        columns: cols.map((col) => columns[col]!),
        rows,
        table: "",
        driver: props.driver ?? "sqlite",
        rowNumber: (i) => shownRowNumber(picked[i]!),
      });
      await write(text);
      return;
    }
    const withHeader = format === "csvHeader" || format === "tsvHeader";
    const head = withHeader ? cols.map((c) => columns[c]!.name) : null;
    // One-Row lists SQL literals, so it keeps the stored values.
    const shownRows = () => rows.map((row) => row.map((v, j) => shownValue(cols[j]!, v)));
    const text =
      format === "onerow"
        ? toOneRow(rows, (v, c) =>
            sqlLiteral(v, props.driver, literalKind(props.driver, columns[cols[c]!]!.type, !!numeric[cols[c]!])),
          )
        : format === "tsv" || format === "tsvHeader"
          ? toTsv(head, shownRows())
          : toCsv(head, shownRows());
    await write(text);
  };

  const closeDialog = () => {
    setEditing(null);
    scrollRef.current?.focus();
  };

  const commit = () => {
    if (!editing) return;
    if (editing.readOnly) {
      closeDialog();
      return;
    }
    skipBlurCommit.current = true;
    const prev = value(editing.row, editing.col);
    const { type } = columns[editing.col]!;
    // A textarea turns CRLF into LF; a value that used CRLF throughout keeps it.
    const text =
      prev && prev.includes("\r\n") && !/(^|[^\r])\n/.test(prev)
        ? editing.text.replace(/\r?\n/g, "\r\n")
        : writtenCell(editing.text, type, props.driver);
    // The text it was opened with is no edit, also when the server spells the value in a way `writtenCell` does not.
    const unchanged =
      prev === null ? text === "" : text === prev || editing.text === displayedCell(prev, type, props.driver);
    if (!unchanged) onEdit?.(editing.row, editing.col, text);
    setEditing(null);
    scrollRef.current?.focus();
  };

  /** The JSON value window's Apply / Set NULL: the same pending-edit pipeline as the inline editor. */
  const commitJsonWindow = (text: string | null) => {
    if (!editing) return;
    if (text !== value(editing.row, editing.col)) onEdit?.(editing.row, editing.col, text);
    setEditing(null);
    scrollRef.current?.focus();
  };

  /** A read-only grid opens non-null and cut values in a viewer dialog. */
  const opensReadOnly = (row: number, col: number) => props.truncated?.(row, col) != null || value(row, col) !== null;

  const startEdit = (row: number, col: number, maximized = false) => {
    editLoad.current = null;
    if (row < 0 || row >= rowCount || col < 0 || col >= columns.length) return;
    if (props.rowState?.(row) === "deleted") return;
    if (!editable && !opensReadOnly(row, col)) return;
    // A cut value is read whole first: editing its start would write that back.
    if (props.truncated?.(row, col) != null && props.loadFull) {
      const token = ++editLoadSeq.current;
      editLoad.current = { token, row };
      void props.loadFull([{ row, col }]).then((full) => {
        if (!full || editLoad.current?.token !== token) return;
        editLoad.current = null;
        openEditor(row, col, full[0]!, maximized);
      });
      return;
    }
    openEditor(row, col, value(row, col), maximized);
  };

  const openEditor = (row: number, col: number, cell: Cell, maximized: boolean) => {
    const {
      rowCount: liveRows,
      columns: liveCols,
      editable: liveEditable,
      rowState: liveRowState,
    } = liveEditRef.current;
    if (row < 0 || row >= liveRows || col < 0 || col >= liveCols.length || liveRowState?.(row) === "deleted") return;
    if (!liveEditable && cell === null) return;
    const text = displayedCell(cell, liveCols[col]!.type, props.driver) ?? "";
    // JSON cells (type or content) edit in the JSON value editor when the dialog opens (#2333).
    const json = isJsonValue(liveCols[col]?.type ?? "", cell);
    // A row drawn partly under a floating pager is edited clear of it.
    virtualizer.scrollToIndex(row, { align: "auto" });
    setEditing({
      row,
      col,
      text,
      json,
      dialog: !liveEditable || maximized || text.length > CELL_PREVIEW_LIMIT || hasLineBreak(text),
      readOnly: !liveEditable,
    });
  };

  /** The select editor's pick: values are final, so it commits at once (Escape still cancels). */
  const pickSelect = (v: string) => {
    if (!editing) return;
    onEdit?.(editing.row, editing.col, v === NULL_INPUT ? null : v);
    setEditing(null);
    scrollRef.current?.focus();
  };

  const toggleBoolean = (r: number, c: number, lit: BooleanLiterals) => {
    if (!onEdit || props.rowState?.(r) === "deleted") return;
    onEdit(r, c, value(r, c) === lit.t ? lit.f : lit.t);
  };

  /** Ctrl/⌘-selected rows stay whole even if Shift narrows the lead block. */
  function* editableRows() {
    if (!sel) return;
    const block = norm(sel);
    const wholeRows = new Set(sel.rows);
    for (const r of selectedRows()) {
      const state = props.rowState?.(r);
      if (state === "deleted") continue;
      const { left, right } = wholeRows.has(r) ? { left: 0, right: columns.length - 1 } : block;
      yield { r, left, right, inserted: state === "inserted" };
    }
  }

  const nullOk = () => {
    for (const { left, right } of editableRows())
      for (let c = left; c <= right; c++) if (columns[c]!.nullable === false) return false;
    return true;
  };
  const defaultable = () => {
    for (const { left, right, inserted } of editableRows()) {
      if (inserted) {
        if (!props.onResetCell) return false;
        continue;
      }
      for (let c = left; c <= right; c++) {
        const d = columns[c]!.default;
        if (d == null || defaultLiteralOf(d, props.driver) === null) return false;
      }
    }
    return true;
  };
  const setNulls = () => {
    if (!onEdit) return;
    for (const { r, left, right } of editableRows()) for (let c = left; c <= right; c++) onEdit(r, c, null);
  };
  const setDefaults = () => {
    if (!onEdit) return;
    for (const { r, left, right, inserted } of editableRows()) {
      for (let c = left; c <= right; c++) {
        if (inserted) {
          // An added row's untouched cells are omitted from the INSERT: the DB default applies.
          props.onResetCell?.(r, c);
          continue;
        }
        const d = columns[c]!.default;
        const literal = d != null ? defaultLiteralOf(d, props.driver) : null;
        if (literal !== null) onEdit(r, c, bools[c] ? toBooleanLiteral(literal, props.driver) : literal);
      }
    }
  };
  const jsonWindowChanged = editing?.dialog && editing.json && editing.text !== (value(editing.row, editing.col) ?? "");

  const cellActions = useRef<CellActions>(null!);
  useLayoutEffect(() => {
    const canEdit = () =>
      !!editable && !!onEdit && !!sel && !editing && selectedRows().some((r) => props.rowState?.(r) !== "deleted");
    const actions: CellActions = {
      canToggle: () => canEdit() && !!bools[sel!.c1] && props.rowState?.(sel!.r1) !== "deleted",
      canSetNull: () => canEdit() && nullOk(),
      canSetDefault: () => canEdit() && defaultable(),
      canFilter: () => !!props.onFilter && !!sel && !editing,
      toggle: () => {
        if (actions.canToggle()) toggleBoolean(sel!.r1, sel!.c1, booleanLiterals(props.driver));
      },
      setNull: () => {
        if (actions.canSetNull()) setNulls();
      },
      setDefault: () => {
        if (actions.canSetDefault()) setDefaults();
      },
      filter: () => {
        if (!actions.canFilter()) return;
        scrollColumnIntoView(sel!.c1);
        const anchor = scrollRef.current?.querySelectorAll<HTMLElement>("[data-column-filter]")[sel!.c1];
        if (anchor) props.onFilter!(sel!.c1, anchor);
      },
      canEditCell: () => {
        if (!canEdit()) return false;
        const n = norm(sel!);
        return n.top === n.bottom && n.left === n.right && props.rowState?.(n.top) !== "deleted";
      },
      editCell: () => {
        if (actions.canEditCell()) startEdit(sel!.r1, sel!.c1);
      },
      hasSelection: () => !!sel && !editing,
      canPaste: () => !!props.onPasteRows && canEdit(),
      paste: async () => {
        if (!actions.canPaste()) return;
        let text: string | null;
        try {
          text = await readClipboardPlainText();
        } catch {
          notifications().notify({ level: "error", title: tx("Cannot read the clipboard") });
          return;
        }
        // Clipboard permission prompts can outlive the selection that opened the menu.
        const current = liveEditRef.current;
        if (
          text &&
          scrollRef.current &&
          current.sel === sel &&
          current.columns === columns &&
          cellActions.current.canPaste()
        )
          await pasteText(text);
      },
      copy: (kind) => {
        if (!actions.hasSelection()) return;
        if (kind === "rowsTsv") copy("tsvHeader", true);
        else if (kind === "rowsCsv") copy("csvHeader", true);
        else copy(kind);
      },
      canCopyReference: (column) => {
        if (!props.columnReference || !sel || editing) return false;
        const col = column ?? (sel.wholeRows ? null : sel.c1);
        return col !== null && col >= 0 && col < columns.length;
      },
      copyReference: (column) => {
        if (!actions.canCopyReference(column) || !props.columnReference || !sel) return;
        const col = column ?? (sel.wholeRows ? null : sel.c1);
        if (col === null) return;
        const info = columns[col];
        if (!info) return;
        const text = props.columnReference(info.name);
        if (text) void writeClipboardText(text);
      },
      selectedRows: () => (props.loadedRow ? selectedRows().map(props.loadedRow) : selectedRows()),
      aggregates: () => (sel ? aggregates(selectedCells()) : null),
      selection: () => {
        if (!sel) return null;
        const rows = selectedRows();
        const { left, right } = norm(sel);
        return {
          cells: rows.length * (right - left + 1),
          rows: rows.length,
          row: shownRowNumber(rows[0]!),
          column: left + 1,
        };
      },
      showAggregates: props.onShowAggregates,
    };
    Object.assign((cellActions.current ??= {} as CellActions), actions);
  });
  useEffect(() => registerCellGrid(scrollRef.current!, cellActions.current), []);
  // `value` changes with the caller's data, not when the grid itself renders (scrolling).
  useEffect(() => cellGridChanged(cellActions.current), [sel, value, columns, rowCount]);

  const copySelection = () => {
    if (!sel) return;
    void copy(copyFormat);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copySelection();
      return;
    }
    if (mod && e.key.toLowerCase() === "f" && props.onFind) {
      e.preventDefault();
      props.onFind();
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      if (rowCount && columns.length)
        setSel({ r0: 0, c0: 0, r1: rowCount - 1, c1: columns.length - 1, wholeRows: true });
      return;
    }
    if (!sel) return;
    if ((e.key === "Enter" || e.key === "F2") && (editable || opensReadOnly(sel.r1, sel.c1))) {
      e.preventDefault();
      startEdit(sel.r1, sel.c1, e.key === "Enter" && e.shiftKey);
      return;
    }
    if (e.key === "Tab") {
      // IDEA's tables: Tab moves between cells, leaving the grid after the last one.
      const next = mod || e.altKey ? null : nextCell(sel.r1, sel.c1, e.shiftKey ? -1 : 1);
      if (!next) return;
      e.preventDefault();
      moveTo(next[0], next[1], false);
      return;
    }
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
    };
    const m = moves[e.key];
    if (!m) return;
    e.preventDefault();
    moveTo(
      Math.max(0, Math.min(rowCount - 1, sel.r1 + m[0])),
      Math.max(0, Math.min(columns.length - 1, sel.c1 + m[1])),
      e.shiftKey,
    );
  };

  /** The cell Tab (`step` 1) or Shift+Tab (-1) goes to, row by row; null past either end. */
  const nextCell = (r: number, c: number, step: 1 | -1): [number, number] | null => {
    const i = Math.min(r, rowCount - 1) * columns.length + c + step;
    return i < 0 || i >= rowCount * columns.length ? null : [Math.floor(i / columns.length), i % columns.length];
  };

  const moveTo = (r: number, c: number, extend: boolean) => {
    setSel(extend && sel ? { ...sel, r1: r, c1: c, wholeRows: false } : { r0: r, c0: c, r1: r, c1: c });
    virtualizer.scrollToIndex(r, { align: "auto" });
    scrollColumnIntoView(c);
  };

  /** Focus from a click lands on the clicked cell; from the keyboard, on the first cell. */
  const pointerFocus = useRef(false);
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || pointerFocus.current || sel || editing) return;
    if (rowCount && columns.length) moveTo(0, 0, false);
  };

  const onCellMouseDown = (e: MouseEvent, r: number, c: number) => {
    if (e.button !== 0) {
      if (!selected(r, c)) setSel({ r0: r, c0: c, r1: r, c1: c });
      return;
    }
    if (editing) commit();
    e.preventDefault();
    scrollRef.current?.focus();
    dragging.current = "cells";
    setSel(e.shiftKey && sel ? { ...sel, r1: r, c1: c, wholeRows: false } : { r0: r, c0: c, r1: r, c1: c });
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (editing || !editable || !onEdit || !sel) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    void pasteText(text, e.clipboardData);
  };

  const pasteText = async (text: string, transfer?: DataTransfer) => {
    if (editing || !editable || !onEdit || !sel) return;
    const { top, bottom: selectionBottom, left, right: selectionRight } = norm(sel);
    const snapshot = props.onPasteRows ? gridClipboardRows(text, transfer) : null;
    const copied = snapshot instanceof Promise ? await snapshot : snapshot;
    if (snapshot instanceof Promise) {
      const current = liveEditRef.current;
      if (!scrollRef.current || current.sel !== sel || current.columns !== columns || !cellActions.current.canPaste())
        return;
    }
    let selectedColumns = selectionRight - left + 1;
    if (
      !copied &&
      props.pasteInsertTarget &&
      top === selectionBottom &&
      !sel.rows?.some((row) => row !== top) &&
      props.rowState?.(top) === "inserted"
    ) {
      const insert = parseInsertPaste(
        text,
        props.driver ?? "sqlite",
        props.pasteInsertTarget,
        props.pasteInsertColumns ?? columns.map((c) => c.name),
      );
      if (insert.kind === "row") {
        columns.forEach((column, col) => {
          if (insert.values.has(column.name))
            onEdit(top, col, writtenCell(insert.values.get(column.name)!, column.type, props.driver));
        });
        return;
      }
      // Rejected INSERT statements contain commas too. Keep each statement as text.
      if (insert.kind === "invalid") selectedColumns = 1;
    }
    const available = columns.length - left;
    const rows = copied ?? parseGridPaste(text, selectedColumns);
    if (props.onPasteRows && rows.some((cells) => cells.length > available)) {
      notifications().notify({
        level: "warning",
        title: tx("Not enough columns to paste all values."),
        key: "db-grid-paste-width",
        suppressGroupAction: false,
        system: false,
      });
      return;
    }
    if (props.onPasteRows && rows.length === 1 && rows[0]!.length === 1) {
      // A scalar fills the selection. Ctrl-selected whole rows may start before the lead block.
      const scalar = rows[0]![0]!;
      const batches = new Map<number, GridEditRow[]>();
      for (const { r, left: start, right: end } of editableRows()) {
        const values = columns.slice(start, end + 1).map((column) => writtenCell(scalar, column.type, props.driver));
        const batch = batches.get(start) ?? [];
        batch.push({ row: r, values });
        batches.set(start, batch);
      }
      if (batches.size) notifications().expire?.("db-grid-paste-width");
      for (const [start, batch] of batches) props.onPasteRows(start, batch);
      return;
    }
    let bottom = top;
    let right = left;
    const batch: GridEditRow[] = [];
    rows.forEach((cells, dr) => {
      const row = top + dr;
      if (row >= rowCount ? !props.onPasteRows : props.rowState?.(row) === "deleted") return;
      const values = cells
        .slice(0, available)
        .map((cell, dc) => writtenCell(cell, columns[left + dc]!.type, props.driver));
      if (props.onPasteRows) batch.push({ row, values });
      else values.forEach((cell, dc) => onEdit(row, left + dc, cell));
      bottom = row;
      right = Math.max(right, left + values.length - 1);
    });
    if (batch.length) {
      notifications().expire?.("db-grid-paste-width");
      props.onPasteRows?.(left, batch);
    }
    setSel({ r0: top, c0: left, r1: bottom, c1: right });
  };

  const onRowNumberMouseDown = (e: MouseEvent, r: number) => {
    if (e.button !== 0) {
      if (!sel || !selected(r, 0)) setSel({ r0: r, c0: 0, r1: r, c1: columns.length - 1, wholeRows: true });
      return;
    }
    if (editing) commit();
    e.preventDefault();
    scrollRef.current?.focus();
    dragging.current = "rows";
    setSel(rowNumberClick(sel, r, columns.length - 1, { shift: e.shiftKey, add: hasPrimaryModifier(e) }));
  };

  const referenceTarget = (column: number): CopyReferenceTarget => ({
    canCopyReference: () => cellActions.current.canCopyReference(column),
    copyReference: () => cellActions.current.copyReference(column),
  });

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (!sel) return;
    const cell = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-cell-col]") : null;
    const hitCol = cell ? Number(cell.dataset.cellCol) : NaN;
    const target = Number.isInteger(hitCol) ? referenceTarget(hitCol) : cellActions.current;
    const items: MenuItem[] = [
      { label: "Copy", shortcut: formatBinding(hostBinding("Meta+C")), run: copySelection },
      ...(editable && props.onPasteRows
        ? [{ kind: "action" as const, action: "db.pasteCells", arg: cellActions.current }]
        : []),
      {
        label: "Copy as",
        submenu: [
          ...Object.entries(COPY_AS).flatMap(([format, { id, label }]): MenuItem[] => [
            // Delimited text comes first, the user's own formats last of it; the other formats start at JSON.
            ...(format === "json"
              ? [
                  ...exportFormats().flatMap(({ id: own, label: name }) =>
                    isOwnFormat(own) ? [{ label: name, verbatim: true, run: () => copy(own) }] : [],
                  ),
                  { kind: "separator" } as const,
                ]
              : []),
            { kind: "action", action: id, label, arg: cellActions.current },
          ]),
          ...(() => {
            const more = props.copyAs?.(copy) ?? [];
            return more.length ? [{ kind: "separator" } as const, ...more] : [];
          })(),
        ],
      },
      ...(props.columnReference ? [{ kind: "action" as const, action: "db.copyReference", arg: target }] : []),
      { kind: "action", action: "db.copyWithHeader", arg: cellActions.current },
      { kind: "action", action: "db.copyRowsAsTsv", arg: cellActions.current },
      { kind: "action", action: "db.copyRowsAsCsv", arg: cellActions.current },
      aggregateMenu(cellActions.current),
    ];
    if (editable && onEdit) {
      items.push(
        { kind: "separator" },
        { kind: "action", action: "db.editCell", arg: cellActions.current },
        ...(props.plainText
          ? []
          : ([
              { kind: "action", action: "db.setCellNull", arg: cellActions.current },
              { kind: "action", action: "db.setCellDefault", arg: cellActions.current },
            ] as const)),
      );
    }
    if (props.onFilter) {
      items.push({ kind: "separator" }, { kind: "action", action: "db.localFilter", arg: cellActions.current });
    }
    const extra = rowMenu?.(selectedRows(), selectedCols()) ?? [];
    if (extra.length) items.push({ kind: "separator" }, ...extra);
    showContextMenu(e, items);
  };

  const startHeaderDrag = (e: MouseEvent, col: number) => {
    const grid = scrollRef.current;
    if (e.button !== 0 || !movable || !grid) return;
    e.preventDefault();
    e.stopPropagation();
    cancelColumnDrag.current?.();
    // Detaching or docking moves the live grid between documents without remounting it.
    const view = grid.ownerDocument.defaultView ?? window;
    const controller = new view.AbortController();
    const { signal } = controller;
    const startX = e.clientX;
    const startScroll = grid.scrollLeft;
    const bounds = grid.getBoundingClientRect();
    const width = widths[col]!;
    const viewportWidth = grid.clientWidth;
    const left = numberWidth + widths.slice(0, col).reduce((a, b) => a + b, 0);
    let target: number | null = null;
    let frame = 0;
    let x = startX;

    // Hit-test the original slots. Animated headers can slide under a stationary pointer.
    const columnAt = (clientX: number) => {
      let offset = clientX - bounds.left + grid.scrollLeft - numberWidth;
      for (let i = 0; i < widths.length; i++) {
        offset -= widths[i]!;
        if (offset < 0) return i;
      }
      return widths.length - 1;
    };
    const update = () => {
      const delta = x - startX + grid.scrollLeft - startScroll;
      const offset = Math.max(numberWidth - left, Math.min(totalWidth - left - width, delta));
      grid.style.setProperty("--column-offset", `${offset}px`);
      const to = columnAt(x);
      if (to !== target) {
        target = to;
        setColumnDrag({ from: col, to });
      }
    };
    // Keep scrolling at the edge even when the pointer stops moving.
    let speed = 0;
    const scroll = () => {
      frame = 0;
      const before = grid.scrollLeft;
      grid.scrollLeft += speed;
      if (grid.scrollLeft !== before) {
        update();
        frame = view.requestAnimationFrame(scroll);
      }
    };
    const move = (ev: PointerEvent) => {
      x = ev.clientX;
      if (target === null && Math.abs(x - startX) < 4) return;
      update();
      if (totalWidth <= viewportWidth) return;
      const edge = x - bounds.left;
      const distance = Math.min(0, edge - numberWidth - 24) + Math.max(0, edge - viewportWidth + 24);
      const inside = ev.clientY >= bounds.top && ev.clientY <= bounds.bottom && edge >= 0 && edge <= viewportWidth;
      speed = inside ? Math.max(-14, Math.min(14, distance / 2)) : 0;
      if (speed && !frame) frame = view.requestAnimationFrame(scroll);
    };
    const cancel = () => {
      controller.abort();
      view.cancelAnimationFrame(frame);
      grid.style.removeProperty("--column-offset");
      setColumnDrag(null);
      cancelColumnDrag.current = null;
    };
    const key = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };
    const up = (ev: PointerEvent) => {
      cancel();
      const inside =
        ev.clientX >= bounds.left &&
        ev.clientX <= bounds.right &&
        ev.clientY >= bounds.top &&
        ev.clientY <= bounds.bottom;
      if (!inside) return;
      if (target === null) {
        onSort?.(columns[col]?.name ?? "", ev.shiftKey);
        return;
      }
      const to = columnAt(ev.clientX);
      if (to !== col) props.onMoveColumn?.(col, to);
    };
    cancelColumnDrag.current = cancel;
    view.addEventListener("pointermove", move, { signal });
    view.addEventListener("pointerup", up, { signal });
    view.addEventListener("pointercancel", cancel, { signal });
    view.addEventListener("blur", cancel, { signal });
    view.addEventListener("keydown", key, { capture: true, signal });
  };

  const startResize = (e: MouseEvent, col: number) => {
    e.preventDefault();
    e.stopPropagation();
    const releaseCursor = lockDragCursor("col-resize");
    const startX = e.clientX;
    const start = widths[col] ?? 100;
    const move = (ev: globalThis.MouseEvent) => {
      if (!(ev.buttons & 1)) return up();
      setWidths((w) => w.map((x, i) => (i === col ? Math.max(40, start + ev.clientX - startX) : x)));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      releaseCursor();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const dialogTitle = editing?.dialog
    ? editing.readOnly
      ? tx`Value of ${columns[editing.col]!.name}`
      : tx`Edit ${columns[editing.col]!.name}`
    : "";

  return (
    <div
      ref={scrollRef}
      className={clsx(styles.grid, striped && styles.gridStriped, columnDrag && styles.columnDragging)}
      style={columnDrag ? ({ "--column-width": `${widths[columnDrag.from]}px` } as CSSProperties) : undefined}
      tabIndex={0}
      role="grid"
      data-db-cell-grid=""
      aria-label={props["aria-label"] ?? "Results"}
      aria-rowcount={rowCount}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onMouseDownCapture={() => {
        pointerFocus.current = true;
        setTimeout(() => (pointerFocus.current = false));
      }}
      onScroll={(e) => {
        props.onHorizontalScroll?.(e.currentTarget.scrollLeft);
        if (props.onReachEnd) {
          const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
          if (scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 160) props.onReachEnd();
        }
      }}
      onPaste={onPaste}
      onContextMenu={onContextMenu}
    >
      {editing?.dialog && editing.json && (
        <JsonValueWindow
          title={dialogTitle}
          readOnly={editing.readOnly}
          initial={jsonWindowChanged ? editing.text : initialJsonText(editing.text)}
          baseline={jsonWindowChanged ? (value(editing.row, editing.col) ?? "") : undefined}
          validate={isJsonColumn(columns[editing.col]!.type)}
          emptyIsNull={value(editing.row, editing.col) === null}
          onClose={closeDialog}
          onApply={(text) => commitJsonWindow(text)}
          onSetNull={() => commitJsonWindow(null)}
        />
      )}
      {editing?.dialog && !editing.json && (
        <Dialog
          open
          title={dialogTitle}
          width={720}
          onClose={closeDialog}
          buttons={
            editing.readOnly
              ? [
                  { label: "Copy", onClick: () => void writeClipboardText(editing.text) },
                  { label: "Close", role: "cancel", onClick: closeDialog },
                ]
              : [
                  { label: "Cancel", role: "cancel", onClick: closeDialog },
                  { label: "Apply", role: "default", onClick: commit },
                ]
          }
        >
          <textarea
            className={styles.largeCellEditor}
            aria-label={dialogTitle}
            value={editing.text}
            readOnly={editing.readOnly}
            spellCheck={false}
            wrap="soft"
            onContextMenu={(e) => e.stopPropagation()}
            onChange={editing.readOnly ? undefined : (e) => setEditing({ ...editing, text: e.target.value })}
            onKeyDown={(e) => {
              // Keys stay out of the grid around the dialog, so Escape (the dialog's Cancel) is handled here.
              e.stopPropagation();
              if (e.key === "Escape" && !isImeKey(e.nativeEvent)) {
                e.preventDefault();
                closeDialog();
                return;
              }
              if (!editing.readOnly && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                commit();
              }
            }}
          />
        </Dialog>
      )}
      <div
        className={styles.gridInner}
        style={{ width: totalWidth, height: virtualizer.getTotalSize() + rowH + endRoom }}
      >
        <div
          className={clsx(styles.gridRow, styles.gridHeader)}
          style={{ gridTemplateColumns: template, height: rowH }}
          role="row"
        >
          <div
            className={styles.rowNumber}
            title={tx("Select All")}
            onMouseDown={(e) => {
              // The corner selects the whole grid, like ⌘/Ctrl+A (#11362).
              if (e.button !== 0) return;
              e.preventDefault();
              scrollRef.current?.focus();
              if (rowCount && columns.length)
                setSel({ r0: 0, c0: 0, r1: rowCount - 1, c1: columns.length - 1, wholeRows: true });
            }}
          />
          {columns.map((c, ci) => {
            const s = sort?.find((k) => k.column === c.name);
            return (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- SQL aliases can repeat; cells and selection use column positions
                key={ci}
                role="columnheader"
                data-col-index={ci}
                data-movable={movable ? "" : undefined}
                onMouseDown={(e) => startHeaderDrag(e, ci)}
                onClick={(e) => {
                  e.stopPropagation();
                  // A movable header sorts when it is released where it was pressed.
                  if (!movable) onSort?.(c.name, e.shiftKey);
                }}
                className={clsx(styles.headerCell, onSort && styles.sortable, columnClass(ci))}
                title={
                  `${c.name}: ${c.type}` +
                  (c.comment?.trim() ? `\n${c.comment}` : "") +
                  (onSort ? `\nClick to sort, ${formatBinding("Shift")}-click to add to the sort` : "") +
                  (movable ? "\nDrag onto another header to move the column before it" : "")
                }
              >
                <Icon name={columnIcon(c)} size={16} className={styles.headerIcon} />
                <span className={styles.headerName}>{c.name}</span>
                {props.onFilter && (
                  <button
                    type="button"
                    data-column-filter=""
                    // Not a Tab stop, like IDEA's table header: Tab past the last cell leaves the grid.
                    // The keyboard opens it with the Local Filter action.
                    tabIndex={-1}
                    className={clsx(styles.headerFilter, props.filtered?.(ci) && styles.headerFilterOn)}
                    aria-label={`Filter ${c.name}`}
                    title={tx("Local filter")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onFilter?.(ci, e.currentTarget);
                    }}
                  >
                    <Icon name="filter" size={12} />
                  </button>
                )}
                {s ? (
                  <Icon name={s.descending ? "arrow-down" : "arrow-up"} size={12} className={styles.headerSort} />
                ) : (
                  onSort && <Icon name="db-sort" size={16} className={styles.headerSort} />
                )}
                <span
                  className={styles.resizer}
                  onMouseDown={(e) => startResize(e, ci)}
                  onClick={(e) => e.stopPropagation()}
                />
              </div>
            );
          })}
        </div>
        {virtualizer.getVirtualItems().map((v) => {
          const r = v.index;
          const state = props.rowState?.(r) ?? null;
          return (
            <div
              key={v.key}
              role="row"
              className={clsx(
                styles.gridRow,
                striped && r % 2 === 1 && styles.rowStripe,
                rowSelected(r) && styles.rowCurrent,
                state === "deleted" && styles.rowDeleted,
                state === "inserted" && styles.rowInserted,
              )}
              style={{ gridTemplateColumns: template, height: rowH, transform: `translateY(${v.start + rowH}px)` }}
            >
              <div
                className={clsx(styles.rowNumber, rowSelected(r) && styles.rowNumberSelected)}
                onMouseDown={(e) => onRowNumberMouseDown(e, r)}
                onMouseEnter={() => {
                  if (dragging.current === "rows")
                    setSel((s) => {
                      const b = boundSelection(s, rowCount, columns.length);
                      return b ? { ...b, r1: r } : null;
                    });
                }}
              >
                {state === "inserted" ? "+" : shownRowNumber(r)}
              </div>
              {columns.map((col, c) => {
                if (editing && !editing.dialog && editing.row === r && editing.col === c) {
                  const lit = bools[c] ? booleanLiterals(props.driver) : null;
                  const values = enums[c];
                  const cell = value(editing.row, editing.col);
                  // A cell that is NULL in a NOT NULL column (a pending edit) is anomalous: plain editor.
                  if ((lit || values) && !(cell === null && col.nullable === false)) {
                    const options: Array<{ value: string; label: string }> = [];
                    const known = (v: string) => options.some((o) => o.value === v);
                    if (lit) options.push({ value: lit.t, label: tx("true") }, { value: lit.f, label: tx("false") });
                    else for (const v of values!) if (!known(v)) options.push({ value: v, label: v });
                    // A value the editor doesn't offer stays selectable instead of silently changing on commit.
                    if (cell !== null && !known(cell)) options.unshift({ value: cell, label: cell });
                    if (col.nullable !== false) options.push({ value: NULL_INPUT, label: "NULL" });
                    return (
                      <CellSelect
                        // oxlint-disable-next-line react/no-array-index-key -- SQL aliases can repeat; the editor belongs to this column position
                        key={c}
                        label={tx`Edit ${col.name}`}
                        value={cell === null ? NULL_INPUT : cell}
                        options={options}
                        onChoose={pickSelect}
                        onClose={() => {
                          setEditing(null);
                          scrollRef.current?.focus();
                        }}
                      />
                    );
                  }
                  return (
                    <input
                      // oxlint-disable-next-line react/no-array-index-key -- SQL aliases can repeat; the editor belongs to this column position
                      key={c}
                      className={styles.cellEditor}
                      data-cell-editor=""
                      autoFocus
                      aria-label={`Edit ${columns[c]!.name}`}
                      value={editing.text}
                      onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                      onBlur={() => {
                        if (!skipBlurCommit.current) commit();
                      }}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter" && e.shiftKey) {
                          // A line break can't be typed in a single-line field: continue in the multi-line editor.
                          e.preventDefault();
                          skipBlurCommit.current = true;
                          setEditing({ ...editing, dialog: true });
                          return;
                        }
                        if (e.key === "Enter") commit();
                        if (e.key === "Tab") {
                          // Like IDEA's table editor: Tab commits and selects the next cell.
                          e.preventDefault();
                          const next = nextCell(editing.row, editing.col, e.shiftKey ? -1 : 1);
                          commit();
                          if (next) moveTo(next[0], next[1], false);
                        }
                        if (e.key === "Escape") {
                          skipBlurCommit.current = true;
                          setEditing(null);
                          scrollRef.current?.focus();
                        }
                      }}
                    />
                  );
                }
                const val = value(r, c);
                const isSelected = selected(r, c);
                const isMatch = !!props.isMatch?.(r, c);
                const isModified = !!props.isModified?.(r, c);
                // A selected, matched or edited cell keeps that colour: no wash and no NULL colours of the scheme.
                const plain = !isSelected && !isMatch && !isModified && state === null;
                const heat = plain ? heatOfCell(c, val) : null;
                const cut = props.truncated?.(r, c) ?? null;
                const [shown, total] = [val?.length ?? 0, cut ?? 0];
                // Boolean cells show a checkbox while the grid is editable (DataGrip); Space toggles too.
                const lit =
                  editable && onEdit && bools[c] && state !== "deleted" ? booleanLiterals(props.driver) : null;
                return (
                  <div
                    // oxlint-disable-next-line react/no-array-index-key -- SQL aliases can repeat; cells and selection use column positions
                    key={c}
                    role="gridcell"
                    data-cell-col={c}
                    aria-selected={isSelected}
                    className={clsx(
                      styles.cell,
                      columnClass(c),
                      numeric[c] && styles.cellNumber,
                      heat && HEAT_CLASS[heat.end],
                      plain && val === null && styles.cellNull,
                      isMatch && styles.cellMatch,
                      currentMatch?.row === r && currentMatch.col === c && styles.cellMatchCurrent,
                      isSelected && styles.cellSelected,
                      isModified && styles.cellModified,
                    )}
                    style={
                      heat ? ({ "--heat": `${Math.round(heat.intensity * 100) / 100}` } as CSSProperties) : undefined
                    }
                    onMouseDown={(e) => onCellMouseDown(e, r, c)}
                    onMouseEnter={() => {
                      if (dragging.current === "cells")
                        setSel((s) => {
                          const b = boundSelection(s, rowCount, columns.length);
                          return b ? { ...b, r1: r, c1: c } : null;
                        });
                      else if (dragging.current === "rows")
                        setSel((s) => {
                          const b = boundSelection(s, rowCount, columns.length);
                          return b ? { ...b, r1: r } : null;
                        });
                    }}
                    onDoubleClick={() => startEdit(r, c)}
                    title={
                      cut !== null
                        ? tx`Only the first ${shown} of ${total} characters are shown. Double-click to load the whole value.`
                        : val != null && val.length > 40
                          ? val.slice(0, 2000)
                          : undefined
                    }
                  >
                    {cut !== null && (
                      <span className={styles.cellCutMark}>
                        <T>truncated</T>
                      </span>
                    )}
                    {lit ? (
                      <>
                        <span
                          onMouseDown={(e) => {
                            e.stopPropagation();
                            setSel({ r0: r, c0: c, r1: r, c1: c });
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            tabIndex={-1}
                            className={styles.cellCheckbox}
                            aria-label={tx`Toggle ${columns[c]!.name}`}
                            checked={val === lit.t}
                            indeterminate={val === null}
                            onChange={() => {
                              toggleBoolean(r, c, lit);
                              scrollRef.current?.focus();
                            }}
                          />
                        </span>
                        {val === null ? (
                          <span className={styles.null}>&lt;null&gt;</span>
                        ) : (
                          cellText(displayed(shownValue(c, val), !!numeric[c]))
                        )}
                      </>
                    ) : val === null ? (
                      <span className={styles.null}>&lt;null&gt;</span>
                    ) : (
                      cellText(displayed(shownValue(c, val), !!numeric[c]))
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CellSelect({
  label,
  value,
  options,
  onChoose,
  onClose,
}: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChoose(value: string): void;
  onClose(): void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <div ref={anchor} role="gridcell" className={styles.cellEditor}>
      {options.find((o) => o.value === value)?.label}
      <Popup open anchor={anchor} onClose={onClose} matchWidth role="presentation">
        <SelectListbox
          value={value}
          options={options.map((o) => ({ ...o, verbatim: true }))}
          onChoose={onChoose}
          aria-label={label}
        />
      </Popup>
    </div>
  );
}

/** Copy Aggregation Result › each aggregate the selection has (Sum of text has none), with its value. */
function aggregateMenu(grid: CellActions): MenuItem {
  const a = grid.hasSelection() ? grid.aggregates() : null;
  const submenu: MenuItem[] = a
    ? AGGREGATE_ROWS.flatMap(([label, key]) => {
        const text = aggregateText(a, key);
        return text === null
          ? []
          : [{ label: `${tx(label)}: ${text}`, verbatim: true, run: () => copyAggregate(grid, key) }];
      })
    : [];
  return { label: "Copy Aggregation Result", disabled: !submenu.length, submenu };
}
