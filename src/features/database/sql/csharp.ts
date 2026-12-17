/**
 * The SQL of a C# file, as Rider injects it: every string literal (regular, verbatim `@"…"`,
 * interpolated `$"…"` and raw `"""…"""`) whose text has the structure of an SQL statement
 * (`SELECT … FROM`, `INSERT INTO`, `UPDATE t SET`, `WITH x AS (`…; a leading word alone is prose),
 * or that a `// language=sql` (Roslyn: `// lang=sql`) comment marks. Literals joined by `+` are one
 * statement. Everything else is blanked out with spaces (line breaks kept), so offsets are the file's own; an
 * interpolation hole reads as `?`, an escape sequence as the character it stands for (a control
 * character as a space), and the last literal's closing quote as the `;` ending the statement.
 */
import type { EmbeddedSql } from "./embedded";

/** A table or procedure name as written, with `?` for a hole. */
const NAME = '[\\w.\\[\\]"`@#$?]+';
const OBJECTS = "table|view|index|procedure|proc|function|trigger|schema|database|sequence|type";
/** The end of the text: a statement typed so far, for completion to name what comes next. */
const END = "\\s*$";
/** A word of prose where SQL names a table: `Select a file from the list`, `Insert into the list`. */
const PROSE = "(?!(?:the|a|an|this|that|these|those|your|my|our|its|their|which|each|every|all)\\b)";
/**
 * A statement's opening word with what makes it SQL, not prose: its partner word followed by a
 * name, a subquery or a column list as SQL has it there (or nothing yet, while it is typed).
 */
const STATEMENTS = [
  `select\\b[\\s\\S]*?\\bfrom(?:${END}|\\s*\\(|\\s+${PROSE}${NAME})`,
  `insert\\s+into(?:${END}|\\s+${PROSE}${NAME}(?:${END}|\\s*\\(|\\s+(?:values|select|default\\s+values|output|exec|execute|with)\\b))`,
  `update\\s+${NAME}\\s+set(?:${END}|\\s+${NAME}\\s*=)`,
  `delete\\s+(?:${NAME}\\s+)?from(?:${END}|\\s+${PROSE}${NAME})`,
  `merge\\s+(?:into\\b|${NAME}(?:\\s+(?:as\\s+)?\\w+)?\\s+using\\b)`,
  `with\\s+(?:recursive\\s+)?${NAME}\\s*(?:\\([^)]*\\)\\s*)?as\\s*\\(`,
  `(?:create|alter|drop)\\s+(?:or\\s+(?:replace|alter)\\s+)?(?:(?:unique|clustered|nonclustered|temporary|temp)\\s+)*(?:${OBJECTS})\\b`,
  "truncate\\s+table\\b",
  // A procedure: qualified, with an underscore or bracketed, else followed by a parameter or `;`.
  "(?:exec|execute)\\s*\\(",
  `(?:exec|execute)\\s+(?:@\\w+\\s*=\\s*)?(?:[\\w\\[\\]"]+\\.[\\w.\\[\\]"]+|\\w*_\\w*\\b|\\[[^\\]]+\\]|\\w+\\s*[;@])`,
  "declare\\s+@\\w",
];
/** Whitespace and SQL comments before a statement. */
const LEAD = "^(?:\\s|--[^\\n]*|/\\*[\\s\\S]*?\\*/)*";
/** A literal's text is SQL: a statement, after whitespace and SQL comments. */
const SQL_TEXT = new RegExp(`${LEAD}(?:${STATEMENTS.join("|")})`, "i");
/**
 * The ids of SQL after `language=`: the SQL ones the editor completes there and IntelliJ's own
 * (`GenericSQL`, `SQLServer`, `Oracle`), its dialect left to the file's data source.
 */
const SQL_IDS = "sql|genericsql|postgresql|mysql|mariadb|sqlite|tsql|sqlserver|plsql|oracle";
/** An injection comment, a line or a block one: Rider's `// language=sql`, or Roslyn's `// lang=sql`. */
const LANGUAGE_SQL = new RegExp(`^(?://|/\\*)\\s*lang(?:uage)?\\s*=\\s*(?:${SQL_IDS})(?![\\w.+#-])`, "i");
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
    `lang(?:uage)?\\s*=\\s*(?:${SQL_IDS})(?![\\w.+#-])`,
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
  /** The `$`s of an interpolated literal: as many braces open a raw one's hole. */
  dollars: number;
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
      // A backslash ending the line escapes nothing: the literal is unterminated there.
      if (doc[i + 1] === "\n") break;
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
        return { end: i + quote.length, close: i, parts, holes, raw, verbatim, dollars };
      }
    }
    if (dollars && c === "{") {
      if (!raw && doc[i + 1] === "{") {
        i += 2;
        continue;
      }
      // In a raw literal the last `$`-count braces of a run open the hole; those before are text.
      let run = 1;
      if (raw) while (doc[i + run] === "{") run++;
      if (run < dollars) {
        i += run;
        continue;
      }
      const open = i + run - (raw ? dollars : 1);
      parts.push([from, open]);
      const end = holeEnd(doc, i + run, raw ? "}".repeat(dollars) : "}");
      holes.push([open, end]);
      i = from = end;
      continue;
    }
    i++;
  }
  parts.push([from, i]);
  return { end: i, close: i, parts, holes, raw, verbatim, dollars };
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

/** An escape sequence of a regular literal: `\\uXXXX`, `\\UXXXXXXXX`, `\\x` and up to four hex digits, or one character. */
const ESCAPE = /\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{1,4}|[\s\S])/y;
const SIMPLE_ESCAPES: Record<string, string> = { "'": "'", '"': '"', "\\": "\\", "0": " " };

/** The character escape `seq` stands for, as SQL reads it: a control character or a line break as a space. */
function unescape(seq: string): string {
  const code = /^\\[uUx]/.test(seq) ? Number.parseInt(seq.slice(2), 16) : null;
  if (code === null) return SIMPLE_ESCAPES[seq[1] ?? ""] ?? " ";
  // `\U` past the Basic Multilingual Plane is two UTF-16 units: no room in one character's place.
  return code >= 0x20 && code <= 0xffff ? String.fromCharCode(code) : " ";
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * The text of a literal's run `[from, to)` as SQL reads it, into `out` at the same offsets: an
 * escape sequence as its character, `""` (verbatim) as `"`, `{{` and `}}` (interpolated) as one
 * brace. A character standing for several goes next to the text it belongs to: at the end of its
 * sequence when a word follows (an opening quote), else at the start, so `\\"Users\\"` reads `"Users"`.
 */
function writeRun(doc: string, lit: Literal, from: number, to: number, out: string[]) {
  const put = (at: number, length: number, ch: string) => {
    for (let k = at; k < at + length; k++) out[k] = " ";
    out[WORD.test(doc[at + length] ?? "") ? at + length - 1 : at] = ch;
  };
  for (let k = from; k < to; k++) {
    const ch = doc[k]!;
    if (lit.raw) {
      out[k] = ch;
      continue;
    }
    if (!lit.verbatim && ch === "\\" && k + 1 < to) {
      ESCAPE.lastIndex = k;
      const seq = ESCAPE.exec(doc)![0].slice(0, to - k);
      put(k, seq.length, unescape(seq));
      k += seq.length - 1;
      continue;
    }
    if (lit.verbatim && ch === '"' && doc[k + 1] === '"' && k + 1 < to) {
      put(k, 2, '"');
      k++;
      continue;
    }
    if (lit.dollars && (ch === "{" || ch === "}") && doc[k + 1] === ch && k + 1 < to) {
      put(k, 2, ch);
      k++;
      continue;
    }
    out[k] = ch;
  }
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

/** How a literal quotes its text: what completion has to escape in it. */
export type CSharpLiteralKind = "regular" | "verbatim" | "raw";

export interface CSharpSqlSegment {
  from: number;
  to: number;
  kind: CSharpLiteralKind;
  /** `$"…"`: a brace is doubled. */
  interpolated: boolean;
}

/** The SQL of a C# file; `guessed`: the statements no injection comment marks, taken by their structure. */
export interface CSharpSql extends EmbeddedSql {
  segments: CSharpSqlSegment[];
  statements: Array<{ from: number; to: number }>;
  guessed: Array<{ from: number; to: number }>;
}

export function csharpSql(doc: string): CSharpSql | null {
  if (!MAY_HAVE_SQL.test(doc)) return null;
  let out: string[] | null = null;
  const segments: CSharpSqlSegment[] = [];
  const guessed: Array<{ from: number; to: number }> = [];
  const statements: Array<{ from: number; to: number }> = [];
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
    const isMarked = marked >= 0 && BEFORE_MARKED.test(doc.slice(marked, start));
    marked = -1;
    // Most literals have no statement word and partner at all: they are passed over unwritten.
    if (!isMarked && !MAY_HAVE_SQL.test(doc.slice(start, last.end))) continue;
    // The statement's text as the SQL tools get it decides whether it is SQL; prose is blanked again.
    const text = (out ??= doc.replace(/[^\n]/g, " ").split(""));
    const runs: CSharpSqlSegment[] = [];
    for (const l of chain) {
      const kind: CSharpLiteralKind = l.raw ? "raw" : l.verbatim ? "verbatim" : "regular";
      const interpolated = l.dollars > 0;
      for (const [f, t] of l.raw ? rawLines(doc, l) : l.parts) {
        writeRun(doc, l, f, t, text);
        if (t > f) runs.push({ from: f, to: t, kind, interpolated });
      }
      for (const [f] of l.holes) text[f] = "?";
    }
    if (!isMarked && !SQL_TEXT.test(text.slice(start, last.end).join(""))) {
      // Only what was written: the `;` ending an unterminated statement above may sit in this range.
      const blank = (f: number, t: number) => {
        for (let k = f; k < t; k++) if (text[k] !== "\n") text[k] = " ";
      };
      for (const r of runs) blank(r.from, r.to);
      for (const l of chain) for (const [f] of l.holes) blank(f, f + 1);
      continue;
    }
    const firstSegment = segments.length;
    segments.push(...runs);
    // The statement ends at the last closing quote; an unterminated literal ends at its line, so
    // the next line (code, blanked) carries the `;` and a statement below stays its own.
    let end = last.close;
    while (doc[end] === "\n") end++;
    if (end < doc.length) text[end] = ";";
    if (segments.length > firstSegment) {
      const from = segments[firstSegment]!.from;
      statements.push({ from, to: end < doc.length ? end + 1 : doc.length });
      if (!isMarked) guessed.push({ from, to: segments.at(-1)!.to });
    }
  }
  return out && segments.length ? { text: out.join(""), segments, statements, guessed } : null;
}

/**
 * Completion text as the literal at `pos` writes it: a regular one escapes quotes and backslashes
 * and takes no line break, a verbatim one doubles its quotes, an interpolated one its braces; a raw
 * one takes the text as it is.
 */
export function escapeForCSharp(sql: CSharpSql, pos: number, text: string): string {
  const segment = sql.segments.find((s) => pos >= s.from && pos <= s.to);
  if (!segment || segment.kind === "raw") return text;
  let out = text;
  if (segment.kind === "regular") out = out.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", " ");
  else out = out.replaceAll('"', '""');
  return segment.interpolated ? out.replaceAll("{", "{{").replaceAll("}", "}}") : out;
}
