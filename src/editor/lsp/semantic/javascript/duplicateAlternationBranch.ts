/**
 * IntelliJ's RegExpDuplicateAlternationBranch inspection and quick fix for regular expression
 * literals: in `/alpha|bravo|alpha/` the second `alpha` is reported as "Duplicate branch in
 * alternation", with the quick fix "Remove duplicate branch".
 *
 * Only a repeated branch is reported, not the first one: removing the first could change which
 * branch wins (`a|ab|a`). A branch with a capturing group is left alone, since removing it would
 * renumber the groups after it.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_DUPLICATE_BRANCH_INSPECTION, REGEXP_DUPLICATE_BRANCH_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** What follows the `(` of a group that doesn't capture, up to its first branch. */
const GROUP_PREFIX = /\?(?:[=!]|<[=!]|[ims]*(?:-[ims]*)?:)/y;
const GROUP_NAME = /\?<[^>=!][^>]*>/y;

interface Alternation {
  /** The texts of the branches so far. */
  seen: Set<string>;
  /** Where the current branch starts. */
  from: number;
  /** Whether a capturing group is in the current branch, and in any branch. */
  branchCaptures: boolean;
  captures: boolean;
}

/** The branches of `source` (a literal's text between its slashes) that repeat an earlier one of their alternation. */
export function duplicateBranches(source: string, flags = ""): RegExpProblem[] {
  if (!source.includes("|")) return [];
  const out: RegExpProblem[] = [];
  const open: Alternation[] = [];
  const alternation = (from: number): Alternation => ({
    seen: new Set(),
    from,
    branchCaptures: false,
    captures: false,
  });
  let current = alternation(0);
  const endBranch = (to: number) => {
    const text = source.slice(current.from, to);
    // An empty branch makes the alternation optional; IDEA doesn't compare those either.
    if (text && !current.branchCaptures && current.seen.has(text)) out.push({ from: current.from, to });
    current.seen.add(text);
  };
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "\\") i += 2;
    else if (char === "[") {
      // Classes nest with the `v` flag only.
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
    } else if (char === "(") {
      i++;
      let captures = source[i] !== "?";
      if (!captures) {
        GROUP_PREFIX.lastIndex = GROUP_NAME.lastIndex = i;
        captures = GROUP_NAME.test(source);
        if (!captures && !GROUP_PREFIX.test(source)) return [];
        i = captures ? GROUP_NAME.lastIndex : GROUP_PREFIX.lastIndex;
      }
      if (captures) current.branchCaptures = current.captures = true;
      open.push(current);
      current = alternation(i);
    } else if (char === ")") {
      endBranch(i);
      const outer = open.pop();
      if (!outer) return [];
      // A capturing group inside this one belongs to the outer branch as well.
      if (current.captures) outer.branchCaptures = outer.captures = true;
      current = outer;
      i++;
    } else if (char === "|") {
      endBranch(i);
      current.from = ++i;
      current.branchCaptures = false;
    } else i++;
  }
  if (open.length) return [];
  endBranch(source.length);
  return out.sort((a, b) => a.from - b.from);
}

const inspection = regExpInspection({
  inspection: REGEXP_DUPLICATE_BRANCH_INSPECTION,
  producer: REGEXP_DUPLICATE_BRANCH_PRODUCER,
  find: duplicateBranches,
  message: () => tx("Duplicate branch in alternation"),
  fix: {
    id: "javascript.removeDuplicateBranch",
    label: () => tx("Remove duplicate branch"),
    // With the `|` in front of it: a repeated branch is never the first one.
    removed: ({ from, to }) => ({ from: from - 1, to }),
  },
});

export const duplicateAlternationBranches = inspection.problems;
export const duplicateAlternationBranchFixes = inspection.fixes;
export const duplicateAlternationBranchIntentions = inspection.intentions;
export const duplicateAlternationBranchExtension = inspection.extension;
