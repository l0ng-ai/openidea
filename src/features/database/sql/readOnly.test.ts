import { describe, expect, it } from "vitest";
import { isReadOnlyQuery } from "./readOnly";

describe("isReadOnlyQuery", () => {
  it("accepts queries that only read", () => {
    for (const text of [
      "SELECT * FROM t",
      "-- lead\nSELECT * FROM t",
      "/* lead */ SELECT * FROM t",
      "with x as (select 1) select * from x",
      "VALUES (1), (2)",
      "TABLE t",
      "describe t",
      "show tables",
      "(select 1) union (select 2)",
    ])
      expect(isReadOnlyQuery(text, "postgres"), text).toBe(true);
  });

  it("allows only SQLite metadata pragmas", () => {
    for (const text of [
      "PRAGMA table_info(t)",
      "-- lead\nPRAGMA /* c */ main.table_xinfo(t)",
      "PRAGMA table_list",
      "PRAGMA index_list(t)",
      "PRAGMA foreign_key_list(t)",
      "PRAGMA database_list",
      "PRAGMA compile_options",
    ])
      expect(isReadOnlyQuery(text, "sqlite"), text).toBe(true);
    for (const text of [
      "PRAGMA journal_mode = WAL",
      "PRAGMA journal_mode(WAL)",
      "PRAGMA foreign_keys = ON",
      "PRAGMA user_version = 5",
      "PRAGMA query_only = ON",
      "PRAGMA writable_schema = ON",
      "PRAGMA optimize",
      "PRAGMA wal_checkpoint(TRUNCATE)",
      "PRAGMA main.journal_mode = WAL",
      "PRAGMA table_info(t); DELETE FROM t",
    ])
      expect(isReadOnlyQuery(text, "sqlite"), text).toBe(false);
    expect(isReadOnlyQuery("PRAGMA table_info(t)", "postgres")).toBe(false);
  });

  it("rejects MySQL executable comments without mistaking string literals", () => {
    for (const text of [
      "SELECT 1 /*! ; DELETE FROM t */",
      "SELECT 1 /*M! DELETE FROM t */",
      "SELECT /*!50000 1 */",
      "SELECT /* comment /*! x */ 1 */",
    ])
      expect(isReadOnlyQuery(text, "mysql"), text).toBe(false);
    for (const text of ["SELECT '/*! DELETE FROM t */'", 'SELECT "/*M! DELETE FROM t */"'])
      expect(isReadOnlyQuery(text, "mysql"), text).toBe(true);
    expect(isReadOnlyQuery("SELECT '/*! DELETE FROM t */'", "postgres")).toBe(true);
  });

  it("rejects statements that change data", () => {
    for (const text of [
      "DELETE FROM t RETURNING *",
      "UPDATE t SET a = 1 RETURNING a",
      "INSERT INTO t VALUES (1) RETURNING id",
      "with d as (delete from t returning *) select * from d",
      "select * into t2 from t",
      "select * from t for update",
      "select nextval('s')",
      "select set_config('x', 'y', true)",
    ])
      expect(isReadOnlyQuery(text, "postgres"), text).toBe(false);
  });

  it("classifies Snowflake statements", () => {
    for (const text of [
      "SELECT src:a::string FROM t // insert",
      "with x as (select 1) select * from x",
      "SHOW TABLES IN SCHEMA db.public",
      "describe table t",
      "DESC VIEW v",
      "EXPLAIN SELECT 1",
      "LIST @my_stage/path",
      "ls @~",
      "TABLE t",
      "VALUES (1), (2)",
      "select $1 from @my_stage/data (file_format => 'ff')",
    ])
      expect(isReadOnlyQuery(text, "snowflake"), text).toBe(true);
    for (const text of [
      "COPY INTO t FROM @my_stage",
      "PUT file:///tmp/a.csv @my_stage",
      "GET @my_stage file:///tmp/",
      "REMOVE @my_stage/path",
      "rm @~/x",
      "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1",
      "CALL my_proc()",
      "EXECUTE IMMEDIATE $$ select 1 $$",
      "USE SCHEMA public",
      "ALTER SESSION SET TIMEZONE = 'UTC'",
      "CREATE OR REPLACE TABLE t (a int)",
      "DROP TABLE t",
      "UNDROP TABLE t",
      "TRUNCATE TABLE t",
      "GRANT SELECT ON t TO ROLE r",
      "REVOKE SELECT ON t FROM ROLE r",
      "BEGIN",
      "COMMIT",
      "ROLLBACK",
      "SET v = 1",
      "UNSET v",
      "INSERT INTO t VALUES (1)",
      "UPDATE t SET a = 1",
      "DELETE FROM t",
      "select seq.nextval",
      "select system$cancel_query('x')",
      "select * from table(result_scan(last_query_id()))",
      "show tables ->> delete from t",
    ])
      expect(isReadOnlyQuery(text, "snowflake"), text).toBe(false);
    // Stage listings are Snowflake's alone.
    expect(isReadOnlyQuery("LIST @my_stage", "postgres")).toBe(false);
  });

  it("accepts DuckDB's FROM-first queries and still refuses writes", () => {
    for (const text of [
      "from orders select total",
      "from orders",
      "from orders limit 3",
      "from orders select total order by total",
    ])
      expect(isReadOnlyQuery(text, "duckdb"), text).toBe(true);
    for (const text of ["from orders; delete from orders", "from orders select nextval('s')"])
      expect(isReadOnlyQuery(text, "duckdb"), text).toBe(false);
    // FROM-first is DuckDB's alone: other drivers do not have it, and a jdbc source whose
    // dialect is not resolved to DuckDB keeps the conservative answer.
    expect(isReadOnlyQuery("from orders select total", "postgres")).toBe(false);
    expect(isReadOnlyQuery("from orders select total", "jdbc")).toBe(false);
  });

  it("accepts DuckDB's SUMMARIZE as a read and still refuses writes", () => {
    for (const text of [
      "summarize orders",
      "SUMMARIZE orders",
      "summarize select * from orders",
      "summarize orders limit 3",
    ])
      expect(isReadOnlyQuery(text, "duckdb"), text).toBe(true);
    for (const text of ["summarize orders; delete from orders", "summarize orders select nextval('s')"])
      expect(isReadOnlyQuery(text, "duckdb"), text).toBe(false);
    // SUMMARIZE is DuckDB's alone: other drivers and a jdbc source whose dialect is
    // not resolved to DuckDB keep the conservative answer.
    expect(isReadOnlyQuery("summarize orders", "postgres")).toBe(false);
    expect(isReadOnlyQuery("summarize orders", "jdbc")).toBe(false);
  });
});
