import { describe, expect, it } from "vitest";
import { booleanPosition, heatAt, heatPosition, heatRanges } from "./heatmap";
import type { Cell } from "./model";

// Columns: an id, a name, an amount with a NULL and a blank.
const ROWS: Cell[][] = [
  ["1", "a", "-10"],
  ["2", "b", null],
  ["3", "c", "30"],
  ["4", "d", " "],
  ["5", "e", "10"],
];
const value = (row: number, col: number) => ROWS[row]![col]!;

describe("heatRanges", () => {
  it("finds each numeric column's lowest and highest number, and the table's", () => {
    expect(heatRanges([true, false, true], ROWS.length, value)).toEqual({
      columns: [{ min: 1, max: 5 }, null, { min: -10, max: 30 }],
      table: { min: -10, max: 30 },
    });
  });

  it("has no range for a numeric column without a number, and none for a table without one", () => {
    const blank = (): Cell => null;
    expect(heatRanges([true, false], 3, blank)).toEqual({ columns: [null, null], table: null });
  });

  it("leaves out text that is no decimal number", () => {
    const cells: Cell[] = ["0x1F", "2", "0b101", "1e2", "Infinity", "n/a"];
    expect(heatRanges([true], cells.length, (row) => cells[row]!)).toEqual({
      columns: [{ min: 2, max: 100 }],
      table: { min: 2, max: 100 },
    });
  });
});

describe("heatPosition", () => {
  const range = { min: -10, max: 30 };

  it("places a value between the lowest (0) and the highest (1) of its range", () => {
    expect(heatPosition("-10", range)).toBe(0);
    expect(heatPosition("10", range)).toBe(0.5);
    expect(heatPosition("20", range)).toBe(0.75);
    expect(heatPosition("30", range)).toBe(1);
  });

  it("has no place for NULL, blank text, text that is no number and a single-value range", () => {
    expect(heatPosition(null, range)).toBe(null);
    expect(heatPosition(" ", range)).toBe(null);
    expect(heatPosition("n/a", range)).toBe(null);
    expect(heatPosition("0x1F", range)).toBe(null);
    expect(heatPosition("7", { min: 7, max: 7 })).toBe(null);
    expect(heatPosition("7", null)).toBe(null);
  });
});

describe("heatAt", () => {
  it("fades from the full wash at the lowest value to a faint one at the highest when sequential", () => {
    expect(heatAt(0, "sequential")).toEqual({ end: "low", intensity: 1 });
    expect(heatAt(0.5, "sequential")).toEqual({ end: "low", intensity: 0.575 });
    expect(heatAt(1, "sequential")).toEqual({ end: "low", intensity: 0.15 });
  });

  it("washes towards the low and the high end from the middle of the scale when diverging", () => {
    expect(heatAt(0, "diverging")).toEqual({ end: "low", intensity: 1 });
    expect(heatAt(0.25, "diverging")).toEqual({ end: "low", intensity: 0.5 });
    expect(heatAt(0.5, "diverging")).toEqual({ end: "high", intensity: 0 });
    expect(heatAt(0.75, "diverging")).toEqual({ end: "high", intensity: 0.5 });
    expect(heatAt(1, "diverging")).toEqual({ end: "high", intensity: 1 });
  });
});

describe("booleanPosition", () => {
  it("places false at the low end of the scale and true past its middle, as IDEA does", () => {
    expect(booleanPosition(false)).toBe(0);
    expect(booleanPosition(true)).toBe(0.6);
  });
});
