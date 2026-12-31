/**
 * IDEA's floating pager: the pager is drawn over the bottom of the grid beside it, and the grid
 * leaves room for it after its last row.
 */
import { useCallback, useState, type RefCallback } from "react";

/** The pager's distance from the grid's edge (`.pagerFloat`) plus the gap kept between it and a row. */
const CLEARANCE = 18;

/**
 * The ref of the element that holds the pager, and the `endRoom` of the grid beside it: measured,
 * because the pager wraps to two rows in a narrow grid. The wheel over the pager scrolls that
 * grid, which is what the pointer is over there.
 */
export function useFloatingPager(): [RefCallback<HTMLElement>, number] {
  const [height, setHeight] = useState(0);
  const ref = useCallback((holder: HTMLElement | null) => {
    if (!holder) return;
    const observer = new ResizeObserver(() => setHeight(holder.offsetHeight));
    observer.observe(holder);
    const onWheel = (event: WheelEvent) =>
      holder.parentElement?.querySelector('[role="grid"]')?.scrollBy(event.deltaX, event.deltaY);
    holder.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      observer.disconnect();
      holder.removeEventListener("wheel", onWheel);
      setHeight(0);
    };
  }, []);
  return [ref, height > 0 ? height + CLEARANCE : 0];
}
