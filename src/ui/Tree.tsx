/**
 * Virtualized tree with lazy children, multi-selection, IDEA keyboard model
 * (↑↓←→, Enter / F4 / ⌘↓, Home/End, PageUp/PageDown, Shift-extend) and speed
 * search: typing while the tree is focused highlights matches and jumps to them
 * (↑/↓ cycle matches, Home/End first / last match, Esc clears; ←/→, Enter and
 * PageUp/PageDown close it and act as usual, except while the field's Show Only
 * Matches filter is on: that filter stays until Escape or the query is cleared);
 * `speedSearchMode="filter"` hides
 * rows that neither match nor contain a match.
 */
import { useFormFactor } from "@/platform/formFactor";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { observeElementOffset, observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import type { IconName } from "./icons";
import { Spinner } from "./Feedback";
import { Scrollbar, hideNativeHorizontalScrollbar, hideNativeScrollbar, scrollNow } from "./Scrollbar";
import { IconButton } from "./Button";
import { fuzzyMatch } from "./match";
import { acquirePopup } from "./popupState";
import { smoothWheel } from "./smoothWheel";
import { SpeedSearchQuery } from "./SpeedSearchQuery";
import styles from "./Tree.module.css";
import { T } from "./T";
import { setContext } from "@/platform/context";
import { hasShortcutOverride, isJumpToSourceKey, isMacHost, registerKeyClaim } from "@/platform/keymap";
import { useGivenTx } from "@/platform/i18n";
import { useTreeReorder, type TreeReorder } from "./treeReorder";
import { startPointerDrag, type DragData } from "./pointerDrag";
import { useTreeDirectoryContext } from "./treeDirectoryContext";
import { useCompactMode, useRowHeight } from "./density";
import { useIconRowHeight } from "./iconAppearance";
import { useTreeStickyScroll } from "./treeStickyScroll";
import { currentStickyState, TreeStickyStack } from "./TreeStickyStack";
import { stickyScrollTarget, uncoveredScrollTarget } from "./treeSticky";
import { TreeChevron, TreeRowContent, treeRowInset } from "./TreeRowBody";

export type { TreeReorder } from "./treeReorder";

/** The host's native Paste shortcuts. */
const isPasteStroke = (stroke: string) =>
  isMacHost() ? stroke === "Meta+V" : stroke === "Ctrl+V" || stroke === "Shift+Insert";

/** Pasted text as one query line: a speed search has no caret and no newlines. */
const queryLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();

export interface TreeRowState {
  depth: number;
  expanded: boolean;
  expandable: boolean;
  selected: boolean;
  /** Keyboard lead row. */
  lead: boolean;
  /** Speed search match indices into the label, if matching. */
  matches: number[] | null;
  /**
   * A copy pinned in the sticky scroll stack (never selected or lead) rather than the real row.
   * The stack is aria-hidden, so render nothing focusable (an input, a button) for a copy.
   */
  sticky: boolean;
}

/** Where Next / Previous Occurrence landed: the selected node and its 1-based position among all occurrences. */
export interface TreeOccurrence {
  key: string;
  node: unknown;
  index: number;
  total: number;
}

export interface TreeHandle {
  focus(): void;
  /** Selects `key` (must be visible, i.e. ancestors expanded) and centers it unless it is in view; false when no row has `key`. */
  reveal(key: string): boolean;
  /** Scrolls the row with `key` into view without changing the selection. */
  scrollIntoView(key: string): void;
  /** Centers the selected lead row without changing the selection. */
  centerSelection(): void;
  clearSelection(): void;
  leadKey(): string | null;
  /** Selects the next (1) / previous (-1) row, for a filter field that keeps the focus (Settings search). */
  moveSelection(dir: 1 | -1): void;
  /**
   * Next / Previous Occurrence: selects the next (1) / previous (-1) node that
   * `isOccurrence` accepts (default: leaves) after the lead, in tree order over
   * the loaded nodes, expanding its collapsed ancestors. `null` when there is none.
   * `skipSubtree`: forward, ignore the lead's descendants (after excluding a group).
   */
  selectOccurrence(dir: 1 | -1, options?: { skipSubtree?: boolean }): TreeOccurrence | null;
}

const focusedTrees = new WeakMap<HTMLElement, TreeHandle>();
let focusedTree: HTMLElement | null = null;

/** IDEA's Scroll Tree to Center: the focused tree's selected row, without selecting anything else. */
export function scrollFocusedTreeToCenter(): void {
  const handle = focusedTree ? focusedTrees.get(focusedTree) : null;
  handle?.centerSelection();
}

export interface TreeProps<T> {
  roots: readonly T[];
  getKey: (node: T) => string;
  getLabel: (node: T) => string;
  /** Loaded children; `undefined` for unloaded (or leaf) nodes. */
  getChildren: (node: T) => readonly T[] | undefined;
  isExpandable: (node: T) => boolean;
  /** Called when an expandable node with unloaded children is expanded. */
  loadChildren?: (node: T) => void | Promise<void>;
  showLoadingRow?: (node: T) => boolean;
  /** Custom row content (after the chevron). Defaults to icon + highlighted label + `getDetail`. */
  renderNode?: (node: T, state: TreeRowState) => ReactNode;
  getIcon?: (node: T, expanded: boolean) => IconName | (string & {}) | undefined;
  /** Drawn in the icon's place instead of `getIcon`'s icon; `undefined` keeps the icon. */
  renderIcon?: (node: T) => ReactNode;
  /** Muted trailing detail (e.g. a path next to the project root); may include styled content. */
  getDetail?: (node: T) => ReactNode;
  /** Native tooltip and accessible description for a row. */
  getTooltip?: (node: T) => string | undefined;
  /** Accessible label for a row when custom row content includes inline action buttons. */
  getAriaLabel?: (node: T) => string | undefined;
  /** Label colour, e.g. VCS status. */
  getColor?: (node: T) => string | undefined;
  /** Filesystem directory for actions on the focused selection; groups return null. */
  getDirectory?: (node: T) => string | null | undefined;

  expanded?: ReadonlySet<string>;
  defaultExpanded?: Iterable<string>;
  onExpandedChange?: (expanded: Set<string>, node: T, isExpanded: boolean) => void;

  selected?: ReadonlySet<string>;
  defaultSelected?: Iterable<string>;
  /** Context-menu selection can update the action target without navigating to it. */
  onSelectionChange?: (selected: Set<string>, lead: T | null, reason?: "contextMenu") => void;
  multiSelect?: boolean;

  /** Enter / double-click on a leaf (or on nodes `activateExpandable` accepts). */
  onActivate?: (node: T, e: KeyboardEvent | MouseEvent) => void;
  /** A single click activates a row (expanding or collapsing an expandable one) instead of a double-click. */
  activateOnClick?: boolean;
  activateExpandable?: boolean | ((node: T) => boolean);
  /**
   * Jump to Source (F4 / ⌘↓) on the lead row. Without it the key activates like Enter; trees
   * whose activation opens a diff pass this to open the file itself. Returning `false` leaves
   * the row to that Enter fallback.
   */
  onJumpToSource?: (node: T, selection: ReadonlySet<string>) => boolean | void | Promise<void>;
  /** A customized keymap action replaces the local F4 / ⌘↓ fallback. */
  jumpToSourceAction?: string;
  /** Nodes Next / Previous Occurrence stops at (`TreeHandle.selectOccurrence`); default: leaves. */
  isOccurrence?: (node: T) => boolean;
  onContextMenu?: (node: T | null, selection: Set<string>, e: MouseEvent) => void;

  speedSearch?: boolean;
  speedSearchMode?: "highlight" | "filter";
  /** Fit the passive speed-search field above the tree when its panel has a header. */
  speedSearchAbove?: boolean;
  /**
   * Speed search shows as a field over the bar right above the tree (a tool window's toolbar)
   * instead of a popup over its first rows, with a toggle to show only the matches.
   */
  speedSearchField?: boolean;
  rowHeight?: number;
  indent?: number;
  /** CSS length limiting the leading inset of deeply nested rows. */
  maxRowInset?: string;
  className?: string;
  rowClassName?: (node: T) => string | undefined;
  /** CSS colour the row background is tinted with (File Colors). */
  rowTint?: (node: T) => string | undefined;
  "aria-label"?: string;
  /** The window's or dialog's initial focus (`[data-autofocus]`). */
  autoFocus?: boolean;
  handleRef?: Ref<TreeHandle>;
  /** Context key set while the tree itself has keyboard focus. */
  focusContext?: string;
  empty?: ReactNode;
  /** Rows wider than the pane scroll horizontally instead of clipping. */
  horizontalScroll?: boolean;
  /**
   * Rows keep their inset rounded left edge and run to the pane's right border, as IDEA's
   * Commit view rows do, clipping overflowing rows at the same 2px gap.
   */
  flushRows?: boolean;
  /**
   * With `horizontalScroll`, a row cut off by the pane's right edge breaks out past the pane
   * while hovered, showing its full content; the row stays interactive while out.
   */
  expandOnHover?: boolean;
  /**
   * With `expandOnHover`, selects a row's trailing action. While hovered over the action's
   * place the row stays at the pane edge so the action can be shown and pressed, and the
   * action is hidden while the row is broken out.
   */
  rowActionSelector?: string;
  /** Use a fading horizontal overlay and follow the dominant wheel axis. */
  overlayHorizontalScrollbar?: boolean;
  /** Optional display reordering between siblings; the caller owns the order. */
  reorder?: TreeReorder<T>;
  /** Rows can be dragged to other components: what dragging `nodes` (the pressed row, or the
   *  selection containing it) carries, or null when they can't be dragged. */
  getDragData?: (nodes: T[]) => DragData | null;
  /** Custom ghost node for the drag (e.g. a compact list of names); `null` keeps the row clone. */
  getDragGhost?: (data: DragData) => HTMLElement | null;
  /** Optional OS drag handoff when a row drag leaves the window viewport; returns true when started. */
  onDragOut?: (nodes: T[]) => boolean;
  /**
   * Pin the ancestors of the top row while scrolling (Settings › Appearance turns it on globally).
   * `renderNode` must render nothing focusable for a pinned copy (`state.sticky`): the stack is aria-hidden.
   */
  stickyScroll?: boolean;
}

/** How long a pane keeps its size before its rows are measured again. */
const PANE_SETTLE_MS = 100;

/** Remember intrinsic widths by identity, including rows outside the virtual window. */
function useContentWidth<T>(
  scroller: RefObject<HTMLDivElement | null>,
  rows: readonly Row<T>[],
  props: TreeProps<T>,
  query: string,
  selected: ReadonlySet<string>,
): number {
  const enabled = !!props.horizontalScroll;
  const [width, setWidth] = useState(0);
  const latestRows = useRef(rows);
  const schedule = useRef<((remeasure?: boolean) => void) | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const element = scroller.current;
    if (!element) return;
    const cache = new Map<string, number>();
    let observed = new Set<Element>();
    const resized = new Set<Element>();
    let measuredRows: readonly Row<T>[] | null = null;
    let remeasure = true;
    let maximum = 0;
    let frame = 0;
    /** Whether the pane had a layout when its size was last reported. */
    let shown = false;
    /** Running while the pane is being resized. */
    let settled: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      frame = 0;
      // Hidden tool windows have no layout. Keep their estimates until shown;
      // the observer remains attached so showing the window resumes measurement.
      if (element.clientWidth === 0) return;
      const rows = latestRows.current;
      // Sticky rows copy real rows; their real rows are measured.
      const mounted = [
        ...element.querySelectorAll<HTMLElement>("[data-row]:not([data-sticky]):not([data-tree-popout])"),
      ];
      const measuring = remeasure ? mounted : mounted.filter((row) => !observed.has(row) || resized.has(row));
      remeasure = false;
      resized.clear();
      let recompute = false;
      if (measuredRows !== rows) {
        const keys = new Set(rows.map((row) => row.key));
        for (const [key, value] of cache) {
          if (!keys.has(key)) {
            cache.delete(key);
            if (value === maximum) recompute = true;
          }
        }
        measuredRows = rows;
      }
      // Measure max-content, not the viewport's min-width floor. Batch writes and
      // restore before paint so selection backgrounds still fill the viewport.
      const minimums = measuring.map((row) => row.style.minWidth);
      for (const row of measuring) row.style.minWidth = "0";
      const widths = measuring.map((row) => row.offsetWidth);
      measuring.forEach((row, index) => {
        row.style.minWidth = minimums[index]!;
        const key = rows[Number(row.dataset.row)]?.key;
        if (key === undefined) return;
        const value = widths[index]!;
        if (cache.get(key) === maximum && value < maximum) recompute = true;
        cache.set(key, value);
        maximum = Math.max(maximum, value);
      });
      // Ordinary scrolling only touches mounted rows. Scan cached widths only
      // when the previous maximum was removed or actually became narrower.
      if (recompute) {
        maximum = 0;
        for (const value of cache.values()) maximum = Math.max(maximum, value);
      }
      // Reconcile and measure together: never publish an intermediate shrink.
      setWidth(maximum);
      // Rows resize without a render when fonts or zoom change.
      const current = new Set<Element>(mounted);
      for (const row of observed) if (!current.has(row)) observer.unobserve(row);
      for (const row of mounted) if (!observed.has(row)) observer.observe(row);
      observed = current;
    };
    // Measuring forces layout: coalesce renders and resizes into one pass per
    // frame instead of measuring inside every commit.
    const request = (all = false) => {
      remeasure ||= all;
      frame ||= requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver((entries) => {
      // The rows fill the pane, so all of them follow a divider being dragged while their contents
      // keep their width: measuring them on each frame of the drag would lay the tree out twice more.
      const wasShown = shown;
      shown = element.clientWidth > 0;
      if (measuredRows && wasShown && shown && entries.some(({ target }) => target === element)) {
        clearTimeout(settled);
        settled = setTimeout(() => {
          settled = undefined;
          request(true);
        }, PANE_SETTLE_MS);
      }
      if (settled !== undefined) return;
      for (const { target } of entries) {
        if (target === element) remeasure = true;
        else resized.add(target);
      }
      request();
    });
    observer.observe(element);
    schedule.current = request;
    request();
    return () => {
      schedule.current = null;
      clearTimeout(settled);
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [enabled, scroller]);
  // Content changes can alter intrinsic width without changing the displayed width.
  useLayoutEffect(() => {
    latestRows.current = rows;
    schedule.current?.(true);
  }, [rows, props, query, selected]);
  // The virtual window can change independently of the tree's contents.
  useLayoutEffect(() => {
    schedule.current?.();
  });
  // Offscreen widths are estimates after label/font/indent changes; mounting
  // measures them afresh, including decreases for the same key.
  return width;
}

// Glass panels establish a containing block for fixed descendants and clip them at the panel edge.
// The top layer keeps the same interactive row in viewport coordinates without moving it out of the tree.
function showPoppedRow(el: HTMLDivElement | null) {
  if (!el || !el.ownerDocument.documentElement.hasAttribute("data-glass")) return;
  if (typeof el.showPopover === "function") {
    el.popover = "manual";
    el.showPopover();
    return () => el.removeAttribute("popover");
  }
  // Older WebKit cannot escape the clip. Compensate for the panel origin so the row stays under the pointer.
  const rect = el.getBoundingClientRect();
  const dx = parseFloat(el.style.left) - rect.left;
  const dy = parseFloat(el.style.top) - rect.top;
  el.style.translate = `${dx}px ${dy}px`;
  return () => {
    el.style.removeProperty("translate");
  };
}

interface Row<T> {
  node: T;
  key: string;
  depth: number;
  parent: number;
  parentKey: string | null;
  expandable: boolean;
  expanded: boolean;
  loading?: boolean;
}

function useControllableSet(value: ReadonlySet<string> | undefined, initial: Iterable<string> | undefined) {
  const [inner, setInner] = useState<ReadonlySet<string>>(() => new Set(initial ?? []));
  return [value ?? inner, setInner, value !== undefined] as const;
}

export function Tree<T>(props: TreeProps<T>) {
  const given = useGivenTx();
  const {
    roots,
    getKey,
    getLabel,
    getChildren,
    isExpandable,
    loadChildren,
    showLoadingRow,
    multiSelect = true,
    onActivate,
    onJumpToSource,
    activateExpandable = false,
    onContextMenu,
    speedSearch = true,
    speedSearchMode = "highlight",
    speedSearchAbove = false,
    speedSearchField = false,
    rowHeight: fixedRowHeight,
    // Tree.leftChildIndent 7 + rightChildIndent 11.
    indent = 18,
    className,
    rowClassName,
    rowTint,
    handleRef,
    empty,
  } = props;

  const [expanded, setExpandedInner, expandedControlled] = useControllableSet(props.expanded, props.defaultExpanded);
  const [selected, setSelectedInner, selectedControlled] = useControllableSet(props.selected, props.defaultSelected);
  const [lead, setLead] = useState<string | null>(() => [...selected][0] ?? null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // ⌘F / Ctrl+F opens speed search before anything is typed (IDEA's Find in a tree).
  const [armed, setArmed] = useState(false);
  const searching = !!query || armed;
  const endSearch = () => {
    setQuery("");
    setArmed(false);
  };
  const [onlyMatches, setOnlyMatches] = useState(false);
  const filterMatches = speedSearchMode === "filter" || (speedSearchField && onlyMatches);
  // Rows expanded while a filter shows only matches: their contents show in full.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  if (!query && opened.size) setOpened(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const localHandleRef = useRef<TreeHandle | null>(null);
  // The row currently broken out past the pane's edge while hovered.
  const [popout, setPopout] = useState<{
    key: string;
    left: number;
    top: number;
    height: number;
    maxWidth: number;
    clipLeft: number;
    /** Where the row's trailing action stays while the row is in place, in viewport coordinates. */
    action: { left: number; right: number; top: number; bottom: number } | null;
  } | null>(null);
  const baseId = useId();

  const allRows = useMemo(() => {
    const rows: Row<T>[] = [];
    const walk = (nodes: readonly T[], depth: number, parent: number, parentKey: string | null) => {
      for (const node of nodes) {
        const key = getKey(node);
        const expandable = isExpandable(node);
        const isOpen = expandable && expanded.has(key);
        const index = rows.length;
        rows.push({ node, key, depth, parent, parentKey, expandable, expanded: isOpen });
        if (isOpen) {
          const children = getChildren(node);
          if (children) walk(children, depth + 1, index, key);
          else if (showLoadingRow?.(node) ?? true)
            rows.push({
              node,
              key: `${key}\u0000loading`,
              depth: depth + 1,
              parent: index,
              parentKey: key,
              expandable: false,
              expanded: false,
              loading: true,
            });
        }
      }
    };
    walk(roots, 0, -1, null);
    return rows;
  }, [roots, expanded, getKey, isExpandable, getChildren, showLoadingRow]);

  const matchMap = useMemo(() => {
    const m = new Map<string, number[]>();
    if (!query) return m;
    for (const r of allRows) {
      if (r.loading) continue;
      const hit = fuzzyMatch(getLabel(r.node), query);
      if (hit) m.set(r.key, hit);
    }
    return m;
  }, [allRows, query, getLabel]);

  const rows = useMemo(() => {
    if (!query || !filterMatches) return allRows;
    const keep = new Set<number>();
    allRows.forEach((r, i) => {
      if (!matchMap.has(r.key)) return;
      for (let j = i; j >= 0 && !keep.has(j); j = allRows[j]!.parent) keep.add(j);
    });
    if (opened.size) {
      // Parents precede their children, so one pass reaches every row below an opened one.
      const whole = new Set<number>();
      allRows.forEach((r, i) => {
        const inside = r.parent >= 0 && whole.has(r.parent);
        if (inside) keep.add(i);
        if (keep.has(i) && (inside || opened.has(r.key))) whole.add(i);
      });
    }
    return allRows.filter((_, i) => keep.has(i));
  }, [allRows, matchMap, query, filterMatches, opened]);

  const byKey = useMemo(() => new Map(allRows.map((r) => [r.key, r])), [allRows]);
  const emptyState = !rows.length && !!empty && !query;
  const contentWidth = useContentWidth(scrollRef, rows, props, query, selected);
  const horizontalOverlay = !!props.horizontalScroll && !!props.overlayHorizontalScrollbar;
  const reordering = useTreeReorder(scrollRef, rows, emptyState ? undefined : props.reorder);
  // aria-posinset / aria-setsize among visible siblings (rows are virtualised).
  const positions = useMemo(() => siblingPositions(rows), [rows]);
  const indexOfKey = useMemo(() => new Map(rows.map((r, i) => [r.key, i])), [rows]);
  const leadIndex = lead != null ? (indexOfKey.get(lead) ?? -1) : -1;

  const themedRowHeight = useIconRowHeight();
  const defaultRowHeight = useRowHeight();
  const rowHeight = fixedRowHeight ?? themedRowHeight ?? defaultRowHeight;
  const getItemKey = useCallback((i: number) => rows[i]!.key, [rows]);
  // Tree.border top/bottom 4 (2 in compact); padding the virtual list keeps scrollToIndex exact.
  const padY = useCompactMode() ? 2 : 4;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    paddingStart: padY,
    paddingEnd: padY,
    overscan: 12,
    getItemKey,
    observeElementRect: observeVisibleViewport,
    observeElementOffset: observeVisibleOffset,
  });
  useEffect(() => virtualizer.measure(), [virtualizer, rowHeight]);
  const stickyScrollEnabled = useTreeStickyScroll((state) => state.enabled);
  const stickyMaxRows = useTreeStickyScroll((state) => state.maxRows);
  const stickyScroll = !!props.stickyScroll && stickyScrollEnabled;
  const stickyLayout = { rowHeight, padY, maxRows: stickyMaxRows };
  const contentHeight = virtualizer.getTotalSize();

  useEffect(() => {
    const tree = scrollRef.current;
    const wrap = tree?.parentElement;
    if (!tree || !wrap) return;

    let recentWheel: { time: number; x: number; y: number }[] = [];
    const smooth = smoothWheel(tree);

    // A compositor wheel scroll can paint beyond the mounted rows before the scroll event.
    const onWheel = (event: WheelEvent) => {
      if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const mode = event.deltaMode;
      const dy =
        event.deltaY *
        (mode === WheelEvent.DOM_DELTA_PAGE ? tree.clientHeight : mode === WheelEvent.DOM_DELTA_LINE ? rowHeight : 1);
      const dx =
        event.deltaX *
        (mode === WheelEvent.DOM_DELTA_PAGE ? tree.clientWidth : mode === WheelEvent.DOM_DELTA_LINE ? rowHeight : 1);
      // macOS WebKit scrolls wheel input on a compositor thread. Mixing that with scripted offsets leaves paint and
      // hit-testing on different scroll positions, so cancel handled wheels from the first event, even at the edges.
      // A tree with nothing to scroll leaves the wheel to the page around it.
      const scrolls =
        (dy && tree.scrollHeight - tree.clientHeight > 1) ||
        (horizontalOverlay && tree.scrollWidth - tree.clientWidth > 1);
      if (scrolls && isMacHost()) event.preventDefault();
      if (smooth.scroll(event, dy)) return event.preventDefault();
      const { scrollTop, scrollLeft } = tree;
      if (horizontalOverlay && tree.scrollWidth - tree.clientWidth > 1) {
        // Match the dominant axis over the recent gesture, including its momentum events.
        const time = event.timeStamp;
        recentWheel = recentWheel.filter((input) => time - input.time <= 200);
        recentWheel.push({ time, x: Math.abs(event.deltaX), y: Math.abs(event.deltaY) });
        const horizontal = recentWheel.reduce((sum, input) => sum + input.x - input.y, 0) > 0;
        const moved = scrollNow(tree, scrollTop + (horizontal ? 0 : dy), scrollLeft + (horizontal ? dx : 0));
        if (moved || (horizontal ? dy : dx)) event.preventDefault();
        return;
      }
      if (!dy || (dy < 0 ? scrollTop <= 0 : scrollTop >= tree.scrollHeight - tree.clientHeight - 1)) return;
      if (scrollNow(tree, scrollTop + dy, scrollLeft + dx)) event.preventDefault();
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      wrap.removeEventListener("wheel", onWheel);
      smooth.stop();
    };
  }, [emptyState, horizontalOverlay, rowHeight]);

  /**
   * Offset that puts the real row of the sticky row in `slot` under the pointer, on the current rows.
   */
  const stickyTarget = (index: number, slot: number) =>
    stickyScrollTarget(
      rows,
      indexOfKey,
      { ...stickyLayout, viewportHeight: virtualizer.scrollRect?.height ?? 0 },
      index,
      slot,
    );

  /**
   * Height of the stack at the offset the virtualizer tracks now. The tree renders only when its virtual range
   * changes, while the stack moves with every pixel.
   */
  const currentStickyHeight = () =>
    stickyScroll ? currentStickyState(rows, indexOfKey, stickyLayout, virtualizer).height : 0;

  /**
   * Scrolls row `index` into view as `scrollToIndex` does. With sticky rows, a row the stack would cover where that
   * scroll lands goes clear of the stack instead: the stack's height depends on the offset, so the offset is solved
   * for the stack there rather than for the stack now.
   */
  const scrollToRow = (index: number, align: "auto" | "center") => {
    const landing = stickyScroll ? virtualizer.getOffsetForIndex(index, align)?.[0] : undefined;
    const target =
      landing === undefined
        ? undefined
        : uncoveredScrollTarget(
            rows,
            indexOfKey,
            { ...stickyLayout, viewportHeight: virtualizer.scrollRect?.height ?? 0, scrollOffset: landing },
            index,
          );
    if (target === undefined) {
      virtualizer.scrollToIndex(index, { align });
    } else {
      virtualizer.scrollToOffset(target);
    }
  };

  // Keep the keyboard lead in view when the lead changes — not when its index
  // shifts because expanding or collapsing elsewhere inserted rows above it:
  // following the index would yank the viewport from the folder the user just
  // opened back to the selection.
  const pendingScrollToLead = useRef<string | null>(null);
  // A press on a sticky row selects it and scrolls it into its slot itself.
  const skipLeadScroll = useRef(false);
  /**
   * Key of the row a sticky press selected, until a press other than a double-click's second one or a key press. The
   * row can land below the pointer, so the double-click activates it rather than the row its second press hits.
   */
  const stickyPressKey = useRef<string | null>(null);
  useEffect(() => {
    pendingScrollToLead.current = skipLeadScroll.current ? null : lead;
    skipLeadScroll.current = false;
  }, [lead]);
  const scrollToLead = useEffectEvent((index: number) => scrollToRow(index, "auto"));
  // A preselected lead may arrive before its row is loaded. Retry until it
  // appears, then stop following index changes for that selection.
  useEffect(() => {
    const key = pendingScrollToLead.current;
    if (key == null) {
      return;
    }
    const index = indexOfKey.get(key);
    if (index === undefined) {
      return;
    }
    scrollToLead(index);
    pendingScrollToLead.current = null;
  }, [lead, indexOfKey]);

  // While speed search is active, reserve Backspace and the native Paste shortcuts for the query.
  // The view's shortcuts can drop a database object or paste files into the project.
  useEffect(() => {
    if (!searching) return;
    const release = acquirePopup();
    const unclaim = registerKeyClaim(
      (e, stroke) =>
        e.target instanceof Node &&
        !!scrollRef.current?.contains(e.target) &&
        (e.key === "Backspace" || (speedSearch && isPasteStroke(stroke))),
    );
    return () => {
      release();
      unclaim();
    };
  }, [searching, speedSearch]);

  const setExpanded = (row: Row<T>, open: boolean) => {
    if (!row.expandable || row.expanded === open) return;
    const next = new Set(expanded);
    if (open) next.add(row.key);
    else {
      // Collapsing a node also collapses everything expanded below it, so expanding it again
      // shows only its direct children.
      next.delete(row.key);
      const stack = [...(getChildren(row.node) ?? [])];
      while (next.size && stack.length) {
        const n = stack.pop()!;
        // One push per child: spreading a huge folder's children as call arguments overflows the stack.
        if (next.delete(getKey(n)) || isExpandable(n)) for (const c of getChildren(n) ?? []) stack.push(c);
      }
    }
    if (!expandedControlled) setExpandedInner(next);
    if (query && filterMatches && opened.has(row.key) !== open) {
      const shown = new Set(opened);
      if (open) shown.add(row.key);
      else shown.delete(row.key);
      setOpened(shown);
    }
    props.onExpandedChange?.(next, row.node, open);
    if (open && getChildren(row.node) === undefined) void loadChildren?.(row.node);
  };

  const commitSelection = useCallback(
    (next: Set<string>, leadKey: string | null, reason?: "contextMenu") => {
      if (!selectedControlled) setSelectedInner(next);
      setLead(leadKey);
      const leadRow = leadKey != null ? rows[indexOfKey.get(leadKey) ?? -1] : undefined;
      if (reason) props.onSelectionChange?.(next, leadRow?.node ?? null, reason);
      else props.onSelectionChange?.(next, leadRow?.node ?? null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, indexOfKey, selectedControlled, props.onSelectionChange],
  );

  const selectIndex = (i: number, mode: "single" | "toggle" | "range" = "single", reason?: "contextMenu") => {
    const row = rows[i];
    if (!row || row.loading) return;
    if (mode === "single" || !multiSelect) {
      setAnchor(row.key);
      commitSelection(new Set([row.key]), row.key, reason);
    } else if (mode === "toggle") {
      const next = new Set(selected);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      setAnchor(row.key);
      commitSelection(next, row.key);
    } else {
      const a = anchor != null ? (indexOfKey.get(anchor) ?? i) : leadIndex >= 0 ? leadIndex : i;
      setAnchor(rows[a]!.key);
      const [s, e] = a < i ? [a, i] : [i, a];
      const next = new Set<string>();
      for (let j = s; j <= e; j++) if (!rows[j]!.loading) next.add(rows[j]!.key);
      commitSelection(next, row.key);
    }
  };

  useImperativeHandle(handleRef ?? localHandleRef, () => {
    const handle: TreeHandle = {
      focus: () => scrollRef.current?.focus(),
      reveal: (key: string) => {
        const index = indexOfKey.get(key);
        if (index === undefined) {
          return false;
        }
        setAnchor(key);
        commitSelection(new Set([key]), key);
        // Centering a row in view would move the rows under the pointer between the clicks of a double-click.
        const viewport = scrollRef.current;
        const row = virtualizer.getVirtualItems().find((item) => item.index === index);
        // At a fractional display scale the row can stick out by less than a pixel after it was scrolled into view.
        if (
          viewport &&
          row &&
          row.start >= viewport.scrollTop + currentStickyHeight() - 1 &&
          row.end <= viewport.scrollTop + viewport.clientHeight + 1
        ) {
          return true;
        }
        scrollToRow(index, "center");
        return true;
      },
      scrollIntoView: (key: string) => {
        const index = indexOfKey.get(key);
        if (index !== undefined) {
          scrollToRow(index, "auto");
        }
      },
      centerSelection: () => {
        const index = lead != null ? indexOfKey.get(lead) : -1;
        if (index !== undefined && index >= 0) {
          scrollToRow(index, "center");
        }
      },
      clearSelection: () => {
        setAnchor(null);
        commitSelection(new Set(), null);
      },
      leadKey: () => lead,
      moveSelection: (dir: 1 | -1) => {
        const key = lead != null && selected.has(lead) ? lead : ([...selected][0] ?? null);
        const from = key != null ? (indexOfKey.get(key) ?? -1) : -1;
        const index = from < 0 ? step(-1, 1) : step(from, dir);
        if (index < 0 || index === from || !rows[index]) {
          return;
        }
        selectIndex(index);
        scrollToRow(index, "auto");
      },
      selectOccurrence: (dir: 1 | -1, options?: { skipSubtree?: boolean }) => {
        const found = findOccurrence(
          roots,
          lead,
          dir,
          { getKey, getChildren, isExpandable, isOccurrence: props.isOccurrence },
          options?.skipSubtree,
        );
        if (!found) return null;
        const missing = found.ancestors.filter((a) => !expanded.has(getKey(a)));
        if (missing.length) {
          const next = new Set(expanded);
          for (const a of missing) {
            next.add(getKey(a));
            props.onExpandedChange?.(new Set(next), a, true);
          }
          if (!expandedControlled) setExpandedInner(next);
        }
        const key = getKey(found.node);
        const sel = new Set([key]);
        setAnchor(key);
        if (!selectedControlled) setSelectedInner(sel);
        setLead(key);
        props.onSelectionChange?.(sel, found.node);
        return { key, node: found.node, index: found.index, total: found.total };
      },
    };
    const element = scrollRef.current;
    if (element) focusedTrees.set(element, handle);
    return handle;
  });

  const findMatch = (from: number, dir: 1 | -1, inclusive: boolean, q = query, wrap = true): number => {
    if (!q) return -1;
    const n = rows.length;
    const test = (i: number) => {
      const r = rows[i]!;
      return !r.loading && fuzzyMatch(getLabel(r.node), q) !== null;
    };
    const start = from < 0 ? (dir === 1 ? 0 : n - 1) : from;
    for (let step = inclusive ? 0 : 1; step < n + (inclusive ? 0 : 1); step++) {
      const raw = start + dir * step;
      if (!wrap && (raw < 0 || raw >= n)) return -1;
      const i = ((raw % n) + n) % n;
      if (test(i)) return i;
    }
    return -1;
  };

  const { touch } = useFormFactor();
  const activate = (row: Row<T>, e: KeyboardEvent | MouseEvent) => {
    if (row.loading) return;
    const activates = typeof activateExpandable === "function" ? activateExpandable(row.node) : activateExpandable;
    if (row.expandable && !activates) setExpanded(row, !row.expanded);
    else onActivate?.(row.node, e);
  };

  const step = (i: number, dir: 1 | -1) => {
    for (let j = i + dir; j >= 0 && j < rows.length; j += dir) if (!rows[j]!.loading) return j;
    return i;
  };

  /** The active speed search takes pasted text: its query is edited like a text field. */
  const onPaste = (e: React.ClipboardEvent) => {
    if (e.defaultPrevented || !speedSearch || !searching) return;
    // An inline editor (rename, new value) inside a row keeps the native paste.
    if ((e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]")) return;
    const text = queryLine(e.clipboardData?.getData("text/plain") ?? "");
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    const q = query + text;
    setQuery(q);
    const hit = findMatch(leadIndex, 1, true, q);
    if (hit >= 0) selectIndex(hit);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    stickyPressKey.current = null;
    const row = leadIndex >= 0 ? rows[leadIndex] : undefined;
    const pageSize = Math.max(
      1,
      Math.floor(((scrollRef.current?.clientHeight ?? 300) - currentStickyHeight()) / rowHeight) - 1,
    );
    const typed =
      speedSearch && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && !(e.key === " " && !query);
    if (
      speedSearch &&
      e.key.toLowerCase() === "f" &&
      (isMacHost() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
      !e.altKey &&
      !e.shiftKey
    ) {
      setArmed(true);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (typed) {
      const q = query + e.key;
      setQuery(q);
      const hit = findMatch(leadIndex, 1, true, q);
      if (hit >= 0) selectIndex(hit);
      e.preventDefault();
      return;
    }
    const range = e.shiftKey && multiSelect;
    // With Show Only Matches on, the filter stays while the tree is navigated or expanded (as for a click).
    const keepFilter = speedSearchField && onlyMatches;
    // Jump to Source: the tree's own handler, else it activates like Enter. With shortcuts of the
    // user's own, a tree that names its action leaves the key to it.
    if (isJumpToSourceKey(e, props.jumpToSourceAction)) {
      if (!row || (props.jumpToSourceAction && hasShortcutOverride(props.jumpToSourceAction))) return;
      if (!keepFilter) endSearch();
      if (!onJumpToSource || (!row.loading && onJumpToSource(row.node, selected) === false)) activate(row, e);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    switch (e.key) {
      case "Escape":
        if (!searching) return;
        endSearch();
        break;
      case "Backspace":
        if (!query) return;
        // ⌘⌫ erases the query, ⌥⌫ / Ctrl+⌫ its last word, as in a text field.
        setQuery(e.metaKey ? "" : e.altKey || e.ctrlKey ? query.replace(/\w*\W*$/, "") : query.slice(0, -1));
        break;
      case "ArrowDown":
      case "ArrowUp": {
        const dir = e.key === "ArrowDown" ? 1 : -1;
        if (query) {
          const hit = findMatch(leadIndex, dir, false);
          if (hit >= 0) selectIndex(hit);
        } else if (leadIndex < 0) {
          selectIndex(step(-1, 1));
        } else {
          selectIndex(step(leadIndex, dir), range ? "range" : "single");
        }
        break;
      }
      case "ArrowRight":
        if (!keepFilter) endSearch();
        if (!row) return;
        if (row.expandable && !row.expanded) setExpanded(row, true);
        else if (row.expanded && rows[leadIndex + 1]?.parentKey === row.key && !rows[leadIndex + 1]!.loading)
          selectIndex(leadIndex + 1);
        break;
      case "ArrowLeft":
        if (!keepFilter) endSearch();
        if (!row) return;
        if (row.expanded) setExpanded(row, false);
        else if (row.parentKey != null) {
          const pi = indexOfKey.get(row.parentKey);
          if (pi !== undefined) selectIndex(pi);
        }
        break;
      case "Home":
      case "End": {
        const first = e.key === "Home";
        if (query) {
          const hit = findMatch(-1, first ? 1 : -1, true, query, false);
          if (hit >= 0) selectIndex(hit);
        } else selectIndex(first ? step(-1, 1) : step(rows.length, -1), range ? "range" : "single");
        break;
      }
      case "PageDown":
        if (!keepFilter) endSearch();
        selectIndex(Math.min(rows.length - 1, Math.max(0, leadIndex) + pageSize), range ? "range" : "single");
        break;
      case "PageUp":
        if (!keepFilter) endSearch();
        selectIndex(Math.max(0, leadIndex - pageSize), range ? "range" : "single");
        break;
      case "Enter":
        if (!row) return;
        if (!keepFilter) endSearch();
        activate(row, e);
        break;
      case "a":
      case "A":
        if (!(e.metaKey || e.ctrlKey) || !multiSelect) return;
        commitSelection(new Set(rows.filter((r) => !r.loading).map((r) => r.key)), lead);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onRowMouseDown = (e: MouseEvent, i: number) => {
    if (e.button === 2 || (e.button === 0 && e.ctrlKey && isMacHost())) {
      if (!selected.has(rows[i]!.key)) selectIndex(i, "single", "contextMenu");
      return;
    }
    if (e.button !== 0) return;
    // The second press of a double-click starts the browser's word selection,
    // which in a virtualized tree spills onto the rows an expanding folder just
    // inserted and highlights neighbouring labels. Prevent it: rows are
    // controls, not text (the shared List does the same via `user-select`), the
    // first press already selected, and the dblclick below still fires, so
    // activation keeps working. Rows can host editors (inline rename), so this
    // is scoped to repeated clicks instead of unselecting all row content.
    if (e.detail >= 2) {
      e.preventDefault();
      return;
    }
    if (!speedSearchField || !onlyMatches) endSearch();
    if (e.shiftKey) selectIndex(i, "range");
    else if (e.metaKey || e.ctrlKey) selectIndex(i, "toggle");
    else if (multiSelect && selected.size > 1 && selected.has(rows[i]!.key)) {
      // Pressing a row of a multi-selection keeps the selection so a drag carries all of it;
      // a release without moving (a plain click) narrows it to the row.
      const x0 = e.clientX;
      const y0 = e.clientY;
      const up = (u: globalThis.MouseEvent) => {
        window.removeEventListener("mouseup", up, true);
        if (Math.abs(u.clientX - x0) < 4 && Math.abs(u.clientY - y0) < 4) selectIndex(i);
      };
      window.addEventListener("mouseup", up, true);
    } else selectIndex(i);
  };

  // A row cut off by the pane's right edge breaks out past its edge while hovered so its content reads.
  // Hovering its trailing action's place keeps the row in place instead, revealing the action.
  // Pointer-event updates flush before paint: a deferred popout paints the :hover-revealed action for a frame.
  const popoutFor = (el: HTMLElement, row: Row<T>, e: React.PointerEvent) => {
    if (!props.expandOnHover || !props.horizontalScroll) return;
    const tree = scrollRef.current;
    if (!tree) return;
    if (popout?.key === row.key) {
      const { action } = popout;
      if (
        action &&
        e.clientX >= action.left &&
        e.clientX <= action.right &&
        e.clientY >= action.top &&
        e.clientY <= action.bottom
      ) {
        flushSync(() => setPopout(null));
      }
      return;
    }
    const rect = el.getBoundingClientRect();
    const box = tree.getBoundingClientRect();
    const visibleRight = box.right - (tree.hasAttribute("data-scrollbar-shown") ? 8 : 2);
    const actionEl = props.rowActionSelector ? el.querySelector<HTMLElement>(props.rowActionSelector) : null;
    const actionRect = actionEl?.getBoundingClientRect();
    const actionLeft = actionRect ? Math.max(box.left, actionRect.left) : null;
    // The action keeps its place at the pane's right edge: hovering that band shows the action
    // instead of breaking the row out, so the action never jumps with the row.
    const overAction =
      actionLeft !== null &&
      e.clientX >= actionLeft &&
      e.clientX <= visibleRight &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (overAction) {
      if (popout) flushSync(() => setPopout(null));
      return;
    }
    // A row narrower than the pane still spans to the border; only overflowing content counts.
    const paddingRight = parseFloat(getComputedStyle(el).paddingRight) || 0;
    if (rect.right - paddingRight <= visibleRight + 0.5) return;
    const paddingLeft = parseFloat(getComputedStyle(tree).paddingLeft) || 0;
    // Keep the popout anchored to the row's scrolled viewport position and clip only the
    // portion already scrolled past the tree's left edge.
    const left = Math.max(rect.left, box.left + paddingLeft - tree.scrollLeft);
    const clipLeft = Math.max(0, box.left - left);
    const view = el.ownerDocument.defaultView ?? window;
    flushSync(() =>
      setPopout({
        key: row.key,
        left,
        top: rect.top,
        height: rect.height,
        maxWidth: Math.max(0, view.innerWidth - left - 8),
        clipLeft,
        action:
          actionLeft !== null ? { left: actionLeft, right: visibleRight, top: rect.top, bottom: rect.bottom } : null,
      }),
    );
  };
  const clearPopout = (key: string) => flushSync(() => setPopout((current) => (current?.key === key ? null : current)));
  useEffect(() => {
    if (!popout) return;
    const clear = () => setPopout(null);
    const view = scrollRef.current?.ownerDocument.defaultView ?? window;
    view.addEventListener("resize", clear);
    return () => view.removeEventListener("resize", clear);
  }, [popout]);
  // A row removed by a refresh must not leave the tree raised and unclipped.
  useEffect(() => {
    if (popout && !indexOfKey.has(popout.key)) setPopout(null);
  }, [popout, indexOfKey]);
  const activePopout = popout && indexOfKey.has(popout.key) ? popout : null;

  const leadRow = leadIndex >= 0 ? rows[leadIndex] : undefined;
  useTreeDirectoryContext(
    scrollRef,
    leadRow && !leadRow.loading && selected.has(leadRow.key) ? props.getDirectory?.(leadRow.node) : undefined,
    !!props.getDirectory && !emptyState,
  );

  /**
   * Selects `index` without the lead auto-scroll: the sticky press decides the offset.
   */
  const selectFromSticky = (index: number, mode: "single" | "toggle" | "range" = "single", reason?: "contextMenu") => {
    skipLeadScroll.current = rows[index]?.key !== lead;
    selectIndex(index, mode, reason);
  };

  // A press that changes the rows (a collapse, the end of a filter) puts its row under the pointer once they changed.
  const pendingStickyScroll = useRef<{ key: string; slot: number; rows: readonly Row<T>[] } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingStickyScroll.current;
    if (!pending) {
      return;
    }
    // The press commits with its row changes; a press that changed nothing leaves the offset alone.
    pendingStickyScroll.current = null;
    const index = indexOfKey.get(pending.key);
    const scroller = scrollRef.current;
    if (pending.rows !== rows && index !== undefined && scroller) {
      scroller.scrollTop = stickyTarget(index, pending.slot);
    }
  });

  /**
   * Waits for the rows the press changes. A change that has not committed by the next frame (a controlled parent kept
   * the folder open) never will: the scroll is dropped so a later, unrelated rows change does not trigger it.
   */
  const armStickyScroll = (key: string, slot: number) => {
    const pending = { key, slot, rows };
    pendingStickyScroll.current = pending;
    requestAnimationFrame(() => {
      if (pendingStickyScroll.current === pending) {
        pendingStickyScroll.current = null;
      }
    });
  };

  const onStickyMouseDown = (index: number, slot: number, event: MouseEvent) => {
    const row = rows[index];
    if (!row) {
      return;
    }
    if (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacHost())) {
      if (!selected.has(row.key)) {
        selectFromSticky(index, "single", "contextMenu");
      }
      return;
    }
    if (event.button !== 0) {
      return;
    }
    // As on real rows: the first press already selected, and no word selection.
    if (event.detail >= 2) {
      event.preventDefault();
      return;
    }
    const endsSearch = !speedSearchField || !onlyMatches;
    if (endsSearch) {
      endSearch();
    }
    // Shift extends and Cmd/Ctrl toggles, as on real rows; keeping a multi-selection to drag is for real rows only.
    if (event.shiftKey) {
      selectFromSticky(index, "range");
    } else if (event.metaKey || event.ctrlKey) {
      selectFromSticky(index, "toggle");
    } else {
      selectFromSticky(index);
    }
    stickyPressKey.current = row.key;
    if (endsSearch && query && filterMatches) {
      armStickyScroll(row.key, slot);
    } else if (scrollRef.current) {
      scrollRef.current.scrollTop = stickyTarget(index, slot);
    }
  };

  const onStickyChevron = (index: number, slot: number) => {
    const row = rows[index];
    if (!row) {
      return;
    }
    if (leadRow && isDescendant(byKey, leadRow.key, row.key)) {
      selectFromSticky(index);
    }
    armStickyScroll(row.key, slot);
    setExpanded(row, false);
  };

  /**
   * Forgets the sticky press on any press that cannot be the second one of its double-click.
   */
  const onTreeMouseDownCapture = (event: MouseEvent) => {
    if (event.button !== 0 || event.detail < 2 || (event.ctrlKey && isMacHost())) {
      stickyPressKey.current = null;
    }
  };

  /**
   * Activates on a double-click: the row a sticky press selected when the double-click began on it, else `row`.
   */
  const onDoubleClickRow = (row: Row<T> | undefined, event: MouseEvent) => {
    const pressedKey = stickyPressKey.current;
    stickyPressKey.current = null;
    const pressedIndex = pressedKey === null ? undefined : indexOfKey.get(pressedKey);
    const target = pressedIndex === undefined ? row : rows[pressedIndex];
    if (target && (!props.reorder || !reordering.suppressActivation.current)) {
      activate(target, event);
    }
  };
  const noMatch = !!query && matchMap.size === 0;

  const { focusContext } = props;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let focused = false;
    const focus = () => {
      focused = true;
      focusedTree = element;
      setContext("treeFocus", true);
      if (focusContext) setContext(focusContext, true);
    };
    const blur = () => {
      if (!focused) return;
      focused = false;
      if (focusedTree === element) {
        focusedTree = null;
        setContext("treeFocus", false);
      }
      if (focusContext) setContext(focusContext, false);
    };
    element.addEventListener("focus", focus);
    element.addEventListener("blur", blur);
    if (element.ownerDocument.activeElement === element) focus();
    return () => {
      element.removeEventListener("focus", focus);
      element.removeEventListener("blur", blur);
      focusedTrees.delete(element);
      // Removing a focused tree can skip blur, leaving its shortcuts active.
      blur();
    };
  }, [emptyState, focusContext]);

  if (emptyState) return <div className={clsx(styles.tree, styles.emptyWrap, className)}>{empty}</div>;

  return (
    <div
      className={clsx(styles.wrap, className)}
      data-row-flush={props.flushRows ? "" : undefined}
      data-row-popout={activePopout ? "" : undefined}
    >
      <div
        ref={scrollRef}
        role="tree"
        aria-label={given(props["aria-label"])}
        data-autofocus={props.autoFocus ? "" : undefined}
        aria-multiselectable={multiSelect || undefined}
        aria-activedescendant={
          leadRow && !leadRow.loading && virtualizer.getVirtualItems().some((v) => v.index === leadIndex)
            ? `${baseId}-${leadIndex}`
            : undefined
        }
        tabIndex={0}
        className={clsx(styles.tree, hideNativeScrollbar, horizontalOverlay && hideNativeHorizontalScrollbar)}
        data-row-popout={activePopout ? "" : undefined}
        onScroll={activePopout ? () => setPopout(null) : undefined}
        onKeyDown={onKeyDown}
        onMouseDownCapture={onTreeMouseDownCapture}
        onPaste={onPaste}
        onBlur={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          endSearch();
        }}
        onContextMenu={
          onContextMenu
            ? (e) => {
                e.preventDefault();
                if (activePopout) setPopout(null);
                const rowEl = (e.target as HTMLElement).closest<HTMLElement>("[data-row]");
                const i = rowEl ? Number(rowEl.dataset.row) : -1;
                const row = rows[i];
                const sel =
                  row && selected.has(row.key) ? new Set(selected) : row ? new Set([row.key]) : new Set<string>();
                onContextMenu(row && !row.loading ? row.node : null, sel, e);
              }
            : undefined
        }
      >
        {stickyScroll && (
          <TreeStickyStack
            rows={rows}
            indexOfKey={indexOfKey}
            rowHeight={rowHeight}
            padY={padY}
            maxRows={stickyMaxRows}
            indent={indent}
            matchMap={matchMap}
            horizontalScroll={!!props.horizontalScroll}
            contentWidth={contentWidth}
            display={props}
            scrollRef={scrollRef}
            viewport={virtualizer}
            maxRowInset={props.maxRowInset}
            onStickyMouseDown={onStickyMouseDown}
            onStickyChevron={onStickyChevron}
            onStickyDoubleClick={(event) => onDoubleClickRow(undefined, event)}
          />
        )}
        <div className={styles.sizer} style={{ height: contentHeight }}>
          {props.horizontalScroll && (
            <div aria-hidden data-content-width className={styles.contentWidth} style={{ width: contentWidth }} />
          )}
          {virtualizer.getVirtualItems().map((v) => {
            const row = rows[v.index]!;
            const pad = (extra = 0) => treeRowInset(row.depth, indent, props.maxRowInset, extra);
            const style = { top: v.start, height: v.size, paddingLeft: pad() };
            if (row.loading) {
              return (
                <div
                  key={v.key}
                  className={clsx(styles.row, styles.loading)}
                  style={{ ...style, paddingLeft: pad(20) }}
                  role="presentation"
                >
                  <Spinner size={12} /> <T>Loading…</T>
                </div>
              );
            }
            const isSelected = selected.has(row.key);
            const prevRow = rows[v.index - 1];
            const nextRow = rows[v.index + 1];
            const joinPrev = isSelected && !!prevRow && !prevRow.loading && selected.has(prevRow.key);
            const joinNext = isSelected && !!nextRow && !nextRow.loading && selected.has(nextRow.key);
            const isLead = v.index === leadIndex;
            const matches = matchMap.get(row.key) ?? null;
            const state: TreeRowState = {
              depth: row.depth,
              expanded: row.expanded,
              expandable: row.expandable,
              selected: isSelected,
              lead: isLead,
              matches,
              sticky: false,
            };
            const tint = rowTint?.(row.node);
            const popped = activePopout?.key === row.key;
            const rowStyle: CSSProperties = popped
              ? {
                  ...style,
                  top: activePopout.top,
                  left: activePopout.left,
                  height: activePopout.height,
                  maxWidth: activePopout.maxWidth,
                  clipPath:
                    activePopout.clipLeft > 0 ? `inset(-16px -16px -16px ${activePopout.clipLeft}px)` : undefined,
                }
              : style;
            return (
              <div
                key={v.key}
                id={`${baseId}-${v.index}`}
                data-row={v.index}
                data-tree-key={row.key}
                ref={popped ? showPoppedRow : undefined}
                data-tree-popout={popped ? "" : undefined}
                role="treeitem"
                aria-label={props.getAriaLabel?.(row.node)}
                aria-level={row.depth + 1}
                aria-posinset={positions[v.index]![0]}
                aria-setsize={positions[v.index]![1]}
                aria-expanded={row.expandable ? row.expanded : undefined}
                aria-selected={isSelected}
                title={props.getTooltip?.(row.node)}
                className={clsx(
                  styles.row,
                  props.horizontalScroll && styles.wideRow,
                  popped && styles.popout,
                  rowClassName?.(row.node),
                  tint && styles.tinted,
                  isSelected && styles.selected,
                  joinPrev && styles.joinPrev,
                  joinNext && styles.joinNext,
                  isLead && styles.lead,
                  reordering.drop?.key === row.key && styles[reordering.drop.position],
                )}
                style={tint ? ({ ...rowStyle, "--row-tint": tint } as CSSProperties) : rowStyle}
                onPointerEnter={(e) => popoutFor(e.currentTarget, row, e)}
                onPointerMove={(e) => popoutFor(e.currentTarget, row, e)}
                onPointerLeave={() => clearPopout(row.key)}
                onPointerDown={
                  props.reorder
                    ? (e) => reordering.start(e, row)
                    : props.getDragData
                      ? (e) => {
                          const nodes = selected.has(row.key)
                            ? rows.filter((r) => selected.has(r.key)).map((r) => r.node)
                            : [row.node];
                          const data = props.getDragData!(nodes);
                          if (data)
                            startPointerDrag(e, e.currentTarget, data, {
                              always: true,
                              ghost: props.getDragGhost ? () => props.getDragGhost!(data) : undefined,
                              onLeaveWindow: props.onDragOut ? () => props.onDragOut!(nodes) : undefined,
                            });
                        }
                      : undefined
                }
                onMouseDown={(e) => onRowMouseDown(e, v.index)}
                onDoubleClick={(event) => onDoubleClickRow(row, event)}
                // A finger opens with one tap (a folder opens or closes); the chevron toggles on its own.
                // `activateOnClick` gives a mouse the same single click for trees where rows are the control.
                onClick={
                  touch || props.activateOnClick
                    ? (e) => {
                        if ((e.target as Element).closest("[data-tree-toggle]")) return;
                        if (
                          (e.target as Element).closest(
                            'button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"])',
                          )
                        )
                          return;
                        activate(row, e);
                      }
                    : undefined
                }
              >
                <TreeChevron
                  expandable={row.expandable}
                  expanded={row.expanded}
                  onToggle={() => {
                    setExpanded(row, !row.expanded);
                    if (!row.expanded) return;
                    if (leadRow && isDescendant(byKey, leadRow.key, row.key)) selectIndex(v.index);
                  }}
                />
                <TreeRowContent node={row.node} state={state} display={props} />
              </div>
            );
          })}
        </div>
      </div>
      <Scrollbar target={scrollRef} contentHeight={contentHeight} />
      {horizontalOverlay && <Scrollbar target={scrollRef} contentWidth={contentWidth} horizontal />}
      {searching &&
        (speedSearchField ? (
          // Typing stays in the tree: a press here must not take its focus, which would end the search.
          <div className={clsx(styles.speedSearch, styles.speedField)} onMouseDown={(e) => e.preventDefault()}>
            <SpeedSearchQuery caret noMatch={noMatch} query={query} iconSize={14} queryClassName={styles.fieldQuery} />
            <IconButton
              icon="filter"
              size="small"
              className={styles.onlyMatches}
              title="Show Only Matches"
              pressed={onlyMatches}
              onClick={() => setOnlyMatches(!onlyMatches)}
            />
          </div>
        ) : (
          <div className={clsx(styles.speedSearch, speedSearchAbove && styles.speedAbove)}>
            <SpeedSearchQuery
              caret={speedSearchAbove}
              noMatch={noMatch}
              query={query}
              iconSize={speedSearchAbove ? 16 : 12}
              caretClassName={styles.aboveCaret}
            />
          </div>
        ))}
    </div>
  );
}

function isDescendant<T>(byKey: Map<string, Row<T>>, key: string, ancestor: string): boolean {
  for (let k = byKey.get(key)?.parentKey ?? null; k != null; k = byKey.get(k)?.parentKey ?? null)
    if (k === ancestor) return true;
  return false;
}

/** `[posInSet, setSize]` (1-based) of every row among the rows sharing its parent. */
export function siblingPositions(
  rows: ReadonlyArray<{ parentKey: string | null; loading?: boolean }>,
): Array<[number, number]> {
  const counts = new Map<string | null, number>();
  const out: Array<[number, number]> = rows.map((r) => {
    const n = (counts.get(r.parentKey) ?? 0) + 1;
    counts.set(r.parentKey, n);
    return [n, 0];
  });
  rows.forEach((r, i) => (out[i]![1] = counts.get(r.parentKey)!));
  return out;
}

/** The occurrence after (`dir` 1) / before (-1) `lead` in tree order over loaded nodes, with its ancestors. */
export function findOccurrence<T>(
  roots: readonly T[],
  lead: string | null,
  dir: 1 | -1,
  model: {
    getKey: (node: T) => string;
    getChildren: (node: T) => readonly T[] | undefined;
    isExpandable: (node: T) => boolean;
    isOccurrence?: (node: T) => boolean;
  },
  skipSubtree = false,
): { node: T; ancestors: T[]; index: number; total: number } | null {
  const occurrences: Array<{ node: T; ancestors: T[]; at: number }> = [];
  let leadAt = -1;
  let leadEnd = -1;
  let at = 0;
  const walk = (nodes: readonly T[], ancestors: T[]) => {
    for (const node of nodes) {
      const here = at++;
      const isLead = model.getKey(node) === lead;
      if (isLead) leadAt = here;
      const expandable = model.isExpandable(node);
      if (model.isOccurrence ? model.isOccurrence(node) : !expandable) occurrences.push({ node, ancestors, at: here });
      const children = expandable ? model.getChildren(node) : undefined;
      if (children?.length) walk(children, [...ancestors, node]);
      if (isLead) leadEnd = at - 1;
    }
  };
  walk(roots, []);
  const after = skipSubtree ? leadEnd : leadAt;
  let i: number;
  if (leadAt < 0) i = dir === 1 ? 0 : occurrences.length - 1;
  else if (dir === 1) i = occurrences.findIndex((o) => o.at > after);
  else i = occurrences.findLastIndex((o) => o.at < leadAt);
  const hit = occurrences[i];
  return hit ? { node: hit.node, ancestors: hit.ancestors, index: i + 1, total: occurrences.length } : null;
}

// A hidden pane has no layout. Keep its last viewport until layout resumes.
const observeVisibleViewport: typeof observeElementRect = (instance, notify) =>
  observeElementRect(instance, (rect) => {
    if (rect.height || !instance.scrollElement?.closest("[hidden]")) notify(rect);
  });

// A scroll can settle after its pane hides, when the browser reports scrollTop as zero.
// That offset is read once the pane is shown, which may not send another scroll event.
const observeVisibleOffset: typeof observeElementOffset = (instance, notify) => {
  const element = instance.scrollElement;
  const hidden = () => !!element?.closest("[hidden]");
  const resync = () => {
    if (element && !hidden() && element.scrollTop !== instance.scrollOffset) notify(element.scrollTop, false);
  };
  // virtual-core writes its cached offset immediately after subscribing. A replacement
  // element (after the empty state) starts at its own offset, before it has been scrolled.
  resync();
  const stop = observeElementOffset(instance, (offset, scrolling) => {
    if (offset === 0 && hidden()) {
      notify(instance.scrollOffset ?? 0, false);
      return;
    }
    notify(offset, scrolling);
  });
  const Observer = instance.targetWindow?.ResizeObserver;
  if (!element || !Observer) return stop;
  const shown = new Observer(resync);
  shown.observe(element);
  return () => {
    stop?.();
    shown.disconnect();
  };
};
