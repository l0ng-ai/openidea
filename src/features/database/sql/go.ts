/**
 * The SQL of a Go file: every interpreted `"…"` and raw string whose text has the structure of an
 * SQL statement (see `statements`), or that a `// language=sql` comment marks. Error, log and test
 * names (`"delete from storage: %w"`) stay strings. Strings joined by `+` are one statement. As in
 * `csharp`, everything else is blanked out and offsets are the file's own; a Go operand among the
 * strings and a fmt verb read as `?`, and the last closing quote as the `;` ending the statement.
 */
import type { EmbeddedSql } from "./embedded";
import { lex } from "./lexer";
import { SQL_IDS, STATEMENTS } from "./statements";

/** What a literal that may be SQL starts with: a statement's first word, a SQL comment or an escape. */
const START =
  "\\s*(?:(?:select|insert|update|delete|merge|with|create|alter|drop|truncate|exec|execute|declare)\\b|--|/\\*|\\\\)";
const STARTS_SQL = new RegExp(START, "iy");
const STATEMENT = new RegExp(STATEMENTS.join("|"), "iy");
const SQL_ID = new RegExp(`^(?:${SQL_IDS})$`, "i");
/** Without one of these no literal of the file is SQL, and it is read once with no copy of the text. */
const MAY_HAVE_SQL = new RegExp(`["\`]${START}|language\\s*=\\s*(?:${SQL_IDS})\\b`, "i");

const LANGUAGE = /^(?:\/\/|\/\*+)\s*language\s*=\s*([\w.+#-]+)/;
/**
 * Code after an injection comment that may stand before its literal, within one Go statement: `query :=`,
 * `db.Query(context.Background(),`. A line break goes on with the statement only after an operator or `(`.
 */
const BEFORE_MARKED = /^\s*(?:[\p{L}\p{N}_ \t.:*&[\]]|[(,=+{](?:[ \t\r]*\n)?|\)(?=\s*,))*$/u;

/** Comments, quotes and brackets: all that matters outside the literals. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|["'`(){}]/g;
const TRIVIA = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const SQL_TRIVIA = /(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)*/y;

const QUOTED = /"(?:[^"\\\n]|\\.)*"|`[^`]*`|'(?:[^'\\\n]|\\.)*'/.source;
const ARGUMENTS = `\\((?:[^()"'\`\\n]|${QUOTED}|\\((?:[^()"'\`\\n]|${QUOTED})*\\))*\\)`;
/** A Go operand joined to a literal: a name with its selectors, calls and indexes. */
const OPERAND = new RegExp(
  `[\\p{L}_][\\p{L}\\p{N}_]*(?:\\.[\\p{L}_][\\p{L}\\p{N}_]*|${ARGUMENTS}|\\[[^\\]\\n]{0,200}\\])*`,
  "uy",
);

/** Calls whose strings are messages and names. */
const MESSAGE_CALL =
  /^(?:panic|\w*errors\.(?:New|Wrapf?|WithMessagef?)|(?:t|b|tb)\.(?:Run|Skipf?))$|(?:^|\.)(?:Panic|Fatal|Error|Warn|Warning|Info|Debug|Trace|Print|Log)(?:ln|f|w|Context)?$/;
/** A field holding a name or a message, as in the cases of a table test. */
const MESSAGE_FIELD = /\b(?:name|title|desc|description|msg|message|short|long|usage|help)\s*:\s*$/i;
/** The end of a message with the error after it. */
const MESSAGE_END = /:\s*\??\s*$/;

/** A fmt verb with the rest of the name it starts (`%s_events`). */
const VERB = /%(?:\[\d+\])?[+#-]*\d*(?:\.\d+)?(?:w\b|[vTtbcdoOqxXUeEfFgGsp]\w*)/y;
const ESCAPE = /\\(?:u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{2}|[0-7]{3}|[^\n])/g;
const WORD = /[\p{L}\p{N}_]/u;

export interface GoSqlSegment {
  from: number;
  to: number;
  /** A raw string: no escapes, and no backtick in it. */
  raw: boolean;
}

/** The SQL of a Go file; `guessed`: the statements no injection comment marks, taken by their structure. */
export interface GoSql extends EmbeddedSql {
  segments: GoSqlSegment[];
  statements: Array<{ from: number; to: number }>;
  guessed: Array<{ from: number; to: number }>;
}

const blank = (text: string) => text.replace(/[^\n]+/g, (run) => " ".repeat(run.length));

/** Past what sticky `pattern` matches at `at`. */
function skip(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** Where the literal or rune opening at `at` closes; an unterminated one ends with its line, a raw one with the file. */
function closeOf(doc: string, at: number): number {
  const quote = doc[at]!;
  if (quote === "`") {
    const close = doc.indexOf(quote, at + 1);
    return close < 0 ? doc.length : close;
  }
  let i = at + 1;
  while (i < doc.length && doc[i] !== quote && doc[i] !== "\n") i += doc[i] === "\\" && doc[i + 1] !== "\n" ? 2 : 1;
  return Math.min(i, doc.length);
}

/** The character an escape sequence stands for, a control character as a space. */
function unescape(seq: string): string {
  if (seq === "\\n") return "\n";
  if (seq.length === 2) return seq === '\\"' || seq === "\\\\" ? seq[1]! : " ";
  const code = /^\\[0-7]/.test(seq) ? Number.parseInt(seq.slice(1), 8) : Number.parseInt(seq.slice(2), 16);
  return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
}

/** A literal's text as SQL reads it, as long as in the file: an escape is its character, next to the word it belongs to. */
function textOf(doc: string, { from, to, raw }: GoSqlSegment): string {
  const text = doc.slice(from, to);
  if (raw) return text;
  return text.replace(ESCAPE, (seq: string, at: number) => {
    const ch = unescape(seq);
    return WORD.test(text[at + seq.length] ?? "") ? ch.padStart(seq.length) : ch.padEnd(seq.length);
  });
}

/** The literal opening at `at` with what `+` joins to it: one text, as long as in the file, and the literals in it. */
function chainAt(doc: string, at: number): { text: string; segments: GoSqlSegment[]; end: number } {
  const segments: GoSqlSegment[] = [];
  let text = "";
  let i = at;
  let end = at;
  for (;;) {
    const c = doc[i];
    const done = at + 1 + text.length;
    if (c === '"' || c === "`") {
      const segment = { from: i + 1, to: closeOf(doc, i), raw: c === "`" };
      text += blank(doc.slice(done, segment.from)) + textOf(doc, segment);
      segments.push(segment);
      end = segment.to + 1;
      if (doc[segment.to] !== c) break;
    } else {
      const past = skip(OPERAND, doc, i);
      if (past === i) break;
      end = past;
      text += `${blank(doc.slice(done, i))}?`;
    }
    const plus = skip(TRIVIA, doc, end);
    if (doc[plus] !== "+" || doc[plus + 1] === "+" || doc[plus + 1] === "=") break;
    i = skip(TRIVIA, doc, plus + 1);
  }
  return { text, segments, end };
}

/**
 * The fmt verbs of a template, but not a `%` in SQL quotes (`LIKE '%x%'`), as `?`.
 * Null for an error's `%w`, unless a comment says it is SQL.
 */
function withoutVerbs(text: string, marked: boolean): string | null {
  if (!text.includes("%")) return text;
  let out = "";
  for (const { from, text: token } of lex(text, "postgres").tokens) {
    if (token !== "%" || from < out.length || text[from - 1] === "%") continue;
    const end = skip(VERB, text, from);
    if (end === from) continue;
    if (!marked && text.slice(from, end) === "%w") return null;
    out += text.slice(out.length, from) + "?".padEnd(end - from);
  }
  return out + text.slice(out.length);
}

/** The code right before a bracket: the callee, `struct` or nothing. */
function wordBefore(doc: string, at: number): string {
  let to = at;
  while (doc[to - 1] === " ") to--;
  let from = to;
  while (from && /[\w.]/.test(doc[from - 1]!)) from--;
  return doc.slice(from, to);
}

export function goSql(doc: string): GoSql | null {
  if (!MAY_HAVE_SQL.test(doc)) return null;
  const segments: GoSqlSegment[] = [];
  const statements: GoSql["statements"] = [];
  const guessed: GoSql["guessed"] = [];
  let out = "";
  /** The last `// language=` comment, until the next literal. */
  let comment: { end: number; sql: boolean } | null = null;
  /** What stands before each open bracket. */
  const scopes: string[] = [];
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(doc); m; m = TOKEN.exec(doc)) {
    const token = m[0];
    if (token === "(" || token === "{") scopes.push(wordBefore(doc, m.index));
    else if (token === ")" || token === "}") scopes.pop();
    else if (token[0] === "/") {
      const id = LANGUAGE.exec(token)?.[1];
      if (id) comment = { end: TOKEN.lastIndex, sql: SQL_ID.test(id) };
      else if (comment && !doc.slice(comment.end, m.index).trim()) comment.end = TOKEN.lastIndex;
    } else {
      TOKEN.lastIndex = closeOf(doc, m.index) + 1;
      if (token === "'") continue;
      const from = m.index + 1;
      /** Whether a comment says the literal is SQL; null without one. */
      const marked = comment && BEFORE_MARKED.test(doc.slice(comment.end, m.index)) ? comment.sql : null;
      comment = null;
      const scope = scopes.at(-1) ?? "";
      if (scope === "struct") continue;
      if (marked === null) {
        if (skip(STARTS_SQL, doc, from) === from || MESSAGE_CALL.test(scope)) continue;
        if (MESSAGE_FIELD.test(doc.slice(Math.max(0, m.index - 40), m.index))) continue;
      }
      const chain = chainAt(doc, m.index);
      TOKEN.lastIndex = chain.end;
      if (marked === false) continue;
      const text = withoutVerbs(chain.text, !!marked);
      if (text === null) continue;
      if (!marked) {
        const start = skip(SQL_TRIVIA, text, 0);
        if (skip(STATEMENT, text, start) === start || MESSAGE_END.test(text)) continue;
      }
      // The next character ends the statement; an unterminated literal's is on a later line.
      let end = from + text.length;
      while (doc[end] === "\n") end++;
      out += blank(doc.slice(out.length, from)) + text + blank(doc.slice(from + text.length, end));
      if (end < doc.length) out += ";";
      for (const s of chain.segments) if (s.to > s.from) segments.push(s);
      statements.push({ from, to: out.length });
      if (!marked) guessed.push({ from, to: chain.segments.at(-1)!.to });
    }
  }
  return segments.length ? { text: out + blank(doc.slice(out.length)), segments, statements, guessed } : null;
}

/**
 * Completion text as the literal at `pos` writes it: an interpreted one escapes quotes and
 * backslashes and takes no line break; a raw one has no backtick, so a name in them is joined to it.
 */
export function escapeForGo(sql: GoSql, pos: number, text: string): string {
  const segment = sql.segments.find((s) => pos >= s.from && pos <= s.to);
  if (!segment) return text;
  if (segment.raw && !text.includes("`")) return text;
  const interpreted = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", " ");
  return segment.raw ? `\` + "${interpreted}" + \`` : interpreted;
}
