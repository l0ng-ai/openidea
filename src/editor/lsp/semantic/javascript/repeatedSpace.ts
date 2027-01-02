/**
 * IntelliJ's RegExpRepeatedSpace inspection and quick fix for regular expression literals: the
 * spaces of `/a   b/` are reported as "3 consecutive spaces in RegExp", with the quick fix "Replace
 * with ' {3}'". As there, an escaped space counts too, and spaces in a character class do not.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_REPEATED_SPACE_INSPECTION, REGEXP_REPEATED_SPACE_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** Two spaces or more, without a last one that has a quantifier of its own. */
const SPACES = /(?:\\? ){2,}(?![*+?]|\{\d+(?:,\d*)?\})/y;

interface RepeatedSpace extends RegExpProblem {
  count: number;
}

/** The runs of spaces in `source` (a literal's text between its slashes). */
export function repeatedSpaces(source: string, flags = ""): RepeatedSpace[] {
  const out: RepeatedSpace[] = [];
  for (let i = 0; i < source.length;) {
    if (source[i] === "[") {
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
      continue;
    }
    SPACES.lastIndex = i;
    const text = SPACES.exec(source)?.[0];
    if (text) {
      out.push({ from: i, to: i + text.length, count: text.replaceAll("\\", "").length });
      i += text.length;
    } else i += source[i] === "\\" ? 2 : 1;
  }
  return out;
}

const replacement = ({ count }: RepeatedSpace) => ` {${count}}`;

const inspection = regExpInspection({
  inspection: REGEXP_REPEATED_SPACE_INSPECTION,
  producer: REGEXP_REPEATED_SPACE_PRODUCER,
  find: repeatedSpaces,
  message: (_text, { count }) => tx`${count} consecutive spaces in RegExp`,
  fix: {
    id: "javascript.replaceRepeatedSpace",
    label: (_text, found) => tx`Replace with '${replacement(found)}'`,
    removed: (found) => found,
    inserted: replacement,
  },
});

export const repeatedSpaceFixes = inspection.fixes;
export const repeatedSpaceIntentions = inspection.intentions;
export const repeatedSpaceExtension = inspection.extension;
