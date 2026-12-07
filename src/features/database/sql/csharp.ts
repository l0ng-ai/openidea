/**
 * The SQL of a C# file, as Rider injects it: every string literal (regular, verbatim `@"…"`,
 * interpolated `$"…"` and raw `"""…"""`) whose text has the structure of an SQL statement
 * (`SELECT … FROM`, `INSERT INTO`, `UPDATE t SET`, `WITH x AS (`…; a leading word alone is prose),
 * or that a `// language=sql` comment marks. Literals joined by `+` are one statement. Everything
 * else is blanked out with spaces (line breaks kept), so offsets are the file's own; an
 * interpolation hole reads as `?`, an escape sequence as the character it stands for (a control
 * character as a space), and the last literal's closing quote as the `;` ending the statement.
 */
import type { EmbeddedSql } from "../embeddedSql";

/** A table or procedure name as written, with `?` for a hole. */
const NAME = '[\\w.\\[\\]"`@#$?]+';
const OBJECTS = "table|view|index|procedure|proc|function|trigger|schema|database|sequence|type";
/** A statement's opening word with the word that makes it SQL, not prose. */
const STATEMENTS = [
  "select\\b[\\s\\S]*?\\bfrom\\b",
  "insert\\s+into\\b",
  `update\\s+${NAME}\\s+set\\b`,
  `delete\\s+(?:${NAME}\\s+)?from\\b`,
  `merge\\s+(?:into\\b|${NAME}(?:\\s+(?:as\\s+)?\\w+)?\\s+using\\b)`,
  `with\\s+(?:recursive\\s+)?${NAME}\\s*(?:\\([^)]*\\)\\s*)?as\\s*\\(`,
  `(?:create|alter|drop)\\s+(?:or\\s+(?:replace|alter)\\s+)?(?:(?:unique|clustered|nonclustered|temporary|temp)\\s+)*(?:${OBJECTS})\\b`,
  "truncate\\s+table\\b",
  // A procedure: qualified, with an underscore or bracketed, else followed by a parameter or `;`.
  "(?:exec|execute)\\s*\\(",
  `(?:exec|execute)\\s+(?:@\\w+\\s*=\\s*)?(?:[\\w\\[\\]"]+\\.[\\w.\\[\\]"]+|\\w*_\\w*\\b|\\[[^\\]]+\\]|\\w+\\s*[;@])`,
  "declare\\s+@\\w",
];
/** A literal's text is SQL: a statement, after whitespace and SQL comments. */
const SQL_TEXT = new RegExp(`^(?:\\s|--[^\\n]*|/\\*[\\s\\S]*?\\*/)*(?:${STATEMENTS.join("|")})`, "i");
/** Rider's injection comment, a line or a block one: `// language=sql`. */
const LANGUAGE_SQL = /^(?:\/\/|\/\*)\s*language\s*=\s*sql\b/i;
/**
 * A statement word somewhere followed by its partner (or an injection comment): without one, no
 * literal of the file is SQL, and it is read once with no copy of the text. Looser than `SQL_TEXT`
 * (the partner may sit in a literal joined by `+`, or follow an escape like `\n`), so it only rejects.
 */
const MAY_HAVE_SQL = new RegExp(
  [
    "select\\b[^;]*?from\\b",
    "insert\\b[^;]*?into\\b",
    "update\\b[^;]*?set\\b",
    "delete\\b[^;]*?from\\b",
    "merge\\b[^;]*?(?:into|using)\\b",
    "with\\b[^;]*?as\\s*\\(",
    `(?:create|alter|drop)\\b[^;]*?(?:${OBJECTS})\\b`,
    "truncate\\b[^;]*?table\\b",
    "exec(?:ute)?\\b",
    "declare\\s+@",
    "language\\s*=\\s*sql\\b",
  ].join("|"),
  "i",
);
const CHAR_LITERAL = /'(?:\\.[^'\n]*|[^'\\\n])'/y;

/** A string literal's opening at the start: `$`s, `@`, quotes. */
const OPENING = /(\$*)(@?)(\$*)("{3,}|")/y;

interface Literal {
  /** Past the closing quotes. */
  end: number;
  /** Where the closing quotes start (the end of the text when unterminated). */
  close: number;
  /** The text, `[from, to)` runs between the holes. */
  parts: Array<[number, number]>;
  /** Interpolation holes, braces included. */
  holes: Array<[number, number]>;
  raw: boolean;
  verbatim: boolean;
}

/** The literal opening at `at`, or null when none does. */
function literal(doc: string, at: number): Literal | null {
  OPENING.lastIndex = at;
  const m = OPENING.exec(doc);
  if (!m || (m[1] && m[3])) return null;
  const dollars = (m[1] || m[3] || "").length;
  const verbatim = m[2] === "@";
  const quotes = m[4]!;
  const raw = quotes.length >= 3;
  if (raw && verbatim) return null;
  const quote = raw ? quotes : '"';
  const parts: Literal["parts"] = [];
  const holes: Literal["holes"] = [];
  let i = at + m[0].length;
  let from = i;
  while (i < doc.length) {
    const c = doc[i]!;
    if (!raw && !verbatim && c === "\n") break;
    if (!raw && !verbatim && c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') {
      if (verbatim && doc[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (doc.startsWith(quote, i)) {
        parts.push([from, i]);
        return { end: i + quote.length, close: i, parts, holes, raw, verbatim };
      }
    }
    if (dollars && c === "{") {
      const open = raw ? "{".repeat(dollars) : "{";
      if (!raw && doc[i + 1] === "{") {
        i += 2;
        continue;
      }
      if (doc.startsWith(open, i)) {
        parts.push([from, i]);
        const end = holeEnd(doc, i + open.length, raw ? "}".repeat(dollars) : "}");
        holes.push([i, end]);
        i = from = end;
        continue;
      }
    }
    i++;
  }
  parts.push([from, i]);
  return { end: i, close: i, parts, holes, raw, verbatim };
}

/** Past the hole's closing braces, skipping nested braces, strings and characters of its code. */
function holeEnd(doc: string, at: number, close: string): number {
  let depth = 0;
  let i = at;
  while (i < doc.length) {
    const c = doc[i]!;
    if (c === "\n" && close === "}" && depth === 0) return i;
    const nested = c === '"' || c === "$" || c === "@" ? literal(doc, i) : null;
    if (nested) {
      i = nested.end;
      continue;
    }
    if (c === "'") {
      i = charEnd(doc, i);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0 && doc.startsWith(close, i)) return i + close.length;
      depth--;
    }
    i++;
  }
  return i;
}

/** Past a character literal (`'x'`, `'\''`); a lone `'` is one character. */
function charEnd(doc: string, at: number): number {
  CHAR_LITERAL.lastIndex = at;
  return CHAR_LITERAL.exec(doc) ? CHAR_LITERAL.lastIndex : at + 1;
}

/**
 * A multi-line raw literal's text, line by line without the indentation of its closing quotes (not
 * part of the string): the runs of its parts, past each line's indentation, blank runs left out.
 */
function rawLines(doc: string, lit: Literal): Array<[number, number]> {
  const lineStart = doc.lastIndexOf("\n", lit.close - 1) + 1;
  const indent = /^[ \t]*$/.test(doc.slice(lineStart, lit.close)) ? lit.close - lineStart : 0;
  const out: Array<[number, number]> = [];
  for (const [f, t] of lit.parts) {
    let a = f;
    while (a < t) {
      const nl = doc.indexOf("\n", a);
      const b = nl < 0 || nl > t ? t : nl;
      let from = a;
      if (doc[a - 1] === "\n")
        while (from < b && from - a < indent && (doc[from] === " " || doc[from] === "\t")) from++;
      if (doc.slice(from, b).trim()) out.push([from, b]);
      a = b + 1;
    }
  }
  return out;
}

const ESCAPES: Record<string, string> = { "'": "'", '"': '"', "\\": "\\" };

/** The literal's text as SQL reads it, roughly: holes as `?`, escapes as spaces, `""` as `"`. */
function textOf(doc: string, lit: Literal): string {
  const text = lit.parts.map(([f, t]) => doc.slice(f, t)).join("?");
  if (lit.raw) return text;
  return lit.verbatim ? text.replace(/""/g, '"') : text.replace(/\\[\s\S]/g, " ");
}

/** Past the whitespace and comments at `at`; `marked` when one of the comments is `// language=sql`. */
function skipTrivia(doc: string, at: number): { at: number; marked: boolean } {
  let i = at;
  let marked = false;
  while (i < doc.length) {
    const c = doc[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") i++;
    else if (c === "/" && (doc[i + 1] === "/" || doc[i + 1] === "*")) {
      const line = doc[i + 1] === "/";
      const close = line ? doc.indexOf("\n", i) : doc.indexOf("*/", i + 2);
      const end = close < 0 ? doc.length : line ? close : close + 2;
      marked ||= LANGUAGE_SQL.test(doc.slice(i, end));
      i = end;
    } else break;
  }
  return { at: i, marked };
}

/** The literals joined to `first` by `+` (only whitespace and comments around it): one statement. */
function chainOf(doc: string, first: Literal): Literal[] {
  const chain = [first];
  for (;;) {
    const plus = skipTrivia(doc, chain.at(-1)!.end).at;
    if (doc[plus] !== "+" || doc[plus + 1] === "+" || doc[plus + 1] === "=") return chain;
    const next = literal(doc, skipTrivia(doc, plus + 1).at);
    if (!next) return chain;
    chain.push(next);
  }
}

/** Code after an injection comment that may stand before its literal: `var sql =`, `Run(`, `sql:`. */
const BEFORE_MARKED = /^[\w\s.<>,?:=(]*$/;

export function csharpSql(doc: string): EmbeddedSql | null {
  if (!MAY_HAVE_SQL.test(doc)) return null;
  let out: string[] | null = null;
  const segments: EmbeddedSql["segments"] = [];
  /** Where the last `// language=sql` comment ended (−1: none since the last literal). */
  let marked = -1;
  let i = 0;
  while (i < doc.length) {
    const c = doc[i]!;
    if (c === "/" && (doc[i + 1] === "/" || doc[i + 1] === "*")) {
      const trivia = skipTrivia(doc, i);
      if (trivia.marked) marked = trivia.at;
      i = Math.max(trivia.at, i + 1);
      continue;
    }
    if (c === "'") {
      i = charEnd(doc, i);
      continue;
    }
    // `@"…"` and `$"…"` start a literal; `@name` and a `$` elsewhere do not.
    const lit = c === '"' || c === "$" || c === "@" ? literal(doc, i) : null;
    if (!lit) {
      i++;
      continue;
    }
    const start = i;
    const chain = chainOf(doc, lit);
    const last = chain.at(-1)!;
    i = last.end;
    const sql =
      (marked >= 0 && BEFORE_MARKED.test(doc.slice(marked, start))) ||
      SQL_TEXT.test(chain.map((l) => textOf(doc, l)).join(" "));
    marked = -1;
    if (!sql) continue;
    out ??= doc.replace(/[^\n]/g, " ").split("");
    for (const l of chain) {
      for (const [f, t] of l.raw ? rawLines(doc, l) : l.parts) {
        for (let k = f; k < t; k++) {
          const ch = doc[k]!;
          if (!l.raw && !l.verbatim && ch === "\\") {
            // `\'` reads as `'`, `\n` and the like as a space.
            out[k] = ESCAPES[doc[k + 1] ?? ""] ?? " ";
            k++;
            continue;
          }
          if (l.verbatim && ch === '"') {
            // `""` stands for one quote.
            out[k] = '"';
            k++;
            continue;
          }
          out[k] = ch;
        }
        if (t > f) segments.push({ from: f, to: t });
      }
      for (const [f] of l.holes) out[f] = "?";
    }
    if (last.close < doc.length && doc[last.close] !== "\n") out[last.close] = ";";
  }
  return out && segments.length ? { text: out.join(""), segments } : null;
}
