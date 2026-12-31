/** An open string literal, or the code of an interpolation in one. */
type Frame = { kind: "string"; pounds: string; multi: boolean } | { kind: "code"; parens: number };

const TOKEN = /\/\/|\/\*|#+\/|\/|#*"|`[^`\n]+`|[()\n]/g;

/** What a `/…/` literal follows; after anything else (`n!/2` too) the slash is an operator. */
const BEFORE_REGEX =
  /(?:^|[(,=:[{&|;]|(?:^|[\s(,=:[{&|])[!?]+|\b(?:return|in|case|try|await|if|while|guard|else|throw|where))\s*$/;
const REGEX = /\/(?![\s/*])(?:\\.|[^\\\n/])*\//y;
/** A `#/…/#` literal: on one line, or over several when nothing follows the opening mark. */
const POUND_REGEX = /(#+)\/(?:(?:\\.|[^\\\n])*?|[ \t\r]*\n(?:\\[^]|[^\\])*?)\/\1/y;

/** The end of the regex literal whose text starts at `at`; null when there is none. */
function regexEnd(src: string, at: number): number | null {
  const literal = src[at] === "#" ? POUND_REGEX : REGEX;
  literal.lastIndex = at;
  const text = literal.exec(src)?.[0];
  if (!text) return null;
  if (literal === REGEX) {
    const before = src.slice(src.lastIndexOf("\n", at) + 1, at).replace(/\/\*.*\*\/\s*$/, "");
    if (/\s\/$/.test(text) || !BEFORE_REGEX.test(before)) return null;
    // `apply(/, 8)` passes the operator: a literal closes only the parentheses it opens.
    let depth = 0;
    for (const paren of text.replace(/\\.|\[[^\]]*\]/g, "").match(/[()]/g) ?? []) {
      depth += paren === "(" ? 1 : -1;
      if (depth < 0) return null;
    }
  }
  return at + text.length;
}

/** The end of the block comment opened at `at`; Swift nests them. Null when it isn't closed. */
function commentEnd(src: string, at: number): number | null {
  const mark = /\/\*|\*\//g;
  mark.lastIndex = at;
  let depth = 0;
  for (let m = mark.exec(src); m; m = mark.exec(src)) {
    depth += m[0] === "/*" ? 1 : -1;
    if (depth === 0) return mark.lastIndex;
  }
  return null;
}

/** The string literal whose opening quote is at `quote`, after `pounds`. */
function openString(src: string, quote: number, pounds: string): Frame & { kind: "string" } {
  let multi = src.startsWith('"""', quote);
  if (multi && pounds) {
    // `#"""#` holds one quote: a literal that closes on its line is not a multi-line one.
    const close = src.indexOf(`"${pounds}`, quote + 2);
    const eol = src.indexOf("\n", quote);
    multi = close < 0 || (eol >= 0 && close > eol);
  }
  return { kind: "string", pounds, multi };
}

/**
 * Blanks comments, string and regex literals and the text of quoted names in Swift source, keeping
 * its length and lines. A comment or a one-line literal that isn't closed stays as written.
 */
export function blankSwift(src: string): string {
  let out = "";
  // Everything before `done` is in `out`; `start` is where the outermost open literal begins.
  let done = 0;
  let start = 0;
  const blank = (from: number, to: number) => {
    out += src.slice(done, from) + src.slice(from, to).replace(/[^\n]/g, " ");
    done = to;
  };
  const stack: Frame[] = [];
  let i = 0;
  while (i < src.length) {
    const top = stack[stack.length - 1];
    if (top?.kind === "string") {
      const close = (top.multi ? '"""' : '"') + top.pounds;
      if (src.startsWith(close, i)) {
        i += close.length;
        stack.pop();
        if (stack.length === 0) blank(start, i);
        continue;
      }
      if (src[i] === "\\" && src.startsWith(top.pounds, i + 1)) {
        i += 1 + top.pounds.length;
        if (src[i] === "(") stack.push({ kind: "code", parens: 0 });
        // An escaped line break still ends a one-line literal.
        if (src[i] !== "\n") i++;
        continue;
      }
      if (src[i] !== "\n") {
        i++;
        continue;
      }
    }
    TOKEN.lastIndex = i;
    const token = TOKEN.exec(src);
    if (!token) break;
    const at = token.index;
    const text = token[0];
    i = TOKEN.lastIndex;
    if (text === "\n") {
      // Neither a one-line literal nor an interpolation in it can hold a line break.
      const open = stack.findIndex((f) => f.kind === "string" && !f.multi);
      if (open >= 0) stack.length = open;
    } else if (text === "(") {
      if (top?.kind === "code") top.parens++;
    } else if (text === ")") {
      if (top?.kind === "code" && top.parens-- === 0) stack.pop();
    } else if (text.endsWith('"')) {
      const literal = openString(src, i - 1, text.slice(0, -1));
      if (literal.multi) i += 2;
      if (stack.length === 0) start = at;
      stack.push(literal);
    } else if (text.startsWith("`")) {
      // The quotes stay, so what follows the name is not taken for it.
      if (stack.length === 0) blank(at + 1, i - 1);
    } else {
      let end: number | null;
      if (text === "//") {
        const eol = src.indexOf("\n", i);
        end = eol < 0 ? src.length : eol;
      } else end = text === "/*" ? commentEnd(src, at) : regexEnd(src, at);
      if (end === null) continue;
      i = end;
      if (stack.length === 0) blank(at, i);
    }
  }
  // A multi-line literal still open runs to the end of the file.
  if (stack[0]?.kind === "string" && stack[0].multi) blank(start, src.length);
  return out + src.slice(done);
}
