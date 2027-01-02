/**
 * SQL output and result tabs, shared by Database Output and Services.
 * Results carry their own grids, plans, and pending data edits.
 */
import { canModifyTable } from "./objects";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { useShallow } from "zustand/react/shallow";
import { basename } from "@/platform/project";
import { hostSupports } from "@/platform/hostCommands";
import { call, commands, type DbPlanNode, type DbQueryResult, type DbRowEdit } from "@/platform/ipc";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";
import { setContext } from "@/platform/context";
import { EmptyState, Icon, IconButton, Select, Spinner, Tabs, Tree, showContextMenu, T, Toolbar } from "@/ui";
import { notifications, usePaneShown } from "@/workbench/contributions";
import { ToolWindowContentTabs } from "@/workbench/toolwindows/ToolWindows";
import { ChartView } from "./ChartView";
import { ColumnsPopup } from "./ColumnsPopup";
import { cellOf, cutLength, hasCutCells, loadCells, loadPage, rowsOf, useCutCells } from "./cutCells";
import {
  TableColoringMenu,
  DataView,
  ExtractorSelect,
  PanelToggle,
  exportMenu,
  useExtractor,
  type DataPanel,
} from "./DataView";
import { queryTable, type ExportData } from "./export";
import { quoteIdent } from "./sql/complete";
import {
  buildRowEdits,
  emptyEdits,
  hasEdits,
  duplicateRows,
  revertRows,
  rowsHaveEdits,
  stageGridEdits,
  type GridEditRow,
  splitTarget,
  type Cell,
  type PendingEdits,
} from "./model";
import {
  pkResultColumns,
  resultColumnSources,
  resultEditability,
  resolveTarget,
  type EditBlockReason,
} from "./resultEditing";
import { ALL_ROWS, formatElapsed, pageWindow, supportsAllRows } from "./resultView";
import { resultTabMenu } from "./resultTabActions";
import { columnKey } from "./sql/dialect";
import {
  OUTPUT_TAB,
  activeResultFor,
  cancelConsole,
  cancelResultLoad,
  resultsFor,
  selectResult,
  clearOutput,
  closeResult,
  countResult,
  countable,
  sourceById,
  detailsKey,
  loadDetails,
  loadResultPage,
  log,
  outcomeSummary,
  pageable,
  pinResult,
  previewChanges,
  rerunResult,
  useDatabase,
  withConnection,
  type ConsoleExecution,
  type OutputLine,
  type ResultTab,
} from "./store";
import { EditButtons } from "./EditButtons";
import { StatementButton } from "./StatementPopup";
import styles from "./Database.module.css";
import { registerTableEditor, tableEditorChanged, type TableEditorHandle } from "./tableEditorFocus";
import { tx, txNumber } from "@/platform/i18n";
import { discardingEdits } from "./unsubmittedEdits";

function time(t: number): string {
  const d = new Date(t);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function Output({ path }: { path?: string }) {
  // Select the whole log and filter it here: a selector that filters runs over
  // every line on each store update, even when the update touches another slice.
  const output = useDatabase((s) => s.output);
  const lines = useMemo(
    () => (path === undefined ? output : output.filter((line) => line.path === path)),
    [output, path],
  );
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length, path]);
  return (
    <div className={styles.view}>
      <Toolbar className={styles.toolbar} aria-label="Output actions">
        <span className={styles.spacer} />
        <IconButton icon="trash" title="Clear All" disabled={!lines.length} onClick={() => clearOutput(path)} />
      </Toolbar>
      <div
        ref={ref}
        className={styles.output}
        tabIndex={0}
        onKeyDown={copySelectionOnKeyDown}
        role="log"
        aria-label={tx("Database output")}
      >
        {lines.map((l: OutputLine) => (
          <div key={l.id} className={clsx(styles.outputLine, l.kind === "error" && styles.outputError)}>
            <span className={styles.outputTime}>[{time(l.time)}]</span>{" "}
            {l.prompt && <span className={styles.outputPrompt}>{l.prompt} </span>}
            <span className={l.kind === "statement" ? styles.outputStatement : undefined}>{l.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const PAGE_SIZES = [10, 100, 500, 1000];

/** Why a result's grid is read-only, as the issue's examples put it. */
function readonlyNotice(reason: EditBlockReason): string {
  switch (reason) {
    case "joined":
      return tx("Read-only: the query joins several tables.");
    case "aggregated":
      return tx("Read-only: the result is aggregated (DISTINCT, GROUP BY or an aggregate function).");
    case "setOp":
      return tx("Read-only: the result combines several queries (UNION / INTERSECT / EXCEPT).");
    case "plain":
      return tx("Read-only: the result is not a plain select from a single table.");
  }
}

/** IDEA's pager at the bottom of a result: |< < 1-500 of 501+ > >| and the page size; paging runs the query again. */
/** The result tab's page position and the page moves it allows, shared by the pager and the `db.*Page` actions. */
function pagerOf(tab: ResultTab, disabled = !!tab.busy) {
  const r = tab.outcome.result!;
  const page = tab.page ?? 0;
  const pageSize = tab.pageSize ?? Math.max(r.rows.length, 1);
  const all = pageSize === ALL_ROWS;
  const state = { page, pageSize, rows: r.rows.length, hasMore: r.hasMore, total: tab.total ?? null };
  const w = pageWindow(state);
  const canPage = pageable(tab) && !disabled;
  const go = (p: number, size = pageSize) =>
    discardingEdits(keptEdits.get(r), () => void loadResultPage(tab.id, p, size));
  const goLast = async () => {
    let lastPage = w.lastPage;
    if (lastPage === null) {
      const total = await countResult(tab.id);
      if (total === null) return;
      lastPage = pageWindow({ ...state, total }).lastPage;
    }
    if (lastPage !== null && lastPage !== page) go(lastPage);
  };
  return {
    page,
    pageSize,
    all,
    partial: all && r.hasMore && w.total === null,
    w,
    canPage,
    go,
    goLast,
    canPrevious: canPage && !all && page > 0,
    canNext: canPage && !all && r.hasMore,
    canLast: canPage && !all && !((!r.hasMore && w.total !== null) || (w.total === null && !countable(tab))),
  };
}

function Pager({ tab, disabled = !!tab.busy }: { tab: ResultTab; disabled?: boolean }) {
  const { page, pageSize, all, partial, w, canPage, go, goLast, canPrevious, canNext, canLast } = pagerOf(
    tab,
    disabled,
  );
  const { first, last } = w;
  const total = w.total === null ? `${txNumber(w.last + 1)}+` : txNumber(w.total);
  const canAll = supportsAllRows(sourceById(tab.sourceId)?.driver ?? "sqlite");
  const sizes = [
    ...new Set([
      ...(PAGE_SIZES.includes(pageSize) || pageSize === ALL_ROWS
        ? PAGE_SIZES
        : [...PAGE_SIZES, pageSize].sort((a, b) => a - b)),
      ALL_ROWS,
    ]),
  ];
  const sizeSelect = (label?: string) => (
    <Select
      variant="ghost"
      aria-label="Page size"
      value={String(pageSize)}
      options={sizes.map((v) => ({
        value: String(v),
        label: v === ALL_ROWS ? tx`All` : txNumber(v),
        // Typed as 1000, shown as 1,000.
        keywords: String(v),
        disabled: v === ALL_ROWS && !canAll,
      }))}
      renderValue={label ? () => label : undefined}
      onChange={(v) => go(0, Number(v))}
      disabled={!canPage}
    />
  );
  // Everything fits on one page: only the row count, which still sets the page size.
  // All always shows its range and "All" selection.
  const count = w.total;
  if (!all && !canPrevious && !canNext && count !== null)
    return (
      <Toolbar className={styles.resultPager} aria-label="Result pages" title={outcomeSummary(tab.outcome)}>
        {sizeSelect(tx`${txNumber(count)} rows`)}
      </Toolbar>
    );
  // Only an actual All load shows its loading state; submitting edits disables paging but is not loading rows.
  const allLoading = all && !!tab.busy;
  return (
    <Toolbar className={styles.resultPager} aria-label="Result pages" title={outcomeSummary(tab.outcome)}>
      <IconButton
        icon="page-first"
        title="First Page"
        shortcut={shortcutLabel("db.firstPage")}
        size="small"
        disabled={!canPrevious}
        onClick={() => go(0)}
      />
      <IconButton
        icon="chevron-left"
        title="Previous Page"
        shortcut={shortcutLabel("db.previousPage")}
        size="small"
        disabled={!canPrevious}
        onClick={() => go(page - 1)}
      />
      <button
        type="button"
        className={clsx(styles.resultPagerRange, styles.resultPagerCount)}
        disabled={all || w.total !== null || !canPage || !countable(tab)}
        title={
          all ? (allLoading ? tx("Loading all rows") : undefined) : w.total === null ? tx("Count rows") : undefined
        }
        onClick={() => void countResult(tab.id)}
      >
        {all && (allLoading || partial)
          ? tx`1-${txNumber(last)} loaded`
          : tx`${txNumber(first)}-${txNumber(last)} of ${total}`}
      </button>
      <IconButton
        icon="chevron-right"
        title="Next Page"
        shortcut={shortcutLabel("db.nextPage")}
        size="small"
        disabled={!canNext}
        onClick={() => go(page + 1)}
      />
      <IconButton
        icon="page-last"
        title="Last Page"
        shortcut={shortcutLabel("db.lastPage")}
        size="small"
        disabled={!canLast}
        onClick={() => void goLast()}
      />
      {sizeSelect()}
    </Toolbar>
  );
}

/**
 * Unsubmitted edits by the rows they were made on, and the results whose edits are being
 * submitted. They live outside the pane, which remounts when another result tab is selected,
 * so a submit that ends while its pane is unmounted still clears what the remounted one shows.
 */
const keptEdits = new WeakMap<DbQueryResult, PendingEdits>();
const submittingResults = new Set<DbQueryResult>();
const NO_EDITS = emptyEdits();
const resultListeners = new Set<() => void>();
function notifyResults() {
  for (const listener of resultListeners) listener();
}
function subscribeResults(listener: () => void) {
  resultListeners.add(listener);
  return () => void resultListeners.delete(listener);
}
function setKeptEdits(result: DbQueryResult, edits: PendingEdits) {
  if (hasEdits(edits)) keptEdits.set(result, edits);
  else keptEdits.delete(result);
  notifyResults();
}
function setSubmittingResult(result: DbQueryResult, on: boolean) {
  if (on) submittingResults.add(result);
  else submittingResults.delete(result);
  notifyResults();
}

/** A result set's toolbar, grid and pager; `onClose` makes it an in-editor result (closed in place, not pinned). */
export function Result({ tab, onClose }: { tab: ResultTab; onClose?: () => void }) {
  const [view, setView] = useState<"table" | "chart">("table");
  const [panel, setPanel] = useState<DataPanel | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [extractor, setExtractor] = useExtractor();
  const r = tab.outcome.result;
  const columns = useMemo(() => (r ? r.columns.map((c) => ({ name: c.name, type: c.typeName })) : []), [r]);
  const source = useDatabase((s) => s.sources.find((source) => source.id === splitTarget(tab.sourceId).id));
  const driver = source?.driver ?? "sqlite";

  // Editing a result in place (like DataGrip): only a plain select of one base
  // table, carrying the table's primary key, on a writable data source.
  const text = tab.outcome.statement.text;
  const editability = useMemo(() => resultEditability(text, driver), [text, driver]);
  const model = useDatabase((s) => s.completion[tab.sourceId]) ?? null;
  const target = useMemo(() => {
    if (editability.kind !== "editable" || tab.sessionTables === "all") return null;
    return resolveTarget(editability, model, tab.sessionTables === "unqualified" ? "" : tab.schema);
  }, [editability, model, tab.schema, tab.sessionTables]);
  const queryExport = useMemo(() => {
    const exported = queryTable(text, driver, tab.schema, model);
    return { ...exported, target: exported.target ?? quoteIdent(exported.table, driver) };
  }, [text, driver, tab.schema, model]);
  const detailsId = target ? detailsKey(tab.sourceId, target.schema ?? "", target.table) : null;
  const details = useDatabase((s) => (detailsId ? s.details[detailsId] : undefined));
  const detailsValue = details?.status === "ok" ? details.value : null;
  useEffect(() => {
    // Only when never loaded: a failed fetch must not retry on every state change.
    if (target && !details) void loadDetails(tab.sourceId, target.schema ?? "", target.table);
  }, [target, details, tab.sourceId]);
  // Map display positions to original indices to distinguish duplicate aliases and preserve key lookups on submit.
  const layoutKey = useMemo(() => JSON.stringify([tab.id, columns]), [tab.id, columns]);
  const [layout, setLayout] = useState<{ key: string; order: number[] } | null>(null);
  const order = layout?.key === layoutKey ? layout.order : null;
  const reorderColumns = (indices: readonly number[]) => {
    const next = indices.map((i) => order?.[i] ?? i);
    setLayout({ key: layoutKey, order: next });
  };
  const resultNames = useMemo(() => r?.columns.map((c) => c.name) ?? [], [r]);
  const eq = useMemo(
    () => (a: string | null | undefined, b: string | null | undefined) =>
      !!a && !!b && columnKey(a, driver) === columnKey(b, driver),
    [driver],
  );
  const sources = useMemo(
    () =>
      editability.kind === "editable"
        ? resultColumnSources(editability.items, resultNames, detailsValue?.columns.map((c) => c.name) ?? null, eq)
        : [],
    [editability, resultNames, detailsValue, eq],
  );
  const pasteInsertColumns = useMemo(() => resultNames.filter((_, i) => sources[i] !== null), [resultNames, sources]);
  const pk = useMemo(() => {
    if (!detailsValue) return null;
    return pkResultColumns(
      detailsValue.columns.filter((c) => c.primaryKey).map((c) => c.name),
      sources,
      resultNames,
      eq,
    );
  }, [detailsValue, sources, resultNames, eq]);
  // Nullability and defaults follow the table's details once they load (they gate Set NULL / Set DEFAULT).
  // A computed or renamed column has none, also when it is named like a column of the table.
  const gridColumns = useMemo(
    () =>
      columns.map((c, i) => {
        const d = detailsValue?.columns.find((x) => eq(x.name, sources[i]));
        return {
          ...c,
          type: d?.dataType ?? c.type,
          primaryKey: !!pk?.includes(c.name),
          nullable: d?.nullable,
          default: d?.default ?? null,
          generation: d?.generation,
        };
      }),
    [columns, pk, detailsValue, sources, eq],
  );
  const displayColumns = useMemo(() => order?.map((i) => gridColumns[i]!) ?? gridColumns, [order, gridColumns]);
  const readOnlySource = source?.readOnly ?? false;
  const editable =
    editability.kind === "editable" &&
    !!target &&
    !!pk &&
    !readOnlySource &&
    canModifyTable(driver) &&
    sources.some((s) => s !== null);

  // The pending edits belong to the result they were made on: fresh rows (a re-run,
  // another page) start over.
  const edits = useSyncExternalStore(subscribeResults, () => (r && keptEdits.get(r)) ?? NO_EDITS);
  const setEdits = (f: (e: PendingEdits) => PendingEdits) => {
    if (r) setKeptEdits(r, f(keptEdits.get(r) ?? NO_EDITS));
  };
  const loaded = r?.rows.length ?? 0;
  const rowCount = loaded + edits.inserts.length;
  // Cells the page carries only the start of are read whole on demand and re-render the grid.
  const wholeCells = useCutCells();
  const value = useCallback(
    (row: number, col: number): Cell => {
      const name = resultNames[col]!;
      if (row >= loaded) return edits.inserts[row - loaded]?.get(name) ?? null;
      const upd = edits.updates.get(row);
      if (upd?.has(name)) return upd.get(name)!;
      return r ? cellOf(r, row, col) : null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wholeCells` changes when a cut cell is read
    [r, resultNames, loaded, edits, wholeCells],
  );
  const truncated = useCallback(
    (row: number, col: number) => (r && row < loaded ? cutLength(r, row, col) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wholeCells` changes when a cut cell is read
    [r, loaded, wholeCells],
  );
  const displayValue = useCallback((row: number, col: number) => value(row, order?.[col] ?? col), [value, order]);
  const displayTruncated = useCallback(
    (row: number, col: number) => truncated(row, order?.[col] ?? col),
    [truncated, order],
  );
  /** Reads cut cells whole (failing with a notification: `null`). */
  const loadFull = async (cells: ReadonlyArray<{ row: number; col: number }>): Promise<Cell[] | null> => {
    try {
      return await loadCells(tab, cells);
    } catch (e) {
      notifications().notify({
        level: "error",
        title: "Cannot read the whole value",
        body: e instanceof Error ? e.message : String(e),
        key: "db-whole-value",
      });
      return null;
    }
  };

  /** Whether an edit can write this column: one of the table, and not one the database computes. */
  const writable = (col: number) => !!sources[col] && gridColumns[col]!.generation !== "computed";

  const editRows = (left: number, rows: GridEditRow[]) => {
    if (!editable || busy || !r) return;
    const columnName = (displayCol: number) => {
      const col = order?.[displayCol] ?? displayCol;
      return writable(col) ? resultNames[col]! : null;
    };
    setEdits((e) =>
      stageGridEdits(e, loaded, left, rows, columnName, (row, col) => cellOf(r, row, order?.[col] ?? col)),
    );
  };

  const onResetCell = (row: number, col: number) => {
    setEdits((e) => {
      const inserts = [...e.inserts];
      const ins = new Map(inserts[row - loaded]);
      ins.delete(resultNames[col]!);
      inserts[row - loaded] = ins;
      return { ...e, inserts };
    });
  };

  const deleteRows = (rows: number[]) =>
    setEdits((e) => {
      const deletes = new Set(e.deletes);
      const insertsGone = new Set(rows.filter((row) => row >= loaded).map((row) => row - loaded));
      for (const row of rows) if (row < loaded) deletes.add(row);
      return { ...e, deletes, inserts: e.inserts.filter((_, i) => !insertsGone.has(i)) };
    });

  const shownResult = useRef(r);
  shownResult.current = r;
  // Duplicate Row selects the first copy, scrolling to it: the copies go to the end of the page.
  const [revealCell, setRevealCell] = useState<{ row: number; col: number } | null>(null);
  const duplicateSelected = async (rows: number[]) => {
    const copy = resultNames.flatMap((name, index) =>
      writable(index) && !pk?.includes(name) ? [{ name, index }] : [],
    );
    if (!rows.length || !r) return;
    // The page carries only the start of a long value, and a copy of that would be submitted.
    const cut = rows.flatMap((row) =>
      copy
        .filter((c) => truncated(row, c.index) !== null && !edits.updates.get(row)?.has(c.name))
        .map((c) => ({ row, col: c.index })),
    );
    if (cut.length) {
      // A submit meanwhile would end by dropping the edits, these copies among them.
      setSubmittingResult(r, true);
      const read = await loadFull(cut);
      setSubmittingResult(r, false);
      if (!read || shownResult.current !== r) return;
    }
    setRevealCell({
      row: loaded + edits.inserts.length,
      col: order && copy.length ? order.indexOf(copy[0]!.index) : (copy[0]?.index ?? 0),
    });
    setEdits((e) => duplicateRows(e, rows, copy, value));
  };
  // The new row goes to the end of the page: it is selected and scrolled to.
  const addRow = () => {
    setRevealCell({ row: loaded + edits.inserts.length, col: 0 });
    setEdits((e) => ({ ...e, inserts: [...e.inserts, new Map()] }));
  };
  const restoreRows = (rows: number[]) =>
    setEdits((e) => ({ ...e, deletes: new Set([...e.deletes].filter((d) => !rows.includes(d))) }));

  const dirty = hasEdits(edits);
  const submitting = useSyncExternalStore(subscribeResults, () => !!r && submittingResults.has(r));
  const busy = submitting || !!tab.busy;
  const rerun = () => discardingEdits(edits, () => void rerunResult(tab.id));

  /** The pending changes of `result`, for the backend. */
  const pendingChanges = async (result: NonNullable<typeof r>, key: string[]) => {
    // The key of a row identifies it by its whole value.
    const keyCells = [...edits.updates.keys(), ...edits.deletes].flatMap((row) =>
      key
        .map((name) => ({ row, col: resultNames.indexOf(name) }))
        .filter((c) => cutLength(result, c.row, c.col) !== null),
    );
    if (keyCells.length) await loadCells(tab, keyCells);
    return buildRowEdits(resultNames, rowsOf(result), key, edits);
  };
  /** The statements `list` is submitted as. */
  const statementsOf = (list: DbRowEdit[], into: NonNullable<typeof target>) =>
    withConnection(tab.sourceId, () =>
      call(commands.dbEditStatements(tab.sourceId, into.schema ?? "", into.table, list)),
    );

  const preview = async () => {
    if (r && target && pk) await previewChanges(async () => statementsOf(await pendingChanges(r, pk), target));
  };

  const submit = async () => {
    if (!r || !target || !pk || !editable || busy || submittingResults.has(r)) return;
    setSubmittingResult(r, true);
    try {
      const list = await pendingChanges(r, pk);
      // The Output log shows what the submit is about to change; an older remote host cannot tell.
      if (hostSupports("db_edit_statements"))
        for (const s of await statementsOf(list, target)) log("statement", s, undefined, tab.path);
      const n = await withConnection(tab.sourceId, () =>
        call(commands.dbApplyEdits(tab.sourceId, target.schema ?? "", target.table, list)),
      );
      log("result", `${target.table}: ${n} row(s) changed`, undefined, tab.path);
      notifications().notify({ level: "info", title: `${target.table}: ${n} row(s) changed`, key: "db-submit" });
      // Also when this pane was unmounted meanwhile: the applied edits must not come back.
      setKeptEdits(r, NO_EDITS);
      await rerunResult(tab.id);
    } catch (e) {
      log("error", e instanceof Error ? e.message : String(e), undefined, tab.path);
      notifications().notify({
        level: "error",
        title: "Changes were not submitted",
        body: e instanceof Error ? e.message : String(e),
        key: "db-submit",
      });
    } finally {
      setSubmittingResult(r, false);
    }
  };

  const firstRowNumber = (tab.page ?? 0) * (tab.pageSize ?? 0) + 1;
  /** The result to export or copy: the whole values, not the starts the page carries. */
  const exportSource = async (): Promise<ExportData | null> => {
    if (!r) return null;
    if (hasCutCells(r)) {
      try {
        await loadPage(tab);
      } catch (e) {
        notifications().notify({
          level: "error",
          title: "Cannot read the whole values",
          body: e instanceof Error ? e.message : String(e),
          key: "db-whole-value",
        });
        return null;
      }
    }
    return {
      columns: displayColumns.map(({ name, type, primaryKey, generation }) => ({ name, type, primaryKey, generation })),
      rows: order ? rowsOf(r).map((row) => order.map((i) => row[i]!)) : rowsOf(r),
      driver,
      rowNumber: (row) => firstRowNumber + row,
      ...queryExport,
    };
  };
  const showExport = async (at: { x: number; y: number }) => {
    const data = await exportSource();
    if (data) showContextMenu(at, exportMenu(data, data.table, extractor));
  };

  // Submit / Revert / Go to Column (⌘↩ / ⌥⌘Z / ⌘F12) reach the latest state through the handle, as in the table editor.
  const canSubmit = editable && dirty && !busy;
  const rowsEditable = editable && !busy && view === "table";
  // As in IDEA, rows already marked for deletion cannot be deleted again.
  const canDeleteRows = useCallback(
    (rows: number[]) => rowsEditable && rows.length > 0 && !rows.every((row) => edits.deletes.has(row)),
    [rowsEditable, edits.deletes],
  );
  // The grid's selected rows, read by the Delete Rows button. Only whether they can be deleted is state, so moving the
  // selection re-renders the result only when the button turns on or off. The grid reports the rows again when this
  // callback changes, which is when the rule does.
  const selectedRows = useRef<number[]>([]);
  const [canDeleteSelected, setCanDeleteSelected] = useState(false);
  const onSelectedRowsChange = useCallback(
    (rows: number[]) => {
      selectedRows.current = rows;
      setCanDeleteSelected(canDeleteRows(rows));
    },
    [canDeleteRows],
  );
  const viewRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<TableEditorHandle>({
    dirty: false,
    submit: () => {},
    revert: () => {},
    preview: () => {},
    showColumns: () => {},
  });
  const [columnsAt, setColumnsAt] = useState<{ x: number; y: number } | null>(null);
  const [revealColumn, setRevealColumn] = useState<{ col: number } | null>(null);
  useLayoutEffect(() => {
    const handle = handleRef.current;
    handle.dirty = canSubmit;
    handle.submit = () => {
      if (canSubmit) void submit();
    };
    handle.preview = () => {
      if (canSubmit) void preview();
    };
    handle.revert = () => {
      if (!busy) setEdits(() => emptyEdits());
    };
    handle.showColumns = () => {
      const rect = viewRef.current?.getBoundingClientRect();
      if (view === "table" && rect) setColumnsAt({ x: rect.left + rect.width / 2, y: rect.top + 48 });
    };
    const pager = r ? pagerOf(tab) : null;
    handle.commands = pager
      ? {
          reload: { enabled: () => !busy, run: rerun },
          firstPage: { enabled: () => pager.canPrevious, run: () => pager.go(0) },
          previousPage: { enabled: () => pager.canPrevious, run: () => pager.go(pager.page - 1) },
          nextPage: { enabled: () => pager.canNext, run: () => pager.go(pager.page + 1) },
          lastPage: { enabled: () => pager.canLast, run: () => void pager.goLast() },
          addRow: { enabled: () => rowsEditable, run: addRow },
          duplicateRows: { enabled: (rows) => rowsEditable && rows.length > 0, run: duplicateSelected },
          exportData: {
            enabled: () => true,
            run: () => {
              const rect = viewRef.current?.querySelector("[data-db-export]")?.getBoundingClientRect();
              if (rect) void showExport({ x: rect.left, y: rect.bottom });
            },
          },
          deleteRows: { enabled: canDeleteRows, run: deleteRows },
          restoreRows: {
            enabled: (rows) => rowsEditable && rows.some((row) => edits.deletes.has(row)),
            run: restoreRows,
          },
          revertRows: {
            enabled: (rows) => rowsEditable && rowsHaveEdits(edits, rows, loaded),
            run: (rows) => setEdits((e) => revertRows(e, rows, loaded)),
          },
        }
      : undefined;
    tableEditorChanged(handle);
  });
  const hasResult = !!r;
  useEffect(
    () => (hasResult && viewRef.current ? registerTableEditor(viewRef.current, handleRef.current) : undefined),
    [hasResult],
  );

  if (!r) return null;
  const tableLabel = target ? `${target.schema ? `${target.schema}.` : ""}${target.table}` : "";
  // Edits name their columns, so a name that is there twice can't be edited.
  const duplicateNames = resultNames.some((name, i) => resultNames.slice(0, i).some((other) => eq(name, other)));
  const tablePkCount = detailsValue?.columns.filter((c) => c.primaryKey).length ?? 0;
  let notice: string | null = null;
  if (!editable) {
    if (driver === "jdbc") notice = tx("Use the query console to change JDBC data.");
    else if (driver === "clickhouse") notice = tx("Use the query console to change ClickHouse data.");
    else if (readOnlySource) notice = tx("Read-only data source.");
    else if (editability.kind === "readonly") notice = readonlyNotice(editability.reason);
    else if (tab.sessionTables === "all")
      notice = tx("Read-only: USE or a temporary table in this console may have changed which table the query reads.");
    else if (!target && tab.sessionTables)
      notice = tx(
        "Read-only: this console changed its schema or created a temporary table. To edit, write the table name with its schema.",
      );
    else if (!target) notice = tx("Read-only: the table schema could not be identified in the result database.");
    else if (detailsValue && tablePkCount > 0 && duplicateNames)
      notice = tx("Read-only: the result has several columns with the same name.");
    else if (details?.status === "error" || (detailsValue && tablePkCount > 0))
      // The result exists but doesn't carry every key column (or the keys are unknown).
      notice = tx`Read-only: the result has no primary key of ${tableLabel}.`;
    else if (detailsValue) notice = tx("Read-only: the table has no primary key to identify rows.");
    // else: the table's details are still loading.
  }
  return (
    <div className={styles.view} ref={viewRef} data-db-table-editor="">
      <Toolbar className={styles.toolbar} aria-label="Result actions">
        <IconButton icon="database" title="Table" aria-pressed={view === "table"} onClick={() => setView("table")} />
        <IconButton icon="db-chart" title="Chart" aria-pressed={view === "chart"} onClick={() => setView("chart")} />
        <span className={styles.toolbarSeparator} />
        <IconButton
          icon="refresh"
          title="Rerun Query"
          shortcut={shortcutLabel("db.reloadPage")}
          disabled={busy}
          onClick={rerun}
        />
        {!onClose && <PinButton tab={tab} />}
        <EditButtons
          canAdd={rowsEditable}
          canDelete={rowsEditable && canDeleteSelected}
          canSubmit={canSubmit}
          onAdd={addRow}
          onDelete={() => deleteRows(selectedRows.current)}
          onRevert={() => setEdits(() => emptyEdits())}
          onPreview={() => void preview()}
          onSubmit={() => void submit()}
        />
        {view === "table" && (
          <IconButton
            icon="search"
            title="Search"
            shortcut={shortcutLabel("find.inFile")}
            aria-pressed={searchOpen}
            onClick={() => setSearchOpen(!searchOpen)}
          />
        )}
        {tab.busy && <Spinner size={12} />}
        {tab.busy && tab.pageSize === ALL_ROWS && (
          <IconButton icon="stop" title="Cancel Loading" onClick={() => cancelResultLoad(tab.id)} />
        )}
        <span className={styles.spacer} />
        <ExtractorSelect value={extractor} onChange={setExtractor} />
        <IconButton
          icon="export"
          title="Export Data"
          shortcut={shortcutLabel("db.exportData")}
          data-db-export=""
          onClick={(e) => void showExport({ x: e.clientX, y: e.clientY })}
        />
        {view === "table" && <PanelToggle panel={panel} onChange={setPanel} />}
        <StatementButton tab={tab} busy={busy} onExecute={rerun} />
        {view === "table" && <TableColoringMenu />}
        {onClose && <IconButton icon="close" title="Close" onClick={onClose} />}
      </Toolbar>
      {view === "chart" ? (
        <div className={styles.fill}>
          <ChartView columns={columns} rows={r.rows} driver={driver} />
        </div>
      ) : (
        <>
          {notice && (
            <div className={styles.notice} role="note">
              {notice}
            </div>
          )}
          <div className={styles.fill}>
            <DataView
              columns={displayColumns}
              onReorderColumns={reorderColumns}
              rowCount={rowCount}
              fixedRows={loaded}
              driver={driver}
              pasteInsertTarget={editable ? queryExport.target : undefined}
              pasteInsertColumns={editable ? pasteInsertColumns : undefined}
              value={displayValue}
              truncated={displayTruncated}
              loadFull={
                order ? (cells) => loadFull(cells.map(({ row, col }) => ({ row, col: order[col]! }))) : loadFull
              }
              panel={panel}
              onPanelChange={setPanel}
              onSelectedRowsChange={onSelectedRowsChange}
              extractor={{ value: extractor, onChange: setExtractor, table: exportSource }}
              searchOpen={searchOpen}
              onSearchOpenChange={setSearchOpen}
              firstRowNumber={firstRowNumber}
              pager={<Pager tab={tab} disabled={busy} />}
              aria-label={tab.title}
              rowState={(row) => (row >= loaded ? "inserted" : edits.deletes.has(row) ? "deleted" : null)}
              isModified={(row, col) => !!edits.updates.get(row)?.has(resultNames[order?.[col] ?? col]!)}
              editable={editable && !busy}
              onEdit={(row, col, v) => editRows(col, [{ row, values: [v] }])}
              onPasteRows={editRows}
              onResetCell={(row, col) => onResetCell(row, order?.[col] ?? col)}
              revealColumn={revealColumn}
              revealCell={revealCell}
              rowMenu={(rows) =>
                editable && !busy
                  ? [
                      { kind: "action", action: "db.duplicateRows", arg: { rows, editor: handleRef.current } },
                      {
                        kind: "action",
                        action: "db.deleteRows",
                        icon: "minus",
                        arg: { rows, editor: handleRef.current },
                      },
                      { kind: "action", action: "db.restoreRows", arg: { rows, editor: handleRef.current } },
                      {
                        kind: "action",
                        action: "db.revertSelected",
                        icon: "revert",
                        arg: { rows, editor: handleRef.current },
                      },
                    ]
                  : []
              }
            />
          </div>
        </>
      )}
      {columnsAt && (
        <ColumnsPopup
          anchor={columnsAt}
          table={tableLabel || tab.title}
          columns={displayColumns}
          onPick={(col) => {
            setColumnsAt(null);
            setRevealColumn({ col });
          }}
          onClose={() => setColumnsAt(null)}
        />
      )}
    </div>
  );
}

interface PlanRow {
  node: DbPlanNode;
  index: number;
  key: string;
}

/** IDEA's operation icons: a table for scans of one, a key for index lookups, an arrow for the statement. */
function planIcon(r: PlanRow): string | null {
  if (r.index < 0) return "arrow-left";
  if (/index/i.test(r.node.operation)) return "db-key";
  if (/scan/i.test(r.node.operation)) return "db-table";
  return null;
}

/** IDEA's Query Plan tab: the operation tree with its parameters, the selected operation's properties beside it. */
function PlanResult({ tab }: { tab: ResultTab }) {
  const plan = useMemo(() => tab.plan ?? [], [tab.plan]);
  const rows = useMemo(() => plan.map((node, index): PlanRow => ({ node, index, key: String(index) })), [plan]);
  // IDEA roots the operations in the statement itself ("Select").
  const statement = useMemo((): PlanRow => {
    const kind = /^\s*(\w+)/.exec(tab.outcome.statement.text)?.[1]?.toLowerCase() ?? "statement";
    const operation = kind[0]!.toUpperCase() + kind.slice(1);
    return {
      node: { parent: null, operation, params: "", properties: [{ name: "Operation", value: kind }] },
      index: -1,
      key: "statement",
    };
  }, [tab.outcome.statement.text]);
  const [selected, setSelected] = useState(-1);
  // Everything starts expanded, a re-explained plan too.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const keys = useMemo(() => [statement.key, ...rows.map((r) => r.key)], [statement, rows]);
  const expanded = useMemo(() => new Set(keys.filter((k) => !collapsed.has(k))), [keys, collapsed]);
  const setExpanded = (next: ReadonlySet<string>) => setCollapsed(new Set(keys.filter((k) => !next.has(k))));
  const children = (r: PlanRow) =>
    r === statement ? rows.filter((c) => c.node.parent === null) : rows.filter((c) => c.node.parent === r.index);
  const props = (selected < 0 ? statement : rows[selected])?.node.properties ?? [];
  const selectedKey = selected < 0 ? statement.key : String(selected);
  return (
    <div className={styles.view}>
      <Toolbar className={styles.toolbar} aria-label="Result actions">
        <IconButton icon="refresh" title="Explain Again" disabled={tab.busy} onClick={() => void rerunResult(tab.id)} />
        <PinButton tab={tab} />
        {tab.busy && <Spinner size={12} />}
      </Toolbar>
      <div className={clsx(styles.fill, styles.planView)}>
        <div className={styles.planTree}>
          <div className={styles.planHeader}>
            <span>
              <T>Operation</T>
            </span>
            <span>
              <T>Params</T>
            </span>
          </div>
          {plan.length ? (
            <Tree<PlanRow>
              aria-label="Query plan"
              roots={[statement]}
              selected={new Set([selectedKey])}
              expanded={expanded}
              onExpandedChange={setExpanded}
              getKey={(r) => r.key}
              getLabel={(r) => r.node.operation}
              getChildren={(r) => children(r)}
              isExpandable={(r) => children(r).length > 0}
              onSelectionChange={(_, lead) => lead && setSelected(lead.index)}
              renderNode={(r) => (
                <span className={styles.planRow}>
                  <span className={styles.planOperation}>
                    {planIcon(r) && <Icon name={planIcon(r)!} size={16} />}
                    {r.node.operation}
                  </span>
                  <span className={styles.planParams}>{r.node.params}</span>
                </span>
              )}
            />
          ) : (
            <EmptyState title="Empty plan" />
          )}
        </div>
        <table className={styles.planProperties} aria-label={tx("Plan node properties")}>
          <thead>
            <tr>
              <th>
                <T>Property</T>
              </th>
              <th>
                <T>Value</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {props.map((p) => (
              <tr key={p.name}>
                <td>{p.name}</td>
                <td>{p.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** IDEA's Pin Tab: the console's next runs leave this result alone. */
function PinButton({ tab }: { tab: ResultTab }) {
  return (
    <IconButton icon="pin" title="Pin Tab" aria-pressed={!!tab.pinned} onClick={() => pinResult(tab.id, !tab.pinned)} />
  );
}

/** The most recently started console request, while it runs. */
function useLatestExecution(path?: string): [string, ConsoleExecution] | undefined {
  return useDatabase(
    useShallow((s) => {
      if (path !== undefined) return s.executions[path] ? [path, s.executions[path]] : undefined;
      let latest: [string, ConsoleExecution] | undefined;
      for (const entry of Object.entries(s.executions))
        if (!latest || entry[1].startedAt > latest[1].startedAt) latest = entry;
      return latest;
    }),
  );
}

function ExecutingBar({ path, execution }: { path: string; execution: ConsoleExecution }) {
  const shown = usePaneShown();
  const startedAt = execution.active?.startedAt ?? execution.startedAt;
  const canStop = useDatabase((s) => path in s.running);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [startedAt, shown]);
  const name = basename(path);
  const count = execution.statements;
  const index = execution.active ? execution.active.index + 1 : null;
  const label =
    count === 1
      ? tx`Executing in ${name}…`
      : index === null
        ? tx`Executing ${count} statements in ${name}…`
        : tx`Executing statement ${index} of ${count} in ${name}…`;
  return (
    <div className={styles.executing}>
      <Spinner size={12} decorative />
      <span className={styles.executingText} title={path} role="status">
        {label}
      </span>
      <span className={styles.executingTime} aria-hidden="true">
        {formatElapsed(Math.max(0, now - startedAt))}
      </span>
      {canStop && <IconButton icon="stop" title="Stop" tone="danger" onClick={() => cancelConsole(path)} />}
    </div>
  );
}

export function ResultsView() {
  return <ResultsContent />;
}

export function ResultsContent({ path, clientSelector }: { path?: string; clientSelector?: ReactNode }) {
  const results = useDatabase(useShallow((s) => resultsFor(s, path)));
  const execution = useLatestExecution(path);
  const active = useDatabase((s) => activeResultFor(s, path));
  const hasOutput = useDatabase((s) => s.output.length > 0);
  const tabPrefix = path === undefined ? "db-results" : "db-output-results";
  const panel = useRef<HTMLDivElement>(null);
  /** Tab from a result tab: its table, plan tree or output log (IDEA focuses the tab's content). */
  const focusContent = () => {
    const target = panel.current?.querySelector<HTMLElement>('[role="grid"], [role="tree"], [role="log"]');
    target?.focus();
    return !!target && document.activeElement === target;
  };
  useEffect(() => {
    const syncFocus = () => {
      const scope = document.activeElement?.closest<HTMLElement>("[data-database-results]");
      setContext("dbResultsFocus", !!scope);
      setContext("dbResultsPath", scope?.dataset.databaseResultsPath);
    };
    document.addEventListener("focusin", syncFocus);
    syncFocus();
    return () => {
      document.removeEventListener("focusin", syncFocus);
      syncFocus();
    };
  }, [path]);
  const tabMenu = (id: string, e: MouseEvent) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    showContextMenu(e.clientX || e.clientY ? e : { x: rect.left, y: rect.bottom }, resultTabMenu(Number(id), path), {
      owner: e.currentTarget,
    });
  };
  const executing = execution && <ExecutingBar path={execution[0]} execution={execution[1]} />;
  if (path === undefined && !results.length && !hasOutput && executing)
    return <div className={styles.view}>{executing}</div>;
  if (path === undefined && !results.length && !hasOutput)
    return (
      <EmptyState title="No results">
        {tx`Execute a statement in a query console with ${shortcutLabel("db.execute") ?? formatBinding(hostBinding("Meta+Enter"))}.`}
      </EmptyState>
    );
  const tab = results.find((r) => r.id === active);
  return (
    <div
      className={styles.view}
      data-focus-scope=""
      data-database-results=""
      data-database-results-path={path}
      onKeyDown={(e) => {
        if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
        const tab = (e.target as Element).closest<HTMLElement>('[role="tab"]');
        if (!tab?.id.startsWith(`${tabPrefix}-tab-`)) return;
        e.preventDefault();
        const rect = tab.getBoundingClientRect();
        showContextMenu(
          { x: rect.left, y: rect.bottom },
          resultTabMenu(Number(tab.id.slice(tabPrefix.length + "-tab-".length)), path),
          { owner: tab.parentElement },
        );
      }}
    >
      <ToolWindowContentTabs>
        <div className={clientSelector ? styles.outputStrip : undefined}>
          {clientSelector}
          <Tabs
            className={styles.resultTabs}
            variant="compact"
            aria-label="Results"
            activeId={tab ? String(tab.id) : String(OUTPUT_TAB)}
            panelIdPrefix={tabPrefix}
            focusContent={focusContent}
            onSelect={(id) => selectResult(Number(id), path)}
            onClose={(id) => closeResult(Number(id))}
            onTogglePin={(id) => {
              const r = results.find((r) => r.id === Number(id));
              if (r) pinResult(r.id, !r.pinned);
            }}
            onContextMenu={tabMenu}
            items={[
              { id: String(OUTPUT_TAB), label: "Output", icon: "db-console", closable: false },
              ...results.map((r) => ({
                id: String(r.id),
                label: r.title,
                verbatim: true,
                icon: r.plan ? "db-plan" : "db-table",
                closable: true,
                pinned: r.pinned,
                tooltip: r.outcome.statement.text,
              })),
            ]}
          />
        </div>
      </ToolWindowContentTabs>
      {executing}
      <div
        ref={panel}
        className={styles.fill}
        role="tabpanel"
        id={`${tabPrefix}-panel-${tab ? tab.id : OUTPUT_TAB}`}
        aria-labelledby={`${tabPrefix}-tab-${tab ? tab.id : OUTPUT_TAB}`}
      >
        {!tab ? (
          <Output path={path} />
        ) : tab.plan ? (
          <PlanResult key={tab.id} tab={tab} />
        ) : (
          <Result key={tab.id} tab={tab} />
        )}
      </div>
    </div>
  );
}
