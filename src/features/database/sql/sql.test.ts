import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { snippet } from "@codemirror/autocomplete";
import type { DbCompletion } from "@/platform/ipc";
import { analyze, analyzeInserts, templateContexts, valuesSlot } from "./analyze";
import { aliasFor, quoteIdent, sqlCandidates, type SqlCandidate } from "./complete";
import { expandColumnList } from "./expand";
import { identName, inLiteral, lex } from "./lexer";
import { DATA_TYPES, isReserved, statementStarters, type SqlDriver } from "./dialect";
import { bindParams, findParams, unbindRange } from "./params";
import { SqlResolver } from "./resolve";
import { jdbcDialect } from "../vendors";

const col = (name: string, dataType = "INTEGER", primaryKey = false, hasDefault = false) => ({
  name,
  dataType,
  nullable: !primaryKey,
  primaryKey,
  hasDefault,
});

const model: DbCompletion = {
  defaultSchema: "main",
  tables: [
    {
      schema: "main",
      name: "users",
      kind: "table",
      columns: [
        col("id", "INTEGER", true),
        col("email", "TEXT"),
        col("name", "TEXT"),
        col("created_at", "TEXT", false, true),
      ],
    },
    {
      schema: "main",
      name: "orders",
      kind: "table",
      columns: [col("id", "INTEGER", true), col("user_id"), col("status", "TEXT"), col("total", "NUMERIC")],
    },
    {
      schema: "main",
      name: "order_items",
      kind: "table",
      columns: [col("order_id", "INTEGER", true), col("product_id", "INTEGER", true), col("qty")],
    },
    { schema: "main", name: "products", kind: "table", columns: [col("id", "INTEGER", true), col("title", "TEXT")] },
    { schema: "main", name: "big_orders", kind: "view", columns: [col("id"), col("user_id"), col("total", "NUMERIC")] },
  ],
  foreignKeys: [
    { schema: "main", table: "orders", columns: ["user_id"], refSchema: "main", refTable: "users", refColumns: ["id"] },
    {
      schema: "main",
      table: "order_items",
      columns: ["order_id"],
      refSchema: "main",
      refTable: "orders",
      refColumns: ["id"],
    },
    {
      schema: "main",
      table: "order_items",
      columns: ["product_id"],
      refSchema: "main",
      refTable: "products",
      refColumns: ["id"],
    },
  ],
};

describe("Expand column list", () => {
  function expand(sql: string, catalog = model, driver: SqlDriver = "sqlite") {
    const text = sql.replace("|", "");
    const change = expandColumnList(text, sql.indexOf("|"), driver, catalog);
    return change && text.slice(0, change.from) + change.insert + text.slice(change.to);
  }

  it("expands the star on either side of the caret, in catalog order", () => {
    expect(expand("SELECT |* FROM users")).toBe("SELECT id, email, name, created_at FROM users");
    expect(expand("select distinct *| from main.products;")).toBe("select distinct id, title from main.products;");
  });

  it("keeps aliases and qualifies each side of a join", () => {
    const from = ' FROM users AS "User Info" JOIN products p ON p.id = "User Info".id';
    expect(expand("SELECT *|" + from)).toBe(
      'SELECT "User Info".id, "User Info".email, "User Info".name, "User Info".created_at, p.id, p.title' + from,
    );
    expect(expand("SELECT 1, p.|*, 2" + from)).toBe("SELECT 1, p.id, p.title, 2" + from);
  });

  it("limits expansion to the current query block and statement", () => {
    const sql = "SELECT * FROM users; SELECT * FROM orders WHERE EXISTS (SELECT *| FROM products)";
    expect(expand(sql)).toBe(sql.replace("*|", "id, title"));
    expect(expand("SELECT id, name FROM users UNION ALL SELECT *| FROM products")).toBe(
      "SELECT id, name FROM users UNION ALL SELECT id, title FROM products",
    );
    expect(expand("INSERT INTO users (id, name) SELECT *| FROM products")).toBe(
      "INSERT INTO users (id, name) SELECT id, title FROM products",
    );
  });

  it("includes tables after a join condition in a mixed FROM list", () => {
    const from = " FROM products p JOIN big_orders b ON p.id = b.id, products q";
    expect(expand("SELECT *|" + from)).toBe("SELECT p.id, p.title, b.id, b.user_id, b.total, q.id, q.title" + from);
  });

  it("uses the active schema and quotes column names for the dialect", () => {
    const catalog = {
      ...model,
      defaultSchema: "other",
      tables: [...model.tables, { ...model.tables[0]!, schema: "other", columns: [col("order"), col("Full Name")] }],
    };
    expect(expand("SELECT u.*| FROM users u", catalog, "postgres")).toBe(
      'SELECT u."order", u."Full Name" FROM users u',
    );
    expect(expand("SELECT *| FROM users", catalog, "mysql")).toBe("SELECT `order`, `Full Name` FROM users");
    expect(expand("SELECT *| FROM main.users", catalog)).toBe("SELECT id, email, name, created_at FROM main.users");
    expect(expand("SELECT *| FROM users", { ...catalog, defaultSchema: "" })).toBeNull();
    expect(expand("SELECT *| FROM users", { ...catalog, defaultSchema: "missing" })).toBeNull();
    expect(expand("SELECT *| FROM users", { ...model, tables: [{ ...model.tables[0]!, columns: [] }] })).toBeNull();
  });

  it.each([
    "SELECT COUNT(*|) FROM users",
    "SELECT 2 *| 3 FROM users",
    "SELECT '*|' FROM users",
    "SELECT /* *| */ id FROM users",
    "SELECT *| FROM missing",
    "SELECT *| FROM users JOIN missing ON true",
    "SELECT *| FROM users JOIN",
    "SELECT *| FROM users JOIN (SELECT id FROM products) ON true",
    "SELECT *| FROM users u JOIN products u ON true",
    "SELECT *| FROM users AS u(a, b, c, d)",
    "WITH users AS (SELECT id FROM products) SELECT *| FROM users",
    "SELECT x.*| FROM users u",
    "SELECT *| FROM users JOIN orders USING (id)",
    "SELECT *| FROM users NATURAL JOIN orders",
    "SELECT *| EXCLUDE (name) FROM users",
    "SELECT *| FROM (SELECT * FROM users) u",
    "SELECT *| FROM users()",
    "SELECT *| FROM users() u",
  ])("leaves %s alone", (sql) => {
    expect(expand(sql)).toBeNull();
  });
});

/** Analysis at the `|` of `sql`. */
function at(sql: string, driver: SqlDriver = "sqlite") {
  const pos = sql.indexOf("|");
  const text = sql.slice(0, pos) + sql.slice(pos + 1);
  return analyze(text, pos, driver);
}

function complete(sql: string, driver: SqlDriver = "sqlite", m: DbCompletion = model): SqlCandidate[] {
  return sqlCandidates({ model: m, analysis: at(sql, driver), driver, sourceName: "shop" }).sort(
    (a, b) => b.boost - a.boost,
  );
}
/** A Snowflake schema model: names as the server stores them. */
const sf: DbCompletion = {
  defaultSchema: "PUBLIC",
  tables: [
    {
      schema: "PUBLIC",
      name: "USERS",
      kind: "table",
      columns: [col("ID", "NUMBER", true), col("SRC", "VARIANT"), col("mixedCase", "VARCHAR")],
    },
    { schema: "RAW", name: "EVENTS", kind: "table", columns: [col("ID", "NUMBER", true), col("PAYLOAD", "VARIANT")] },
  ],
  foreignKeys: [],
};

const labels = (c: SqlCandidate[], kind?: string) => c.filter((x) => !kind || x.kind === kind).map((x) => x.label);

describe("DuckDB SQL", () => {
  it("recognizes FROM-first query blocks and keeps their source columns in scope", () => {
    expect(statementStarters("duckdb")).toContain("FROM");
    expect(labels(complete("from orders |", "duckdb"), "keyword")).toContain("select");
    expect(labels(complete("from orders select |", "duckdb"), "column")).toContain("total");
    expect(labels(complete("from orders select |", "duckdb"), "keyword")).not.toContain("from");
    const nested = at("select * from (from orders select |) as o", "duckdb");
    expect(nested.refs.find((r) => r.name === "orders")?.depth).toBe(0);
    expect(nested.fromInsert).toBeNull();
  });

  it.each(["delete from orders |", "update orders set total = 1 from users |"])(
    "omits a SELECT continuation after %s",
    (sql) => {
      const withCte = "with source as (select id from users) " + sql;
      expect(labels(complete(withCte, "duckdb"), "keyword")).not.toContain("select");
      expect(at(sql, "duckdb").fromFirst).toBe(false);
    },
  );

  it("offers SELECT when a query begins with FROM after a CTE or a set operator", () => {
    expect(labels(complete("with source as (select id from users) from source |", "duckdb"), "keyword")).toContain(
      "select",
    );
    expect(labels(complete("select 1 union all from orders |", "duckdb"), "keyword")).toContain("select");
    expect(at("insert into orders from users |", "duckdb").fromFirst).toBe(true);
  });

  it("recognizes QUALIFY and suggests the window result alias", () => {
    const sql = "select row_number() over (order by id) as WinRank from orders qualify |";
    expect(at(sql, "duckdb").context).toEqual({ kind: "column", clause: "qualify" });
    expect(at(sql, "duckdb").refs[0]?.alias).toBeNull();
    expect(labels(complete(sql, "duckdb"))).toContain("WinRank");
    expect(labels(complete(sql, "duckdb"), "keyword")).not.toContain("qualify");
    expect(new SqlResolver(sql.replace("|", "winrank = 1"), "duckdb", model).problems()).toEqual([]);
  });

  it("completes EXCLUDE after a projection star and its list from catalog columns", () => {
    expect(labels(complete("select * excl| from orders", "duckdb"), "keyword")).toContain("exclude");
    expect(labels(complete("select id * ex| from orders", "duckdb"), "keyword")).not.toContain("exclude");
    const candidates = complete("select o.* exclude (|) from orders o join users u on o.user_id = u.id", "duckdb");
    expect(labels(candidates)).toContain("total");
    expect(labels(candidates)).not.toContain("email");
    expect(candidates.every((c) => c.kind === "column")).toBe(true);
    expect(labels(complete("select * excl| from orders", "jdbc"), "keyword")).not.toContain("exclude");
  });

  it("quotes SQL Server's reserved words, and only there", () => {
    for (const word of ["Plan", "rule", "File", "Key", "Open", "User"]) {
      expect(quoteIdent(word, "sqlServer"), word).toBe(`"${word}"`);
      expect(isReserved(word, "sqlServer"), word).toBe(true);
    }
    expect(quoteIdent("plan", "postgres")).toBe("plan");
    expect(isReserved("Plan", "postgres")).toBe(false);
    // Called like functions, so no reserved words.
    for (const word of ["COALESCE", "CONVERT", "NULLIF"]) expect(isReserved(word, "sqlServer"), word).toBe(false);
    expect(quoteIdent("Name", "sqlServer")).toBe("Name");
  });

  it("completes table functions and preserves spelling of identifiers using DuckDB quoting", () => {
    expect(labels(complete("from read_par|", "duckdb"), "function")).toContain("read_parquet");
    expect(quoteIdent("MixedCase", "duckdb")).toBe("MixedCase");
    expect(quoteIdent("qualify", "duckdb")).toBe('"qualify"');
    expect(quoteIdent("exclude", "duckdb")).toBe("exclude");
    expect(quoteIdent('a"b', "duckdb")).toBe('"a""b"');
    const sql = 'from orders as "ÄÖrder" select "ÄörDER".|';
    expect(labels(complete(sql, "duckdb"), "column")).toEqual([]);
    expect(labels(complete(sql.replace("ÄörDER", "ÄÖrDER"), "duckdb"), "column")).toContain("total");
  });

  it("takes SQLite names that differ in the case of a non-ASCII letter for two names", () => {
    const table = (name: string, ...names: string[]) => ({
      schema: "main",
      name,
      kind: "table" as const,
      columns: names.map((n) => col(n, "TEXT")),
    });
    const catalog = { ...model, tables: [table("one", "Ä"), table("both", "Ä", "ä", "Name")] };
    const problems = (sql: string, driver: SqlDriver = "sqlite") =>
      new SqlResolver(sql, driver, catalog).problems().map((p) => p.message);
    expect(problems("select Ä from one")).toEqual([]);
    expect(problems("select ä from one")).toEqual(["Unable to resolve column 'ä'"]);
    expect(problems("select Ä, ä, name, NAME from both")).toEqual([]);
    expect(problems("select ä from one", "mysql")).toEqual([]);
    const listed = labels(complete("select | from both", "sqlite", catalog), "column");
    expect(listed).toEqual(expect.arrayContaining(["Ä", "ä", "Name"]));
  });

  it("inserts three-part DuckDB paths and keeps columns from same-named local tables out of them", () => {
    const database = "Archive.db:1";
    const schema = "Mixed.Schema";
    const catalog = {
      databases: [database, "memory"],
      schemas: (name: string) => (name === database ? [schema, "main"] : null),
      tables: (name: string, namespace: string) =>
        name === database && namespace.toLowerCase() === schema.toLowerCase()
          ? [{ name: 'Remote "view"', view: true }]
          : null,
    };
    const local = {
      ...model,
      tables: [...model.tables, { ...model.tables[0]!, schema: database, name: "local_table" }],
    };
    const run = (sql: string) =>
      sqlCandidates({ model: local, analysis: at(sql, "duckdb"), driver: "duckdb", catalog });
    expect(run("from Arch|")).toContainEqual(
      expect.objectContaining({ label: database, insert: '"Archive.db:1".', retrigger: true }),
    );
    expect(run('from "ARCHIVE.db:1".|')).toEqual([
      expect.objectContaining({ label: schema, insert: '"Mixed.Schema".', retrigger: true }),
      expect.objectContaining({ label: "main", insert: "main." }),
    ]);
    expect(run('from "archive.db:1"."mixed.schema".|')).toEqual([
      expect.objectContaining({ kind: "view", insert: '"Remote ""view"""' }),
    ]);
    expect(run('from "archive.db:1".missing.|')).toEqual([]);
    expect(run("from main.|").map((c) => c.label)).toContain("orders");

    const remote = '"Archive.db:1".main.orders';
    for (const select of ["select |", "select o.|", "select main.orders.|", 'select "Archive.db:1".main.orders.|']) {
      expect(labels(run(select + " from " + remote + " o"), "column")).toEqual([]);
    }
    expect(labels(run("select o.| from main.orders o"), "column")).toContain("total");
    const sql = "select o.total from " + remote + " o";
    const resolver = new SqlResolver(sql, "duckdb", model);
    expect(resolver.resolveAt(sql.indexOf(".orders") + 2)?.catalogTable).toEqual({
      catalog: database,
      schema: "main",
      table: "orders",
    });
    expect(resolver.problems()).toEqual([]);
    expect(resolver.resolveAt(sql.indexOf("total"))?.symbol).toBeNull();
    expect(resolver.resolveAt(sql.indexOf("orders"))?.symbol).toBeNull();
  });

  it("keeps nested comments and dollar-quoted SQL out of caret analysis", () => {
    expect(at("select /* outer /* nested */ here| */ 1", "duckdb").context.kind).toBe("none");
    expect(at("select $body$ from not_a_table; here| $body$", "duckdb").context.kind).toBe("none");
    expect(at("select 5 // 2, | from orders", "duckdb").refs[0]?.name).toBe("orders");
  });
});

describe("lexer", () => {
  it("reads ClickHouse backticks and escaped quotes without exposing literal parameters", () => {
    const sql = String.raw`select "a\\b\"c", ` + "`my column`" + String.raw`, 'it\'s ?; text', ?`;
    const tokens = lex(sql, "clickhouse").tokens;
    expect(identName(tokens[1]!)).toBe('a\\b"c');
    expect(tokens.filter((t) => t.kind === "quoted").map(identName)).toEqual(['a\\b"c', "my column"]);
    expect(findParams(sql, "clickhouse").map((p) => p.name)).toEqual(["?1"]);
  });

  it("skips comments and knows literals", () => {
    const l = lex("select 'a;b', \"Col\" -- c\nfrom t /* x */ where a::int = $1", "postgres");
    expect(l.tokens.map((t) => t.text)).toEqual([
      "select",
      "'a;b'",
      ",",
      '"Col"',
      "from",
      "t",
      "where",
      "a",
      "::",
      "int",
      "=",
      "$1",
    ]);
    expect(inLiteral(l, 9)).toBe("string");
    expect(inLiteral(l, 23)).toBe("comment");
    expect(inLiteral(l, 0)).toBeNull();
  });

  it("handles dialect quoting", () => {
    expect(lex("select `a b` # c\n", "mysql").tokens.map((t) => t.kind)).toEqual(["word", "quoted"]);
    expect(lex("do $x$ begin; end $x$", "postgres").tokens.map((t) => t.kind)).toEqual(["word", "string"]);
    expect(inLiteral(lex("select 'abc"), 11)).toBe("string");
  });

  it("reads DuckDB named parameters as one token beside dollar-quoted strings", () => {
    // PostgreSQL has only `$1`-style parameters; `$x` is not valid SQL there and is not one token.
    expect(lex("select $x from t", "postgres").tokens.map((t) => [t.kind, t.text])).toEqual([
      ["word", "select"],
      ["param", "$"],
      ["word", "x"],
      ["word", "from"],
      ["word", "t"],
    ]);
    expect(lex("do $x$ begin; end $x$", "duckdb").tokens.map((t) => t.kind)).toEqual(["word", "string"]);
    expect(lex("select * from t where id = $user_id and a = $1", "duckdb").tokens.map((t) => t.text)).toEqual([
      "select",
      "*",
      "from",
      "t",
      "where",
      "id",
      "=",
      "$user_id",
      "and",
      "a",
      "=",
      "$1",
    ]);
  });

  it.each([
    ["postgres", String.raw`E'it\'s; --'`, "string"],
    ["postgres", String.raw`e'a\\'`, "string"],
    ["mysql", String.raw`"say \"hi; -- \""`, "string"],
    ["sqlServer", "[a]];'b]", "quoted"],
    ["sqlite", "[it's; --]", "quoted"],
    ["sqlite", "`a``;'b`", "quoted"],
  ] as const)("reads %s %s as one %s", (driver, text, kind) => {
    const tokens = lex(`select ${text}, x`, driver).tokens;
    expect(tokens.map((t) => t.text)).toEqual(["select", text, ",", "x"]);
    expect(tokens[1]!.kind).toBe(kind);
  });

  it("names bracketed and backtick identifiers", () => {
    const names = (sql: string, driver: "sqlServer" | "sqlite") => lex(sql, driver).tokens.map(identName);
    expect(names("[Order]] Id]", "sqlServer")).toEqual(["Order] Id"]);
    expect(names("[a[b] `c``d`", "sqlite")).toEqual(["a[b", "c`d"]);
  });

  it("reads brackets as punctuation where they quote nothing", () => {
    expect(lex("a[1]", "postgres").tokens.map((t) => t.text)).toEqual(["a", "[", "1", "]"]);
    expect(lex("select [na from t", "sqlServer").tokens.map((t) => t.text)).toEqual(["select", "[", "na", "from", "t"]);
  });

  it("nests block comments in SQL Server", () => {
    const l = lex("/* a /* b */ c */ select 1", "sqlServer");
    expect(l.tokens.map((t) => t.text)).toEqual(["select", "1"]);
    expect(l.comments).toHaveLength(1);
  });

  it("reads a MySQL `--` as a comment only before whitespace or the end", () => {
    expect(lex("select 5--1", "mysql").tokens.map((t) => t.text)).toEqual(["select", "5", "-", "-", "1"]);
    for (const comment of ["-- a", "--\ta", "--\n", "--"])
      expect(
        lex(`select 5 ${comment}`, "mysql").tokens.map((t) => t.text),
        comment,
      ).toEqual(["select", "5"]);
    expect(lex("select 5--1", "postgres").comments).toHaveLength(1);
  });

  it("still completes inside brackets", () => {
    expect(at("select [na|] from t", "sqlServer").context.kind).toBe("column");
    expect(at("select * from [us|]", "sqlServer").context.kind).toBe("table");
  });

  it("reads Snowflake dollar strings, comments, escapes, variant paths and stages", () => {
    const texts = (sql: string) => lex(sql, "snowflake").tokens.map((t) => t.text);
    const l = lex("select $$ it's; -- $$ // c ' \n, 'a\\'b' /* d */ -- e", "snowflake");
    expect(l.tokens.map((t) => t.kind)).toEqual(["word", "string", "punct", "string"]);
    expect(l.tokens[3]!.text).toBe("'a\\'b'");
    expect(l.comments).toHaveLength(3);
    expect(inLiteral(lex("select $$ open", "snowflake"), 14)).toBe("string");
    expect(texts('select src:a.b::string, "V":k, f(x):y, a[0]:z, $1, $var')).toEqual(
      ["select", "src", ":", "a", ".", "b", "::", "string", ",", '"V"', ":", "k", ","].concat([
        "f",
        "(",
        "x",
        ")",
        ":",
        "y",
        ",",
        "a",
        "[",
        "0",
        "]",
        ":",
        "z",
        ",",
        "$1",
        ",",
        "$var",
      ]),
    );
    expect(texts("from @db.sch.stg/dir/f.csv, @~/x, @%t (pattern => '.*') where a = :id")).toEqual(
      ["from", "@db.sch.stg/dir/f.csv", ",", "@~/x", ",", "@%t", "(", "pattern", "=>", "'.*'", ")"].concat([
        "where",
        "a",
        "=",
        ":id",
      ]),
    );
    // Only Snowflake reads `//` as a comment.
    expect(lex("select 1 // 2", "postgres").comments).toEqual([]);
  });
});

describe("analysis", () => {
  it("knows what is expected at the caret", () => {
    expect(at("|").context.kind).toBe("statement");
    expect(at("select 1; sel|").context.kind).toBe("statement");
    expect(at("select * from |").context).toEqual({ kind: "table", join: false });
    expect(at("select * from users u join |").context).toEqual({ kind: "table", join: true });
    expect(at("select * from users u, |").context.kind).toBe("table");
    expect(at("select | from users").context).toEqual({ kind: "column", clause: "select" });
    expect(at("select * from users where |").context).toEqual({ kind: "column", clause: "where" });
    expect(at("select * from users u |").context.kind).toBe("afterTable");
    expect(at("select * from orders o join users u on |").context.kind).toBe("joinCondition");
    expect(at("insert into users (|)").context.kind).toBe("insertColumns");
    expect(at("insert into users (id, |").context.kind).toBe("insertColumns");
    expect(at("insert into users (id) |").context.kind).toBe("afterInsertColumns");
    expect(at("select 'x|'").context.kind).toBe("none");
    expect(at("select a as |").context.kind).toBe("none");
    expect(at("create table |").context.kind).not.toBe("table");
  });

  it("reads a FROM item's modifier clause as no alias of it", () => {
    expect(at("select * from users tablesample system (10) where |", "postgres").refs[0]).toMatchObject({
      name: "users",
      alias: null,
    });
    expect(at("select * from users partition (p0) where |", "postgres").refs[0]).toMatchObject({ alias: null });
    expect(at("select * from orders final where |", "clickhouse").refs[0]).toMatchObject({ alias: null });
    expect(at("select * from orders force index (idx) where |", "mysql").refs[0]).toMatchObject({ alias: null });
    expect(at("select * from orders pivot (sum(total) for status in (1, 2)) where |", "oracle").refs[0]).toMatchObject({
      alias: null,
    });
    expect(at("select * from users as of timestamp sysdate where |", "oracle").refs[0]).toMatchObject({ alias: null });
    // An alias written before the modifier stays one.
    expect(at("select * from users u partition (p0) where |", "postgres").refs[0]).toMatchObject({
      name: "users",
      alias: "u",
    });
  });

  it("expects nothing inside a FROM item's modifier list", () => {
    expect(at("select * from orders force index (id|x) where id = 1", "mysql").context.kind).toBe("none");
    expect(at("select * from users partition (p|0) where id > 1", "postgres").context.kind).toBe("none");
    // A table function's arguments and a pivot's list stay columns.
    expect(at("select * from users, jsonb_array_elements(email) j where |").context).toEqual({
      kind: "column",
      clause: "where",
    });
    expect(at("select * from orders pivot (sum(total) for status in (1|, 2))", "oracle").context).toEqual({
      kind: "column",
      clause: "from",
    });
  });

  it("does not take a function's FROM for the query's FROM", () => {
    expect(at("select extract(year from created_at|) y from users").context).toEqual({
      kind: "column",
      clause: "select",
    });
    expect(at("select trim(leading 'x' from name|) t from users").context).toEqual({
      kind: "column",
      clause: "select",
    });
    expect(at("select * from (select id from orders|) x").context).toEqual({ kind: "table", join: false });
    expect(at("select id from users where id is not distinct from |id", "postgres").context.kind).toBe("column");
  });

  it("keeps tables in parenthesized joins and data-modifying CTEs", () => {
    expect(at("select * from (users u join |orders o on o.user_id = u.id)").context).toEqual({
      kind: "table",
      join: true,
    });
    for (const sql of ["delete from |", "insert into |", "update |"])
      expect(at(`with x as (${sql}) select 1`, "postgres").context).toEqual({ kind: "table", join: false });
  });

  it("resolves aliases, CTEs, derived tables and enclosing queries", () => {
    const a = at(
      "with recent as (select id, total as amount from orders) select r.| from recent r join users u on u.id = r.id",
    );
    expect(a.qualifier).toEqual(["r"]);
    const r = a.refs.find((x) => x.alias === "r")!;
    expect(r.kind).toBe("cte");
    expect(r.columns).toEqual(["id", "amount"]);

    const d = at("select x.| from (select name n, email from users) x");
    expect(d.refs[0]).toMatchObject({ kind: "derived", name: "x", columns: ["n", "email"] });

    const corr = at("select * from users u where exists (select 1 from orders o where o.user_id = |)");
    expect(corr.refs.map((x) => [x.name, x.depth])).toEqual([
      ["orders", 0],
      ["users", 1],
    ]);

    const union = at("select id from users union select | from orders");
    expect(union.refs.map((x) => x.name)).toEqual(["orders"]);
  });

  it("finds where FROM goes when a SELECT has none", () => {
    expect(at("select na|").fromInsert).toBe(9);
    expect(at("select na| from users").fromInsert).toBeNull();
  });

  it("does not read a row-lock clause as a table position", () => {
    const a = at("select id from users where id > 10 for update skip locked|", "postgres");
    expect(a.refs.map((x) => x.name)).toEqual(["users"]);
    expect(at("select * from users for update |", "postgres").context.kind).not.toBe("table");
    // The verb forms keep their tables and contexts.
    expect(at("update |").context).toEqual({ kind: "table", join: false });
    expect(at("explain update |").context).toEqual({ kind: "table", join: false });
    expect(at("insert into users (id) values (1) on duplicate key update |", "mysql").context.kind).toBe("column");
  });

  it("follows the statement's keyword case", () => {
    expect(at("select * from |").lowerKeywords).toBe(true);
    expect(at("SELECT * FROM |").lowerKeywords).toBe(false);
  });
});

describe("completion candidates", () => {
  it("keeps ClickHouse schema, table and column names distinct by case", () => {
    const catalog: DbCompletion = {
      defaultSchema: "analytics",
      foreignKeys: [],
      tables: [
        { schema: "analytics", name: "Events", kind: "table", columns: [col("UpperOnly")] },
        { schema: "analytics", name: "events", kind: "table", columns: [col("Value"), col("value")] },
        { schema: "Analytics", name: "events", kind: "table", columns: [col("OtherSchema")] },
      ],
    };
    expect(labels(complete("select e.| from events e", "clickhouse", catalog))).toEqual(["Value", "value"]);
    expect(labels(complete("select e.| from Events e", "clickhouse", catalog))).toEqual(["UpperOnly"]);
    expect(labels(complete("select e.| from Analytics.events e", "clickhouse", catalog))).toEqual(["OtherSchema"]);
    const problems = (sql: string) => new SqlResolver(sql, "clickhouse", catalog).problems().map((p) => p.message);
    expect(problems("select Value, value from events")).toEqual([]);
    expect(problems("select VALUE from events")).toEqual(["Unable to resolve column 'VALUE'"]);
    expect(problems("select UpperOnly from events")).toEqual(["Unable to resolve column 'UpperOnly'"]);
    expect(problems("select OtherSchema from Analytics.events")).toEqual([]);
    expect(problems("select OtherSchema from analytics.events")).toEqual(["Unable to resolve column 'OtherSchema'"]);
    expect(
      at("with Events as (select 1 as UpperOnly) select | from events e", "clickhouse").refs.find(
        (ref) => ref.name === "events",
      )?.kind,
    ).toBe("table");
  });

  it("offers ClickHouse SQL and keeps case-sensitive function and type names", () => {
    expect(statementStarters("clickhouse")).toEqual(expect.arrayContaining(["SHOW DATABASES", "ALTER TABLE"]));
    expect(statementStarters("clickhouse")).not.toEqual(expect.arrayContaining(["BEGIN", "SET search_path TO"]));
    expect(DATA_TYPES.clickhouse).toContain("UInt64");
    expect(complete("SELECT | FROM users", "clickhouse").find((c) => c.label === "toDateTime")).toMatchObject({
      snippet: "toDateTime(${})",
    });
    expect(quoteIdent('a\\b"c', "clickhouse")).toBe('"a\\\\b\\"c"');
  });

  it("offers statement starters in the user's case", () => {
    expect(labels(complete("|"))).toContain("SELECT");
    expect(labels(complete("select 1; ins|"))).toContain("insert into");
  });

  it("offers Oracle vocabulary and quotes names the server folds to upper case", () => {
    expect(statementStarters("oracle")).toEqual(expect.arrayContaining(["MERGE INTO", "TRUNCATE TABLE"]));
    expect(statementStarters("oracle")).not.toContain("SET search_path TO");
    expect(DATA_TYPES.oracle).toEqual(expect.arrayContaining(["VARCHAR2(255)", "NUMBER", "CLOB"]));
    expect(complete("SELECT | FROM users", "oracle").find((c) => c.label === "NVL")).toMatchObject({
      snippet: "NVL(${})",
    });
    // Upper-case names are plain; lower-case ones need quotes (the server folds unquoted names).
    expect(quoteIdent("EMPLOYEES", "oracle")).toBe("EMPLOYEES");
    expect(quoteIdent("employees", "oracle")).toBe('"employees"');
    expect(quoteIdent('a"b', "oracle")).toBe('"a""b"');
  });

  it("quotes a custom JDBC source's names by the dialect its URL speaks", () => {
    expect(jdbcDialect("jdbc:oracle:thin:@//db.local:1521/ORCL")).toBe("oracle");
    expect(jdbcDialect("JDBC:Oracle:thin:@db:1521:ORCL")).toBe("oracle");
    expect(jdbcDialect("jdbc:postgresql://db.local/shop")).toBe("postgres");
    expect(jdbcDialect("jdbc:MariaDB://db/shop")).toBe("mysql");
    expect(jdbcDialect("jdbc:sqlserver://db;databaseName=shop")).toBe("sqlServer");
    expect(jdbcDialect("jdbc:unknown://db/shop")).toBeNull();
    expect(jdbcDialect("")).toBeNull();
    expect(jdbcDialect(null)).toBeNull();
    // Oracle folds unquoted names to upper case, so only an upper-case name stays bare.
    expect(quoteIdent("MyTable", "jdbc", "oracle")).toBe('"MyTable"');
    expect(quoteIdent("MYTABLE", "jdbc", "oracle")).toBe("MYTABLE");
    expect(quoteIdent("mytable", "jdbc", "oracle")).toBe('"mytable"');
    // Without a dialect, a plain word still stays bare: the source never said which server it is.
    expect(quoteIdent("MyTable", "jdbc")).toBe("MyTable");
    expect(quoteIdent("MyTable", "jdbc", null)).toBe("MyTable");
    const hr: DbCompletion = {
      defaultSchema: "HR",
      tables: [
        {
          schema: "HR",
          name: "MyTable",
          kind: "table",
          columns: [col("ID", "NUMBER", true), col("fullName", "VARCHAR2")],
        },
      ],
      foreignKeys: [],
    };
    const tables = sqlCandidates({
      model: hr,
      analysis: at("SELECT * FROM |", "jdbc"),
      driver: "jdbc",
      dialect: jdbcDialect("jdbc:oracle:thin:@//db.local:1521/ORCL"),
    });
    expect(tables.find((c) => c.label === "MyTable")?.insert).toBe('"MyTable"');
    const columns = sqlCandidates({
      model: hr,
      analysis: at("SELECT | FROM MyTable", "jdbc"),
      driver: "jdbc",
      dialect: "oracle",
    });
    expect(columns.find((c) => c.label === "ID")?.insert).toBe("ID");
    expect(columns.find((c) => c.label === "fullName")?.insert).toBe('"fullName"');
  });

  it("offers Snowflake vocabulary and quotes names the server folds to upper case", () => {
    expect(statementStarters("snowflake")).toEqual(
      expect.arrayContaining([
        "COPY INTO",
        "MERGE INTO",
        "SHOW TABLES",
        "USE SCHEMA",
        "EXECUTE IMMEDIATE",
        "UNDROP TABLE",
      ]),
    );
    expect(statementStarters("snowflake")).not.toContain("CREATE INDEX");
    expect(DATA_TYPES.snowflake).toEqual(expect.arrayContaining(["VARIANT", "TIMESTAMP_NTZ", "NUMBER"]));
    expect(new Set(DATA_TYPES.snowflake).size).toBe(DATA_TYPES.snowflake.length);
    const afterTable = labels(complete("SELECT * FROM USERS U |", "snowflake", sf), "keyword");
    expect(afterTable).toEqual(
      expect.arrayContaining(["QUALIFY", "ASOF JOIN", "NATURAL JOIN", "LATERAL FLATTEN", "PIVOT"]),
    );
    expect(labels(complete("SELECT * FROM USERS WHERE |", "snowflake", sf), "keyword")).toEqual(
      expect.arrayContaining(["ILIKE", "RLIKE", "QUALIFY"]),
    );
    expect(complete("SELECT | FROM USERS", "snowflake", sf).find((c) => c.label === "IFF")).toMatchObject({
      snippet: "IFF(${})",
    });
    // Upper-case names are plain; anything else needs quotes (the server folds unquoted names).
    expect(quoteIdent("ORDERS", "snowflake")).toBe("ORDERS");
    expect(quoteIdent("ORDER_2$", "snowflake")).toBe("ORDER_2$");
    expect(quoteIdent("orders", "snowflake")).toBe('"orders"');
    expect(quoteIdent('a"b', "snowflake")).toBe('"a""b"');
    expect(quoteIdent("QUALIFY", "snowflake")).toBe('"QUALIFY"');
    expect(quoteIdent("QUALIFY", "oracle")).toBe("QUALIFY");
    const columns = complete("SELECT | FROM USERS", "snowflake", sf);
    expect(columns.find((c) => c.label === "ID")?.insert).toBe("ID");
    expect(columns.find((c) => c.label === "mixedCase")?.insert).toBe('"mixedCase"');
    const tables = complete("SELECT * FROM |", "snowflake", sf);
    expect(tables.find((c) => c.label === "USERS")?.insert).toBe("USERS");
    expect(tables.find((c) => c.label === "EVENTS")?.insert).toBe("RAW.EVENTS");
  });

  it("completes fully qualified Snowflake names through databases and schemas, in either case", () => {
    const catalog = {
      databases: ["ANALYTICS", "OTHER_DB", "Mixed Db"],
      schemas: (db: string) => (db === "OTHER_DB" ? ["RAW", "STAGING"] : db === "ANALYTICS" ? ["PUBLIC", "RAW"] : null),
      tables: (db: string, schema: string) =>
        db === "OTHER_DB" && schema.toUpperCase() === "RAW"
          ? [
              { name: "CLICKS", view: false },
              { name: "CLICKS_V", view: true },
              { name: "mixedTable", view: false },
            ]
          : null,
    };
    const run = (sql: string) =>
      sqlCandidates({ model: sf, analysis: at(sql, "snowflake"), driver: "snowflake", catalog }).sort(
        (a, b) => b.boost - a.boost,
      );
    const inserts = (sql: string, kind?: string) =>
      run(sql)
        .filter((c) => !kind || c.kind === kind)
        .map((c) => c.insert ?? c.label);

    // Databases are offered where a table may start, below the tables and schemas.
    const top = run("SELECT * FROM |");
    expect(top.filter((c) => c.tail === "(database)").map((c) => c.insert)).toEqual([
      "ANALYTICS.",
      "OTHER_DB.",
      '"Mixed Db".',
    ]);
    expect(top.find((c) => c.label === "OTHER_DB")).toMatchObject({ kind: "schema", retrigger: true });
    expect(top[0]!.label).toBe("USERS");

    // `database.` lists its schemas, `database.schema.` its tables and views.
    expect(inserts("select * from OTHER_DB.|")).toEqual(["RAW.", "STAGING."]);
    expect(run("select * from OTHER_DB.|").every((c) => c.kind === "schema" && c.retrigger)).toBe(true);
    expect(inserts("select * from OTHER_DB.RAW.|")).toEqual(["CLICKS", '"mixedTable"', "CLICKS_V"]);
    expect(run("select * from OTHER_DB.RAW.|").map((c) => c.kind)).toEqual(["table", "table", "view"]);
    expect(inserts("select * from OTHER_DB.RAW.CL|")).toContain("CLICKS");
    expect(inserts("select * from a join OTHER_DB.RAW.|")).toContain("CLICKS");

    // Lower case finds the same names and keeps what is typed in lower case.
    expect(inserts("select * from other_db.|")).toEqual(["raw.", "staging."]);
    expect(inserts("select * from other_db.raw.|")).toEqual(["clicks", '"mixedTable"', "clicks_v"]);
    expect(inserts("select * from other_db.raw.cl|")).toContain("clicks");
    expect(inserts("select * from OTHER_DB.RAW.cl|")).toContain("clicks");
    expect(inserts("select * from other_db.raw.CL|")).toContain("CLICKS");
    expect(inserts("select * from raw.|")).toEqual(["events"]);
    expect(inserts("select * from us|", "table")).toContain("users");

    // Names follow the case being typed: the prefix first, then the qualifier, then the statement's keywords.
    expect(inserts("select * from |", "table")).toEqual(expect.arrayContaining(["users", "raw.events"]));
    expect(inserts("SELECT * FROM |", "table")).toEqual(expect.arrayContaining(["USERS", "RAW.EVENTS"]));
    expect(inserts("SELECT * FROM us|", "table")).toContain("users");
    expect(inserts("select * from US|", "table")).toContain("USERS");
    expect(inserts("select | from USERS", "column")).toEqual(expect.arrayContaining(["id", "src", '"mixedCase"']));
    expect(inserts("SELECT | FROM users", "column")).toEqual(expect.arrayContaining(["ID", "SRC", '"mixedCase"']));
    expect(inserts("select u.| from USERS u")).toEqual(["id", "src", '"mixedCase"']);
    expect(
      run("select * from |")
        .filter((c) => c.tail === "(database)")
        .map((c) => c.insert),
    ).toEqual(["analytics.", "other_db.", '"Mixed Db".']);

    // Introspected tables of other databases complete by name, written fully qualified.
    const searched = sqlCandidates({
      model: sf,
      analysis: at("select * from cli|", "snowflake"),
      driver: "snowflake",
      catalog: {
        ...catalog,
        search: (prefix: string, limit: number) =>
          [
            { database: "OTHER_DB", schema: "RAW", name: "CLICKS", view: false },
            { database: "OTHER_DB", schema: "RAW", name: "CLICKS_V", view: true },
            { database: "Mixed Db", schema: "PUBLIC", name: "Clients", view: false },
          ]
            .filter((t) => t.name.toLowerCase().startsWith(prefix.toLowerCase()))
            .slice(0, limit),
      },
    });
    expect(
      searched.filter((c) => c.tail?.startsWith("(OTHER_DB") || c.tail?.startsWith("(Mixed")).map((c) => c.insert),
    ).toEqual(["other_db.raw.clicks", "other_db.raw.clicks_v", '"Mixed Db".public."Clients"']);
    // One typed letter is too little to search every database with.
    expect(
      sqlCandidates({
        model: sf,
        analysis: at("select * from c|", "snowflake"),
        driver: "snowflake",
        catalog: { ...catalog, search: () => [{ database: "OTHER_DB", schema: "RAW", name: "CLICKS", view: false }] },
      }).some((c) => c.label === "CLICKS"),
    ).toBe(false);

    // A schema of the session's database that is also a database name lists both.
    const both = sqlCandidates({
      model: sf,
      analysis: at("select * from RAW.|", "snowflake"),
      driver: "snowflake",
      catalog: { ...catalog, databases: ["RAW"], schemas: () => ["LANDING"] },
    });
    expect(both.map((c) => c.insert)).toEqual(["EVENTS", "LANDING."]);

    // Unknown databases and schemas that are not loaded offer nothing rather than something wrong.
    expect(run("select * from NO_SUCH_DB.|")).toEqual([]);
    expect(run("select * from OTHER_DB.STAGING.|")).toEqual([]);
    expect(run("select * from A.B.C.|")).toEqual([]);
  });

  it("completes Snowflake names by their last two parts and stays out of other databases", () => {
    expect(labels(complete("select * from RAW.|", "snowflake", sf))).toEqual(["EVENTS"]);
    expect(complete("select * from OTHER_DB.|", "snowflake", sf)).toEqual([]);
    expect(complete("select * from OTHER_DB.RAW.|", "snowflake", sf)).toEqual([]);
    expect(complete("select * from PUBLIC.USERS.|", "snowflake", sf)).toEqual([]);
    expect(labels(complete("select DB.PUBLIC.USERS.| from DB.PUBLIC.USERS", "snowflake", sf))).toEqual([
      "ID",
      "SRC",
      "mixedCase",
    ]);
    expect(labels(complete("select u.| from DB.PUBLIC.USERS u", "snowflake", sf))).toEqual(["ID", "SRC", "mixedCase"]);
    expect(at("select * from DB.PUBLIC.USERS u where |", "snowflake").refs[0]).toMatchObject({
      database: "DB",
      schema: "PUBLIC",
      name: "USERS",
      alias: "u",
    });
    // The keys of a VARIANT path and its cast are not names of the model.
    expect(complete("select SRC:|  from USERS", "snowflake", sf)).toEqual([]);
    expect(complete("select SRC:a.| from USERS", "snowflake", sf)).toEqual([]);
    expect(complete("select SRC:a::| from USERS", "snowflake", sf)).toEqual([]);
    // QUALIFY is a clause, not the alias of the table before it.
    const q = at("select * from USERS qualify |", "snowflake");
    expect(q.refs[0]).toMatchObject({ name: "USERS", alias: null });
    expect(q.context).toEqual({ kind: "column", clause: "having" });
    expect(at("select * from USERS sample (10) where |", "snowflake").refs[0]).toMatchObject({ alias: null });
  });

  it("offers tables after FROM, with schema and data source", () => {
    const c = complete("select * from |");
    expect(labels(c, "table")).toEqual(expect.arrayContaining(["users", "orders", "order_items", "products"]));
    expect(c.find((x) => x.label === "big_orders")).toMatchObject({ kind: "view", tail: "(main)", type: "shop" });
  });

  it("suggests whole join clauses from foreign keys, both directions, first", () => {
    const c = complete("select * from orders o join |");
    const joins = labels(c, "join");
    expect(joins.slice(0, 2).sort()).toEqual(["order_items oi on o.id = oi.order_id", "users u on o.user_id = u.id"]);
    expect(joins).toContain("big_orders bo on o.user_id = bo.user_id");
    expect(c[0]!.kind).toBe("join");
  });

  it("infers both join directions from the table name and its single id key when no FK exists", () => {
    const noKeys = { ...model, foreignKeys: [] };
    for (const driver of ["mysql", "postgres", "sqlite"] as const) {
      const joins = (sql: string) => labels(complete(sql, driver, noKeys), "join");
      expect(joins("select * from users u join |")).toContain("orders o on u.id = o.user_id");
      expect(joins("select * from orders o join users u on |")).toContain("o.user_id = u.id");
      expect(joins("select * from users u join orders o |")).toContain("on u.id = o.user_id");
      expect(joins("select * from users u join products p on |")).toEqual([]);
      expect(joins("select * from order_items i join orders o on |")).toContain("i.order_id = o.id");
    }
  });

  it("does not offer an inferred shortcut around a declared composite key", () => {
    const scoped = {
      ...model,
      tables: model.tables.map((t) => ({ ...t, columns: [...t.columns, col("tenant_id")] })),
      foreignKeys: [{ ...model.foreignKeys[0]!, columns: ["tenant_id", "user_id"], refColumns: ["tenant_id", "id"] }],
    };
    const c = complete("select * from orders o join users u on |", "mysql", scoped);
    expect(labels(c, "join")).toEqual(["o.tenant_id = u.tenant_id and o.user_id = u.id"]);
    const all = labels(complete("select * from orders o join |", "mysql", scoped), "join");
    expect(all.filter((x) => x.startsWith("users "))).toEqual([
      "users u on o.tenant_id = u.tenant_id and o.user_id = u.id",
    ]);
  });

  it("avoids alias clashes", () => {
    expect(aliasFor("users", new Set(["u"]))).toBe("u1");
    expect(aliasFor("order_items", new Set())).toBe("oi");
    expect(aliasFor("OrderItems", new Set())).toBe("oi");
    expect(aliasFor("on_hold", new Set())).toBe("oh");
  });

  it("suggests the join condition after ON", () => {
    const c = complete("select * from orders o join users u on |");
    expect(c[0]).toMatchObject({ kind: "join", label: "o.user_id = u.id" });
    expect(c.find((x) => x.label === "status")).toMatchObject({ kind: "column", tail: "(o)", type: "TEXT" });
    // `id` is in both tables: inserted qualified.
    expect(
      c
        .filter((x) => x.label === "id")
        .map((x) => x.insert)
        .sort(),
    ).toEqual(["o.id", "u.id"]);
  });

  it("offers ON with conditions right after a joined table", () => {
    const c = complete("select * from orders o join users u |");
    expect(c[0]).toMatchObject({ label: "on o.user_id = u.id" });
    expect(labels(c, "keyword")).toEqual(expect.arrayContaining(["on", "where", "left join"]));
  });

  it("completes columns of an alias after a dot, with key markers", () => {
    const c = complete("select o.| from orders o");
    expect(labels(c)).toEqual(["id", "user_id", "status", "total"]);
    expect(c.find((x) => x.label === "id")).toMatchObject({ primaryKey: true, foreignKey: false });
    expect(c.find((x) => x.label === "user_id")).toMatchObject({ primaryKey: false, foreignKey: true });
  });

  it("completes CTE and derived table columns", () => {
    expect(labels(complete("with r as (select id, total amount from orders) select r.| from r"))).toEqual([
      "id",
      "amount",
    ]);
  });

  it("completes the columns an INSERT needs, all of them, then each one", () => {
    const c = complete("insert into users (|)");
    expect(c.slice(0, 2).map((x) => [x.kind, x.label, x.tail])).toEqual([
      ["columns", "id, email, name", "(main.users)"],
      ["columns", "id, email, name, created_at", "(main.users)"],
    ]);
    expect(labels(c, "column")).toEqual(["id", "email", "name", "created_at"]);
  });

  it("suggests an alias right after a table, first", () => {
    expect(complete("select * from order_items |")[0]).toMatchObject({ kind: "alias", label: "oi" });
    expect(complete("select * from users u |")[0]?.kind).not.toBe("alias");
  });

  it("offers the whole column list in the select list", () => {
    const c = complete("select | from users");
    expect(c.find((x) => x.kind === "columns")).toMatchObject({
      label: "id, email, name, created_at",
      tail: "(main.users)",
      insert: "id, email, name, created_at",
    });
    const two = complete("select | from users u join orders o on o.user_id = u.id");
    expect(two.find((x) => x.kind === "columns" && x.tail === "(u)")?.insert).toBe(
      "u.id, u.email, u.name, u.created_at",
    );
  });

  it("names unaliased tables by schema in column rows", () => {
    expect(complete("update users set |").find((x) => x.label === "email")?.tail).toBe("(main.users)");
  });

  it("offers only columns as SET targets", () => {
    for (const text of ["update users set |", "update users set name = 'a', |"])
      expect(new Set(complete(text).map((x) => x.kind))).toEqual(new Set(["column"]));
    expect(complete("update users set name = |").some((x) => x.kind === "function")).toBe(true);
  });

  it("offers any column before FROM and adds the FROM", () => {
    const c = complete("select emai|");
    expect(c.find((x) => x.label === "email")).toMatchObject({ addFrom: "users", tail: "(users)" });
  });

  it("orders scope columns before functions before keywords", () => {
    const c = complete("select | from users");
    const first = (k: string) => c.findIndex((x) => x.kind === k);
    expect(first("column")).toBeLessThan(first("function"));
    expect(first("function")).toBeLessThan(first("keyword"));
    expect(c.find((x) => x.label === "count")).toMatchObject({ snippet: "count(${})" });
  });

  it.each(["sqlite", "postgres", "mysql"] as const)(
    "leaves the caret after a %s function without parameters",
    (driver) => {
      const candidates = complete("select |", driver).filter((c) => c.kind === "function" && c.tail === "()");
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        let state = EditorState.create({ doc: "select ", selection: { anchor: 7 } });
        snippet(candidate.snippet!)({ state, dispatch: (tr) => (state = tr.state) }, null, 7, 7);
        expect(state.doc.toString()).toBe(`select ${candidate.label}()`);
        expect(state.selection.main.head).toBe(state.doc.length);
      }
    },
  );

  it("quotes identifiers that need it", () => {
    expect(quoteIdent("Users", "postgres")).toBe('"Users"');
    expect(quoteIdent("Users", "mysql")).toBe("Users");
    expect(quoteIdent("order", "mysql")).toBe("`order`");
    expect(quoteIdent("my col", "sqlite")).toBe('"my col"');
  });

  it("qualifies tables outside the default schema", () => {
    const pg: DbCompletion = {
      defaultSchema: "public",
      tables: [
        { schema: "public", name: "users", kind: "table", columns: [col("id")] },
        { schema: "audit", name: "log", kind: "table", columns: [col("id")] },
      ],
      foreignKeys: [],
    };
    const c = complete("select * from |", "postgres", pg);
    expect(c.find((x) => x.label === "log")?.insert).toBe("audit.log");
    expect(c.find((x) => x.label === "users")?.insert).toBe("users");
    expect(labels(complete("select * from audit.|", "postgres", pg))).toEqual(["log"]);
    expect(c.find((x) => x.kind === "schema" && x.label === "audit")).toMatchObject({
      insert: "audit.",
      retrigger: true,
    });
  });

  it("is silent in strings and comments", () => {
    expect(complete("select '|'")).toEqual([]);
    expect(complete("-- sel|")).toEqual([]);
  });
});

describe("live template contexts", () => {
  it("knows where statements, queries and code go", () => {
    expect(templateContexts(at("sel|"))).toEqual(["sql-code", "sql-statement", "sql-query"]);
    expect(templateContexts(at("select 1; sel|"))).toContain("sql-statement");
    expect(templateContexts(at("select * from (sel|"))).toEqual(["sql-code", "sql-query"]);
    expect(templateContexts(at("select 1 union sel|"))).toEqual(["sql-code", "sql-query"]);
    expect(templateContexts(at("select * from users where sel|"))).toEqual(["sql-code"]);
    expect(templateContexts(at("select 'sel|'"))).toEqual([]);
  });
});

describe("INSERT SELECT column correspondence", () => {
  const project = (sql: string, driver: SqlDriver = "postgres") =>
    analyzeInserts(sql, driver).selects.map((s) => ({
      target: s.fields.map((f) => f.text),
      branches: s.branches.map((b) => b.map((f) => sql.slice(f.from, f.to))),
    }));

  it("uses expression boundaries, including aliases, commas in quoted strings, subqueries and DISTINCT ON", () => {
    const sql = `WITH prep AS (SELECT 1) INSERT INTO dst ("Label", id, total, flags)
      SELECT DISTINCT ON (x.id, x.kind) concat(x.name, ', ') AS display, (SELECT max(y) FROM nested), x.a*x.b, ARRAY[1,2]
      FROM src x WHERE x.id > 0 RETURNING id`;
    expect(project(sql)).toEqual([
      {
        target: ['"Label"', "id", "total", "flags"],
        branches: [["concat(x.name, ', ') AS display", "(SELECT max(y) FROM nested)", "x.a*x.b", "ARRAY[1,2]"]],
      },
    ]);
  });

  it("pairs each positional set arm, and keeps statements and CTE definitions out of the mapping", () => {
    const sql =
      "INSERT INTO t(a,b) WITH z AS (SELECT p,q FROM x) SELECT q,p FROM z UNION ALL (SELECT n,m FROM y); SELECT a,b FROM t; INSERT INTO u(x) SELECT 12;";
    expect(project(sql)).toEqual([
      {
        target: ["a", "b"],
        branches: [
          ["q", "p"],
          ["n", "m"],
        ],
      },
      { target: ["x"], branches: [["12"]] },
    ]);
    expect(
      project("INSERT t(a,b) SELECT TOP (2) WITH TIES a IS DISTINCT FROM b, FORMAT(x, 'd') FROM s", "sqlServer")[0]
        ?.branches,
    ).toEqual([["a IS DISTINCT FROM b", "FORMAT(x, 'd')"]]);
    expect(project("INSERT INTO t(a) (SELECT count(*) FROM s)")).toHaveLength(1);
  });

  it("avoids guessing wildcard expansion and name-based unions", () => {
    for (const sql of [
      "INSERT INTO t(a,b) SELECT s.*, 1 FROM s",
      "INSERT INTO t(a,b) SELECT * FROM s",
      "INSERT INTO t(a,b) SELECT x,y FROM s UNION ALL BY NAME SELECT y,x FROM r",
      "INSERT INTO t(a) SELECT COLUMNS('x.*') FROM s",
      "INSERT INTO t(a) VALUES(1)",
    ])
      expect(project(sql, "duckdb")).toEqual([]);
  });
});

describe("VALUES parameter info", () => {
  it("anchors one label per expression and stops before trailing clauses", () => {
    const sql = `WITH src AS (SELECT 1) INSERT INTO s.t ("列", amount, active) VALUES
      (/* cue */ 'a,;b', round(f(1, 2), 1), TRUE),
      ('emoji 😀', ARRAY[1,2], DEFAULT) ON CONFLICT (amount) DO UPDATE SET amount = f(5, 6);
      INSERT INTO t (c) SELECT * FROM (VALUES (9)) q;
      INSERT INTO t (d, e) VALUES (13, `;
    const lists = analyzeInserts(sql, "postgres").values;
    expect(lists.map((l) => l.columns)).toEqual([
      ["列", "amount", "active"],
      ["d", "e"],
    ]);
    const points = lists.flatMap((l) => l.slots.map((s) => [s.index, s.value?.from ?? null]));
    expect(points).toEqual([
      [0, sql.indexOf("'a,;b'")],
      [1, sql.indexOf("round")],
      [2, sql.indexOf("TRUE")],
      [0, sql.indexOf("'emoji")],
      [1, sql.indexOf("ARRAY")],
      [2, sql.indexOf("DEFAULT")],
      [0, sql.indexOf("13")],
      [1, null],
    ]);
    expect(valuesSlot(lists, sql.length)?.index).toBe(1);
  });
  const slot = (sql: string) => {
    const pos = sql.indexOf("|");
    return valuesSlot(analyzeInserts(sql.replace("|", ""), "sqlite").values, pos);
  };
  it("finds the column of the value at the caret", () => {
    expect(slot("insert into users (email, name) values ('a', |)")).toMatchObject({
      columns: ["email", "name"],
      index: 1,
    });
    expect(slot("insert into users values (|)")).toMatchObject({ columns: null, index: 0 });
    expect(slot("insert into users (email) values ('a'), (|")).toMatchObject({ index: 0 });
    expect(slot("insert into users (email|)")).toBeNull();
    expect(slot("select (|)")).toBeNull();
  });
});

describe("resolve", () => {
  const problems = (sql: string, driver: "sqlite" | "postgres" | "mysql" = "sqlite") =>
    new SqlResolver(sql, driver, model).problems().map((p) => `${sql.slice(p.from, p.to)}: ${p.message}`);

  it("accepts resolvable statements", () => {
    for (const sql of [
      "select u.id, u.email, count(*) cnt from users u join orders o on o.user_id = u.id group by u.id order by cnt desc;",
      "select id, name as n from users where name like 'a%' order by n;",
      "with big as (select user_id, total from orders where total > 10) select b.user_id, total from big b;",
      "select * from (select id, email from users) x where x.email is not null;",
      "insert into users (email, name) values ('a', 'b');",
      "update users set name = upper(name) where id = 1;",
      "delete from orders where status = 'new' and total between 1 and 2;",
      "select cast(total as text), coalesce(status, 'x') from orders where created is null;".replace("created", "id"),
      "select exists (select 1 from orders o where o.user_id = u.id) from users u;",
      "create table t (a int, b text); drop table if exists t;",
      "insert into users (email) values ('x') on conflict (email) do update set email = excluded.email;",
    ])
      expect(problems(sql), sql).toEqual([]);
  });

  it("flags unresolved tables, columns and qualifiers", () => {
    expect(problems("select * from usres;")).toEqual(["usres: Unable to resolve table 'usres'"]);
    expect(problems("select u.emial from users u;")).toEqual(["emial: Unable to resolve column 'emial'"]);
    expect(problems("select x.id from users u;")).toEqual(["x: Unable to resolve symbol 'x'"]);
    expect(problems("select nope from users;")).toEqual(["nope: Unable to resolve column 'nope'"]);
    expect(problems("insert into users (emial) values (1);")).toEqual(["emial: Unable to resolve column 'emial'"]);
    expect(problems("update users set nme = 1;")).toEqual(["nme: Unable to resolve column 'nme'"]);
    expect(problems("select id as n from users order by nope;")).toEqual(["nope: Unable to resolve column 'nope'"]);
  });

  it("takes the lists of a FROM item's modifiers for no names of the model", () => {
    expect(problems("select * from orders force index (idx) where id = 1;", "mysql")).toEqual([]);
    expect(problems("select * from orders use key (idx), users where users.id = orders.id;", "mysql")).toEqual([]);
    expect(problems("select * from users partition (p0) where id > 1;", "postgres")).toEqual([]);
  });

  it("keeps the row-lock clause out of the FROM list", () => {
    expect(problems("select id from users where id > 10 for update skip locked;", "postgres")).toEqual([]);
    expect(problems("select id from users order by id for update of email;", "postgres")).toEqual([]);
    expect(problems("select id from users for update of users, email;", "postgres")).toEqual([]);
    expect(problems("select id from users where id = 1 for update nowait;", "postgres")).toEqual([]);
    expect(
      new SqlResolver("insert into users (id) values (1) on duplicate key update id = 2;", "mysql", model).problems(),
    ).toEqual([]);
    // A genuinely unresolved name stays flagged.
    expect(problems("select nope from users for update skip locked;", "postgres")).toEqual([
      "nope: Unable to resolve column 'nope'",
    ]);
  });

  it("accepts output aliases defined after CASE…END", () => {
    expect(problems("select id, case when id > 1 then 1 else 2 end grp from users order by grp;")).toEqual([]);
    const sql = "select id, case when id > 1 then 1 else 2 end grp from users order by grp;";
    const r = new SqlResolver(sql, "sqlite", model);
    expect(r.resolveAt(sql.indexOf("grp") + 2)).toBeNull(); // the alias being defined is not a name
    const use = r.resolveAt(sql.lastIndexOf("grp") + 2)!;
    expect(use.problem).toBeUndefined();
    expect(use.symbol).toBeNull();
    expect(
      problems("select email, case when id > 1 then 1 else 2 end grp from users group by email having grp > 1;"),
    ).toEqual([]);
    expect(problems("select id, case id when 1 then 2 end grp from users order by grp;", "postgres")).toEqual([]);
    expect(problems("select id, case when id > 1 then 'a' else 'b' end grp from users order by grp;", "mysql")).toEqual(
      [],
    );
    expect(
      new SqlResolver(
        "select id, case when id > 1 then 1 end grp from users order by grp;",
        "duckdb",
        model,
      ).problems(),
    ).toEqual([]);
    // The AS form and genuinely unresolved names keep their behavior.
    expect(problems("select id, case when id > 1 then 1 else 2 end as grp from users order by grp;")).toEqual([]);
    expect(problems("select id, case when id > 1 then 1 else 2 end grp from users order by nope;")).toEqual([
      "nope: Unable to resolve column 'nope'",
    ]);
  });

  it("keeps a function's argument list out of table positions", () => {
    expect(problems("select extract(year from created_at) y from users order by y;", "postgres")).toEqual([]);
    expect(problems("select trim(leading 'x' from name) t from users;", "postgres")).toEqual([]);
    expect(problems("select extract(month from created_at) from users;", "mysql")).toEqual([]);
    expect(new SqlResolver("from users select extract(year from created_at);", "duckdb", model).problems()).toEqual([]);
    // A real FROM keeps checking its table, inside and outside function calls.
    expect(problems("select extract(year from created_at) y from nope;", "postgres")).toEqual([
      "nope: Unable to resolve table 'nope'",
    ]);
    expect(problems("select (select count(*) from users) c from orders;")).toEqual([]);
  });

  it("accepts output aliases defined without AS", () => {
    expect(problems("select id n from users order by n;")).toEqual([]);
    expect(problems('select id "n" from users order by n;')).toEqual([]);
    expect(problems('select "id" "n" from users order by n;')).toEqual([]);
    expect(problems("select email, id n from users group by email having n > 1;")).toEqual([]);
  });

  it("accepts output aliases defined after a subscript or a struct brace", () => {
    const sql = "select array_agg(email)[1] n from users order by n;";
    expect(problems(sql, "postgres")).toEqual([]);
    expect(problems("select email, array_agg(email)[1] n from users group by email having n > 1;", "postgres")).toEqual(
      [],
    );
    const r = new SqlResolver(sql, "postgres", model);
    expect(r.resolveAt(sql.indexOf("] n") + 3)).toBeNull(); // the alias being defined is not a name
    expect(
      new SqlResolver("select groupArray(email)[1] n from users order by n;", "clickhouse", model).problems(),
    ).toEqual([]);
    expect(
      new SqlResolver("select array_agg(email)[0] n from users order by n;", "snowflake", model).problems(),
    ).toEqual([]);
    expect(new SqlResolver("select {'id': id} person from users order by person;", "duckdb", model).problems()).toEqual(
      [],
    );
    // The AS form and genuinely unresolved names keep their behavior.
    expect(problems("select array_agg(email)[1] as n from users order by n;", "postgres")).toEqual([]);
    expect(problems("select array_agg(email)[1] n from users order by nope;", "postgres")).toEqual([
      "nope: Unable to resolve column 'nope'",
    ]);
    // A name after an operator is still a column reference, not an alias.
    expect(problems("select array_agg(email)[1] + nope from users;", "postgres")).toEqual([
      "nope: Unable to resolve column 'nope'",
    ]);
  });

  it("leaves names alone when it cannot judge them", () => {
    expect(problems("select foo from unknown_table;")).toEqual([
      "unknown_table: Unable to resolve table 'unknown_table'",
    ]);
    expect(problems("select * from (select * from users) x where x.whatever = 1;")).toEqual([]);
    expect(problems("select rowid, * from users;")).toEqual([]);
  });

  it("judges Snowflake names without flagging variant paths, stages or other databases", () => {
    const snow = (sql: string) =>
      new SqlResolver(sql, "snowflake", sf).problems().map((p) => `${sql.slice(p.from, p.to)}: ${p.message}`);
    for (const sql of [
      "select src:customer.name::string, src['a'].b, u.src:x[0].y, $1 from users u where id = :id;",
      "select id from users qualify row_number() over (order by id) = 1;",
      "select f.value:x, f.index from users, lateral flatten(input => src, outer => true) f;",
      "select $1, metadata$filename from @my_stage/path (file_format => 'ff', pattern => '.*csv') t;",
      "select * exclude id from users sample (10); select dateadd(day, 1, id), date_trunc(quarter, id) from users;",
      "select * from other_db.public.users; select * from other_db.sch.missing;",
      "select o.nope from other_db.public.users o; select other_db.public.users.nope from other_db.public.users;",
      "insert into other_db.public.users (nope) values (1);",
      "select id from users where src:a ilike 'x%' and $$ nope $$ = 'a\\'nope' // nope\n;",
      'select "mixedCase", ID from PUBLIC.USERS;',
    ])
      expect(snow(sql), sql).toEqual([]);
    expect(snow("select nope from users;")).toEqual(["nope: Unable to resolve column 'nope'"]);
    expect(snow("select u.nope from public.users u;")).toEqual(["nope: Unable to resolve column 'nope'"]);
    expect(snow("select * from public.missing;")).toEqual(["missing: Unable to resolve table 'missing'"]);
    expect(snow("select * from missing;")).toEqual(["missing: Unable to resolve table 'missing'"]);
    const sql = "select id from db.public.users";
    expect(new SqlResolver(sql, "snowflake", sf).resolveAt(sql.length - 1)?.symbol).toMatchObject({
      kind: "table",
      table: { schema: "PUBLIC", name: "USERS" },
    });
  });

  it("resolves symbols for navigation and documentation", () => {
    const sql = "select u.email from users u join orders o on o.user_id = u.id;";
    const r = new SqlResolver(sql, "sqlite", model);
    const at = (needle: string, nth = 0) => {
      let i = -1;
      for (let k = 0; k <= nth; k++) i = sql.indexOf(needle, i + 1);
      return r.resolveAt(i + 1)?.symbol;
    };
    expect(at("u.email")).toMatchObject({ kind: "alias", name: "u", def: { from: sql.indexOf("u join") } });
    expect(at("email")).toMatchObject({ kind: "column", name: "email", owner: "u", table: { name: "users" } });
    expect(at("users")).toMatchObject({ kind: "table", table: { name: "users" } });
    expect(at("u join")).toMatchObject({ kind: "alias", table: { name: "users" } });
    expect(at("user_id")).toMatchObject({ kind: "column", owner: "o", column: { dataType: "INTEGER" } });
  });

  it("ignores ClickHouse INSERT ... FORMAT inline data and bounds large single-statement resolution", () => {
    const row = JSON.stringify({ id: 1, email: "a@example.com", nope: "x".repeat(900) });
    const rows = Array.from({ length: 500 }, () => row).join("\n");
    const chSql = `INSERT INTO users (id, email) FORMAT JSONEachRow\n${rows}`;
    const t0 = performance.now();
    const chProblems = new SqlResolver(chSql, "clickhouse", model).problems();
    expect(performance.now() - t0).toBeLessThan(250);
    expect(chProblems).toEqual([]);

    const badCol = new SqlResolver('INSERT INTO users (missing_col) FORMAT JSONEachRow\n{"id":1}', "clickhouse", model)
      .problems()
      .map((p) => p.message);
    expect(badCol).toEqual(["Unable to resolve column 'missing_col'"]);

    const selProblems = new SqlResolver("SELECT nope FROM users FORMAT JSONEachRow", "clickhouse", model)
      .problems()
      .map((p) => p.message);
    expect(selProblems).toEqual(["Unable to resolve column 'nope'"]);

    const cteInsert = `WITH c AS (SELECT 1)) INSERT INTO users (id, email) FORMAT JSONEachRow\n${rows}`;
    expect(new SqlResolver(cteInsert, "clickhouse", model).problems()).toEqual([]);

    const formatAlias = new SqlResolver("INSERT INTO users SELECT 1 AS format FROM missing_table", "clickhouse", model)
      .problems()
      .map((p) => p.message);
    expect(formatAlias).toEqual(["Unable to resolve table 'missing_table'"]);

    const inputFn = new SqlResolver(
      'INSERT INTO missing_tbl SELECT id FROM input(\'id Int32\') FORMAT JSONEachRow\n{"id":1,"nope":2}',
      "clickhouse",
      model,
    )
      .problems()
      .map((p) => p.message);
    expect(inputFn).toEqual(["Unable to resolve table 'missing_tbl'"]);

    const csvSemicolons = new SqlResolver(
      "INSERT INTO users (id, email) FORMAT CSV\n1;a@example.com\n2;b@example.com",
      "clickhouse",
      model,
    ).problems();
    expect(csvSemicolons).toEqual([]);

    const heavySelect = `SELECT ${Array.from({ length: 4_000 }, () => "id").join(", ")} FROM users`;
    const tName = performance.now();
    const heavyResolver = new SqlResolver(heavySelect, "postgres", model);
    expect(heavyResolver.problems()).toEqual([]);
    expect(performance.now() - tName).toBeLessThan(500);
    expect(heavyResolver.resolveAt(heavySelect.lastIndexOf("id") + 1)?.symbol).toMatchObject({
      kind: "column",
      name: "id",
    });

    const manyShort =
      Array.from({ length: 4_000 }, () => "SELECT id FROM users;").join(" ") + " SELECT missing_col FROM users;";
    const manyProblems = new SqlResolver(manyShort, "postgres", model).problems().map((p) => p.message);
    expect(manyProblems).toEqual(["Unable to resolve column 'missing_col'"]);

    const valueRow = "(1, 'a@example.com', 'User', '2026-01-01')";
    const pgSql = `INSERT INTO users (id, email, name, created_at) VALUES ${Array.from({ length: 2000 }, () => valueRow).join(", ")};`;
    const t1 = performance.now();
    const pgProblems = new SqlResolver(pgSql, "postgres", model).problems();
    expect(performance.now() - t1).toBeLessThan(250);
    expect(pgProblems).toEqual([]);
  });
});

describe("names", () => {
  const kinds = (sql: string, driver: SqlDriver = "postgres") =>
    new SqlResolver(sql, driver, model).names().map((n) => `${sql.slice(n.from, n.to)}=${n.kind}`);

  it("colours an output alias defined without AS like the AS form", () => {
    expect(kinds("select id as n from users order by n")).toEqual(["id=column", "n=alias", "users=table", "n=column"]);
    expect(kinds("select id n from users order by n")).toEqual(["id=column", "n=alias", "users=table", "n=column"]);
  });

  it("colours an alias after an expression, a struct and CASE END", () => {
    expect(kinds("select count(*) n from users")).toEqual(["n=alias", "users=table"]);
    expect(kinds("select case when id > 1 then 1 end grp from users")).toEqual([
      "id=column",
      "grp=alias",
      "users=table",
    ]);
    expect(kinds("select array_agg(email)[1] n from users order by n")).toEqual([
      "email=column",
      "n=alias",
      "users=table",
      "n=column",
    ]);
    expect(kinds('select count(*) "n" from users')).toEqual(['"n"=alias', "users=table"]);
    expect(kinds("select 1 n from users")).toEqual(["n=alias", "users=table"]);
    expect(kinds("select groupArray(email)[1] n from users", "clickhouse")).toEqual([
      "email=column",
      "n=alias",
      "users=table",
    ]);
    expect(kinds("select {'id': id} person from users", "duckdb")).toEqual([
      "id=column",
      "person=alias",
      "users=table",
    ]);
  });

  it("keeps keywords, functions and types out of the alias colour", () => {
    expect(kinds("select id first from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select id integer from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select id count from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select count(*) as count from users")).toEqual(["users=table"]);
  });

  it("colours a cast's type as a type, not an alias", () => {
    expect(kinds("select cast(id as int) from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select cast(id as bool) from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select cast(id as float) from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select cast(id as decimal) from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select cast(id as int4) from users")).toEqual(["id=column", "users=table"]);
    expect(kinds("select cast(id as int) from orders", "sqlite")).toEqual(["id=column", "orders=table"]);
    expect(kinds("select cast(id as int) from orders", "duckdb")).toEqual(["id=column", "orders=table"]);
    expect(kinds("select cast(id as bool) from orders", "mysql")).toEqual(["id=column", "orders=table"]);
    expect(kinds("select cast(id as int) from orders", "snowflake")).toEqual(["id=column", "orders=table"]);
    expect(kinds("select cast(id as int) from orders", "oracle")).toEqual(["id=column", "orders=table"]);
    // The same words are no alias after AS either, like `integer` already was not.
    expect(kinds("select id as int from users")).toEqual(["id=column", "users=table"]);
  });

  it("paints a row-lock clause without a phantom table or alias", () => {
    expect(kinds("select id from users where id > 10 for update skip locked")).toEqual([
      "id=column",
      "users=table",
      "id=column",
    ]);
    expect(kinds("select id from users order by id for update of email")).toEqual([
      "id=column",
      "users=table",
      "id=column",
      "of=column",
    ]);
    expect(kinds("insert into users (id) values (1) on duplicate key update id = 2", "mysql")).toEqual([
      "users=table",
      "id=column",
      "id=column",
    ]);
  });

  it("paints a table modifier clause without a phantom alias", () => {
    expect(kinds("select * from users tablesample system (10)")).toEqual(["users=table"]);
    expect(kinds("select * from users partition (p0) where id > 1")).toEqual(["users=table", "id=column"]);
    expect(kinds("select * from orders final where id = 1", "clickhouse")).toEqual(["orders=table", "id=column"]);
    expect(kinds("select * from orders force index (idx) where id = 1", "mysql")).toEqual([
      "orders=table",
      "id=column",
    ]);
    expect(kinds("select * from orders pivot (sum(total) for status in (1, 2))", "oracle")).toEqual([
      "orders=table",
      "total=column",
      "status=column",
    ]);
    expect(kinds("select * from users as of timestamp sysdate", "oracle")).toEqual(["users=table"]);
  });

  it("sees no alias outside the output list or after a word that needs a name", () => {
    expect(kinds("create table t (loc geometry, tag citext not null)")).toEqual(["loc=column", "tag=column"]);
    expect(kinds("alter table users add column loc geometry")).toEqual(["users=table"]);
    expect(kinds("create table t (id int auto_increment) engine InnoDB", "mysql")).toEqual(["id=column"]);
    expect(kinds("select created_at at time zone 'utc' from users")).toEqual(["created_at=column", "users=table"]);
    expect(kinds("select email collate de from users")).toEqual(["email=column", "users=table"]);
    expect(kinds("select sum(id) over w total from users window w as (order by id)")).toEqual([
      "id=column",
      "total=alias",
      "users=table",
      "w=column",
      "id=column",
    ]);
    expect(kinds("insert into users (id) values (1) returning id n")).toEqual([
      "users=table",
      "id=column",
      "id=column",
      "n=alias",
    ]);
  });

  it("colours table aliases and qualified names as before", () => {
    expect(kinds("select u.id from users u")).toEqual(["u=alias", "id=column", "users=table", "u=alias"]);
    expect(kinds("select o.user_id from orders o join users u on u.id = o.user_id")).toEqual([
      "o=alias",
      "user_id=column",
      "orders=table",
      "o=alias",
      "users=table",
      "u=alias",
      "u=alias",
      "id=column",
      "o=alias",
      "user_id=column",
    ]);
  });
});

describe("params", () => {
  it("binds whole ClickHouse typed parameters without treating their types as names", () => {
    const sql = "select {value:UInt64}, {label: Nullable(String)}, '{skip:String}'";
    const params = findParams(sql, "clickhouse");
    expect(params.map((p) => p.name)).toEqual(["{value:UInt64}", "{label: Nullable(String)}"]);
    expect(bindParams(sql, params, { "{value:UInt64}": "12", "{label: Nullable(String)}": "'test'" })).toBe(
      "select 12, 'test', '{skip:String}'",
    );
  });

  it("finds parameters per dialect and binds values", () => {
    const names = (sql: string, driver: "sqlite" | "postgres" | "mysql" = "sqlite", n = 0) =>
      findParams(sql, driver, n).map((p) => p.name);
    expect(names("select * from t where a = :id and b = ? and c = ?3 and d = @x and e = '?' -- ?")).toEqual([
      ":id",
      "?1",
      "?3",
      "@x",
    ]);
    expect(names("select * from t where a = ? and b = ?", "sqlite", 2)).toEqual(["?3", "?4"]);
    expect(names("select @x := 1, @@version, ? from t", "mysql")).toEqual(["?1"]);
    expect(names("select j ? 'k', $1, a::int from t where b = :name", "postgres")).toEqual(["$1", ":name"]);
    const sql = "update t set a = :v where id = :id and b = :v";
    expect(bindParams(sql, findParams(sql, "sqlite"), { ":v": "'x'", ":id": " 3 " })).toBe(
      "update t set a = 'x' where id = 3 and b = 'x'",
    );
    expect(bindParams("select ?", findParams("select ?", "sqlite"), {})).toBe("select NULL");
  });

  it("maps a range of the bound text back to the text it bound", () => {
    const sql = "delete from t where :a = :bb and 1 = 1";
    const params = findParams(sql, "sqlite");
    const values = { ":a": "'xyz'", ":bb": "2" };
    const bound = bindParams(sql, params, values);
    const back = (part: string) => {
      const from = bound.indexOf(part);
      const r = unbindRange(params, values, from, from + part.length);
      return r && sql.slice(r.from, r.to);
    };
    expect(back("delete from t")).toBe("delete from t");
    expect(back("1 = 1")).toBe("1 = 1");
    expect(back(" = ")).toBe(" = ");
    expect(back("'xyz' = 2")).toBeNull();
    expect(back("2 and 1")).toBeNull();
    expect(back(bound)).toBeNull();
    expect(unbindRange([], {}, 3, 5)).toEqual({ from: 3, to: 5 });
  });

  it("leaves Snowflake variant paths, casts, stages and session variables alone", () => {
    const names = (sql: string) => findParams(sql, "snowflake").map((p) => p.name);
    const sql = "SELECT src:customer.name::string, $1 FROM @my_stage/path (FILE_FORMAT => 'ff') t WHERE x = :id";
    expect(names(sql)).toEqual([":id"]);
    expect(bindParams(sql, findParams(sql, "snowflake"), { ":id": "7" })).toBe(sql.replace(":id", "7"));
    expect(
      names(
        "select src:a.b, \"V\":k, f(x):y, a[0]:z, {'k':v}, $1, $var, t.$2 from @~/dir, @%tbl, @db.sch.stg t " +
          "where a = $$ :no ? $$ and b = 'it\\'s :no' // :no ?\n",
      ),
    ).toEqual([]);
    expect(names("select * from t where a = ? and b=:name and c in (:x, ?)")).toEqual(["?1", ":name", ":x", "?2"]);
  });

  it("leaves T-SQL variables of SQL Server alone (#12560)", () => {
    const names = (sql: string) => findParams(sql, "sqlServer").map((p) => p.name);
    // Locals the script declares and the named arguments of an EXEC are variables,
    // not parameters to fill in; the script runs as one unchanged batch.
    const sql = "DECLARE @a int = 1;\nSELECT @a AS A;\nSELECT @a + 1 AS B;";
    expect(names(sql)).toEqual([]);
    expect(names("EXEC dbo.MyProc @planningId = @id;")).toEqual([]);
    expect(names("select @@rowcount")).toEqual([]);
    // A parameter the user wants to fill in keeps its `:name` form.
    expect(names("select * from t where a = :id")).toEqual([":id"]);
  });

  it("leaves PostgreSQL's and Oracle's @ alone (#13107)", () => {
    const names = (sql: string, driver: "postgres" | "oracle") => findParams(sql, driver).map((p) => p.name);
    // PostgreSQL's only `@` is the absolute-value operator; Oracle's `@` names a database
    // link. Neither dialect has `@name` parameters, so both must not open the dialog.
    expect(names("select @amount from accounts where balance < 0", "postgres")).toEqual([]);
    expect(names("select * from sales.orders@remote where id = 1", "oracle")).toEqual([]);
    expect(names("insert into logs@replica values (1)", "oracle")).toEqual([]);
    // A parameter keeps its own form: `$1` / `:name` for PostgreSQL, `:name` for Oracle.
    expect(names("select * from t where a = $1 and b = :name", "postgres")).toEqual(["$1", ":name"]);
    expect(names("select * from t where a = :id", "oracle")).toEqual([":id"]);
    // The `@name` form stays a parameter where the dialect has it.
    expect(findParams("select * from t where a = @id", "jdbc").map((p) => p.name)).toEqual(["@id"]);
    expect(findParams("select * from t where a = @id", "sqlite").map((p) => p.name)).toEqual(["@id"]);
  });

  it("leaves Oracle's trigger pseudo-records alone", () => {
    const names = (sql: string) => findParams(sql, "oracle").map((p) => p.name);
    // `:new` / `:old` in a row trigger are the row's own values — plain DDL must run
    // without asking for them.
    expect(
      names(
        "create trigger t before insert on users for each row begin :new.id := coalesce(:new.id, 1); :new.updated := current_timestamp; end;",
      ),
    ).toEqual([]);
    expect(
      names("create or replace trigger T before update on users for each row begin :OLD.name := :NEW.name; end;"),
    ).toEqual([]);
    // A real bind keeps its `:name` form.
    expect(names("select * from t where a = :id")).toEqual([":id"]);
    expect(names("begin :new_id := 1; end;")).toEqual([":new_id"]);
    expect(names("select * from t where a = :new")).toEqual([":new"]);
    // The pseudo-records are Oracle's alone: another dialect's `:new` bind keeps asking.
    expect(findParams("select * from t where a = :new", "sqlite").map((p) => p.name)).toEqual([":new"]);
  });
});
