/**
 * Automatic √(content area) `<colgroup>` column balancing for Markdown tables.
 *
 * Standard CSS `table-layout: auto` allocates surplus width linearly by each column's
 * single longest cell (`max-content`), so one verbose outlier cell can starve sibling
 * columns. Distributing excess width proportional to `√(total text length)` (clamped
 * between each column's unbreakable-token floor and single-line cap) minimizes total
 * wrapped table height while keeping compact metadata columns (e.g. `Type`) narrow.
 *
 * Tables that already fit without wrapping stay at natural `max-content` width, and
 * tables with explicit manual column resizing (`data-col-resized`) are left untouched.
 */

// CJK, Kana, and Hangul glyphs occupy roughly two Latin columns.
const WIDE_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const DEFAULT_BUDGET_CHARS = 105;
const MIN_BUDGET_CHARS = 36;
const MAX_UNBREAKABLE_TOKEN_WIDTH = 20;
const CELL_PADDING_CHARS = 4;

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  }
  return width;
}

/**
 * Computes percentage column hints (summing to 100) from cell texts across all rows,
 * or `null` when the table has fewer than 2 columns or already fits on one line.
 */
export function computeBalancedColumnPercents(
  rows: readonly (readonly string[])[],
  containerPx = 0,
  fontSizePx = 14,
): number[] | null {
  const colCount = rows[0]?.length ?? 0;
  if (colCount < 2) return null;

  const totals = new Array<number>(colCount).fill(0);
  const maxes = new Array<number>(colCount).fill(0);
  const minTokens = new Array<number>(colCount).fill(0);

  for (const row of rows) {
    if (row.length !== colCount) return null;
    for (let i = 0; i < colCount; i++) {
      const plain = (row[i] ?? "").replace(/\s+/g, " ").trim();
      const len = displayWidth(plain);
      totals[i] = totals[i]! + Math.max(len, 1);
      if (len > maxes[i]!) maxes[i] = len;
      for (const token of plain.split(/[\s-]+/)) {
        if (!token) continue;
        const tw = Math.min(displayWidth(token), MAX_UNBREAKABLE_TOKEN_WIDTH);
        if (tw > minTokens[i]!) minTokens[i] = tw;
      }
    }
  }

  const caps = maxes.map((m) => m + CELL_PADDING_CHARS);
  const safeFont = fontSizePx > 0 ? fontSizePx : 14;
  const budgetChars =
    containerPx > 0 ? Math.max(MIN_BUDGET_CHARS, containerPx / (safeFont * 0.54)) : DEFAULT_BUDGET_CHARS;

  const capSum = caps.reduce((a, b) => a + b, 0);
  if (capSum <= budgetChars) return null;

  const floors = caps.map((cap, i) => Math.min(cap, Math.max(minTokens[i]! + 3, 6)));
  const floorSum = floors.reduce((a, b) => a + b, 0);

  let alloc: number[];
  if (floorSum >= budgetChars) {
    alloc = floors;
  } else {
    alloc = [...floors];
    let remaining = budgetChars - floorSum;
    const weights = totals.map((t) => Math.sqrt(t));
    const active = new Set<number>();
    for (let i = 0; i < colCount; i++) {
      if (alloc[i]! < caps[i]!) active.add(i);
    }
    while (active.size > 0 && remaining > 0.01) {
      let weightSum = 0;
      for (const i of active) weightSum += weights[i]!;
      let cappedAny = false;
      for (const i of [...active]) {
        const share = remaining * (weights[i]! / weightSum);
        const room = caps[i]! - alloc[i]!;
        if (share >= room) {
          alloc[i] = caps[i]!;
          remaining -= room;
          active.delete(i);
          cappedAny = true;
        }
      }
      if (!cappedAny) {
        for (const i of active) alloc[i] = alloc[i]! + remaining * (weights[i]! / weightSum);
        remaining = 0;
      }
    }
  }

  const total = alloc.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const pcts = alloc.map((a) => Number(((a / total) * 100).toFixed(2)));
  const head = pcts.slice(0, -1).reduce((a, b) => a + b, 0);
  pcts[pcts.length - 1] = Number(Math.max(1, 100 - head).toFixed(2));
  return pcts;
}

function extractUniformRows(table: HTMLTableElement): string[][] | null {
  if (table.hasAttribute("data-front-matter")) return null;
  if (table.parentElement?.closest("table")) return null;
  const rowCount = table.rows.length;
  if (rowCount === 0) return null;
  const colCount = table.rows[0]!.cells.length;
  if (colCount < 2) return null;
  const rows: string[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const tr = table.rows[r]!;
    if (tr.cells.length !== colCount) return null;
    const row: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const cell = tr.cells[c]!;
      if (cell.colSpan !== 1 || cell.rowSpan !== 1) return null;
      row.push(cell.textContent ?? "");
    }
    rows.push(row);
  }
  return rows;
}

function measureContainer(table: HTMLTableElement, root: ParentNode): { widthPx: number; fontSizePx: number } {
  const win = table.ownerDocument.defaultView;
  let fontSizePx = 14;
  if (win) {
    const parsed = parseFloat(win.getComputedStyle(table).fontSize);
    if (Number.isFinite(parsed) && parsed > 0) fontSizePx = parsed;
  }
  const parent = table.parentElement;
  if (parent && parent.clientWidth > 0) return { widthPx: parent.clientWidth, fontSizePx };
  if (root instanceof HTMLElement && root.clientWidth > 0) {
    const padX = win
      ? (parseFloat(win.getComputedStyle(root).paddingLeft) || 0) +
        (parseFloat(win.getComputedStyle(root).paddingRight) || 0)
      : 0;
    return { widthPx: Math.max(0, root.clientWidth - padX), fontSizePx };
  }
  return { widthPx: 0, fontSizePx };
}

export function clearBalancedTableColumns(table: HTMLTableElement): void {
  if (!table.hasAttribute("data-col-balanced")) return;
  delete table.dataset.colBalanced;
  const colgroup = table.querySelector<HTMLElement>(":scope > colgroup");
  if (!colgroup) return;
  if (colgroup.hasAttribute("data-md-auto-colgroup")) {
    colgroup.remove();
    return;
  }
  for (const child of colgroup.children) {
    if (child instanceof HTMLElement && child.tagName === "COL") {
      delete child.dataset.mdAutoCol;
      child.style.removeProperty("--md-auto-col-width");
    }
  }
}

export function balanceTableColumns(table: HTMLTableElement, root: ParentNode, containerPxOverride?: number): void {
  if (table.hasAttribute("data-col-resized")) {
    clearBalancedTableColumns(table);
    return;
  }
  const rows = extractUniformRows(table);
  if (!rows) {
    clearBalancedTableColumns(table);
    return;
  }
  const { widthPx, fontSizePx } = measureContainer(table, root);
  const pcts = computeBalancedColumnPercents(rows, containerPxOverride ?? widthPx, fontSizePx);
  if (!pcts) {
    clearBalancedTableColumns(table);
    return;
  }

  let colgroup = table.querySelector<HTMLElement>(":scope > colgroup");
  if (!colgroup) {
    colgroup = table.ownerDocument.createElement("colgroup");
    colgroup.dataset.mdAutoColgroup = "";
    table.prepend(colgroup);
  }
  const cols = Array.from(colgroup.children).filter((child): child is HTMLTableColElement => child.tagName === "COL");
  if (colgroup.hasAttribute("data-md-auto-colgroup")) {
    while (cols.length < pcts.length) {
      const col = table.ownerDocument.createElement("col");
      colgroup.append(col);
      cols.push(col);
    }
    while (cols.length > pcts.length) {
      cols.pop()!.remove();
    }
  }
  if (cols.length !== pcts.length) {
    clearBalancedTableColumns(table);
    return;
  }
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    col.dataset.mdAutoCol = "";
    col.style.setProperty("--md-auto-col-width", `${pcts[i]!}%`);
  }
  table.dataset.colBalanced = "";
}

/** Applies or clears automatic √(area) column balancing for every eligible table inside `root`. */
export function syncBalancedTableColumns(root: ParentNode, enabled: boolean, containerPxOverride?: number): void {
  for (const table of root.querySelectorAll("table")) {
    if (enabled) balanceTableColumns(table, root, containerPxOverride);
    else clearBalancedTableColumns(table);
  }
}
