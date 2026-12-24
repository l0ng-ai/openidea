/** A C# string literal, seen from a position in its text. */
export interface CSharpString {
  from: number;
  /** After the closing quote; `null` when the literal is not closed. */
  to: number | null;
  /** What opens it: `"`, `$"`, `@"`, `$@"`, `"""`, `$$"""` … */
  open: string;
  /** The position is between two characters of the value: not inside an escape or a doubled quote or brace. */
  between: boolean;
}

const OPENING = /\$*"{3,}|\$@"|@\$?"|\$?"/y;
const ESCAPE = /\\(?:u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{1,4}|.)/y;
/** A character literal or a comment. */
const OPAQUE = /'(?:\\.|[^'\\\n])*'?|\/\/.*|\/\*[^]*?(?:\*\/|$)/y;

/** How far a hole that spans lines is read, so that an unfinished one does not take the file. */
const MAX_HOLE = 2000;

function matchAt(re: RegExp, text: string, at: number): string | null {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? null;
}

/** The string literal whose text `pos` is in; `null` in code, in comments and in the code of a `{…}` hole. */
export function csharpStringAt(text: string, pos: number): CSharpString | null {
  let found: CSharpString | null = null;

  /** Reads code from `at` to `pos`, or a hole to the `}` that ends it; a `oneLine` hole ends with the line. */
  const code = (at: number, hole: { oneLine: boolean } | null): number => {
    let depth = 0;
    let i = at;
    const end = hole && !hole.oneLine ? Math.min(text.length, at + MAX_HOLE) : text.length;
    while (i < end && (hole || i <= pos)) {
      const ch = text[i]!;
      const open = matchAt(OPENING, text, i);
      const opaque = open ? null : matchAt(OPAQUE, text, i);
      if (open) i = literal(i, open, !hole);
      else if (opaque) i += opaque.length;
      else if (hole && ((ch === "}" && !depth) || (ch === "\n" && hole.oneLine))) return i;
      else if (hole && ch === ":" && !depth) {
        // A format goes up to the brace, quotes included.
        while (i < text.length && text[i] !== "}" && text[i] !== "\n") i++;
        if (text[i] !== "}") return i;
      } else {
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth--;
        i++;
      }
    }
    return i;
  };

  /**
   * Reads the literal at `from`; returns where it ends. A hole may span lines even in a one-line
   * string (C# 11) when that string is not in a hole itself; if the closing quote is then missing,
   * the hole is unfinished and ends with its line.
   */
  const literal = (from: number, open: string, holesSpanLines: boolean): number => {
    const foundBefore = found;
    const quote = open.replace(/^[$@]+/, "");
    const raw = quote.length >= 3;
    const verbatim = open.includes("@");
    const holeBraces = open.lastIndexOf("$") + 1 ? (raw ? open.length - quote.length : 1) : 0;
    let i = from + open.length;
    let between = false;
    let inHole = false;
    let closed = false;
    let spanned = false;
    while (i < text.length) {
      if (i === pos) between = true;
      const ch = text[i]!;
      if (verbatim && text.startsWith('""', i)) i += 2;
      else if (text.startsWith(quote, i)) {
        closed = true;
        break;
      } else if (ch === "\n" && !raw && !verbatim) break;
      else if (holeBraces && (ch === "{" || ch === "}")) {
        let run = 1;
        while (text[i + run] === ch) run++;
        if (!raw) run = Math.min(run, 2);
        const opens = ch === "{" && (raw ? run >= holeBraces : run === 1);
        i += run;
        if (!opens) continue;
        const end = code(i, { oneLine: !holesSpanLines });
        if (!raw && !verbatim && holesSpanLines && text.slice(i, end).includes("\n")) spanned = true;
        if (pos >= i && pos <= end) inHole = true;
        i = text[end] === "}" ? end + holeBraces : end;
      } else i += raw || verbatim ? 1 : (matchAt(ESCAPE, text, i)?.length ?? 1);
    }
    if (!closed && spanned) {
      found = foundBefore;
      return literal(from, open, false);
    }
    if (!found && !inHole && pos >= from + open.length && pos <= i)
      found = { from, to: closed ? i + quote.length : null, open, between };
    return closed ? i + quote.length : i;
  };

  code(0, null);
  return found;
}
