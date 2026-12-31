/** Per-dialect SQL vocabulary: reserved words, statement starters and built-in functions. */
import type { DataSource, DbDriver } from "@/platform/ipc";
import type { RoutinePlace } from "./plpgsql";

/** DuckDB speaks its own SQL over the generic JDBC transport. */
export type SqlDriver = DbDriver | "duckdb";

export function sqlDriverOf(source: Pick<DataSource, "driver" | "vendor" | "url"> | null | undefined): SqlDriver {
  if (source?.driver === "jdbc" && (source.vendor === "duckdb" || /^jdbc:duckdb:/i.test(source.url?.trim() ?? "")))
    return "duckdb";
  return source?.driver ?? "sqlite";
}

export interface SqlFunction {
  name: string;
  /** Parameter list shown in the popup, without parentheses. */
  params: string;
  returns?: string;
  aggregate?: boolean;
  table?: boolean;
}

/** Words that must be quoted when used as identifiers (the common core of the three dialects). */
const RESERVED = new Set(
  (
    "ALL AND ANY AS ASC BETWEEN BY CASE CAST CHECK COLLATE COLUMN CONSTRAINT CREATE CROSS CURRENT_DATE " +
    "CURRENT_TIME CURRENT_TIMESTAMP DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FETCH FOR " +
    "FOREIGN FROM FULL GRANT GROUP HAVING IN INNER INSERT INTERSECT INTO IS JOIN LEFT LIKE LIMIT NATURAL NOT " +
    "NULL OFFSET ON OR ORDER OUTER PRIMARY REFERENCES RIGHT SELECT SET TABLE THEN TO TRUE UNION UNIQUE UPDATE " +
    "USING VALUES WHEN WHERE WINDOW WITH"
  ).split(" "),
);

/** Snowflake's reserved words, and the keywords that end a FROM item there (never an implicit alias). */
const SNOWFLAKE_RESERVED = new Set(
  (
    "ACCOUNT ALTER ASOF CONNECT CONNECTION CURRENT CURRENT_USER DATABASE FOLLOWING GSCLUSTER ILIKE INCREMENT ISSUE " +
    "LATERAL LOCALTIME LOCALTIMESTAMP MATCH_RECOGNIZE MINUS OF ORGANIZATION PIVOT QUALIFY REGEXP REVOKE RLIKE ROW " +
    "ROWS SAMPLE SCHEMA SOME START TABLESAMPLE TRIGGER TRY_CAST UNPIVOT VIEW WHENEVER"
  ).split(" "),
);

/**
 * SQL Server's reserved keywords (Transact-SQL), less those that are called like functions
 * (`COALESCE`, `CONVERT`, `NULLIF`, `TRY_CONVERT`).
 */
const SQLSERVER_RESERVED = new Set(
  (
    "ADD ALTER AUTHORIZATION BACKUP BEGIN BREAK BROWSE BULK CASCADE CHECKPOINT CLOSE CLUSTERED COMMIT COMPUTE " +
    "CONTAINS CONTAINSTABLE CONTINUE CURRENT CURRENT_USER CURSOR DATABASE DBCC DEALLOCATE DECLARE DENY DISK " +
    "DISTRIBUTED DOUBLE DUMP ERRLVL ESCAPE EXEC EXECUTE EXIT EXTERNAL FILE FILLFACTOR FREETEXT FREETEXTTABLE " +
    "FUNCTION GOTO HOLDLOCK IDENTITY IDENTITY_INSERT IDENTITYCOL IF INDEX KEY KILL LINENO LOAD MERGE NATIONAL " +
    "NOCHECK NONCLUSTERED OF OFF OFFSETS OPEN OPENDATASOURCE OPENQUERY OPENROWSET OPENXML OPTION OVER PERCENT " +
    "PIVOT PLAN PRECISION PRINT PROC PROCEDURE PUBLIC RAISERROR READ READTEXT RECONFIGURE REPLICATION RESTORE " +
    "RESTRICT RETURN REVERT REVOKE ROLLBACK ROWCOUNT ROWGUIDCOL RULE SAVE SCHEMA SECURITYAUDIT SESSION_USER " +
    "SETUSER SHUTDOWN SOME STATISTICS SYSTEM_USER TABLESAMPLE TEXTSIZE TOP TRAN TRANSACTION TRIGGER TRUNCATE " +
    "TSEQUAL UNPIVOT UPDATETEXT USE USER VARYING VIEW WAITFOR WHILE WITHIN WRITETEXT"
  ).split(" "),
);

/**
 * Words that may follow a FROM / JOIN item as its modifier clause and are never an implicit alias
 * of it: `TABLESAMPLE`/`PARTITION` (PostgreSQL, MySQL, Oracle), MySQL's index hints (`FORCE INDEX`…),
 * ClickHouse's `FINAL`/`PREWHERE`/`SAMPLE`/`SETTINGS`, Oracle's `PIVOT`/`AS OF`/`VERSIONS BETWEEN`.
 * Snowflake's and SQL Server's are in their reserved lists.
 */
const TABLE_MODIFIERS: Partial<Record<SqlDriver, Set<string>>> = {
  postgres: new Set(["PARTITION", "TABLESAMPLE"]),
  mysql: new Set(["PARTITION", "FORCE", "USE", "IGNORE"]),
  oracle: new Set(["PARTITION", "SUBPARTITION", "PIVOT", "UNPIVOT", "SAMPLE", "VERSIONS", "OF"]),
  clickhouse: new Set(["FINAL", "PREWHERE", "SAMPLE", "SETTINGS"]),
  duckdb: new Set(["TABLESAMPLE"]),
};

/** Whether `word` is a table modifier of `driver`: never an implicit alias of the item before it. */
export function isTableModifier(word: string, driver: SqlDriver): boolean {
  return TABLE_MODIFIERS[driver]?.has(sqlWordUpper(word, driver)) ?? false;
}

// Public keyword categories from DuckDB 1.5's duckdb_keywords().
const DUCKDB_RESERVED = new Set(
  (
    "ANALYSE ANALYZE ARRAY ASYMMETRIC BOTH DEFERRABLE DESCRIBE DO INITIALLY LAMBDA LATERAL LEADING ONLY " +
    "PIVOT PIVOT_LONGER PIVOT_WIDER PLACING QUALIFY RETURNING SHOW SOME SUMMARIZE SYMMETRIC TRAILING UNPIVOT VARIADIC"
  ).split(" "),
);

export function isReserved(word: string, driver?: SqlDriver): boolean {
  const upper = sqlWordUpper(word, driver);
  return (
    RESERVED.has(upper) ||
    (driver === "snowflake" && SNOWFLAKE_RESERVED.has(upper)) ||
    (driver === "duckdb" && DUCKDB_RESERVED.has(upper)) ||
    (driver === "sqlServer" && SQLSERVER_RESERVED.has(upper))
  );
}

export function sqlWordUpper(word: string, driver?: SqlDriver): string {
  return driver === "duckdb" ? word.replace(/[a-z]/g, (letter) => letter.toUpperCase()) : word.toUpperCase();
}

const foldAscii = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function identifierKey(name: string, driver: SqlDriver): string {
  if (driver === "clickhouse") return name;
  // DuckDB folds ASCII letters in quoted and unquoted names.
  return driver === "duckdb" ? foldAscii(name) : name.toLowerCase();
}

/** The same for two names of one column. These databases tell quoted names that differ only in case apart. */
export function columnKey(name: string, driver: SqlDriver): string {
  const exact = driver === "postgres" || driver === "oracle" || driver === "sqlServer" || driver === "snowflake";
  if (exact) return name;
  // SQLite folds only ASCII letters: `Ä` and `ä` are two columns there.
  return driver === "sqlite" ? foldAscii(name) : identifierKey(name, driver);
}

export const nameMatcher = (driver: SqlDriver) => (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && identifierKey(a, driver) === identifierKey(b, driver);

/** Clause keywords: a word in this set ends a table alias or expression. */
export const CLAUSE_WORDS = new Set(
  (
    "SELECT FROM WHERE GROUP ORDER HAVING LIMIT OFFSET UNION INTERSECT EXCEPT JOIN INNER LEFT RIGHT FULL CROSS " +
    "NATURAL OUTER ON USING SET VALUES RETURNING INTO WINDOW FETCH FOR LATERAL AS WITH UPDATE DELETE INSERT " +
    "AND OR NOT WHEN THEN ELSE END CASE BY ASC DESC IS IN LIKE ILIKE BETWEEN EXISTS NULL STRAIGHT_JOIN"
  ).split(" "),
);

export function statementStarters(driver: SqlDriver): string[] {
  if (driver === "clickhouse")
    return [
      "SELECT",
      "INSERT INTO",
      "WITH",
      "CREATE TABLE",
      "CREATE VIEW",
      "CREATE MATERIALIZED VIEW",
      "CREATE DATABASE",
      "ALTER TABLE",
      "DROP TABLE",
      "DROP VIEW",
      "DROP DATABASE",
      "RENAME TABLE",
      "TRUNCATE TABLE",
      "EXPLAIN",
      "SHOW DATABASES",
      "SHOW TABLES",
      "SHOW CREATE TABLE",
      "DESCRIBE TABLE",
      "USE",
      "SET",
      "OPTIMIZE TABLE",
    ];
  if (driver === "snowflake")
    return [
      "SELECT",
      "INSERT INTO",
      "UPDATE",
      "DELETE FROM",
      "MERGE INTO",
      "WITH",
      "CREATE TABLE",
      "CREATE OR REPLACE TABLE",
      "CREATE OR REPLACE VIEW",
      "CREATE VIEW",
      "CREATE SCHEMA",
      "CREATE DATABASE",
      "CREATE STAGE",
      "CREATE FILE FORMAT",
      "CREATE SEQUENCE",
      "CREATE OR REPLACE FUNCTION",
      "CREATE OR REPLACE PROCEDURE",
      "ALTER TABLE",
      "ALTER SESSION SET",
      "ALTER WAREHOUSE",
      "DROP TABLE",
      "DROP VIEW",
      "UNDROP TABLE",
      "TRUNCATE TABLE",
      "COPY INTO",
      "PUT",
      "GET",
      "LIST",
      "REMOVE",
      "CALL",
      "EXECUTE IMMEDIATE",
      "USE DATABASE",
      "USE SCHEMA",
      "USE WAREHOUSE",
      "USE ROLE",
      "SHOW TABLES",
      "SHOW VIEWS",
      "SHOW SCHEMAS",
      "SHOW DATABASES",
      "SHOW WAREHOUSES",
      "SHOW PARAMETERS",
      "DESCRIBE TABLE",
      "EXPLAIN",
      "GRANT",
      "REVOKE",
      "SET",
      "UNSET",
      "BEGIN",
      "COMMIT",
      "ROLLBACK",
    ];
  const common = [
    "SELECT",
    "INSERT INTO",
    "UPDATE",
    "DELETE FROM",
    "WITH",
    "CREATE TABLE",
    "CREATE INDEX",
    "CREATE VIEW",
    "ALTER TABLE",
    "DROP TABLE",
    "DROP VIEW",
    "DROP INDEX",
    "EXPLAIN",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
  ];
  if (driver === "jdbc") return common;
  if (driver === "duckdb")
    return [
      ...common,
      "FROM",
      "ATTACH",
      "DETACH",
      "USE",
      "COPY",
      "CREATE SCHEMA",
      "CREATE MACRO",
      "DESCRIBE",
      "SHOW TABLES",
      "SHOW DATABASES",
      "SUMMARIZE",
      "PIVOT",
      "UNPIVOT",
    ];
  if (driver === "sqlite") return [...common, "PRAGMA", "VACUUM", "ATTACH DATABASE", "REPLACE INTO", "CREATE TRIGGER"];
  if (driver === "mysql")
    return [
      ...common,
      "SHOW TABLES",
      "SHOW CREATE TABLE",
      "DESCRIBE",
      "TRUNCATE TABLE",
      "REPLACE INTO",
      "USE",
      "CREATE DATABASE",
      "START TRANSACTION",
    ];
  if (driver === "oracle")
    return [
      ...common,
      "TRUNCATE TABLE",
      "MERGE INTO",
      "CREATE SEQUENCE",
      "CREATE OR REPLACE PROCEDURE",
      "CREATE OR REPLACE FUNCTION",
      "CREATE OR REPLACE TRIGGER",
      "CREATE OR REPLACE VIEW",
      "ALTER SESSION SET",
      "GRANT",
      "REVOKE",
    ];
  return [
    ...common,
    "TRUNCATE",
    "CREATE SCHEMA",
    "CREATE FUNCTION",
    "CREATE MATERIALIZED VIEW",
    "SET search_path TO",
    "COPY",
    "ANALYZE",
    "VACUUM",
  ];
}

/** What may stand at a place of a PL/pgSQL body where a statement could. */
export const PLPGSQL_KEYWORDS: Record<RoutinePlace, string[]> = {
  body: ["DECLARE", "BEGIN"],
  statement: (
    "SELECT|INSERT INTO|UPDATE|DELETE FROM|MERGE INTO|WITH|IF|ELSIF|ELSE|END IF|CASE|WHEN|END CASE|FOR|FOREACH|WHILE|" +
    "LOOP|END LOOP|EXIT|EXIT WHEN|CONTINUE|CONTINUE WHEN|RETURN|RETURN NEXT|RETURN QUERY|RETURN QUERY EXECUTE|PERFORM|" +
    "EXECUTE|CALL|RAISE NOTICE|RAISE WARNING|RAISE EXCEPTION|GET DIAGNOSTICS|ASSERT|OPEN|FETCH|CLOSE|DECLARE|BEGIN|" +
    "EXCEPTION|END|NULL|COMMIT|ROLLBACK|TRUNCATE|CREATE TABLE|CREATE TEMP TABLE|CREATE INDEX|ALTER TABLE|DROP TABLE"
  ).split("|"),
  query: ["SELECT", "WITH", "VALUES", "EXECUTE"],
  declare: ["BEGIN"],
  type: ["CONSTANT", "RECORD", "CURSOR FOR", "REFCURSOR"],
  exception: (
    "OTHERS NO_DATA_FOUND TOO_MANY_ROWS UNIQUE_VIOLATION FOREIGN_KEY_VIOLATION NOT_NULL_VIOLATION CHECK_VIOLATION " +
    "DIVISION_BY_ZERO RAISE_EXCEPTION"
  ).split(" "),
  end: ["IF", "LOOP", "CASE"],
  target: [],
};

export function joinKeywords(driver: SqlDriver): string[] {
  const j = ["JOIN", "LEFT JOIN", "INNER JOIN", "CROSS JOIN", "RIGHT JOIN"];
  if (driver !== "mysql") j.push("FULL JOIN");
  if (driver === "postgres") j.push("JOIN LATERAL", "LEFT JOIN LATERAL");
  if (driver === "oracle") j.push("JOIN", "(+)");
  if (driver === "snowflake") j.push("NATURAL JOIN", "ASOF JOIN", "LATERAL FLATTEN");
  return j;
}

/** Comparison / predicate keywords of WHERE, ON and HAVING. */
export function predicateKeywords(driver: SqlDriver): string[] {
  const k = [
    "AND",
    "OR",
    "NOT",
    "IN",
    "IS NULL",
    "IS NOT NULL",
    "LIKE",
    "BETWEEN",
    "EXISTS",
    "NULL",
    "TRUE",
    "FALSE",
    "CASE",
  ];
  if (driver === "postgres") k.push("ILIKE", "IS DISTINCT FROM", "ANY", "SIMILAR TO");
  if (driver === "mysql") k.push("REGEXP");
  if (driver === "sqlite") k.push("GLOB", "REGEXP");
  if (driver === "oracle") k.push("CONNECT BY PRIOR", "START WITH", "NOT IN", "IS NOT NULL");
  if (driver === "snowflake") k.push("ILIKE", "RLIKE", "REGEXP", "IS DISTINCT FROM", "ANY");
  if (driver === "duckdb") k.push("ILIKE", "GLOB", "IS DISTINCT FROM", "SIMILAR TO");
  return k;
}

export const DATA_TYPES: Record<SqlDriver, string[]> = {
  mongodb: [],
  duckdb: [
    "TINYINT",
    "SMALLINT",
    "INT",
    "INTEGER",
    "BIGINT",
    "HUGEINT",
    "UTINYINT",
    "USMALLINT",
    "UINTEGER",
    "UBIGINT",
    "UHUGEINT",
    "DECIMAL",
    "FLOAT",
    "DOUBLE",
    "VARCHAR",
    "BOOL",
    "BOOLEAN",
    "DATE",
    "TIME",
    "TIMESTAMP",
    "TIMESTAMPTZ",
    "INTERVAL",
    "BLOB",
    "UUID",
    "JSON",
    "STRUCT",
    "MAP",
    "UNION",
    "ARRAY",
  ],
  jdbc: ["INTEGER", "BIGINT", "DECIMAL", "DOUBLE PRECISION", "VARCHAR", "BOOLEAN", "DATE", "TIME", "TIMESTAMP"],
  snowflake: [
    "NUMBER",
    "INT",
    "INTEGER",
    "BIGINT",
    "FLOAT",
    "DOUBLE",
    "VARCHAR",
    "STRING",
    "TEXT",
    "BOOLEAN",
    "DATE",
    "TIME",
    "TIMESTAMP",
    "TIMESTAMP_NTZ",
    "TIMESTAMP_LTZ",
    "TIMESTAMP_TZ",
    "VARIANT",
    "OBJECT",
    "ARRAY",
    "BINARY",
    "GEOGRAPHY",
    "GEOMETRY",
    "VECTOR",
    "DECIMAL",
    "NUMERIC",
    "SMALLINT",
    "REAL",
    "CHAR",
    "DATETIME",
    "DECFLOAT",
  ],
  sqlite: ["INT", "INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "BOOL", "BOOLEAN", "DATETIME"],
  postgres: [
    "int",
    "int2",
    "int4",
    "int8",
    "integer",
    "bigint",
    "smallint",
    "serial",
    "bigserial",
    "text",
    "varchar",
    "char",
    "bool",
    "boolean",
    "numeric",
    "decimal",
    "real",
    "float",
    "float4",
    "float8",
    "double precision",
    "date",
    "timestamp",
    "timestamptz",
    "time",
    "interval",
    "uuid",
    "json",
    "jsonb",
    "bytea",
  ],
  mysql: [
    "INT",
    "BOOL",
    "BIGINT",
    "SMALLINT",
    "TINYINT",
    "VARCHAR",
    "CHAR",
    "TEXT",
    "LONGTEXT",
    "DECIMAL",
    "DOUBLE",
    "FLOAT",
    "DATE",
    "DATETIME",
    "TIMESTAMP",
    "TIME",
    "JSON",
    "BLOB",
    "BOOLEAN",
    "ENUM",
  ],
  sqlServer: [
    "INT",
    "BIGINT",
    "SMALLINT",
    "TINYINT",
    "VARCHAR",
    "NVARCHAR",
    "CHAR",
    "NCHAR",
    "TEXT",
    "NTEXT",
    "DECIMAL",
    "FLOAT",
    "REAL",
    "DATE",
    "DATETIME",
    "DATETIME2",
    "TIME",
    "UNIQUEIDENTIFIER",
    "BIT",
    "VARBINARY",
    "XML",
  ],
  clickhouse: [
    "UInt64",
    "UInt32",
    "UInt16",
    "UInt8",
    "Int64",
    "Int32",
    "Float64",
    "Float32",
    "Decimal",
    "String",
    "FixedString",
    "Bool",
    "Date",
    "Date32",
    "DateTime",
    "DateTime64",
    "UUID",
    "IPv4",
    "IPv6",
    "Array",
    "Tuple",
    "Map",
    "Nullable",
    "LowCardinality",
    "JSON",
  ],
  oracle: [
    "NUMBER",
    "NUMBER(10)",
    "NUMBER(19, 4)",
    "INT",
    "INTEGER",
    "BINARY_FLOAT",
    "BINARY_DOUBLE",
    "VARCHAR2(255)",
    "VARCHAR2(4000)",
    "NVARCHAR2(255)",
    "CHAR(1)",
    "CLOB",
    "NCLOB",
    "BLOB",
    "RAW(16)",
    "DATE",
    "TIMESTAMP",
    "TIMESTAMP WITH TIME ZONE",
    "TIMESTAMP WITH LOCAL TIME ZONE",
    "INTERVAL DAY TO SECOND",
    "INTERVAL YEAR TO MONTH",
    "ROWID",
    "XMLTYPE",
    "BOOLEAN",
  ],
};

const f = (name: string, params: string, returns?: string, aggregate?: boolean): SqlFunction => ({
  name,
  params,
  returns,
  aggregate,
});

const COMMON: SqlFunction[] = [
  f("count", "*", "bigint", true),
  f("sum", "expr", undefined, true),
  f("avg", "expr", undefined, true),
  f("min", "expr", undefined, true),
  f("max", "expr", undefined, true),
  f("coalesce", "value, ...", undefined),
  f("nullif", "a, b"),
  f("lower", "text", "text"),
  f("upper", "text", "text"),
  f("length", "text", "integer"),
  f("trim", "text", "text"),
  f("replace", "text, from, to", "text"),
  f("substr", "text, start, length", "text"),
  f("abs", "number"),
  f("round", "number, digits"),
  f("cast", "expr AS type"),
];

const FUNCTIONS: Record<SqlDriver, SqlFunction[]> = {
  mongodb: [],
  jdbc: COMMON,
  duckdb: [
    ...COMMON,
    f("count_if", "condition", "bigint", true),
    f("string_agg", "expr, delimiter", "varchar", true),
    f("list", "expr", undefined, true),
    f("arg_max", "arg, value", undefined, true),
    f("arg_min", "arg, value", undefined, true),
    f("approx_count_distinct", "expr", "bigint", true),
    f("quantile_cont", "expr, fraction", undefined, true),
    f("regexp_matches", "text, pattern", "boolean"),
    f("date_trunc", "part, timestamp"),
    f("date_diff", "part, start, end", "bigint"),
    f("list_transform", "list, lambda"),
    f("list_filter", "list, lambda"),
    f("struct_pack", "name := expr, ...", "struct"),
    f("json_extract", "json, path", "json"),
    f("unnest", "value"),
    f("row_number", "", "bigint"),
    f("rank", "", "bigint"),
    f("dense_rank", "", "bigint"),
    f("lag", "expr, offset, default"),
    f("lead", "expr, offset, default"),
    { ...f("read_csv", "path, options..."), table: true },
    { ...f("read_parquet", "path, options..."), table: true },
    { ...f("read_json", "path, options..."), table: true },
    { ...f("range", "start, stop, step"), table: true },
    { ...f("generate_series", "start, stop, step"), table: true },
    { ...f("duckdb_tables", ""), table: true },
    { ...f("duckdb_columns", ""), table: true },
  ],
  snowflake: [
    ...COMMON,
    f("listagg", "expr, delimiter", "varchar", true),
    f("array_agg", "expr", "array", true),
    f("object_agg", "key, value", "object", true),
    f("count_if", "condition", "number", true),
    f("approx_count_distinct", "expr", "number", true),
    f("any_value", "expr", undefined, true),
    f("median", "expr", undefined, true),
    f("iff", "condition, then, else"),
    f("ifnull", "a, b"),
    f("nvl", "a, b"),
    f("nvl2", "expr, not_null, null"),
    f("zeroifnull", "expr"),
    f("decode", "expr, search, result, ..."),
    f("try_cast", "expr AS type"),
    f("to_varchar", "expr, format", "varchar"),
    f("to_number", "expr, format", "number"),
    f("to_date", "expr, format", "date"),
    f("to_timestamp", "expr, format", "timestamp"),
    f("try_to_number", "expr", "number"),
    f("try_to_date", "expr", "date"),
    f("current_date", "", "date"),
    f("current_timestamp", "", "timestamp_ltz"),
    f("current_user", "", "varchar"),
    f("current_role", "", "varchar"),
    f("current_warehouse", "", "varchar"),
    f("current_database", "", "varchar"),
    f("current_schema", "", "varchar"),
    f("dateadd", "part, value, date"),
    f("datediff", "part, start, end", "number"),
    f("date_trunc", "part, date"),
    f("date_part", "part, date", "number"),
    f("last_day", "date, part", "date"),
    f("convert_timezone", "source_tz, target_tz, timestamp"),
    f("concat", "value, ...", "varchar"),
    f("concat_ws", "separator, value, ...", "varchar"),
    f("split", "text, separator", "array"),
    f("split_part", "text, delimiter, part", "varchar"),
    f("regexp_replace", "subject, pattern, replacement", "varchar"),
    f("regexp_substr", "subject, pattern", "varchar"),
    f("regexp_like", "subject, pattern", "boolean"),
    f("startswith", "text, prefix", "boolean"),
    f("contains", "text, search", "boolean"),
    f("ilike", "subject, pattern", "boolean"),
    f("parse_json", "text", "variant"),
    f("try_parse_json", "text", "variant"),
    f("to_json", "variant", "varchar"),
    f("object_construct", "key, value, ...", "object"),
    f("array_construct", "value, ...", "array"),
    f("array_size", "array", "number"),
    f("array_contains", "value, array", "boolean"),
    f("get", "variant, key_or_index", "variant"),
    f("get_path", "variant, path", "variant"),
    f("flatten", "input => expr"),
    f("typeof", "variant", "varchar"),
    f("row_number", "", "number"),
    f("rank", "", "number"),
    f("dense_rank", "", "number"),
    f("lag", "expr, offset, default"),
    f("lead", "expr, offset, default"),
    f("first_value", "expr"),
    f("last_value", "expr"),
    f("hash", "expr, ...", "number"),
    f("md5", "text", "varchar"),
    f("sha2", "text, digest_size", "varchar"),
    f("uuid_string", "", "varchar"),
    f("seq4", "", "number"),
    f("uniform", "min, max, gen"),
    f("random", "", "number"),
    f("generator", "rowcount => n"),
    f("result_scan", "query_id"),
    f("last_query_id", "", "varchar"),
    f("get_ddl", "object_type, name", "varchar"),
    f("system$wait", "amount, unit", "varchar"),
    f("to_variant", "expr", "variant"),
    f("to_array", "expr", "array"),
    f("to_object", "expr", "object"),
    f("to_boolean", "expr", "boolean"),
    f("to_double", "expr", "float"),
    f("to_time", "expr, format", "time"),
    f("try_to_timestamp", "expr", "timestamp"),
    f("object_keys", "object", "array"),
    f("array_to_string", "array, separator", "varchar"),
    f("array_distinct", "array", "array"),
    f("endswith", "text, suffix", "boolean"),
    f("charindex", "search, text", "number"),
    f("equal_null", "a, b", "boolean"),
    f("div0", "dividend, divisor", "number"),
    f("ratio_to_report", "expr", "number"),
    f("conditional_true_event", "condition", "number"),
    f("sysdate", "", "timestamp_ntz"),
    f("current_account", "", "varchar"),
    f("current_region", "", "varchar"),
    f("current_session", "", "varchar"),
  ],
  sqlite: [
    ...COMMON,
    f("group_concat", "expr, separator", "text", true),
    f("ifnull", "a, b"),
    f("iif", "cond, then, else"),
    f("instr", "text, search", "integer"),
    f("printf", "format, ...", "text"),
    f("date", "time, modifier...", "text"),
    f("datetime", "time, modifier...", "text"),
    f("strftime", "format, time, modifier...", "text"),
    f("julianday", "time", "real"),
    f("json_extract", "json, path"),
    f("json_object", "key, value, ...", "text"),
    f("random", "", "integer"),
    f("typeof", "expr", "text"),
    f("last_insert_rowid", "", "integer"),
    f("total", "expr", "real", true),
  ],
  postgres: [
    ...COMMON,
    f("string_agg", "expr, delimiter", "text", true),
    f("array_agg", "expr", "anyarray", true),
    f("json_agg", "expr", "json", true),
    f("jsonb_agg", "expr", "jsonb", true),
    f("bool_and", "expr", "boolean", true),
    f("bool_or", "expr", "boolean", true),
    f("now", "", "timestamptz"),
    f("current_date", "", "date"),
    f("date_trunc", "field, source", "timestamp"),
    f("extract", "field FROM source", "numeric"),
    f("age", "timestamp, timestamp", "interval"),
    f("to_char", "value, format", "text"),
    f("to_timestamp", "text, format", "timestamptz"),
    f("concat", "value, ...", "text"),
    f("concat_ws", "separator, value, ...", "text"),
    f("split_part", "text, delimiter, n", "text"),
    f("regexp_replace", "text, pattern, replacement", "text"),
    f("position", "substring IN text", "integer"),
    f("greatest", "value, ..."),
    f("least", "value, ..."),
    f("gen_random_uuid", "", "uuid"),
    f("jsonb_build_object", "key, value, ...", "jsonb"),
    f("json_build_object", "key, value, ...", "json"),
    f("unnest", "anyarray", "setof"),
    f("generate_series", "start, stop, step", "setof"),
    f("row_number", "", "bigint"),
    f("rank", "", "bigint"),
    f("dense_rank", "", "bigint"),
    f("lag", "value, offset, default"),
    f("lead", "value, offset, default"),
    f("pg_size_pretty", "bigint", "text"),
  ],
  mysql: [
    ...COMMON,
    f("group_concat", "expr SEPARATOR ','", "text", true),
    f("ifnull", "a, b"),
    f("if", "cond, then, else"),
    f("concat", "value, ...", "text"),
    f("concat_ws", "separator, value, ...", "text"),
    f("now", "", "datetime"),
    f("curdate", "", "date"),
    f("date_format", "date, format", "text"),
    f("date_add", "date, INTERVAL n unit", "datetime"),
    f("date_sub", "date, INTERVAL n unit", "datetime"),
    f("datediff", "a, b", "int"),
    f("unix_timestamp", "date", "bigint"),
    f("from_unixtime", "seconds", "datetime"),
    f("json_extract", "json, path"),
    f("json_object", "key, value, ...", "json"),
    f("json_arrayagg", "expr", "json", true),
    f("greatest", "value, ..."),
    f("least", "value, ..."),
    f("uuid", "", "varchar"),
    f("last_insert_id", "", "bigint"),
    f("row_number", "", "bigint"),
    f("rank", "", "bigint"),
  ],
  sqlServer: [
    ...COMMON,
    f("getdate", "", "datetime"),
    f("getutcdate", "", "datetime"),
    f("dateadd", "part, n, date", "datetime"),
    f("datediff", "part, a, b", "int"),
    f("isnull", "a, b"),
    f("iif", "cond, then, else"),
    f("concat", "value, ...", "text"),
    f("format", "value, format", "text"),
    f("newid", "", "uniqueidentifier"),
    f("row_number", "", "bigint"),
    f("rank", "", "bigint"),
  ],
  clickhouse: [
    f("count", "*", "UInt64", true),
    f("sum", "expr", undefined, true),
    f("avg", "expr", "Float64", true),
    f("min", "expr", undefined, true),
    f("max", "expr", undefined, true),
    f("uniq", "expr", "UInt64", true),
    f("uniqExact", "expr", "UInt64", true),
    f("groupArray", "expr", "Array", true),
    f("argMax", "arg, value", undefined, true),
    f("coalesce", "value, ..."),
    f("ifNull", "a, b"),
    f("nullIf", "a, b"),
    f("lower", "text", "String"),
    f("upper", "text", "String"),
    f("length", "value", "UInt64"),
    f("concat", "value, ...", "String"),
    f("substring", "text, start, length", "String"),
    f("replaceAll", "text, pattern, replacement", "String"),
    f("abs", "number"),
    f("round", "number, digits"),
    f("toString", "expr", "String"),
    f("toUInt64", "expr", "UInt64"),
    f("toDate", "expr", "Date"),
    f("toDateTime", "expr", "DateTime"),
    f("toStartOfDay", "datetime", "DateTime"),
    f("now", "", "DateTime"),
    f("today", "", "Date"),
    f("arrayJoin", "array"),
    f("tuple", "value, ...", "Tuple"),
    f("cast", "expr AS type"),
  ],
  oracle: [
    ...COMMON,
    f("nvl", "expr, replacement"),
    f("nvl2", "expr, value_if_not_null, value_if_null"),
    f("decode", "expr, search, result, ..., default"),
    f("greatest", "value, ..."),
    f("least", "value, ..."),
    f("instr", "text, substring, position, occurrence", "number"),
    f("translate", "text, from, to"),
    f("lpad", "text, length, pad"),
    f("rpad", "text, length, pad"),
    f("regexp_replace", "text, pattern, replacement, position, occurrence"),
    f("regexp_like", "text, pattern", "boolean"),
    f("to_char", "value, format", "varchar2"),
    f("to_date", "text, format", "date"),
    f("to_number", "text, format", "number"),
    f("trunc", "date_or_number, format"),
    f("add_months", "date, months", "date"),
    f("months_between", "date, date", "number"),
    f("last_day", "date", "date"),
    f("next_day", "date, weekday", "date"),
    f("sysdate", "", "date"),
    f("systimestamp", "", "timestamp with time zone"),
    f("extract", "field FROM source", "number"),
    f("listagg", "expr, delimiter ON OVERFLOW TRUNCATE", "varchar2", true),
    f("row_number", "", "number"),
    f("rank", "", "number"),
    f("dense_rank", "", "number"),
    f("lag", "value, offset, default"),
    f("lead", "value, offset, default"),
    f("raise_application_error", "code, message"),
    f("sys_context", "namespace, parameter", "varchar2"),
  ],
};

export function functions(driver: SqlDriver): SqlFunction[] {
  return FUNCTIONS[driver];
}
