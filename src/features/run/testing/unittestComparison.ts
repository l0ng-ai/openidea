/**
 * The two values of a failed Python `assertEqual`, as unittest prints them (under its own runner, Django's
 * or pytest): `AssertionError: 1 != 2`, with long values shortened there and written out in a diff below.
 */
import type { Comparison } from "./comparison";

type Values = [first: string, second: string];

// pytest puts `E` and the statement's indentation before each line.
const MESSAGE_RE = /^((?:E +)?)AssertionError: (\w+ differ: )?(.* != .*)$/;
/** Starts a traceback, or comes between those of chained exceptions; the last one failed the test. */
const TRACEBACK_RE =
  /^(?:Traceback \(most recent call last\):|During handling of the above exception, another|The above exception was the direct cause)/;
/** The heading pytest puts over what the test printed or logged, after its failure. */
const CAPTURED_RE = /^-+ Captured \w+ \w+ -+$/;
const SHORTENED_RE = /\[\d+ chars\]/;
const CLOSING: Record<string, string> = { "[": "]", "(": ")", "{": "}" };
/** What a value's repr begins with, unlike a sentence with ` != ` in it. */
const REPR_RE = /^(?:['"([{<\d-]|[\p{L}_][\p{L}\p{N}_.]*['"([]|(?:\p{Lu}[\p{L}\p{N}_.]*|nan|inf)$)/u;
/** After the values of `assertAlmostEqual`. */
const TOLERANCE_RE = / within .+ (?:places|delta) \(.* difference\)$/;
const TOKEN_RE =
  /b?'[^'\\]*(?:\\.[^'\\]*)*'|b?"[^"\\]*(?:\\.[^"\\]*)*"|[\p{L}_][\p{L}\p{N}_]*(?:'\p{L}+)*| != | : |['"([{)\]}]/gu;

/** The second value without the ` : message` after it, where shortening leaves no quotes and brackets to go by. */
function withoutMessage(second: string): string {
  const word = /^[\w.+-]+(?= : )/.exec(second);
  if (word) return word[0];
  const close = CLOSING[second[0]!] ?? (/^['"]/.test(second) ? second[0]! : ")");
  const at = second.indexOf(`${close} : `);
  return at < 0 ? second : second.slice(0, at + 1);
}

/** The values in `a != b : message`, and whether the second one surely ends there; null when it isn't clear where the first does. */
function splitValues(text: string): { values: Values; ended: boolean } | null {
  const between = `${CLOSING[text[0]!]} != ${text[0]}`;
  if (SHORTENED_RE.test(text) && text.includes(between)) {
    // Shortened lists, tuples or dicts may have lost a quote or a bracket.
    const at = text.indexOf(between) + 1;
    if (text.includes(between, at)) return null;
    return { values: [text.slice(0, at), withoutMessage(text.slice(at + 4))], ended: false };
  }
  let at = -1;
  let end = text.length;
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(TOKEN_RE)) {
    if (/^[([{]$/.test(token)) depth++;
    else if (/^[)\]}]$/.test(token)) depth--;
    else if (/^['"]$/.test(token)) break;
    else if (depth !== 0) continue;
    else if (token === " != ") {
      if (at >= 0) {
        at = -1;
        break;
      }
      at = index;
    } else if (token === " : " && at >= 0 && (text[at + 4] !== "<" || text[index - 1] === ">")) {
      // `<Book: Dune : Messiah>` goes on after a ` : `.
      end = index;
      break;
    }
  }
  if (at < 0) {
    // So may one of them next to another value.
    at = text.indexOf(" != ");
    if (!SHORTENED_RE.test(text) || text.includes(" != ", at + 1)) return null;
    end = at + 4 + withoutMessage(text.slice(at + 4)).length;
  }
  const second = text.slice(at + 4, end);
  const values: Values = [text.slice(0, at), second.replace(TOLERANCE_RE, "")];
  if (!values.every((v) => REPR_RE.test(v))) return null;
  return { values, ended: end < text.length || values[1] !== second };
}

const isString = (repr: string) => /^(['"]).*\1$/.test(repr);

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
const unquote = (repr: string) =>
  repr
    .slice(1, -1)
    .replace(
      /\\(?:x([\da-f]{2})|u([\da-f]{4})|U([\da-f]{8})|(.))/g,
      (_, x?: string, u?: string, U?: string, c = "") => {
        const code = x ?? u ?? U;
        return code ? String.fromCodePoint(Number.parseInt(code, 16)) : (ESCAPES[c] ?? c);
      },
    );

/** Python's `repr` of a string. */
function quote(text: string): string {
  const mark = text.includes("'") && !text.includes('"') ? '"' : "'";
  const body = text.replace(/[\\'"]|(?! )[\p{C}\p{Z}]/gu, (c) => {
    if (c === "\\" || c === mark) return `\\${c}`;
    if (c === "'" || c === '"') return c;
    const name = Object.keys(ESCAPES).find((k) => ESCAPES[k] === c);
    if (name) return `\\${name}`;
    const code = c.codePointAt(0)!.toString(16);
    if (code.length <= 2) return `\\x${code.padStart(2, "0")}`;
    return code.length <= 4 ? `\\u${code.padStart(4, "0")}` : `\\U${code.padStart(8, "0")}`;
  });
  return mark + body + mark;
}

/**
 * `text` read from a diff, when it is the string shown shortened as `shown`; the diff doesn't show whether its last
 * line ends with a line break. It isn't when the output lost some of its characters (`\r`, colours, lines left out),
 * or when Python before 3.12 put the last two lines of the diff on one (`- b+ c`).
 */
function stringOf(text: string, shown: string): string | null {
  // The parts shown, with the number of characters left out between them.
  const parts = shown.split(/\[(\d+) chars\]/);
  // Python counts code points.
  const length = parts.reduce((sum, part, i) => sum + (i % 2 ? Number(part) : [...part].length), 0);
  const matches = (repr: string) =>
    repr.startsWith(parts[0]!) && repr.endsWith(parts.at(-1)!) && [...repr].length === length;
  return [text, `${text}\n`].find((t) => matches(quote(t))) ?? null;
}

/** The list, tuple or dict `text` starts with, up to its closing bracket; null when that one is missing. */
function containerOf(text: string): string | null {
  if (!/^[([{]/.test(text)) return null;
  const open: string[] = [];
  for (const { 0: token, index } of text.matchAll(TOKEN_RE)) {
    if (/^[([{]$/.test(token)) open.push(CLOSING[token]!);
    else if (/^[)\]}]$/.test(token)) {
      // A repr of its own may have an unpaired one.
      if (open.pop() !== token) return null;
      if (!open.length) return text.slice(0, index + 1);
    } else if (/^['"]$/.test(token)) return null;
  }
  return null;
}

/** Both sides of the `difflib.ndiff` that `lines` start with. */
function diffSides(lines: readonly string[]): Values {
  const first: string[] = [];
  const second: string[] = [];
  let hint = false;
  for (const line of lines) {
    const mark = line.slice(0, 2);
    // The `?` lines point at the changes; in a diff of containers an empty line follows each.
    if (hint && line === "") hint = false;
    else if (mark === "? ") hint = true;
    else if (mark === "  " || mark === "- " || mark === "+ ") {
      hint = false;
      if (mark !== "+ ") first.push(line.slice(2));
      if (mark !== "- ") second.push(line.slice(2));
    } else break;
  }
  return [first.join("\n"), second.join("\n")];
}

export function unittestComparison(output: readonly string[]): Comparison | null {
  const captured = output.findIndex((l) => CAPTURED_RE.test(l));
  const lines = captured < 0 ? output : output.slice(0, captured);
  const pytest = lines.some((l) => /^E {3}/.test(l));
  const at = lines.findLastIndex((l) => TRACEBACK_RE.test(l) || (MESSAGE_RE.test(l) && (!pytest || l[0] === "E")));
  if (at < 0 || TRACEBACK_RE.test(lines[at]!)) return null;
  const [, prefix = "", differ, message = ""] = MESSAGE_RE.exec(lines[at]!)!;
  let end = at + 1;
  while (prefix && lines[end]?.startsWith("E")) end++;
  const rest = lines.slice(at + 1, prefix ? end : undefined).map((l) => l.slice(prefix.length));
  // The message of a plain `assert`: pytest prints the values after it.
  if (prefix && rest.some((l) => l.startsWith("assert "))) return null;

  const split = splitValues(message);
  const sides = (values: Values | undefined): Comparison | null =>
    values ? { expected: values[0], actual: values[1], labels: { expected: "First", actual: "Second" } } : null;
  const strings = !!split?.values.every(isString);
  const containers = /^([([{])/.test(message) && (!split || split.values[0][0] === split.values[1][0]);
  // A repr of several lines: only strings and containers are followed by a diff.
  if (split && !split.ended && !strings && !containers && rest[0]) return null;

  if (!SHORTENED_RE.test(message)) {
    const texts = strings && (split!.values.map(unquote) as Values);
    return sides(texts && texts.some((t) => t.includes("\n")) ? texts : split?.values);
  }
  if (strings) {
    const [a, b] = diffSides(rest);
    const first = stringOf(a, split!.values[0]);
    const second = stringOf(b, split!.values[1]);
    return sides(first !== null && second !== null ? [first, second] : split!.values);
  }
  if (!containers) return sides(split?.values);
  // Lists and tuples: the first element that differs comes before the diff, or before the note that it is too long.
  const start = differ ? rest.findIndex((l, i) => rest[i - 1] === "" && /^(?:[-+ ] |Diff is \d)/.test(l)) : 0;
  const [first, second] = diffSides(start < 0 ? [] : rest.slice(start)).map(containerOf);
  return sides(first && second && first !== second ? [first, second] : split?.values);
}
