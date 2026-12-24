/**
 * JS/TS test calls for the gutter ▶ icons: Jest / Vitest `describe` / `test` / `it` (Mocha's `specify`
 * and Jasmine's `fdescribe` / `fit` / `xdescribe` / `xit` too), and Playwright's `test.describe` and
 * modifiers. A call may span lines: a `.each` table, or a title below `test(`.
 */
import type { RunTarget } from "./targets";

const HEAD_RE = /^([^\S\n]*)(test\.describe|[fx]?describe|suite|context|test|[fx]?it|specify)\b/gm;
const MODIFIER_RE =
  /\.(?:(?:only|skip|todo|concurrent|failing|fails|sequential|fixme|fail|serial|parallel)|(each|for)|(?:skipIf|runIf|todoIf|if)(?=\s*\())\b/y;
/** Whitespace and comments. */
const TRIVIA_RE = /(?:\s+|\/\/.*|\/\*[^]*?\*\/)*/y;
const TITLE_RE = /(['"`])((?:\\(?:\r\n|[^])|(?!\1)[^\\\r\n])*)\1/y;
const ESCAPE_RE = /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[^]))/g;
const CHARACTER_ESCAPES: Record<string, string> = {
  "0": "\0",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  // An escaped line break continues the literal.
  "\n": "",
  "\r\n": "",
};
const QUOTED_RE = /"[^"\\\n]*(?:\\[^][^"\\\n]*)*"|'[^'\\\n]*(?:\\[^][^'\\\n]*)*'/y;
const REGEX_RE = /\/(?![*/])(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//y;
const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

const skipTrivia = (text: string, at: number) => at + matchAt(TRIVIA_RE, text, at)![0].length;

/** Offset after the template literal opening at `open`, or -1 when it doesn't end. */
function afterTemplate(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i + 1;
    else if (text[i] === "$" && text[i + 1] === "{") {
      const end = afterBrackets(text, i + 1);
      if (end < 0) return -1;
      i = end - 1;
    }
  }
  return -1;
}

/** Offset after the bracket closing the one at `open`, or -1 when it isn't closed. */
function afterBrackets(text: string, open: number): number {
  const closers: string[] = [];
  /** Last character that is not whitespace or a comment: tells a regular expression from a division. */
  let previous = "";
  for (let i = open; i < text.length;) {
    // `//` after a colon is a URL in JSX text.
    if (!text.startsWith("://", i - 1)) i = skipTrivia(text, i);
    const ch = text[i];
    if (ch === undefined) return -1;
    if (ch === "`") {
      i = afterTemplate(text, i);
      if (i < 0) return -1;
    } else {
      const literal =
        ch === '"' || ch === "'"
          ? matchAt(QUOTED_RE, text, i)
          : ch === "/" && (/[([{,;=:!&|?>+]/.test(previous) || /\breturn\s*$/.test(text.slice(Math.max(0, i - 10), i)))
            ? matchAt(REGEX_RE, text, i)
            : null;
      if (CLOSER[ch]) closers.push(CLOSER[ch]);
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (closers.pop() !== ch) return -1;
        if (!closers.length) return i + 1;
      }
      i += literal?.[0].length ?? 1;
    }
    previous = ch;
  }
  return -1;
}

/** Offset after the type arguments opening at `open` (`each<[number, string]>`), or -1. */
function afterTypeArguments(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length;) {
    i = skipTrivia(text, i);
    const ch = text[i];
    if (ch === undefined || ch === ";") return -1;
    if (CLOSER[ch]) {
      i = afterBrackets(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === "<") depth++;
    else if (ch === ">" && text[i - 1] !== "=" && --depth === 0) return i + 1;
    i += matchAt(QUOTED_RE, text, i)?.[0].length ?? 1;
  }
  return -1;
}

/** The value of a string literal, from the text between its quotes. */
function literalValue(raw: string): string {
  const value = raw.replace(ESCAPE_RE, (all, braced?: string, unicode?: string, hex?: string, char?: string) => {
    if (char !== undefined) return CHARACTER_ESCAPES[char] ?? char;
    const point = parseInt((braced ?? unicode ?? hex)!, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : all;
  });
  // Half of a surrogate pair can't be sent to the backend; runners print it as U+FFFD too.
  return value.replace(/\p{Cs}/gu, "\ufffd");
}

interface Title {
  /** Offset of the parenthesis opening the call's arguments. */
  open: number;
  offset: number;
  end: number;
  quote: string;
  name: string;
  each: boolean;
}

/** The title of the test call whose function name ends at `at`, or null when it isn't one. */
function titleOf(text: string, at: number): Title | null {
  let each = false;
  for (let modifier; (modifier = matchAt(MODIFIER_RE, text, at));) {
    at += modifier[0].length;
    if (modifier[1]) each = true;
    else if (!/If$|\bif$/.test(modifier[0])) continue;
    at = skipTrivia(text, at);
    if (text[at] === "<") {
      at = afterTypeArguments(text, at);
      if (at < 0) return null;
      at = skipTrivia(text, at);
    }
    if (text[at] === "(") at = afterBrackets(text, at);
    else if (text[at] === "`") at = afterTemplate(text, at);
    else return null;
    if (at < 0) return null;
  }
  const open = skipTrivia(text, at);
  if (text[open] !== "(") return null;
  const offset = skipTrivia(text, open + 1);
  let title = matchAt(TITLE_RE, text, offset);
  if (!title) return null;
  const quote = title[1]!;
  let name = "";
  let end = offset;
  // `"a long " + "title"`
  while (title) {
    name += literalValue(title[2]!);
    end = title.index + title[0].length;
    const plus = skipTrivia(text, end);
    title = text[plus] === "+" ? matchAt(TITLE_RE, text, skipTrivia(text, plus + 1)) : null;
  }
  return { open, offset, end, quote, name, each };
}

export function jsTargets(text: string): RunTarget[] {
  const out: RunTarget[] = [];
  const stack: Array<{ indent: number; name: string }> = [];
  let line = 0;
  let counted = 0;
  const lineAt = (offset: number) => {
    for (; counted < offset; counted++) if (text[counted] === "\n") line++;
    return line;
  };
  HEAD_RE.lastIndex = 0;
  for (let m = HEAD_RE.exec(text); m; m = HEAD_RE.exec(text)) {
    const title = titleOf(text, HEAD_RE.lastIndex);
    if (!title) continue;
    HEAD_RE.lastIndex = title.end;
    const { name, each, quote } = title;
    const indent = m[1]!.replace(/\t/g, "    ").length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parameterized = each || (quote === "`" && name.includes("${")) || /%[sdifjo#%p]|\$\w+/.test(name);
    const path = [...stack.map((s) => s.name), name];
    const isSuite = m[2]!.endsWith("describe") || m[2] === "suite" || m[2] === "context";
    const target: RunTarget = {
      line: lineAt(m.index),
      kind: isSuite ? "suite" : "test",
      name: path.join(" > "),
      path,
      parameterized,
    };
    if (text.slice(m.index, title.offset).includes("\n")) {
      const end = afterBrackets(text, title.open);
      if (end > 0) target.endLine = target.line + text.slice(m.index, end).split("\n").length - 1;
    }
    out.push(target);
    if (isSuite) stack.push({ indent, name });
  }
  return out;
}
