import { useLayoutEffect, type RefObject } from "react";

/** The Normal column in px, or 0 when unknown. A theme may set it in any CSS unit; those are measured. */
function normalColumnWidth(el: HTMLElement): number {
  const value = getComputedStyle(el).getPropertyValue("--agent-conversation-width").trim();
  const px = /^([\d.]+)px$/.exec(value);
  if (px || !value) return Number(px?.[1] ?? 0);
  const probe = el.ownerDocument.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;width:var(--agent-conversation-width)";
  el.append(probe);
  const { width } = probe.getBoundingClientRect();
  probe.remove();
  return width;
}

/**
 * Marks a panel no wider than the Normal column, where every chat width looks the same. The column
 * is themeable, so it is read from the computed style.
 */
function syncWithinNormalWidth(el: HTMLElement, width: number) {
  if (width <= 0) return;
  el.toggleAttribute("data-within-normal-width", width <= normalColumnWidth(el));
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
