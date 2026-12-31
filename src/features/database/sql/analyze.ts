/**
 * Caret analysis for SQL completion: the statement and query block around the
 * caret, the tables it can see (FROM / JOIN items with aliases, CTEs, derived
 * tables, enclosing queries for correlated subqueries) and what is expected at
 * the caret (a statement, a table, a column expression, a join condition…).
 * Purely lexical: works on half-typed statements a parser would reject.
 */
import { CLAUSE_WORDS, isReserved, isTableModifier, nameMatcher, type SqlDriver } from "./dialect";
import { identName, inLiteral, lex, type Lexed, type Token } from "./lexer";
import { routineStatementAt, type RoutineStatement } from "./plpgsql";

export interface TableRef {
  /** Database of a three-part name (`database.schema.table`), as written. */
  database?: string;
  /** Schema as written (`null`: unqualified). */
  schema: string | null;
  /** Table / CTE name; a derived table's alias. */
  name: string;
  alias: string | null;
  /** Offsets of the alias token. */
  aliasAt: { from: number; to: number } | null;
  kind: "table" | "cte" | "derived";
  /** Columns known from the query text (CTEs, derived tables); `null` for catalog tables. */
  columns: string[] | null;
  /** Offsets of the (last part of the) name. */
  from: number;
  to: number;
  /** 0: the caret's query block; 1+: enclosing blocks (correlated references). */
  depth: number;
  /** Introduced by JOIN (so `ON` may follow). */
  viaJoin: boolean;
}

export type Clause =
  | "select"
  | "from"
  | "where"
  | "group"
  | "order"
  | "having"
  | "qualify"
  | "limit"
  | "set"
  | "values"
  | "on"
  | "returning"
  | "other";

export type SqlContext =
  | { kind: "none" }
  | { kind: "statement" }
  | { kind: "table"; join: boolean }
  /** Right after a FROM / JOIN item (alias, JOIN, WHERE…). */
  | { kind: "afterTable"; ref: TableRef }
  | { kind: "column"; clause: Clause }
  | { kind: "exclude"; owner: string | null }
  | { kind: "joinCondition"; ref: TableRef }
  | { kind: "insertColumns"; target: TableRef }
  | { kind: "afterInsertColumns" };

export interface Analysis {
  context: SqlContext;
  /** Identifier chain before the caret word: `s.t.na|` → `["s", "t"]`. */
  qualifier: string[] | null;
  /** The word being typed (start offset and text up to the caret). */
  prefix: { from: number; text: string };
  /** Tables visible at the caret, innermost block first. */
  refs: TableRef[];
  ctes: TableRef[];
  statement: { from: number; to: number; text: string };
  /** First word of the statement, upper-cased. */
  verb: string;
  /** Where `FROM t` goes for a SELECT that has no FROM yet (`null`: it has one). */
  fromInsert: number | null;
  /** Keyword case the statement is written in. */
  lowerKeywords: boolean;
  /** The token before the caret word (and its qualifier), upper-cased: `(`, `UNION`… */
  previous: string | null;
  /** DuckDB: whether FROM precedes the projection in this block. */
  fromFirst?: boolean;
  /** DuckDB: a projection star may take EXCLUDE, REPLACE or RENAME here. */
  projectionStar?: boolean;
  /** DuckDB: projection names available in QUALIFY. */
  selectColumns?: string[];
  /** PostgreSQL: the caret is in the body of a routine written in PL/pgSQL. */
  routine?: Pick<RoutineStatement, "place" | "closer">;
  /** PostgreSQL: the parameters and variables a routine's body sees at the caret. */
  variables?: RoutineStatement["variables"];
}

/** A word character at `lastIndex` (a whole surrogate pair). */
const WORD_CHAR = /[\p{L}\p{N}_$]/uy;
/** How far back the word before the caret is read. */
const MAX_WORD = 256;

/**
 * The word ending at `pos` (at most `MAX_WORD` characters back). Read backwards: an end-anchored regex
 * would try every start position, and analysing each name of a long text made that the hot spot.
 */
function wordBefore(text: string, pos: number): string {
  const limit = Math.max(0, pos - MAX_WORD);
  let i = pos;
  while (i > limit) {
    const low = text.charCodeAt(i - 1);
    const high = i - 2 >= limit ? text.charCodeAt(i - 2) : 0;
    // A character past U+FFFF is a surrogate pair.
    const at = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? i - 2 : i - 1;
    WORD_CHAR.lastIndex = at;
    if (!WORD_CHAR.test(text)) break;
    i = at;
  }
  return text.slice(i, pos);
}
const TABLE_INTRO = new Set(["FROM", "JOIN", "UPDATE", "INTO", "TABLE", "TRUNCATE", "DESCRIBE", "STRAIGHT_JOIN"]);
const CLAUSES: Record<string, Clause> = {
  SELECT: "select",
  FROM: "from",
  JOIN: "from",
  STRAIGHT_JOIN: "from",
  WHERE: "where",
  GROUP: "group",
  ORDER: "order",
  HAVING: "having",
  LIMIT: "limit",
  OFFSET: "limit",
  SET: "set",
  VALUES: "values",
  ON: "on",
  USING: "on",
  RETURNING: "returning",
  WINDOW: "other",
  // The row-lock clause: its words (`FOR UPDATE OF … SKIP LOCKED`) are not names of the FROM list.
  FOR: "other",
};
const SET_OPS = new Set(["UNION", "INTERSECT", "EXCEPT"]);
const QUERY_START = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);

/** The clause a keyword starts (Snowflake's QUALIFY filters like HAVING). */
const clauseOf = (t: Token, driver: SqlDriver): Clause | undefined => {
  if (t.upper === "QUALIFY") {
    if (driver === "duckdb") return "qualify";
    if (driver === "snowflake") return "having";
  }
  return CLAUSES[t.upper];
};

const isIdent = (t: Token | undefined): t is Token =>
  !!t && (t.kind === "quoted" || (t.kind === "word" && !CLAUSE_WORDS.has(t.upper)));
const isP = (t: Token | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;
const isW = (t: Token | undefined, ...w: string[]) => !!t && t.kind === "word" && w.includes(t.upper);

/** Bracket structure of a token list. */
class Parens {
  /** `(` index → matching `)` index (or `tokens.length` when unclosed). */
  readonly close = new Map<number, number>();
  /** Token index → index of the innermost enclosing `(` (−1 at top level). */
  readonly parent: number[];
  constructor(readonly t: Token[]) {
    const stack: number[] = [];
    this.parent = t.map((tok, i) => {
      const p = stack.at(-1) ?? -1;
      if (isP(tok, "(")) stack.push(i);
      else if (isP(tok, ")") && stack.length) {
        this.close.set(stack.pop()!, i);
        return stack.at(-1) ?? -1;
      }
      return p;
    });
    for (const open of stack) this.close.set(open, t.length);
  }
  /** Indices in `a..b` directly inside group `g` (not nested deeper). */
  level(g: number, a: number, b: number): number[] {
    const out: number[] = [];
    for (let i = a; i < b; i++) if (this.parent[i] === g) out.push(i);
    return out;
  }
}

/** Half-open token range of the statement containing the editor offset. */
export function statementTokenRange(tokens: readonly Token[], pos: number) {
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (!isP(tokens[i], ";")) continue;
    if (tokens[i]!.to > pos) return { start, end: i };
    start = i + 1;
  }
  return { start, end: tokens.length };
}

/** What does not depend on the caret within a statement: shared by every analysis of its names. */
interface StatementParts {
  driver: SqlDriver;
  st: Token[];
  parens: Parens;
  statement: Analysis["statement"];
  verb: string;
  lowerKeywords: boolean;
  ctes: TableRef[];
  bodyStart: number;
  /** `parseRefs` by block, range and depth. Shared by the analyses: read-only once made. */
  refs: Map<string, ReadonlyArray<{ readonly ref: TableRef; readonly end: number }>>;
}

/**
 * By lexed text (and so by text: a `Lexed` is made from one), then by the statement's token range:
 * name colouring analyses every name of it.
 */
const statementParts = new WeakMap<Lexed, Map<number, StatementParts>>();

function partsOf(text: string, driver: SqlDriver, lexed: Lexed, a: number, b: number): StatementParts {
  let byStart = statementParts.get(lexed);
  if (!byStart) statementParts.set(lexed, (byStart = new Map()));
  const cached = byStart.get(a);
  if (cached && cached.driver === driver && cached.st.length === b - a) return cached;
  const all = lexed.tokens;
  const st = all.slice(a, b);
  const sFrom = a > 0 ? all[a - 1]!.to : 0;
  const sTo = b < all.length ? all[b]!.from : text.length;
  const firstKeyword = st.find((t) => t.kind === "word" && CLAUSE_WORDS.has(t.upper));
  const parens = new Parens(st);
  const parts: StatementParts = {
    driver,
    st,
    parens,
    statement: { from: sFrom, to: sTo, text: text.slice(sFrom, sTo) },
    verb: st[0]?.kind === "word" ? st[0].upper : "",
    lowerKeywords: !!firstKeyword && firstKeyword.text === firstKeyword.text.toLowerCase(),
    ...parseCtes(st, parens, driver),
    refs: new Map(),
  };
  byStart.set(a, parts);
  return parts;
}

export function analyze(
  text: string,
  pos: number,
  driver: SqlDriver,
  lexed: Lexed = lex(text, driver),
  opts?: { skipText?: boolean },
): Analysis {
  const word = wordBefore(text, pos);
  const prefix = { from: pos - word.length, text: word };

  const inRoutine = driver === "postgres" ? routineStatementAt(text, pos, prefix.from, lexed) : null;
  if (inRoutine) {
    const a = analyze(text, pos, driver, inRoutine.lexed, opts);
    const { lowerKeywords, variables } = inRoutine;
    if (!inRoutine.plpgsql) return { ...a, lowerKeywords, variables };
    return {
      ...a,
      lowerKeywords,
      variables,
      context: a.context.kind === "none" ? { kind: "none" } : inRoutine.place ? { kind: "statement" } : a.context,
      routine: { place: inRoutine.place, closer: inRoutine.closer },
    };
  }

  const { start: a, end: b } = statementTokenRange(lexed.tokens, prefix.from);
  const shared = partsOf(text, driver, lexed, a, b);
  const { st, parens, verb, lowerKeywords, ctes, bodyStart } = shared;
  const statement = { ...shared.statement, ...(opts?.skipText && { text: "" }) };
  // Tokens before the caret word (a word the caret is inside of is the prefix).
  let nb = 0;
  while (nb < st.length && st[nb]!.to <= prefix.from) nb++;

  // Open parens around the caret, innermost last.
  const open: number[] = [];
  for (let i = 0; i < nb; i++) {
    if (isP(st[i], "(")) open.push(i);
    else if (isP(st[i], ")")) open.pop();
  }
  const duckdb = driver === "duckdb";
  const isQuery = (p: number) =>
    st[p + 1]?.kind === "word" && (QUERY_START.has(st[p + 1]!.upper) || (duckdb && isW(st[p + 1], "FROM")));
  const blocks = [...open.filter(isQuery).reverse(), -1];
  const block = blocks[0]!;
  const range = blockRange(st, parens, block, nb);

  const refs: TableRef[] = [];
  const refEnds = new Map<number, TableRef>();
  blocks.forEach((g, depth) => {
    // Within an enclosing block, the "caret" is the paren of the block nested in it.
    const [ra, rb] = depth === 0 ? range : blockRange(st, parens, g, blocks[depth - 1]!);
    const key = `${g}:${ra}:${rb}:${depth}`;
    let parsed = shared.refs.get(key);
    if (!parsed) shared.refs.set(key, (parsed = parseRefs(st, parens, g, ra, rb, ctes, depth, driver)));
    for (const r of parsed) {
      refs.push(r.ref);
      if (depth === 0) refEnds.set(r.end, r.ref);
    }
  });

  const literal = inLiteral(lexed, pos);
  const qualifier: string[] = [];
  let k = nb - 1;
  while (
    k >= 0 &&
    isP(st[k], ".") &&
    (st[k - 1]?.kind === "word" || st[k - 1]?.kind === "quoted") &&
    st[k]!.to === (k + 1 < nb ? st[k + 1]!.from : prefix.from)
  ) {
    qualifier.unshift(identName(st[k - 1]!));
    k -= 2;
  }
  const p = k >= 0 ? st[k] : undefined;
  const pi = k;
  const innermost = open.at(-1) ?? -1;
  const clause = clauseAt(st, parens, block, innermost, nb, driver);
  const starAt = (i: number) => duckdb && clause === "select" && parens.parent[i] === block && isProjectionStar(st, i);
  const projectionStar = starAt(pi);
  const excludedStar = isW(p, "EXCLUDE") ? pi - 1 : isW(st[innermost - 1], "EXCLUDE") ? innermost - 2 : -1;
  // Snowflake `col:path`: the keys of a VARIANT are not in the model.
  const variantPath = driver === "snowflake" && isP(p, ":") && p!.to === (pi + 1 < nb ? st[pi + 1]!.from : prefix.from);

  // `extract(year from x)` and `a is distinct from b` own their `FROM`; `with d as (delete from t)` does not.
  const isOperandFrom =
    (parens.parent[pi] !== block && !isW(st[pi - 1], "DELETE")) ||
    (isW(st[pi - 1], "DISTINCT") && isW(st[pi - 2], "IS", "NOT"));

  let context: SqlContext;
  if (literal) context = { kind: "none" };
  else if (starAt(excludedStar)) {
    const owner = st[excludedStar - 2];
    context = { kind: "exclude", owner: isP(st[excludedStar - 1], ".") && owner ? identName(owner) : null };
  } else if (!p) context = qualifier.length ? { kind: "column", clause: "other" } : { kind: "statement" };
  else if (
    p.kind === "word" &&
    TABLE_INTRO.has(p.upper) &&
    !(p.upper === "FROM" && isOperandFrom) &&
    !(p.upper === "TABLE" && verb !== "TABLE" && !isW(st[pi - 1], "ALTER", "DROP", "TRUNCATE", "LOCK")) &&
    // A bare `UPDATE` is the verb only while no table of the block precedes it (`FOR UPDATE`).
    !(p.upper === "UPDATE" && refs.some((r) => r.depth === 0 && r.from < p.from))
  )
    context = { kind: "table", join: p.upper === "JOIN" || p.upper === "STRAIGHT_JOIN" };
  else if (isW(p, "LATERAL", "ONLY") && isW(st[pi - 1], "JOIN", "FROM"))
    context = { kind: "table", join: isW(st[pi - 1], "JOIN") };
  else if (isP(p, ",") && clause === "from" && parens.parent[pi] === block) context = { kind: "table", join: false };
  else if (isW(p, "AS") || isP(p, "::") || variantPath) context = { kind: "none" };
  else if (refEnds.has(pi) && !qualifier.length && (clause === "from" || clause === "other")) {
    const ref = refEnds.get(pi)!;
    context = { kind: "afterTable", ref };
  } else if (
    clause === "from" &&
    innermost > block &&
    parens.parent[innermost] === block &&
    // The list of a FROM item's modifier (`partition (p0)`, MySQL's `force index (idx)`) names
    // partitions or indexes, not columns.
    isW(st[innermost - 1], "INDEX", "KEY", "PARTITION", "SUBPARTITION")
  )
    context = { kind: "none" };
  else if (isW(p, "ON") || (clause === "on" && isW(p, "AND", "OR"))) {
    const joined = [...refs].filter((r) => r.depth === 0 && r.from < (p?.from ?? pos)).at(-1);
    context = joined ? { kind: "joinCondition", ref: joined } : { kind: "column", clause: "on" };
  } else {
    const ins = insertTarget(st, parens, open.at(-1), refEnds);
    if (ins && (isP(p, "(") || isP(p, ","))) context = { kind: "insertColumns", target: ins };
    else if (isP(p, ")") && insertTarget(st, parens, [...parens.close].find(([, c]) => c === pi)?.[0], refEnds))
      context = { kind: "afterInsertColumns" };
    else context = { kind: "column", clause };
  }

  const queryStart = block === -1 ? Math.max(range[0], bodyStart) : range[0];
  const firstProjectionClause =
    duckdb && !isW(st[queryStart], "DELETE", "UPDATE")
      ? parens.level(block, queryStart, Math.min(nb, range[1])).find((i) => isW(st[i], "SELECT", "FROM"))
      : undefined;
  return {
    context,
    qualifier: qualifier.length ? qualifier : null,
    prefix,
    refs,
    ctes: [...ctes],
    statement,
    verb,
    fromInsert: opts?.skipText ? null : fromInsertPos(st, parens, block, pos),
    lowerKeywords,
    previous: p ? p.upper : null,
    ...(duckdb && {
      projectionStar,
      fromFirst: firstProjectionClause !== undefined && isW(st[firstProjectionClause], "FROM"),
      selectColumns: clause === "qualify" ? outputColumns(st, parens, block, ...range, driver) : undefined,
    }),
  };
}

/** A bare or qualified projection star. A multiplication operator is part of an expression. */
function isProjectionStar(st: Token[], i: number): boolean {
  if (!isP(st[i], "*")) return false;
  let prev = i - 1;
  while (isP(st[prev], ".") && isIdent(st[prev - 1])) prev -= 2;
  return isW(st[prev], "SELECT", "DISTINCT", "ALL") || isP(st[prev], ",");
}

/** The projection at the caret and its FROM items, limited to this query block and UNION branch. */
export function projectionAt(text: string, pos: number, driver: SqlDriver) {
  const { tokens } = lex(text, driver);
  const { start, end } = statementTokenRange(tokens, pos);
  const st = tokens.slice(start, end);
  const i = st.findIndex((t) => isP(t, "*") && t.from <= pos && pos <= t.to);
  if (i < 0 || !isProjectionStar(st, i) || !(isP(st[i + 1], ",") || isW(st[i + 1], "FROM"))) return null;

  const parens = new Parens(st);
  const block = parens.parent[i]!;
  if (clauseAt(st, parens, block, block, i, driver) !== "select") return null;
  const [, b] = blockRange(st, parens, block, i);
  const level = parens.level(block, i + 1, b);
  const from = level.find((j) => isW(st[j], "FROM"));
  if (from === undefined) return null;
  const qualifier = isP(st[i - 1], ".") ? st[i - 2] : undefined;
  if (qualifier && isP(st[i - 3], ".")) return null;
  // USING and NATURAL merge columns. Concatenating the two tables would change the result.
  if (!qualifier && level.some((j) => isW(st[j], "USING", "NATURAL"))) return null;
  const { ctes } = parseCtes(st, parens, driver);
  const refs = parseRefs(st, parens, block, from, b, ctes, 0, driver, "catalog").map(({ ref }) => ref);
  if (!refs.length || refs.some((r) => r.kind !== "table" || r.database)) return null;
  return { star: st[i]!, qualifier, refs };
}

/** Token range of block `g`, cut to the UNION / INTERSECT / EXCEPT branch containing `caret` (a token index). */
function blockRange(st: Token[], parens: Parens, g: number, caret: number): [number, number] {
  let a = g + 1;
  let b = g === -1 ? st.length : (parens.close.get(g) ?? st.length);
  for (const i of parens.level(g, a, b)) {
    if (!SET_OPS.has(st[i]!.upper) || st[i]!.kind !== "word") continue;
    if (i < caret) a = i + 1;
    else {
      b = i;
      break;
    }
  }
  return [a, b];
}

/** The clause the caret is in: the last clause keyword of its block before it. */
function clauseAt(
  st: Token[],
  parens: Parens,
  block: number,
  innermost: number,
  caret: number,
  driver: SqlDriver,
): Clause {
  // Inside a non-query paren (function call, IN list), the clause is the one around that paren.
  const limit = innermost > block ? innermost : caret;
  let clause: Clause = "other";
  for (const i of parens.level(block, block + 1, limit)) {
    const t = st[i]!;
    if (t.kind !== "word") continue;
    if (SET_OPS.has(t.upper)) clause = "other";
    const c = clauseOf(t, driver);
    if (c) clause = c;
  }
  return clause;
}

function parseCtes(st: Token[], parens: Parens, driver: SqlDriver): { ctes: TableRef[]; bodyStart: number } {
  const ctes: TableRef[] = [];
  let bodyStart = 0;
  if (!isW(st[0], "WITH")) return { ctes, bodyStart };
  let i = 1;
  if (isW(st[i], "RECURSIVE")) i++;
  while (i < st.length && isIdent(st[i])) {
    const nameTok = st[i]!;
    i++;
    let columns: string[] | null = null;
    if (isP(st[i], "(")) {
      const c = parens.close.get(i)!;
      columns = parens
        .level(i, i + 1, c)
        .filter((j) => isIdent(st[j]))
        .map((j) => identName(st[j]!));
      i = c + 1;
    }
    if (!isW(st[i], "AS")) break;
    i++;
    while (isW(st[i], "NOT", "MATERIALIZED")) i++;
    if (!isP(st[i], "(")) break;
    const c = parens.close.get(i)!;
    columns ??= outputColumns(st, parens, i, i + 1, c, driver);
    ctes.push({
      schema: null,
      name: identName(nameTok),
      alias: null,
      aliasAt: null,
      kind: "cte",
      columns,
      from: nameTok.from,
      to: nameTok.to,
      depth: 0,
      viaJoin: false,
    });
    i = bodyStart = c + 1;
    if (!isP(st[i], ",")) break;
    i++;
  }
  return { ctes, bodyStart };
}

/** Output column names of the query in group `g` (`a..b`): aliases and plain column references. */
export function outputColumns(
  st: Token[],
  parens: Parens,
  g: number,
  a: number,
  b: number,
  driver: SqlDriver,
): string[] {
  const level = parens.level(g, a, b);
  const sel = level.find((i) => isW(st[i], "SELECT"));
  if (sel === undefined) return [];
  const out: string[] = [];
  let item: number[] = [];
  const flush = () => {
    const last = st[item.at(-1)!];
    const prev = item.length > 1 ? st[item.at(-2)!] : undefined;
    if (last && (last.kind === "word" || last.kind === "quoted") && !isW(last, "DISTINCT")) {
      if (
        item.length === 1 ||
        isW(prev, "AS") ||
        isP(prev, ".") ||
        isP(prev, ")") ||
        prev?.kind === "word" ||
        prev?.kind === "quoted"
      )
        out.push(identName(last));
    }
    item = [];
  };
  for (const i of level) {
    if (i <= sel) continue;
    const t = st[i]!;
    if (
      t.kind === "word" &&
      (t.upper === "FROM" ||
        t.upper === "WHERE" ||
        t.upper === "GROUP" ||
        t.upper === "ORDER" ||
        t.upper === "LIMIT" ||
        (driver === "duckdb" && isW(t, "HAVING", "WINDOW", "QUALIFY", "OFFSET")) ||
        SET_OPS.has(t.upper))
    )
      break;
    if (isW(t, "DISTINCT", "ALL") && !item.length) continue;
    if (isP(t, ",")) flush();
    else item.push(i);
  }
  if (item.length) flush();
  return out;
}

/** FROM / JOIN / UPDATE / INTO items of block `g` within `a..b`, each with the index of its last token. */
function parseRefs(
  st: Token[],
  parens: Parens,
  g: number,
  a: number,
  b: number,
  ctes: TableRef[],
  depth: number,
  driver: SqlDriver,
  mode: "completion" | "catalog" = "completion",
): Array<{ ref: TableRef; end: number }> {
  const out: Array<{ ref: TableRef; end: number }> = [];
  let items = 0;
  const level = parens.level(g, a, b);
  const eq = nameMatcher(driver);
  let clause: Clause = "other";
  const item = (j: number, viaJoin = false, into = false) => {
    items++;
    while (isW(st[j], "LATERAL", "ONLY")) j++;
    const t = st[j];
    if (!t || j >= b) return;
    if (isP(t, "(")) {
      const c = parens.close.get(j)!;
      const columns = outputColumns(st, parens, j, j + 1, c, driver);
      const al = alias(st, c + 1, b, driver);
      if (al)
        out.push({
          ref: {
            schema: null,
            name: al.name,
            alias: al.name,
            aliasAt: { from: al.tok.from, to: al.tok.to },
            kind: "derived",
            columns,
            from: al.tok.from,
            to: al.tok.to,
            depth,
            viaJoin,
          },
          end: al.end,
        });
      return;
    }
    if (!isIdent(t)) return;
    const parts = [t];
    let k = j + 1;
    while (isP(st[k], ".") && (st[k + 1]?.kind === "word" || st[k + 1]?.kind === "quoted")) {
      parts.push(st[k + 1]!);
      k += 2;
    }
    let end = k - 1;
    if (isP(st[k], "(") && !into) {
      if (mode === "catalog") return;
      // Table function: `generate_series(1, 3) g` (`INSERT INTO t (` is a column list).
      end = parens.close.get(k) ?? k;
      k = end + 1;
    }
    const last = parts.at(-1)!;
    const name = identName(last);
    const schema = parts.length > 1 ? identName(parts.at(-2)!) : null;
    const al = alias(st, k, b, driver);
    // An alias with a column list hides the column names from the catalog.
    if (mode === "catalog" && al && isP(st[al.end + 1], "(")) return;
    const cte = schema === null ? ctes.find((c) => eq(c.name, name)) : undefined;
    out.push({
      ref: {
        ...(parts.length > 2 ? { database: identName(parts.at(-3)!) } : {}),
        schema,
        name,
        alias: al?.name ?? null,
        aliasAt: al ? { from: al.tok.from, to: al.tok.to } : null,
        kind: cte ? "cte" : "table",
        columns: cte?.columns ?? null,
        from: last.from,
        to: last.to,
        depth,
        viaJoin,
      },
      end: al?.end ?? end,
    });
  };
  for (const i of level) {
    const t = st[i]!;
    if (t.kind === "word") {
      // A bare `UPDATE` of the row-lock clause (`FOR UPDATE`, `SKIP LOCKED`) or of MySQL's
      // `ON DUPLICATE KEY UPDATE col = …` is not the statement's verb, so no table follows it.
      if (TABLE_INTRO.has(t.upper) && t.upper !== "TABLE" && (t.upper !== "UPDATE" || items === 0)) {
        // `INSERT INTO`, `DELETE FROM`, `SELECT … INTO var` (MySQL) — only tables matter here.
        clause = "from";
        item(i + 1, t.upper === "JOIN" || t.upper === "STRAIGHT_JOIN", t.upper === "INTO");
        continue;
      }
      const c = clauseOf(t, driver);
      if (c) clause = c;
    } else if (isP(t, ",") && (clause === "from" || (mode === "catalog" && clause === "on"))) item(i + 1);
  }
  // Completion tolerates a partial FROM list. Expanding one would silently drop columns.
  if (mode === "catalog" && items !== out.length) return [];
  return out;
}

/** An alias at `k` (`AS x`, or a bare non-keyword identifier). */
function alias(st: Token[], k: number, b: number, driver: SqlDriver): { name: string; tok: Token; end: number } | null {
  let j = k;
  const as = isW(st[j], "AS");
  if (as) j++;
  const t = st[j];
  if (j >= b || !t) return null;
  if (
    t.kind === "quoted" ||
    (t.kind === "word" &&
      !CLAUSE_WORDS.has(t.upper) &&
      // A table modifier (`final`, `tablesample …`, Oracle's `as of`) is not the item's alias.
      !isTableModifier(t.text, driver) &&
      ((as && driver !== "duckdb") || !isReserved(t.text, driver)))
  ) {
    return { name: identName(t), tok: t, end: j };
  }
  return null;
}

/** The INSERT target when `open` is the `(` right after it (`INSERT INTO t (`). */
function insertTarget(
  st: Token[],
  parens: Parens,
  open: number | undefined,
  refEnds: Map<number, TableRef>,
): TableRef | null {
  if (open === undefined || !isP(st[open], "(")) return null;
  const ref = refEnds.get(open - 1);
  if (!ref) return null;
  // The ref must be introduced by INTO.
  for (let i = open - 1; i >= 0; i--) {
    if (isW(st[i], "INTO")) return parens.parent[i] === parens.parent[open] ? ref : null;
    if (st[i]!.kind === "word" && CLAUSE_WORDS.has(st[i]!.upper)) return null;
  }
  return null;
}

/** For a SELECT block without FROM: the offset to append `FROM t` at (end of its select list). */
function fromInsertPos(st: Token[], parens: Parens, block: number, pos: number): number | null {
  const end = block === -1 ? st.length : (parens.close.get(block) ?? st.length);
  const level = parens.level(block, block + 1, end);
  if (!level.length || !isW(st[level[0]!], "SELECT")) return null;
  for (const i of level) {
    const t = st[i]!;
    if (t.kind === "word" && CLAUSES[t.upper] && t.upper !== "SELECT") return null;
    if (t.kind === "word" && (SET_OPS.has(t.upper) || t.upper === "INTO")) return null;
  }
  const last = st[end - 1];
  return Math.max(pos, last && end - 1 >= 0 ? last.to : pos);
}

/**
 * Live template contexts at the analysed caret (IDEA's SQL ones): `sql-statement`
 * where a statement starts, `sql-query` where a query may (subqueries, set
 * operations), `sql-code` anywhere in code.
 */
export function templateContexts(a: Analysis): string[] {
  if (a.context.kind === "none" || a.qualifier) return [];
  const out = ["sql-code"];
  if (a.routine?.place && !["body", "statement", "query"].includes(a.routine.place)) return [];
  if (a.routine?.place === "query") out.push("sql-query");
  else if (a.context.kind === "statement") out.push("sql-statement", "sql-query");
  else if (a.previous && (a.previous === "(" || SET_OPS.has(a.previous) || a.previous === "ALL")) out.push("sql-query");
  return out;
}

/** Slots include whitespace for the typing tooltip. Only the expression itself is highlighted. */
export interface InsertValues {
  target: { name: string; schema: string | null; database?: string };
  fields: Token[];
  columns: string[] | null;
  slots: { from: number; to: number; value: ColumnSpan | null; index: number }[];
}

function readInsertHeader(st: Token[], driver: SqlDriver) {
  let i = isW(st[0], "WITH") ? parseCtes(st, new Parens(st), driver).bodyStart : 0;
  if (!isW(st[i++], "INSERT", "REPLACE")) return null;
  if (isW(st[i], "OR") && isW(st[i + 1], "ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK")) i += 2;
  while (isW(st[i], "LOW_PRIORITY", "HIGH_PRIORITY", "DELAYED", "IGNORE")) i++;
  if (isW(st[i], "INTO")) i++;
  if (!isIdent(st[i])) return null;
  const parts = [identName(st[i++]!)];
  while (isP(st[i], ".") && isIdent(st[i + 1])) {
    parts.push(identName(st[i + 1]!));
    i += 2;
  }
  const target = { name: parts.at(-1)!, schema: parts.at(-2) ?? null, database: parts.at(-3) };
  if (isW(st[i], "AS") && isIdent(st[i + 1])) i += 2;
  const fields: Token[] = [];
  if (isP(st[i], "(") && !isW(st[i + 1], "SELECT", "WITH") && !isP(st[i + 1], "(")) {
    i++;
    while (isIdent(st[i])) {
      fields.push(st[i++]!);
      if (!isP(st[i], ",")) break;
      i++;
    }
    if (!fields.length || !isP(st[i++], ")")) return null;
  }
  if (isW(st[i], "OVERRIDING") && isW(st[i + 1], "SYSTEM", "USER") && isW(st[i + 2], "VALUE")) i += 3;
  return { target, fields, source: i };
}

function readInsertValues(
  st: Token[],
  end: number,
  header: NonNullable<ReturnType<typeof readInsertHeader>>,
): InsertValues | null {
  let i = header.source + 1;
  const { target, fields } = header;
  const columns = fields.length ? fields.map(identName) : null;
  const slots: InsertValues["slots"] = [];
  do {
    if (isW(st[i], "ROW")) i++;
    if (!isP(st[i], "(")) break;
    let from = st[i++]!.to;
    let value: ColumnSpan | null = null;
    let index = 0;
    let depth = 0;
    for (; ; i++) {
      const t = st[i];
      if (!t || (depth === 0 && (isP(t, ",") || isP(t, ")")))) {
        slots.push({ from, to: t?.from ?? end, value, index });
        if (!isP(t, ",")) break;
        from = t!.to;
        value = null;
        index++;
      } else {
        if (value) value.to = t.to;
        else value = { from: t.from, to: t.to };
        if (isP(t, "(") || isP(t, "[") || isP(t, "{")) depth++;
        else if (isP(t, ")") || isP(t, "]") || isP(t, "}")) depth--;
      }
    }
    if (!isP(st[i++], ")") || !isP(st[i], ",")) break;
    i++;
  } while (i < st.length);
  return slots.length ? { target, fields, columns, slots } : null;
}

export interface ColumnSpan {
  from: number;
  to: number;
}

interface SelectOutput extends ColumnSpan {
  sourceName: string | null;
  aliased: boolean;
}

export interface InsertSelect {
  target: InsertValues["target"];
  fields: Token[];
  branches: SelectOutput[][];
}

function selectOutput(st: Token[], first: number, end: number): SelectOutput {
  const last = st[end - 1]!;
  const prev = end - first > 1 ? st[end - 2] : undefined;
  const aliased =
    !!prev &&
    isIdent(last) &&
    (isW(prev, "AS") ||
      (prev.to < last.from &&
        (isP(prev, ")") ||
          isP(prev, "]") ||
          isW(prev, "END") ||
          prev.kind === "number" ||
          prev.kind === "string" ||
          (isIdent(prev) && !isW(prev, "COLLATE", "AT", "ZONE", "INTERVAL")))));
  let i = first;
  while (i + 2 < end && isIdent(st[i]) && isP(st[i + 1], ".")) i += 2;
  const sourceName = i === end - 1 && isIdent(last) ? identName(last) : null;
  return { from: st[first]!.from, to: last.to, sourceName, aliased };
}

const projectionEnd = new Set([
  "FROM",
  "WHERE",
  "HAVING",
  "WINDOW",
  "QUALIFY",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "FOR",
  "INTO",
  "RETURNING",
]);

/** Only query outputs participate. A SELECT nested in an output expression stays part of that expression. */
function insertSelectBranches(st: Token[], driver: SqlDriver): SelectOutput[][] {
  if (!isW(st[0], "SELECT", "WITH") && !isP(st[0], "(")) return [];
  const parens = new Parens(st);
  function outputs(a: number, b: number): SelectOutput[] {
    if (!isW(st[a++], "SELECT")) return [];
    if (isW(st[a], "DISTINCT", "ALL", "UNIQUE", "DISTINCTROW")) {
      a++;
      if (isW(st[a], "ON") && isP(st[a + 1], "(")) a = parens.close.get(a + 1)! + 1;
    }
    if (isW(st[a], "TOP") && driver === "sqlServer") {
      a = isP(st[a + 1], "(") ? parens.close.get(a + 1)! + 1 : a + 2;
      if (isW(st[a], "PERCENT")) a++;
      if (isW(st[a], "WITH") && isW(st[a + 1], "TIES")) a += 2;
    }
    const fields: SelectOutput[] = [];
    let first = a;
    let brackets = 0;
    for (let i = a; i <= b; i++) {
      const t = st[i];
      const clause =
        t?.kind === "word" &&
        !isP(st[i - 1], ".") &&
        ((projectionEnd.has(t.upper) && !(isW(t, "FROM") && isW(st[i - 1], "DISTINCT"))) ||
          (isW(t, "GROUP", "ORDER", "CONNECT") && isW(st[i + 1], "BY")) ||
          (isW(t, "START") && isW(st[i + 1], "WITH")) ||
          (driver === "clickhouse" && i > first && isW(t, "FORMAT", "SETTINGS") && !isP(st[i + 1], "(")));
      const stop = i === b || (brackets === 0 && clause);
      if (stop || (!brackets && isP(t, ","))) {
        if (first >= i) return [];
        fields.push(selectOutput(st, first, i));
        if (stop) break;
        first = i + 1;
      } else if (isP(t, "(")) {
        const close = parens.close.get(i)!;
        if (close >= b) return [];
        i = close;
      } else if (isP(t, "[") || isP(t, "{")) brackets++;
      else if (isP(t, "]") || isP(t, "}")) brackets--;
      else if (
        !brackets &&
        ((isP(t, "*") && (first === i || isP(st[i - 1], "."))) ||
          (driver === "duckdb" && isW(t, "COLUMNS") && isP(st[i + 1], "(")))
      )
        return [];
    }
    return fields;
  }

  function query(a: number, b: number): SelectOutput[][] {
    // A source can be parenthesized or start with a WITH clause after the target.
    while (isP(st[a], "(") && parens.close.get(a) === b - 1) {
      a++;
      b--;
    }
    if (isW(st[a], "WITH")) {
      const inner = st.slice(a, b);
      const { bodyStart } = parseCtes(inner, new Parens(inner), driver);
      if (!bodyStart) return [];
      a += bodyStart;
    }
    const branches: SelectOutput[][] = [];
    let start = a;
    for (let i = a; i < b; i++) {
      if (isP(st[i], "(")) {
        i = parens.close.get(i)!;
        continue;
      }
      if (isW(st[i], "RETURNING") || (isW(st[i], "ON") && isW(st[i + 1], "CONFLICT", "DUPLICATE"))) {
        b = i;
        break;
      }
      if (st[i]?.kind !== "word" || !SET_OPS.has(st[i]!.upper)) continue;
      const left = query(start, i);
      if (!left.length) return [];
      branches.push(...left);
      if (isW(st[i + 1], "ALL", "DISTINCT")) i++;
      start = i + 1;
    }
    if (isP(st[start], "(")) {
      const close = parens.close.get(start)!;
      if (close >= b || (close + 1 < b && !isW(st[close + 1], "ORDER", "LIMIT", "OFFSET", "FETCH"))) return [];
      const inner = query(start + 1, close);
      return inner.length ? [...branches, ...inner] : [];
    }
    const last = outputs(start, b);
    return last.length ? [...branches, last] : [];
  }
  return query(0, st.length);
}

/** Tokenize once per edit; semicolons in literals and comments are not statement boundaries. */
export function analyzeInserts(text: string, driver: SqlDriver) {
  const { tokens } = lex(text, driver);
  const values: InsertValues[] = [];
  const selects: InsertSelect[] = [];
  let start = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i !== tokens.length && !isP(tokens[i], ";")) continue;
    if (isW(tokens[start], "INSERT", "REPLACE", "WITH")) {
      const statement = tokens.slice(start, i);
      const header = readInsertHeader(statement, driver);
      if (header) {
        if (isW(statement[header.source], "VALUES", "VALUE")) {
          const list = readInsertValues(statement, tokens[i]?.from ?? text.length, header);
          if (list) values.push(list);
        } else if (isW(statement[header.source], "SELECT", "WITH") || isP(statement[header.source], "(")) {
          const branches = insertSelectBranches(statement.slice(header.source), driver);
          if (branches.length) selects.push({ target: header.target, fields: header.fields, branches });
        }
      }
    }
    start = i + 1;
  }
  return { values, selects };
}

export function valuesSlot(lists: readonly InsertValues[], pos: number) {
  for (const list of lists) {
    if (pos < list.slots[0]!.from) break;
    if (pos > list.slots.at(-1)!.to) continue;
    const slot = list.slots.find((s) => s.from <= pos && pos <= s.to);
    if (slot) return { target: list.target, columns: list.columns, index: slot.index };
  }
  return null;
}
