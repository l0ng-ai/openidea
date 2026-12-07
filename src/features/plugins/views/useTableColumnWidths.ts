/** Per-view column widths for plugin view tables, persisted in localStorage. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { tx, txPart } from "@/platform/i18n";
import { lockDragCursor } from "@/ui/dragCursor";

export const TABLE_COLUMN_MIN = 60;
export const TABLE_COLUMN_MAX = 800;
export const TABLE_COLUMN_DEFAULT = 160;

const clamp = (value: number) => Math.max(TABLE_COLUMN_MIN, Math.min(TABLE_COLUMN_MAX, value));

const storageKey = (pluginId: string, view: string) => `openidea.plugins.tableWidths.${pluginId}/${view}`;

function readWidths(pluginId: string, view: string): Record<number, number> {
  try {
    const raw = localStorage.getItem(storageKey(pluginId, view));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<number, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const column = Number(key);
      if (Number.isInteger(column) && typeof value === "number" && Number.isFinite(value)) out[column] = clamp(value);
    }
    return out;
  } catch {
    return {};
  }
}

/** Column widths for one plugin view, with a resize handle for each column. */
export function useTableColumnWidths(pluginId: string, view: string, columnCount: number) {
  const key = storageKey(pluginId, view);
  const [widths, setWidths] = useState<Record<number, number>>(() => readWidths(pluginId, view));
  useEffect(() => setWidths(readWidths(pluginId, view)), [pluginId, view]);

  const save = useCallback(
    (next: Record<number, number>) => {
      setWidths(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Storage may be unavailable (private mode); widths still apply this session.
      }
    },
    [key],
  );

  const resize = useCallback(
    (column: number, width: number) => {
      const fitted = Math.round(clamp(width));
      setWidths((current) => {
        if (current[column] === fitted) return current;
        const next = { ...current, [column]: fitted };
        try {
          localStorage.setItem(key, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [key],
  );

  const reset = useCallback(
    (column: number) => {
      setWidths((current) => {
        const next = { ...current };
        delete next[column];
        try {
          localStorage.setItem(key, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [key],
  );

  const drag = useRef<{ column: number; x: number; width: number; pointerId: number; unlock: () => void } | null>(null);
  useEffect(() => () => drag.current?.unlock(), []);

  // A divider is a thin strip on the right edge of a column header cell.
  const divider = useCallback(
    (column: number, title: string) => ({
      "data-column-divider": column,
      role: "separator" as const,
      "aria-orientation": "vertical" as const,
      "aria-label": tx`${txPart(title)} column border`,
      "aria-valuemin": TABLE_COLUMN_MIN,
      "aria-valuemax": TABLE_COLUMN_MAX,
      "aria-valuenow": widths[column] ?? TABLE_COLUMN_DEFAULT,
      tabIndex: 0,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = {
          column,
          x: event.clientX,
          width: widths[column] ?? TABLE_COLUMN_DEFAULT,
          pointerId: event.pointerId,
          unlock: lockDragCursor("col-resize"),
        };
      },
      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          resize(start.column, start.width + (event.clientX - start.x));
        }
      },
      onPointerUp: () => {
        drag.current?.unlock();
        drag.current = null;
      },
      onPointerCancel: () => {
        drag.current?.unlock();
        drag.current = null;
      },
      onLostPointerCapture: () => {
        drag.current?.unlock();
        drag.current = null;
      },
      onDoubleClick: (event: ReactMouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        reset(column);
      },
      onKeyDown: (event: ReactKeyboardEvent) => {
        let next: number | undefined;
        const current = widths[column] ?? TABLE_COLUMN_DEFAULT;
        if (event.key === "ArrowLeft") next = current - 10;
        else if (event.key === "ArrowRight") next = current + 10;
        else if (event.key === "Home") next = TABLE_COLUMN_MIN;
        else if (event.key === "End") next = TABLE_COLUMN_MAX;
        else return;
        event.preventDefault();
        event.stopPropagation();
        resize(column, next);
      },
    }),
    [widths, resize, reset],
  );

  const widthOf = useCallback((column: number) => widths[column] ?? TABLE_COLUMN_DEFAULT, [widths]);

  // Keep stale widths from a previous column layout out of the store.
  useEffect(() => {
    const keys = Object.keys(widths).map(Number);
    if (keys.every((column) => column >= 0 && column < columnCount)) return;
    const next: Record<number, number> = {};
    for (const column of keys) if (column >= 0 && column < columnCount) next[column] = widthOf(column);
    save(next);
  }, [widths, columnCount, save, widthOf]);

  return { widthOf, divider };
}
