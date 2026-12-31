import { useEffect, useRef, useState } from "react";
import { mergeLinks, type OutputLink } from "./links";
import { resolveJvmLoggerLinks } from "./navigate";

/**
 * A console line's `links` and those of the logger classes in it. The classes are looked up when the
 * pointer enters the line's text, whose elements take the returned handlers.
 */
export function useLoggerLinks(text: string, links: OutputLink[], module?: string | null) {
  const [found, setFound] = useState<{ key: string; links: OutputLink[] }>();
  const hovered = useRef(false);
  const asked = useRef("");
  const key = `${module ?? ""}\0${text}`;
  const lookUp = () => {
    if (asked.current === key) return;
    asked.current = key;
    void resolveJvmLoggerLinks(text, module).then((classes) => {
      if (classes.length && asked.current === key) setFound({ key, links: classes });
    });
  };
  // The last line may still grow under the pointer.
  useEffect(() => {
    if (hovered.current) lookUp();
  });
  return {
    links:
      found?.key === key
        ? mergeLinks(
            links,
            found.links.filter((l) => !links.some((o) => l.start < o.end && o.start < l.end)),
          )
        : links,
    hover: {
      onMouseEnter: () => {
        hovered.current = true;
        lookUp();
      },
      onMouseLeave: () => {
        hovered.current = false;
      },
    },
  };
}
