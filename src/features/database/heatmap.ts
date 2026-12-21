/**
 * Table Color Mapping (IDEA's table heatmap, `TableHeatmapColorLayer`): a cell is shaded by where its
 * value lies in a range, the range of all numeric columns of the table or of its own column.
 */
import type { ColorMapping } from "@/platform/tableColorMapping";
import type { Cell } from "./model";
import { NUMBER } from "./resultView";

export interface HeatRange {
  min: number;
  max: number;
}

export interface HeatRanges {
  /** By column position; `null` for a column that is not numeric or holds no number. */
  columns: (HeatRange | null)[];
  /** All numeric columns together; `null` when the table holds no number. */
  table: HeatRange | null;
}

/** The wash of one cell: the end of the scale that colours it, and how much of that end's colour it gets. */
export interface Heat {
  /** The colour of the low end of the range (the only colour when sequential) or of the high end. */
  end: "low" | "high";
  /** From 0 (no wash) to 1 (the strongest wash the theme draws). */
  intensity: number;
}

/** A mapping that shades. */
type Shading = Exclude<ColorMapping, "off">;

/** What the highest value keeps of the wash when sequential: IDEA's gradient ends in a faint tint of its colour, not in none. */
const SEQUENTIAL_FAINT = 0.15;
/** Where IDEA places the cells of a boolean column on the scale. */
const TRUE_POSITION = 0.6;
const FALSE_POSITION = 0;

/** The number a cell holds; `null` for NULL and for text that is no finite decimal number (blank, hex, a date). */
function numberOf(cell: Cell): number | null {
  if (cell === null || !NUMBER.test(cell)) return null;
  const n = Number(cell);
  return Number.isFinite(n) ? n : null;
}

/** The lowest and highest number of each numeric column over `rowCount` rows, and of all of them. */
export function heatRanges(
  numeric: readonly boolean[],
  rowCount: number,
  value: (row: number, col: number) => Cell,
): HeatRanges {
  let tableMin = Infinity;
  let tableMax = -Infinity;
  const columns = numeric.map((isNumeric, col) => {
    if (!isNumeric) return null;
    let min = Infinity;
    let max = -Infinity;
    for (let row = 0; row < rowCount; row++) {
      const n = numberOf(value(row, col));
      if (n === null) continue;
      if (n < min) min = n;
      if (n > max) max = n;
    }
    if (min > max) return null;
    if (min < tableMin) tableMin = min;
    if (max > tableMax) tableMax = max;
    return { min, max };
  });
  return { columns, table: tableMin > tableMax ? null : { min: tableMin, max: tableMax } };
}

/**
 * Where `cell` lies in `range`, from 0 (the lowest value) to 1 (the highest); `null` when the cell holds
 * no number or the range is a single value (a one-row table, a constant column), as IDEA leaves those plain.
 */
export function heatPosition(cell: Cell, range: HeatRange | null): number | null {
  const n = numberOf(cell);
  if (n === null || !range || range.min === range.max) return null;
  return Math.min(1, Math.max(0, (n - range.min) / (range.max - range.min)));
}

/** Where a cell of a boolean column lies on the scale (Color Boolean Columns): a fixed place for true and for false. */
export function booleanPosition(isTrue: boolean): number {
  return isTrue ? TRUE_POSITION : FALSE_POSITION;
}

/**
 * The wash at `position` of the scale, as IDEA's gradients run: the sequential one from its full colour at
 * the lowest value to a faint tint at the highest, the diverging one from the full low colour through
 * none at the middle to the full high colour.
 */
export function heatAt(position: number, mapping: Shading): Heat {
  if (mapping === "sequential")
    return { end: "low", intensity: SEQUENTIAL_FAINT + (1 - position) * (1 - SEQUENTIAL_FAINT) };
  return position < 0.5 ? { end: "low", intensity: 1 - 2 * position } : { end: "high", intensity: 2 * position - 1 };
}
