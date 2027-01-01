/**
 * The whole character at UTF-16 offset `i` of `text`: both halves of a surrogate pair give the pair, so a
 * scan that steps one unit at a time classifies them like the letter or digit they encode. "" outside the text.
 */
export function charAround(text: string, i: number): string {
  if (i < 0 || i >= text.length) return "";
  const low = text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  const start = low && i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff ? i - 1 : i;
  return String.fromCodePoint(text.codePointAt(start)!);
}

/** Java identifier characters, which IDEA's Find Word at Caret and Find Usages in File read as the word. */
export const IDENTIFIER_CHAR = /[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Sc}]/u;

/** The run of identifier characters at or around `offset` in `text`, or null when there is none. */
export function identifierAround(text: string, offset: number): { from: number; to: number } | null {
  let from = offset;
  let to = offset;
  while (from > 0 && IDENTIFIER_CHAR.test(charAround(text, from - 1))) from--;
  while (to < text.length && IDENTIFIER_CHAR.test(charAround(text, to))) to++;
  return from < to ? { from, to } : null;
}
