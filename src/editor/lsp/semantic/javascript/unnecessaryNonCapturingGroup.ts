/**
 * IntelliJ's RegExpUnnecessaryNonCapturingGroup inspection and quick fix for regular expression
 * literals: the group of `/abc (?:def) ghi/` is reported as "Unnecessary non-capturing group",
 * with the quick fix "Unwrap unnecessary non-capturing group". As there, an empty group is left
 * alone, and so is an alternation unless it is all there is in the expression or the group around it.
 */
import { tx } from "@/platform/i18n";
import {
  REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION,
  REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_PRODUCER,
} from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

const OPEN = "(?:";
const GROUP = String.raw`\((?:\?(?:[=!]|<[=!]|[ims]*(?:-[ims]*)?:|<[^>]+>))?`;
const QUANTIFIER = String.raw`(?:[*+?]|\{\d+(?:,\d*)?\})\??`;
const ESCAPE = String.raw`\\(?:\d+|x[\da-fA-F]{2}|u[\da-fA-F]{4}|c[a-zA-Z]|k<[^>]*>|[^])`;
/** With the `u` or `v` flag two halves of a surrogate pair are one character. */
const UNICODE_ESCAPE = String.raw`\\u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|\\u\{[\da-fA-F]+\}|\\[pP]\{[^}]*\}`;
const LEGACY_TOKEN = new RegExp(`${GROUP}|${QUANTIFIER}|${ESCAPE}|[^]`, "y");
const UNICODE_TOKEN = new RegExp(`${GROUP}|${QUANTIFIER}|${UNICODE_ESCAPE}|${ESCAPE}|[^]`, "uy");

const IS_QUANTIFIER = new RegExp(`^${QUANTIFIER}$`);
/** What can't be repeated without a group around it. */
const IS_ASSERTION = /^(?:[$^]|\\[bB]|\(\?<?[=!])$/;
/** Escapes that can stand for several characters without the `u` flag: `\18` is `\x01` and an `8` when there is no group 18. */
export const IS_AMBIGUOUS = /^\\(?:\d\d|k|c$)/;

/** How many tokens on each side of an edit to look at. The longest that could join up are `{10,20}` and `\k<name>`. */
const NEIGHBORS = 32;

interface UnnecessaryGroup extends RegExpProblem {
  /** What is between its parentheses. */
  content: string;
}

interface Atom {
  /** Its first token. */
  text: string;
  quantified: boolean;
}

/** A group, or the whole expression. */
interface Scope {
  parent: Scope | null;
  /** The indexes of the tokens of its parentheses. */
  open: number;
  close: number;
  branches: number;
  atoms: Atom[];
}

/** The parts of `source`, a character class being one, or null when a class doesn't end. */
export function tokensOf(source: string, flags: string): string[] | null {
  const token = /[uv]/.test(flags) ? UNICODE_TOKEN : LEGACY_TOKEN;
  const out: string[] = [];
  for (let from = 0, to = 0; from < source.length; from = to) {
    if (source[from] === "[") to = classEnd(source, from, flags.includes("v"));
    else {
      token.lastIndex = from;
      to = from + token.exec(source)![0].length;
    }
    if (to < 0) return null;
    out.push(source.slice(from, to));
  }
  return out;
}

/** The non-capturing groups in `tokens`, each with its atom in the scope around it, or null when it isn't valid. */
function nonCapturingGroups(tokens: string[]): { group: Scope; self: Atom }[] | null {
  const out: { group: Scope; self: Atom }[] = [];
  const scope = (parent: Scope | null, open: number): Scope => ({ parent, open, close: -1, branches: 1, atoms: [] });
  let current = scope(null, -1);
  for (const [index, text] of tokens.entries()) {
    const previous = tokens[index - 1] ?? "|";
    const quantified = IS_QUANTIFIER.test(tokens[index + 1] ?? "");
    if (text === "|") current.branches++;
    else if (text === ")") {
      if (!current.parent) return null;
      current.close = index;
      const self = { text: tokens[current.open]!, quantified };
      current.parent.atoms.push(self);
      if (self.text === OPEN) out.push({ group: current, self });
      current = current.parent;
    } else if (text.startsWith("(")) current = scope(current, index);
    else if (!IS_QUANTIFIER.test(text)) current.atoms.push({ text, quantified });
    // With nothing to repeat: without the group `/(?:*a)/` would start a comment.
    else if (/^(?:\||\()/.test(previous) || IS_QUANTIFIER.test(previous)) return null;
  }
  return current.parent ? null : out;
}

/** The only atom of `scope`, if it has just one. */
const onlyAtom = ({ branches, atoms }: Scope) => (branches === 1 && atoms.length === 1 ? atoms[0] : undefined);

/** Whether `group` holds nothing together. */
function isUnnecessary({ group, self }: { group: Scope; self: Atom }): boolean {
  if (self.quantified) {
    const only = onlyAtom(group);
    return !!only && !only.quantified && !IS_ASSERTION.test(only.text) && !IS_AMBIGUOUS.test(only.text);
  }
  return group.branches === 1 ? group.atoms.length > 0 : onlyAtom(group.parent!) === self;
}

/** Whether `tokens` stay the same tokens when written together. */
function readsAs(tokens: string[], flags: string): boolean {
  const joined = tokensOf(tokens.join(""), flags);
  return joined?.length === tokens.length && joined.every((text, index) => text === tokens[index]);
}

/** Whether `parts` can replace the tokens `first`..`end` without joining up with their neighbors. */
export function joinsTo(tokens: string[], first: number, end: number, parts: string[], flags: string): boolean {
  const before = tokens.slice(Math.max(0, first - NEIGHBORS), first);
  return readsAs([...before, ...parts, ...tokens.slice(end, end + NEIGHBORS)], flags);
}

/** Whether the neighbors of a parenthesis of `group` would read differently without it: `\1(?:2)` is not `\12`. */
function keepsApart({ open, close }: Scope, tokens: string[], flags: string): boolean {
  return [open, close].some((parenthesis) => {
    const first = Math.max(0, parenthesis - NEIGHBORS);
    const near = tokens
      .slice(first, parenthesis + NEIGHBORS + 1)
      .filter((_, index) => first + index !== open && first + index !== close);
    return !readsAs(near, flags);
  });
}

/** The `(?:` of the groups in `source` (a literal's text between its slashes) that change nothing. */
export function unnecessaryNonCapturingGroups(source: string, flags = ""): UnnecessaryGroup[] {
  if (!source.includes(OPEN)) return [];
  const tokens = tokensOf(source, flags);
  const groups = tokens && nonCapturingGroups(tokens);
  if (!groups) return [];
  const starts: number[] = [];
  let length = 0;
  for (const text of tokens) {
    starts.push(length);
    length += text.length;
  }
  return groups
    .filter((found) => isUnnecessary(found) && !keepsApart(found.group, tokens, flags))
    .map(({ group: { open, close } }) => {
      const from = starts[open]!;
      const to = from + OPEN.length;
      return { from, to, content: source.slice(to, starts[close]) };
    })
    .sort((a, b) => a.from - b.from);
}

const inspection = regExpInspection({
  inspection: REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION,
  producer: REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_PRODUCER,
  find: unnecessaryNonCapturingGroups,
  message: (text, { content }) => tx`Unnecessary non-capturing group '${`${text}${content})`}'`,
  fix: {
    id: "javascript.unwrapNonCapturingGroup",
    label: () => tx("Unwrap unnecessary non-capturing group"),
    removed: ({ from, to, content }) => ({ from, to: to + content.length + 1 }),
    inserted: ({ content }) => content,
  },
});

export const unnecessaryNonCapturingGroupFixes = inspection.fixes;
export const unnecessaryNonCapturingGroupIntentions = inspection.intentions;
export const unnecessaryNonCapturingGroupExtension = inspection.extension;
