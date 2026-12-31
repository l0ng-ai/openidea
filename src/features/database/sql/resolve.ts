/**
 * Name resolution over console SQL: what an identifier refers to (table, CTE,
 * alias, column) for inspections (IDEA's "Unable to resolve…"), Go to
 * Declaration and Quick Documentation. Built on the caret analysis, so it is
 * as lexical and forgiving as completion; names it cannot judge (unknown
 * tables' columns, dialect pseudo-columns) are left alone.
 */
import type { DbCompletion, DbCompletionColumn, DbCompletionTable } from "@/platform/ipc";
import { analyze, type Analysis, type TableRef } from "./analyze";
import {
  CLAUSE_WORDS,
  DATA_TYPES,
  functions,
  identifierKey,
  isReserved,
  isTableModifier,
  nameMatcher,
  statementStarters,
  type SqlDriver,
} from "./dialect";
import { identName, lex, type Lexed, type Token } from "./lexer";

export type SqlSymbol =
  | { kind: "table"; table: DbCompletionTable }
  | { kind: "cte"; name: string; def: Span }
  /** A FROM item's alias (or a derived table); `table` when it aliases a catalog table. */
  | { kind: "alias"; name: string; def: Span; table?: DbCompletionTable }
  | { kind: "column"; name: string; column?: DbCompletionColumn; table?: DbCompletionTable; owner: string }
  | { kind: "schema"; name: string };

type NameKind = "table" | "alias" | "column";

/** Statements that call a procedure. */
const CALLS = new Set(["EXEC", "EXECUTE", "CALL"]);

const starterWords = new Map<SqlDriver, Set<string>>();
/** The words a statement of the dialect starts with (`SELECT`, `PRAGMA`, `EXEC`…), upper-cased. */
function startersOf(driver: SqlDriver): Set<string> {
  let words = starterWords.get(driver);
  if (!words)
    starterWords.set(driver, (words = new Set([...statementStarters(driver).map((s) => s.split(" ")[0]!), ...CALLS])));
  return words;
}

/** How a resolved name is coloured; a schema keeps the plain colour. */
const SYMBOL_NAMES: Record<SqlSymbol["kind"], NameKind | null> = {
  table: "table",
  cte: "table",
  alias: "alias",
  column: "column",
  schema: null,
};

export interface Span {
  from: number;
  to: number;
}

export interface Resolved extends Span {
  symbol: SqlSymbol | null;
  catalogTable?: { catalog: string; schema: string; table: string };
  /** Set when the name should resolve but doesn't. */
  problem?: string;
}

export interface SqlProblem extends Span {
  message: string;
}

/** Statements whose names are checked; DDL and dialect commands are left alone. */
const CHECKED = new Set(["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "REPLACE"]);
/** Qualifiers with a meaning of their own (upserts, triggers). */
const PSEUDO_TABLES = new Set(["EXCLUDED", "NEW", "OLD"]);
/** Bare words that are not column references. */
const NOT_COLUMNS = new Set(
  (
    "TRUE FALSE NULL DEFAULT UNKNOWN CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP LOCALTIME LOCALTIMESTAMP " +
    "CURRENT_USER SESSION_USER USER INTERVAL ESCAPE COLLATE NULLS FIRST LAST DO NOTHING CONFLICT RECURSIVE " +
    "ROWID OID CTID _ROWID_ GLOB REGEXP MATCH ROWS RANGE GROUPS PRECEDING FOLLOWING UNBOUNDED CURRENT ROW OVER " +
    "PARTITION FILTER WITHIN ONLY TIES NEXT IGNORE ABORT FAIL ROLLBACK DUPLICATE KEY ISNULL NOTNULL SIMILAR " +
    "TOP PERCENT ANY SOME ALL DISTINCT ZONE YEAR MONTH DAY HOUR MINUTE SECOND EPOCH SEPARATOR PRIOR LEADING " +
    "TRAILING BOTH NOWAIT SKIP LOCKED SHARE MODE BINARY UNSIGNED SIGNED"
  ).split(" "),
);
/** Snowflake: select-list modifiers, sampling words, pseudo-columns and date parts. */
const SNOWFLAKE_NOT_COLUMNS = new Set(
  (
    "EXCLUDE RENAME REPLACE BERNOULLI SYSTEM BLOCK SEED REPEATABLE LEVEL RESPECT QUARTER WEEK WEEKOFYEAR DAYOFWEEK " +
    "DAYOFYEAR DAYOFMONTH MILLISECOND MICROSECOND NANOSECOND YEARS MONTHS DAYS HOURS MINUTES SECONDS WEEKS YY YYYY " +
    "MM MON DD HH MI SS MS US NS"
  ).split(" "),
);

export function findTable(
  model: DbCompletion | null,
  schema: string | null,
  name: string,
  driver: SqlDriver = "sqlite",
): DbCompletionTable | undefined {
  const eq = nameMatcher(driver);
  const tables = model?.tables ?? [];
  if (schema) return tables.find((t) => eq(t.schema, schema) && eq(t.name, name));
  return (
    tables.find((t) => eq(t.schema, model?.defaultSchema) && eq(t.name, name)) ?? tables.find((t) => eq(t.name, name))
  );
}

const isName = (t: Token | undefined): t is Token => !!t && (t.kind === "word" || t.kind === "quoted");
const isP = (t: Token | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;

/** Skip bulk inspection on single statements above this token count; on-demand `resolveAt()` still works. */
const MAX_INSPECT_STATEMENT_TOKENS = 1_500;
/** Cap total quadratic work (`tokens_checked * statement_tokens`) across multi-statement files. */
const MAX_INSPECT_WORK = 2_000_000;

/**
 * For ClickHouse `INSERT ... FORMAT <fmt> <data>`, returns the first inline data token index.
 * Ignores `SELECT ... FORMAT` output clauses, `FORMAT` column aliases, and `INSERT ... VALUES`.
 */
function clickhouseFormatDataStart(tokens: readonly Token[], a: number, b: number): number {
  let k = a;
  if (tokens[k]?.kind === "word" && tokens[k]!.upper === "WITH") {
    let depth = 0;
    k++;
    while (k < b) {
      if (isP(tokens[k], "(")) depth++;
      else if (isP(tokens[k], ")")) depth = Math.max(0, depth - 1);
      else if (depth === 0 && tokens[k]?.kind === "word" && tokens[k]!.upper === "INSERT") break;
      k++;
    }
  }
  if (k >= b || tokens[k]?.kind !== "word" || tokens[k]!.upper !== "INSERT") return b;
  let depth = 0;
  let sawSelect = false;
  let sawInputCall = false;
  for (let i = k + 1; i + 1 < b; i++) {
    const t = tokens[i]!;
    if (isP(t, "(")) depth++;
    else if (isP(t, ")")) depth = Math.max(0, depth - 1);
    else if (depth === 0 && t.kind === "word") {
      if (t.upper === "VALUES" && !sawSelect) return b;
      if (t.upper === "SELECT") {
        sawSelect = true;
        continue;
      }
      if (sawSelect && t.upper === "INPUT" && isP(tokens[i + 1], "(")) {
        sawInputCall = true;
        continue;
      }
      if (t.upper === "FORMAT") {
        const prev = tokens[i - 1];
        const next = tokens[i + 1];
        if (
          (!sawSelect || sawInputCall) &&
          !isP(prev, ".") &&
          !isP(prev, ",") &&
          !(prev?.kind === "word" && (prev.upper === "AS" || prev.upper === "SELECT")) &&
          next?.kind === "word" &&
          (!CLAUSE_WORDS.has(next.upper) || next.upper === "VALUES")
        ) {
          return i + 2;
        }
      }
    }
  }
  return b;
}

/** Words the next word belongs to: `collate de`, `at zone`, `over w`. */
const NOT_BEFORE_ALIAS = new Set(["COLLATE", "AT", "ZONE", "INTERVAL", "OVER"]);

export class SqlResolver {
  readonly lexed: Lexed;
  private readonly words: Set<string>;
  /** Token ranges `[a, b)` of the statements (`;` included), and each token's statement. */
  private readonly statements: Array<[number, number]> = [];
  private readonly statementOf: number[] = [];
  private readonly statementInspectEnd: number[] = [];
  private readonly statementLexed = new Map<number, Lexed>();
  private readonly statementAliases = new Map<number, Set<string>>();

  constructor(
    readonly text: string,
    readonly driver: SqlDriver,
    readonly model: DbCompletion | null,
  ) {
    this.lexed = lex(text, driver);
    this.words = new Set([
      ...DATA_TYPES[driver].map((t) => t.toUpperCase()),
      ...functions(driver).map((f) => f.name.toUpperCase()),
    ]);
    const toks = this.lexed.tokens;
    let a = 0;
    for (let i = 0; i < toks.length; i++) {
      if (!isP(toks[i], ";")) continue;
      let end = i + 1;
      const inspectEnd = driver === "clickhouse" ? clickhouseFormatDataStart(toks, a, end) : end;
      if (inspectEnd < end) {
        // Inline FORMAT data extends opaquely to EOF so semicolons in unquoted rows never split statements.
        end = toks.length;
        i = toks.length;
      }
      this.statements.push([a, end]);
      this.statementInspectEnd.push(inspectEnd);
      while (this.statementOf.length < end) this.statementOf.push(this.statements.length - 1);
      a = end;
    }
    if (a < toks.length || !this.statements.length) {
      const end = toks.length;
      const inspectEnd = driver === "clickhouse" ? clickhouseFormatDataStart(toks, a, end) : end;
      this.statements.push([a, end]);
      this.statementInspectEnd.push(inspectEnd);
      while (this.statementOf.length < end) this.statementOf.push(this.statements.length - 1);
    }
  }

  /** Tokens of token `i`'s statement up to inline ClickHouse FORMAT data. */
  private lexedFor(i: number): Lexed {
    const s = this.statementOf[i]!;
    let l = this.statementLexed.get(s);
    if (!l) {
      const [a] = this.statements[s]!;
      const end = this.statementInspectEnd[s]!;
      l = { tokens: this.lexed.tokens.slice(a, end), comments: this.lexed.comments };
      this.statementLexed.set(s, l);
    }
    return l;
  }

  /** Whether token `i` is SQL to read: not inline ClickHouse FORMAT data. */
  private inspected(i: number): boolean {
    const s = this.statementOf[i];
    return s !== undefined && i < this.statementInspectEnd[s]!;
  }

  /** The name token at `pos` (caret inside or at either edge). */
  tokenAt(pos: number): number {
    const toks = this.lexed.tokens;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.from > pos) break;
      if (pos <= t.to && isName(t)) return i;
    }
    return -1;
  }

  resolveAt(pos: number): Resolved | null {
    const i = this.tokenAt(pos);
    return i < 0 ? null : this.resolve(i);
  }

  /** Resolves token `i`; `null` when it is no name (keywords, function names…). */
  resolve(i: number, analysis?: Analysis): Resolved | null {
    if (!this.inspected(i)) return null;
    const eq = nameMatcher(this.driver);
    const toks = this.lexed.tokens;
    const t = toks[i]!;
    if (!isName(t) || (t.kind === "word" && CLAUSE_WORDS.has(t.upper))) return null;
    if (this.driver === "snowflake" && isVariantKey(toks, i)) return null;
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const name = identName(t);
    const span = { from: t.from, to: t.to };
    const a = analysis ?? analyze(this.text, t.from, this.driver, this.lexedFor(i), { skipText: true });
    const checked = CHECKED.has(a.verb) || (this.driver === "duckdb" && a.verb === "FROM");
    const loaded = !!this.model?.tables.length;
    const ctx = a.context;
    const qualifier = a.qualifier;

    // `x.` — a table reference (or schema) qualifying the next name.
    if (isP(next, ".") && next!.from === t.to && isName(toks[i + 2])) {
      if (ctx.kind === "table" || (qualifier && qualifier.length)) return this.schema(name, span);
      const ref = this.findRef(a.refs, null, name);
      if (ref) return { ...span, symbol: this.refSymbol(ref) };
      const cte = a.ctes.find((c) => eq(c.name, name));
      if (cte) return { ...span, symbol: { kind: "cte", name: cte.name, def: { from: cte.from, to: cte.to } } };
      if (this.model?.tables.some((x) => eq(x.schema, name))) return this.schema(name, span);
      if (!checked || PSEUDO_TABLES.has(name.toUpperCase()) || ctx.kind === "none") return { ...span, symbol: null };
      // A fully qualified column may live in a catalog the model does not hold.
      if (
        (this.driver === "snowflake" || this.driver === "duckdb") &&
        isP(toks[i + 3], ".") &&
        isP(toks[i + 5], ".") &&
        isName(toks[i + 6])
      )
        return { ...span, symbol: null };
      return { ...span, symbol: null, problem: `Unable to resolve symbol '${name}'` };
    }

    // An alias being defined.
    const defined = a.refs.find((r) => r.aliasAt?.from === t.from);
    if (defined) return { ...span, symbol: this.refSymbol(defined) };

    switch (ctx.kind) {
      case "none":
        return null;
      case "statement":
        // A fragment's first name (`// language=sql` on `id, name` or a condition, a mapper's `<sql>`):
        // a column, like the names after it. A statement's word (`SHOW TABLES`, `THROW 50000`) is followed
        // by a name or a value, a column by punctuation, a keyword or nothing.
        if (t.kind === "word" && startersOf(this.driver).has(t.upper)) return null;
        if (
          next &&
          next.kind !== "punct" &&
          !(next.kind === "word" && (CLAUSE_WORDS.has(next.upper) || isReserved(next.text, this.driver)))
        )
          return null;
        break;
      case "table": {
        // Table functions (`generate_series(1, 3)`), `DROP TABLE IF EXISTS`.
        if (isP(next, "(") && !isIntoTarget(toks, i)) return null;
        if (t.kind === "word" && (t.upper === "IF" || t.upper === "ONLY" || t.upper === "LATERAL")) return null;
        if (this.driver === "duckdb" && qualifier && qualifier.length > 1) {
          const catalogTable =
            qualifier.length === 2 ? { catalog: qualifier[0]!, schema: qualifier[1]!, table: name } : undefined;
          return { ...span, symbol: null, catalogTable };
        }
        const schema = qualifier?.at(-1) ?? null;
        const cte = schema ? undefined : a.ctes.find((c) => eq(c.name, name));
        if (cte) return { ...span, symbol: { kind: "cte", name: cte.name, def: { from: cte.from, to: cte.to } } };
        const table = findTable(this.model, schema, name, this.driver);
        if (table) return { ...span, symbol: { kind: "table", table } };
        if (!loaded || (a.verb !== "DROP" && a.verb !== "ALTER" && !checked)) return { ...span, symbol: null };
        if (schema && !this.model!.tables.some((x) => eq(x.schema, schema))) return { ...span, symbol: null };
        // Snowflake `database.schema.table`: the table may live in a database the model does not hold.
        if (this.driver === "snowflake" && qualifier && qualifier.length > 1) return { ...span, symbol: null };
        return { ...span, symbol: null, problem: `Unable to resolve table '${name}'` };
      }
      case "afterTable":
        return null;
      case "insertColumns": {
        const cols = this.columnsOf(ctx.target);
        const col = cols?.find((c) => eq(c.name, name));
        if (col || !cols || ctx.target.database)
          return { ...span, symbol: col ? this.columnSymbol(ctx.target, col) : null };
        return { ...span, symbol: null, problem: `Unable to resolve column '${name}'` };
      }
      case "afterInsertColumns":
        return null;
      case "column":
      case "exclude":
      case "joinCondition":
        break;
    }

    if (qualifier) {
      if (this.driver === "duckdb" && qualifier.length > 2) return { ...span, symbol: null };
      const ref =
        qualifier.length === 1
          ? this.findRef(a.refs, null, qualifier[0]!)
          : this.findRef(a.refs, qualifier.at(-2)!, qualifier.at(-1)!);
      if (!ref) return { ...span, symbol: null };
      const cols = this.columnsOf(ref);
      const col = cols?.find((c) => eq(c.name, name));
      if (col) return { ...span, symbol: this.columnSymbol(ref, col) };
      if (!cols || !checked || ref.database) return { ...span, symbol: null };
      return { ...span, symbol: null, problem: `Unable to resolve column '${name}'` };
    }

    // A bare word: a column unless it is a function, a type, a keyword or an alias being defined.
    if (isP(next, "(") || isP(next, "=>") || isP(prev, "::") || (prev?.kind === "word" && prev.upper === "AS"))
      return null;
    if (
      t.kind === "word" &&
      (isReserved(t.text, this.driver) ||
        NOT_COLUMNS.has(t.upper) ||
        this.words.has(t.upper) ||
        (this.driver === "duckdb" && t.upper === "EXCLUDE" && isP(prev, "*")) ||
        (this.driver === "snowflake" && (SNOWFLAKE_NOT_COLUMNS.has(t.upper) || t.upper.startsWith("METADATA$"))))
    )
      return null;
    // `count(*) n`, `arr[1] n`, `{'a': 1} k`, `case … end grp`: an alias after an expression.
    if (
      prev &&
      (prev.kind === "quoted" ||
        prev.kind === "number" ||
        prev.kind === "string" ||
        isP(prev, ")") ||
        isP(prev, "]") ||
        isP(prev, "}") ||
        (prev.kind === "word" &&
          (!CLAUSE_WORDS.has(prev.upper) || prev.upper === "END") &&
          !(this.driver === "duckdb" && prev.upper === "QUALIFY")))
    )
      return null;
    for (const ref of a.refs) {
      const col = this.columnsOf(ref)?.find((c) => eq(c.name, name));
      if (col) return { ...span, symbol: this.columnSymbol(ref, col) };
    }
    const ref = this.findRef(a.refs, null, name);
    if (ref) return { ...span, symbol: this.refSymbol(ref) };
    const clause = ctx.kind === "column" ? ctx.clause : "on";
    const judged =
      checked &&
      loaded &&
      a.refs.length > 0 &&
      a.refs.every((r) => this.columnsOf(r) !== null && !r.database) &&
      clause !== "other" &&
      clause !== "values" &&
      clause !== "limit" &&
      !this.outputAliases(i).has(identifierKey(name, this.driver));
    return judged
      ? { ...span, symbol: null, problem: `Unable to resolve column '${name}'` }
      : { ...span, symbol: null };
  }

  /**
   * What each name of the text is, as DataGrip colours it: a table (or CTE), an alias (of a table or
   * of an output column) or a column; a procedure call's names are none of them. Lexical, so it needs
   * no schema model.
   */
  names(): Array<Span & { kind: NameKind }> {
    const eq = nameMatcher(this.driver);
    const toks = this.lexed.tokens;
    const out: Array<Span & { kind: NameKind }> = [];
    toks.forEach((t, i) => {
      if (!isName(t) || (t.kind === "word" && CLAUSE_WORDS.has(t.upper)) || !this.inspected(i)) return;
      const a = analyze(this.text, t.from, this.driver, this.lexedFor(i), { skipText: true });
      // A procedure call names a routine and passes values: neither is a table or a column.
      if (CALLS.has(a.verb)) return;
      const prev = toks[i - 1];
      const next = toks[i + 1];
      const tables = a.refs.filter((r) => r.kind !== "derived");
      let kind: NameKind | null = null;
      if (tables.some((r) => r.from === t.from) || a.ctes.some((c) => c.from === t.from)) kind = "table";
      else if (a.refs.some((r) => r.aliasAt?.from === t.from)) kind = "alias";
      else if (isP(next, ".") && next!.from === t.to && isName(toks[i + 2])) {
        // The qualifier of `x.name`: an alias or a table (a schema keeps the plain colour).
        const name = identName(t);
        if (a.refs.some((r) => r.alias !== null && eq(r.alias, name))) kind = "alias";
        else if (tables.some((r) => eq(r.name, name)) || a.ctes.some((c) => eq(c.name, name))) kind = "table";
      } else if (
        prev?.kind === "word" &&
        prev.upper === "AS" &&
        // A table modifier after AS (`as of`, Oracle's flashback) names no alias either.
        !(
          t.kind === "word" &&
          (isReserved(t.text, this.driver) || this.words.has(t.upper) || isTableModifier(t.text, this.driver))
        )
      )
        kind = "alias";
      // An output alias defined without AS, after an expression (`id n`, `count(*) n`, `end grp`),
      // as resolve() reads it — with the same guards that keep functions, types and keywords out.
      // It ends an item of the output list: elsewhere two words in a row are DDL or options.
      else if (
        prev &&
        a.context.kind === "column" &&
        (a.context.clause === "select" || a.context.clause === "returning") &&
        !(prev.kind === "word" && NOT_BEFORE_ALIAS.has(prev.upper)) &&
        (!next ||
          isP(next, ",") ||
          isP(next, ")") ||
          isP(next, ";") ||
          (next.kind === "word" && CLAUSE_WORDS.has(next.upper))) &&
        (isP(prev, ")") ||
          isP(prev, "]") ||
          isP(prev, "}") ||
          prev.kind === "number" ||
          prev.kind === "string" ||
          prev.kind === "quoted" ||
          (prev.kind === "word" &&
            (!CLAUSE_WORDS.has(prev.upper) || prev.upper === "END") &&
            !(this.driver === "duckdb" && prev.upper === "QUALIFY"))) &&
        !(
          t.kind === "word" &&
          (isReserved(t.text, this.driver) ||
            NOT_COLUMNS.has(t.upper) ||
            this.words.has(t.upper) ||
            (this.driver === "duckdb" && t.upper === "EXCLUDE" && isP(prev, "*")) ||
            (this.driver === "snowflake" && (SNOWFLAKE_NOT_COLUMNS.has(t.upper) || t.upper.startsWith("METADATA$"))))
        )
      )
        kind = "alias";
      else {
        const symbol = this.resolve(i, a)?.symbol;
        if (symbol !== undefined) kind = symbol ? SYMBOL_NAMES[symbol.kind] : "column";
      }
      if (kind) out.push({ from: t.from, to: t.to, kind });
    });
    return out;
  }

  /**
   * Every unresolved name within the inspection budget; oversized statements/files skip bulk
   * checking while on-demand `resolveAt()` continues to work.
   */
  problems(): SqlProblem[] {
    const out: SqlProblem[] = [];
    if (!this.model?.tables.length) return out;
    const toks = this.lexed.tokens;
    let workBudget = MAX_INSPECT_WORK;
    for (let s = 0; s < this.statements.length && workBudget > 0; s++) {
      const [a] = this.statements[s]!;
      const first = toks[a];
      if (!first) continue;
      if (first.kind === "word") {
        const verb = first.upper;
        if (!CHECKED.has(verb) && verb !== "DROP" && verb !== "ALTER" && !(this.driver === "duckdb" && verb === "FROM"))
          continue;
      }
      const end = this.statementInspectEnd[s]!;
      const stmtLen = end - a;
      if (stmtLen <= 0 || stmtLen > MAX_INSPECT_STATEMENT_TOKENS) continue;
      for (let i = a; i < end && workBudget > 0; i++) {
        if (!isName(toks[i])) continue;
        workBudget -= stmtLen;
        const r = this.resolve(i);
        if (r?.problem) out.push({ from: r.from, to: r.to, message: r.problem });
      }
    }
    return out;
  }

  private schema(name: string, span: Span): Resolved {
    const eq = nameMatcher(this.driver);
    return { ...span, symbol: this.model?.tables.some((x) => eq(x.schema, name)) ? { kind: "schema", name } : null };
  }

  private findRef(refs: readonly TableRef[], schema: string | null, name: string): TableRef | undefined {
    const eq = nameMatcher(this.driver);
    return refs.find((r) => (r.alias ? eq(r.alias, name) : eq(r.name, name) && (!schema || eq(r.schema, schema))));
  }

  private refTable(ref: TableRef): DbCompletionTable | undefined {
    if (ref.kind !== "table" || (this.driver === "duckdb" && ref.database !== undefined)) return undefined;
    return findTable(this.model, ref.schema, ref.name, this.driver);
  }

  private refSymbol(ref: TableRef): SqlSymbol {
    const table = this.refTable(ref);
    if (ref.alias && ref.aliasAt) return { kind: "alias", name: ref.alias, def: ref.aliasAt, table };
    if (table) return { kind: "table", table };
    return { kind: "cte", name: ref.name, def: { from: ref.from, to: ref.to } };
  }

  /** Columns of a FROM item; `null` when unknown (not in the model, `select *` subqueries). */
  private columnsOf(ref: TableRef): Array<{ name: string; column?: DbCompletionColumn }> | null {
    if (ref.columns) return ref.columns.length ? ref.columns.map((name) => ({ name })) : null;
    const table = this.refTable(ref);
    // A table listed without columns is one whose columns were not read (a large Snowflake database).
    return table?.columns.length ? table.columns.map((c) => ({ name: c.name, column: c })) : null;
  }

  private columnSymbol(ref: TableRef, col: { name: string; column?: DbCompletionColumn }): SqlSymbol {
    const table = this.refTable(ref);
    return { kind: "column", name: col.name, column: col.column, table, owner: ref.alias ?? ref.name };
  }

  /** Select-list aliases of token `i`'s statement (usable in ORDER BY / GROUP BY / HAVING). */
  private outputAliases(i: number): Set<string> {
    const s = this.statementOf[i]!;
    const cached = this.statementAliases.get(s);
    if (cached) return cached;
    const out = new Set<string>();
    const toks = this.lexedFor(i).tokens;
    for (let k = 1; k < toks.length; k++) {
      const t = toks[k]!;
      if (!isName(t)) continue;
      const prev = toks[k - 1]!;
      if (
        (prev.kind === "word" &&
          (prev.upper === "AS" ||
            prev.upper === "END" ||
            (!CLAUSE_WORDS.has(prev.upper) && !(this.driver === "duckdb" && prev.upper === "QUALIFY")))) ||
        isP(prev, ")") ||
        isP(prev, "]") ||
        isP(prev, "}") ||
        prev.kind === "number" ||
        prev.kind === "string" ||
        prev.kind === "quoted"
      )
        out.add(identifierKey(identName(t), this.driver));
    }
    this.statementAliases.set(s, out);
    return out;
  }
}

/** Whether name token `i` is a key of a Snowflake VARIANT path: `src:a.b`, `src['a'].b`. */
function isVariantKey(toks: readonly Token[], i: number): boolean {
  let j = i;
  while (isP(toks[j - 1], ".")) {
    if (isP(toks[j - 2], "]")) return true;
    if (!isName(toks[j - 2])) return false;
    j -= 2;
  }
  return isP(toks[j - 1], ":") && toks[j - 1]!.to === toks[j]!.from;
}

/** Whether token `i` follows INSERT / REPLACE INTO (so a `(` after it lists columns). */
function isIntoTarget(toks: readonly Token[], i: number): boolean {
  let j = i - 1;
  while (isP(toks[j], ".") && isName(toks[j - 1])) j -= 2;
  return toks[j]?.kind === "word" && toks[j]!.upper === "INTO";
}
