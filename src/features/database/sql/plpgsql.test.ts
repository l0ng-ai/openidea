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
    expect(labels(block("select total into | from orders;"), "table")).toEqual([]);
    expect(labels(block("select total into strict |"), "table")).toEqual([]);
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

describe("variables in PostgreSQL routine bodies", () => {
  const variables = (sql: string) =>
    complete(sql)
      .filter((c) => c.kind === "variable" || c.kind === "parameter")
      .map((c) => `${c.label} ${c.type ?? ""}`.trim());
  const routine = (header: string, body: string) => `create or replace function ${header} as $$ ${body} $$;`;

  it("offers declared variables and parameters with their types", () => {
    const both = ["v_total NUMERIC", "p_id INTEGER"];
    expect(variables(block("select total from orders where id = |;"))).toEqual(both);
    expect(variables(block("if | then"))).toEqual(both);
    expect(variables(block("insert into orders values (|);"))).toEqual(both);
    expect(variables(block("|"))).toEqual(both);
    expect(complete(block("v_total := |;")).find((c) => c.label === "p_id")?.kind).toBe("parameter");
  });

  it("offers only variables as the target of INTO", () => {
    expect(labels(block("select total into | from orders;"))).toEqual(["v_total", "p_id"]);
    expect(labels(block("select id, total into strict v_total, |"))).toEqual(["v_total", "p_id"]);
    expect(variables(block("insert into |"))).toEqual([]);
  });

  it("leaves variables out where only a table or a column fits", () => {
    expect(variables(block("select * from |;"))).toEqual([]);
    expect(variables(block("update orders set |;"))).toEqual([]);
    expect(variables(block("select o.| from orders o;"))).toEqual([]);
  });

  it("reads parameter lists", () => {
    const of = (list: string, returns = "returns int") =>
      variables(routine(`f(${list}) ${returns} language plpgsql`, "begin return |; end"));
    expect(of("a int, in b numeric(10, 2) default 1, inout c text = 'x', variadic d int[]")).toEqual([
      "a INT",
      "b NUMERIC(10, 2)",
      "c TEXT",
      "d INT[]",
    ]);
    expect(of("a out int, b timestamp with time zone")).toEqual(["a INT", "b TIMESTAMP WITH TIME ZONE"]);
    expect(of("int, double precision, timestamp with time zone, public.orders, int default 1")).toEqual([]);
    expect(of("a int", "returns table (id int, email text)")).toEqual(["a INT", "id INT", "email TEXT"]);
    expect(of("")).toEqual([]);
    expect(variables(routine("f(a int) returns int language sql", "select | from orders"))).toEqual(["a INT"]);
  });

  it("reads declarations up to the caret", () => {
    const declare = (list: string) => variables(`do $$ declare ${list} $$;`);
    expect(
      declare(
        "a constant int := 1; b orders.total%type not null default 0; c cursor for select 1; begin perform |; end",
      ),
    ).toEqual(["a INT", "b ORDERS.TOTAL%TYPE", "c CURSOR"]);
    expect(declare("a int; b int := |; c int; begin end")).toEqual(["a INT"]);
    expect(
      variables(routine("f(int) returns int language plpgsql", "declare n alias for $1; begin return |; end")),
    ).toEqual(["n"]);
  });

  it("follows the scope of blocks and loops", () => {
    const inner = "declare v_inner text; begin perform 1; end;";
    expect(variables(block(`${inner.replace("perform 1", "perform |")}`))[0]).toBe("v_inner TEXT");
    expect(variables(block(`${inner}\n  perform |;`))).toEqual(["v_total NUMERIC", "p_id INTEGER"]);
    expect(variables(block("for i in 1..10 loop perform |; end loop;"))[0]).toBe("i INTEGER");
    expect(variables(block("for i in 1..p_id loop perform |; end loop;"))[0]).toBe("i INTEGER");
    expect(variables(block("for i in 1..10 loop perform 1; end loop; perform |;"))).not.toContain("i INTEGER");
    expect(variables(block("for i in 1..10 loop if true then perform 1; end if; perform |; end loop;"))[0]).toBe(
      "i INTEGER",
    );
    expect(variables(block("perform case when true then 1 end; perform |;"))).toContain("v_total NUMERIC");
    expect(variables(block("case p_id when 1 then perform 1; end case; perform |;"))).toContain("v_total NUMERIC");
  });

  it("offers a name once, as the innermost block declares it", () => {
    expect(variables(block("declare p_id text; begin perform |; end;"))).toEqual(["p_id TEXT", "v_total NUMERIC"]);
  });

  it("completes the columns of a row variable", () => {
    const row = (type: string) => labels(procedure(`declare r ${type}; begin perform r.|; end;`));
    expect(row("orders%rowtype")).toEqual(["id", "customer_id", "total"]);
    expect(row("public.customers")).toEqual(["id", "email"]);
    expect(row("record")).toEqual([]);
    expect(
      labels(
        procedure("declare r orders%rowtype; begin for r in select * from orders loop perform r.|; end loop; end;"),
      ),
    ).toEqual(["id", "customer_id", "total"]);
  });

  it("writes a name as it was declared", () => {
    const sql = procedure('declare vTotal int; "My Var" int; begin perform |; end;');
    const inserted = complete(sql).filter((c) => c.kind === "variable");
    expect(inserted.map((c) => c.insert)).toEqual(["vTotal", '"My Var"']);
  });
});
