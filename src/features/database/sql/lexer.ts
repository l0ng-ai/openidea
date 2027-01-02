/**
 * SQL tokens for completion and resolution: words, quoted identifiers, string
 * literals, numbers and punctuation, with comments and whitespace dropped.
 * Dialect-aware (MySQL backticks / `#` comments / backslash escapes,
 * PostgreSQL dollar quoting / `E''` strings / nested comments, SQL Server and SQLite `[names]`,
 * Snowflake `$$` strings / `//` comments / stages / variant paths). Offsets are UTF-16, like the
 * editor's. Literals and comments end where `split.rs` of ide-db ends them: the unsafe-statement
 * check reads the statements it cuts.
 */
import { sqlWordUpper, type SqlDriver } from "./dialect";

export type TokenKind = "word" | "quoted" | "string" | "number" | "param" | "punct";

export interface Token {
  kind: TokenKind;
  /** Source text (quotes included for `quoted` / `string`). */
  text: string;
  from: number;
  to: number;
  /** Upper-cased `text` of words, for keyword checks. */
  upper: string;
  value?: string;
}

export interface Lexed {
  tokens: Token[];
  /** Comments; a caret at `to` is still inside line comments and unterminated block comments. */
  comments: Array<{ from: number; to: number; open: boolean }>;
}

const WORD_START = /[\p{L}_]/u;
const WORD_PART = /[\p{L}\p{N}_$]/u;
const STAGE_START = /[\p{L}_~%"]/u;
const STAGE_END = /[\s(),;']/;
const PATH_OWNER = /[\p{L}\p{N}_$)\]"']/u;
const TWO_CHAR = new Set(["::", "<=", ">=", "<>", "!=", "||", "->", "=>", ":="]);
const POSTGRES_TWO_CHAR = new Set(["&&", "@>", "<@", "?|", "?&"]);

const ORACLE_QUOTE_PAIRS: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };

function blockCommentEnd(text: string, from: number, nested: boolean): number {
  const end = text.indexOf("*/", from);
  if (!nested || end < 0) return end;
  const inner = text.indexOf("/*", from);
  if (inner < 0 || inner >= end) return end;

  let depth = 2;
  for (let i = inner + 2; i + 1 < text.length; i++) {
    if (text.startsWith("/*", i)) {
      depth++;
      i++;
    } else if (text.startsWith("*/", i)) {
      if (--depth === 0) return i;
      i++;
    }
  }
  return -1;
}

/** What must follow `--` for MySQL to read a comment. */
const blankOrControl = (c: string | undefined) => c === undefined || c <= " " || c === "\x7f";

export function lex(text: string, driver: SqlDriver = "sqlite"): Lexed {
  const mysql = driver === "mysql";
  const clickhouse = driver === "clickhouse";
  const snowflake = driver === "snowflake";
  const duckdb = driver === "duckdb";
  const postgres = driver === "postgres";
  const sqlite = driver === "sqlite";
  const sqlServer = driver === "sqlServer";
  const tokens: Token[] = [];
  const comments: Lexed["comments"] = [];
  const n = text.length;
  let i = 0;
  const push = (kind: TokenKind, from: number, to: number) => {
    const t = text.slice(from, to);
    tokens.push({
      kind,
      text: t,
      from,
      to,
      upper: kind === "word" ? sqlWordUpper(t, driver) : t,
      ...(kind === "quoted" && clickhouse
        ? { value: t.slice(1, t.endsWith(t[0]!) ? -1 : undefined).replace(/\\([\\'"`])/g, "$1") }
        : {}),
    });
  };
  /** End of a quoted run starting at `i` (closing char doubled = escaped). */
  const quoted = (start: number, close: string, backslash: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const c = text[j]!;
      if (backslash && c === "\\") j += 2;
      else if (c === close) {
        if (text[j + 1] === close) j += 2;
        else return j + 1;
      } else j++;
    }
    return n;
  };
  while (i < n) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
    } else if (
      (c === "-" && next === "-" && (!mysql || blankOrControl(text[i + 2]))) ||
      (c === "#" && mysql) ||
      (c === "/" && next === "/" && snowflake)
    ) {
      const end = text.indexOf("\n", i);
      const to = end < 0 ? n : end;
      comments.push({ from: i, to, open: true });
      i = to;
    } else if (c === "/" && next === "*") {
      const end = blockCommentEnd(text, i + 2, postgres || sqlServer || duckdb);
      const to = end < 0 ? n : end + 2;
      comments.push({ from: i, to, open: end < 0 });
      i = to;
    } else if ((postgres || duckdb) && (c === "E" || c === "e") && next === "'") {
      const to = quoted(i + 1, "'", true);
      push("string", i, to);
      i = to;
    } else if (c === "'") {
      const to = quoted(i, "'", mysql || clickhouse || snowflake);
      push("string", i, to);
      i = to;
    } else if (c === '"') {
      const to = quoted(i, '"', mysql || clickhouse);
      push(mysql ? "string" : "quoted", i, to);
      i = to;
    } else if (c === "`" && (mysql || clickhouse || sqlite)) {
      const to = quoted(i, "`", clickhouse);
      push("quoted", i, to);
      i = to;
    } else if (c === "[" && (sqlite || sqlServer) && text.includes("]", i)) {
      // An unclosed bracket (a name being typed) must not swallow the rest of the text.
      const to = sqlServer ? quoted(i, "]", false) : text.indexOf("]", i) + 1;
      push("quoted", i, to);
      i = to;
    } else if (c === "$" && (postgres || duckdb)) {
      const m = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(text.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const close = text.indexOf(tag, i + tag.length);
        const to = close < 0 ? n : close + tag.length;
        push("string", i, to);
        i = to;
      } else {
        // `$1` (positional) — and, in DuckDB, `$name` (named) parameters.
        let j = i + 1;
        while (j < n && (/\d/.test(text[j]!) || (duckdb && WORD_PART.test(text[j]!)))) j++;
        push("param", i, j);
        i = j;
      }
    } else if (c === "$" && snowflake) {
      if (next === "$") {
        const close = text.indexOf("$$", i + 2);
        const to = close < 0 ? n : close + 2;
        push("string", i, to);
        i = to;
      } else {
        // `$1` (positional column) / `$name` (session variable).
        let j = i + 1;
        while (j < n && WORD_PART.test(text[j]!)) j++;
        push(j > i + 1 ? "param" : "punct", i, j);
        i = j;
      }
    } else if (c === "@" && snowflake && next !== undefined && STAGE_START.test(next)) {
      // A stage reference with its path: `@stage/dir/file.csv`, `@~/x`, `@%table`.
      let j = i + 1;
      while (j < n && !STAGE_END.test(text[j]!)) j++;
      push("param", i, j);
      i = j;
    } else if (/\d/.test(c) || (c === "." && next !== undefined && /\d/.test(next))) {
      let j = i + 1;
      while (j < n && /[\d.eE_xXa-fA-F]/.test(text[j]!)) j++;
      push("number", i, j);
      i = j;
    } else if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < n && WORD_PART.test(text[j]!)) j++;
      const delim = text[j + 1];
      if (driver === "oracle" && text[j] === "'" && delim && !/\s/.test(delim) && /^n?q$/i.test(text.slice(i, j))) {
        const close = text.indexOf((ORACLE_QUOTE_PAIRS[delim] ?? delim) + "'", j + 2);
        j = close < 0 ? n : close + 2;
        push("string", i, j);
      } else if (snowflake && text.startsWith("://", j)) {
        // A location of PUT / GET (`file:///tmp/data.csv`): one token, and its `//` no comment.
        while (j < n && !STAGE_END.test(text[j]!)) j++;
        push("param", i, j);
      } else push("word", i, j);
      i = j;
    } else if (
      (c === "?" || c === ":" || c === "@") &&
      next !== undefined &&
      WORD_START.test(next) &&
      !(c === ":" && text[i - 1] === ":") &&
      // Snowflake `col:path` (also after `)`, `]` and quotes) reads a VARIANT.
      !(c === ":" && snowflake && i > 0 && PATH_OWNER.test(text[i - 1]!))
    ) {
      let j = i + 1;
      while (j < n && WORD_PART.test(text[j]!)) j++;
      push("param", i, j);
      i = j;
    } else {
      const two = text.slice(i, i + 2);
      const pair = TWO_CHAR.has(two) || (postgres && POSTGRES_TWO_CHAR.has(two)) || (duckdb && two === "//");
      const len = two === "->" && text[i + 2] === ">" ? 3 : pair ? 2 : 1;
      push("punct", i, i + len);
      i += len;
    }
  }
  return { tokens, comments };
}

/** Last item in a sorted `from`-ordered array with `item.from < pos`, or `undefined`. */
function lastBefore<T extends { from: number }>(items: readonly T[], pos: number): T | undefined {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid]!.from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? items[lo - 1] : undefined;
}

/**
 * Whether `pos` lies inside a string literal, quoted identifier or comment (not at its edge).
 * Not inside `[name]`: names are completed there.
 */
export function inLiteral(lexed: Lexed, pos: number): "string" | "quoted" | "comment" | null {
  const c = lastBefore(lexed.comments, pos);
  if (c && (pos < c.to || (c.open && pos === c.to))) return "comment";
  const t = lastBefore(lexed.tokens, pos);
  if (t && t.text[0] !== "[" && (t.kind === "string" || t.kind === "quoted") && (pos < t.to || !closed(t)))
    return t.kind;
  return null;
}

/** The string literal around `pos`, not at its edge. */
export function stringAt(lexed: Lexed, pos: number): Token | null {
  const t = lastBefore(lexed.tokens, pos);
  return t?.kind === "string" && (pos < t.to || !closed(t)) ? t : null;
}

/** Whether a quoted token has its closing quote. */
function closed(t: Token): boolean {
  if (t.text.length < 2) return false;
  const open = t.text[0]!;
  if ((open === "E" || open === "e") && t.text[1] === "'") return t.text.length > 2 && t.text.endsWith("'");
  if (open === "$") {
    const tag = /^\$[\p{L}\p{N}_]*\$/u.exec(t.text)?.[0] ?? "$";
    return t.text.length >= tag.length * 2 && t.text.endsWith(tag);
  }
  return t.text.endsWith(open);
}

/** The identifier a word / quoted token names (quotes removed, doubled quotes collapsed). */
export function identName(t: Token): string {
  if (t.kind !== "quoted") return t.text;
  if (t.value !== undefined) return t.value;
  const q = t.text[0] === "[" ? "]" : t.text[0]!;
  const body = t.text.endsWith(q) && t.text.length > 1 ? t.text.slice(1, -1) : t.text.slice(1);
  return body.split(q + q).join(q);
}
