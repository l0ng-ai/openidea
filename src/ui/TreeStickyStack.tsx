/**
 * The ancestors of a tree's top row, pinned over it while scrolling (VS Code's sticky scroll). The stack sits in a
 * zero-height sticky host inside the scroller, so wheel, horizontal scroll, the context menu and focus work as on
 * real rows. It re-renders itself on scroll, once per frame and only when the pinned rows move.
 */
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from "react";
import clsx from "clsx";
import type { Virtualizer } from "@tanstack/react-virtual";
import { computeStickyRows, sameStickyState, type StickyRowInfo, type StickyState } from "./treeSticky";
import { TreeChevron, TreeRowContent, treeRowInset, type TreeRowDisplay } from "./TreeRowBody";
import type { TreeProps } from "./Tree";
import styles from "./Tree.module.css";

/**
 * A rendered tree row, as the stack reads it.
 */
interface StickyTreeRow<T> extends StickyRowInfo {
  /**
   * The row's node.
   */
  node: T;
  /**
   * Whether the node can expand.
   */
  expandable: boolean;
  /**
   * Whether the node is expanded.
   */
  expanded: boolean;
}

/**
 * Everything a sticky row reads to look like its real row.
 */
type StickyRowDisplay<T> = TreeRowDisplay<T> & Pick<TreeProps<T>, "getTooltip" | "rowClassName" | "rowTint">;

/**
 * Props of {@link TreeStickyStack}.
 */
interface TreeStickyStackProps<T> {
  /**
   * Rendered rows in display order.
   */
  rows: readonly StickyTreeRow<T>[];
  /**
   * Index in `rows` by row key.
   */
  indexOfKey: ReadonlyMap<string, number>;
  /**
   * Height of every row in px.
   */
  rowHeight: number;
  /**
   * Padding above the first row inside the scroller, in px.
   */
  padY: number;
  /**
   * Most rows the stack holds.
   */
  maxRows: number;
  /**
   * Fallback indent per level in px.
   */
  indent: number;
  /**
   * Speed search match indices by row key.
   */
  matchMap: ReadonlyMap<string, number[]>;
  /**
   * Whether rows wider than the pane scroll horizontally.
   */
  horizontalScroll: boolean;
  /**
   * Widest row in px, when rows scroll horizontally.
   */
  contentWidth: number;
  /**
   * How the tree draws its nodes.
   */
  display: StickyRowDisplay<T>;
  /**
   * The scroller (`[role=tree]`).
   */
  scrollRef: RefObject<HTMLDivElement | null>;
  /**
   * The tree's virtualizer: its offset and viewport stay put while the pane is hidden.
   */
  viewport: Pick<Virtualizer<HTMLDivElement, Element>, "scrollOffset" | "scrollRect">;
  /**
   * CSS length limiting the leading inset of deeply nested rows.
   */
  maxRowInset?: string;
  /**
   * Press on a sticky row, outside its chevron.
   */
  onStickyMouseDown?: (index: number, slot: number, event: MouseEvent) => void;
  /**
   * Primary press on the chevron of an expandable sticky row.
   */
  onStickyChevron?: (index: number, slot: number) => void;
  /**
   * Double-click on a sticky row outside its chevron: the chevron stops its own double-clicks.
   */
  onStickyDoubleClick?: (event: MouseEvent) => void;
}

/**
 * The pinned rows for the tree's current offset and viewport.
 */
export function currentStickyState(
  rows: readonly StickyRowInfo[],
  indexOfKey: ReadonlyMap<string, number>,
  layout: { rowHeight: number; padY: number; maxRows: number },
  viewport: TreeStickyStackProps<unknown>["viewport"],
): StickyState {
  return computeStickyRows(rows, indexOfKey, {
    ...layout,
    scrollOffset: viewport.scrollOffset ?? 0,
    viewportHeight: viewport.scrollRect?.height ?? 0,
  });
}

/**
 * The sticky host and its pinned rows; the first child of `[role=tree]`.
 */
export function TreeStickyStack<T>(props: TreeStickyStackProps<T>) {
  const { rows, indexOfKey, rowHeight, padY, maxRows, indent, matchMap, horizontalScroll, contentWidth, display } =
    props;
  const { scrollRef, viewport, maxRowInset, onStickyMouseDown, onStickyChevron, onStickyDoubleClick } = props;
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const layout = { rowHeight, padY, maxRows };
  const sticky = currentStickyState(rows, indexOfKey, layout, viewport);

  const latest = useRef({ rows, indexOfKey, layout, sticky });
  useLayoutEffect(() => {
    latest.current = { rows, indexOfKey, layout, sticky };
  });
  // The tree renders only when the virtual range changes; the push-up moves with every pixel.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const { rows, indexOfKey, layout, sticky } = latest.current;
      if (!sameStickyState(sticky, currentStickyState(rows, indexOfKey, layout, viewport))) {
        rerender();
      }
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    scroller.addEventListener("scroll", schedule, { passive: true });
    // A taller or shorter viewport changes the cap without a scroll, often without a tree render.
    const resizes = new ResizeObserver(schedule);
    resizes.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", schedule);
      resizes.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [scrollRef, viewport]);

  const width = horizontalScroll ? `max(100%, ${contentWidth}px)` : undefined;
  return (
    <div data-tree-sticky="" aria-hidden className={styles.stickyHost}>
      <div
        data-tree-sticky-stack=""
        className={styles.stickyStack}
        style={{ height: sticky.height, "--tree-sticky-width": width } as CSSProperties}
      >
        {sticky.rows.map(({ index, top }, slot) => {
          const row = rows[index];
          if (!row) {
            return null;
          }
          // The last row slides up under the ones above it: its slot is clipped instead of overlapping them.
          const slotTop = slot * rowHeight;
          const push = slotTop - top;
          const tint = display.rowTint?.(row.node);
          const style: CSSProperties = {
            height: rowHeight,
            transform: push ? `translateY(${-push}px)` : undefined,
            paddingLeft: treeRowInset(row.depth, indent, maxRowInset),
          };
          return (
            <div
              key={row.key}
              className={styles.stickySlot}
              style={{ height: rowHeight - push, transform: `translateY(${slotTop}px)` }}
            >
              <div
                data-row={index}
                data-sticky=""
                title={display.getTooltip?.(row.node)}
                className={clsx(
                  styles.row,
                  horizontalScroll && styles.wideRow,
                  display.rowClassName?.(row.node),
                  tint && styles.tinted,
                )}
                style={tint ? ({ ...style, "--row-tint": tint } as CSSProperties) : style}
                onMouseDown={(event) => onStickyMouseDown?.(index, slot, event)}
                onDoubleClick={onStickyDoubleClick}
              >
                <TreeChevron
                  expandable={row.expandable}
                  expanded={row.expanded}
                  onMouseDown={(event) => {
                    if (!row.expandable || event.button !== 0) {
                      return;
                    }
                    event.stopPropagation();
                    onStickyChevron?.(index, slot);
                  }}
                />
                <span className={styles.stickyContent}>
                  <TreeRowContent
                    node={row.node}
                    display={display}
                    state={{
                      depth: row.depth,
                      expanded: row.expanded,
                      expandable: row.expandable,
                      selected: false,
                      lead: false,
                      matches: matchMap.get(row.key) ?? null,
                      sticky: true,
                    }}
                  />
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
