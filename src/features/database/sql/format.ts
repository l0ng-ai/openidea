/**
 * Reformat Code for SQL, laid out like IDEA's default SQL code style: clauses
 * on their own lines, select / set / values items one per line aligned after
 * their keyword, joins indented under FROM, AND / OR of WHERE right-aligned,
 * subqueries aligned after their parenthesis, CREATE TABLE bodies one
 * definition per line. Comments are kept, and keywords and unquoted identifiers
 * take the case of Code Style › SQL › Case; each statement is replaced on its
 * own, so text between statements is left alone. So are the client commands
 * SQL Server's `GO`, SQL*Plus's `/` and MySQL's `DELIMITER` (lines of their own
 * that end the statement before them); after `DELIMITER x`, statements end at `x`.
 */
import type { SqlCaseStyle, SqlWordCase, SqlWrapping } from "@/platform/editorSettings";
import {
  CLAUSE_WORDS,
  isReserved,
  joinKeywords,
  predicateKeywords,
  sqlWordUpper,
  statementStarters,
  type SqlDriver,
} from "./dialect";
import { lex, type Token } from "./lexer";

type SqlFormatStyle = SqlCaseStyle & Partial<SqlWrapping> & { hardWrapAt?: number };

export interface SqlEdit {
  from: number;
  to: number;
  insert: string;
}

interface Item {
  kind: Token["kind"] | "comment";
  text: string;
  upper: string;
  from: number;
  to: number;
}

/** Edits formatting every statement (or those overlapping `range`). */
export function formatSql(
  text: string,
  driver: SqlDriver,
  range: { from: number; to: number } | null = null,
  style: SqlFormatStyle = KEEP_CASE,
): SqlEdit[] {
  const lexed = lex(text, driver);
  const items: Item[] = [
    ...lexed.tokens,
    ...lexed.comments.map((c) => ({
      kind: "comment" as const,
      text: text.slice(c.from, c.to),
      upper: "",
      from: c.from,
      to: c.to,
    })),
  ].sort((a, b) => a.from - b.from);

  const edits: SqlEdit[] = [];
  let statement: Item[] = [];
  const flush = () => {
    const done = statement;
    statement = [];
    // Comments before a statement stay where they are.
    const a = done.findIndex((it) => it.kind !== "comment");
    if (a < 0) return;
    const first = done[a]!;
    const last = done.at(-1)!;
    if (range && (last.to < range.from || first.from > range.to)) return;
    const lead = text.slice(lineStart(text, first.from), first.from);
    const indent = /^[ \t]*$/.test(lead) ? lead : "";
    edits.push({ from: first.from, to: last.to, insert: formatStatement(done.slice(a), text, indent, driver, style) });
  };
  let depth = 0;
  let delimiter = ";";
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const afterSeparator = separatorEnd(text, items, i, driver);
    if (afterSeparator >= 0) {
      flush();
      depth = 0;
      i = afterSeparator - 1;
      continue;
    }
    const command =
      driver === "mysql" && statement.every((s) => s.kind === "comment") ? delimiterCommand(text, items, i) : null;
    if (command) {
      statement = [];
      delimiter = command.delimiter;
      i = command.next - 1;
      continue;
    }
    if (delimiter !== ";" && it.kind !== "comment") {
      // One statement up to the delimiter, `;` of a routine body included; the delimiter stays as written.
      const end = delimiterAt(text, items, i, delimiter);
      let j = i;
      for (; j < items.length && items[j]!.to <= end; j++) statement.push(items[j]!);
      // `end$$`: the delimiter ends a word.
      if (j < items.length && items[j]!.from < end) statement.push(part(items[j]!, items[j]!.from, end, text, driver));
      flush();
      const resume = end + delimiter.length;
      while (j < items.length && items[j]!.to <= resume) j++;
      if (j < items.length && items[j]!.from < resume) items[j] = part(items[j]!, resume, items[j]!.to, text, driver);
      i = j - 1;
      continue;
    }
    statement.push(it);
    if (it.kind === "punct" && it.text === "(") depth++;
    else if (it.kind === "punct" && it.text === ")") depth = Math.max(0, depth - 1);
    else if (it.kind === "punct" && it.text === ";" && depth === 0) flush();
  }
  flush();
  return edits;
}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;

function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}

/**
 * After a client's separator line, the index of the next item; else -1. SQL Server's `GO [count]` alone on its
 * line (comments aside); SQL*Plus's `/` alone on its line, which `split.rs` of ide-db also ends a statement at.
 */
function separatorEnd(text: string, items: readonly Item[], i: number, driver: SqlDriver): number {
  const it = items[i]!;
  const go = driver === "sqlServer" && it.kind === "word" && it.upper === "GO";
  const slash = driver === "oracle" && isP(it, "/");
  if ((!go && !slash) || text.slice(lineStart(text, it.from), it.from).trim()) return -1;
  const end = lineEnd(text, it.to);
  if (slash) return text.slice(it.to, end).trim() ? -1 : i + 1;
  let next = i + 1;
  const count = items[next];
  if (count?.kind === "number" && count.from < end && /^\d+$/.test(count.text)) next++;
  for (let k = next; k < items.length && items[k]!.from < end; k++) if (items[k]!.kind !== "comment") return -1;
  return next;
}

/**
 * MySQL's `DELIMITER x` as the mysql client reads it, first on its line at the start of a statement:
 * the delimiter it sets (unquoted up to a blank, or quoted) and the index after its line.
 */
function delimiterCommand(text: string, items: readonly Item[], i: number): { delimiter: string; next: number } | null {
  const it = items[i]!;
  if (it.kind !== "word" || it.upper !== "DELIMITER") return null;
  const from = lineStart(text, it.from);
  for (let k = i - 1; k >= 0 && items[k]!.to > from; k--) if (items[k]!.kind !== "comment") return null;
  const end = lineEnd(text, it.to);
  const rest = text.slice(it.to, end);
  const arg = rest.trim();
  const quote = arg[0] === "'" || arg[0] === '"' || arg[0] === "`" ? arg[0] : null;
  const delimiter = quote ? arg.slice(1, Math.max(1, arg.indexOf(quote, 1))) : arg.split(/[ \t]/, 1)[0]!;
  if (!/^[ \t]/.test(rest) || !delimiter) return null;
  let next = i + 1;
  while (next < items.length && items[next]!.from < end) next++;
  return { delimiter, next };
}

/** Where the next `delimiter` from item `i` on starts outside strings, quoted names and comments; else the end. */
function delimiterAt(text: string, items: readonly Item[], i: number, delimiter: string): number {
  let k = i;
  let at = text.indexOf(delimiter, items[i]!.from);
  while (at >= 0) {
    while (k < items.length && items[k]!.to <= at) k++;
    let opaque: Item | undefined;
    for (let m = k; m < items.length && items[m]!.from < at + delimiter.length && !opaque; m++)
      if (items[m]!.kind === "string" || items[m]!.kind === "quoted" || items[m]!.kind === "comment") opaque = items[m];
    if (!opaque) return at;
    at = text.indexOf(delimiter, opaque.to);
  }
  return text.length;
}

/** The part of `it` from `from` to `to`. */
function part(it: Item, from: number, to: number, text: string, driver: SqlDriver): Item {
  const t = text.slice(from, to);
  return { ...it, text: t, upper: it.kind === "word" ? sqlWordUpper(t, driver) : t, from, to };
}

const NEWLINE_CLAUSES = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "WINDOW",
  "RETURNING",
  "VALUES",
  "SET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
]);
const JOIN_START = new Set(["JOIN", "LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL", "STRAIGHT_JOIN"]);
const JOIN_MODIFIERS = new Set(["LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL", "OUTER"]);
/** Clauses whose AND / OR start a line. */
const AND_OR_CLAUSES = new Set(["WHERE", "HAVING", "QUALIFY"]);
/** Where a list item continues: the width of `select `, `from `, `set `, `values `. */
const ITEM_COLUMN: Record<string, number> = { SELECT: 7, FROM: 5, SET: 4, VALUES: 7 };
/** Keywords written like functions: `cast(x as int)`. */
const CALL_KEYWORDS = new Set(["CAST"]);

interface Frame {
  kind: "query" | "create" | "plain" | "list";
  /** Bracket depth for arrays and objects inside a wrapping list. */
  wrap?: { brackets: number };
  /** Column where the block's clauses start. */
  indent: number;
  clause: string;
  /** Tokens written in this frame so far. */
  count: number;
  /** A BETWEEN waits for its AND. */
  between: boolean;
}

const KEEP_CASE: SqlCaseStyle = { keywords: "keep", identifiers: "keep" };

/** Words outside the reserved list that read as keywords wherever they are not a qualified name. */
const MORE_KEYWORDS =
  "ADD ALTER AUTO_INCREMENT AUTOINCREMENT BEGIN CASCADE COMMIT CONFLICT DATABASE DO DISTINCT DROP ESCAPE EXPLAIN " +
  "IF IGNORE INDEX KEY LIMIT MERGE NOTHING NULLS OFFSET OVER PARTITION RECURSIVE RENAME REPLACE RESTRICT " +
  "RETURNING ROLLBACK SCHEMA TEMPORARY TRUNCATE VIEW";

const keywordSets = new Map<SqlDriver, Set<string>>();

/** The words Reformat Code treats as keywords for `driver`. */
function keywordsOf(driver: SqlDriver): Set<string> {
  let set = keywordSets.get(driver);
  if (!set) {
    const phrases = [...statementStarters(driver), ...joinKeywords(driver), ...predicateKeywords(driver)];
    set = new Set([
      ...CLAUSE_WORDS,
      ...MORE_KEYWORDS.split(" "),
      ...phrases.flatMap((p) => p.split(" ")).filter((w) => /^[A-Z_]+$/.test(w)),
    ]);
    keywordSets.set(driver, set);
  }
  return set;
}

function applyCase(text: string, wordCase: SqlWordCase): string {
  return wordCase === "upper" ? text.toUpperCase() : wordCase === "lower" ? text.toLowerCase() : text;
}

/**
 * `it`'s text in the configured case: a keyword (not part of a qualified name such as `t.key`) takes
 * the keyword case, any other unquoted name the identifier case — except on ClickHouse, whose names
 * are case-sensitive, and for bind parameters (`:name`, `@name`) and Snowflake paths (`col:Key`).
 */
function casedWord(it: Item, prev: Item | null, next: Item | undefined, driver: SqlDriver, wordCase: SqlCaseStyle) {
  if (it.kind !== "word" || (wordCase.keywords === "keep" && wordCase.identifiers === "keep")) return it.text;
  if (isP(prev, ":") || isP(prev, "@") || isP(prev, "$")) return it.text;
  const qualified = isP(prev, ".") || isP(next, ".") || isP(prev, "::");
  const keyword = !qualified && (isReserved(it.text, driver) || keywordsOf(driver).has(it.upper));
  if (keyword) return applyCase(it.text, wordCase.keywords);
  if (!/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(it.text)) return it.text;
  if (driver === "clickhouse") return it.text;
  if (driver === "duckdb") return it.text.replace(/[A-Za-z]+/g, (part) => applyCase(part, wordCase.identifiers));
  return applyCase(it.text, wordCase.identifiers);
}

/** A long target can leave too little room for even one aligned column name. */
function columnsFit(items: Item[], start: number, width: number): boolean {
  for (let i = start; i < items.length; i++) {
    const item = items[i]!;
    if (isP(item, ")") || isP(item, "(")) break;
    if ((item.kind === "word" || item.kind === "quoted") && item.text.length + 1 > width) return false;
  }
  return true;
}

function formatStatement(
  items: Item[],
  source: string,
  base: string,
  driver: SqlDriver,
  style: SqlFormatStyle,
): string {
  const lines: string[] = [];
  let line = "";
  const margin = (style.hardWrapAt ?? 120) - base.length;
  let split: { at: number; indent: number; depth: number } | null = null;
  const newline = (column: number) => {
    split = null;
    lines.push(line.trimEnd());
    line = " ".repeat(column);
  };
  const atLineStart = () => line.trim() === "";
  const create = isCreateTable(items);
  const frames: Frame[] = [{ kind: "query", indent: 0, clause: "", count: 0, between: false }];
  let prev: Item | null = null;
  let unary = false;
  /** The last token was a `;` inside the statement: the next statement of a routine body starts a line. */
  let ended = false;
  const isClause = (word: string) =>
    NEWLINE_CLAUSES.has(word) || ((driver === "snowflake" || driver === "duckdb") && word === "QUALIFY");

  items.forEach((it, i) => {
    const frame = frames.at(-1)!;
    const glued = isGlued(prev, it, items[i - 2], driver);
    /** `#order` names a temporary table, not a clause. */
    const inName = glued && isP(prev, "#");
    const word = it.kind === "word" && !inName ? it.upper : "";
    const isQuery = frame.kind === "query";

    // Line breaks before the token.
    const afterLineComment = isLineComment(prev);
    if (afterLineComment) {
      newline(isQuery && frame.clause in ITEM_COLUMN ? frame.indent + ITEM_COLUMN[frame.clause]! : frame.indent);
    } else if (ended && it.kind !== "comment") {
      newline(frame.indent);
    } else if (it.kind === "punct" && it.text === ")" && frame.kind === "create") {
      newline(frames.at(-2)!.indent);
    } else if (isQuery && word && frame.count > 0) {
      if (isClause(word)) {
        if (!atLineStart()) newline(frame.indent);
      } else if (word === "ON" && frame.clause === "VALUES") {
        newline(frame.indent);
      } else if (JOIN_START.has(word) && !JOIN_MODIFIERS.has(prev?.upper ?? "") && frame.clause === "FROM") {
        newline(frame.indent + 9);
      } else if ((word === "AND" || word === "OR") && AND_OR_CLAUSES.has(frame.clause)) {
        if (word === "AND" && frame.between) frame.between = false;
        else newline(frame.indent + (word === "AND" ? 2 : 3));
      } else if ((word === "INSERT" || word === "UPDATE" || word === "DELETE") && isP(prev, ")")) {
        // The statement after `with x as (…)`.
        newline(frame.indent);
      }
    }

    if (style.keepExistingLineBreaks && prev && !atLineStart() && source.slice(prev.to, it.from).includes("\n")) {
      newline(frame.kind === "list" && isP(it, ")") ? frames.at(-2)!.indent : frame.indent);
    }

    // The token itself; a comma after a line comment moves before it (`a, -- why`).
    if (afterLineComment && isP(it, ",")) {
      const last = lines.at(-1)!;
      const at = last.lastIndexOf(prev!.text);
      lines[lines.length - 1] = `${last.slice(0, at).trimEnd()}, ${last.slice(at)}`;
    } else {
      if (
        !atLineStart() &&
        !glued &&
        !((driver === "snowflake" || driver === "postgres") && isTightPath(prev, it)) &&
        spaceBefore(prev, it, items[i - 2], unary)
      )
        line += " ";
      line += inName ? it.text : casedWord(it, prev, items[i + 1], driver, style);
    }
    unary = !glued && it.kind === "punct" && (it.text === "-" || it.text === "+") && (!prev || isOperatorLike(prev));

    // Measure rendered text so case, spaces and nested expressions all count.
    // Break only after the opening parenthesis or a list comma, never inside a value.
    const closingList = frame.kind === "list" && isP(it, ")");
    const trailer =
      (closingList && isP(items[i + 1], ";")) || ((closingList || isLineComment(it)) && isP(items[i + 1], ",")) ? 1 : 0;
    if (split && line.length + trailer > margin) {
      const rest = line.slice(split.at).trimStart();
      // A subquery opened in the moved expression aligns relative to its new position.
      const shift = line.length - rest.length - split.indent;
      frames[split.depth - 1]!.indent = split.indent;
      for (let j = split.depth; j < frames.length; j++) {
        if (frames[j]!.kind === "query") frames[j]!.indent -= shift;
      }
      line = line.slice(0, split.at);
      newline(split.indent);
      line += rest;
    }
    if (closingList) split = null;
    if (frame.wrap) {
      if (isP(it, "[") || isP(it, "{")) frame.wrap.brackets++;
      if (isP(it, "]") || isP(it, "}")) frame.wrap.brackets = Math.max(0, frame.wrap.brackets - 1);
    }

    // Bookkeeping and breaks after the token.
    frame.count++;
    if (it.kind !== "comment") ended = isP(it, ";") && frames.length === 1;
    if (ended) {
      frame.clause = "";
      frame.between = false;
    }
    if (isQuery && word) {
      if (isClause(word)) frame.clause = word;
      else if (
        (style.wrapColumns || style.keepExistingLineBreaks) &&
        (word === "INSERT" || word === "REPLACE") &&
        (!frame.clause || isP(prev, ")"))
      )
        frame.clause = "INSERT";
      else if (word === "ON" && frame.clause === "VALUES") frame.clause = "CONFLICT";
      if (word === "BETWEEN") frame.between = true;
    }
    if (it.kind === "punct" && it.text === "(") {
      const next = items[i + 1];
      if (create && frames.length === 1 && isCreateBodyParen(items, i)) {
        // `create table t\n(\n    a int,\n    …\n)`.
        line = line.slice(0, -1).trimEnd();
        if (!atLineStart()) newline(frame.indent);
        line += "(";
        frames.push({ kind: "create", indent: frame.indent + 4, clause: "", count: 0, between: false });
        newline(frame.indent + 4);
      } else if (
        next?.kind === "word" &&
        (next.upper === "SELECT" || next.upper === "WITH" || (driver === "duckdb" && next.upper === "FROM"))
      ) {
        frames.push({ kind: "query", indent: line.length, clause: "", count: 0, between: false });
      } else if (
        isQuery &&
        (frame.clause === "INSERT" || (frame.clause === "VALUES" && (style.wrapValues || style.keepExistingLineBreaks)))
      ) {
        const wrap = frame.clause === "INSERT" ? style.wrapColumns : style.wrapValues;
        const continuation = frame.indent + 4;
        const breakColumns =
          wrap &&
          frame.clause === "INSERT" &&
          style.alignColumns !== false &&
          !columnsFit(items, i + 1, margin - line.length);
        const startsOnNewLine =
          wrap && style.keepExistingLineBreaks && next && source.slice(it.to, next.from).includes("\n");
        const indent = breakColumns || startsOnNewLine || style.alignColumns === false ? continuation : line.length;
        frames.push({
          kind: "list",
          indent,
          clause: "",
          count: 0,
          between: false,
          wrap: wrap ? { brackets: 0 } : undefined,
        });
        if (breakColumns) newline(indent);
        else if (wrap && next && !isP(next, ")"))
          split = { at: line.length, indent: continuation, depth: frames.length };
        if (frame.clause === "INSERT") frame.clause = "";
      } else {
        frames.push({ kind: "plain", indent: frame.indent, clause: "", count: 0, between: false });
      }
    } else if (it.kind === "punct" && it.text === ")" && frames.length > 1) {
      frames.pop();
    } else if (it.kind === "punct" && it.text === ",") {
      if (atLineStart()) {
        // Already broken after a line comment.
      } else if (frame.wrap?.brackets === 0 && !isLineComment(items[i + 1])) {
        split = { at: line.length, indent: frame.indent, depth: frames.length };
      } else if (frame.kind === "create") newline(frame.indent);
      else if (isQuery && frame.clause in ITEM_COLUMN) newline(frame.indent + ITEM_COLUMN[frame.clause]!);
    }
    prev = it;
  });
  lines.push(line.trimEnd());
  return lines.map((l, i) => (i === 0 ? l.trimStart() : l ? base + l : l)).join("\n");
}

const isLineComment = (t: Item | null | undefined) => t?.kind === "comment" && /^(--|#|\/\/)/.test(t.text);

const isP = (t: Item | null | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;

function isOperatorLike(t: Item): boolean {
  if (t.kind === "punct") return t.text !== ")";
  return t.kind === "word" && isReserved(t.text);
}

/**
 * Snowflake `col:key` / `col['key']`, PostgreSQL `int[]` / `arr[1:2]`: a colon or bracket written
 * without spaces stays so.
 */
function isTightPath(prev: Item | null, it: Item): boolean {
  return (
    !!prev &&
    prev.to === it.from &&
    // `name!member` is a service role or a model's method.
    (isP(it, ":") || isP(prev, ":") || isP(it, "[") || isP(prev, "[") || isP(it, "]") || isP(it, "!") || isP(prev, "!"))
  );
}

/**
 * Whether `it` continues the token `prev` began: the lexer reads operators such as `<=>`, numbers such as
 * `1e-6`, `N'…'` strings, `#temp` names and `@@variables` in pieces, and a space inside one changes the SQL.
 */
function isGlued(prev: Item | null, it: Item, beforePrev: Item | undefined, driver: SqlDriver): boolean {
  if (!prev || prev.to !== it.from) return false;
  if (it.kind === "string") return prev.kind === "word" && /^(?:[bnx]|_\w+)$/i.test(prev.text);
  const exponent = (t: Item | undefined) => t?.kind === "number" && /^(?!0x)[\d.]+e$/i.test(t.text);
  if (isP(it, "-") || isP(it, "+")) {
    if (exponent(prev)) return true;
  } else if (it.kind === "number" && (isP(prev, "-") || isP(prev, "+"))) {
    return exponent(beforePrev) && beforePrev!.to === prev.from;
  }
  if (it.kind === "param") return isP(prev, "@");
  // SQL Server's `#temp`, Oracle's `serial#`.
  if ((driver === "sqlServer" || driver === "oracle") && (isP(prev, "#") || isP(it, "#")))
    return [prev, it].every((t) => t.kind === "word" || t.kind === "number" || isP(t, "#"));
  if (prev.kind !== "punct") return false;
  // SQLite's `?1` and `$name`.
  if (it.kind === "number") return prev.text === "?";
  if (it.kind === "word") return prev.text === "$";
  if (it.kind !== "punct") return false;
  if (driver === "postgres" || driver === "duckdb") {
    // As PostgreSQL reads them: an operator ends in `+` or `-` only with one of these characters in it.
    if (/^[-+]$/.test(it.text)) return /^[-+*/<>=~!@#%^&|]*[~!@#%^&|]/.test(prev.text);
    return (
      /^[-+*/<>=~!@#%^&|]+$/.test(prev.text) && (/^[-*/<>=~!@#%^&|]+$/.test(it.text) || prev.text + it.text === "@?")
    );
  }
  return /^[-+*/<>=~!%^&|]+$/.test(prev.text) && /^[*<>=&|]+$/.test(it.text);
}

function spaceBefore(prev: Item | null, it: Item, beforePrev: Item | undefined, unary: boolean): boolean {
  if (!prev) return false;
  if (unary) return false;
  if (it.kind === "comment" || prev.kind === "comment") return true;
  if (it.kind === "punct" && [",", ";", ")", ".", "::"].includes(it.text)) return false;
  if (prev.kind === "punct" && ["(", ".", "::"].includes(prev.text)) return false;
  if (it.kind === "punct" && it.text === "(") {
    if (prev.kind === "word" && CALL_KEYWORDS.has(prev.upper)) return false;
    if (prev.kind === "word" && !isReserved(prev.text)) return isInsertTarget(beforePrev);
    if (prev.kind === "quoted") return isInsertTarget(beforePrev);
    return true;
  }
  if (it.kind === "punct" && it.text === "*" && prev.kind === "punct" && prev.text === ".") return false;
  return true;
}

/** `into users (` — a column list, written with a space. */
function isInsertTarget(beforePrev: Item | undefined): boolean {
  return (
    beforePrev?.kind === "word" &&
    (beforePrev.upper === "INTO" || beforePrev.upper === "TABLE" || beforePrev.upper === "EXISTS")
  );
}

function isCreateTable(items: Item[]): boolean {
  const words = items
    .filter((t) => t.kind === "word")
    .slice(0, 3)
    .map((t) => t.upper);
  return words[0] === "CREATE" && words.includes("TABLE");
}

/** The first top-level `(` of `CREATE TABLE name (`, not `AS (select…)`. */
function isCreateBodyParen(items: Item[], i: number): boolean {
  for (let j = 0; j < i; j++) if (isP(items[j], "(")) return false;
  const prev = items[i - 1];
  return !!prev && (prev.kind === "word" || prev.kind === "quoted") && prev.upper !== "AS";
}

/** `text` with every statement formatted. */
export function formatted(text: string, driver: SqlDriver, style: SqlFormatStyle = KEEP_CASE): string {
  let out = text;
  for (const e of formatSql(text, driver, null, style).reverse())
    out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
}
