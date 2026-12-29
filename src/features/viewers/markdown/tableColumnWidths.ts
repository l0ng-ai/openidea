/**
 * View-only draggable column resizing for Markdown tables across Preview Only,
 * Editor and Preview, and Live Preview. Column widths are stored per file and
 * table header signature in `localStorage` so `.md` source files stay clean GFM.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from "react";
import { tx, txPart } from "@/platform/i18n";
import { lockDragCursor } from "@/ui/dragCursor";
import proseStyles from "./MarkdownProse.module.css";
import { syncBalancedTableColumns } from "./tableAutoBalance";

export const MIN_TABLE_COLUMN_WIDTH = 48;
export const MAX_TABLE_COLUMN_WIDTH = 1600;
const EDGE_HIT_PX = 6;
const HANDLE_HALF_PX = 5;
const SCROLL_BLOCK = "[data-line], [data-table-scroll], .tableWrapper";
const STORAGE_KEY = "openidea.markdown.tableColumnWidths";
const MAX_STORED_FILES = 60;
const MAX_STORED_TABLES_PER_FILE = 50;

export interface TableColumnWidthsSpec {
  /** `"fill"` stores percentages summing to 100 (scales across pane widths); `"px"` stores explicit pixel widths. */
  mode: "fill" | "px";
  values: number[];
}

type StoredByFile = Record<string, Record<string, TableColumnWidthsSpec>>;

const memoryFallback: StoredByFile = {};
const listeners = new Map<string, Set<() => void>>();

function sanitizeSpec(raw: unknown): TableColumnWidthsSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as { mode?: unknown; values?: unknown };
  if (candidate.mode !== "fill" && candidate.mode !== "px") return null;
  if (!Array.isArray(candidate.values) || candidate.values.length < 2) return null;
  const values: number[] = [];
  for (const v of candidate.values) {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    values.push(v);
  }
  if (candidate.mode === "fill") {
    const sum = values.reduce((a, b) => a + b, 0);
    if (sum < 95 || sum > 105) return null;
  } else {
    for (let i = 0; i < values.length; i++) {
      values[i] = Math.max(MIN_TABLE_COLUMN_WIDTH, Math.min(MAX_TABLE_COLUMN_WIDTH, Math.round(values[i]!)));
    }
  }
  return { mode: candidate.mode, values };
}

function readAllStored(): StoredByFile {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...memoryFallback };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: StoredByFile = {};
    for (const [file, tables] of Object.entries(parsed)) {
      if (!tables || typeof tables !== "object" || Array.isArray(tables)) continue;
      const cleaned: Record<string, TableColumnWidthsSpec> = {};
      for (const [key, spec] of Object.entries(tables)) {
        const valid = sanitizeSpec(spec);
        if (valid) cleaned[key] = valid;
      }
      if (Object.keys(cleaned).length > 0) out[file] = cleaned;
    }
    return out;
  } catch {
    return { ...memoryFallback };
  }
}

function writeAllStored(data: StoredByFile): void {
  const files = Object.keys(data);
  while (files.length > MAX_STORED_FILES) {
    const oldest = files.shift()!;
    delete data[oldest];
  }
  for (const key of Object.keys(memoryFallback)) delete memoryFallback[key];
  Object.assign(memoryFallback, data);
  try {
    if (Object.keys(data).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage may be unavailable (private mode or quota); memoryFallback keeps widths for this session.
  }
}

function notifyFileListeners(filePath: string): void {
  const set = listeners.get(filePath);
  if (!set) return;
  for (const fn of set) fn();
}

export function subscribeTableColumnWidths(filePath: string, listener: () => void): () => void {
  let set = listeners.get(filePath);
  if (!set) {
    set = new Set();
    listeners.set(filePath, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(filePath);
  };
}

export function getTableColumnWidths(filePath: string, tableKey: string): TableColumnWidthsSpec | null {
  return readAllStored()[filePath]?.[tableKey] ?? null;
}

export function setTableColumnWidths(filePath: string, tableKey: string, spec: TableColumnWidthsSpec): void {
  const valid = sanitizeSpec(spec);
  if (!valid) return;
  const all = readAllStored();
  // Move file entry to the end for LRU eviction.
  const existing = all[filePath] ?? {};
  delete all[filePath];
  delete existing[tableKey];
  existing[tableKey] = valid;
  const tableKeys = Object.keys(existing);
  while (tableKeys.length > MAX_STORED_TABLES_PER_FILE) {
    delete existing[tableKeys.shift()!];
  }
  all[filePath] = existing;
  writeAllStored(all);
  notifyFileListeners(filePath);
}

export function deleteTableColumnWidths(filePath: string, tableKey: string): void {
  const all = readAllStored();
  const existing = all[filePath];
  if (!existing || !(tableKey in existing)) return;
  delete existing[tableKey];
  if (Object.keys(existing).length === 0) delete all[filePath];
  writeAllStored(all);
  notifyFileListeners(filePath);
}

/** Test helper: clears in-memory fallback cache alongside `localStorage.clear()`. */
export function resetTableColumnWidthsMemory(): void {
  for (const key of Object.keys(memoryFallback)) delete memoryFallback[key];
}

function firstRowCells(table: HTMLTableElement): HTMLTableCellElement[] | null {
  const row = table.rows[0];
  if (!row || row.cells.length < 2) return null;
  const cells = Array.from(row.cells);
  if (cells.some((cell) => cell.colSpan !== 1)) return null;
  return cells;
}

function tableSignature(table: HTMLTableElement): string | null {
  const cells = firstRowCells(table);
  if (!cells) return null;
  return cells.map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()).join("\u001f");
}

function isResizableTable(table: HTMLTableElement): boolean {
  if (table.hasAttribute("data-front-matter")) return false;
  if (table.parentElement?.closest("table")) return false;
  return firstRowCells(table) !== null;
}

/** Stable per-document key matching a table across Preview Only, Split, and Live Preview. */
export function tableColumnKey(table: HTMLTableElement, root: ParentNode): string | null {
  const sig = tableSignature(table);
  if (sig === null) return null;
  let occurrence = 0;
  for (const candidate of root.querySelectorAll("table")) {
    if (candidate === table) return `${sig}#${occurrence}`;
    if (isResizableTable(candidate) && tableSignature(candidate) === sig) occurrence++;
  }
  return null;
}

/** Rounded up: a column that fits its text exactly would wrap it when it loses a fraction of a pixel. */
function wholePx(width: number): number {
  return Math.max(MIN_TABLE_COLUMN_WIDTH, Math.min(MAX_TABLE_COLUMN_WIDTH, Math.ceil(width)));
}

/** Computes updated column widths for dragging divider `colIndex` by `deltaX` pixels. */
export function computeResizedColumnWidths(
  startWidths: readonly number[],
  colIndex: number,
  deltaX: number,
  containerWidth: number,
  existingMode: "fill" | "px" | null,
): TableColumnWidthsSpec {
  const count = startWidths.length;
  const nextPx = startWidths.map((w) => Math.max(MIN_TABLE_COLUMN_WIDTH, w));
  const totalStart = nextPx.reduce((a, b) => a + b, 0);

  if (colIndex < count - 1) {
    // Interior divider: shift width between adjacent columns so total table width stays steady.
    const leftStart = nextPx[colIndex]!;
    const rightStart = nextPx[colIndex + 1]!;
    const minDelta = MIN_TABLE_COLUMN_WIDTH - leftStart;
    const maxDelta = rightStart - MIN_TABLE_COLUMN_WIDTH;
    const clamped = Math.max(minDelta, Math.min(maxDelta, deltaX));
    nextPx[colIndex] = leftStart + clamped;
    nextPx[colIndex + 1] = rightStart - clamped;

    const useFill =
      existingMode === "fill" ||
      (existingMode === null && containerWidth > 0 && Math.abs(totalStart - containerWidth) <= 2);
    if (useFill) {
      const total = nextPx.reduce((a, b) => a + b, 0);
      const values = nextPx.map((w) => Number(((w / total) * 100).toFixed(2)));
      const headSum = values.slice(0, -1).reduce((a, b) => a + b, 0);
      values[values.length - 1] = Number(Math.max(1, 100 - headSum).toFixed(2));
      return { mode: "fill", values };
    }
    return {
      mode: "px",
      values: nextPx.map(wholePx),
    };
  }

  // Outer right border: resize the last column and total table width.
  nextPx[count - 1] = Math.max(MIN_TABLE_COLUMN_WIDTH, Math.min(MAX_TABLE_COLUMN_WIDTH, nextPx[count - 1]! + deltaX));
  return {
    mode: "px",
    values: nextPx.map(wholePx),
  };
}

function ensureTableScrollBlock(table: HTMLTableElement): void {
  const parent = table.parentElement;
  if (!parent || parent.matches(SCROLL_BLOCK)) return;
  const wrapper = table.ownerDocument.createElement("div");
  wrapper.dataset.tableScroll = "owned";
  parent.insertBefore(wrapper, table);
  wrapper.append(table);
}

function unwrapOwnedTableScrollBlock(table: HTMLTableElement): void {
  const parent = table.parentElement;
  if (!parent || parent.getAttribute("data-table-scroll") !== "owned") return;
  parent.replaceWith(table);
}

export function applyTableColumnWidths(table: HTMLTableElement, spec: TableColumnWidthsSpec): void {
  const cells = firstRowCells(table);
  if (!cells || cells.length !== spec.values.length) {
    clearTableColumnWidths(table);
    return;
  }
  ensureTableScrollBlock(table);
  delete table.dataset.colBalanced;

  let colgroup = table.querySelector<HTMLTableColElement>(":scope > colgroup");
  if (!colgroup) {
    colgroup = table.ownerDocument.createElement("colgroup");
    colgroup.dataset.mdColgroup = "";
    table.prepend(colgroup);
  }
  const cols = Array.from(colgroup.children).filter((child): child is HTMLTableColElement => child.tagName === "COL");
  // Only append/remove <col> nodes when we own the colgroup (TipTap owns its own <colgroup>).
  const ownsColgroup = colgroup.hasAttribute("data-md-colgroup") || colgroup.hasAttribute("data-md-auto-colgroup");
  if (ownsColgroup) {
    while (cols.length < cells.length) {
      const col = table.ownerDocument.createElement("col");
      colgroup.append(col);
      cols.push(col);
    }
    while (cols.length > cells.length) {
      cols.pop()!.remove();
    }
  }
  if (cols.length !== cells.length) {
    clearTableColumnWidths(table);
    return;
  }
  const unit = spec.mode === "fill" ? "%" : "px";
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    delete col.dataset.mdAutoCol;
    col.style.removeProperty("--md-auto-col-width");
    col.dataset.mdCol = "";
    col.style.setProperty("--md-col-width", `${spec.values[i]!}${unit}`);
  }
  table.dataset.colResized = spec.mode;
  if (spec.mode === "fill") {
    table.style.removeProperty("--md-table-width");
    table.style.setProperty("--md-table-min-width", `${cells.length * MIN_TABLE_COLUMN_WIDTH}px`);
  } else {
    const totalPx = spec.values.reduce((a, b) => a + b, 0);
    table.style.removeProperty("--md-table-min-width");
    table.style.setProperty("--md-table-width", `${Math.round(totalPx)}px`);
  }
}

export function clearTableColumnWidths(table: HTMLTableElement): void {
  delete table.dataset.colResized;
  table.style.removeProperty("--md-table-width");
  table.style.removeProperty("--md-table-min-width");
  unwrapOwnedTableScrollBlock(table);
  const colgroup = table.querySelector<HTMLElement>(":scope > colgroup");
  if (!colgroup) return;
  if (colgroup.hasAttribute("data-md-colgroup") || colgroup.hasAttribute("data-md-auto-colgroup")) {
    colgroup.remove();
    return;
  }
  for (const child of colgroup.children) {
    if (child instanceof HTMLElement && child.tagName === "COL") {
      delete child.dataset.mdCol;
      child.style.removeProperty("--md-col-width");
    }
  }
}

interface SyncedTable {
  key: string;
  columns: number;
  resized: boolean;
}

const syncedTables = new WeakMap<ParentNode, { filePath: string; tables: SyncedTable[] }>();

function resizableTables(root: ParentNode): SyncedTable[] {
  const seen = new Map<string, number>();
  const out: SyncedTable[] = [];
  for (const table of root.querySelectorAll("table")) {
    const sig = isResizableTable(table) ? tableSignature(table) : null;
    if (sig === null) continue;
    const occurrence = seen.get(sig) ?? 0;
    seen.set(sig, occurrence + 1);
    out.push({ key: `${sig}#${occurrence}`, columns: table.rows[0]!.cells.length, resized: false });
  }
  return out;
}

/**
 * Widths are stored under the header text, so editing one header moves them to the new key. Tables are
 * matched by position, which also covers same-header tables whose occurrence index shifts.
 */
function followHeaderEdit(all: StoredByFile, root: ParentNode, filePath: string, tables: SyncedTable[]): void {
  const last = syncedTables.get(root);
  const stored = all[filePath];
  if (!stored || last?.filePath !== filePath || last.tables.length !== tables.length) return;
  const signature = (table: SyncedTable) => table.key.slice(0, table.key.lastIndexOf("#"));
  const edited = tables.flatMap((table, i) => (signature(table) === signature(last.tables[i]!) ? [] : [i]));
  if (edited.length !== 1) return;
  const index = edited[0]!;
  // Another view of the file has already moved them, or these widths were saved for this header before.
  if (tables[index]!.columns !== last.tables[index]!.columns || stored[tables[index]!.key]) return;
  const moves = tables.flatMap((table, i) => {
    const before = last.tables[i]!;
    const spec = before.resized && before.key !== table.key ? stored[before.key] : undefined;
    return spec ? [{ from: before.key, to: table.key, spec }] : [];
  });
  if (moves.length === 0) return;
  for (const move of moves) delete stored[move.from];
  for (const move of moves) stored[move.to] = move.spec;
  writeAllStored(all);
}

/** Re-applies all saved custom column widths for `filePath` to tables under `root`. */
export function syncTableColumnWidths(root: ParentNode, filePath: string): void {
  const all = readAllStored();
  const tables = resizableTables(root);
  followHeaderEdit(all, root, filePath, tables);
  const byKey = all[filePath];
  for (const table of tables) table.resized = byKey?.[table.key] !== undefined;
  syncedTables.set(root, { filePath, tables });
  const seen = new Map<string, number>();
  let clearedAny = false;
  for (const table of root.querySelectorAll("table")) {
    if (!isResizableTable(table)) {
      if (table.hasAttribute("data-col-resized")) {
        clearTableColumnWidths(table);
        clearedAny = true;
      }
      continue;
    }
    const sig = tableSignature(table);
    if (sig === null) continue;
    const occurrence = seen.get(sig) ?? 0;
    seen.set(sig, occurrence + 1);
    const key = `${sig}#${occurrence}`;
    const spec = byKey?.[key];
    const cells = firstRowCells(table);
    if (spec && cells && spec.values.length === cells.length) {
      applyTableColumnWidths(table, spec);
    } else if (table.hasAttribute("data-col-resized")) {
      clearTableColumnWidths(table);
      clearedAny = true;
    }
  }
  if (clearedAny) syncBalancedTableColumns(root);
}

interface HoveredDivider {
  table: HTMLTableElement;
  colIndex: number;
  columnTitle: string;
  key: string;
}

function findDividerAtPoint(
  root: HTMLElement,
  target: EventTarget | null,
  clientX: number,
  clientY: number,
): HoveredDivider | null {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const table = el?.closest("table");
  if (!(table instanceof HTMLTableElement) || !root.contains(table) || !isResizableTable(table)) return null;
  const tableRect = table.getBoundingClientRect();
  if (clientY < tableRect.top || clientY > tableRect.bottom) return null;
  const cells = firstRowCells(table);
  if (!cells) return null;

  let bestIndex = -1;
  let bestDist = EDGE_HIT_PX + 1;
  for (let i = 0; i < cells.length; i++) {
    const dist = Math.abs(clientX - cells[i]!.getBoundingClientRect().right);
    if (dist <= EDGE_HIT_PX && dist < bestDist) {
      bestDist = dist;
      bestIndex = i;
    }
  }
  if (bestIndex < 0) return null;
  const key = tableColumnKey(table, root);
  if (!key) return null;
  const columnTitle = (cells[bestIndex]!.textContent ?? "").replace(/\s+/g, " ").trim() || String(bestIndex + 1);
  return { table, colIndex: bestIndex, columnTitle, key };
}

function tableContainerWidth(table: HTMLTableElement, scrollEl: HTMLElement): number {
  const parent = table.parentElement;
  if (parent && parent !== scrollEl && parent.clientWidth > 0) return parent.clientWidth;
  const style = getComputedStyle(scrollEl);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  return Math.max(0, scrollEl.clientWidth - padX);
}

function listResizableDividers(root: ParentNode): HoveredDivider[] {
  const out: HoveredDivider[] = [];
  const seen = new Map<string, number>();
  for (const table of root.querySelectorAll("table")) {
    if (!isResizableTable(table)) continue;
    const cells = firstRowCells(table);
    const sig = tableSignature(table);
    if (!cells || sig === null) continue;
    const occurrence = seen.get(sig) ?? 0;
    seen.set(sig, occurrence + 1);
    const key = `${sig}#${occurrence}`;
    for (let i = 0; i < cells.length; i++) {
      const columnTitle = (cells[i]!.textContent ?? "").replace(/\s+/g, " ").trim() || String(i + 1);
      out.push({ table, colIndex: i, columnTitle, key });
    }
  }
  return out;
}

function updateHandleFocusability(handle: HTMLDivElement, root: ParentNode): void {
  const first = listResizableDividers(root)[0];
  if (!first) {
    handle.tabIndex = -1;
    handle.setAttribute("aria-hidden", "true");
    handle.dataset.active = "false";
    return;
  }
  handle.tabIndex = 0;
  handle.removeAttribute("aria-hidden");
  if (handle.dataset.active !== "true") {
    handle.setAttribute("aria-label", tx`${txPart(first.columnTitle)} column border`);
  }
}

function positionHandle(
  handle: HTMLDivElement,
  pane: HTMLElement,
  scrollEl: HTMLElement,
  divider: HoveredDivider,
): boolean {
  const cells = firstRowCells(divider.table);
  const cell = cells?.[divider.colIndex];
  if (!cell || !divider.table.isConnected) return false;
  const paneRect = pane.getBoundingClientRect();
  const scrollRect = scrollEl.getBoundingClientRect();
  const tableRect = divider.table.getBoundingClientRect();
  const parent = divider.table.parentElement;
  const wrapRect =
    parent && parent !== scrollEl && parent.matches(SCROLL_BLOCK) ? parent.getBoundingClientRect() : tableRect;

  const clipTop = Math.max(scrollRect.top, tableRect.top);
  const clipBottom = Math.min(scrollRect.bottom, tableRect.bottom);
  const clipLeft = Math.max(scrollRect.left, wrapRect.left);
  const clipRight = Math.min(scrollRect.right, wrapRect.right);
  const cellRect = cell.getBoundingClientRect();
  const edgeX = cellRect.right;

  if (clipBottom <= clipTop + 8 || edgeX < clipLeft - 2 || edgeX > clipRight + 2) {
    return false;
  }

  handle.style.left = `${edgeX - paneRect.left - HANDLE_HALF_PX}px`;
  handle.style.top = `${clipTop - paneRect.top}px`;
  handle.style.height = `${clipBottom - clipTop}px`;
  handle.setAttribute("aria-label", tx`${txPart(divider.columnTitle)} column border`);
  handle.setAttribute("aria-valuenow", String(Math.round(cellRect.width)));
  handle.dataset.columnDivider = String(divider.colIndex);
  handle.dataset.active = "true";
  return true;
}

/**
 * Adds interactive column-border dragging, keyboard resizing, and double-click reset
 * for Markdown tables inside `scrollRef`, rendering one lightweight floating handle inside `paneRef`.
 */
export function useTableColumnResize(
  paneRef: RefObject<HTMLDivElement | null>,
  scrollRef: RefObject<HTMLDivElement | null>,
  filePath: string,
  syncKey: unknown,
): {
  handleRef: RefObject<HTMLDivElement | null>;
  handleProps: HTMLAttributes<HTMLDivElement> & { "data-table-col-handle": string; "data-active": string };
  sync: () => void;
} {
  const handleRef = useRef<HTMLDivElement>(null);
  const filePathRef = useRef(filePath);

  useLayoutEffect(() => {
    filePathRef.current = filePath;
  }, [filePath]);

  const sync = useCallback(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    syncTableColumnWidths(scrollEl, filePathRef.current);
    if (handleRef.current) updateHandleFocusability(handleRef.current, scrollEl);
  }, [scrollRef]);

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    syncTableColumnWidths(scrollEl, filePath);
    if (handleRef.current) updateHandleFocusability(handleRef.current, scrollEl);
  }, [scrollRef, filePath, syncKey]);

  useEffect(() => {
    return subscribeTableColumnWidths(filePath, () => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      syncTableColumnWidths(scrollEl, filePath);
      if (handleRef.current) updateHandleFocusability(handleRef.current, scrollEl);
    });
  }, [scrollRef, filePath]);

  useEffect(() => {
    const pane = paneRef.current;
    const scrollEl = scrollRef.current;
    const handle = handleRef.current;
    if (!pane || !scrollEl || !handle) return;

    updateHandleFocusability(handle, scrollEl);

    let hovered: HoveredDivider | null = null;
    let drag: {
      divider: HoveredDivider;
      startX: number;
      startWidths: number[];
      containerWidth: number;
      previousSpec: TableColumnWidthsSpec | null;
      latestSpec: TableColumnWidthsSpec | null;
      moved: boolean;
      unlock: (() => void) | null;
    } | null = null;

    const hide = () => {
      hovered = null;
      handle.dataset.active = "false";
      delete handle.dataset.dragging;
      handle.style.removeProperty("left");
      handle.style.removeProperty("top");
      handle.style.removeProperty("height");
      updateHandleFocusability(handle, scrollEl);
    };

    const show = (next: HoveredDivider) => {
      if (positionHandle(handle, pane, scrollEl, next)) hovered = next;
      else hide();
    };

    const activateDividerForFocus = (next: HoveredDivider) => {
      const cells = firstRowCells(next.table);
      cells?.[next.colIndex]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      if (positionHandle(handle, pane, scrollEl, next)) {
        hovered = next;
      } else {
        // Still keep keyboard state active even in jsdom where bounding rects may be 0×0.
        hovered = next;
        handle.setAttribute("aria-label", tx`${txPart(next.columnTitle)} column border`);
        handle.dataset.columnDivider = String(next.colIndex);
        handle.dataset.active = "true";
      }
    };

    const finishDrag = (cancelled: boolean) => {
      if (!drag) return;
      const finished = drag;
      drag = null;
      finished.unlock?.();
      delete handle.dataset.dragging;
      window.removeEventListener("pointermove", onDragMove, true);
      window.removeEventListener("pointerup", onDragEnd, true);
      window.removeEventListener("pointercancel", onDragCancel, true);
      window.removeEventListener("blur", onDragCancel);
      window.removeEventListener("keydown", onDragKeyDown, true);

      if (cancelled) {
        if (finished.previousSpec) {
          applyTableColumnWidths(finished.divider.table, finished.previousSpec);
        } else {
          clearTableColumnWidths(finished.divider.table);
          syncBalancedTableColumns(scrollEl);
        }
        if (hovered) show(hovered);
        return;
      }
      if (finished.moved && finished.latestSpec) {
        setTableColumnWidths(filePathRef.current, finished.divider.key, finished.latestSpec);
        show(finished.divider);
      }
    };

    const onDragMove = (e: PointerEvent) => {
      if (!drag) return;
      const dx = e.clientX - drag.startX;
      if (!drag.moved) {
        if (Math.abs(dx) < 2) return;
        drag.moved = true;
        handle.dataset.dragging = "true";
        drag.unlock = lockDragCursor("col-resize");
      }
      const next = computeResizedColumnWidths(
        drag.startWidths,
        drag.divider.colIndex,
        dx,
        drag.containerWidth,
        drag.previousSpec?.mode ?? null,
      );
      drag.latestSpec = next;
      applyTableColumnWidths(drag.divider.table, next);
      positionHandle(handle, pane, scrollEl, drag.divider);
    };

    const onDragEnd = () => finishDrag(false);
    const onDragCancel = () => finishDrag(true);
    const onDragKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finishDrag(true);
      }
    };

    const startDrag = (divider: HoveredDivider, clientX: number) => {
      const cells = firstRowCells(divider.table);
      if (!cells) return;
      const startWidths = cells.map((cell) => cell.getBoundingClientRect().width);
      const previousSpec = getTableColumnWidths(filePathRef.current, divider.key);
      const containerWidth = tableContainerWidth(divider.table, scrollEl);
      show(divider);
      handle.focus({ preventScroll: true });
      drag = {
        divider,
        startX: clientX,
        startWidths,
        containerWidth,
        previousSpec,
        latestSpec: null,
        moved: false,
        unlock: null,
      };
      window.addEventListener("pointermove", onDragMove, true);
      window.addEventListener("pointerup", onDragEnd, true);
      window.addEventListener("pointercancel", onDragCancel, true);
      window.addEventListener("blur", onDragCancel);
      window.addEventListener("keydown", onDragKeyDown, true);
    };

    const resetDivider = (divider: HoveredDivider, keepFocus = false) => {
      clearTableColumnWidths(divider.table);
      deleteTableColumnWidths(filePathRef.current, divider.key);
      syncBalancedTableColumns(scrollEl);
      if (keepFocus && document.activeElement === handle) {
        activateDividerForFocus(divider);
      } else {
        if (document.activeElement === handle) handle.blur();
        hide();
      }
    };

    const onPanePointerMove = (e: PointerEvent) => {
      if (drag) return;
      if (e.target === handle && hovered) {
        show(hovered);
        return;
      }
      const found = findDividerAtPoint(scrollEl, e.target, e.clientX, e.clientY);
      if (found) show(found);
      else if (hovered && document.activeElement !== handle) hide();
    };

    const onPanePointerLeave = () => {
      if (!drag && document.activeElement !== handle) hide();
    };

    const onScroll = () => {
      if (drag) positionHandle(handle, pane, scrollEl, drag.divider);
      else if (hovered && document.activeElement === handle) positionHandle(handle, pane, scrollEl, hovered);
      else if (hovered) hide();
    };

    const onHandlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || !hovered) return;
      e.preventDefault();
      e.stopPropagation();
      startDrag(hovered, e.clientX);
    };

    const onHandleMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
    };

    const onHandleDoubleClick = (e: MouseEvent) => {
      if (!hovered) return;
      e.preventDefault();
      e.stopPropagation();
      resetDivider(hovered, false);
    };

    const onScrollPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || drag) return;
      const found = findDividerAtPoint(scrollEl, e.target, e.clientX, e.clientY);
      if (!found) return;
      e.preventDefault();
      e.stopPropagation();
      startDrag(found, e.clientX);
    };

    const onScrollDoubleClick = (e: MouseEvent) => {
      const found = findDividerAtPoint(scrollEl, e.target, e.clientX, e.clientY);
      if (!found) return;
      e.preventDefault();
      e.stopPropagation();
      resetDivider(found, false);
    };

    const onHandleFocus = () => {
      if (hovered && hovered.table.isConnected) {
        activateDividerForFocus(hovered);
        return;
      }
      const dividers = listResizableDividers(scrollEl);
      if (dividers.length === 0) {
        handle.blur();
        hide();
        return;
      }
      const scrollRect = scrollEl.getBoundingClientRect();
      const visible = dividers.find((d) => {
        const rect = d.table.getBoundingClientRect();
        return rect.bottom > scrollRect.top && rect.top < scrollRect.bottom;
      });
      activateDividerForFocus(visible ?? dividers[0]!);
    };

    const onHandleBlur = () => {
      if (!drag) hide();
    };

    const onHandleKeyDown = (e: KeyboardEvent) => {
      if (!hovered) {
        onHandleFocus();
        if (!hovered) return;
      }
      // One Tab stop for all tables: Up/Down picks the border, Left/Right resizes it.
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const dividers = listResizableDividers(scrollEl);
        const idx = dividers.findIndex((d) => d.table === hovered!.table && d.colIndex === hovered!.colIndex);
        const next = idx === -1 ? undefined : dividers[idx + (e.key === "ArrowUp" ? -1 : 1)];
        if (next) activateDividerForFocus(next);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        handle.blur();
        hide();
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete" || e.key === "0") {
        e.preventDefault();
        resetDivider(hovered, true);
        return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const cells = firstRowCells(hovered.table);
      if (!cells) return;
      e.preventDefault();
      const step = (e.shiftKey ? 4 : 16) * (e.key === "ArrowLeft" ? -1 : 1);
      const startWidths = cells.map((cell) => cell.getBoundingClientRect().width);
      const prev = getTableColumnWidths(filePathRef.current, hovered.key);
      const next = computeResizedColumnWidths(
        startWidths,
        hovered.colIndex,
        step,
        tableContainerWidth(hovered.table, scrollEl),
        prev?.mode ?? null,
      );
      applyTableColumnWidths(hovered.table, next);
      setTableColumnWidths(filePathRef.current, hovered.key, next);
      activateDividerForFocus(hovered);
    };

    pane.addEventListener("pointermove", onPanePointerMove);
    pane.addEventListener("pointerleave", onPanePointerLeave);
    scrollEl.addEventListener("scroll", onScroll, { passive: true, capture: true });
    scrollEl.addEventListener("pointerdown", onScrollPointerDown, true);
    scrollEl.addEventListener("dblclick", onScrollDoubleClick, true);
    handle.addEventListener("pointerdown", onHandlePointerDown);
    handle.addEventListener("mousedown", onHandleMouseDown);
    handle.addEventListener("dblclick", onHandleDoubleClick);
    handle.addEventListener("focus", onHandleFocus);
    handle.addEventListener("blur", onHandleBlur);
    handle.addEventListener("keydown", onHandleKeyDown);

    return () => {
      finishDrag(true);
      pane.removeEventListener("pointermove", onPanePointerMove);
      pane.removeEventListener("pointerleave", onPanePointerLeave);
      scrollEl.removeEventListener("scroll", onScroll, true);
      scrollEl.removeEventListener("pointerdown", onScrollPointerDown, true);
      scrollEl.removeEventListener("dblclick", onScrollDoubleClick, true);
      handle.removeEventListener("pointerdown", onHandlePointerDown);
      handle.removeEventListener("mousedown", onHandleMouseDown);
      handle.removeEventListener("dblclick", onHandleDoubleClick);
      handle.removeEventListener("focus", onHandleFocus);
      handle.removeEventListener("blur", onHandleBlur);
      handle.removeEventListener("keydown", onHandleKeyDown);
    };
  }, [paneRef, scrollRef]);

  const handleProps: HTMLAttributes<HTMLDivElement> & { "data-table-col-handle": string; "data-active": string } = {
    className: proseStyles.tableColHandle,
    "data-table-col-handle": "",
    "data-active": "false",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-valuemin": MIN_TABLE_COLUMN_WIDTH,
    "aria-valuemax": MAX_TABLE_COLUMN_WIDTH,
    tabIndex: -1,
    title: tx("Drag to resize column; double-click to reset"),
  };

  return { handleRef, handleProps, sync };
}
