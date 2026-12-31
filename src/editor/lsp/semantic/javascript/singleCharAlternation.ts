/**
 * IntelliJ's RegExpSingleCharAlternation inspection and quick fix for regular expression literals:
 * `a|b|c` is reported as "Single character alternation in RegExp", with the quick fix "Replace
 * with '[abc]'". As there, `\d`, `\s` and `\w` count as single characters, and the fix drops the
 * parentheses of a group that only holds the alternation together: `(?:a|b)+` becomes `[ab]+`.
 */
import { tx } from "@/platform/i18n";
import {
  REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION,
  REGEXP_SINGLE_CHAR_ALTERNATION_PRODUCER,
} from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** The `(` of a group with what tells its kind, up to its first branch. */
const GROUP = /\((?:\?(?:[=!]|<[=!]|[ims]*(?:-[ims]*)?:|<[^>]+>))?/y;
/** Escapes that mean the same in a class. Not `\b`, `\0` (a digit may come to follow it) and back references. */
const ESCAPE = String.raw`\\(?:[dDsSwWtnvfr]|c[a-zA-Z]|x[\da-fA-F]{2}|u(?![dD][89a-fA-F])[\da-fA-F]{4}|[^\p{L}\p{N}_\p{Cs}\u{10000}-\u{10ffff}])`;
/** Without the `u` or `v` flag `\u{61}` is no escape, and an emoji is two characters. */
const LEGACY_CHAR = String.raw`[^\\^$.*+?()[|\u{10000}-\u{10ffff}\p{Cs}]`;
const UNICODE_CHAR = String.raw`[^\\^$.*+?()[|\p{Cs}]|\\u\{[\da-fA-F]+\}`;

const alternationOf = (atom: string) => new RegExp(String.raw`(?:${atom})(?:\|(?:${atom}))+`, "uy");
const LEGACY_ALTERNATION = alternationOf(`${LEGACY_CHAR}|${ESCAPE}`);
const UNICODE_ALTERNATION = alternationOf(`${UNICODE_CHAR}|${ESCAPE}`);

interface SingleCharAlternation extends RegExpProblem {
  /** The class that matches the same. */
  replacement: string;
  /** Whether a `(?:…)` around the alternation has nothing left to group. */
  grouped: boolean;
}

/** The class for the characters of `alternation`, or null when they are all the same. */
function classOf(alternation: string, sets: boolean): string | null {
  const out = new Set<string>();
  for (const [atom] of alternation.matchAll(/\\\||[^|]+/g)) {
    let char = atom;
    // These need no backslash in a class; with the `v` flag some still do.
    if ((sets ? /^\\[.*+?$^]$/ : /^\\[.*+?$^(){}|]$/).test(atom)) char = atom[1]!;
    const first = out.size === 0;
    if (char === "]" || (char === "^" && first) || (char === "-" && (sets || !first))) char = `\\${char}`;
    out.add(char);
  }
  return out.size > 1 ? `[${[...out].join("")}]` : null;
}

/** The alternations of `source` (a literal's text between its slashes) whose branches are all single characters. */
export function singleCharAlternations(source: string, flags = ""): SingleCharAlternation[] {
  const out: SingleCharAlternation[] = [];
  const alternation = /[uv]/.test(flags) ? UNICODE_ALTERNATION : LEGACY_ALTERNATION;
  const check = (from: number, end: string | undefined, grouped = false) => {
    alternation.lastIndex = from;
    const text = alternation.exec(source)?.[0];
    if (!text || source[from + text.length] !== end) return;
    const replacement = classOf(text, flags.includes("v"));
    if (replacement) out.push({ from, to: from + text.length, replacement, grouped });
  };
  check(0, undefined);
  for (let i = 0; i < source.length;) {
    if (source[i] === "[") {
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
    } else if (source[i] === "(") {
      GROUP.lastIndex = i;
      const [open] = GROUP.exec(source)!;
      i += open.length;
      check(i, ")", open === "(?:");
    } else i += source[i] === "\\" ? 2 : 1;
  }
  return out;
}

const inspection = regExpInspection({
  inspection: REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION,
  producer: REGEXP_SINGLE_CHAR_ALTERNATION_PRODUCER,
  find: singleCharAlternations,
  message: () => tx("Single character alternation in RegExp"),
  fix: {
    id: "javascript.replaceSingleCharAlternation",
    label: (_text, { replacement }) => tx`Replace with '${replacement}'`,
    removed: ({ from, to, grouped }) => (grouped ? { from: from - "(?:".length, to: to + 1 } : { from, to }),
    inserted: ({ replacement }) => replacement,
  },
});

export const singleCharAlternationFixes = inspection.fixes;
export const singleCharAlternationIntentions = inspection.intentions;
export const singleCharAlternationExtension = inspection.extension;
