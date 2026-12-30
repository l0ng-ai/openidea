import type { ConsoleLine } from "./console";

export interface ConsoleJson {
  /** The JSON as printed. */
  json: string;
  /** What the line says before it, without the `:` or `=` between them. */
  prefix: string;
}

const SPACES = " \t\r\n";
const LITERAL = /(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,\]])/y;

function skip(text: string, chars: string, i: number): number {
  while (i < text.length && chars.includes(text[i]!)) i++;
  return i;
}

/** The index past the string that starts at `i`; the text's length when it does not end. */
function stringEnd(text: string, i: number): number {
  for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
  return Math.min(i + 1, text.length);
}

/** Whether the bracket at `i` starts like JSON: `{"key":`, `["text",`, `[1]`, but not `[main]` or `Point{x=1}`. */
function startsJson(text: string, i: number): boolean {
  i = skip(text, `[${SPACES}`, i);
  if (text[i] === "]") return true;
  if (text[i] === '"') return ",]".includes(text[skip(text, SPACES, stringEnd(text, i))] ?? " ");
  if (text[i] !== "{") {
    LITERAL.lastIndex = i;
    return LITERAL.test(text);
  }
  i = skip(text, SPACES, i + 1);
  return text[i] === "}" || (text[i] === '"' && text[skip(text, SPACES, stringEnd(text, i))] === ":");
}

/** The index past the bracket that closes the one at `from`; -1 when the text ends first. */
function closingBracket(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '"') i = stringEnd(text, i) - 1;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return -1;
}

/** Has an object with a key: `[42]` and `[{}]` in a log line are not worth a tab. */
const hasKeys = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(hasKeys) : !!value && typeof value === "object" && Object.keys(value).length > 0;

/**
 * The first JSON object, or list with one, in a line of output. `null` without one, or when it is cut
 * off or not valid JSON: the objects inside it would pass for the whole.
 */
export function findConsoleJson(line: string): ConsoleJson | null {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "{" && line[i] !== "[") continue;
    if (!startsJson(line, i)) {
      // `[[[main]` starts like none of its brackets do.
      if (line[i] === "[") i = skip(line, `[${SPACES}`, i) - 1;
      continue;
    }
    const end = closingBracket(line, i);
    if (end < 0) return null;
    const json = line.slice(i, end);
    try {
      if (hasKeys(JSON.parse(json))) return { json, prefix: prefixOf(line, i) };
    } catch {
      // Looks like JSON, but is another notation.
    }
    i = end - 1;
  }
  return null;
}

function prefixOf(line: string, end: number): string {
  while (end > 0 && `:=${SPACES}`.includes(line[end - 1]!)) end--;
  return line.slice(0, end).trimStart();
}

/**
 * The line of output that `line` is a part of, joined where it was cut at `MAX_LINE_LENGTH`;
 * `null` when its start has left the buffer.
 */
export function wholeLine<L extends Pick<ConsoleLine, "text" | "continues" | "startDropped">>(
  lines: readonly L[],
  line: L,
  continues = (l: L) => !!l.continues,
): string | null {
  let from = lines.indexOf(line);
  if (from < 0) return line.text;
  while (from > 0 && continues(lines[from - 1]!)) from--;
  if (lines[from]!.startDropped) return null;
  let text = "";
  for (let i = from; i < lines.length; i++) {
    text += lines[i]!.text;
    if (!continues(lines[i]!)) break;
  }
  return text;
}
