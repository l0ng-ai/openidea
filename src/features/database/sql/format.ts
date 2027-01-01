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

type SqlPreset = "default" | "intellij";
type SqlFormatStyle = SqlCaseStyle &
  Partial<SqlWrapping> & { hardWrapAt?: number; indent?: number; preset?: SqlPreset };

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
  kind: "query" | "create" | "plain" | "list" | "condition";
  /** Bracket depth for arrays and objects inside a wrapping list. */
  wrap?: { brackets: number };
  /** Leading column of the line that opened an indented query or predicate group. */
  parentIndent?: number;
  /** Column where the block's clauses start. */
  indent: number;
  clause: string;
  /** Tokens written in this frame so far. */
  count: number;
  /** A BETWEEN waits for its AND. */
  between: boolean;
  /** IntelliJ preset: alignment group of a SET or SELECT clause. */
  alignGroup?: number;
  alignMarked?: boolean;
  /** Query block kept on one line (short subquery or CTE). */
  compact?: boolean;
}

/** Words that start a column constraint after the type in CREATE / ALTER TABLE. */
const CONSTRAINT_WORDS: Record<string, true> = {
  NOT: true,
  NULL: true,
  DEFAULT: true,
  PRIMARY: true,
  UNIQUE: true,
  CHECK: true,
  REFERENCES: true,
  CONSTRAINT: true,
  GENERATED: true,
  AUTO_INCREMENT: true,
  AUTOINCREMENT: true,
  COLLATE: true,
  COMMENT: true,
  IDENTITY: true,
  ON: true,
  AS: true,
};
const TABLE_CONSTRAINT_WORDS: Record<string, true> = {
  CONSTRAINT: true,
  PRIMARY: true,
  UNIQUE: true,
  CHECK: true,
  FOREIGN: true,
  EXCLUDE: true,
  KEY: true,
  INDEX: true,
  FULLTEXT: true,
  SPATIAL: true,
  LIKE: true,
};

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

/** BETWEEN consumes its own AND at the same parenthesis depth. */
function isConnective(word: string, state: { between: boolean }): boolean {
  if (word === "BETWEEN") state.between = true;
  if (word === "AND" && state.between) {
    state.between = false;
    return false;
  }
  return word === "AND" || word === "OR";
}

/** Identify predicate groups before laying out their first line. */
function conditionGroups(items: Item[], source: string): Set<number> {
  const groups = new Set<number>();
  const stack: { start: number; predicate: boolean; between: boolean }[] = [];
  let previous: Item | undefined;
  items.forEach((item, i) => {
    if (item.kind === "comment") return;
    const current = stack.at(-1);
    if (isP(item, "(")) {
      const predicate =
        !!previous &&
        (AND_OR_CLAUSES.has(previous.upper) ||
          ["AND", "OR", "NOT"].includes(previous.upper) ||
          (isP(previous, "(") && !!current?.predicate));
      stack.push({ start: i, predicate, between: false });
    } else if (isP(item, ")") && current) {
      stack.pop();
      const parent = stack.at(-1);
      const open = items[current.start]!;
      if (current.predicate && source.slice(open.to, items[current.start + 1]!.from).includes("\n"))
        groups.add(current.start);
      if (parent?.predicate && groups.has(current.start)) groups.add(parent.start);
    } else if (current && item.kind === "word") {
      if (current.predicate && isConnective(item.upper, current)) groups.add(current.start);
      if (isP(previous, "(") && (item.upper === "SELECT" || item.upper === "WITH")) {
        const parent = stack.at(-2);
        if (parent?.predicate) groups.add(parent.start);
      }
    }
    previous = item;
  });
  return groups;
}

function matchingParen(items: Item[], open: number): number {
  let depth = 0;
  for (let j = open; j < items.length; j++) {
    if (isP(items[j], "(")) depth++;
    else if (isP(items[j], ")")) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function nextCodeToken(items: Item[], from: number, to: number): number {
  let j = from;
  while (j < to && items[j]!.kind === "comment") j++;
  return j < to ? j : -1;
}

function topLevelCommas(items: Item[], from: number, to: number): number[] {
  const commas: number[] = [];
  let depth = 0;
  for (let j = from; j < to; j++) {
    const it = items[j]!;
    if (isP(it, "(")) depth++;
    else if (isP(it, ")")) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isP(it, ",")) commas.push(j);
  }
  return commas;
}

function findConstraintStart(items: Item[], typeStart: number, end: number): number {
  let depth = 0;
  for (let j = typeStart + 1; j < end; j++) {
    const it = items[j]!;
    if (it.kind === "comment") continue;
    if (isP(it, "(")) depth++;
    else if (isP(it, ")")) depth = Math.max(0, depth - 1);
    else if (depth === 0 && it.kind === "word" && CONSTRAINT_WORDS[it.upper]) return j;
  }
  return -1;
}

/** The text of a parenthesized block written on one line, to test whether it fits. */
function flatBlockText(items: Item[], open: number, close: number, driver: SqlDriver, style: SqlFormatStyle): string {
  let out = "";
  let prev: Item | null = items[open]!;
  let unary = false;
  for (let j = open + 1; j <= close; j++) {
    const it = items[j]!;
    const arraySuffix =
      driver === "postgres" &&
      ((isP(it, "[") &&
        isP(items[j + 1], "]") &&
        (prev?.kind === "word" || prev?.kind === "quoted" || isP(prev, "]") || isP(prev, ")"))) ||
        (isP(prev, "[") && isP(it, "]")));
    const glued = arraySuffix || isGlued(prev, it, items[j - 2], driver);
    const inName = glued && isP(prev, "#");
    if (
      !glued &&
      !(driver === "postgres" && prev?.upper === "ANY" && isP(it, "(") && prev.to === it.from) &&
      !((driver === "snowflake" || driver === "postgres") && isTightPath(prev, it)) &&
      spaceBefore(prev, it, items[j - 2], unary)
    )
      out += " ";
    out += inName ? it.text : casedWord(it, prev, items[j + 1], driver, style);
    unary = !glued && it.kind === "punct" && (it.text === "-" || it.text === "+") && (!prev || isOperatorLike(prev));
    prev = it;
  }
  return out;
}

function canCompactQuery(
  items: Item[],
  open: number,
  close: number,
  source: string,
  driver: SqlDriver,
  style: SqlFormatStyle,
  lineLength: number,
  margin: number,
): boolean {
  if (close <= open) return false;
  for (let j = open + 1; j <= close; j++) if (items[j]!.kind === "comment") return false;
  if (source.slice(items[open]!.from, items[close]!.to).includes("\n")) return false;
  return lineLength + flatBlockText(items, open, close, driver, style).length <= margin;
}

interface AlignMarker {
  group: number;
  col: number;
}

/** Pad lines at alignment markers (private-use characters) to the widest entry per group and column. */
function alignMarkedLines(lines: string[], markers: Map<string, AlignMarker>): string[] {
  if (markers.size === 0) return lines;
  const strip = (text: string) => {
    let out = "";
    for (const ch of text) if (!markers.has(ch)) out += ch;
    return out;
  };
  const columnsByGroup = new Map<number, Set<number>>();
  for (const info of markers.values()) {
    let cols = columnsByGroup.get(info.group);
    if (!cols) columnsByGroup.set(info.group, (cols = new Set()));
    cols.add(info.col);
  }
  for (const [group, colSet] of columnsByGroup) {
    for (const col of [...colSet].sort((a, b) => a - b)) {
      const occurrences: { line: number; index: number }[] = [];
      let skip = false;
      lines.forEach((text, line) => {
        let count = 0;
        for (let i = 0; i < text.length; i++) {
          const info = markers.get(text[i]!);
          if (info?.group === group && info.col === col) {
            count++;
            occurrences.push({ line, index: i });
          }
        }
        if (count > 1) skip = true;
      });
      if (skip || occurrences.length === 0) continue;
      const prefixLength = (text: string, index: number) => {
        let len = 0;
        for (let i = 0; i < index; i++) if (!markers.has(text[i]!)) len++;
        return len;
      };
      let widest = 0;
      for (const occ of occurrences) widest = Math.max(widest, prefixLength(lines[occ.line]!, occ.index));
      for (const occ of occurrences) {
        const text = lines[occ.line]!;
        const pad = widest - prefixLength(text, occ.index);
        lines[occ.line] = text.slice(0, occ.index) + " ".repeat(pad) + text.slice(occ.index + 1);
      }
    }
  }
  return lines.map(strip);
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
  const step = style.indent ?? 4;
  const intellij = style.preset === "intellij";
  const keepBreaks = style.keepExistingLineBreaks === true || (intellij && style.keepExistingLineBreaks !== false);
  const selectWrapping = style.selectColumnsWrapping ?? (intellij ? "ifLong" : "always");
  const wrapColumns = style.wrapColumns ?? intellij;
  const wrapValues = style.wrapValues ?? intellij;
  const indentConditions = style.subqueryIndentation === "indent";
  const groups = indentConditions || keepBreaks ? conditionGroups(items, source) : null;
  const margin = (style.hardWrapAt ?? 120) - base.length;
  let split: { at: number; indent: number; depth: number } | null = null;
  const newline = (column: number) => {
    split = null;
    lines.push(line.trimEnd());
    line = " ".repeat(column);
  };
  const atLineStart = () => line.trim() === "";
  const create = isCreateTable(items);
  const alter = intellij && isAlterTable(items);
  const frames: Frame[] = [{ kind: "query", indent: 0, clause: "", count: 0, between: false }];
  let nextAlignGroup = 0;
  let nextMarker = 0;
  const markerInfo = new Map<string, AlignMarker>();
  const markerFor = (group: number, col: number) => {
    // A character of the statement itself is never taken for a marker.
    while (source.includes(String.fromCharCode(0xe000 + nextMarker))) nextMarker++;
    // The private-use area is used up: the rest of a huge statement stays unaligned.
    if (nextMarker >= 6400) return "";
    const ch = String.fromCharCode(0xe000 + nextMarker++);
    markerInfo.set(ch, { group, col });
    return ch;
  };
  const tokenMarkers = new Map<number, string>();
  const markToken = (index: number, group: number, col: number) => {
    tokenMarkers.set(index, (tokenMarkers.get(index) ?? "") + markerFor(group, col));
  };
  if (intellij) {
    if (create) {
      const body = items.findIndex((it, idx) => isP(it, "(") && isCreateBodyParen(items, idx));
      const close = body >= 0 ? matchingParen(items, body) : -1;
      if (close > body) {
        const group = nextAlignGroup++;
        let start = body + 1;
        for (const end of [...topLevelCommas(items, body + 1, close), close]) {
          const name = nextCodeToken(items, start, end);
          if (name >= 0) {
            const first = items[name]!;
            const tableConstraint = first.kind === "word" && TABLE_CONSTRAINT_WORDS[first.upper];
            if (!tableConstraint && (first.kind === "word" || first.kind === "quoted")) {
              const typeStart = nextCodeToken(items, name + 1, end);
              if (typeStart >= 0) {
                markToken(typeStart, group, 0);
                const constraint = findConstraintStart(items, typeStart, end);
                if (constraint >= 0) markToken(constraint, group, 1);
              }
            }
          }
          start = end + 1;
        }
      }
    }
    if (alter) {
      const group = nextAlignGroup++;
      let start = 0;
      for (const end of [...topLevelCommas(items, 0, items.length), items.length]) {
        const first = nextCodeToken(items, start, end);
        let add = -1;
        let depth = 0;
        for (let j = Math.max(first, 0); j < end; j++) {
          const it = items[j]!;
          if (isP(it, "(")) depth++;
          else if (isP(it, ")")) depth = Math.max(0, depth - 1);
          else if (depth === 0 && it.kind === "word" && it.upper === "ADD") {
            add = j;
            break;
          }
        }
        if (add >= 0) {
          let name = nextCodeToken(items, add + 1, end);
          if (name >= 0 && items[name]!.kind === "word" && items[name]!.upper === "COLUMN")
            name = nextCodeToken(items, name + 1, end);
          if (name >= 0 && items[name]!.kind === "word" && items[name]!.upper === "IF") {
            let p = name;
            for (const word of ["IF", "NOT", "EXISTS"]) {
              const idx = nextCodeToken(items, p, end);
              if (idx >= 0 && items[idx]!.kind === "word" && items[idx]!.upper === word) p = idx + 1;
              else break;
            }
            name = nextCodeToken(items, p, end);
          }
          if (name >= 0) {
            const nameItem = items[name]!;
            const reserved = nameItem.kind === "word" && TABLE_CONSTRAINT_WORDS[nameItem.upper];
            if (!reserved && (nameItem.kind === "word" || nameItem.kind === "quoted")) {
              const typeStart = nextCodeToken(items, name + 1, end);
              if (typeStart >= 0) {
                markToken(typeStart, group, 0);
                const constraint = findConstraintStart(items, typeStart, end);
                if (constraint >= 0) markToken(constraint, group, 1);
              }
            }
          }
        }
        start = end + 1;
      }
    }
  }
  let prev: Item | null = null;
  let unary = false;
  /** The last token was a `;` inside the statement: the next statement of a routine body starts a line. */
  let ended = false;
  const isClause = (word: string) =>
    NEWLINE_CLAUSES.has(word) || ((driver === "snowflake" || driver === "duckdb") && word === "QUALIFY");

  items.forEach((it, i) => {
    const frame = frames.at(-1)!;
    // Empty dimensions belong to a PostgreSQL type. Leave nonempty subscripts and slices alone.
    const arraySuffix =
      driver === "postgres" &&
      ((isP(it, "[") &&
        isP(items[i + 1], "]") &&
        (prev?.kind === "word" || prev?.kind === "quoted" || isP(prev, "]") || isP(prev, ")"))) ||
        (isP(prev, "[") && isP(it, "]")));
    const glued = arraySuffix || isGlued(prev, it, items[i - 2], driver);
    /** `#order` names a temporary table, not a clause. */
    const inName = glued && isP(prev, "#");
    const word = it.kind === "word" && !inName ? it.upper : "";
    const isQuery = frame.kind === "query";
    const startsClause = isClause(word) && !(word === "FROM" && prev?.upper === "DISTINCT");

    // Line breaks before the token.
    const afterLineComment = isLineComment(prev);
    const closesQuery =
      !frame.compact && isQuery && frames.length > 1 && isP(it, ")") && style.closingParenthesis === "parent";
    const connective = isConnective(word, frame);
    const preservedBreak = keepBreaks && prev && source.slice(prev.to, it.from).includes("\n");
    const joinsFrom = frame.clause === "FROM" && JOIN_START.has(word) && !JOIN_MODIFIERS.has(prev?.upper ?? "");
    if (!frame.compact) {
      if (frame.kind === "condition" && isP(it, ")") && (indentConditions || afterLineComment || preservedBreak)) {
        newline(style.closingParenthesis === "parent" ? frame.parentIndent! : frame.indent);
      } else if (closesQuery) {
        newline(frame.parentIndent ?? frames.at(-2)!.indent);
      } else if (connective && indentConditions && (frame.kind === "condition" || AND_OR_CLAUSES.has(frame.clause))) {
        newline(frame.kind === "condition" ? frame.indent : frame.indent + step);
      } else if (afterLineComment) {
        const continuesList = isQuery && frame.clause in ITEM_COLUMN && !startsClause && !joinsFrom;
        newline(continuesList ? frame.indent + ITEM_COLUMN[frame.clause]! : frame.indent);
      } else if (ended && it.kind !== "comment") {
        newline(frame.indent);
      } else if (it.kind === "punct" && it.text === ")" && frame.kind === "create") {
        newline(frames.at(-2)!.indent);
      } else if (isQuery && word && frame.count > 0) {
        if (startsClause) {
          if (!atLineStart()) newline(frame.indent);
        } else if (word === "ON" && frame.clause === "VALUES") {
          newline(frame.indent);
        } else if (joinsFrom) {
          newline(frame.indent + (style.joinIndentation === "from" ? 0 : 9));
        } else if (connective && AND_OR_CLAUSES.has(frame.clause)) {
          newline(frame.indent + (word === "AND" ? 2 : 3));
        } else if (alter && word === "ADD" && frame.kind === "query" && frames.length === 1 && !atLineStart()) {
          newline(frame.indent + step);
        } else if ((word === "INSERT" || word === "UPDATE" || word === "DELETE") && isP(prev, ")")) {
          // The statement after `with x as (…)`.
          newline(frame.indent);
        }
      }

      if (!arraySuffix && preservedBreak && !atLineStart()) {
        const projection = frame.clause === "SELECT" && selectWrapping === "ifLong" && isP(prev, ",");
        if (projection) newline(frame.indent + ITEM_COLUMN.SELECT!);
        else if (frame.kind === "list" && isP(it, ")")) newline(frames.at(-2)!.indent);
        else if (
          indentConditions &&
          AND_OR_CLAUSES.has(frame.clause) &&
          (prev?.upper === "AND" || prev?.upper === "OR")
        )
          newline(frame.indent + step);
        else newline(frame.indent);
      }

      if (
        style.blankLinesAroundUnion === "preserve" &&
        prev &&
        isQuery &&
        (word === "UNION" || frame.clause === "UNION")
      ) {
        const breaks = source.slice(prev.to, it.from).split("\n").length - 1;
        if (breaks > 1 && !atLineStart()) newline(frame.indent);
        for (let n = 1; n < breaks; n++) lines.push("");
      }
    }

    // The token itself; a comma after a line comment moves before it (`a, -- why`).
    if (afterLineComment && isP(it, ",")) {
      const last = lines.at(-1)!;
      const at = last.lastIndexOf(prev!.text);
      lines[lines.length - 1] = `${last.slice(0, at).trimEnd()}, ${last.slice(at)}`;
    } else {
      const staticMarkers = tokenMarkers.get(i);
      if (staticMarkers && !atLineStart()) line += staticMarkers;
      if (
        intellij &&
        isQuery &&
        !frame.compact &&
        !frame.alignMarked &&
        frame.alignGroup !== undefined &&
        !atLineStart()
      ) {
        if (frame.clause === "SELECT" && word === "AS") {
          line += markerFor(frame.alignGroup, 0);
          frame.alignMarked = true;
        } else if (frame.clause === "SET" && isP(it, "=")) {
          line += markerFor(frame.alignGroup, 0);
          frame.alignMarked = true;
        }
      }
      if (
        !atLineStart() &&
        !glued &&
        !(driver === "postgres" && prev?.upper === "ANY" && isP(it, "(") && prev.to === it.from) &&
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
    if (split && !frame.compact && line.length + trailer > margin) {
      const rest = line.slice(split.at).trimStart();
      // A subquery opened in the moved expression aligns relative to its new position.
      const shift = line.length - rest.length - split.indent;
      const owner = frames[split.depth - 1]!;
      if (owner.kind === "list") owner.indent = split.indent;
      for (let j = split.depth; j < frames.length; j++) {
        if (frames[j]!.kind === "query" && frames[j]!.parentIndent === undefined) frames[j]!.indent -= shift;
      }
      line = line.slice(0, split.at);
      newline(split.indent);
      line += rest;
    }
    if (closingList || (isP(it, ")") && split?.depth === frames.length)) split = null;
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
      if (startsClause || (word === "WITH" && !frame.clause)) {
        frame.clause = word;
        frame.wrap = !frame.compact && word === "SELECT" && selectWrapping === "ifLong" ? { brackets: 0 } : undefined;
        if (intellij && (word === "SELECT" || word === "SET")) {
          frame.alignGroup = nextAlignGroup++;
          frame.alignMarked = false;
        }
      } else if (
        (wrapColumns || keepBreaks) &&
        (word === "INSERT" || word === "REPLACE") &&
        (!frame.clause || isP(prev, ")"))
      )
        frame.clause = "INSERT";
      else if (word === "ON" && frame.clause === "VALUES") frame.clause = "CONFLICT";
    }
    if (it.kind === "punct" && it.text === "(") {
      const next = items[i + 1];
      let first = i + 1;
      while (items[first]?.kind === "comment") first++;
      const head = items[first];
      if (create && frames.length === 1 && isCreateBodyParen(items, i)) {
        // `create table t\n(\n    a int,\n    …\n)`.
        line = line.slice(0, -1).trimEnd();
        if (!atLineStart()) newline(frame.indent);
        line += "(";
        frames.push({
          kind: "create",
          indent: frame.indent + 4,
          clause: "",
          count: 0,
          between: false,
          compact: frame.compact,
        });
        newline(frame.indent + 4);
      } else if (
        head?.kind === "word" &&
        (head.upper === "SELECT" ||
          head.upper === "WITH" ||
          (driver === "duckdb" && head.upper === "FROM") ||
          (frame.clause === "WITH" &&
            style.cteIndentation === "indent" &&
            ["INSERT", "UPDATE", "DELETE", "MERGE", "VALUES"].includes(head.upper)) ||
          (head.upper === "VALUES" &&
            style.subqueryIndentation === "indent" &&
            frame.clause !== "VALUES" &&
            frame.clause !== "INSERT"))
      ) {
        const cte = frame.clause === "WITH";
        const block = (cte ? style.cteIndentation : style.subqueryIndentation) === "indent";
        const parentIndent = block ? line.length - line.trimStart().length : undefined;
        const indent = parentIndent === undefined ? line.length : parentIndent + step;
        const close = matchingParen(items, i);
        const compact =
          frame.compact === true ||
          (intellij && canCompactQuery(items, i, close, source, driver, style, line.length, margin));
        frames.push({ kind: "query", indent, parentIndent, clause: "", count: 0, between: false, compact });
        if (block && !compact) newline(indent);
      } else if (
        !frame.compact &&
        isQuery &&
        (frame.clause === "INSERT" || (frame.clause === "VALUES" && (wrapValues || keepBreaks)))
      ) {
        const wrap = frame.clause === "INSERT" ? wrapColumns : wrapValues;
        const continuation = frame.indent + 4;
        const breakColumns =
          wrap &&
          frame.clause === "INSERT" &&
          style.alignColumns !== false &&
          !columnsFit(items, i + 1, margin - line.length);
        const startsOnNewLine = wrap && keepBreaks && next && source.slice(it.to, next.from).includes("\n");
        const indent = breakColumns || startsOnNewLine || style.alignColumns === false ? continuation : line.length;
        frames.push({
          kind: "list",
          indent,
          clause: "",
          count: 0,
          between: false,
          wrap: wrap ? { brackets: 0 } : undefined,
          compact: frame.compact,
        });
        if (breakColumns) newline(indent);
        else if (wrap && next && !isP(next, ")"))
          split = { at: line.length, indent: continuation, depth: frames.length };
        if (frame.clause === "INSERT") frame.clause = "";
      } else if (!frame.compact && groups?.has(i) && (AND_OR_CLAUSES.has(frame.clause) || frame.kind === "condition")) {
        const parentIndent = line.length - line.trimStart().length;
        const indent = intellij ? frame.indent + step : parentIndent + step;
        frames.push({ kind: "condition", parentIndent, indent, clause: "", count: 0, between: false, compact: false });
        if (indentConditions) newline(indent);
      } else {
        frames.push({
          kind: "plain",
          indent: frame.indent,
          clause: "",
          count: 0,
          between: false,
          compact: frame.compact,
        });
      }
    } else if (it.kind === "punct" && it.text === ")" && frames.length > 1) {
      frames.pop();
    } else if (it.kind === "punct" && it.text === ",") {
      if (intellij && isQuery) frame.alignMarked = false;
      if (frame.compact || atLineStart() || (isQuery && isLineComment(items[i + 1]))) {
        // Keep a trailing comment on its item. A comma moved before it already started the next line.
      } else if (frame.wrap) {
        if (frame.wrap.brackets === 0 && !isLineComment(items[i + 1])) {
          const indent = isQuery ? frame.indent + ITEM_COLUMN.SELECT! : frame.indent;
          split = { at: line.length, indent, depth: frames.length };
        }
      } else if (frame.kind === "create" || (frame.clause === "WITH" && style.cteIndentation === "indent"))
        newline(frame.indent);
      else if (alter && frame.kind === "query" && frames.length === 1) newline(frame.indent + step);
      else if (isQuery && frame.clause in ITEM_COLUMN) newline(frame.indent + ITEM_COLUMN[frame.clause]!);
    }
    prev = it;
  });
  lines.push(line.trimEnd());
  return alignMarkedLines(lines, markerInfo)
    .map((l, i) => (i === 0 ? l.trimStart() : l ? base + l : l))
    .join("\n");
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

function isAlterTable(items: Item[]): boolean {
  const words = items
    .filter((t) => t.kind === "word")
    .slice(0, 3)
    .map((t) => t.upper);
  return words[0] === "ALTER" && words.includes("TABLE");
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
