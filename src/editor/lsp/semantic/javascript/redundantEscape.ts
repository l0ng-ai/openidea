/**
 * IntelliJ's RegExpRedundantEscape inspection and quick fix for regular expression literals: the
 * escapes of `/\-\;[\.]/` are reported as "Redundant character escape", with the quick fix "Remove
 * redundant escape". Escaped braces and square brackets are left alone, being easier to read.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_REDUNDANT_ESCAPE_INSPECTION, REGEXP_REDUNDANT_ESCAPE_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** Characters that never need a backslash outside the `u` and `v` flags, which only allow it where it can matter. */
const PLAIN = " !\"#%&',-:;<=>@_`~";
/** Characters that mean something outside a class only. Not `[`, `^` and `-`, which can mean something in one. */
const PLAIN_IN_CLASS = ".$*+?()|";
/** The same with the `v` flag, where most punctuation can be escaped in a class. */
const PLAIN_IN_V_CLASS = ".$*+?!#%&,:;<=>@`~";

/** Whether the escape at `at` in a class can go. */
function isRedundantInClass(source: string, at: number, flags: string): boolean {
  const char = source[at + 1]!;
  if (flags.includes("v")) {
    // Doubled punctuation such as `&&` is reserved.
    const next = source[at + 2] === "\\" ? source[at + 3] : source[at + 2];
    return PLAIN_IN_V_CLASS.includes(char) && source[at - 1] !== char && next !== char;
  }
  if (PLAIN_IN_CLASS.includes(char)) return true;
  // `[\c_]` is a control character.
  return !flags.includes("u") && char !== "-" && PLAIN.includes(char) && !source.endsWith("\\c", at);
}

/** Whether the escape at `at` outside a class can go. */
function isRedundantOutsideClass(source: string, at: number, flags: string): boolean {
  if (/[uv]/.test(flags) || !PLAIN.includes(source[at + 1]!)) return false;
  // `a{2\,3}` is not a quantifier.
  return source[at + 1] !== "," || !/^\d*\}/.test(source.slice(at + 2)) || !/\{\d+$/.test(source.slice(0, at));
}

/** The escapes in `source` (a literal's text between its slashes) that change nothing. */
export function redundantEscapes(source: string, flags = ""): RegExpProblem[] {
  const out: RegExpProblem[] = [];
  let end = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "[" && i >= end) {
      end = classEnd(source, i, flags.includes("v"));
      if (end < 0) return [];
    }
    if (source[i] !== "\\" || i + 1 === source.length) continue;
    const isRedundant = i < end ? isRedundantInClass : isRedundantOutsideClass;
    if (isRedundant(source, i, flags)) out.push({ from: i, to: i + 2 });
    i++;
  }
  return out;
}

const inspection = regExpInspection({
  inspection: REGEXP_REDUNDANT_ESCAPE_INSPECTION,
  producer: REGEXP_REDUNDANT_ESCAPE_PRODUCER,
  find: redundantEscapes,
  message: (text) => tx`Redundant character escape '${text}' in RegExp`,
  fix: {
    id: "javascript.removeRedundantEscape",
    label: () => tx("Remove redundant escape"),
    removed: ({ from }) => ({ from, to: from + 1 }),
  },
});

export const redundantEscapeFixes = inspection.fixes;
export const redundantEscapeIntentions = inspection.intentions;
export const redundantEscapeExtension = inspection.extension;
