/**
 * A data grid with IDEA's result-view extras, shared by console results and
 * the table editor: the header's local filter (values of the loaded rows),
 * client-side sorting when the caller does not sort on the server, and the
 * Record / Value / Aggregates side panel following the selection.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { notifications } from "@/workbench/contributions";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import type { GroupImperativeHandle } from "react-resizable-panels";
import { create } from "zustand";
import {
  Button,
  Checkbox,
  Icon,
  IconButton,
  Input,
  Menu,
  Popup,
  SearchField,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  T,
  type MenuItem,
  type SelectOption,
} from "@/ui";
import { useFloatingPager } from "./floatingPager";
import {
  SQL_FORMATS,
  availableFormat,
  exportData,
  exportFormats,
  exportOrReport,
  selectionWhere,
  type ExportData,
  type ExportFormat,
} from "./export";
import {
  boundRange,
  Grid,
  rangeRows,
  useEditingReport,
  type CopyFormat,
  type GridColumn,
  type GridProps,
  type SelectionFormatter,
  type GridRange,
} from "./Grid";
import type { Cell } from "./model";
import { columnIcon } from "./nodes";
import {
  AGGREGATE_ROWS,
  aggregateText,
  aggregates,
  cellMatcher,
  distinctValues,
  findCells,
  rowMatches,
  toggleFilterValue,
  visibleRows,
  type LocalFilter,
  type LocalSort,
  type SearchOptions,
} from "./resultView";
import {
  COLUMN_SKIPS,
  openDialog,
  skippedColumns,
  TABLE_COLOR_MAPPING_SCOPES,
  TABLE_COLOR_MAPPINGS,
  toggleSkippedColumns,
} from "./store";
import { hasLineBreak } from "./cellPreview";
import { cellFormat, displayedCell, writtenCell } from "./cellEditors";
import {
  initialJsonText,
  isJsonColumn,
  isJsonValue,
  jsonErrorOf,
  JSON_INLINE_LIMIT,
  type JsonError,
} from "./jsonValue";
import { JsonValueEditor, JsonValueWindow, type JsonEditorApi } from "./JsonValueEditor";
import styles from "./Database.module.css";
import { tx, txNumber, txPart } from "@/platform/i18n";
import type { CsvFormat_Serialize as CsvFormat } from "@/platform/ipc";
import { formatBinding } from "@/platform/keymap";
import { useProject } from "@/platform/project";

export type DataPanel = "record" | "value" | "aggregates";

/** Header variants are for direct copies. File exports use the separate column headers option. */
export type ExtractorFormat = ExportFormat | "csvHeader" | "tsvHeader";

interface ExtractorGroup {
  label: string;
  items: ReadonlyArray<{ id: ExtractorFormat; label: string; own?: CsvFormat }>;
  switches?: typeof COLUMN_SKIPS;
  /** Ends with the row that opens the dialog of the user's own formats. */
  configure?: true;
}
const CONFIGURE_CSV = { label: "Configure CSV Formats…", run: () => openDialog({ kind: "csvFormats" }) };

/** Share groups so the toolbar and context menu list the same formats in the same order. */
export function extractorGroups(settings?: unknown): ExtractorGroup[] {
  const formats = exportFormats(settings);
  return [
    { label: "SQL", items: formats.filter((format) => format.sql), switches: COLUMN_SKIPS },
    {
      label: "Delimited text",
      items: formats.flatMap((format): ExtractorGroup["items"] => {
        if (format.id === "csv") return [format, { id: "csvHeader", label: "CSV with header" }];
        if (format.id === "tsv") return [format, { id: "tsvHeader", label: "TSV with header" }];
        return format.separator ? [format] : [];
      }),
      configure: true,
    },
    { label: "Other formats", items: formats.filter(({ sql, separator }) => !sql && !separator) },
  ];
}

/** A tab's extractor: CSV until another is chosen, and again once the chosen format is deleted. */
export function useExtractor() {
  const [chosen, setExtractor] = useState<ExtractorFormat>("csv");
  return [useProject((s) => availableFormat(chosen, s.settings)), setExtractor] as const;
}

/** The export dialog treats CSV and TSV as file types and controls headers separately. */
function fileFormat(format: ExtractorFormat): ExportFormat {
  if (format === "csvHeader") return "csv";
  if (format === "tsvHeader") return "tsv";
  return format;
}

/** The Export button's menu: the Export Data dialog (with the toolbar's extractor), then IDEA's quick Copy as… extractors. */
export function exportMenu(data: ExportData, source: string, extractor: ExtractorFormat = "csv"): MenuItem[] {
  const format = fileFormat(extractor);
  return [
    { label: "Export Data…", icon: "export", run: () => openDialog({ kind: "export", data, source, format }) },
    { kind: "separator" },
    ...exportFormats().map((f): MenuItem => ({
      label: tx`Copy as ${f.own ? f.label : txPart(f.label)}`,
      verbatim: !!f.own,
      icon: "copy",
      run: () => void exportOrReport(() => writeClipboardText(exportData(f.id, data))),
    })),
  ];
}

/** IDEA's extractor drop-down at the right of a data toolbar ("CSV ▾"). */
export function ExtractorSelect({
  value,
  onChange,
}: {
  value: ExtractorFormat;
  onChange: (f: ExtractorFormat) => void;
}) {
  const settings = useProject((s) => s.settings);
  const skipped = skippedColumns(settings);
  const switchOf = (option: string) => COLUMN_SKIPS.find(({ setting }) => setting === option);
  return (
    <Select
      variant="ghost"
      aria-label="Data extractor"
      listClassName={styles.extractorList}
      value={value}
      options={extractorGroups(settings).flatMap(({ label, items, switches = [], configure }): SelectOption[] => [
        { value: label, label, section: true },
        ...items.map((item) => ({ value: item.id, label: item.label, verbatim: !!item.own })),
        ...(switches.length ? [{ value: `${label} switches`, label: "", section: true }] : []),
        ...switches.map((s) => ({ value: s.setting, label: s.label, checked: skipped.includes(s.generation) })),
        ...(configure
          ? [
              { value: `${label} settings`, label: "", section: true },
              { value: CONFIGURE_CSV.label, label: CONFIGURE_CSV.label },
            ]
          : []),
      ])}
      keepOpen={(v) => !!switchOf(v)}
      onChange={(v) => {
        const columns = switchOf(v);
        if (columns) void toggleSkippedColumns(columns);
        else if (v === CONFIGURE_CSV.label) CONFIGURE_CSV.run();
        else onChange(v as ExtractorFormat);
      }}
    />
  );
}

/** Only SQL actions need full rows and key metadata. Other formats use the grid selection. */
function isSqlExtractor(format: ExtractorFormat): format is Exclude<ExportFormat, CopyFormat> {
  return SQL_FORMATS.has(fileFormat(format));
}

/** The toolbar's extractor; `table` is the whole table to export (`null`: nothing, already reported). */
export interface ExtractorMenu {
  value: ExtractorFormat;
  onChange: (f: ExtractorFormat) => void;
  table: () => ExportData | null | Promise<ExportData | null>;
}

async function formatSelectionAs(
  extractor: ExtractorMenu,
  rows: readonly number[],
  cols: readonly number[],
  format: ExportFormat,
  value: GridProps["value"],
) {
  const data = await extractor.table();
  if (!data) return null;
  // The exported page has no pending inserts. Read the selected rows through the same view as Copy.
  const picked = rows.map((row) => data.columns.map((_, col) => value(row, col)));
  const selection = { ...data, rows: picked };
  if (format === "where" || format === "sqlUpdates" || format === "sqlDeletes") {
    // Only persisted rows have an identity to target. Never guess a pending insert's WHERE.
    if (rows.some((row) => !data.rows[row])) {
      notifications().notify({
        level: "warning",
        title: tx("Cannot copy UPDATE, DELETE or WHERE for unsaved new rows."),
      });
      return null;
    }
    if (format === "where") return selectionWhere(data, rows, cols);
    return exportData(format, { ...selection, originalRows: rows.map((row) => data.rows[row]!) });
  }
  return exportData(format, selection);
}

const PANEL_ENTRIES: ReadonlyArray<{ panel: DataPanel; label: string }> = [
  { panel: "record", label: "Show Record View" },
  { panel: "value", label: "Open in Value Editor" },
  { panel: "aggregates", label: "Show Aggregate View" },
];

/**
 * The view's entries of the grid's context menu (DataGrip's): the side panels, checked while
 * shown, then the toolbar's extractor and Export Table to Clipboard when the view has them.
 */
export function viewMenu(
  panel: DataPanel | null,
  onPanelChange: (panel: DataPanel | null) => void,
  extractor?: ExtractorMenu,
): MenuItem[] {
  const items: MenuItem[] = PANEL_ENTRIES.map(({ panel: p, label }) => ({
    label,
    checked: panel === p,
    run: () => onPanelChange(panel === p ? null : p),
  }));
  if (!extractor) return items;
  const skipped = skippedColumns();
  return [
    ...items,
    { kind: "separator" },
    {
      label: "Data Extractor",
      submenu: extractorGroups().flatMap(({ label, items, switches = [], configure }): MenuItem[] => [
        { kind: "header", label },
        ...items.map((item) => ({
          label: item.label,
          verbatim: !!item.own,
          checked: item.id === extractor.value,
          run: () => extractor.onChange(item.id),
        })),
        ...(switches.length ? [{ kind: "separator" } as const] : []),
        ...switches.map((s) => ({
          label: s.label,
          checked: skipped.includes(s.generation),
          run: () => void toggleSkippedColumns(s),
        })),
        ...(configure ? [{ kind: "separator" } as const, CONFIGURE_CSV] : []),
      ]),
    },
    {
      label: "Export Table to Clipboard",
      icon: "copy",
      run: () =>
        void exportOrReport(async () => {
          const data = await extractor.table();
          if (data) await writeClipboardText(exportData(fileFormat(extractor.value), data));
        }),
    },
  ];
}

/** SQL writes copy whole rows. WHERE uses selected columns. Both follow the displayed row order. */
function sqlCopies(run: (format: ExportFormat) => void): MenuItem[] {
  const copy = (format: ExportFormat) => () => run(format);
  return [
    { label: "SQL INSERT", run: copy("sql") },
    { label: "SQL-Insert-Multirow", run: copy("sqlMultirow") },
    { label: "SQL UPDATE", run: copy("sqlUpdates") },
    { label: "SQL DELETE", run: copy("sqlDeletes") },
    { label: "Where Clause", run: copy("where") },
  ];
}

type PanelPosition = "right" | "bottom";
const PANEL_POSITION_KEY = "openidea.database.panelPosition.v1";

/** Where the Record / Value / Aggregates panel sits beside the grid, the same in every data view. */
const usePanelPosition = create<{ position: PanelPosition }>(() => {
  try {
    return { position: localStorage.getItem(PANEL_POSITION_KEY) === "bottom" ? "bottom" : "right" };
  } catch {
    return { position: "right" };
  }
});

function setPanelPosition(position: PanelPosition): void {
  usePanelPosition.setState({ position });
  try {
    localStorage.setItem(PANEL_POSITION_KEY, position);
  } catch {
    // Still applies until the IDE restarts.
  }
}

/** The rows of Table Coloring Options, as in IDEA's group: the mapping, its range, boolean columns. Each row is checked by its action. */
const TABLE_COLORING_ITEMS: MenuItem[] = [
  { kind: "header", label: "Table Color Mapping" },
  ...TABLE_COLOR_MAPPINGS.map(({ action, label }): MenuItem => ({ kind: "action", action, label })),
  { kind: "header", label: "Options" },
  ...TABLE_COLOR_MAPPING_SCOPES.map(({ action, label }): MenuItem => ({ kind: "action", action, label })),
  { kind: "separator" },
  { kind: "action", action: "db.toggleColorBooleanColumns" },
];

/** The toolbar's Table Coloring Options menu (IDEA's TableViewColoringGroup, which follows its record view toggle). */
export function TableColoringMenu() {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        ref={button}
        icon="db-table-coloring"
        title="Table Coloring Options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      />
      <Menu
        open={open}
        anchor={button}
        items={TABLE_COLORING_ITEMS}
        placement="bottom-end"
        onClose={() => setOpen(false)}
        aria-label="Table Coloring Options"
      />
    </>
  );
}

/** The Record / Value / Aggregates panel's toggle (IDEA's "Show Value Editor"). */
export function PanelToggle({ panel, onChange }: { panel: DataPanel | null; onChange: (p: DataPanel | null) => void }) {
  const bottom = usePanelPosition((s) => s.position === "bottom");
  return (
    <IconButton
      icon={bottom ? "split-horizontal" : "split"}
      title={panel ? "Hide Record / Value / Aggregates" : "Show Record / Value / Aggregates"}
      aria-pressed={!!panel}
      onClick={() => onChange(panel ? null : "record")}
    />
  );
}

/** Local filter and sort of the column set `key`. */
interface Shaping {
  key: string;
  filter: LocalFilter;
  sort: LocalSort | null;
}

export interface DataViewProps extends Pick<
  GridProps,
  | "rowState"
  | "isModified"
  | "editable"
  | "plainText"
  | "onEdit"
  | "onPasteRows"
  | "onEditingChange"
  | "onResetCell"
  | "driver"
  | "pasteInsertTarget"
  | "pasteInsertColumns"
  | "sort"
  | "onSort"
  | "rowMenu"
  | "columnReference"
  | "truncated"
  | "loadFull"
  | "initialScrollLeft"
  | "onHorizontalScroll"
  | "onReachEnd"
> {
  columns: readonly GridColumn[];
  rowCount: number;
  value: (row: number, col: number) => Cell;
  /** Rows from here on (the table editor's added rows) are never filtered or sorted. */
  fixedRows?: number;
  firstRowNumber?: number;
  pager?: ReactNode;
  /** The side panel shown (`null`: hidden). */
  panel: DataPanel | null;
  onPanelChange: (panel: DataPanel | null) => void;
  /**
   * The selected rows, as `rowMenu` gets them (the loaded rows), for the owner's toolbar (Delete Rows): called when
   * they change or a new callback comes, and with none when the grid unmounts.
   */
  onSelectedRowsChange?: (rows: number[]) => void;
  /** The toolbar's extractor, also offered in the grid's context menu with the whole table to copy. */
  extractor?: ExtractorMenu;
  /** The search bar is shown (the toolbar's search button, ⌘F in the grid). */
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  revealColumn?: GridProps["revealColumn"];
  /** Each new position maps to a column in the current display order. */
  onReorderColumns?: (indices: readonly number[]) => void;
  /** A new object selects that cell of the loaded rows, wherever sorting put it; nothing when a filter hides it. */
  revealCell?: { row: number; col: number } | null;
  /** A new object opens and focuses the search bar, or moves to the next or previous match. */
  findRequest?: { action: "find.inFile" | "find.next" | "find.previous" } | null;
  /** The search bar's state, when its owner keeps it (a file's table outlives its view); otherwise the view does. */
  search?: DataSearch;
  onSearchChange?: (search: DataSearch) => void;
  "aria-label"?: string;
}

const NO_SEARCH: SearchOptions = { caseSensitive: false, wholeWord: false, regex: false };
export const EMPTY_SEARCH: DataSearch = { query: "", options: NO_SEARCH, filterRows: false, current: 0 };

export interface DataSearch {
  query: string;
  options: SearchOptions;
  /** Show only the rows with a match (IDEA's Filter rows). */
  filterRows: boolean;
  /** Index of the current match. */
  current: number;
}

export function DataView(props: DataViewProps) {
  const { columns, rowCount, value, fixedRows = rowCount, panel, onPanelChange } = props;
  const [pagerRef, pagerRoom] = useFloatingPager();
  const columnKey = columns.map((c) => c.name).join("\u0000");
  // Filter and sort belong to a column set: another one (a re-run query) starts without them.
  const [shaping, setShaping] = useState<Shaping>({ key: columnKey, filter: new Map(), sort: null });
  const current: Shaping = shaping.key === columnKey ? shaping : { key: columnKey, filter: new Map(), sort: null };
  const { filter, sort: localSort } = current;
  const setFilter = (f: LocalFilter | ((prev: LocalFilter) => LocalFilter)) =>
    setShaping({ ...current, filter: typeof f === "function" ? f(current.filter) : f });
  const setLocalSort = (s: (prev: LocalSort | null) => LocalSort | null) =>
    setShaping({ ...current, sort: s(current.sort) });
  const [range, setRange] = useState<GridRange | null>(null);
  const [filterAt, setFilterAt] = useState<{ col: number; anchor: HTMLElement } | null>(null);

  // Filters and sorting use column indices, so remap them when columns move.
  const moveColumn = (from: number, to: number) => {
    const indices = columns.map((_, i) => i);
    indices.splice(to, 0, ...indices.splice(from, 1));
    setShaping({
      key: indices.map((i) => columns[i]!.name).join("\u0000"),
      filter: new Map([...filter].map(([i, values]) => [indices.indexOf(i), values])),
      sort: localSort && { ...localSort, column: indices.indexOf(localSort.column) },
    });
    props.onReorderColumns?.(indices);
  };
  const local = !props.onSort;
  // Display row → loaded row; `null` keeps the identity (no filter, no local sort).
  const shaped = useMemo(
    () =>
      filter.size || (local && localSort)
        ? visibleRows(rowCount, value, filter, local ? localSort : null, fixedRows)
        : null,
    [rowCount, value, filter, local, localSort, fixedRows],
  );

  // The search bar and the side panel read a cell as the grid shows it.
  const { driver } = props;
  // Decided once per column: a search reads every loaded cell.
  const formats = useMemo(() => columns.map((c) => cellFormat(c.type, driver)), [columns, driver]);
  const shownValue = useCallback(
    (row: number, col: number) => {
      const cell = value(row, col);
      return cell === null ? cell : (formats[col]?.(cell) ?? cell);
    },
    [value, formats],
  );

  // Search covers the loaded rows only (the page shown).
  const { searchOpen = false, onSearchOpenChange } = props;
  const [ownSearch, setOwnSearch] = useState<DataSearch>(EMPTY_SEARCH);
  const search = props.search ?? ownSearch;
  const setSearch = (update: (s: DataSearch) => DataSearch) => {
    const next = update(search);
    if (props.onSearchChange) props.onSearchChange(next);
    else setOwnSearch(next);
  };
  const searchInput = useRef<HTMLInputElement>(null);
  const matcher = useMemo(
    () => (searchOpen ? cellMatcher(search.query, search.options) : null),
    [searchOpen, search.query, search.options],
  );
  const test = typeof matcher === "function" ? matcher : null;
  const order = useMemo(() => {
    if (!test || !search.filterRows) return shaped;
    const base = shaped ?? Array.from({ length: rowCount }, (_, i) => i);
    return base.filter((r) => rowMatches(r, columns.length, shownValue, test));
  }, [shaped, test, search.filterRows, rowCount, columns.length, shownValue]);
  const at = (r: number) => (order ? order[r]! : r);
  const displayedValue = useCallback((r: number, c: number) => value(order ? order[r]! : r, c), [value, order]);
  const { revealCell } = props;
  const gridReveal = useMemo(() => {
    if (!revealCell) return null;
    const row = order ? order.indexOf(revealCell.row) : revealCell.row;
    return row < 0 ? null : { row, col: revealCell.col };
    // A new request only, not a reshaped table.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealCell]);
  const shown = order ? order.length : rowCount;
  const activeRange = useMemo(() => boundRange(range, shown, columns.length), [range, shown, columns.length]);
  const { onSelectedRowsChange } = props;
  const selectedRows = useMemo(
    () => (activeRange ? rangeRows(activeRange).map((r) => (order ? order[r]! : r)) : []),
    [activeRange, order],
  );
  // The owner passes a new callback when what it can do with the rows changes, so it hears the same rows again.
  useEffect(() => onSelectedRowsChange?.(selectedRows), [selectedRows, onSelectedRowsChange]);
  // Without the grid nothing is selected: the owner's toolbar must not act on rows it no longer shows. Cleared on
  // unmount only, since clearing before each report would re-render the owner on every selection move.
  const clearSelectedRows = useEffectEvent(() => onSelectedRowsChange?.([]));
  useEffect(() => () => clearSelectedRows(), []);
  const extractor = props.extractor;
  const format = extractor?.value ?? "tsv";
  const sqlFormatter =
    (sql: ExportFormat): SelectionFormatter =>
    (rows, cols) =>
      formatSelectionAs(extractor!, rows.map(at), cols, sql, value);
  const matches = useMemo(
    () =>
      test ? findCells(order ?? Array.from({ length: rowCount }, (_, i) => i), columns.length, shownValue, test) : [],
    [test, order, rowCount, columns.length, shownValue],
  );
  const matchSet = useMemo(() => new Set(matches.map((m) => `${m.row}:${m.col}`)), [matches]);
  const currentMatch = matches.length ? matches[Math.min(search.current, matches.length - 1)]! : null;
  const step = (by: number) =>
    matches.length &&
    setSearch((s) => ({
      ...s,
      current: (Math.min(s.current, matches.length - 1) + by + matches.length) % matches.length,
    }));
  const openSearch = () => {
    onSearchOpenChange?.(true);
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  };
  const { findRequest } = props;
  useEffect(() => {
    if (!findRequest) return;
    if (findRequest.action === "find.inFile") onSearchOpenChange?.(true);
    else step(findRequest.action === "find.next" ? 1 : -1);
    // A new request only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findRequest]);
  // After the bar is mounted: a frame may come before the render an effect's update starts.
  useEffect(() => {
    if (findRequest?.action !== "find.inFile" || !searchOpen) return;
    searchInput.current?.focus();
    searchInput.current?.select();
  }, [findRequest, searchOpen]);

  const onSort = local
    ? (column: string) => {
        const col = columns.findIndex((c) => c.name === column);
        // asc → desc → none, like the table editor's.
        setLocalSort((s) =>
          s?.column !== col ? { column: col, descending: false } : !s.descending ? { ...s, descending: true } : null,
        );
      }
    : props.onSort;
  const sort = local
    ? localSort
      ? [{ column: columns[localSort.column]?.name ?? "", descending: localSort.descending }]
      : []
    : props.sort;

  const panelAtBottom = usePanelPosition((s) => s.position === "bottom");
  const split = useRef<GroupImperativeHandle>(null);
  const host = useRef<HTMLDivElement>(null);
  const storageKey = panel ? `openidea.database.panelSize.v1.${panelAtBottom ? "bottom" : "right"}` : undefined;
  // Until the first resize keep the original 38% default capped at 300px (360px below).
  const reset = useCallback(() => {
    const element = host.current;
    if (!element) return;
    const extent = panelAtBottom ? element.clientHeight : element.clientWidth;
    const value = Math.min(38, ((panelAtBottom ? 360 : 300) * 100) / extent);
    split.current?.setLayout({ grid: 100 - value, value });
  }, [panelAtBottom]);
  useLayoutEffect(() => {
    const element = host.current;
    if (!storageKey || !element) return;
    const update = () => {
      try {
        if (localStorage.getItem(storageKey)) return;
      } catch {
        // The splitter also works with storage disabled.
      }
      reset();
    };
    // Let SplitGroup recalculate its pixel minimums for the new container size first.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [storageKey, reset]);
  return (
    <SplitGroup
      className={styles.dataView}
      orientation={panelAtBottom ? "vertical" : "horizontal"}
      storageKey={storageKey}
      groupRef={split}
      elementRef={host}
    >
      <SplitPanel id="grid" title="Grid" className={styles.dataMain}>
        {searchOpen && (
          <GridSearchBar
            inputRef={searchInput}
            search={search}
            onChange={(p) => setSearch((s) => ({ ...s, ...p, current: 0 }))}
            count={matches.length}
            active={currentMatch ? Math.min(search.current, matches.length - 1) : -1}
            invalid={matcher === "invalid"}
            onNext={() => step(1)}
            onPrevious={() => step(-1)}
            onClose={() => onSearchOpenChange?.(false)}
          />
        )}
        <div
          className={clsx(styles.fill, styles.gridHost)}
          style={pagerRoom ? ({ "--grid-end-room": `${pagerRoom}px` } as CSSProperties) : undefined}
        >
          <Grid
            isMatch={test ? (r, c) => matchSet.has(`${r}:${c}`) : undefined}
            currentMatch={currentMatch}
            onFind={onSearchOpenChange && openSearch}
            revealColumn={props.revealColumn}
            onMoveColumn={props.onReorderColumns && moveColumn}
            revealCell={gridReveal}
            aria-label={props["aria-label"]}
            columns={columns}
            rowCount={shown}
            value={displayedValue}
            loadedValue={value}
            loadedRowCount={rowCount}
            truncated={props.truncated && ((r, c) => props.truncated!(at(r), c))}
            loadFull={
              props.loadFull && ((cells) => props.loadFull!(cells.map(({ row, col }) => ({ row: at(row), col }))))
            }
            rowState={props.rowState && ((r) => props.rowState!(at(r)))}
            isModified={props.isModified && ((r, c) => props.isModified!(at(r), c))}
            editable={props.editable}
            plainText={props.plainText}
            onResetCell={props.onResetCell && ((r, c) => props.onResetCell!(at(r), c))}
            onEdit={props.onEdit && ((r, c, v) => props.onEdit!(at(r), c, v))}
            onPasteRows={
              props.onPasteRows &&
              ((left, rows) => {
                // Append after all loaded and pending rows, never over a filtered-out row.
                const mapped = rows.map(({ row, values }) => ({
                  row: row < shown ? at(row) : rowCount + row - shown,
                  values,
                }));
                props.onPasteRows!(left, mapped);
              })
            }
            onEditingChange={props.onEditingChange}
            driver={props.driver}
            pasteInsertTarget={props.pasteInsertTarget}
            pasteInsertColumns={props.pasteInsertColumns}
            sort={sort}
            onSort={onSort}
            copyFormat={isSqlExtractor(format) ? sqlFormatter(format) : format}
            columnReference={props.columnReference}
            copyAs={extractor && ((copy) => sqlCopies((sql) => copy(sqlFormatter(sql))))}
            rowMenu={(rows, cols) => {
              const own = props.rowMenu?.(rows.map(at), cols) ?? [];
              const view = viewMenu(panel, onPanelChange, props.extractor);
              return own.length ? [...own, { kind: "separator" }, ...view] : view;
            }}
            rowNumber={(r) => (props.firstRowNumber ?? 1) + at(r)}
            loadedRow={at}
            onSelectionChange={setRange}
            onShowAggregates={() => onPanelChange("aggregates")}
            onFilter={(col, anchor) => setFilterAt({ col, anchor })}
            filtered={(col) => filter.has(col)}
            initialScrollLeft={props.initialScrollLeft}
            onHorizontalScroll={props.onHorizontalScroll}
            onReachEnd={!order ? props.onReachEnd : undefined}
            endRoom={pagerRoom}
          />
          {filter.size > 0 && (
            <div className={styles.filterPill} role="status">
              {tx`${txNumber(shown)} of ${txNumber(rowCount)} rows`}
              <button type="button" className={styles.filterPillClear} onClick={() => setFilter(new Map())}>
                <T>Clear local filter</T>
              </button>
            </div>
          )}
        </div>
        {props.pager && (
          <div ref={pagerRef} className={styles.pagerFloat}>
            {props.pager}
          </div>
        )}
      </SplitPanel>
      {filterAt && (
        <FilterPopup
          anchor={filterAt.anchor}
          column={columns[filterAt.col]?.name ?? ""}
          values={distinctValues(Math.min(rowCount, fixedRows), value, filterAt.col)}
          shown={(v) => displayedCell(v, columns[filterAt.col]?.type ?? "", driver)}
          checked={filter.get(filterAt.col) ?? null}
          onToggle={(v, on) => setFilter((f) => toggleFilterValue(f, filterAt.col, v, on))}
          onClear={() =>
            setFilter((f) => {
              const next = new Map(f);
              next.delete(filterAt.col);
              return next;
            })
          }
          onClearAll={() => setFilter(new Map())}
          onClose={() => setFilterAt(null)}
        />
      )}
      {panel && (
        <>
          <SplitHandle
            aria-label={tx("Resize value panel")}
            onDoubleClick={(event) => {
              event.preventDefault();
              reset();
            }}
          />
          <SplitPanel
            id="value"
            title="Value panel"
            defaultSize="38%"
            minSize={panelAtBottom ? "120px" : "160px"}
            maxSize={panelAtBottom ? "60%" : "50%"}
          >
            <SidePanel
              panel={panel}
              onPanelChange={onPanelChange}
              columns={columns}
              driver={driver}
              range={activeRange}
              value={(r, c) => shownValue(at(r), c)}
              truncated={props.truncated && ((r, c) => props.truncated!(at(r), c))}
              loadFull={
                props.loadFull && ((cells) => props.loadFull!(cells.map(({ row, col }) => ({ row: at(row), col }))))
              }
              editable={
                !!props.editable &&
                !!props.onEdit &&
                !!activeRange &&
                props.rowState?.(at(activeRange.lead.row)) !== "deleted"
              }
              onEdit={(r, c, v) => props.onEdit?.(at(r), c, writtenCell(v, columns[c]?.type ?? "", driver))}
              onEditingChange={props.onEditingChange}
            />
          </SplitPanel>
        </>
      )}
    </SplitGroup>
  );
}

/** IDEA's search bar above the grid: Match Case / Words / Regex, n/m, previous / next, Filter rows. */
function GridSearchBar(props: {
  inputRef: RefObject<HTMLInputElement | null>;
  search: DataSearch;
  onChange: (patch: Partial<Omit<DataSearch, "current">>) => void;
  count: number;
  /** Zero-based current match; -1 when there is none. */
  active: number;
  invalid: boolean;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}) {
  const { search, count, invalid, active, inputRef, onChange, onNext, onPrevious, onClose } = props;
  const none = !!search.query && !invalid && count === 0;
  const toggle = (key: keyof SearchOptions) =>
    onChange({ options: { ...search.options, [key]: !search.options[key] } });
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Enter" || e.key === "F3") {
      e.preventDefault();
      if (e.shiftKey) onPrevious();
      else onNext();
    } else if (e.altKey && !e.metaKey && !e.ctrlKey) {
      const key =
        e.code === "KeyC" ? "caseSensitive" : e.code === "KeyW" ? "wholeWord" : e.code === "KeyX" ? "regex" : null;
      if (key) {
        e.preventDefault();
        toggle(key);
      }
    }
  };
  return (
    <div className={styles.gridSearch} role="search" aria-label={tx("Search in results")} onKeyDown={onKeyDown}>
      <SearchField
        ref={inputRef}
        autoFocus
        className={styles.gridSearchField}
        value={search.query}
        onChange={(query) => onChange({ query })}
        placeholder="Search in results"
        aria-label="Search in results"
        invalid={invalid || none}
        toggles={[
          {
            id: "case",
            icon: "case",
            title: "Match Case",
            shortcut: formatBinding("Alt+C"),
            pressed: search.options.caseSensitive,
            onToggle: () => toggle("caseSensitive"),
          },
          {
            id: "word",
            icon: "word",
            title: "Words",
            shortcut: formatBinding("Alt+W"),
            pressed: search.options.wholeWord,
            onToggle: () => toggle("wholeWord"),
          },
          {
            id: "regex",
            icon: "regex",
            title: "Regex",
            shortcut: formatBinding("Alt+X"),
            pressed: search.options.regex,
            onToggle: () => toggle("regex"),
          },
        ]}
      />
      <span className={clsx(styles.gridSearchCount, (invalid || none) && styles.gridSearchNone)} aria-live="polite">
        {invalid ? tx("Bad regex") : !search.query ? "" : count === 0 ? tx("0 results") : `${active + 1}/${count}`}
      </span>
      <IconButton
        icon="arrow-up"
        title="Previous Occurrence"
        shortcut={formatBinding("Shift+Enter")}
        size="small"
        disabled={count === 0}
        onClick={onPrevious}
      />
      <IconButton
        icon="arrow-down"
        title="Next Occurrence"
        shortcut="↵"
        size="small"
        disabled={count === 0}
        onClick={onNext}
      />
      <Checkbox
        checked={search.filterRows}
        onChange={(filterRows) => onChange({ filterRows })}
        label={tx("Filter rows")}
      />
      <span className={styles.spacer} />
      <IconButton icon="close" title="Close" shortcut="⎋" size="small" onClick={onClose} />
    </div>
  );
}

function FilterPopup(props: {
  anchor: HTMLElement;
  column: string;
  values: Array<{ value: Cell; count: number }>;
  /** A value as its cells show it: the list names it so, the filter keeps the value itself. */
  shown: (v: Cell) => Cell;
  checked: ReadonlySet<Cell> | null;
  onToggle: (v: Cell, on: boolean) => void;
  onClear: () => void;
  onClearAll: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const list = q
    ? props.values.filter((v) => (props.shown(v.value) ?? "<null>").toLowerCase().includes(q))
    : props.values;
  return (
    <Popup
      open
      anchor={props.anchor}
      placement="bottom-start"
      onClose={props.onClose}
      aria-label={tx`Local filter of ${props.column}`}
      className={styles.filterPopup}
      trapFocus
    >
      <Input
        autoFocus
        aria-label="Search values"
        placeholder={tx`Values of ${props.column}`}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className={styles.filterValues} role="group" aria-label={tx("Values")}>
        {list.map(({ value: v, count }) => (
          <div key={v ?? "\u0000null"} className={styles.filterValue}>
            <Checkbox
              checked={props.checked?.has(v) ?? false}
              onChange={(on) => props.onToggle(v, on)}
              label={v === null ? <span className={styles.null}>&lt;null&gt;</span> : props.shown(v)}
            />
            <span className={styles.filterCount}>{count}</span>
          </div>
        ))}
        {!list.length && (
          <div className={styles.filterEmpty}>
            <T>No matching values</T>
          </div>
        )}
      </div>
      <div className={styles.filterButtons}>
        <Button size="small" disabled={!props.checked} onClick={props.onClear}>
          <T>Clear Filter</T>
        </Button>
        <Button size="small" onClick={props.onClearAll}>
          <T>Clear Local Filter For All Columns</T>
        </Button>
      </div>
    </Popup>
  );
}

function SidePanel(props: {
  panel: DataPanel;
  onPanelChange: (p: DataPanel | null) => void;
  columns: readonly GridColumn[];
  driver?: GridProps["driver"];
  range: GridRange | null;
  value: (row: number, col: number) => Cell;
  truncated?: GridProps["truncated"];
  loadFull?: GridProps["loadFull"];
  editable: boolean;
  onEdit: (row: number, col: number, v: Cell) => void;
  onEditingChange?: GridProps["onEditingChange"];
}) {
  const { range, value, columns } = props;
  const bottom = usePanelPosition((s) => s.position === "bottom");
  return (
    <aside className={styles.sidePanel} aria-label={tx("Value panel")}>
      <div className={styles.sidePanelHead}>
        <Tabs
          variant="compact"
          aria-label="Value panel"
          activeId={props.panel}
          onSelect={(id) => props.onPanelChange(id as DataPanel)}
          items={[
            { id: "record", label: "Record" },
            { id: "value", label: "Value" },
            { id: "aggregates", label: "Aggregates" },
          ]}
        />
        <span className={styles.spacer} />
        <IconButton
          icon={bottom ? "split" : "split-horizontal"}
          title={bottom ? "Move to Right" : "Move to Bottom"}
          size="small"
          onClick={() => setPanelPosition(bottom ? "right" : "bottom")}
        />
        <IconButton icon="close" title="Hide" size="small" onClick={() => props.onPanelChange(null)} />
      </div>
      <div className={styles.sidePanelBody}>
        {!range ? (
          <div className={styles.filterEmpty}>
            <T>Select a cell</T>
          </div>
        ) : props.panel === "record" ? (
          <RecordView key={range.lead.row} {...props} row={range.lead.row} />
        ) : props.panel === "value" ? (
          <ValueView
            // A committed value (here or in the grid) starts the editor over.
            key={`${range.lead.row}:${range.lead.col}\u0000${value(range.lead.row, range.lead.col) ?? "\u0001"}`}
            column={columns[range.lead.col] ?? { name: "", type: "" }}
            cell={value(range.lead.row, range.lead.col)}
            cut={props.truncated?.(range.lead.row, range.lead.col) ?? null}
            onLoad={() => void props.loadFull?.([{ row: range.lead.row, col: range.lead.col }])}
            editable={props.editable}
            onCommit={(v) => props.onEdit(range.lead.row, range.lead.col, v)}
            onEditingChange={props.onEditingChange}
          />
        ) : (
          <AggregatesView range={range} value={value} />
        )}
      </div>
    </aside>
  );
}

/** One field per column of the lead row; edits apply on Enter / leaving the field. */
function RecordView(props: {
  columns: readonly GridColumn[];
  driver?: GridProps["driver"];
  row: number;
  value: (row: number, col: number) => Cell;
  truncated?: GridProps["truncated"];
  loadFull?: GridProps["loadFull"];
  editable: boolean;
  onEdit: (row: number, col: number, v: Cell) => void;
  onEditingChange?: GridProps["onEditingChange"];
}) {
  return (
    <div className={styles.recordFields}>
      {props.columns.map((c, i) => (
        <RecordField
          // A new value (another row, an edit elsewhere) starts the field over.
          key={`${c.name}\u0000${props.value(props.row, i) ?? "\u0001"}`}
          column={c}
          driver={props.driver}
          cell={props.value(props.row, i)}
          cut={props.truncated?.(props.row, i) ?? null}
          onLoad={() => void props.loadFull?.([{ row: props.row, col: i }])}
          editable={props.editable}
          onCommit={(v) => props.onEdit(props.row, i, v)}
          onEditingChange={props.onEditingChange}
        />
      ))}
    </div>
  );
}

/** What a value that is shown cut short offers: the whole value is read on request (until then it is read-only). */
function CutNotice(props: { shown: number; total: number; onLoad: () => void }) {
  const { shown, total } = props;
  return (
    <div className={styles.cutNotice} role="status">
      <span>{tx`Only the first ${shown} of ${total} characters are shown.`}</span>
      <Button size="small" onClick={props.onLoad}>
        <T>Load whole value</T>
      </Button>
    </div>
  );
}

function RecordField(props: {
  column: GridColumn;
  driver?: GridProps["driver"];
  cell: Cell;
  cut: number | null;
  onLoad: () => void;
  editable: boolean;
  onCommit: (v: Cell) => void;
  onEditingChange?: GridProps["onEditingChange"];
}) {
  const [text, setText] = useState(props.cell ?? "");
  const c = props.column;
  const commit = () => {
    // A boolean spelled another way (`t`, `TRUE`) then reads as its cell does, also when it is the value already there.
    const shown = displayedCell(writtenCell(text, c.type, props.driver), c.type, props.driver);
    setText(shown);
    if (shown !== (props.cell ?? "") || (props.cell === null && shown !== "")) props.onCommit(shown);
  };
  const editable = props.editable && props.cut === null;
  useEditingReport(editable && text !== (props.cell ?? ""), props.onEditingChange);
  return (
    <>
      <label className={styles.recordField}>
        <span className={styles.recordLabel}>
          <Icon name={columnIcon(c)} size={16} />
          {c.name}
          {c.type && c.type !== "NULL" && <span className={styles.treeType}>{c.type}</span>}
        </span>
        {hasLineBreak(props.cell ?? "") ? (
          // A single-line field would drop the line breaks on the first edit.
          <textarea
            className={styles.recordText}
            rows={Math.min(8, (props.cell ?? "").split(/\r\n|\r|\n/).length)}
            value={text}
            readOnly={!editable}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
          />
        ) : (
          <Input
            mono
            value={text}
            readOnly={!editable}
            placeholder={props.cell === null ? "<null>" : undefined}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
            }}
          />
        )}
      </label>
      {props.cut !== null && <CutNotice shown={props.cell?.length ?? 0} total={props.cut} onLoad={props.onLoad} />}
    </>
  );
}

/** The Value panel's editor: plain text, or the JSON code editor for JSON cells (#2333). */
function ValueView(props: {
  column: GridColumn;
  cell: Cell;
  cut: number | null;
  onLoad: () => void;
  editable: boolean;
  onCommit: (v: Cell) => void;
  onEditingChange?: GridProps["onEditingChange"];
}) {
  const name = props.column.name;
  const editable = props.editable && props.cut === null;
  const [json] = useState(() => isJsonValue(props.column.type, props.cell));
  const validate = isJsonColumn(props.column.type);
  // JSON opens pretty-printed; the panel applies what the editor shows.
  const [initial] = useState(() => (json ? initialJsonText(props.cell ?? "") : (props.cell ?? "")));
  const [text, setText] = useState(initial);
  const [error, setError] = useState<JsonError | null>(() =>
    props.cell !== null && validate && initial.length <= JSON_INLINE_LIMIT ? jsonErrorOf(initial) : null,
  );
  const [pending, setPending] = useState(json && initial.length > JSON_INLINE_LIMIT);
  const editor = useRef<JsonEditorApi | null>(null);
  // The text editor reads lines back joined with LF: other line endings alone are no edit.
  const lines = (t: string) => (json ? t : t.replace(/\r\n?/g, "\n"));
  const dirty = lines(text) !== lines(initial);
  const commit = () => {
    if (editable && dirty && !error && !pending) props.onCommit(text);
  };
  const [windowOpen, setWindowOpen] = useState(false);
  useEditingReport(editable && (dirty || windowOpen), props.onEditingChange);
  return (
    <div className={styles.valueView}>
      {props.cut !== null && <CutNotice shown={props.cell?.length ?? 0} total={props.cut} onLoad={props.onLoad} />}
      {json ? (
        <>
          <JsonValueEditor
            initial={initial}
            validate={validate}
            emptyIsNull={props.cell === null}
            readOnly={!editable}
            ariaLabel={tx`Value of ${name}`}
            onChange={(t, e, busy) => {
              setText(t);
              setError(e);
              setPending(busy);
            }}
            onReady={(api) => (editor.current = api)}
            onSubmit={commit}
            onOpenWindow={() => setWindowOpen(true)}
          />
          {error && (
            <div className={styles.valueError} role="status">
              {error.message}
            </div>
          )}
          <div className={styles.filterButtons}>
            <Button size="small" disabled={!editable || !!error || pending} onClick={() => editor.current?.reformat()}>
              <T>Reformat</T>
            </Button>
            <Button size="small" onClick={() => setWindowOpen(true)}>
              <T>Open in Window</T>
            </Button>
          </div>
        </>
      ) : (
        <JsonValueEditor
          plain
          initial={initial}
          validate={false}
          emptyIsNull={props.cell === null}
          readOnly={!editable}
          ariaLabel={tx`Value of ${name}`}
          onChange={(t) => setText(t)}
          onSubmit={commit}
        />
      )}
      {editable && (
        <div className={styles.filterButtons}>
          <Button size="small" disabled={!dirty || !!error || pending} onClick={commit}>
            <T>Apply</T>
          </Button>
          <Button
            size="small"
            onClick={() => {
              if (props.cell !== null) props.onCommit(null);
            }}
          >
            <T>Set NULL</T>
          </Button>
        </div>
      )}
      {windowOpen && (
        <JsonValueWindow
          title={tx`Value of ${name}`}
          initial={text}
          baseline={initial}
          validate={validate}
          emptyIsNull={props.cell === null}
          readOnly={!editable}
          onClose={() => setWindowOpen(false)}
          onApply={(t) => {
            props.onCommit(t);
            setWindowOpen(false);
          }}
          onSetNull={() => {
            props.onCommit(null);
            setWindowOpen(false);
          }}
        />
      )}
    </div>
  );
}

function AggregatesView({ range, value }: { range: GridRange; value: (row: number, col: number) => Cell }) {
  const cells: Cell[] = [];
  const rows = new Set(range.rows);
  for (let r = range.top; r <= range.bottom; r++) rows.add(r);
  for (const r of rows) for (let c = range.left; c <= range.right; c++) cells.push(value(r, c));
  const a = aggregates(cells);
  return (
    <table className={styles.aggregates}>
      <tbody>
        {AGGREGATE_ROWS.map(([label, key]) => (
          <tr key={key}>
            <th scope="row">{label}</th>
            <td>{aggregateText(a, key) ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
