import { lex, type Token } from "./lexer";
import type { SqlDriver } from "./dialect";

/** Statements that only read. */
const READ_VERBS = new Set(["SELECT", "WITH", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
/** Words that make a reading statement write (data-modifying CTEs, SELECT INTO, row locks, sequences). */
const WRITES = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "INTO",
  "NEXTVAL",
  "SETVAL",
  "SET_CONFIG",
  "CALL",
  "EXEC",
  "EXECUTE",
]);

/** SQLite pragmas that only inspect the database, never change settings or write. */
const SQLITE_READ_PRAGMAS = new Set([
  "TABLE_INFO",
  "TABLE_XINFO",
  "TABLE_LIST",
  "INDEX_LIST",
  "INDEX_INFO",
  "INDEX_XINFO",
  "FOREIGN_KEY_LIST",
  "FOREIGN_KEY_CHECK",
  "DATABASE_LIST",
  "COLLATION_LIST",
  "FUNCTION_LIST",
  "MODULE_LIST",
  "PRAGMA_LIST",
  "COMPILE_OPTIONS",
  "INTEGRITY_CHECK",
  "QUICK_CHECK",
  "STATS",
  "PAGE_COUNT",
  "FREELIST_COUNT",
]);

/** Snowflake's stage listings read too. */
const SNOWFLAKE_READ_VERBS = new Set(["LIST", "LS"]);
/** DuckDB's FROM-first form (`FROM t SELECT …`) is a SELECT in a different word order; SUMMARIZE profiles a table. */
const DUCKDB_READ_VERBS = new Set(["FROM", "SUMMARIZE"]);
/** Snowflake functions that act on the account or depend on the statements run before. */
const SNOWFLAKE_WRITES = /^(SYSTEM\$.*|LAST_QUERY_ID|RESULT_SCAN)$/;

/**
 * Whether `text` holds a MySQL/MariaDB executable comment, which the server runs as SQL.
 * Like the backend's `mysql_guard`, refuse one anywhere outside a string or quoted identifier,
 * even inside a comment (there the client and server comment rules may diverge).
 */
export function hasMysqlExecutableComment(text: string): boolean {
  const strings = lex(text, "mysql").tokens.filter((t) => t.kind === "string" || t.kind === "quoted");
  for (let i = 0; i + 3 <= text.length; i++) {
    if (!text.startsWith("/*!", i) && !/^\/\*[mM]!/.test(text.slice(i, i + 4))) continue;
    if (!strings.some((t) => i >= t.from && i < t.to)) return true;
  }
  return false;
}

/** Whether a SQLite `PRAGMA` statement is one of the read-only metadata queries. */
function sqlitePragmaReadOnly(tokens: readonly Token[], first: number): boolean {
  const token = (offset: number) => tokens[first + offset];
  const head = token(1);
  if (!head || head.kind !== "word") return false;
  const name = token(2)?.text === "." && token(3)?.kind === "word" ? token(3)!.upper : head.upper;
  return SQLITE_READ_PRAGMAS.has(name) && !tokens.slice(first + 1).some((t) => t.text === "=");
}

/** Whether running `text` again only reads (paging a result re-runs its query). */
export function isReadOnlyQuery(text: string, driver: SqlDriver): boolean {
  const lexed = lex(text, driver);
  const tokens = lexed.tokens;
  const first = tokens.find((t) => t.text !== "(");
  if (!first || first.kind !== "word") return false;
  if (driver === "mysql" && hasMysqlExecutableComment(text)) return false;
  const snowflake = driver === "snowflake";
  const writes = tokens.some(
    (t) => t.kind === "word" && (WRITES.has(t.upper) || (snowflake && SNOWFLAKE_WRITES.test(t.upper))),
  );
  if (first.upper === "PRAGMA") {
    return driver === "sqlite" && !writes && sqlitePragmaReadOnly(tokens, tokens.indexOf(first));
  }
  if (
    !READ_VERBS.has(first.upper) &&
    !(snowflake && SNOWFLAKE_READ_VERBS.has(first.upper)) &&
    !(driver === "duckdb" && DUCKDB_READ_VERBS.has(first.upper))
  )
    return false;
  return !writes;
}
