/**
 * IntelliJ's RegExpOctalEscape inspection and quick fix for regular expression literals: the octal
 * escape of `/\033\[/` is easily confused with a back reference, and the quick fix "Replace with
 * '\x1b'" writes it in hexadecimal. As there, it has no highlighting by default. `\0` on its own is
 * the usual way to write a null character and is left alone.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_OCTAL_ESCAPE_INSPECTION, REGEXP_OCTAL_ESCAPE_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** Up to `\377`; what follows is a character of its own. */
const OCTAL = /\\(?!0(?!\d))([0-3][0-7]{0,2}|[4-7][0-7]?)/y;
const CAPTURING_GROUP = /\((?!\?)|\(\?<(?![=!])/y;
const NUMBER = /\d+/y;

interface OctalEscape extends RegExpProblem {
  code: number;
}

/** The octal escapes in `source` (a literal's text between its slashes). */
export function octalEscapes(source: string, flags = ""): OctalEscape[] {
  // With these flags an octal escape is a syntax error.
  if (/[uv]/.test(flags) || !/\\\d/.test(source)) return [];
  const out: (OctalEscape & { inClass: boolean })[] = [];
  let groups = 0;
  let end = 0;
  for (let i = 0; i < source.length;) {
    if (source[i] === "[" && i >= end) {
      end = classEnd(source, i, false);
      if (end < 0) return [];
    }
    const inClass = i < end;
    OCTAL.lastIndex = CAPTURING_GROUP.lastIndex = i;
    const octal = OCTAL.exec(source);
    if (octal) {
      const to = OCTAL.lastIndex;
      out.push({ from: i, to, code: parseInt(octal[1]!, 8), inClass });
      i = to;
      continue;
    }
    if (!inClass && CAPTURING_GROUP.test(source)) groups++;
    i += source[i] === "\\" ? 2 : 1;
  }
  return out.flatMap(({ inClass, ...found }) => {
    NUMBER.lastIndex = found.from + 1;
    const digits = NUMBER.exec(source)![0];
    // Outside a class, the number of a group anywhere in the expression makes it a back reference.
    const isReference = !inClass && !digits.startsWith("0") && Number(digits) <= groups;
    return isReference ? [] : [found];
  });
}

const replacement = ({ code }: OctalEscape) => `\\x${code.toString(16).padStart(2, "0")}`;

const inspection = regExpInspection({
  inspection: REGEXP_OCTAL_ESCAPE_INSPECTION,
  producer: REGEXP_OCTAL_ESCAPE_PRODUCER,
  find: octalEscapes,
  message: (text) => tx`Octal escape '${text}' in RegExp`,
  fix: {
    id: "javascript.replaceOctalEscape",
    label: (_text, found) => tx`Replace with '${replacement(found)}'`,
    removed: (found) => found,
    inserted: replacement,
  },
});

export const octalEscapeFixes = inspection.fixes;
export const octalEscapeIntentions = inspection.intentions;
export const octalEscapeExtension = inspection.extension;
