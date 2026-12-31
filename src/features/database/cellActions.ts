import { create } from "zustand";
import { registerActions, type ActionContext } from "@/platform/actions";
import { getContext, setContext, type ContextKeys } from "@/platform/context";
import { writeClipboardText } from "@/platform/clipboard";
import { AGGREGATE_ROWS, aggregateText, shownAggregate, type Aggregates } from "./resultView";
import type { CopyFormat } from "./Grid";
import { clearGridClipboard } from "./gridClipboard";

export type CellCopy = CopyFormat | "rowsTsv" | "rowsCsv";

/** The Copy Reference surface of a grid, or a context-menu target for one column. */
export interface CopyReferenceTarget {
  canCopyReference(column?: number): boolean;
  copyReference(column?: number): void;
}

/** How much of a grid is selected, and the first selected cell (its row and column number from 1). */
export interface GridSelection {
  cells: number;
  rows: number;
  row: number;
  column: number;
}

export interface CellActions {
  canToggle(): boolean;
  canSetNull(): boolean;
  canSetDefault(): boolean;
  canFilter(): boolean;
  toggle(): void;
  setNull(): void;
  setDefault(): void;
  /** Opens the local filter of the selected cell's column. */
  filter(): void;
  canEditCell(): boolean;
  editCell(): void;
  hasSelection(): boolean;
  copy(kind: CellCopy): void;
  canPaste(): boolean;
  paste(): Promise<void>;
  /** Whether Copy Reference can name the given column, or the selected cell's column when omitted. */
  canCopyReference(column?: number): boolean;
  copyReference(column?: number): void;
  /** Rows of the selection, top to bottom, as the loaded rows the editor's row actions take. */
  selectedRows(): number[];
  /** The Aggregates panel's figures for the selected cells; null without a selection. */
  aggregates(): Aggregates | null;
  selection(): GridSelection | null;
  /** Opens the Aggregates panel; absent on grids without side panels. */
  showAggregates?: () => void;
}

const AGGREGATE_KEY = "openidea.database.statusAggregate.v1";

/** The aggregate the status bar shows and Copy Aggregation Result copies (IDEA's Aggregator widget). */
export const useStatusAggregate = create<{ key: keyof Aggregates }>(() => {
  try {
    const stored = AGGREGATE_ROWS.find(([, key]) => key === localStorage.getItem(AGGREGATE_KEY));
    return { key: stored?.[1] ?? "sum" };
  } catch {
    return { key: "sum" };
  }
});

export function setStatusAggregate(key: keyof Aggregates): void {
  useStatusAggregate.setState({ key });
  try {
    localStorage.setItem(AGGREGATE_KEY, key);
  } catch {
    // Still applies until the IDE restarts.
  }
}

/** Copy Aggregation Result: one aggregate of the selection, as the Aggregates panel shows it. */
export function copyAggregate(grid: CellActions, key?: keyof Aggregates): void {
  const a = grid.aggregates();
  const text = a && aggregateText(a, key ?? shownAggregate(a, useStatusAggregate.getState().key));
  if (text !== null && text !== undefined) void writeClipboardText(text);
}

const grids = new WeakMap<Element, CellActions>();
let active: CellActions | null = null;

/**
 * The grid the status bar describes: the one with the focus, also while one of its cells is edited
 * and while a popup or the status bar itself has the focus. `change` counts its selection and data changes.
 */
export const useStatusGrid = create<{ grid: CellActions | null; change: number }>(() => ({ grid: null, change: 0 }));

function setStatusGrid(grid: CellActions | null): void {
  if (useStatusGrid.getState().grid !== grid) useStatusGrid.setState({ grid });
}

/** A grid's selection or data changed. */
export function cellGridChanged(actions: CellActions): void {
  if (useStatusGrid.getState().grid === actions) useStatusGrid.setState((s) => ({ change: s.change + 1 }));
}

/** The grid that has focus in `ctx` (not while a text field in it has focus). */
export function activeCellGrid(ctx: ContextKeys = getContext()): CellActions | null {
  return ctx.dbCellGridFocus ? active : null;
}

const COPIES: Array<[CellCopy, string, string]> = [
  ["tsv", "db.copyAsTsv", "Copy as TSV"],
  ["csv", "db.copyAsCsv", "Copy as CSV"],
  ["csvHeader", "db.copyAsCsvHeader", "Copy as CSV with header"],
  ["json", "db.copyAsJson", "Copy as JSON"],
  ["markdown", "db.copyAsMarkdown", "Copy as Markdown"],
  ["html", "db.copyAsHtml", "Copy as HTML"],
  ["onerow", "db.copyAsOneRow", "Copy as One-Row"],
  ["tsvHeader", "db.copyWithHeader", "Copy with Header"],
  ["rowsTsv", "db.copyRowsAsTsv", "Copy Rows as TSV"],
  ["rowsCsv", "db.copyRowsAsCsv", "Copy Rows as CSV"],
];

export function registerCellGrid(root: Element, actions: CellActions): () => void {
  grids.set(root, actions);
  return () => {
    grids.delete(root);
    if (useStatusGrid.getState().grid === actions) setStatusGrid(null);
    if (active === actions) {
      active = null;
      setContext("dbCellGridFocus", false);
    }
  };
}

export function installCellActions(): () => void {
  const onFocus = (event: FocusEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const root = target?.closest("[data-db-cell-grid]");
    // The editor area focuses a tab's host when the user returns to the tab.
    const shown = root ?? (target?.matches("[data-editor-focus]") ? target.querySelector("[data-db-cell-grid]") : null);
    if (shown) setStatusGrid(grids.get(shown) ?? null);
    else if (!target?.closest("[data-popup], [role=dialog], [data-status-bar]")) setStatusGrid(null);
    // A popup can query the grid that opened it with its captured context.
    if (!root && target?.closest("[data-popup], [role=dialog]")) {
      setContext("dbCellGridFocus", false);
      return;
    }
    active =
      root && !target?.closest("input, textarea, select, [contenteditable='true']") ? (grids.get(root) ?? null) : null;
    setContext("dbCellGridFocus", !!active);
  };
  document.addEventListener("focusin", onFocus);
  document.addEventListener("copy", clearGridClipboard, true);
  document.addEventListener("cut", clearGridClipboard, true);
  const handle = ({ arg, ctx }: ActionContext) => (arg as CellActions | undefined) ?? activeCellGrid(ctx);
  const dispose = registerActions([
    {
      id: "db.toggleBooleanCell",
      title: "Toggle Boolean Cell",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canToggle() ?? false,
      run: (c) => handle(c)?.toggle(),
    },
    {
      id: "db.setCellNull",
      title: "Set NULL",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canSetNull() ?? false,
      run: (c) => handle(c)?.setNull(),
    },
    {
      id: "db.setCellDefault",
      title: "Set DEFAULT",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canSetDefault() ?? false,
      run: (c) => handle(c)?.setDefault(),
    },
    {
      id: "db.localFilter",
      title: "Local Filter",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canFilter() ?? false,
      run: (c) => handle(c)?.filter(),
    },
    {
      id: "db.pasteCells",
      title: "Paste",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canPaste() ?? false,
      run: (c) => handle(c)?.paste(),
    },
    {
      id: "db.editCell",
      title: "Edit Cell",
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.canEditCell() ?? false,
      run: (c) => handle(c)?.editCell(),
    },
    {
      id: "db.copyAggregationResult",
      title: "Copy Aggregation Result",
      category: "Database",
      keywords: ["sum", "count", "aggregate", "total"],
      keyWhen: "dbCellGridFocus",
      enabled: (c) => handle(c)?.hasSelection() ?? false,
      run: (c) => {
        const grid = handle(c);
        if (grid?.hasSelection()) copyAggregate(grid);
      },
    },
    ...COPIES.map(([kind, id, title]) => ({
      id,
      title,
      category: "Database",
      keyWhen: "dbCellGridFocus",
      enabled: (c: ActionContext) => handle(c)?.hasSelection() ?? false,
      run: (c: ActionContext) => handle(c)?.copy(kind),
    })),
  ]);
  return () => {
    dispose();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("copy", clearGridClipboard, true);
    document.removeEventListener("cut", clearGridClipboard, true);
    clearGridClipboard();
    active = null;
    setStatusGrid(null);
    setContext("dbCellGridFocus", false);
  };
}
