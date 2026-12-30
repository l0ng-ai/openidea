/**
 * Table data editor (editor tab): pages of rows with sorting (header click),
 * a WHERE filter, and pending cell edits / added / deleted rows submitted
 * together in one transaction. Tables without a primary key are read-only.
 */
import { canModifyTable, columnReference } from "./objects";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type DbQueryResult,
  type DbSortKey,
  type DbTablePage,
  type RequestId,
} from "@/platform/ipc";
import { Button, EmptyState, IconButton, Select, Spinner, Toolbar, showContextMenu, type MenuItem } from "@/ui";
import { editorService, notifications, useEditorTabId, type EditorInput } from "@/workbench/contributions";
import { SqlFilterInput } from "./SqlFilterInput";
import { FilterHistoryMenu } from "./FilterHistoryMenu";
import { AutoRefreshMenu } from "./AutoRefreshMenu";
import { pauseAutoRefresh, useAutoRefreshTimer } from "./autoRefresh";
import { clearHistory, historyEntries, recordHistory, removeHistory, type FilterHistoryKind } from "./filterHistory";
import { ColumnsPopup } from "./ColumnsPopup";
import {
  TableColoringMenu,
  DataView,
  ExtractorSelect,
  PanelToggle,
  copyFormatOf,
  exportMenu,
  type DataPanel,
} from "./DataView";
import { tableTarget, type ExportData, type ExportFormat } from "./export";
import {
  buildRowEdits,
  colorVar,
  emptyEdits,
  formatOrderBy,
  hasEdits,
  parseOrderBy,
  duplicateRows,
  revertRows,
  rowsHaveEdits,
  type Cell,
  type PendingEdits,
} from "./model";
import {
  loadCompletion,
  loadSources,
  openDialog,
  openDdl,
  prefetchDdl,
  sourceById,
  useDatabase,
  withConnection,
} from "./store";
import {
  registerTableLoad,
  tableInput,
  tableLoadCancel,
  takePendingColumn,
  usePendingColumns,
  type TableRef,
} from "./tableInput";
import { relatedRows, type RelatedRows } from "./relatedRows";
import { declaredKeys, relationModel, virtualKeysOf } from "./virtualKeys";
import styles from "./Database.module.css";
import { registerTableEditor, tableEditorChanged, type TableEditorHandle } from "./tableEditorFocus";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { ALL_ROWS, ALL_ROWS_CHUNK, pageWindow, supportsAllRows } from "./resultView";
import { discardingEdits } from "./unsubmittedEdits";
import { hasMysqlExecutableComment } from "./sql/readOnly";

const PAGE_SIZES = ["100", "500", "1000", "5000"];

export { tableTitle } from "./tableInput";

/** WHERE, ORDER BY and page of a table tab, kept when a tab that is no longer kept alive mounts again. */
interface TableViewState {
  offset: number;
  limit: number;
  sort: DbSortKey[];
  filterText: string;
  filter: string;
  horizontalScrollLeft: number;
}

const MAX_VIEW_STATES = 100;
const viewStates = new Map<string, TableViewState>();

function rememberViewState(key: string, state: TableViewState) {
  viewStates.delete(key);
  viewStates.set(key, state);
  if (viewStates.size > MAX_VIEW_STATES) viewStates.delete(viewStates.keys().next().value!);
}

/** Filters of the table tabs that are open: a WHERE to show instead of theirs. */
const filterRequests = new Map<string, (where: string) => void>();

/** Opens a table's tab showing the rows `where` matches (Go to Related Rows). */
export function openTableRows(id: string, schema: string, table: string, catalog: string | undefined, where: string) {
  const input = tableInput(id, schema, table, catalog);
  const apply = filterRequests.get(input.key);
  if (apply) apply(where);
  else
    rememberViewState(input.key, {
      offset: 0,
      limit: viewStates.get(input.key)?.limit ?? 500,
      sort: [],
      filterText: where,
      filter: where,
      horizontalScrollLeft: 0,
    });
  void editorService().openInput(input, { focus: true });
}

/** Test hook: forget the remembered table view states. */
export function _resetTableViewStates() {
  viewStates.clear();
}

export function TableEditor({ input }: { input: EditorInput }) {
  const ref = input.data as TableRef;
  const [initial] = useState(() => viewStates.get(input.key));
  const [offset, setOffset] = useState(initial?.offset ?? 0);
  const [limit, setLimit] = useState(initial?.limit ?? 500);
  const [sort, setSort] = useState<DbSortKey[]>(initial?.sort ?? []);
  const [filterText, setFilterText] = useState(initial?.filterText ?? "");
  const [filter, setFilter] = useState(initial?.filter ?? "");
  // A ref, not state: scrolling must not re-render the editor.
  const scrollLeft = useRef(initial?.horizontalScrollLeft ?? 0);
  useEffect(
    () =>
      rememberViewState(input.key, {
        offset,
        limit,
        sort,
        filterText,
        filter,
        horizontalScrollLeft: scrollLeft.current,
      }),
    [input.key, offset, limit, sort, filterText, filter],
  );
  const onHorizontalScroll = useCallback(
    (left: number) => {
      scrollLeft.current = left;
      const state = viewStates.get(input.key);
      if (state) state.horizontalScrollLeft = left;
    },
    [input.key],
  );
  const [nonce, setNonce] = useState(0);
  // The DDL travels to the backend and back, so the button shows it is working instead of
  // leaving a click with nothing on screen for a few hundred milliseconds.
  const [ddlBusy, setDdlBusy] = useState(false);
  const [edits, setEdits] = useState<PendingEdits>(emptyEdits);
  const [panel, setPanel] = useState<DataPanel | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [extractor, setExtractor] = useState<ExportFormat>("csv");
  // The ORDER BY field while it's being edited; it shows the sort otherwise.
  const [orderDraft, setOrderDraft] = useState<string | null>(null);
  const [whereHistory, setWhereHistory] = useState<string[]>(() => historyEntries(ref, "where"));
  const [orderHistory, setOrderHistory] = useState<string[]>(() => historyEntries(ref, "order"));
  const [historyOpen, setHistoryOpen] = useState<FilterHistoryKind | null>(null);
  // The history buttons come first in the labels, so each label names its input.
  const fieldId = useId();
  const whereField = useRef<HTMLLabelElement>(null);
  const orderField = useRef<HTMLLabelElement>(null);
  const focusField = (kind: FilterHistoryKind) =>
    (kind === "where" ? whereField : orderField).current?.querySelector<HTMLInputElement>("input")?.focus();
  const pickHistory = (kind: FilterHistoryKind, entry: string) => {
    if (kind === "where") setFilterText(entry);
    else setOrderDraft(entry);
    setHistoryOpen(null);
    // Once the field shows the entry: an empty field opens its column list on focus, which takes Enter.
    requestAnimationFrame(() => focusField(kind));
  };
  // The page for the current parameters (`key`); stale while loading.
  const [loadedPage, setLoadedPage] = useState<{ key: string; page: DbTablePage | null; error: string | null } | null>(
    null,
  );
  const [allLoading, setAllLoading] = useState(false);
  // The page state `loadedPage` belongs to, restored when a load is cancelled before it has rows.
  const lastLoaded = useRef<{
    identity: string;
    offset: number;
    limit: number;
    sort: DbSortKey[];
    filterText: string;
    filter: string;
    nonce: number;
  } | null>(null);
  // Submitted edits stay pending until the reload shows them: a reload that is cancelled or fails
  // drops them, or they could be submitted twice.
  const editsSubmitted = useRef(false);
  const dropSubmittedEdits = () => {
    if (editsSubmitted.current) setEdits(emptyEdits());
    editsSubmitted.current = false;
  };
  const tabId = useEditorTabId() ?? input.key;
  const filterTextRef = useRef(filterText);
  filterTextRef.current = filterText;
  const identity = JSON.stringify([ref.id, ref.catalog, ref.schema, ref.table]);
  const key = JSON.stringify([ref.id, ref.catalog, ref.schema, ref.table, filter, sort, offset, limit, nonce]);
  const loadedPageRef = useRef(loadedPage);
  loadedPageRef.current = loadedPage;
  const loading = loadedPage?.key !== key;
  const all = limit === ALL_ROWS;
  const busy = loading || allLoading;
  const page = loadedPage?.page ?? null;
  const error = loadedPage?.error ?? null;
  const reload = () => setNonce((n) => n + 1);

  useEffect(() => {
    const id: RequestId = nextRequestId();
    let done = false;
    let stopped = false;
    let currentRequest: RequestId = id;
    const pageRequest = (request: RequestId, pageOffset: number, pageLimit: number, cursorLoad: string | null) =>
      withConnection(ref.id, () =>
        call(
          ref.catalog === undefined
            ? commands.dbTablePage(
                request,
                ref.id,
                ref.schema,
                ref.table,
                filter || null,
                sort,
                pageOffset,
                pageLimit,
                cursorLoad,
              )
            : commands.dbCatalogTablePage(
                request,
                ref.id,
                ref.catalog,
                ref.schema,
                ref.table,
                filter || null,
                sort,
                pageOffset,
                pageLimit,
              ),
        ),
      );
    if (loadedPageRef.current?.key === key) {
      // A cancelled/errored load restored the view that is already in `loadedPage`: do not
      // restart it (especially a restored All view), and keep the old rows under their own key.
      setAllLoading(false);
      return () => {
        stopped = true;
      };
    }
    prefetchDdl(ref.id, ref.schema, ref.table, ref.catalog);
    let loadedAny = false;
    const driver = sourceById(ref.id)?.driver ?? "sqlite";
    const view = { identity, offset, limit, sort, filterText: filterTextRef.current, filter, nonce };
    const loadId = all ? String(id) : null;
    const failureKey = `db-all-rows-${identity}`;
    let released = false;
    const releaseCursor = () => {
      if (loadId === null || released) return;
      released = true;
      void call(commands.dbReleaseCursor(loadId)).catch(() => {});
    };
    const restorePreviousPage = (finitePage = all) => {
      const previous = lastLoaded.current;
      if (previous && previous.identity === identity) {
        // Restore the whole showing page state (filter/sort included), never old rows under a new key.
        setOffset(previous.offset);
        setLimit(previous.limit);
        setSort(previous.sort);
        // A text typed but not applied stays: this load did not use it.
        if (previous.filter !== filter) setFilterText(previous.filterText);
        setFilter(previous.filter);
        setNonce(previous.nonce);
      } else if (finitePage) {
        // No previous page on this table (cold open): leave All for a usable finite page.
        setOffset(0);
        setLimit(500);
      } else {
        // No rows to go back to: the tab says Cancelled and waits for a reload.
        setLoadedPage({ key, page: null, error: null });
      }
    };
    if (
      all &&
      (ref.catalog !== undefined ||
        !supportsAllRows(driver) ||
        (driver === "mysql" && hasMysqlExecutableComment(filter)))
    ) {
      // All rows needs a cursor-backed driver and a plain read-only filter; a persisted All view
      // falls back to a finite page.
      setAllLoading(false);
      setOffset(0);
      setLimit(500);
      return () => {
        stopped = true;
      };
    }
    setAllLoading(all);
    const cancel = (finitePage = all) => {
      stopped = true;
      // Its next reload would start again what was just cancelled.
      pauseAutoRefresh(tabId);
      unregister();
      setAllLoading(false);
      releaseCursor();
      void commands.cancelRequest(currentRequest);
      dropSubmittedEdits();
      if (!loadedAny) restorePreviousPage(finitePage);
    };
    const unregister = registerTableLoad(tabId, cancel);
    void (async () => {
      try {
        if (!all) {
          const p = await pageRequest(id, offset, limit, null);
          if (!stopped) {
            // The first page may be the one a failed All fell back to: that failure stays on screen.
            if (lastLoaded.current?.identity === identity) notifications().expire?.(failureKey);
            lastLoaded.current = view;
            setLoadedPage({ key, page: p, error: null });
            setEdits(emptyEdits());
            editsSubmitted.current = false;
          }
          return;
        }
        // All rows arrive in chunks appended to one virtualized table page.
        let loaded: DbTablePage | null = null;
        let nextOffset = 0;
        while (!stopped) {
          const request = nextOffset === 0 ? id : nextRequestId();
          currentRequest = request;
          // oxlint-disable-next-line no-await-in-loop -- chunks are read in order from one cursor snapshot
          const p = await pageRequest(request, nextOffset, ALL_ROWS_CHUNK, loadId);
          if (stopped) return;
          if (!loaded) {
            notifications().expire?.(failureKey);
            loaded = {
              ...p,
              offset: 0,
              result: { ...p.result, rows: [], truncated: [], hasMore: p.result.hasMore },
            };
            setEdits(emptyEdits());
            editsSubmitted.current = false;
          }
          const rows: DbQueryResult["rows"] = loaded.result.rows;
          const truncated: DbQueryResult["truncated"] = loaded.result.truncated ?? (loaded.result.truncated = []);
          const rowOffset = rows.length;
          for (const cut of p.result.truncated ?? []) truncated.push({ ...cut, row: cut.row + rowOffset });
          rows.push(...p.result.rows);
          loaded = {
            ...loaded,
            result: {
              ...loaded.result,
              rows,
              truncated,
              hasMore: p.result.hasMore,
              elapsedMs: Math.max(loaded.result.elapsedMs ?? 0, p.result.elapsedMs ?? 0),
            },
          };
          loadedAny = true;
          lastLoaded.current = view;
          setLoadedPage({ key, page: loaded, error: null });
          nextOffset += p.result.rows.length;
          if (!p.result.hasMore || p.result.rows.length === 0) break;
        }
      } catch (e) {
        if (!stopped && isCancelled(e)) {
          // Deactivate and Refresh cancel the source's loads: a query for a finite page would connect it again.
          cancel(false);
        } else if (!stopped) {
          // As in IDEA: trying again by itself could ask for a password at every interval.
          pauseAutoRefresh(tabId);
          dropSubmittedEdits();
          if (all) releaseCursor();
          const message = e instanceof Error ? e.message : String(e);
          if (all && !loadedAny) {
            restorePreviousPage();
            setAllLoading(false);
            // The restored rows look like a load that worked.
            notifications().notify({
              level: "error",
              title: tx`Cannot load all rows of ${ref.table}`,
              body: message,
              key: failureKey,
            });
          } else {
            lastLoaded.current = view;
            setLoadedPage((prev) => ({ key, page: prev?.page ?? null, error: message }));
          }
        }
      } finally {
        done = true;
        unregister();
        if (all && !stopped) setAllLoading(false);
      }
    })();
    return () => {
      if (!done && !stopped) void commands.cancelRequest(currentRequest);
      stopped = true;
      unregister();
      releaseCursor();
    };
  }, [key, identity, tabId, ref.id, ref.catalog, ref.schema, ref.table, filter, sort, offset, limit, nonce, all]);

  const columns = page?.result.columns ?? [];
  const names = columns.map((c) => c.name);
  const pk = page?.details.columns.filter((c) => c.primaryKey).map((c) => c.name) ?? [];
  const sources = useDatabase((s) => s.sources);
  const virtualKeys = useMemo(
    () => virtualKeysOf(ref.schema, ref.table, page?.details, ref.catalog === undefined ? declaredKeys(ref.id) : []),
    // `declaredKeys` reads `sources`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page, ref.id, ref.schema, ref.table, ref.catalog, sources],
  );
  const fkColumns = new Set([...(page?.details.foreignKeys ?? []), ...virtualKeys].flatMap((k) => k.columns));
  const source = sourceById(ref.id);
  const driver = source?.driver ?? "sqlite";
  const target = tableTarget(driver, ref.schema, ref.table, ref.catalog);
  const editable = ref.catalog === undefined && pk.length > 0 && !source?.readOnly && canModifyTable(driver);
  const loaded = page?.result.rows.length ?? 0;
  const rowCount = loaded + edits.inserts.length;
  const gridColumns = useMemo(
    () =>
      columns.map((c) => {
        const d = page?.details.columns.find((x) => x.name === c.name);
        return {
          name: c.name,
          type: d?.dataType ?? c.typeName,
          comment: d?.comment,
          primaryKey: pk.includes(c.name),
          foreignKey: fkColumns.has(c.name),
          nullable: d?.nullable,
          default: d?.default ?? null,
        };
      }),
    // `pk` / `fkColumns` derive from `page` and `virtualKeys`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page, virtualKeys],
  );

  const value = useCallback(
    (row: number, col: number): Cell => {
      const name = names[col]!;
      if (row >= loaded) {
        const ins = edits.inserts[row - loaded];
        return ins?.has(name) ? ins.get(name)! : null;
      }
      const upd = edits.updates.get(row);
      if (upd?.has(name)) return upd.get(name)!;
      return page?.result.rows[row]?.[col] ?? null;
    },
    // `names` / `loaded` derive from `page`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page, edits],
  );

  const onEdit = (row: number, col: number, v: Cell) => {
    const name = names[col]!;
    setEdits((e) => {
      const next: PendingEdits = { updates: new Map(e.updates), deletes: new Set(e.deletes), inserts: [...e.inserts] };
      if (row >= loaded) {
        const ins = new Map(next.inserts[row - loaded]);
        ins.set(name, v);
        next.inserts[row - loaded] = ins;
      } else {
        const upd = new Map(next.updates.get(row));
        if ((page?.result.rows[row]?.[col] ?? null) === v) upd.delete(name);
        else upd.set(name, v);
        if (upd.size) next.updates.set(row, upd);
        else next.updates.delete(row);
      }
      return next;
    });
  };

  const onResetCell = (row: number, col: number) => {
    setEdits((e) => {
      const inserts = [...e.inserts];
      const ins = new Map(inserts[row - loaded]);
      ins.delete(names[col]!);
      inserts[row - loaded] = ins;
      return { ...e, inserts };
    });
  };

  const deleteRows = (rows: number[]) => {
    if (!editable || busy) return;
    setEdits((e) => {
      const deletes = new Set(e.deletes);
      const insertsGone = new Set(rows.filter((r) => r >= loaded).map((r) => r - loaded));
      for (const r of rows) if (r < loaded) deletes.add(r);
      return { ...e, deletes, inserts: e.inserts.filter((_, i) => !insertsGone.has(i)) };
    });
  };

  // Duplicate Row selects the first copy, scrolling to it: the copies go to the end of the page.
  const [revealCell, setRevealCell] = useState<{ row: number; col: number } | null>(null);
  const duplicateSelected = (rows: number[]) => {
    if (!editable || busy) return;
    const copy = names.flatMap((name, index) => (pk.includes(name) ? [] : [{ name, index }]));
    if (!rows.length) return;
    setRevealCell({ row: loaded + edits.inserts.length, col: copy[0]?.index ?? 0 });
    setEdits((e) => duplicateRows(e, rows, copy, value));
  };

  const submitting = useRef(false);
  const submit = async () => {
    if (!page || !editable || busy) return;
    submitting.current = true;
    try {
      const n = await call(
        commands.dbApplyEdits(ref.id, ref.schema, ref.table, buildRowEdits(names, page.result.rows, pk, edits)),
      );
      notifications().notify({ level: "info", title: `${ref.table}: ${n} row(s) changed`, key: "db-submit" });
      editsSubmitted.current = true;
      reload();
    } catch (e) {
      notifications().notify({
        level: "error",
        title: "Changes were not submitted",
        body: e instanceof Error ? e.message : String(e),
        key: "db-submit",
      });
    } finally {
      submitting.current = false;
    }
  };

  /** Shows the rows `next` describes, which drops the edits of these. */
  const showRows = (next: Partial<Pick<TableViewState, "offset" | "limit" | "sort" | "filter">>) => {
    const shown = { offset, limit, sort, filter };
    const to = { ...shown, ...next };
    if (JSON.stringify(to) === JSON.stringify(shown)) return;
    discardingEdits(edits, () => {
      setOffset(to.offset);
      setLimit(to.limit);
      setSort(to.sort);
      setFilter(to.filter);
    });
  };
  const showRowsRef = useRef(showRows);
  showRowsRef.current = showRows;
  useEffect(() => {
    filterRequests.set(input.key, (where) => {
      setFilterText(where);
      showRowsRef.current({ offset: 0, filter: where });
    });
    return () => void filterRequests.delete(input.key);
  }, [input.key]);
  // Referencing rows come from the source's schema model (cached per source).
  const hasPage = !!page;
  useEffect(() => {
    if (!hasPage || ref.catalog !== undefined) return;
    void loadCompletion(ref.id);
    // A restored tab can open before anything has read the sources, which hold the virtual keys.
    if (!useDatabase.getState().loaded) void loadSources();
  }, [hasPage, ref.id, ref.catalog]);
  const relatedEntries = (rows: number[]): MenuItem[] => {
    const row = rows.length === 1 ? rows[0]! : -1;
    if (!page || row < 0 || row >= loaded) return [];
    const model = ref.catalog === undefined ? relationModel(ref.id) : null;
    // The page's details already hold the table's own keys, a reference to itself included.
    const incoming = (model?.foreignKeys ?? []).filter(
      (k) =>
        k.refSchema === ref.schema && k.refTable === ref.table && (k.schema !== ref.schema || k.table !== ref.table),
    );
    // The model also knows whether the table a virtual key points to still exists.
    const virtual = virtualKeys.filter((k) => !model || model.foreignKeys.includes(k));
    const keys = [...page.details.foreignKeys, ...virtual, ...incoming];
    const found = relatedRows(
      ref.schema,
      ref.table,
      keys,
      (c) => (names.includes(c) ? value(row, names.indexOf(c)) : undefined),
      (c) => gridColumns.find((g) => g.name === c)?.type ?? "",
      source?.driver,
    );
    if (!found.length) return [];
    const entry = (r: RelatedRows): MenuItem => ({
      label: `${r.table} (${r.columns.join(", ")})`,
      verbatim: true,
      disabled: r.where === null,
      run: () => openTableRows(ref.id, r.schema, r.table, ref.catalog, r.where!),
    });
    const referenced = found.filter((r) => r.direction === "referenced");
    const referencing = found.filter((r) => r.direction === "referencing");
    return [
      ...(referenced.length ? [{ kind: "header", label: "Referenced Rows" } as const, ...referenced.map(entry)] : []),
      ...(referencing.length
        ? [{ kind: "header", label: "Referencing Rows" } as const, ...referencing.map(entry)]
        : []),
    ];
  };
  const relatedMenu = (rows: number[]): MenuItem[] => {
    const submenu = relatedEntries(rows);
    if (!submenu.length) return [];
    return [{ label: "Go to Related Rows", shortcut: shortcutLabel("db.goToRelatedRows"), submenu }];
  };
  // A selected row can have scrolled out of the virtualized grid.
  const relatedPopup = (rows: number[]) => {
    if (rows.length !== 1) return null;
    const cell = viewRef.current?.querySelector('[role="gridcell"][aria-selected="true"]');
    if (!cell) return null;
    const items = relatedEntries(rows);
    return items.some((item) => "run" in item && !item.disabled) ? { cell, items } : null;
  };
  const showRelated = (rows: number[]) => {
    const popup = relatedPopup(rows);
    if (!popup) return;
    const { left, bottom } = popup.cell.getBoundingClientRect();
    showContextMenu({ x: left, y: bottom }, popup.items, { owner: popup.cell, title: "Go to Related Rows" });
  };
  const reloadPage = () => discardingEdits(edits, reload);
  // Open value editors, whose text is not in `edits` yet.
  const openEditors = useRef(0);
  const onEditingChange = useCallback((editing: boolean) => void (openEditors.current += editing ? 1 : -1), []);
  useAutoRefreshTimer(tabId, ref.id, {
    loading: busy,
    held: () => openEditors.current > 0 || submitting.current,
    edited: hasEdits(edits),
    reload,
  });
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false);
  const previousPage = () => showRows({ offset: Math.max(0, offset - limit) });
  const nextPage = () => showRows({ offset: offset + limit });

  const onSort = (column: string, add: boolean) => {
    const cur = sort.find((k) => k.column === column);
    // asc → desc → none.
    const next = !cur ? { column, descending: false } : !cur.descending ? { column, descending: true } : null;
    const rest = add ? sort.filter((k) => k.column !== column) : [];
    showRows({ sort: next ? [...rest, next] : rest });
  };

  // The rows being loaded drop the edits: none can be added meanwhile.
  const rowsEditable = editable && !busy;
  // As in IDEA, rows already marked for deletion cannot be deleted again.
  const canDeleteRows = useCallback(
    (rows: number[]) => rowsEditable && rows.length > 0 && !rows.every((r) => edits.deletes.has(r)),
    [rowsEditable, edits.deletes],
  );
  // The grid's selected rows, read by the Delete Rows button. Only whether they can be deleted is state, so moving the
  // selection re-renders the editor only when the button turns on or off. The grid reports the rows again when this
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
  const dirty = hasEdits(edits);
  // Submit / Revert actions (⌘↩ / ⌥⌘Z) reach the latest state through the handle.
  const viewRef = useRef<HTMLDivElement>(null);
  const handle = useRef<TableEditorHandle>({
    dirty: false,
    submit: () => {},
    revert: () => {},
    showColumns: () => {},
  }).current;
  handle.dirty = editable && dirty && !busy;
  handle.submit = () => {
    if (editable && dirty && !busy) void submit();
  };
  handle.revert = () => {
    if (editable && !busy) setEdits(emptyEdits());
  };
  const [columnsAt, setColumnsAt] = useState<{ x: number; y: number } | null>(null);
  const [revealColumn, setRevealColumn] = useState<{ col: number } | null>(null);
  // A column the Database view opened this table at (double-click or Edit Data on a column).
  const pendingColumn = usePendingColumns((s) => s[input.key]);
  useEffect(() => {
    if (pendingColumn === undefined || !page) return;
    takePendingColumn(input.key);
    const col = gridColumns.findIndex((c) => c.name === pendingColumn);
    if (col >= 0) setRevealColumn({ col });
  }, [pendingColumn, page, gridColumns, input.key]);
  handle.showColumns = () => {
    const r = viewRef.current?.getBoundingClientRect();
    if (page && r) setColumnsAt({ x: r.left + r.width / 2, y: r.top + 48 });
  };
  const focusGrid = () => viewRef.current?.querySelector<HTMLElement>("[data-db-cell-grid]")?.focus();
  handle.editFilter = (kind) => {
    const input = viewRef.current?.querySelector<HTMLInputElement>(`[data-sql-filter="${kind}"] input`);
    input?.focus();
    input?.select();
  };
  // The new row goes to the end of the page: it is selected and scrolled to.
  const addRow = () => {
    setRevealCell({ row: loaded + edits.inserts.length, col: 0 });
    setEdits((e) => ({ ...e, inserts: [...e.inserts, new Map()] }));
  };
  const showDdl = async () => {
    setDdlBusy(true);
    try {
      await openDdl(ref.id, ref.schema, ref.table, ref.catalog);
    } finally {
      setDdlBusy(false);
    }
  };
  const restoreRows = (rows: number[]) =>
    setEdits((e) => ({ ...e, deletes: new Set([...e.deletes].filter((d) => !rows.includes(d))) }));
  const exportSource = (p: DbTablePage): ExportData => ({
    columns: gridColumns,
    rows: p.result.rows,
    table: ref.table,
    target,
    driver,
  });
  const showExport = (at: { x: number; y: number }) =>
    page && showContextMenu(at, exportMenu(exportSource(page), `${ref.schema}.${ref.table}`, extractor));
  const canPrevious = offset > 0 && !busy && !all;
  const canNext = !!page?.result.hasMore && !busy && !all;
  handle.commands = {
    reload: { enabled: () => !busy, run: reloadPage },
    autoRefresh: { enabled: () => true, run: () => setRefreshMenuOpen(true) },
    firstPage: { enabled: () => canPrevious, run: () => showRows({ offset: 0 }) },
    previousPage: { enabled: () => canPrevious, run: previousPage },
    nextPage: { enabled: () => canNext, run: nextPage },
    addRow: { enabled: () => rowsEditable, run: addRow },
    duplicateRows: { enabled: (rows) => rowsEditable && rows.length > 0, run: duplicateSelected },
    relatedRows: { enabled: (rows) => !!relatedPopup(rows), run: showRelated },
    exportData: {
      enabled: () => !!page,
      run: () => {
        const r = viewRef.current?.querySelector("[data-db-export]")?.getBoundingClientRect();
        if (r) showExport({ x: r.left, y: r.bottom });
      },
    },
    deleteRows: { enabled: canDeleteRows, run: deleteRows },
    restoreRows: { enabled: (rows) => rowsEditable && rows.some((r) => edits.deletes.has(r)), run: restoreRows },
    revertRows: {
      enabled: (rows) => rowsEditable && rowsHaveEdits(edits, rows, loaded),
      run: (rows) => setEdits((e) => revertRows(e, rows, loaded)),
    },
  };
  useEffect(() => registerTableEditor(viewRef.current!, handle), [handle]);
  useEffect(() => tableEditorChanged(handle), [handle, dirty, editable]);
  const orderInvalid = orderDraft !== null && !parseOrderBy(orderDraft, names);
  const hasMore = page?.result.hasMore ?? false;
  const { first, last, total } = pageWindow({
    page: all ? 0 : offset / limit,
    pageSize: limit,
    rows: loaded,
    hasMore,
    total: null,
  });
  const singlePage = !all && offset === 0 && !hasMore;
  const tint = colorVar(source?.color);
  return (
    <div
      className={styles.view}
      ref={viewRef}
      data-db-table-editor=""
      style={tint ? ({ "--db-source-tint": tint } as CSSProperties) : undefined}
    >
      <Toolbar className={clsx(styles.toolbar, tint && styles.sourceTinted)} aria-label="Table actions">
        <IconButton
          icon="refresh"
          title="Reload Page"
          shortcut={shortcutLabel("db.reloadPage")}
          onClick={reloadPage}
          disabled={busy}
        />
        {/* Before Cancel Running Statements, as in IDEA's data editor toolbar. */}
        <AutoRefreshMenu tabId={tabId} open={refreshMenuOpen} onOpenChange={setRefreshMenuOpen} />
        <IconButton
          icon="stop"
          className={styles.cancelStatements}
          title="Cancel Running Statements"
          shortcut={shortcutLabel("db.cancelRunningStatements")}
          disabled={!busy}
          onClick={() => tableLoadCancel(tabId)?.()}
        />
        <IconButton
          icon="search"
          title="Search"
          shortcut={shortcutLabel("find.inFile")}
          aria-pressed={searchOpen}
          onClick={() => setSearchOpen(!searchOpen)}
        />
        <Button
          variant="ghost"
          size="small"
          title="Show DDL"
          disabled={ddlBusy || ref.catalog !== undefined || source?.driver === "jdbc"}
          onClick={() => void showDdl()}
        >
          DDL
        </Button>
        {editable && (
          <>
            <span className={styles.toolbarSeparator} />
            <IconButton
              icon="plus"
              title="Add Row"
              shortcut={shortcutLabel("db.addRow")}
              disabled={busy}
              onClick={addRow}
            />
            {/* After Add Row, as in IDEA's data editor toolbar. */}
            <IconButton
              icon="minus"
              title="Delete Rows"
              shortcut={shortcutLabel("db.deleteRows")}
              disabled={!canDeleteSelected || busy}
              onClick={() => deleteRows(selectedRows.current)}
            />
            <IconButton
              icon="revert"
              title="Revert"
              shortcut={shortcutLabel("db.revertChanges")}
              disabled={!dirty || busy}
              onClick={() => setEdits(emptyEdits())}
            />
            <IconButton
              icon="arrow-up"
              title="Submit"
              shortcut={shortcutLabel("db.submitChanges")}
              disabled={!dirty || busy}
              onClick={() => void submit()}
            />
          </>
        )}
        {busy && <Spinner size={12} />}
        <span className={styles.spacer} />
        <ExtractorSelect value={extractor} onChange={setExtractor} />
        <IconButton
          icon="export"
          title="Export Data"
          shortcut={shortcutLabel("db.exportData")}
          data-db-export=""
          disabled={!page}
          onClick={(e) => showExport({ x: e.clientX, y: e.clientY })}
        />
        <IconButton
          icon="general-import"
          title="Import Data from File…"
          disabled={!rowsEditable}
          onClick={() => openDialog({ kind: "import", id: ref.id, schema: ref.schema, table: ref.table })}
        />
        <PanelToggle panel={panel} onChange={setPanel} />
        <TableColoringMenu />
      </Toolbar>
      <div
        className={styles.filterBar}
        // Both popups open under the field: its history closes when the field takes the focus.
        onFocus={(e) => e.target.tagName === "INPUT" && setHistoryOpen(null)}
      >
        <label className={styles.filterField} ref={whereField} htmlFor={`${fieldId}-where`}>
          <IconButton
            icon="db-filter-dropdown"
            size="small"
            title="Filter History"
            pressed={historyOpen === "where"}
            aria-haspopup="listbox"
            aria-expanded={historyOpen === "where"}
            onClick={() => setHistoryOpen(historyOpen === "where" ? null : "where")}
          />
          <span aria-hidden="true">WHERE</span>
          <SqlFilterInput
            id={`${fieldId}-where`}
            kind="where"
            schema={ref.schema}
            table={ref.table}
            columns={gridColumns}
            driver={sourceById(ref.id)?.driver ?? "sqlite"}
            value={filterText}
            onChange={setFilterText}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (historyOpen) setHistoryOpen(null);
                else focusGrid();
                return;
              }
              if (e.key === "ArrowDown" && !e.ctrlKey && !e.metaKey) {
                if (whereHistory.length) {
                  e.preventDefault();
                  setHistoryOpen("where");
                }
                return;
              }
              if (e.key === "Enter") {
                const query = filterText.trim();
                if (query) setWhereHistory(recordHistory(ref, "where", query));
                setHistoryOpen(null);
                showRows({ offset: 0, filter: query });
              }
            }}
          />
        </label>
        <label className={styles.filterField} ref={orderField} htmlFor={`${fieldId}-order`}>
          <IconButton
            icon="db-sort-dropdown"
            size="small"
            title="Order by History"
            pressed={historyOpen === "order"}
            aria-haspopup="listbox"
            aria-expanded={historyOpen === "order"}
            onClick={() => setHistoryOpen(historyOpen === "order" ? null : "order")}
          />
          <span aria-hidden="true">ORDER BY</span>
          <SqlFilterInput
            id={`${fieldId}-order`}
            kind="order"
            schema={ref.schema}
            table={ref.table}
            columns={gridColumns}
            driver={sourceById(ref.id)?.driver ?? "sqlite"}
            invalid={orderInvalid}
            value={orderDraft ?? formatOrderBy(sort)}
            onChange={setOrderDraft}
            // Not for its own history, which takes the focus: Escape there returns to the typed text.
            onBlur={() => !orderInvalid && historyOpen !== "order" && setOrderDraft(null)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (historyOpen) setHistoryOpen(null);
                else {
                  setOrderDraft(null);
                  focusGrid();
                }
                return;
              }
              if (e.key === "ArrowDown" && !e.ctrlKey && !e.metaKey) {
                if (orderHistory.length) {
                  e.preventDefault();
                  setHistoryOpen("order");
                }
                return;
              }
              if (e.key !== "Enter" || orderDraft === null) return;
              const next = parseOrderBy(orderDraft, names);
              if (!next) return;
              const text = orderDraft.trim();
              if (text) setOrderHistory(recordHistory(ref, "order", text));
              setHistoryOpen(null);
              showRows({ offset: 0, sort: next });
              setOrderDraft(null);
            }}
          />
        </label>
      </div>
      {historyOpen === "where" && (
        <FilterHistoryMenu
          anchor={whereField}
          label="Filter History"
          entries={whereHistory}
          onPick={(entry) => pickHistory("where", entry)}
          onRemove={(entry) => setWhereHistory(removeHistory(ref, "where", entry))}
          onClear={() => {
            setWhereHistory(clearHistory(ref, "where"));
            setHistoryOpen(null);
          }}
          onClose={() => setHistoryOpen(null)}
        />
      )}
      {historyOpen === "order" && (
        <FilterHistoryMenu
          anchor={orderField}
          label="Order by History"
          entries={orderHistory}
          onPick={(entry) => pickHistory("order", entry)}
          onRemove={(entry) => setOrderHistory(removeHistory(ref, "order", entry))}
          onClear={() => {
            setOrderHistory(clearHistory(ref, "order"));
            setHistoryOpen(null);
          }}
          onClose={() => setHistoryOpen(null)}
        />
      )}
      {page && !editable && (
        <div className={styles.notice}>
          {source?.driver === "jdbc"
            ? tx("Use the query console to change JDBC data.")
            : source?.driver === "clickhouse"
              ? tx("Use the query console to change ClickHouse data.")
              : pk.length
                ? tx("Read-only data source.")
                : tx("Read-only: the table has no primary key to identify rows.")}
        </div>
      )}
      {error ? (
        <pre className={styles.error}>{error}</pre>
      ) : !page ? (
        <EmptyState title={busy ? "Loading…" : "Cancelled"} />
      ) : (
        <div className={styles.fill}>
          <DataView
            aria-label={tx`${ref.table} data`}
            columns={gridColumns}
            rowCount={rowCount}
            fixedRows={loaded}
            revealColumn={revealColumn}
            revealCell={revealCell}
            value={value}
            panel={panel}
            onPanelChange={setPanel}
            onSelectedRowsChange={onSelectedRowsChange}
            copyFormat={copyFormatOf(extractor)}
            columnReference={(column) =>
              columnReference(source?.driver ?? "sqlite", ref.schema, ref.table, column, ref.catalog)
            }
            extractor={{
              value: extractor,
              onChange: setExtractor,
              table: () => exportSource(page),
            }}
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
            firstRowNumber={offset + 1}
            rowState={(r) => (r >= loaded ? "inserted" : edits.deletes.has(r) ? "deleted" : null)}
            isModified={(r, c) => !!edits.updates.get(r)?.has(names[c]!)}
            editable={rowsEditable}
            onEdit={onEdit}
            onEditingChange={onEditingChange}
            onResetCell={onResetCell}
            driver={source?.driver}
            pasteInsertTarget={target}
            sort={sort}
            onSort={onSort}
            initialScrollLeft={scrollLeft.current}
            onHorizontalScroll={onHorizontalScroll}
            pager={
              <Toolbar className={styles.resultPager} aria-label="Table pages">
                {!singlePage && (
                  <>
                    <IconButton
                      size="small"
                      icon="chevron-left"
                      title="Previous Page"
                      shortcut={shortcutLabel("db.previousPage")}
                      disabled={!canPrevious}
                      onClick={previousPage}
                    />
                    <span className={styles.resultPagerRange}>
                      {all && hasMore
                        ? tx`1-${last} loaded`
                        : loaded
                          ? tx`${first}-${last} of ${total ?? `${last + 1}+`}`
                          : tx`${loaded} rows`}
                    </span>
                    <IconButton
                      size="small"
                      icon="chevron-right"
                      title="Next Page"
                      shortcut={shortcutLabel("db.nextPage")}
                      disabled={!canNext}
                      onClick={nextPage}
                    />
                  </>
                )}
                <Select
                  variant="ghost"
                  aria-label="Page size"
                  value={String(limit)}
                  options={[
                    ...PAGE_SIZES.map((v) => ({ value: v, label: v })),
                    {
                      value: String(ALL_ROWS),
                      label: tx`All`,
                      disabled: ref.catalog !== undefined || !supportsAllRows(driver),
                    },
                  ]}
                  renderValue={singlePage ? () => tx`${loaded} rows` : undefined}
                  onChange={(v) => Number(v) !== limit && showRows({ offset: 0, limit: Number(v) })}
                />
              </Toolbar>
            }
            rowMenu={(rows) => [
              ...relatedMenu(rows),
              ...(editable
                ? ([
                    { kind: "action", action: "db.duplicateRows", arg: { rows, editor: handle } },
                    { kind: "action", action: "db.deleteRows", icon: "minus", arg: { rows, editor: handle } },
                    { kind: "action", action: "db.restoreRows", arg: { rows, editor: handle } },
                    { kind: "action", action: "db.revertSelected", icon: "revert", arg: { rows, editor: handle } },
                  ] as MenuItem[])
                : []),
            ]}
          />
        </div>
      )}
      {columnsAt && (
        <ColumnsPopup
          anchor={columnsAt}
          table={ref.table}
          columns={gridColumns}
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
