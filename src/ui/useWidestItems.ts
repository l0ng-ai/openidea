import { useLayoutEffect, useState, type RefObject } from "react";

/** Width of `text` in the probe's font, or in another weight of it. */
export type TextWidth = (text: string, fontWeight?: number) => number;

const NONE: readonly never[] = [];

/**
 * The items that may be the widest of a list too long to lay out whole, for a hidden sizer: `pick` ranks
 * them by glyph width, again whenever the font of `probe` changes. Pass `null` to lay out every item instead.
 */
export function useWidestItems<T>(
  probe: RefObject<HTMLElement | null>,
  items: readonly T[] | null,
  pick: (items: readonly T[], textWidth: TextWidth) => readonly T[],
): readonly T[] {
  const [widest, setWidest] = useState<readonly T[]>(NONE);
  useLayoutEffect(() => {
    const element = probe.current;
    if (!items || !element) return;
    const canvas = element.ownerDocument.createElement("canvas").getContext("2d");
    const measure = () => {
      const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(element);
      const textWidth: TextWidth = (text, weight) => {
        canvas!.font = `${fontStyle} ${weight ?? fontWeight} ${fontSize} ${fontFamily}`;
        return canvas!.measureText(text).width;
      };
      const next = canvas ? pick(items, textWidth) : items;
      setWidest((previous) =>
        previous.length === next.length && previous.every((item, i) => item === next[i]) ? previous : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const fonts = element.ownerDocument.fonts;
    fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
    };
  }, [probe, items, pick]);
  return items ? widest : NONE;
}
