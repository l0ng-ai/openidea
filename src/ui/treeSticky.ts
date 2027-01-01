/**
 * Pure computation of the sticky ancestor rows of a virtualized tree. One stack walks O(maxRows * depth) rows, and
 * `computeStickyRows` retries it once per dropped outermost depth, so a call touches O(maxRows * depth^2) rows, never
 * O(rows): small enough to run on every scroll frame. The empty-stack fallback reuses an already built stack, so it
 * adds no walk.
 */

/**
 * What the computation needs to know about a rendered row.
 */
export interface StickyRowInfo {
  /**
   * Unique key of the row within the rendered list.
   */
  key: string;
  /**
   * Nesting depth, 0 for roots.
   */
  depth: number;
  /**
   * Key of the parent row in the rendered list, `null` for roots.
   */
  parentKey: string | null;
  /**
   * Placeholder row shown while children load; never pinned.
   */
  loading?: boolean;
}

/**
 * Layout inputs of the computation. Rows have a uniform height.
 */
export interface StickyGeometry {
  /**
   * Height of every row in px.
   */
  rowHeight: number;
  /**
   * Padding above the first row inside the scroller, in px.
   */
  padY: number;
  /**
   * Current `scrollTop` of the scroller.
   */
  scrollOffset: number;
  /**
   * `clientHeight` of the scroller.
   */
  viewportHeight: number;
  /**
   * Maximum number of pinned rows.
   */
  maxRows: number;
}

/**
 * One pinned row.
 */
export interface StickyRow {
  /**
   * Index of the real row in the rendered list.
   */
  index: number;
  /**
   * Offset in px from the stack's top edge (slot * rowHeight, minus the push-up on the last row).
   */
  top: number;
}

/**
 * The pinned stack: its rows and its visible height.
 */
export interface StickyState {
  /**
   * Pinned rows, outermost first.
   */
  rows: readonly StickyRow[];
  /**
   * Visible height of the stack in px, including the push-up of the last row.
   */
  height: number;
}

/**
 * The stack never takes more than this share of the viewport height.
 */
export const STICKY_MAX_VIEWPORT_SHARE = 0.4;

/**
 * Shared empty state, so callers can compare by identity.
 */
export const NO_STICKY: StickyState = Object.freeze({ rows: Object.freeze([]) as readonly StickyRow[], height: 0 });

/**
 * The geometry of the rows and viewport, for any scroll offset.
 */
type Layout = Omit<StickyGeometry, "scrollOffset">;

/**
 * Most rows the stack may hold in `layout`: the configured cap, within the share of the viewport.
 */
function rowCap(layout: Layout): number {
  return Math.min(layout.maxRows, Math.floor((STICKY_MAX_VIEWPORT_SHARE * layout.viewportHeight) / layout.rowHeight));
}

/**
 * VS Code's `findStickyState` with slot 0 holding the ancestor of depth `startDepth`. Stops once more than `cap`
 * rows are found.
 */
function collectStack(
  rows: readonly StickyRowInfo[],
  indexOfKey: ReadonlyMap<string, number>,
  layout: Layout,
  scrollOffset: number,
  startDepth: number,
  cap: number,
): number[] {
  const { rowHeight, padY } = layout;
  const stack: number[] = [];
  while (stack.length <= cap) {
    const slot = stack.length;
    const slotTop = scrollOffset + slot * rowHeight;
    const probe = Math.floor((slotTop - padY) / rowHeight);
    if (probe < 0 || probe >= rows.length) {
      break;
    }
    const wantedDepth = startDepth + slot;
    let candidate = probe;
    let row = rows[candidate];
    while (row !== undefined && row.depth > wantedDepth) {
      const parentIndex = row.parentKey === null ? undefined : indexOfKey.get(row.parentKey);
      // A parent comes before its children; anything else (a duplicate key, a cycle) would never end the walk.
      if (parentIndex === undefined || parentIndex >= candidate) {
        return stack;
      }
      candidate = parentIndex;
      row = rows[candidate];
    }
    if (row === undefined || row.depth < wantedDepth || row.loading) {
      break;
    }
    const previous = slot > 0 ? rows[stack[slot - 1] ?? -1] : undefined;
    if (slot > 0 && (previous === undefined || row.parentKey !== previous.key)) {
      break;
    }
    const next = rows[candidate + 1];
    if (next === undefined || next.depth <= row.depth) {
      break;
    }
    if (padY + candidate * rowHeight >= slotTop) {
      break;
    }
    stack.push(candidate);
  }
  return stack;
}

/**
 * Computes the rows pinned at the top of the scroller for the given scroll offset.
 *
 * Builds the VS Code stack with slot j holding the ancestor of depth d + j and uses the smallest start depth d whose
 * stack fits the cap, which keeps the innermost rows. When that first fitting stack is empty but a shallower start
 * depth overflowed (slot 0 of depth d probes a shallower row, such as a collapsed sibling or the root itself), the
 * last overflowing stack is cut to its outermost `cap` rows instead: a prefix keeps slot j at depth d' + j, so the
 * slot invariant still holds, and the stack does not blink off while its outer ancestors are already scrolled away.
 *
 * @param rows Rendered rows in display order.
 * @param indexOfKey Index in `rows` by row key.
 * @param geometry Row height, padding, scroll offset, viewport height and row cap.
 */
export function computeStickyRows(
  rows: readonly StickyRowInfo[],
  indexOfKey: ReadonlyMap<string, number>,
  geometry: StickyGeometry,
): StickyState {
  const { rowHeight, padY, scrollOffset } = geometry;
  const cap = rowCap(geometry);
  if (cap < 1 || rows.length === 0 || scrollOffset <= padY) {
    return NO_STICKY;
  }
  // Dropping the outermost ancestor shrinks the stack by at least one, so the first fitting depth is the one that
  // keeps the most (innermost) rows while still obeying the slot invariant.
  let stack: number[] = [];
  let lastOverflowing: number[] | undefined;
  for (let startDepth = 0; ; startDepth++) {
    stack = collectStack(rows, indexOfKey, geometry, scrollOffset, startDepth, cap);
    if (stack.length <= cap) {
      break;
    }
    lastOverflowing = stack;
  }
  if (stack.length === 0 && lastOverflowing !== undefined) {
    stack = lastOverflowing.slice(0, cap);
  }
  if (stack.length === 0) {
    return NO_STICKY;
  }

  const count = stack.length;
  const last = stack[count - 1];
  const lastRow = last === undefined ? undefined : rows[last];
  if (last === undefined || lastRow === undefined) {
    return NO_STICKY;
  }
  const lastDepth = lastRow.depth;
  const bottom = scrollOffset + count * rowHeight;
  const firstCovered = Math.floor((scrollOffset + (count - 1) * rowHeight - padY) / rowHeight);
  const lastCovered = Math.min(rows.length - 1, Math.floor((bottom - 1 - padY) / rowHeight));
  let push = 0;
  for (let index = Math.max(firstCovered, last + 1); index <= lastCovered; index++) {
    const rowTop = padY + index * rowHeight;
    if ((rows[index]?.depth ?? Infinity) <= lastDepth && rowTop < bottom) {
      push = Math.min(rowHeight, bottom - rowTop);
      break;
    }
  }

  return {
    rows: stack.map((index, slot) => ({
      index,
      top: slot * rowHeight - (slot === count - 1 ? push : 0),
    })),
    height: count * rowHeight - push,
  };
}

/**
 * Scroll offset to use when the sticky row in `slot` is clicked, so the real row lands under the pointer when that is
 * possible without ancestors covering it again.
 *
 * @param rows Rendered rows in display order.
 * @param indexOfKey Index in `rows` by row key.
 * @param geometry Layout without scroll offset.
 * @param index Index in `rows` of the clicked row.
 * @param slot Slot the clicked row occupies in the stack.
 */
export function stickyScrollTarget(
  rows: readonly StickyRowInfo[],
  indexOfKey: ReadonlyMap<string, number>,
  geometry: Layout,
  index: number,
  slot: number,
): number {
  const cap = rowCap(geometry);
  const rowTop = geometry.padY + index * geometry.rowHeight;
  for (let slotCount = slot; slotCount <= cap; slotCount++) {
    const target = Math.max(0, rowTop - slotCount * geometry.rowHeight);
    const state = computeStickyRows(rows, indexOfKey, { ...geometry, scrollOffset: target });
    if (state.height <= rowTop - target && !state.rows.some((row) => row.index === index)) {
      return target;
    }
  }
  return Math.max(0, rowTop - cap * geometry.rowHeight);
}

/**
 * Offset that brings row `index` clear of the stack when the stack would cover it at `geometry.scrollOffset`, the
 * offset a scroll into view would land at; `undefined` when the row is clear there. The stack's height depends on the
 * offset, so a scroll that only subtracts the current height can land under a different stack: this target is one the
 * stack leaves the row clear at.
 *
 * @param rows Rendered rows in display order.
 * @param indexOfKey Index in `rows` by row key.
 * @param geometry Layout and the offset to check.
 * @param index Index in `rows` of the row to show.
 */
export function uncoveredScrollTarget(
  rows: readonly StickyRowInfo[],
  indexOfKey: ReadonlyMap<string, number>,
  geometry: StickyGeometry,
  index: number,
): number | undefined {
  const { scrollOffset, ...layout } = geometry;
  const state = computeStickyRows(rows, indexOfKey, geometry);
  if (layout.padY + index * layout.rowHeight >= scrollOffset + state.height) {
    return undefined;
  }
  return stickyScrollTarget(rows, indexOfKey, layout, index, 0);
}

/**
 * Whether two states pin the same rows at the same offsets.
 */
export function sameStickyState(a: StickyState, b: StickyState): boolean {
  if (a === b) {
    return true;
  }
  if (a.height !== b.height || a.rows.length !== b.rows.length) {
    return false;
  }
  return a.rows.every((row, position) => row.index === b.rows[position]?.index && row.top === b.rows[position]?.top);
}
