/**
 * IntelliJ's RegExpDuplicateCharacterInClass inspection and quick fix for regular expression
 * literals: the second `a` of `/[aabc]/` is reported as "Duplicate character 'a' inside character
 * class", with the quick fix "Remove duplicate 'a' from character class". As there, characters
 * compare by value (`[a\x61]`), and ranges and what they cover are not compared.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_DUPLICATE_CHARACTER_INSPECTION, REGEXP_DUPLICATE_CHARACTER_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

const SHORTHAND = /^\\(?:[dDsSwW]|[pP]\{)/;
/** Sets, strings and the doubled punctuators the `v` flag reserves. */
const SET_NOTATION = /\[|\\q|([-&!#$%*+,.:;<=>?@^`~])\1/;
const ESCAPE =
  /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]+)\}|c([a-zA-Z\d_])|([0-3][0-7]{0,2}|[4-7][0-7]?)|[pP]\{[^}]*\}|[^])/uy;
const CONTROLS: Record<string, number> = { b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

interface ClassElement extends RegExpProblem {
  /** The same for elements that match the same: a character's code, or the text of a shorthand or range. */
  key: string;
  range: boolean;
}

/** The character or shorthand such as `\w` at `from`, or null for one this doesn't read. */
export function atomAt(body: string, from: number, unicode: boolean): ClassElement | null {
  let code = body.codePointAt(from)!;
  let to = from + String.fromCodePoint(code).length;
  if (body[from] === "\\") {
    // Without the `u` flag these are plain characters, but hardly meant as such.
    if (!unicode && /^\\[upP]\{/.test(body.slice(from, from + 3))) return null;
    ESCAPE.lastIndex = from;
    const escape = ESCAPE.exec(body);
    if (!escape) return null;
    const [text, hex, unit, point, control, octal] = escape;
    to = from + text.length;
    if (SHORTHAND.test(text)) return { from, to, key: text, range: false };
    const digits = hex ?? unit ?? point;
    if (digits) code = parseInt(digits, 16);
    else if (control) code = control.charCodeAt(0) % 32;
    else if (octal) code = parseInt(octal, 8);
    else if (text === "\\c") return null;
    else code = CONTROLS[text[1]!] ?? text.codePointAt(1)!;
  }
  // Half a surrogate pair.
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return { from, to, key: String(code), range: false };
}

/** The elements of a class, given the text between its brackets, or null when there is one this doesn't read. */
export function classElements(body: string, flags: string): ClassElement[] | null {
  if (flags.includes("v") && SET_NOTATION.test(body)) return null;
  const unicode = /[uv]/.test(flags);
  const out: ClassElement[] = [];
  for (let i = body.startsWith("^") ? 1 : 0; i < body.length; i = out.at(-1)!.to) {
    const atom = atomAt(body, i, unicode);
    if (!atom) return null;
    out.push(atom);
    if (body[atom.to] !== "-" || atom.to + 1 === body.length) continue;
    const end = atomAt(body, atom.to + 1, unicode);
    if (!end) return null;
    // Next to a shorthand the `-` is a character.
    if ([atom, end].some(({ key }) => key.startsWith("\\")))
      out.push({ from: atom.to, to: atom.to + 1, key: String("-".charCodeAt(0)), range: false }, end);
    else out[out.length - 1] = { from: atom.from, to: end.to, key: `${atom.key}-${end.key}`, range: true };
  }
  return out;
}

/** Whether the class is the same without `elements[index]`: in `[\da\d-z]`, `a-z` would become a range. */
function removable(body: string, flags: string, elements: ClassElement[], index: number): boolean {
  const { from, to } = elements[index]!;
  const rest = classElements(body.slice(0, from) + body.slice(to), flags);
  const expected = elements.filter((_, i) => i !== index);
  return rest?.length === expected.length && rest.every(({ key }, i) => key === expected[i]!.key);
}

/** The characters and shorthands of `source` (a literal's text between its slashes) that repeat an earlier one of their class. */
export function duplicateClassCharacters(source: string, flags = ""): RegExpProblem[] {
  const out: RegExpProblem[] = [];
  for (let i = 0; i < source.length;) {
    if (source[i] !== "[") {
      i += source[i] === "\\" ? 2 : 1;
      continue;
    }
    const start = i + 1;
    i = classEnd(source, i, flags.includes("v"));
    if (i < 0) return [];
    const body = source.slice(start, i - 1);
    const elements = classElements(body, flags) ?? [];
    const seen = new Set<string>();
    elements.forEach(({ from, to, key, range }, index) => {
      if (range) return;
      if (seen.has(key) && removable(body, flags, elements, index)) out.push({ from: start + from, to: start + to });
      seen.add(key);
    });
  }
  return out;
}

const inspection = regExpInspection({
  inspection: REGEXP_DUPLICATE_CHARACTER_INSPECTION,
  producer: REGEXP_DUPLICATE_CHARACTER_PRODUCER,
  find: duplicateClassCharacters,
  message: (text) =>
    SHORTHAND.test(text)
      ? tx`Duplicate predefined character class '${text}' inside character class`
      : tx`Duplicate character '${text}' inside character class`,
  fix: {
    id: "javascript.removeDuplicateClassCharacter",
    label: (text) => tx`Remove duplicate '${text}' from character class`,
    removed: (found) => found,
  },
});

export const duplicateClassCharacterFixes = inspection.fixes;
export const duplicateClassCharacterIntentions = inspection.intentions;
export const duplicateClassCharacterExtension = inspection.extension;
