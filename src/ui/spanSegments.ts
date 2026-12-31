/** Splits a console line's styled spans at link, find-match and mark boundaries for rendering. */
import { sameStyle, type Span, type SpanStyle } from "./ansi";

/** A find match on one line, in UTF-16 offsets. */
export interface SpanMark {
  start: number;
  end: number;
  current?: boolean;
}

export interface SpanSegment<L extends { start: number; end: number }> {
  text: string;
  style: SpanStyle;
  link?: L;
  mark?: boolean;
  current?: boolean;
}

export function segmentSpans<L extends { start: number; end: number }>(
  spans: readonly Span[],
  links: readonly L[],
  marks: readonly SpanMark[] = [],
): SpanSegment<L>[] {
  const out: SpanSegment<L>[] = [];
  let pos = 0;
  let li = 0;
  let mi = 0;
  for (const span of spans) {
    const { text, ...style } = span;
    let offset = 0;
    while (offset < text.length) {
      const abs = pos + offset;
      while (li < links.length && links[li]!.end <= abs) li++;
      while (mi < marks.length && marks[mi]!.end <= abs) mi++;
      const link = links[li];
      const mark = marks[mi];
      let take = text.length - offset;
      let currentLink: L | undefined;
      let currentMark: SpanMark | undefined;
      if (link && link.start <= abs) {
        currentLink = link;
        take = Math.min(take, link.end - abs);
      } else if (link) {
        take = Math.min(take, link.start - abs);
      }
      if (mark && mark.start <= abs) {
        currentMark = mark;
        take = Math.min(take, mark.end - abs);
      } else if (mark) {
        take = Math.min(take, mark.start - abs);
      }
      const piece = text.slice(offset, offset + take);
      const prev = out[out.length - 1];
      const current = !!currentMark?.current;
      if (
        prev &&
        prev.link === currentLink &&
        !!prev.mark === !!currentMark &&
        !!prev.current === current &&
        sameStyle(prev.style, style)
      ) {
        prev.text += piece;
      } else {
        out.push({
          text: piece,
          style,
          link: currentLink,
          ...(currentMark ? { mark: true, current } : {}),
        });
      }
      offset += take;
    }
    pos += text.length;
  }
  return out;
}
