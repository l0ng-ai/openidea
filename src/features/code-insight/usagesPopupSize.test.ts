import { describe, expect, it } from "vitest";
import {
  MAX_COLUMN_WIDTH,
  STREAMING_DEFAULT_ROWS,
  STREAMING_DEFAULT_ROWS_WITH_PREVIEW,
  STREAMING_DEFAULT_WIDTH,
  STREAMING_MAX_FILE_WIDTH,
  calcColumnWidths,
  calcStreamingFileColumnWidth,
  calcStreamingTargetSize,
  fitWidth,
  getPreferredBounds,
  visibleRowCount,
} from "./usagesPopupSize";

describe("Show Usages size math", () => {
  it("caps the visible rows the way IDEA's getPreferredBounds does", () => {
    expect(visibleRowCount(100, false)).toBe(30);
    expect(visibleRowCount(100, true)).toBe(20);
    expect(visibleRowCount(7, false)).toBe(7);
    expect(visibleRowCount(0, true)).toBe(0);
  });

  it("caps measured columns at 500 but lets the last (code) column grow", () => {
    expect(calcColumnWidths([0, 0, 0], [120, 40, 900])).toEqual([120, 40, 900]);
    expect(calcColumnWidths([300, 40, 500], [8, 900, 12])).toEqual([300, MAX_COLUMN_WIDTH, 500]);
    expect(calcColumnWidths([], [42])).toEqual([42]);
  });

  it("keeps the sum of measured columns and only crops to the viewport", () => {
    expect(fitWidth(800, 1400)).toBe(800);
    expect(fitWidth(300, 1400)).toBe(300);
    expect(fitWidth(900, 480)).toBe(468);
  });

  const base = { rowHeight: 24, minHeight: 40, rowPadding: 4, availableHeight: 1000 };

  it("adds 4px when every row fits and half a row when the list scrolls", () => {
    expect(getPreferredBounds({ ...base, visibleRows: 3, modelRows: 3 })).toEqual({
      height: 3 * 24 + 40 + 4,
      rows: 3,
    });
    expect(getPreferredBounds({ ...base, visibleRows: 30, modelRows: 45 })).toEqual({
      height: 30 * 24 + 40 + 12,
      rows: 30,
    });
  });

  it("aligns a cropped popup to whole rows and keeps the half row visible", () => {
    // 200px leaves 6 whole rows plus the half row: 40 + 12 + 6 * 24 = 196.
    for (const modelRows of [45, 30]) {
      const bounds = getPreferredBounds({
        ...base,
        visibleRows: 30,
        modelRows,
        availableHeight: 200,
      });
      expect(bounds.rows).toBe(6);
      expect(bounds.height).toBe(40 + 12 + 6 * 24);
      expect((bounds.height - 40) % 24).toBeCloseTo(12, 5);
    }
  });

  it("never crops below one row and does not grow a popup that already fits", () => {
    expect(getPreferredBounds({ ...base, visibleRows: 1, modelRows: 1, availableHeight: 20 })).toEqual({
      height: 40 + 12 + 24,
      rows: 1,
    });
    expect(getPreferredBounds({ ...base, visibleRows: 2, modelRows: 2, availableHeight: 92 })).toEqual({
      height: 92,
      rows: 2,
    });
  });

  it("computes stable streaming target dimensions and respects saved sizes", () => {
    const saved = calcStreamingTargetSize({
      viewportWidth: 1600,
      minWidth: 360,
      minHeight: 160,
      headerWidth: 280,
      rowHeight: 24,
      fixedHeight: 40,
      rowPadding: 4,
      preview: false,
      savedSize: { w: 520, h: 280 },
    });
    expect(saved).toEqual({ w: 520, h: 280, fromDefault: false });

    const defaultNoPreview = calcStreamingTargetSize({
      viewportWidth: 1600,
      minWidth: 360,
      minHeight: 160,
      headerWidth: 280,
      rowHeight: 24,
      fixedHeight: 40,
      rowPadding: 4,
      preview: false,
      savedSize: null,
    });
    expect(defaultNoPreview).toEqual({
      w: STREAMING_DEFAULT_WIDTH,
      h: STREAMING_DEFAULT_ROWS * 24 + 40 + 4,
      fromDefault: true,
    });

    const defaultWithPreview = calcStreamingTargetSize({
      viewportWidth: 1000,
      minWidth: 360,
      minHeight: 160,
      headerWidth: 280,
      rowHeight: 24,
      fixedHeight: 160,
      rowPadding: 4,
      preview: true,
      savedSize: null,
    });
    expect(defaultWithPreview).toEqual({
      w: 650,
      h: STREAMING_DEFAULT_ROWS_WITH_PREVIEW * 24 + 160 + 4,
      fromDefault: true,
    });

    expect(calcStreamingFileColumnWidth(600)).toBe(168);
    expect(calcStreamingFileColumnWidth(1600)).toBe(STREAMING_MAX_FILE_WIDTH);
  });
});
