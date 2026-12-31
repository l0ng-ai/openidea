import { describe, expect, it } from "vitest";
import type { DbCompletion } from "@/platform/ipc";
import { analyze, templateContexts } from "./analyze";
import { sqlCandidates } from "./complete";
import { SqlResolver } from "./resolve";
import type { SqlDriver } from "./dialect";

const col = (name: string, dataType = "integer") => ({
  name,
  dataType,
  nullable: true,
  primaryKey: name === "id",
  hasDefault: false,
});
const model: DbCompletion = {
  defaultSchema: "public",
  tables: [
    { schema: "public", name: "orders", kind: "table", columns: [col("id"), col("customer_id"), col("total")] },
    { schema: "public", name: "customers", kind: "table", columns: [col("id"), col("email", "text")] },
  ],
  foreignKeys: [],
};

const at = (sql: string, driver: SqlDriver = "postgres") => {
  const pos = sql.indexOf("|");
  return analyze(sql.slice(0, pos) + sql.slice(pos + 1), pos, driver);
};
const complete = (sql: string, driver: SqlDriver = "postgres") =>
  sqlCandidates({ model, analysis: at(sql, driver), driver });
const labels = (sql: string, kind?: string) =>
  complete(sql)
    .filter((c) => !kind || c.kind === kind)
    .map((c) => c.label);

const procedure = (body: string) =>
  `create procedure close_order(p_id integer) language plpgsql as $$\n${body}\n$$;\nselect 1;`;
/** `statements` between a routine's `begin` and `end`. */
const block = (statements: string) => procedure(`declare\n  v_total numeric;\nbegin\n  ${statements}\nend;`);

describe("completion in PostgreSQL routine bodies", () => {
  it("offers tables and columns as in a query of its own", () => {
    expect(labels(block("select * from |;"), "table")).toEqual(["orders", "customers"]);
    expect(labels(block("update | set total = 1;"), "table")).toEqual(["orders", "customers"]);
    expect(labels(block("perform 1;\n  delete from orders where |;"), "column")).toEqual([
      "id",
      "customer_id",
      "total",
    ]);
    expect(labels(block("select o.| from orders o;"))).toEqual(["id", "customer_id", "total"]);
    expect(labels(block("insert into customers (|) values (1);"), "column")).toEqual(["id", "email"]);
  });

  it("sees only the tables of the statement at the caret", () => {
    const sql = block(
      "select 1 from customers c;\n  if true then\n    select | from orders o;\n  end if;\n  delete from customers;",
    );
    expect(at(sql).refs.map((r) => r.name)).toEqual(["orders"]);
    expect(at(block("select | from orders o\nend")).refs.map((r) => r.alias)).toEqual(["o"]);
  });

  it.each([
    "|",
    "sel|",
    "perform 1;\n  |",
    "if v_total > 0 then\n    |\n  end if;",
    "if v_total > 0 then perform 1; else | end if;",
    "loop | end loop;",
    "for r in select 1 loop\n    |\n  end loop;",
    "case v_total when 1 then | end case;",
    "case v_total when 1 then perform 1; else | end case;",
    "case v_total when 1 then perform 1; end case;\n  |",
    "<<outer>>\n  |",
    "begin\n    |\n  end;",
    "perform 1;\nexception when others then\n  |",
    "raise notice 'a; b then';\n  |",
  ])("starts a statement at `%s`", (statements) => {
    expect(at(block(statements)).context.kind).toBe("statement");
    expect(labels(block(statements))).toEqual(expect.arrayContaining(["select", "update", "if", "return query"]));
  });

  it("does not take the branches of a CASE expression or a MERGE for statements", () => {
    expect(at(block("v_total := case when true then | else 1 end;")).context.kind).toBe("column");
    expect(at(block("select case when true then 1 else | end from orders;")).refs.map((r) => r.name)).toEqual([
      "orders",
    ]);
    expect(at(block("select case when true then 1 end, | from orders;")).refs.map((r) => r.name)).toEqual(["orders"]);
    expect(
      at(block("merge into orders o using customers c on true when matched then update set |;")).refs.map(
        (r) => r.name,
      ),
    ).toEqual(expect.arrayContaining(["orders"]));
  });

  it("offers the keyword that ends a condition or a loop head", () => {
    expect(labels(block("if v_total > 0 |"), "keyword")).toContain("then");
    expect(labels(block("while v_total > 0 |"), "keyword")).toContain("loop");
    expect(labels(block("for r in select id from orders |"), "keyword")).toContain("loop");
    expect(labels(block("select id from orders |"), "keyword")).not.toContain("loop");
  });

  it("offers a query after RETURN QUERY, FOR … IN and a cursor's FOR", () => {
    for (const sql of ["return query |", "for r in |", "open c for |"]) {
      expect(labels(block(sql))).toEqual(["select", "with", "values", "execute"]);
      expect(templateContexts(at(block(sql)))).toEqual(["sql-code", "sql-query"]);
    }
    expect(labels(procedure("declare\n  c cursor for |"))).toContain("select");
  });

  it("offers types and tables for a variable, and conditions for an exception", () => {
    expect(labels(procedure("|"))).toEqual(["declare", "begin"]);
    expect(labels(procedure("declare\n  |"))).toEqual(["begin"]);
    expect(labels(procedure("declare\n  v |"))).toEqual(expect.arrayContaining(["numeric", "record", "orders"]));
    expect(labels(procedure("declare\n  v orders.|"))).toEqual(["id", "customer_id", "total"]);
    expect(templateContexts(at(procedure("declare\n  v |")))).toEqual([]);
    expect(labels(block("perform 1;\nexception\n  when |"))).toContain("no_data_found");
    expect(labels(block("loop perform 1; end |"))).toEqual(["if", "loop", "case"]);
  });

  it("reads the targets of SELECT INTO as variables", () => {
    expect(labels(block("select total into | from orders;"))).toEqual([]);
    expect(labels(block("select total into strict |"))).toEqual([]);
    const refs = at(block("select total into v_total from orders where |;")).refs;
    expect(refs.map((r) => r.name)).toEqual(["orders"]);
    expect(labels(block("insert into |"), "table")).toEqual(["orders", "customers"]);
  });

  it("keeps the offsets of the whole text", () => {
    const sql = block("select id|");
    expect(at(sql).prefix.from).toBe(sql.indexOf("id|"));
    expect(at(sql).fromInsert).toBe(sql.indexOf("id|") + 2);
  });

  it("follows the keyword case of the body", () => {
    expect(labels("CREATE FUNCTION f() RETURNS void AS $$ | $$ LANGUAGE plpgsql")).toEqual(["DECLARE", "BEGIN"]);
    expect(labels("CREATE FUNCTION f() RETURNS void AS $$ begin | end $$ LANGUAGE plpgsql")).toContain("select");
  });

  it("works in DO blocks, tagged quotes, bodies in SQL and bodies without an end", () => {
    expect(labels("do $$ begin delete from |; end $$;", "table")).toEqual(["orders", "customers"]);
    expect(labels("do language plpgsql $body$ begin delete from |; end $body$;", "table")).toContain("orders");
    expect(labels("create or replace function f() returns int as $$ begin select * from |", "table")).toContain(
      "orders",
    );
    const sqlBody = "create function f() returns int language sql as $$ select 1; | $$;";
    expect(labels(sqlBody)).toContain("select");
    expect(labels(sqlBody)).not.toContain("raise notice");
  });

  it("stays quiet in other strings", () => {
    expect(labels("create function f() returns int language plpython3u as $$ from | $$;")).toEqual([]);
    expect(labels("select $$ select * from | $$;")).toEqual([]);
    expect(labels("comment on table orders is $$ from | $$;")).toEqual([]);
    expect(labels(block("raise notice 'from |';"))).toEqual([]);
    expect(labels(block("-- from |"))).toEqual([]);
    expect(complete("do $$ begin select * from | end $$", "duckdb")).toEqual([]);
  });

  it("leaves the checks of names as they were", () => {
    const sql = block("select missing from nowhere;");
    expect(new SqlResolver(sql, "postgres", model).problems()).toEqual([]);
  });
});
