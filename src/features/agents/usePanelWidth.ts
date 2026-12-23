import { useLayoutEffect, type RefObject } from "react";

/**
 * Marks a panel no wider than the Normal column, where every chat width looks the same. The column
 * is themeable, so it is read from the computed style.
 */
function syncWithinNormalWidth(el: HTMLElement, width: number) {
  if (width <= 0) return;
  const column = /^([\d.]+)px$/.exec(getComputedStyle(el).getPropertyValue("--agent-conversation-width").trim());
  el.toggleAttribute("data-within-normal-width", !!column && width <= Number(column[1]));
}

/** Keeps `data-within-normal-width` on `ref` while `active`, and reports its width to `onWidth` (a stable function). */
export function usePanelWidth(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onWidth?: (el: HTMLElement, width: number) => void,
) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    const sync = (width: number) => {
      onWidth?.(el, width);
      syncWithinNormalWidth(el, width);
    };
    sync(el.clientWidth);
    // A theme may change the Normal column without resizing the panel.
    const theme = new MutationObserver(() => syncWithinNormalWidth(el, el.clientWidth));
    theme.observe(el.ownerDocument.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-plugin-theme"],
    });
    if (typeof ResizeObserver === "undefined") return () => theme.disconnect();
    const ro = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentBoxSize?.[0]?.inlineSize ?? el.clientWidth;
      sync(width);
    });
    ro.observe(el);
    return () => {
      theme.disconnect();
      ro.disconnect();
    };
  }, [ref, active, onWidth]);
}
