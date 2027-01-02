/**
 * IntelliJ's RegExpSimplifiable inspection and quick fix for regular expression literals: `[a]` is
 * reported as "'[a]' can be simplified to 'a'", `[^\d]` to `\D`, `[a-a]` to `[a]`, `xx*` to `x+`,
 * `{0,1}`, `{0,}` and `{1,}` to `?`, `*` and `+`, `{3,3}` to `{3}`, and `{1}` as redundant. As there,
 * `[.]` is left alone, and so is `[0-9]`.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_SIMPLIFIABLE_INSPECTION, REGEXP_SIMPLIFIABLE_PRODUCER } from "@/platform/inspections";
import { atomAt, classElements } from "./duplicateClassCharacter";
import { regExpInspection, type RegExpProblem } from "./regExpInspection";
import { IS_AMBIGUOUS, joinsTo, tokensOf } from "./unnecessaryNonCapturingGroup";

interface Simplifiable extends RegExpProblem {
  /** What to write instead, nothing for a quantifier that is redundant. */
  replacement: string;
}

const COUNTED = /^\{(\d+)(?:(,)(\d*))?\}(\??)$/;
const NEGATED_SHORTHAND = /^\[\^\\([dDsSwW])\]$/;
/** The characters and escapes that mean the same outside a class. A metacharacter is clearer in one: `[.]`. */
const SAME_OUTSIDE =
  /^(?:[^\\^$.*+?()[\]{}|/]|\\(?:[dDsSwWtnrfv0^$\\.*+?()[\]{}|/]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]+\}|c[a-zA-Z]|[pP]\{[^}]*\}))$/u;

/** The shorter way to write the quantifier `text`, or null. */
function simplerQuantifier(text: string): string | null {
  const counted = COUNTED.exec(text);
  if (!counted) return null;
  const [, min, comma, max, lazy] = counted;
  if (min === "1" && (!comma || max === "1")) return "";
  if (!comma) return null;
  if (min === max) return `{${min}}${lazy}`;
  if (min === "0" && max === "1") return `?${lazy}`;
  if (max === "" && (min === "0" || min === "1")) return `${min === "0" ? "*" : "+"}${lazy}`;
  return null;
}

/** What the whole class `text` can be replaced with, or null. */
function withoutClass(text: string, flags: string): string | null {
  const shorthand = NEGATED_SHORTHAND.exec(text)?.[1];
  if (shorthand)
    return `\\${shorthand === shorthand.toLowerCase() ? shorthand.toUpperCase() : shorthand.toLowerCase()}`;
  const body = text.slice(1, -1);
  return SAME_OUTSIDE.test(body) && classElements(body, flags)?.length === 1 ? body : null;
}

/** The ranges of the class `text` that hold one character. */
function singleCharacterRanges(text: string, flags: string): Simplifiable[] {
  const body = text.slice(1, -1);
  return (classElements(body, flags) ?? []).flatMap(({ from, to, key, range }) => {
    const [first, last] = key.split("-");
    if (!range || first !== last) return [];
    // Before a `-` it would start a range: `[a-a-z]` is not `[a-z]`.
    if (body[to] === "-") return [];
    return [{ from: from + 1, to: to + 1, replacement: body.slice(from, atomAt(body, from, /[uv]/.test(flags))!.to) }];
  });
}

/** Whether `source` compiles. */
function isValid(source: string, flags: string): boolean {
  try {
    return !!new RegExp(source, flags);
  } catch {
    return false;
  }
}

/** The parts of `source` (a literal's text between its slashes) that have a shorter equivalent. */
export function simplifiableParts(source: string, flags = ""): Simplifiable[] {
  if (!/[[{*]/.test(source) || !isValid(source, flags)) return [];
  const tokens = tokensOf(source, flags) ?? [];
  const out: Simplifiable[] = [];
  let from = 0;
  tokens.forEach((text, index) => {
    const to = from + text.length;
    /** Reports the tokens from `first` to this one if `parts` can stand there. */
    const report = (first: number, parts: string[]) => {
      if (!joinsTo(tokens, first, index + 1, parts, flags)) return;
      const length = tokens.slice(first, index + 1).join("").length;
      out.push({ from: to - length, to, replacement: parts.join("") });
    };
    if (text.startsWith("[")) {
      const replacement = withoutClass(text, flags);
      if (replacement) report(index, [replacement]);
      for (const range of singleCharacterRanges(text, flags))
        out.push({ ...range, from: from + range.from, to: from + range.to });
    } else if (text === "*" || text === "*?") {
      const atom = tokens[index - 1]!;
      if (atom !== ")" && atom === tokens[index - 2] && !IS_AMBIGUOUS.test(atom))
        report(index - 2, [atom, text.replace("*", "+")]);
    } else {
      const replacement = simplerQuantifier(text);
      if (replacement !== null) report(index, replacement ? [replacement] : []);
    }
    from = to;
  });
  return out;
}

const inspection = regExpInspection({
  inspection: REGEXP_SIMPLIFIABLE_INSPECTION,
  producer: REGEXP_SIMPLIFIABLE_PRODUCER,
  find: simplifiableParts,
  message: (text, { replacement }) =>
    replacement ? tx`'${text}' can be simplified to '${replacement}'` : tx`'${text}' is redundant`,
  fix: {
    id: "javascript.simplifyRegExp",
    label: (text, { replacement }) => (replacement ? tx`Replace with '${replacement}'` : tx`Remove '${text}'`),
    removed: (found) => found,
    inserted: ({ replacement }) => replacement,
  },
});

export const simplifiableRegExpFixes = inspection.fixes;
export const simplifiableRegExpIntentions = inspection.intentions;
export const simplifiableRegExpExtension = inspection.extension;
