/**
 * Size math for the Show Usages popup, mirroring IntelliJ's
 * ShowUsagesAction.calcMaxWidth / getPreferredBounds / setPopupSize and
 * ShowUsagesTable.MAX_COLUMN_WIDTH. Kept pure so the bounds can be checked
 * without laying out the popup.
 */

/** ShowUsagesTable.MAX_COLUMN_WIDTH: measured columns other than the last cap here. */
export const MAX_COLUMN_WIDTH = 500;
/** getPreferredBounds caps the list at 20 rows with a code preview, 30 without. */
export const MAX_VISIBLE_ROWS = 30;
export const MAX_VISIBLE_ROWS_WITH_PREVIEW = 20;
/** Popup and ScreenUtil.fitToScreen keep 6px of padding on each side. */
export const SCREEN_PADDING = 6;
/** Streaming session defaults when no user-saved popup size is available. */
export const STREAMING_DEFAULT_WIDTH = 960;
export const STREAMING_VIEWPORT_WIDTH_RATIO = 0.65;
export const STREAMING_DEFAULT_ROWS = 12;
export const STREAMING_DEFAULT_ROWS_WITH_PREVIEW = 10;
export const STREAMING_FILE_WIDTH_RATIO = 0.28;
export const STREAMING_MAX_FILE_WIDTH = 300;
export const STREAMING_MIN_LINE_WIDTH = 44;

export function visibleRowCount(modelRows: number, showCodePreview: boolean): number {
  return Math.min(showCodePreview ? MAX_VISIBLE_ROWS_WITH_PREVIEW : MAX_VISIBLE_ROWS, modelRows);
}

/**
 * calcMaxWidth: measured columns keep their widest content, capped, and never
 * shrink as results arrive or the speed search filters rows out. The last column
 * takes `setMaxWidth(Integer.MAX_VALUE)`, so it grows past its measurement with
 * AUTO_RESIZE_LAST_COLUMN; its natural width is the widest code line instead of
 * the cap, cropped to the screen by fitWidth.
 */
export function calcColumnWidths(previous: readonly number[], measured: readonly number[]): number[] {
  return measured.map((value, index) =>
    Math.max(previous[index] ?? 0, index === measured.length - 1 ? value : Math.min(MAX_COLUMN_WIDTH, value)),
  );
}

/**
 * max(header, toolbar, minWidth), cropped by ScreenUtil.fitToScreen.
 * AbstractPopup restores the stored size on show, but setPopupSize replaces it
 * with the natural width; its own savedSize correction reads the application-wide
 * store, which is empty by default. So an old size never clips the code column.
 */
export function fitWidth(width: number, viewportWidth: number): number {
  return Math.min(width, Math.max(1, viewportWidth - 2 * SCREEN_PADDING));
}

export interface PreferredBoundsParams {
  visibleRows: number;
  modelRows: number;
  rowHeight: number;
  /** Everything outside the rows: header, note, borders, divider, code preview. */
  minHeight: number;
  /** The row area's padding, IDEA's scaled 4px inset when all rows fit. */
  rowPadding: number;
  availableHeight: number;
}

/**
 * getPreferredBounds plus ScreenUtil.fitToScreen: the list shows up to
 * visibleRows, leaves half a row when it scrolls (or 4px when everything fits),
 * and after being cropped to the screen is realigned to whole rows.
 */
export function getPreferredBounds({
  visibleRows,
  modelRows,
  rowHeight,
  minHeight,
  rowPadding,
  availableHeight,
}: PreferredBoundsParams): { height: number; rows: number } {
  const space = visibleRows < modelRows ? rowHeight / 2 : 0;
  let height = visibleRows * rowHeight + minHeight + space;
  if (space === 0 && visibleRows === modelRows) height += rowPadding;
  if (height <= availableHeight) return { height, rows: visibleRows };
  // The half row stays visible after cropping, so it joins the fixed chrome.
  const fittedMinHeight = minHeight + (space === 0 ? rowHeight / 2 : space);
  const rows = Math.max(1, Math.floor((availableHeight - fittedMinHeight) / rowHeight));
  return { height: rows * rowHeight + fittedMinHeight, rows };
}

export interface StreamingTargetSizeParams {
  viewportWidth: number;
  minWidth: number;
  minHeight: number;
  headerWidth: number;
  rowHeight: number;
  /** Everything outside the rows: header, note, borders, divider, code preview. */
  fixedHeight: number;
  rowPadding: number;
  preview: boolean;
  savedSize: { w: number; h: number } | null;
}

/**
 * Unclamped target dimensions for a streaming Show Usages session.
 * Respects a user's saved size directly; otherwise picks a stable viewport-
 * proportional width and fixed row count so incoming batches do not jump the
 * popup under the pointer. Clamping to the current viewport happens separately
 * so enlarging a narrow window recovers the target size.
 */
export function calcStreamingTargetSize({
  viewportWidth,
  minWidth,
  minHeight,
  headerWidth,
  rowHeight,
  fixedHeight,
  rowPadding,
  preview,
  savedSize,
}: StreamingTargetSizeParams): { w: number; h: number; fromDefault: boolean } {
  if (savedSize) {
    return {
      w: Math.max(minWidth, Math.ceil(savedSize.w)),
      h: Math.max(minHeight, Math.ceil(savedSize.h)),
      fromDefault: false,
    };
  }
  const defaultWidth = Math.min(STREAMING_DEFAULT_WIDTH, Math.round(viewportWidth * STREAMING_VIEWPORT_WIDTH_RATIO));
  const w = Math.max(minWidth, defaultWidth, Math.ceil(headerWidth));
  const defaultRows = preview ? STREAMING_DEFAULT_ROWS_WITH_PREVIEW : STREAMING_DEFAULT_ROWS;
  const bounds = getPreferredBounds({
    visibleRows: defaultRows,
    modelRows: defaultRows,
    rowHeight,
    minHeight: fixedHeight,
    rowPadding,
    availableHeight: Number.POSITIVE_INFINITY,
  });
  return {
    w,
    h: Math.max(minHeight, bounds.height),
    fromDefault: true,
  };
}

/** Stable filename column width while streaming, proportional to the locked popup width. */
export function calcStreamingFileColumnWidth(popupWidth: number): number {
  return Math.min(STREAMING_MAX_FILE_WIDTH, Math.round(popupWidth * STREAMING_FILE_WIDTH_RATIO));
}
