import { useContext, useLayoutEffect, useRef } from "react";
import { measureElement, observeElementOffset, useVirtualizer } from "@tanstack/react-virtual";
import { PopupDocument } from "./popupDocument";

type Options = Parameters<typeof useVirtualizer<HTMLDivElement, Element>>[0];

export function useConsoleVirtualizer({ following, ...options }: Options & { following: () => boolean }) {
  const virtualizer = useVirtualizer({
    ...options,
    // A pending scroll can settle while the dock is hidden and reports scrollTop as zero.
    observeElementOffset(instance, notify) {
      return observeElementOffset(instance, (offset, scrolling) => {
        if (!offset && instance.scrollElement?.closest("[hidden]")) notify(instance.scrollOffset ?? 0, false);
        else notify(offset, scrolling);
      });
    },
    measureElement(element, entry, instance) {
      const size = measureElement(element, entry, instance);
      if (size) return size;
      // A zero-height measurement from the hidden dock can arrive after the row has moved.
      const index = instance.indexFromElement(element);
      return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index);
    },
  });

  // Moving the live panel resets scrollTop without replacing the element the virtualizer observes.
  const doc = useContext(PopupDocument) ?? document;
  const previous = useRef(doc);
  useLayoutEffect(() => {
    if (previous.current === doc) return;
    previous.current = doc;
    const el = virtualizer.scrollElement;
    if (!el) return;
    // Keep targeting the end as wrapped lines are measured at the new width.
    if (following()) virtualizer.scrollToEnd();
    else el.scrollTop = virtualizer.scrollOffset ?? 0;
  }, [doc, virtualizer, following]);

  return virtualizer;
}
