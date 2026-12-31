/**
 * Identifier case styles. `cycleIdentifierCase` walks through them in this
 * order, starting after the style a name is written in.
 */
export const identifierCases = ["snake", "screaming", "kebab", "camel", "pascal"] as const;
export type IdentifierCase = (typeof identifierCases)[number];

const WORD = /[\p{L}\p{N}]/u;
/** A combining mark (a decomposed accent, a vowel sign) belongs to the letter before it. */
const SEPARATOR = /[^\p{L}\p{M}\p{N}]/u;
const LOWER = /\p{Ll}/u;
const UPPER = /\p{Lu}/u;
const DIGIT = /\p{N}/u;

/**
 * The words of a name or a selected phrase: split at `_`, `-`, spaces and the
 * like, before an upper-case letter that follows a lower-case one or a digit,
 * and where an acronym ends (`HTTPServer`).
 */
export function identifierWords(text: string): string[] {
  const out: string[] = [];
  let word: string[] = [];
  // Characters with their marks; a mark after `_` or `-` starts the next word.
  const chars = text.match(/[_-]|[\s\S]\p{M}*/gu) ?? [];
  for (const [i, c] of chars.entries()) {
    if (SEPARATOR.test(c)) {
      if (word.length) out.push(word.join(""));
      word = [];
      continue;
    }
    const prev = word.at(-1) ?? "";
    const next = chars[i + 1];
    if (UPPER.test(c) && (LOWER.test(prev) || DIGIT.test(prev) || (UPPER.test(prev) && !!next && LOWER.test(next)))) {
      out.push(word.join(""));
      word = [];
    }
    word.push(c);
  }
  if (word.length) out.push(word.join(""));
  return out;
}

/** `text` between its first and last word character; null when it has none. */
export function wordSpan(text: string): { from: number; to: number } | null {
  const from = text.search(WORD);
  if (from < 0) return null;
  const last = /[\p{L}\p{N}]\p{M}*(?![\s\S]*[\p{L}\p{N}])/u.exec(text)!;
  return { from, to: last.index + last[0].length };
}

/** The style `text` is written in; null when it has no letter with a case. */
export function identifierCase(text: string): IdentifierCase | null {
  if (text === text.toLowerCase() && text === text.toUpperCase()) return null;
  const span = wordSpan(text);
  if (!span) return null;
  const inner = text.slice(span.from, span.to);
  if (inner.includes("_")) return inner === inner.toUpperCase() ? "screaming" : "snake";
  if (SEPARATOR.test(inner)) return "kebab";
  return UPPER.test(Array.from(inner)[0]!) ? "pascal" : "camel";
}

/** `text` written in `style`. */
export function toIdentifierCase(text: string, style: IdentifierCase): string {
  const lower = (c: string) => c.toLowerCase();
  const upper = (c: string) => c.toUpperCase();
  const words = identifierWords(text).map((w) => Array.from(w));
  const every = (c: (ch: string) => string) => words.map((cs) => cs.map(c).join(""));
  /** The words with their acronyms (`parseHTTP`); a name without a lower-case letter (`MAX_VALUE`) has none. */
  const spelled = () => (LOWER.test(text) ? words : words.map((cs) => Array.from(cs.join("").toLowerCase())));
  /** The first letter in the case of `c`, the rest as written. */
  const lead = (cs: string[], c: (ch: string) => string) => (cs.length ? c(cs[0]!) + cs.slice(1).join("") : "");
  switch (style) {
    case "snake":
      return every(lower).join("_");
    case "screaming":
      return every(upper).join("_");
    case "kebab":
      return every(lower).join("-");
    case "camel":
      // The first word is all lower case (`xmlHttpRequest`).
      return spelled()
        .map((cs, i) => (i ? lead(cs, upper) : cs.join("").toLowerCase()))
        .join("");
    case "pascal":
      return spelled()
        .map((cs) => lead(cs, upper))
        .join("");
  }
}

/**
 * The next style of the cycle for `text`, skipping the styles that write it the
 * same way and those `enabled` turns off (Settings › Editor › General › Smart
 * Keys); null when none writes it differently.
 */
export function nextIdentifierCase(
  text: string,
  enabled: Readonly<Partial<Record<IdentifierCase, boolean>>> = {},
): IdentifierCase | null {
  const current = identifierCase(text);
  if (!current) return null;
  // One word has three spellings, not five: name → Name → NAME.
  const single = identifierWords(text).length === 1 && !SEPARATOR.test(text);
  const all: readonly IdentifierCase[] = single ? ["camel", "pascal", "screaming", "snake"] : identifierCases;
  // The style the name is written in stays the starting point even when it is turned off.
  const order = all.filter((style) => style === current || enabled[style] !== false);
  const start = Math.max(0, order.indexOf(current));
  for (let step = 1; step <= order.length; step++) {
    const next = order[(start + step) % order.length]!;
    if (toIdentifierCase(text, next) !== text) return next;
  }
  return null;
}

/** `text` in the next style of the cycle; null when none writes it differently. */
export function cycleIdentifierCase(
  text: string,
  enabled: Readonly<Partial<Record<IdentifierCase, boolean>>> = {},
): string | null {
  const next = nextIdentifierCase(text, enabled);
  return next && toIdentifierCase(text, next);
}
