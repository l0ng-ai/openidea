/**
 * Virtualized list with keyboard navigation and non-selectable section
 * headers (Search Everywhere's "Classes / Symbols / Actions"). Navigation can
 * also be driven from an external input via `listNavigate`, so focus can stay
 * in a search field while ↑/↓ move the selection.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type CSSProperties,
} from "react";
import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRowHeight } from "./density";
import { rowSelectionMode } from "./rowSelection";
import { pointerRests } from "./pointerRests";
import styles from "./List.module.css";

export interface ListRowState {
  active: boolean;
  index: number;
}

export interface ListProps<T> {
  /** Stable listbox/option ids for an external combobox. */
  id?: string;
  items: readonly T[];
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, state: ListRowState) => ReactNode;
  /** File Colors: the colour a row is tinted with (hover and selection show over it). */
  rowTint?: (item: T) => string | undefined;
  isSection?: (item: T) => boolean;
  renderSection?: (item: T) => ReactNode;
  activeIndex?: number;
  defaultActiveIndex?: number;
  onActiveChange?: (index: number) => void;
  /** Opt into modifier selection; modified clicks select without activating. */
  onSelect?: (index: number, e: KeyboardEvent | MouseEvent) => void;
  /** Rows selected besides the active one (multi-selection); drawn like the active row. */
  isSelected?: (item: T, index: number) => boolean;
  /** Whether a row that is a switch is on, for assistive tech; `undefined` for any other row. */
  isChecked?: (item: T) => boolean | undefined;
  onActivate?: (item: T, index: number, e: KeyboardEvent | MouseEvent) => void;
  onContextMenu?: (item: T, index: number, e: MouseEvent) => void;
  rowHeight?: number;
  sectionHeight?: number;
  /** Height of a given section row (e.g. thin separators), else `sectionHeight`. */
  sectionHeightOf?: (item: T) => number | undefined;
  /** `false` when an external input drives navigation (rows still respond to the mouse). */
  focusable?: boolean;
  /** Move the active row with the pointer (popup choosers). */
  hoverSelects?: boolean;
  /** The list takes the focus when its popup opens, before any button in the popup's header. */
  autoFocus?: boolean;
  empty?: ReactNode;
  /**
   * Body of a `role="grid"`: a `rowgroup` of `row`s numbered after the grid's `headerRows`,
   * instead of a listbox of options. `renderItem` then renders the row's `gridcell`s. Rows carry
   * `aria-selected`, which only a grid's rows may, and the rowgroup names the active one.
   */
  tableBody?: { headerRows: number };
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  overscan?: number;
}

const isSelectable = <T,>(items: readonly T[], i: number, isSection?: (item: T) => boolean) =>
  i >= 0 && i < items.length && !(isSection?.(items[i]!) ?? false);

/**
 * Computes the next active index for a navigation key, or `null` if the key
 * isn't a list navigation key. Skips section rows; doesn't wrap at the ends
 * except for ↑/↓ when `wrap` is set.
 */
export function listNavigate<T>(
  key: string,
  opts: { items: readonly T[]; active: number; isSection?: (item: T) => boolean; pageSize?: number; wrap?: boolean },
): number | null {
  const { items, active, isSection, pageSize = 10, wrap = false } = opts;
  const n = items.length;
  if (!n) return null;
  const sel = (i: number) => isSelectable(items, i, isSection);
  const scan = (from: number, dir: 1 | -1) => {
    for (let i = from; i >= 0 && i < n; i += dir) if (sel(i)) return i;
    return -1;
  };
  let next: number;
  switch (key) {
    case "ArrowDown":
      next = scan(active + 1, 1);
      if (next < 0 && wrap) next = scan(0, 1);
      break;
    case "ArrowUp":
      next = active < 0 ? scan(n - 1, -1) : scan(active - 1, -1);
      if (next < 0 && wrap) next = scan(n - 1, -1);
      break;
    case "Home":
      next = scan(0, 1);
      break;
    case "End":
      next = scan(n - 1, -1);
      break;
    case "PageDown":
      next = scan(Math.min(n - 1, active + pageSize), -1);
      if (next <= active) next = scan(active + 1, 1);
      break;
    case "PageUp":
      next = scan(Math.max(0, active - pageSize), 1);
      if (next >= active || next < 0) next = scan(active - 1, -1);
      break;
    default:
      return null;
  }
  return next < 0 ? active : next;
}

export function firstSelectable<T>(items: readonly T[], isSection?: (item: T) => boolean): number {
  for (let i = 0; i < items.length; i++) if (isSelectable(items, i, isSection)) return i;
  return -1;
}

export function List<T>({
  items,
  getKey,
  renderItem,
  rowTint,
  isSection,
  renderSection,
  activeIndex,
  defaultActiveIndex,
  id,
  onActiveChange,
  onSelect,
  isSelected,
  isChecked,
  onActivate,
  onContextMenu,
  rowHeight: fixedRowHeight,
  sectionHeight: fixedSectionHeight,
  sectionHeightOf,
  focusable = true,
  hoverSelects = false,
  autoFocus = false,
  empty,
  tableBody,
  className,
  overscan = 8,
  ...aria
}: ListProps<T>) {
  const [innerActive, setInnerActive] = useState(() => defaultActiveIndex ?? firstSelectable(items, isSection));
  const active = activeIndex ?? innerActive;
  const setActive = (i: number) => {
    if (activeIndex === undefined) setInnerActive(i);
    onActiveChange?.(i);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const generatedId = useId();
  const baseId = id ?? generatedId;
  const defaultRowHeight = useRowHeight();
  const rowHeight = fixedRowHeight ?? defaultRowHeight;
  const sectionHeight = fixedSectionHeight ?? defaultRowHeight;
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (isSection?.(items[i]!) ? (sectionHeightOf?.(items[i]!) ?? sectionHeight) : rowHeight),
    overscan,
    getItemKey: (i) => getKey(items[i]!, i),
  });
  const firstMeasure = useRef(true);
  useEffect(() => {
    // The fresh virtualizer starts with no cached sizes; clearing them again would notify
    // and re-render the list right after mounting.
    if (firstMeasure.current) {
      firstMeasure.current = false;
      return;
    }
    virtualizer.measure();
  }, [virtualizer, rowHeight, sectionHeight]);

  const viewportHeight = virtualizer.scrollRect?.height;
  // Another active row is scrolled into view. The same one is kept in view while rows stream
  // in or the list resizes, unless the user scrolled away from it (#9124).
  const revealed = useRef<unknown>(undefined);
  const followsActive = useRef(true);
  const activeKey = active >= 0 && active < items.length ? getKey(items[active]!, active) : undefined;
  const activeInView = () => {
    const viewport = scrollRef.current;
    const row = virtualizer.getVirtualItems().find((item) => item.index === active);
    return (
      !!viewport && !!row && row.end > viewport.scrollTop && row.start < viewport.scrollTop + viewport.clientHeight
    );
  };
  useEffect(() => {
    if (active < 0 || active >= items.length) return;
    const viewport = scrollRef.current;
    const same = revealed.current !== undefined && revealed.current === activeKey;
    if (same && !followsActive.current) return;
    // Only a laid out viewport can show the row; until then the next layout tries again.
    if (viewport && viewport.clientHeight > 0) {
      revealed.current = activeKey;
      followsActive.current = true;
    }
    const row = virtualizer.getVirtualItems().find((item) => item.index === active);
    // The browser can scroll before the virtualizer receives the new offset.
    if (viewport && row && row.start >= viewport.scrollTop && row.end <= viewport.scrollTop + viewport.clientHeight)
      return;
    virtualizer.scrollToIndex(active, { align: "auto" });
  }, [active, activeKey, items.length, viewportHeight, virtualizer]);

  // Options are virtualised: expose position / count of selectable rows (or the table row index)
  // to assistive tech.
  const optionIndex = useMemo(() => {
    const idx: number[] = [];
    let n = 0;
    for (const item of items) idx.push(isSection?.(item) ? 0 : ++n);
    return { idx, count: n };
  }, [items, isSection]);

  const pageSize = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 240) / rowHeight) - 1);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      if (isSelectable(items, active, isSection)) {
        e.preventDefault();
        onActivate?.(items[active]!, active, e);
      }
      return;
    }
    const next = listNavigate(e.key, { items, active, isSection, pageSize });
    if (next === null) return;
    e.preventDefault();
    if (onSelect) onSelect(next, e);
    else if (next !== active) setActive(next);
  };

  // The empty state stays in the focusable list, so a speed search that matches nothing keeps the keyboard.
  const showEmpty = !items.length && !!empty;

  return (
    <div
      ref={scrollRef}
      id={id}
      role={tableBody ? "rowgroup" : "listbox"}
      aria-multiselectable={onSelect && !tableBody ? true : undefined}
      aria-label={aria["aria-label"]}
      aria-labelledby={aria["aria-labelledby"]}
      aria-activedescendant={
        focusable && active >= 0 && virtualizer.getVirtualItems().some((v) => v.index === active)
          ? `${baseId}-${active}`
          : undefined
      }
      tabIndex={focusable ? 0 : -1}
      data-autofocus={autoFocus ? "" : undefined}
      className={clsx(styles.list, showEmpty && styles.emptyWrap, className)}
      onKeyDown={focusable ? onKeyDown : undefined}
      onScroll={() => {
        if (active >= 0) followsActive.current = activeInView();
      }}
    >
      {showEmpty ? (
        empty
      ) : (
        <div className={styles.sizer} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((v) => {
            const item = items[v.index]!;
            const section = isSection?.(item) ?? false;
            const style = { top: v.start, height: v.size };
            if (section) {
              return (
                <div key={v.key} role="presentation" className={styles.section} style={style}>
                  {renderSection ? renderSection(item) : String(item)}
                </div>
              );
            }
            const isActive = v.index === active;
            const selected = isActive || (isSelected?.(item, v.index) ?? false);
            const tint = rowTint?.(item);
            return (
              <div
                key={v.key}
                id={`${baseId}-${v.index}`}
                role={tableBody ? "row" : "option"}
                aria-selected={selected}
                aria-checked={isChecked?.(item)}
                data-lead={isActive || undefined}
                aria-posinset={tableBody ? undefined : optionIndex.idx[v.index]}
                aria-setsize={tableBody ? undefined : optionIndex.count}
                aria-rowindex={tableBody ? tableBody.headerRows + optionIndex.idx[v.index]! : undefined}
                className={clsx(styles.row, tint && styles.tinted, selected && styles.active)}
                style={tint ? ({ ...style, "--row-tint": tint } as CSSProperties) : style}
                onPointerMove={hoverSelects && !isActive ? (e) => !pointerRests(e) && setActive(v.index) : undefined}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  if (!focusable) e.preventDefault();
                  if (!onSelect) setActive(v.index);
                }}
                onClick={(e) => {
                  onSelect?.(v.index, e);
                  if (!onSelect || rowSelectionMode(e) === "single") onActivate?.(item, v.index, e);
                }}
                onContextMenu={onContextMenu ? (e) => onContextMenu(item, v.index, e) : undefined}
              >
                {renderItem(item, { active: isActive, index: v.index })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
