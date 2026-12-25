/** Just enough Python scanning for Django files: strings, comments and bracket nesting. */

/**
 * `src` with comments blanked (`code`) and also string contents blanked (`bare`), same length:
 * brackets and names found in `bare` are code, never text in a string or a comment.
 */
export function masks(src: string): { code: string; bare: string; inString: boolean } {
  let code = "";
  let bare = "";
  let inString = false;
  for (let i = 0; i < src.length;) {
    const c = src[i]!;
    if (c === "#") {
      const end = src.indexOf("\n", i);
      const n = (end < 0 ? src.length : end) - i;
      code += " ".repeat(n);
      bare += " ".repeat(n);
      i += n;
    } else if (c === '"' || c === "'") {
      const quote = src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < src.length && !src.startsWith(quote, j) && (quote.length === 3 || src[j] !== "\n"))
        j += src[j] === "\\" ? 2 : 1;
      inString = j >= src.length;
      j = Math.min(src.length, j + quote.length);
      code += src.slice(i, j);
      bare += quote + src.slice(i + quote.length, j - quote.length).replace(/[^\n]/g, " ") + quote;
      i = j;
    } else {
      code += c;
      bare += c;
      i++;
    }
  }
  return { code, bare: bare.slice(0, src.length), inString };
}

export interface PyArg {
  /** The keyword of `key=value`, else null. */
  key: string | null;
  /** The value's source text (comments blanked). */
  value: string;
  /** Offset of `value` in the source. */
  from: number;
}

export interface PyCall {
  name: string;
  /** Offset of the name. */
  from: number;
  args: PyArg[];
}

/** The top-level arguments of the call whose `(` is at `open` (offsets into the masked source). */
export function callArgs(code: string, bare: string, open: number): PyArg[] {
  const args: PyArg[] = [];
  let depth = 0;
  let start = open + 1;
  const push = (end: number) => {
    const raw = code.slice(start, end);
    const kw = /^(\s*)(\w+)\s*=(?!=)\s*/.exec(raw);
    const lead = kw ? kw[0].length : raw.length - raw.trimStart().length;
    const value = raw.slice(lead).trimEnd();
    if (value) args.push({ key: kw ? kw[2]! : null, value, from: start + lead });
  };
  for (let i = open + 1; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        push(i);
        break;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  return args;
}

/** Calls of `names` (`path`, `include`…) with their top-level arguments. */
export function pyCalls(src: string, names: readonly string[]): PyCall[] {
  const { code, bare } = masks(src);
  const head = new RegExp(String.raw`(?:^|[^\w.])(${names.join("|")})\s*\(`, "g");
  // The match starts with the character before the name, when there is one.
  return [...bare.matchAll(head)].map((m) => ({
    name: m[1]!,
    from: m.index + m[0].indexOf(m[1]!),
    args: callArgs(code, bare, m.index + m[0].length - 1),
  }));
}

/** The text of a plain string literal (`"x"`, `r'x'`), else null. */
export function pyString(value: string): string | null {
  return /^[rRuU]?(["'])([^"'\\\n]*)\1$/.exec(value.trim())?.[2] ?? null;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** A `\xHH`, `\uHHHH` or `\UHHHHHHHH` escape at `s[start]`, else null. */
function pyHexEscape(s: string, start: number, length: number, max: number): [string, number] | null {
  const digits = s.slice(start, start + length);
  if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(digits)) return null;
  const code = parseInt(digits, 16);
  return code <= max ? [String.fromCodePoint(code), 2 + length] : null;
}

/** The escape at `s[i]` (`\`) of a non-raw Python string: its value and length. */
function pyEscape(s: string, i: number): [string, number] | null {
  const next = s[i + 1]!;
  const simple = SIMPLE_ESCAPES[next];
  if (simple !== undefined) return [simple, 2];
  if (next === "x") return pyHexEscape(s, i + 2, 2, 0xff);
  if (next === "u") return pyHexEscape(s, i + 2, 4, 0xffff);
  if (next === "U") return pyHexEscape(s, i + 2, 8, 0x10ffff);
  if (/[0-7]/.test(next)) {
    const digits = /^[0-7]{1,3}/.exec(s.slice(i + 1))![0];
    return [String.fromCharCode(parseInt(digits, 8)), 1 + digits.length];
  }
  // Unknown escapes keep their backslash: `\d` stays a regex digit class.
  return [s.slice(i, i + 2), 2];
}

/**
 * The value of a one-line Python string literal (`"x"`, `r'x'`, escapes decoded), else null.
 * Raw strings keep their backslashes; f-strings and bytes are not read.
 */
export function pyStringLiteral(value: string): string | null {
  const s = value.trim();
  const head = /^([rRuU]?)(["'])/.exec(s);
  if (!head) return null;
  const raw = head[1] === "r" || head[1] === "R";
  const quote = head[2]!;
  let out = "";
  for (let i = head[0].length; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\n" || c === "\r") return null;
    if (c === quote) return i === s.length - 1 ? out : null;
    if (c !== "\\") {
      out += c;
      continue;
    }
    if (i + 1 >= s.length) return null;
    const next = s[i + 1]!;
    if (next === "\n" || next === "\r") return null;
    if (raw) {
      out += c + next;
      i++;
      continue;
    }
    const escape = pyEscape(s, i);
    if (!escape) return null;
    out += escape[0];
    i += escape[1] - 1;
  }
  return null;
}

/** 0-based line and UTF-16 column of `offset` in `text`. */
export function position(text: string, offset: number): { line: number; col: number } {
  let line = 0;
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, col: offset - start };
}
