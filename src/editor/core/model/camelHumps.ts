import { charAround } from "@/platform/codePoints";

/**
 * CamelHumps word boundaries (IDEA "Use CamelHumps words"): `parseHTMLDocument`
 * stops at parse|HTML|Document, `snake_case_name` at snake_|case_|name,
 * digits form their own humps, punctuation runs and whitespace are skipped like
 * IDEA's word movement.
 */
type Kind = "upper" | "lower" | "digit" | "under" | "space" | "punct";

const MARK = /\p{M}/u;

/** The kind of the character at `i`; a combining mark has the kind of the character it is on, on a space it is punctuation. */
function kindOf(text: string, i: number): Kind | null {
  let ch = charAround(text, i);
  const mark = MARK.test(ch);
  while (i > 0 && MARK.test(ch)) ch = charAround(text, --i);
  if (!ch) return null;
  if (ch === "_" || ch === "$") return "under";
  if (/\s/.test(ch)) return mark ? "punct" : "space";
  if (/\p{Lu}/u.test(ch)) return "upper";
  if (/[\p{Ll}\p{Lo}\p{Lm}\p{Lt}]/u.test(ch)) return "lower";
  if (/\p{N}/u.test(ch)) return "digit";
  return "punct";
}

const wordy = (k: Kind | null) => k === "upper" || k === "lower" || k === "digit";

/** Whether there is a hump boundary between `text[i-1]` and `text[i]`. */
export function isHumpBoundary(text: string, i: number): boolean {
  if (i <= 0 || i >= text.length) return true;
  const here = charAround(text, i);
  if (!text.startsWith(here, i)) return false; // between the halves of a surrogate pair
  const a = kindOf(text, i - 1);
  const b = kindOf(text, i);
  if (a !== b) {
    if (a === "upper" && b === "lower") return false;
    if (a === "under" && wordy(b)) return true;
    if (wordy(a) && b === "under") return false; // `snake_` keeps its underscore
    return true;
  }
  // HTMLParser: boundary before the last capital that starts a lowercase hump.
  if (a !== "upper" || MARK.test(here)) return false;
  let next = i + here.length;
  while (MARK.test(charAround(text, next))) next++;
  return kindOf(text, next) === "lower";
}

/** The edges of a word a move by word stops at. */
export interface WordEdges {
  start: boolean;
  end: boolean;
}

/** Next caret stop to the right of `pos` within a line: by default the end of the next hump, macOS style. */
export function humpRight(text: string, pos: number, stops: WordEdges = { start: false, end: true }): number {
  let i = pos + 1;
  while (i < text.length && !isHumpStop(text, i, stops)) i++;
  return Math.min(i, text.length);
}

/** Next caret stop to the left of `pos` within a line: by default the start of the previous hump. */
export function humpLeft(text: string, pos: number, stops: WordEdges = { start: true, end: false }): number {
  let i = pos - 1;
  while (i > 0 && !isHumpStop(text, i, stops)) i--;
  return Math.max(i, 0);
}

function isHumpStop(text: string, i: number, { start, end }: WordEdges): boolean {
  if (!isHumpBoundary(text, i)) return false;
  return (start && kindOf(text, i) !== "space") || (end && kindOf(text, i - 1) !== "space");
}

/**
 * Word start to the left of `pos` within a line without CamelHumps: the
 * whitespace before `pos`, then a run of word characters or of punctuation.
 */
export function wordStartLeft(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && kindOf(text, i - 1) === "space") i--;
  if (i <= 0) return 0;
  const punct = kindOf(text, i - 1) === "punct";
  while (i > 0 && kindOf(text, i - 1) !== "space" && (kindOf(text, i - 1) === "punct") === punct) i--;
  return i;
}

/** Word end to the right of `pos` without CamelHumps: the whitespace after `pos`, then a run of word characters or of punctuation. */
export function wordEndRight(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && kindOf(text, i) === "space") i++;
  if (i >= text.length) return text.length;
  const punct = kindOf(text, i) === "punct";
  while (i < text.length && kindOf(text, i) !== "space" && (kindOf(text, i) === "punct") === punct) i++;
  return i;
}
