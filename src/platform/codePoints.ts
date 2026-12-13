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
