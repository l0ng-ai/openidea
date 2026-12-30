import { describe, expect, it } from "vitest";
import { formatSql, formatted } from "./format";

const fmt = (sql: string) => {
  let out = sql;
  for (const e of formatSql(sql, "sqlite").reverse()) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
};

describe("formatSql", () => {
  it("lays out a query like IDEA", () => {
    expect(
      fmt(
        "SELECT u.id,u.name , count( * ) AS n FROM users u LEFT JOIN orders o ON o.user_id=u.id WHERE u.id>1 AND o.total BETWEEN 1 AND 5 OR o.status='x' GROUP BY u.id ORDER BY n DESC LIMIT 10;",
      ),
    ).toBe(
      [
        "SELECT u.id,",
        "       u.name,",
        "       count(*) AS n",
        "FROM users u",
        "         LEFT JOIN orders o ON o.user_id = u.id",
        "WHERE u.id > 1",
        "  AND o.total BETWEEN 1 AND 5",
        "   OR o.status = 'x'",
        "GROUP BY u.id",
        "ORDER BY n DESC",
        "LIMIT 10;",
      ].join("\n"),
    );
  });

  it("aligns subqueries and CTEs after their parenthesis", () => {
    expect(
      fmt(
        "with big as (select user_id, total from orders where total > 10) select * from big where exists (select 1 from users u where u.id = big.user_id);",
      ),
    ).toBe(
      [
        "with big as (select user_id,",
        "                    total",
        "             from orders",
        "             where total > 10)",
        "select *",
        "from big",
        "where exists (select 1",
        "              from users u",
        "              where u.id = big.user_id);",
      ].join("\n"),
    );
  });

  it("formats DML and DDL", () => {
    expect(fmt("insert into users(email,name) values('a', -1),('b',cast(2 as text));")).toBe(
      "insert into users (email, name)\nvalues ('a', -1),\n       ('b', cast(2 as text));",
    );
    expect(fmt("update users set name='x', email = 'y' where id=1;")).toBe(
      "update users\nset name = 'x',\n    email = 'y'\nwhere id = 1;",
    );
    expect(fmt("delete from orders where id = 1;")).toBe("delete\nfrom orders\nwhere id = 1;");
    expect(fmt("create table t (id integer primary key, name varchar(10) not null);")).toBe(
      "create table t\n(\n    id integer primary key,\n    name varchar(10) not null\n);",
    );
    expect(fmt("select 1 union all select 2;")).toBe("select 1\nunion all\nselect 2;");
  });

  it("keeps comments, text between statements and the range", () => {
    const sql = "-- head\nselect a -- why\n, b from t;\n\n\nselect   1;";
    expect(fmt(sql)).toBe("-- head\nselect a, -- why\n       b\nfrom t;\n\n\nselect 1;");
    const edits = formatSql(sql, "sqlite", { from: sql.length - 2, to: sql.length - 1 });
    expect(edits).toEqual([{ from: sql.lastIndexOf("select"), to: sql.length, insert: "select 1;" }]);
  });

  it("keeps PostgreSQL array overlap intact across repeated formatting", () => {
    const sql = formatted("select 1 from t where tags && $1::int[];", "postgres");
    expect(sql).toBe("select 1\nfrom t\nwhere tags && $1::int[];");
    expect(formatted(sql, "postgres")).toBe(sql);
  });

  it("keeps PostgreSQL array types and subscripts written without spaces", () => {
    expect(formatted("select a[1], a[1:2], '{1}'::text[] from t;", "postgres")).toBe(
      "select a[1],\n       a[1:2],\n       '{1}'::text[]\nfrom t;",
    );
  });

  it.each(["@>", "<@", "?|", "?&", "||"])("keeps PostgreSQL %s as a single operator", (op) => {
    const sql = formatted(`select data${op}$1 from t;`, "postgres");
    expect(sql).toBe(`select data ${op} $1\nfrom t;`);
    expect(formatted(sql, "postgres")).toBe(sql);
  });

  it("does not join separate punctuation or reinterpret other dialects", () => {
    const separate = "select a & & b @ > c < @ d ? | e ? & f;";
    expect(formatted(separate, "postgres")).toBe(separate);
    expect(formatted("select a<@limit", "mysql")).toBe("select a < @limit");
    expect(formatted("select ?|mask", "sqlite")).toBe("select ? | mask");
  });

  it.each([
    ["mysql", "select a <=> b, a << 2, a && b, a->>'$.x', 1.5e-3, x'4D', _utf8mb4'é', @@session.sql_mode from t"],
    ["postgres", "select a #>> '{x}', a ~* 'x', a @@ b, a <-> b, a #- '{x}', a @? '$.x', b'101', 1E+10 from t"],
    ["sqlite", "select a == b, a << 2, x'ff', 1e-6, ?1, $name from t"],
    ["sqlServer", "select N'é', 1e-6, @@rowcount, a !< 3 from #order join ##all on 1 = 1"],
    ["oracle", "select s.serial#, n'é', 1e-6, a ^= b, 2 ** 3 from t s"],
    ["duckdb", "select a ** 2, a == b, 1e-6, a @> b, id = $user_id from t"],
  ] as const)("keeps the parts of one %s token together", (driver, sql) => {
    const once = formatted(sql, driver);
    expect(once.replace(/\s+/g, " ")).toBe(sql.replace(/\s+/g, " ").replace("a->>'", "a ->> '"));
    expect(formatted(once, driver)).toBe(once);
  });

  it("still spaces a sign or a parameter after an operator", () => {
    expect(formatted("select a=-1,b*-2,c-1,0x1E-3 from t where d=? and e=@p", "sqlite")).toBe(
      "select a = -1,\n       b * -2,\n       c - 1,\n       0x1E - 3\nfrom t\nwhere d = ?\n  and e = @p",
    );
    expect(formatted("select a=-1 from t where d=?", "postgres")).toBe("select a = -1\nfrom t\nwhere d = ?");
  });

  it("keeps DuckDB integer division, escaped strings and non-ASCII identifier letters", () => {
    expect(
      formatted(String.raw`from sales select Äscii // 2, E'it\'s ok' qualify row_number() over ()=1;`, "duckdb", {
        keywords: "upper",
        identifiers: "lower",
      }),
    ).toBe("FROM sales\nSELECT Äscii // 2,\n       E'it\\'s ok'\nQUALIFY row_number() OVER() = 1;");
  });

  it("keeps Snowflake dollar strings, comments, casts, variant paths and stages", () => {
    const sf = (sql: string) => formatted(sql, "snowflake");
    expect(sf("select src:customer.name::string,src['k'].v[0] from t where x=$$ a  b $$ // why\n;")).toBe(
      "select src:customer.name::string,\n       src['k'].v[0]\nfrom t\nwhere x = $$ a  b $$ // why\n;",
    );
    expect(sf("select $1 from @my_stage/path/f.csv (file_format=>'ff') t where y='it\\'s; ok';")).toBe(
      "select $1\nfrom @my_stage/path/f.csv (file_format => 'ff') t\nwhere y = 'it\\'s; ok';",
    );
    expect(sf("select a from t qualify row_number() over (order by a)=1 and a>0;")).toBe(
      "select a\nfrom t\nqualify row_number() over(order by a) = 1\n  and a > 0;",
    );
    expect(sf("show tables ->> select $1 from $1;")).toBe("show tables ->>\nselect $1\nfrom $1;");
    const body = "create procedure p() returns int language sql as $$ begin  return 1; end $$;";
    expect(sf(body)).toContain("$$ begin  return 1; end $$;");
  });
});

describe("formatSql word case", () => {
  const upper = { keywords: "upper", identifiers: "keep" } as const;

  it("upper-cases keywords and keeps identifiers (IDEA's default)", () => {
    expect(formatted("select id from t_user where id = 1", "mysql", upper)).toBe(
      "SELECT id\nFROM t_user\nWHERE id = 1",
    );
    expect(
      formatted("select count(*) from t left join u on u.id = t.u_id where x is not null", "postgres", upper),
    ).toBe("SELECT count(*)\nFROM t\n         LEFT JOIN u ON u.id = t.u_id\nWHERE x IS NOT NULL");
  });

  it("applies the identifier case to unquoted names only", () => {
    const lower = { keywords: "lower", identifiers: "lower" } as const;
    expect(formatted("SELECT Name, \"MixedCase\" FROM Users AS U WHERE U.Id = 'Ab'", "postgres", lower)).toBe(
      "select name,\n       \"MixedCase\"\nfrom users as u\nwhere u.id = 'Ab'",
    );
  });

  it("leaves qualified names that look like keywords, bind parameters and ClickHouse names alone", () => {
    const both = { keywords: "upper", identifiers: "upper" } as const;
    expect(formatted("select t.key from t where t.id = :userId", "postgres", { ...upper })).toBe(
      "SELECT t.key\nFROM t\nWHERE t.id = :userId",
    );
    expect(formatted("select uniqExact(id) from events", "clickhouse", both)).toBe("SELECT uniqExact(id)\nFROM events");
  });

  it("keeps the case by default", () => {
    expect(formatted("select id from t", "sqlite")).toBe("select id\nfrom t");
  });
});

describe("formatSql client commands", () => {
  it("keeps SQL Server's GO lines as written and ends the statement before each", () => {
    const sql = ["select a,b from t", "GO", "select 1", "go 2 -- twice", "  GO", "/* next */ select c from u;", "GO"];
    expect(formatted(sql.join("\n"), "sqlServer", { keywords: "upper", identifiers: "keep" })).toBe(
      [
        "SELECT a,",
        "       b",
        "FROM t",
        "GO",
        "SELECT 1",
        "go 2 -- twice",
        "  GO",
        "/* next */ SELECT c",
        "FROM u;",
        "GO",
      ].join("\n"),
    );
  });

  it("keeps MySQL's DELIMITER lines and ends the statements between them at the delimiter", () => {
    const sql = [
      "delimiter //",
      "create procedure p()",
      "begin",
      "  select a,b from t;",
      "  update t set a=1;",
      "end //",
      "DELIMITER ;",
      "select 1;",
      "DELIMITER $$",
      "create trigger tr before insert on t for each row begin set new.a=1; end$$",
      "select '$$' as s /* $$ */ from t$$",
      "DELIMITER ;",
    ];
    expect(formatted(sql.join("\n"), "mysql")).toBe(
      [
        "delimiter //",
        "create procedure p() begin",
        "select a,",
        "       b",
        "from t;",
        "update t",
        "set a = 1;",
        "end //",
        "DELIMITER ;",
        "select 1;",
        "DELIMITER $$",
        "create trigger tr before insert on t for each row begin",
        "set new.a = 1;",
        "end$$",
        "select '$$' as s /* $$ */",
        "from t$$",
        "DELIMITER ;",
      ].join("\n"),
    );
    // A mysqldump trigger: its statement is all versioned comments.
    const dump =
      "DELIMITER ;;\n/*!50003 CREATE*/ /*!50003 TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1 */;;\nDELIMITER ;";
    expect(formatted(dump, "mysql")).toBe(dump);
    // Inside a statement it is a name, as the mysql client reads it.
    expect(formatted("select a,\n  delimiter d\nfrom t;", "mysql")).toBe("select a,\n       delimiter d\nfrom t;");
  });

  it("keeps Oracle's SQL*Plus / lines as written and ends the statement before each", () => {
    const sql = [
      "select a,b from dual",
      "/",
      "begin",
      "  null;",
      "end;",
      "  /  ",
      "create or replace package p as",
      "  procedure q;",
      "end p;",
      "/",
    ];
    expect(formatted(sql.join("\n"), "oracle")).toBe(
      [
        "select a,",
        "       b",
        "from dual",
        "/",
        "begin null;",
        "end;",
        "  /  ",
        "create or replace package p as procedure q;",
        "end p;",
        "/",
      ].join("\n"),
    );
    // A division, and a `/` alone on its line inside a string or a comment, stay where they are.
    expect(formatted("select a / b, 'x\n/\ny' from t /* z\n/\n*/\n/", "oracle")).toBe(
      "select a / b,\n       'x\n/\ny'\nfrom t /* z\n/\n*/\n/",
    );
    // Not alone on its line: a division, as `split.rs` of ide-db reads it too.
    expect(formatted("select 1 /\n 2 from dual", "oracle")).toBe("select 1 / 2\nfrom dual");
  });

  it.each(["sqlite", "postgres", "mysql", "clickhouse", "oracle", "snowflake", "jdbc", "duckdb"] as const)(
    "%s: a GO line is a name, as before",
    (driver) => {
      expect(formatted("select a\ngo\nfrom t;", driver)).toBe("select a go\nfrom t;");
    },
  );

  it.each(["sqlite", "postgres", "mysql", "sqlServer", "clickhouse", "snowflake", "jdbc", "duckdb"] as const)(
    "%s: a / line is a division, as before",
    (driver) => {
      expect(formatted("select a\n/\nb from t;", driver)).toBe("select a / b\nfrom t;");
    },
  );
});

describe("SQL list wrapping", () => {
  const keep = { keywords: "keep", identifiers: "keep" } as const;

  it("preserves INSERT list breaks independently of wrapping, including around parentheses", () => {
    const input = "insert into t (a,\nb, c) values (\n1, 2,\n3\n);";
    expect(formatted(input, "postgres")).toBe("insert into t (a, b, c)\nvalues (1, 2, 3);");
    const style = { ...keep, keepExistingLineBreaks: true };
    const result = formatted(input, "postgres", style);
    expect(result).toBe("insert into t (a,\n               b, c)\nvalues (\n        1, 2,\n        3\n);");
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("wraps only the requested lists at the margin, counting closing punctuation", () => {
    const input = "insert into t (first,second,third) values ('first','second','third');";
    const style = { ...keep, hardWrapAt: 27 };
    const columns = "insert into t (first,\n               second,\n               third)";
    const values = "values ('first', 'second',\n        'third');";
    expect(formatted(input, "postgres", { ...style, wrapColumns: true })).toBe(
      columns + "\nvalues ('first', 'second', 'third');",
    );
    expect(formatted(input, "postgres", { ...style, wrapValues: true })).toBe(
      "insert into t (first, second, third)\n" + values,
    );
    const both = { ...style, wrapColumns: true, wrapValues: true };
    expect(formatted(input, "postgres", both)).toBe(columns + "\n" + values);
    expect(formatted(input, "postgres", { ...both, alignColumns: false })).toBe(
      "insert into t (first,\n    second, third)\nvalues ('first', 'second',\n    'third');",
    );
    expect(formatted("insert into t(a,b) values(1,2);", "postgres", both)).toBe("insert into t (a, b)\nvalues (1, 2);");
  });

  it("counts outer indentation and the semicolon, and leaves nested commas and strings intact", () => {
    const style = { ...keep, wrapValues: true, hardWrapAt: 27 };
    const input = "  insert into t(a,b) values (1,coalesce(x,'a,b')), (2,array[123,456]);";
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      [
        "  insert into t (a, b)",
        "  values (1,",
        "          coalesce(x, 'a,b')),",
        "         (2,",
        "          array[123, 456]);",
      ].join("\n"),
    );
    expect(formatted(result, "postgres", style)).toBe(result);
    expect(formatted("values (12,34);", "postgres", { ...style, hardWrapAt: 15 })).toBe("values (12,\n        34);");
  });

  it.each([
    ["insert into t(a,b) values (1, (select x from t));", "(select x\n         from t)"],
    ["insert into t(a,b) values (1, 2 -- note, here\n, 3);", "2, -- note, here\n"],
    ["insert into t(a,b) values (1, /* xx, yy */ 2);", "/* xx, yy */"],
    ["insert into t(a,b) values (1, tags && $1::int[]);", "tags && $1::int[]"],
    ["insert into t(a,b) values (1, $$x,y$$);", "$$x,y$$"],
  ])("keeps nested expressions and comments stable in %s", (sql, fragment) => {
    const style = { ...keep, wrapValues: true, keepExistingLineBreaks: true, hardWrapAt: 16 };
    const result = formatted(sql, "postgres", style);
    expect(result).toContain(fragment);
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("keeps the previous comment layout with wrapping off and makes room after a long target", () => {
    expect(formatted("insert into t(a, -- note\nb) values (1, 2);", "postgres")).toBe(
      "insert into t (a, -- note\nb)\nvalues (1, 2);",
    );
    const style = { ...keep, wrapColumns: true, hardWrapAt: 32 };
    const result = formatted("insert into long_table (first_column,second_column) values (1,2);", "postgres", style);
    expect(result).toBe("insert into long_table (\n    first_column, second_column)\nvalues (1, 2);");
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("keeps all 18 columns and values within the default margin and preserves manual grouping on request", () => {
    const ids = Array.from({ length: 18 }, (_, i) => String(i + 1).padStart(2, "0"));
    const columns = ids.map((id) => "field_00" + id);
    const values = ids.map((id, i) => "'sample_value_00" + id + (i < 8 ? "x'" : "'"));
    const group = (items: string[], n: number) =>
      items.map((item, i) => (i && i % n === 0 ? "\n" : "") + item).join(",");
    const sql = "INSERT INTO t (" + group(columns, 6) + ")\nVALUES (" + group(values, 2) + ");";
    const compact = formatted(sql, "postgres");
    expect(compact.split("\n").map((line) => line.length)).toEqual([230, 394]);
    const style = { ...keep, wrapColumns: true, wrapValues: true };
    const wrapped = formatted(sql, "postgres", style);
    expect(Math.max(...wrapped.split("\n").map((line) => line.length))).toBeLessThanOrEqual(120);
    expect(formatted(wrapped, "postgres")).toBe(compact);
    expect(formatted(wrapped, "postgres", style)).toBe(wrapped);
    const preserved = formatted(sql, "postgres", { ...style, keepExistingLineBreaks: true });
    expect(preserved.split("\nVALUES ").map((part) => part.split("\n").length)).toEqual([3, 9]);
  });

  it("preserves CREATE TABLE layout across formatting passes", () => {
    const style = { ...keep, keepExistingLineBreaks: true };
    const result = formatted("create table t(a int,b int);", "postgres", style);
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it.each([false, true])(
    "measures the entire first expression before wrapping (preserve=%s)",
    (keepExistingLineBreaks) => {
      const style = { ...keep, keepExistingLineBreaks, wrapValues: true, hardWrapAt: 20 };
      const result = formatted("insert into t(a,b) values (coalesce(1,2),3);", "postgres", style);
      expect(result).toBe("insert into t (a, b)\nvalues (\n    coalesce(1, 2),\n    3);");
      expect(formatted(result, "postgres", style)).toBe(result);
      expect(formatted("values (12345678901);", "postgres", style)).toBe("values (\n    12345678901);");
    },
  );

  it("moves the column list below a long target when alignment would leave too little room", () => {
    const style = { ...keep, wrapColumns: true, hardWrapAt: 30 };
    const result = formatted("insert into very_long_t(a,second_column) values (1,2);", "postgres", style);
    expect(result).toBe("insert into very_long_t (\n    a, second_column)\nvalues (1, 2);");
    expect(formatted(result, "postgres", style)).toBe(result);
  });
});

describe("SQL query layout", () => {
  const block = {
    keywords: "keep",
    identifiers: "keep",
    subqueryIndentation: "indent",
    cteIndentation: "indent",
    closingParenthesis: "parent",
    indent: 4,
  } as const;

  it.each([true, false])("indents query blocks independently of INSERT alignment (align=%s)", (alignColumns) => {
    const input = [
      "WITH RECURSIVE ancestors AS (",
      "SELECT id FROM roots",
      "),",
      "descendants AS (",
      "SELECT id FROM children",
      ")",
      "SELECT h.id FROM hierarchy h WHERE h.id IN (",
      "SELECT id FROM descendants WHERE id IN (SELECT id FROM ancestors)",
      ");",
    ].join("\n");
    const style = { ...block, keepExistingLineBreaks: true, alignColumns };
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      [
        "WITH RECURSIVE ancestors AS (",
        "    SELECT id",
        "    FROM roots",
        "),",
        "descendants AS (",
        "    SELECT id",
        "    FROM children",
        ")",
        "SELECT h.id",
        "FROM hierarchy h",
        "WHERE h.id IN (",
        "    SELECT id",
        "    FROM descendants",
        "    WHERE id IN (",
        "        SELECT id",
        "        FROM ancestors",
        "    )",
        ");",
      ].join("\n"),
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it.each([true, false])(
    "wraps only at projection boundaries and aligns JOIN with FROM (keep=%s)",
    (keepExistingLineBreaks) => {
      const style = {
        ...block,
        keepExistingLineBreaks,
        hardWrapAt: 32,
        selectColumnsWrapping: "ifLong",
        joinIndentation: "from",
      } as const;
      const input = "SELECT a,b,coalesce(x,'a,b'),ARRAY[1,2],z FROM t LEFT JOIN u ON t.id=u.id;";
      const result = formatted(input, "postgres", style);
      expect(result).toBe(
        "SELECT a, b, coalesce(x, 'a,b'),\n       ARRAY[1, 2], z\nFROM t\nLEFT JOIN u ON t.id = u.id;",
      );
      expect(formatted(result, "postgres", style)).toBe(result);
      expect(formatted("SELECT a,b;", "postgres", { ...style, hardWrapAt: 12 })).toBe("SELECT a, b;");
      expect(formatted("SELECT a,b;", "postgres", { ...style, hardWrapAt: 11 })).toBe("SELECT a,\n       b;");
    },
  );

  it.each([true, false])(
    "preserves blank lines on either side of UNION and UNION ALL (keep=%s)",
    (keepExistingLineBreaks) => {
      const input = "SELECT 1\n\nUNION ALL\n\n\nSELECT 2\nUNION\n\nSELECT 3;";
      const style = { ...block, keepExistingLineBreaks, blankLinesAroundUnion: "preserve" } as const;
      expect(formatted(input, "postgres", style)).toBe(input);
      expect(formatted(input, "postgres", block)).toBe("SELECT 1\nUNION ALL\nSELECT 2\nUNION\nSELECT 3;");
    },
  );

  it("keeps grouped filters deeper than their AND and normalizes PostgreSQL array casts", () => {
    const input = [
      "SELECT t.id FROM tasks t",
      "WHERE (",
      "@term IS NULL",
      "OR t.title ILIKE '%' || @term || '%'",
      "OR t.body ILIKE '%' || @term || '%'",
      ")",
      "AND (",
      "COALESCE(cardinality(@ids::bigint [ ]), 0) = 0",
      "OR t.id = ANY(@ids::bigint [])",
      ")",
      "AND (",
      "@owners::text [ ] IS NULL",
      "OR t.owners && @owners::text[]",
      ");",
    ].join("\n");
    const style = { ...block, keepExistingLineBreaks: true };
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      [
        "SELECT t.id",
        "FROM tasks t",
        "WHERE (",
        "    @term IS NULL",
        "    OR t.title ILIKE '%' || @term || '%'",
        "    OR t.body ILIKE '%' || @term || '%'",
        ")",
        "    AND (",
        "        COALESCE(cardinality(@ids::bigint[]), 0) = 0",
        "        OR t.id = ANY(@ids::bigint[])",
        "    )",
        "    AND (",
        "        @owners::text[] IS NULL",
        "        OR t.owners && @owners::text[]",
        "    );",
      ].join("\n"),
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("uses the parent line for nested predicates and leaves BETWEEN and subscripts intact", () => {
    const input =
      "SELECT ids[1] FROM t WHERE ((a OR b)) AND (ids[2:4] IS NULL OR x BETWEEN 1 AND 3) AND id IN (SELECT id FROM u);";
    const style = { ...block, indent: 2 };
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      [
        "SELECT ids[1]",
        "FROM t",
        "WHERE (",
        "  (",
        "    a",
        "    OR b",
        "  )",
        ")",
        "  AND (",
        "    ids[2:4] IS NULL",
        "    OR x BETWEEN 1 AND 3",
        "  )",
        "  AND id IN (",
        "    SELECT id",
        "    FROM u",
        "  );",
      ].join("\n"),
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("resumes clauses after comments and keeps separate CTE and subquery policies", () => {
    const style = {
      ...block,
      subqueryIndentation: "align",
      joinIndentation: "from",
      keepExistingLineBreaks: true,
    } as const;
    const input =
      "WITH q AS (-- note\nSELECT x -- key\nFROM t -- source\nJOIN u ON t.id=u.id) SELECT * FROM q WHERE x IN (SELECT 1);";
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      "WITH q AS (\n    -- note\n    SELECT x -- key\n    FROM t -- source\n    JOIN u ON t.id = u.id\n)\nSELECT *\nFROM q\nWHERE x IN (SELECT 1\n);",
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it.each(["always", "ifLong"] as const)(
    "keeps a projection's trailing comment attached (%s)",
    (selectColumnsWrapping) => {
      const style = { ...block, selectColumnsWrapping };
      const result = formatted("SELECT a -- why\n, b FROM t;", "postgres", style);
      expect(result).toBe("SELECT a, -- why\n       b\nFROM t;");
      expect(formatted(result, "postgres", style)).toBe(result);
    },
  );

  it("keeps the depth of continued AND, NOT and BETWEEN groups", () => {
    const input = "SELECT * FROM t WHERE a AND\n(b OR c) AND (NOT (d OR e)) AND (\nx BETWEEN 1 AND 3\n);";
    const style = { ...block, keepExistingLineBreaks: true };
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      [
        "SELECT *",
        "FROM t",
        "WHERE a",
        "    AND",
        "    (",
        "        b",
        "        OR c",
        "    )",
        "    AND (",
        "        NOT (",
        "            d",
        "            OR e",
        "        )",
        "    )",
        "    AND (",
        "        x BETWEEN 1 AND 3",
        "    );",
      ].join("\n"),
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });

  it("distinguishes IS DISTINCT FROM from the start of a clause", () => {
    const input = "SELECT a IS DISTINCT FROM b, c FROM t WHERE x IS NOT DISTINCT FROM y AND (a OR b);";
    expect(formatted(input, "postgres", { ...block, selectColumnsWrapping: "ifLong" })).toBe(
      "SELECT a IS DISTINCT FROM b, c\nFROM t\nWHERE x IS NOT DISTINCT FROM y\n    AND (\n        a\n        OR b\n    );",
    );
  });

  it("recognizes VALUES queries and modifying CTEs", () => {
    const input = "WITH d AS (DELETE FROM t RETURNING x) SELECT x FROM d WHERE x IN (VALUES (1), (2));";
    expect(formatted(input, "postgres", block)).toBe(
      "WITH d AS (\n    DELETE\n    FROM t\n    RETURNING x\n)\nSELECT x\nFROM d\nWHERE x IN (\n    VALUES (1),\n           (2)\n);",
    );
  });

  it("keeps the blank line following a UNION ALL comment", () => {
    const input = "SELECT 1\n\nUNION ALL -- note\n\nSELECT 2";
    expect(formatted(input, "postgres", { ...block, blankLinesAroundUnion: "preserve" })).toBe(input);
  });

  it("distinguishes a grouped subquery from a function argument on every pass", () => {
    const input = "SELECT x FROM t WHERE (id IN (SELECT id FROM q)) AND coalesce(a OR b, false);";
    const style = { ...block, keepExistingLineBreaks: true };
    const result = formatted(input, "postgres", style);
    expect(result).toBe(
      "SELECT x\nFROM t\nWHERE (\n    id IN (\n        SELECT id\n        FROM q\n    )\n)\n    AND coalesce(a OR b, false);",
    );
    expect(formatted(result, "postgres", style)).toBe(result);
  });
});

describe("SQL IntelliJ preset", () => {
  const style = { keywords: "keep", identifiers: "keep", preset: "intellij" } as const;

  it("aligns CREATE TABLE types and adjacent constraints", () => {
    const input = "create table demo (id bigint not null, display_name varchar(80) not null, qty int default 0);";
    const expected = [
      "create table demo",
      "(",
      "    id           bigint      not null,",
      "    display_name varchar(80) not null,",
      "    qty          int         default 0",
      ");",
    ].join("\n");
    expect(formatted(input, "postgres", style)).toBe(expected);
    expect(formatted(expected, "postgres", style)).toBe(expected);
  });

  it("breaks ALTER TABLE ADD COLUMN clauses and keeps commas inside types and calls", () => {
    const input =
      "alter table demo add column x int not null default 0, add column display_order int not null default 0, add column active boolean default true;";
    const expected = [
      "alter table demo",
      "    add column x             int     not null default 0,",
      "    add column display_order int     not null default 0,",
      "    add column active        boolean default true;",
    ].join("\n");
    expect(formatted(input, "postgres", style)).toBe(expected);
    expect(formatted(expected, "postgres", style)).toBe(expected);
    const params = "alter table t add column a decimal(10,2) not null, add column b int default coalesce(1,2);";
    const withParams = formatted(params, "postgres", style);
    expect(withParams.split("\n")).toEqual([
      "alter table t",
      "    add column a decimal(10, 2) not null,",
      "    add column b int            default coalesce(1, 2);",
    ]);
    expect(formatted(withParams, "postgres", style)).toBe(withParams);
  });

  it("aligns SET assignments in one group", () => {
    const input = "update demo set qty = 1, display_name = 'A' where id = 2;";
    const expected = ["update demo", "set qty          = 1,", "    display_name = 'A'", "where id = 2;"].join("\n");
    expect(formatted(input, "postgres", style)).toBe(expected);
    expect(formatted(expected, "postgres", style)).toBe(expected);
  });

  it("aligns AS of a multiline SELECT list at the same expression level", () => {
    const input = [
      "select id as k,",
      "       lower(display_name) as label,",
      "       coalesce(qty, 0) as n",
      "from demo;",
    ].join("\n");
    const expected = [
      "select id                  as k,",
      "       lower(display_name) as label,",
      "       coalesce(qty, 0)    as n",
      "from demo;",
    ].join("\n");
    expect(formatted(input, "postgres", style)).toBe(expected);
    expect(formatted(expected, "postgres", style)).toBe(expected);
    expect(formatted("select id as k, qty as n from demo;", "postgres", style)).toBe(
      "select id as k, qty as n\nfrom demo;",
    );
  });

  it("keeps existing line breaks and levels of multiline condition groups", () => {
    const input = [
      "select * from demo where qty > 0",
      "  and (id = 1",
      "       or id = 2)",
      "  and display_name is not null;",
    ].join("\n");
    const expected = [
      "select *",
      "from demo",
      "where qty > 0",
      "  and (id = 1",
      "    or id = 2)",
      "  and display_name is not null;",
    ].join("\n");
    expect(formatted(input, "postgres", style)).toBe(expected);
    expect(formatted(expected, "postgres", style)).toBe(expected);
  });

  it("keeps short subqueries and CTEs compact and wraps long blocks", () => {
    const inSubquery = "select * from demo where id in (select demo_id from items where active = true and qty > 0);";
    const compactIn = "select *\nfrom demo\nwhere id in (select demo_id from items where active = true and qty > 0);";
    expect(formatted(inSubquery, "postgres", style)).toBe(compactIn);
    expect(formatted(compactIn, "postgres", style)).toBe(compactIn);

    const cte = "with x as (select id, qty from demo where qty > 0) select * from x where id < 100;";
    const compactCte = "with x as (select id, qty from demo where qty > 0)\nselect *\nfrom x\nwhere id < 100;";
    expect(formatted(cte, "postgres", style)).toBe(compactCte);
    expect(formatted(compactCte, "postgres", style)).toBe(compactCte);

    const narrow = { ...style, hardWrapAt: 40 };
    const expanded = formatted(inSubquery, "postgres", narrow);
    expect(expanded).toContain("\n             from items");
    expect(formatted(expanded, "postgres", narrow)).toBe(expanded);
  });

  it("keeps a short SELECT list compact, wraps long lists and aligns INSERT columns", () => {
    const short = "select id, qty from demo where qty>0;";
    const expectedShort = "select id, qty\nfrom demo\nwhere qty > 0;";
    expect(formatted(short, "postgres", style)).toBe(expectedShort);
    expect(formatted(expectedShort, "postgres", style)).toBe(expectedShort);

    const input =
      "INSERT INTO demo (id, display_name, available_quantity, recommended_quantity, minimum_quantity, maximum_quantity, warehouse_id, category_id, unit_price, status) VALUES (1, 'A', 2, 3, 4, 5, 6, 7, 8, 9);";
    const inserted = formatted(input, "postgres", style);
    expect(inserted).toBe(
      [
        "INSERT INTO demo (id, display_name, available_quantity, recommended_quantity, minimum_quantity, maximum_quantity,",
        "                  warehouse_id, category_id, unit_price, status)",
        "VALUES (1, 'A', 2, 3, 4, 5, 6, 7, 8, 9);",
      ].join("\n"),
    );
    expect(inserted.split("\n").every((line) => line.length <= 120)).toBe(true);
    expect(formatted(inserted, "postgres", style)).toBe(inserted);
  });

  it("keeps private-use characters of the statement and formats a huge one", () => {
    const icon = "update demo\nset a    = '\ue000\ue001',\n    long = 1;";
    expect(formatted(icon.replace(/ +/g, " "), "postgres", style)).toBe(icon);
    const columns = Array.from({ length: 7000 }, (_, i) => `c${i} int`);
    const table = formatted(`create table t (${columns.join(", ")});`, "postgres", style);
    expect(table.replace(/\s+/g, " ")).toBe(`create table t ( ${columns.join(", ")} );`);
    expect(table).toContain("    c1    int,\n");
  });

  it("leaves the default style unchanged when the preset is off", () => {
    const input = "select id as k, lower(name) as label from demo where qty = 1;";
    expect(formatted(input, "postgres", { ...style, preset: "default" })).toBe(
      formatted(input, "postgres", { keywords: "keep", identifiers: "keep" }),
    );
  });
});
