import { describe, expect, it } from "vitest";
import { sqlFileDialectOf } from "./sqlDialectSettings";

describe("SQL file dialect settings", () => {
  const root = "/repo";
  const raw = {
    projectSqlDialect: "oracle",
    globalSqlDialect: "postgres",
    sqlDialectRules: [
      { kind: "directory", match: "db", dialect: "postgres" },
      { kind: "directory", match: "./db/procedures/", dialect: "oracle" },
      { kind: "pattern", match: "*.psql", dialect: "postgres" },
      { kind: "pattern", match: "Orders*", dialect: "generic" },
      { kind: "file", match: "db/procedures/Orders.psql", dialect: "oracle" },
    ],
  };

  it.each([
    ["/repo/db/procedures/Orders.psql", "oracle"],
    ["/repo/db/procedures/Invoices.psql", "postgres"],
    ["/repo/db/procedures/Orders.spc", "generic"],
    ["/repo/db/procedures/Invoices.bdy", "oracle"],
    ["/repo/db/V001.sql", "postgres"],
    ["/repo/db2/V001.sql", "oracle"],
    ["/repo-copy/db/procedures/Invoices.bdy", "postgres"],
  ])("selects the most specific mapping for %s", (path, dialect) => {
    expect(sqlFileDialectOf(path, root, raw)).toBe(dialect);
  });

  it("uses the first matching filename pattern and accepts Windows separators", () => {
    expect(sqlFileDialectOf("C:\\repo\\db\\Orders_alt.psql", "C:\\repo\\", raw)).toBe("postgres");
    expect(sqlFileDialectOf("C:\\repo\\db\\procedures\\Orders.psql", "C:\\repo", raw)).toBe("oracle");
  });

  it("inherits the global default and ignores input from older or incomplete settings", () => {
    expect(sqlFileDialectOf("/repo/file.sql", root, undefined)).toBeNull();
    expect(sqlFileDialectOf("/tmp/file.sql", null, raw)).toBe("postgres");
    expect(
      sqlFileDialectOf("/repo/db/file.sql", root, {
        globalSqlDialect: "postgres",
        sqlDialectRules: [null, { kind: "file", match: "db/file.sql", dialect: null }],
      }),
    ).toBe("postgres");
  });
});
