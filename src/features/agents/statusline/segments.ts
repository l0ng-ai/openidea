import { AnsiStream, type Span } from "@/ui/ansi";

const limit = 200;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;

export function statusLineSegments(text: string): { segments: Span[]; plain: string } {
  const spans = new AnsiStream().parse(text);
  const plain = spans.map((span) => span.text).join("");
  if (plain.length <= limit) return { segments: spans, plain };

  // A style change can fall inside a single grapheme.
  let end = 0;
  let count = 0;
  for (const part of graphemes?.segment(plain) ?? plain) {
    if (count++ === limit) break;
    end += typeof part === "string" ? part.length : part.segment.length;
  }
  const segments: Span[] = [];
  let remaining = end;
  for (const span of spans) {
    if (remaining <= 0) break;
    segments.push(span.text.length <= remaining ? span : { ...span, text: span.text.slice(0, remaining) });
    remaining -= span.text.length;
  }
  return { segments, plain: plain.slice(0, end) };
}
