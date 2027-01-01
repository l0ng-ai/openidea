/**
 * Automatic √(content area) `<colgroup>` column balancing for Markdown tables.
 *
 * Standard CSS `table-layout: auto` allocates surplus width linearly by each column's
 * single longest cell (`max-content`), so one verbose outlier cell can starve sibling
 * columns. Distributing excess width proportional to `√(total text length)` (clamped
 * between each column's unbreakable-token floor and single-line cap) minimizes total
 * wrapped table height while keeping compact metadata columns (e.g. `Type`) narrow.
 *
 * Tables that already fit without wrapping stay at natural `max-content` width. Tables the
 * text length says little about (images, math, merged cells) and tables without a block of
 * their own to scroll in (inside a list or quote) keep the browser's layout.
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
 * or `null` when the table has fewer than 2 columns or already fits without wrapping.
 * A newline in a cell's text is a line break of its own.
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
      for (const line of (row[i] ?? "").split("\n")) {
        const plain = line.replace(/\s+/g, " ").trim();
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

/** The blocks that scroll a balanced table sideways; see `MarkdownProse.module.css`. */
const SCROLL_BLOCK = "[data-line], .tableWrapper";
/**
 * Content whose width its text does not tell. The rich editor mounts images and math into `.react-renderer`
 * after the table is measured, and ProseMirror puts an empty separator image into some cells.
 */
const UNMEASURED_CONTENT =
  "img:not(.ProseMirror-separator), video, audio, iframe, .react-renderer, [data-math], [data-math-svg], [data-mermaid]";

function cellText(cell: HTMLTableCellElement): string {
  if (!cell.querySelector("br")) return (cell.textContent ?? "").replace(/\n/g, " ");
  const copy = cell.cloneNode(true) as HTMLElement;
  for (const text of copy.childNodes) if (text.nodeType === 3) text.nodeValue = text.nodeValue!.replace(/\n/g, " ");
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  return copy.textContent ?? "";
}

function balancedRows(table: HTMLTableElement): string[][] | null {
  if (
    table.hasAttribute("data-front-matter") ||
    table.hasAttribute("data-col-resized") ||
    !table.parentElement?.matches(SCROLL_BLOCK)
  ) {
    return null;
  }
  if (table.parentElement.closest("table") || table.querySelector(UNMEASURED_CONTENT)) return null;
  const colCount = table.rows[0]?.cells.length ?? 0;
  if (colCount < 2) return null;
  const rows: string[][] = [];
  for (const tr of table.rows) {
    const cells = [...tr.cells];
    if (cells.length !== colCount || cells.some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1)) return null;
    rows.push(cells.map(cellText));
  }
  return rows;
}

function measuredPercents(table: HTMLTableElement, containerPx?: number): number[] | null {
  const rows = balancedRows(table);
  if (!rows) return null;
  const fontSizePx = parseFloat(getComputedStyle(table).fontSize) || 14;
  return computeBalancedColumnPercents(rows, containerPx ?? table.parentElement!.clientWidth, fontSizePx);
}

function clearColumns(table: HTMLTableElement): void {
  if (!table.hasAttribute("data-col-balanced")) return;
  delete table.dataset.colBalanced;
  const colgroup = table.querySelector<HTMLElement>(":scope > colgroup");
  if (!colgroup) return;
  if (colgroup.hasAttribute("data-md-auto-colgroup")) {
    colgroup.remove();
    return;
  }
  for (const col of colgroup.querySelectorAll<HTMLElement>("col")) {
    delete col.dataset.mdAutoCol;
    col.style.removeProperty("--md-auto-col-width");
  }
}

function applyColumns(table: HTMLTableElement, percents: number[]): void {
  let colgroup = table.querySelector<HTMLElement>(":scope > colgroup");
  // TipTap renders a colgroup of its own; adding or removing its columns would fight its table view.
  if (!colgroup || (colgroup.hasAttribute("data-md-auto-colgroup") && colgroup.children.length !== percents.length)) {
    colgroup?.remove();
    colgroup = document.createElement("colgroup");
    colgroup.dataset.mdAutoColgroup = "";
    colgroup.append(...percents.map(() => document.createElement("col")));
    table.prepend(colgroup);
  }
  const cols = [...colgroup.querySelectorAll<HTMLElement>("col")];
  if (cols.length !== percents.length) {
    clearColumns(table);
    return;
  }
  cols.forEach((col, i) => {
    col.dataset.mdAutoCol = "";
    col.style.setProperty("--md-auto-col-width", `${percents[i]!}%`);
  });
  table.dataset.colBalanced = "";
}

/** Balances every eligible table inside `root`, whose blocks are `containerPx` wide when that is known. */
export function syncBalancedTableColumns(root: ParentNode, containerPx?: number): void {
  // Every table is measured before any is changed, so a document of tables is laid out once.
  // Skip tables with user-resized columns without touching their `<colgroup>`.
  const measured = [...root.querySelectorAll("table")]
    .filter((table) => !table.hasAttribute("data-col-resized"))
    .map((table) => [table, measuredPercents(table, containerPx)] as const);
  for (const [table, percents] of measured) {
    if (percents) applyColumns(table, percents);
    else clearColumns(table);
  }
}
