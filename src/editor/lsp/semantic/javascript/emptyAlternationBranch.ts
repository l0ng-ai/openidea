/**
 * IntelliJ's RegExpEmptyAlternationBranch inspection and quick fix for regular expression literals:
 * the empty branch of `/(alpha||bravo)/` is reported on the `|` in front of it as "Empty branch in
 * alternation", with the quick fix "Remove empty branch". As there, a single empty branch at the
 * start or the end of an alternation is left alone: `/(|k|m)b/` is a way to write an optional part.
 */
import { tx } from "@/platform/i18n";
import {
  REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION,
  REGEXP_EMPTY_ALTERNATION_BRANCH_PRODUCER,
} from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** The `(` of a group with what tells its kind, up to its first branch. */
const GROUP = /\((?:\?(?:<?[=!]|[ims]*(?:-[ims]*)?:|<[^>]+>)|(?!\?))/y;

interface EmptyBranch extends RegExpProblem {
  /** Whether nothing is left of the expression without the `|`. */
  whole: boolean;
}

/** The `|` in front of each empty branch of `source` (a literal's text between its slashes) that is out of place. */
export function emptyAlternationBranches(source: string, flags = ""): EmptyBranch[] {
  if (!source.includes("|")) return [];
  const out: EmptyBranch[] = [];
  /** Where the expression and each open group start. */
  const starts = [0];
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "\\") i += 2;
    else if (char === "[") {
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
    } else if (char === "(") {
      GROUP.lastIndex = i;
      if (!GROUP.test(source)) return [];
      i = GROUP.lastIndex;
      starts.push(i);
    } else {
      if (char === ")" && starts.length === 1) return [];
      if (char === ")") starts.pop();
      i++;
      if (char !== "|") continue;
      const next = source[i];
      const isLast = next === undefined || next === ")";
      // The last branch may be empty when the first one isn't.
      if (next === "|" || (isLast && source[starts.at(-1)!] === "|"))
        out.push({ from: i - 1, to: i, whole: source === "|" });
    }
  }
  return starts.length === 1 ? out : [];
}

const inspection = regExpInspection({
  inspection: REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION,
  producer: REGEXP_EMPTY_ALTERNATION_BRANCH_PRODUCER,
  find: emptyAlternationBranches,
  message: () => tx("Empty branch in alternation"),
  fix: {
    id: "javascript.removeEmptyBranch",
    label: () => tx("Remove empty branch"),
    removed: ({ from, to }) => ({ from, to }),
    // `//` would start a comment.
    inserted: ({ whole }) => (whole ? "(?:)" : ""),
  },
});

export const emptyAlternationBranchFixes = inspection.fixes;
export const emptyAlternationBranchIntentions = inspection.intentions;
export const emptyAlternationBranchExtension = inspection.extension;
