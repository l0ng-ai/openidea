/** Finds the `{…}` of a Svelte template, without a parser: HTML can only read the markup once they are known. */

export type Expression = {
  from: number;
  /** Past the `}`, or where an unclosed expression stops being coloured. */
  to: number;
  closed: boolean;
  /**
   * In element text, as a tag's attribute (or its value), or inside a quoted value. HTML must not
   * read three more things: a comment between attributes, the first letter of a component's name,
   * and the spaces of `</script >`, which HTML would not read as the end of the script.
   * The `in:` of a directive is only coloured.
   */
  place: "text" | "tag" | '"' | "'" | "comment" | "component" | "end" | "directive";
};

const QUOTES = new Set(['"', "'"]);
const WORD = /[\w$]/;
/** Before a word, makes it a part of another one, or a member (`p.then(…)`). */
const JOINED = /[\w$.]/;
/** After a space, only with its `}`: `{ /if/.test(a)}` is a regular expression. */
export const CLOSING_BLOCK = /\{(?:\/(?:if|each|await|key|snippet)\b|\s+\/(?:if|each|await|key|snippet)(?=\s*\}))/y;
const REGEXP = /\/(?:[^\\/[\n]|\\.|\[(?:[^\\\]\n]|\\.)*\])+\/[a-z]*/y;
/** After one of these, `/` starts a regular expression instead of dividing (`i++ / 2`, `count! / 2`). */
const BEFORE_REGEXP =
  /(?:[([{,;=:?&|*%~^<>]|(?:^|[^+])\+|(?:^|[^-])-|(?:^|[^\w$)\]])!|\b(?:return|typeof|in|of|as|case|void))$/;

export function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** The end of the string, template, comment or regular expression at `i`: `i` without one, -1 when it is unclosed. */
function skipLiteral(text: string, i: number, from: number, to: number): number {
  const ch = text[i]!;
  if (QUOTES.has(ch)) {
    for (let j = i + 1; j < to && text[j] !== "\n"; j++) {
      if (text[j] === "\\") j++;
      else if (text[j] === ch) return j + 1;
    }
    return -1;
  }
  if (ch === "`") {
    for (let j = i + 1; j < to; j++) {
      if (text[j] === "\\") j++;
      else if (text[j] === "`") return j + 1;
      else if (text[j] === "$" && text[j + 1] === "{") {
        j = closingBrace(text, j + 2, to);
        if (j < 0) return -1;
      }
    }
    return -1;
  }
  if (ch !== "/") return i;
  if (text[i + 1] === "/") {
    const end = text.indexOf("\n", i);
    return end < 0 || end >= to ? -1 : end;
  }
  if (text[i + 1] === "*") {
    const end = text.indexOf("*/", i + 2);
    return end < 0 || end + 2 > to ? -1 : end + 2;
  }
  let before = i;
  while (before > from && /\s/.test(text[before - 1]!)) before--;
  if (before > from && !BEFORE_REGEXP.test(text.slice(Math.max(from, before - 10), before))) return i;
  const regexp = matchAt(REGEXP, text, i);
  return regexp && i + regexp[0].length <= to ? i + regexp[0].length : i;
}

/**
 * The `}` that closes the code from `from`, or -1. Outside literals, a closing tag, a comment or
 * a block marker can't be code, so an expression being typed doesn't run into the markup after it.
 * The other braces it leaves open then have no `}` either: `unclosed` collects them.
 */
function closingBrace(text: string, from: number, to: number, unclosed?: Set<number>): number {
  const open: number[] = [];
  const fail = () => {
    for (const at of open) unclosed?.add(at);
    return -1;
  };
  for (let i = from; i < to; i++) {
    const end = skipLiteral(text, i, from, to);
    if (end < 0) return fail();
    if (end > i) {
      i = end - 1;
      continue;
    }
    const ch = text[i];
    if (ch === "}") {
      if (open.pop() === undefined) return i;
    } else if (ch === "{") {
      if (/[#:@]/.test(text[i + 1] ?? "") || matchAt(CLOSING_BLOCK, text, i)) return fail();
      open.push(i);
    } else if (ch === "<" && (/\/[a-zA-Z]/y.test(text.slice(i + 1, i + 3)) || text.startsWith("!--", i + 1))) {
      return fail();
    }
  }
  return fail();
}

/** The expression at the `{` at `from`; without its `}` in tags and quotes, HTML keeps the text. */
function expressionAt(
  text: string,
  from: number,
  place: Expression["place"],
  unclosed: Set<number>,
): Expression | null {
  const block = matchAt(CLOSING_BLOCK, text, from);
  const end = unclosed.has(from) ? -1 : closingBrace(text, from + (block ? block[0].length : 1), text.length, unclosed);
  if (end >= 0) return { from, to: end + 1, closed: true, place };
  if (place !== "text") return null;
  const stop = from + 1 + text.slice(from + 1).search(/[<{}\n]|$/);
  return { from, to: stop, closed: false, place };
}

const TAG_NAME = /\/?([a-zA-Z][^\s/>]*)/y;
const RAW_TEXT = new Set(["script", "style"]);

const DIRECTIVE = /(?:bind|use|transition|in|out|animate|class|style|on|let):(?=[^\s=>])/y;

/** Whether an attribute can start at `i` in a tag: `//` in `href=https://a.b` and `href= //a.b` is in a value. */
function startsAttribute(text: string, i: number): boolean {
  return /(?:[^\s=]|^)\s+$/.test(text.slice(Math.max(0, i - 100), i));
}

/** The end of the comment at `i` in a tag, or -1. */
function tagComment(text: string, i: number): number {
  if (!startsAttribute(text, i)) return -1;
  const end = text[i + 1] === "/" ? text.indexOf("\n", i) : text[i + 1] === "*" ? text.indexOf("*/", i + 2) + 2 : -1;
  return end > i ? end : -1;
}

/** The expressions of a component, in document order; none in scripts, styles and comments. */
export function scanExpressions(text: string): Expression[] {
  const out: Expression[] = [],
    unclosed = new Set<number>();
  /** Adds the expression at `i`, and returns its last character. */
  const add = (i: number, place: Expression["place"]) => {
    const found = expressionAt(text, i, place, unclosed);
    if (!found) return i;
    out.push(found);
    return found.to - 1;
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") {
      i = add(i, "text");
      continue;
    }
    if (text[i] !== "<") continue;
    if (text.startsWith("!--", i + 1)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    const name = matchAt(TAG_NAME, text, i + 1);
    if (!name) continue;
    let quote: '"' | "'" | null = null;
    // `<Link>` and `<Style>` are components, not the elements that HTML would read.
    if (/^[A-Z]/.test(name[1]!)) {
      const from = i + 1 + name[0].length - name[1]!.length;
      out.push({ from, to: from + 1, closed: true, place: "component" });
    }
    const raw = RAW_TEXT.has(name[1]!);
    let code = false;
    for (i += 1 + name[0].length; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "{" && !(code && quote)) i = add(i, quote ?? "tag");
      else if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        code = raw && /\sgenerics\s*=\s*$/.test(text.slice(Math.max(0, i - 20), i));
      } else if (ch === ">" || ch === "<") break;
      else if (ch === "/") {
        const end = tagComment(text, i);
        if (end < 0) continue;
        out.push({ from: i, to: end, closed: true, place: "comment" });
        i = end - 1;
      } else if (!raw) {
        const directive = matchAt(DIRECTIVE, text, i);
        if (!directive || !startsAttribute(text, i)) continue;
        const to = i + directive[0].length;
        out.push({ from: i, to, closed: true, place: "directive" });
        i = to - 1;
      }
    }
    if (text[i] === "<") i--;
    else if (raw && !name[0].startsWith("/") && text[i - 1] !== "/") {
      const close = matchAt(new RegExp(`</${name[1]}\\s*>`, "g"), text, i);
      if (!close) break;
      const from = close.index + 2 + name[1]!.length,
        to = close.index + close[0].length;
      if (to - from > 1) out.push({ from, to, closed: true, place: "end" });
      i = close.index - 1;
    }
  }
  return out;
}

/** What would end the HTML text, attribute or quoted value that an expression is in. */
const BREAKS = { text: /[<&]/g, tag: /[\s"'<>`=/]/g, '"': /["&]/g, "'": /['&]/g, component: /./g };

/** `text` with the closed expressions made plain HTML text, attribute names or values of the same length. */
export function maskExpressions(text: string, expressions: readonly Expression[]): string {
  let out = "",
    copied = 0;
  for (const { from, to, closed, place } of expressions) {
    if (!closed || place === "directive") continue;
    const code =
      place === "comment"
        ? " ".repeat(to - from)
        : place === "end"
          ? ">".padEnd(to - from)
          : text.slice(from, to).replace(BREAKS[place], "_");
    // HTML reads the `/` of `a={b}/>` as part of the value, unless a space ends it.
    out += text.slice(copied, from) + (place === "tag" && text.startsWith("/>", to) ? `${code.slice(0, -1)} ` : code);
    copied = to;
  }
  return out + text.slice(copied);
}

/** Calls `visit` on the code in `from..to` outside brackets and literals, until it returns true. */
export function eachOuterChar(text: string, from: number, to: number, visit: (i: number) => boolean | void) {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const end = skipLiteral(text, i, from, to);
    if (end < 0) return;
    if (end > i) {
      i = end - 1;
      continue;
    }
    if (depth === 0 && visit(i)) return;
    if ("([{".includes(text[i]!)) depth++;
    else if (")]}".includes(text[i]!)) depth--;
  }
}

/** Where `word` stands on its own outside brackets: its last place in `from..to`, or -1. */
export function lastOuterWord(text: string, word: string, from: number, to: number): number {
  let found = -1;
  eachOuterChar(text, from, to, (i) => {
    if (text.startsWith(word, i) && !JOINED.test(text[i - 1] ?? "") && !WORD.test(text[i + word.length] ?? ""))
      found = i;
  });
  return found;
}
