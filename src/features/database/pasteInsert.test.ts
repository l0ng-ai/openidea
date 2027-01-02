import { describe, expect, it } from "vitest";
import type { DbDriver } from "@/platform/ipc";
import { exportData } from "./export";
import { parseInsertPaste } from "./pasteInsert";

const sql = (
  driver: DbDriver,
  target: string,
  columns: ReadonlyArray<{ name: string; type: string }>,
  row: ReadonlyArray<string | null>,
) => exportData("sql", { columns, rows: [row], table: "users", target, driver });

const parse = (text: string, target: string, columns: string[], driver: DbDriver = "postgres") =>
  parseInsertPaste(text, driver, target, columns);

describe("pasting Copy as INSERT into a new row", () => {
  it("reads doubled closing brackets in SQL Server identifiers", () => {
    const text = "INSERT INTO [sales] ([Cost [USD]]]) VALUES (12);";
    expect(parse(text, "sales", ["Cost [USD]"], "sqlServer")).toEqual({
      kind: "row",
      values: new Map([["Cost [USD]", "12"]]),
    });
    expect(parse(text, "sales", ["Cost [USD]"], "sqlite")).toEqual({ kind: "invalid" });
  });

  it("maps columns by name and keeps quotes, commas, backslashes, NULL and empty text", () => {
    const text = sql(
      "postgres",
      "public.users",
      [
        { name: "note", type: "TEXT" },
        { name: "id", type: "BIGINT" },
        { name: "name", type: "TEXT" },
      ],
      [null, "9223372036854775807", "O'Hara, Jr.\\x"],
    );
    expect(text).toBe(
      `INSERT INTO public.users (note, id, name) VALUES (NULL, 9223372036854775807, 'O''Hara, Jr.\\x');`,
    );
    const parsed = parse(text, "public.users", ["id", "name", "note"]);
    expect(parsed).toEqual({
      kind: "row",
      values: new Map([
        ["note", null],
        ["id", "9223372036854775807"],
        ["name", "O'Hara, Jr.\\x"],
      ]),
    });
  });

  it("round-trips SQL Server Unicode literals from Copy as INSERT", () => {
    const text = sql("sqlServer", "users", [{ name: "name", type: "nvarchar" }], ["O'林"]);
    expect(text).toContain("N'O''林'");
    expect(parse(text, "users", ["name"], "sqlServer")).toEqual({
      kind: "row",
      values: new Map([["name", "O'林"]]),
    });
    expect(parse(text, "users", ["name"], "sqlite")).toEqual({ kind: "invalid" });
  });

  it("keeps an empty string apart from NULL", () => {
    const text = sql(
      "postgres",
      "public.users",
      [
        { name: "id", type: "BIGINT" },
        { name: "name", type: "TEXT" },
        { name: "note", type: "TEXT" },
      ],
      ["5", "", null],
    );
    expect(parse(text, "public.users", ["id", "name", "note"])).toEqual({
      kind: "row",
      values: new Map([
        ["id", "5"],
        ["name", ""],
        ["note", null],
      ]),
    });
  });

  it("allows omitted columns so their defaults still apply", () => {
    expect(parse(`INSERT INTO public.users (name) VALUES ('Ann');`, "public.users", ["id", "name", "note"])).toEqual({
      kind: "row",
      values: new Map([["name", "Ann"]]),
    });
  });

  it.each<DbDriver>(["mysql", "clickhouse", "snowflake"])(
    "round-trips the %s backslash and quote escaping Copy as INSERT writes",
    (driver) => {
      const columns = [
        { name: "id", type: "INTEGER" },
        { name: "value", type: "TEXT" },
      ];
      const text = sql(driver, "users", columns, ["2", "ends\\a\\'b, c"]);
      expect(parse(text, "users", ["id", "value"], driver)).toEqual({
        kind: "row",
        values: new Map([
          ["id", "2"],
          ["value", "ends\\a\\'b, c"],
        ]),
      });
    },
  );

  it.each<DbDriver>(["sqlite", "postgres", "sqlServer", "oracle"])(
    "round-trips %s strings and quoted identifiers",
    (driver) => {
      const columns = [
        { name: "id", type: "INTEGER" },
        { name: 'odd, "name"', type: "TEXT" },
      ];
      const target = driver === "oracle" ? "USERS" : "users";
      const text = sql(driver, target, columns, ["3", "a\\b'c,d"]);
      expect(parse(text, target, ["id", 'odd, "name"'], driver)).toEqual({
        kind: "row",
        values: new Map([
          ["id", "3"],
          ['odd, "name"', "a\\b'c,d"],
        ]),
      });
    },
  );

  it.each<DbDriver>(["sqlite", "mysql", "sqlServer"])("round-trips %s binary literals", (driver) => {
    const columns = [
      { name: "id", type: "INTEGER" },
      { name: "bytes", type: "BLOB" },
    ];
    const text = sql(driver, "users", columns, ["1", "0xCAFE"]);
    expect(parse(text, "users", ["id", "bytes"], driver)).toEqual({
      kind: "row",
      values: new Map([
        ["id", "1"],
        ["bytes", "0xCAFE"],
      ]),
    });
  });

  it("keeps a value with a line break inside its quoted literal", () => {
    const text = sql(
      "postgres",
      "public.users",
      [
        { name: "id", type: "INTEGER" },
        { name: "note", type: "TEXT" },
      ],
      ["4", "line 1\nline 2"],
    );
    expect(parse(text, "public.users", ["id", "note"])).toEqual({
      kind: "row",
      values: new Map([
        ["id", "4"],
        ["note", "line 1\nline 2"],
      ]),
    });
  });

  it.each([
    ["different table", "INSERT INTO public.other (id, name) VALUES (1, 'Ann');", "postgres"],
    ["unknown column", "INSERT INTO public.users (id, nope) VALUES (1, 'Ann');", "postgres"],
    ["duplicate column", "INSERT INTO public.users (id, id) VALUES (1, 1);", "postgres"],
    ["value count mismatch", "INSERT INTO public.users (id, name) VALUES (1);", "postgres"],
    [
      "multiple rows",
      "INSERT INTO public.users (id, name) VALUES (1, 'Ann');\nINSERT INTO public.users (id, name) VALUES (2, 'Bob');",
      "postgres",
    ],
    ["missing semicolon", "INSERT INTO public.users (id, name) VALUES (1, 'Ann')", "postgres"],
    ["trailing text", "INSERT INTO public.users (id, name) VALUES (1, 'Ann'); SELECT 1;", "postgres"],
    ["unterminated string", "INSERT INTO public.users (id, name) VALUES (1, 'Ann);", "postgres"],
    ["malformed backslash escape", "INSERT INTO public.users (id, name) VALUES (1, 'a\\n');", "mysql"],
  ])("rejects %s without producing row values", (_label, text, driver) => {
    expect(parse(text, "public.users", ["id", "name", "note"], driver as DbDriver)).toEqual({ kind: "invalid" });
  });

  it.each([
    "North, East",
    "1\tAnn",
    "team,status\r\nA,Open",
    "INSERT",
    "Insert your name",
    "Insert into the text field",
    "INSERT INTO,North",
    "INSERT INTO\tNorth",
  ])("leaves plain text, CSV and TSV pastes to the normal grid paste (%j)", (text) => {
    expect(parse(text, "public.users", ["id", "name"])).toEqual({ kind: "none" });
  });

  it.each(["INSERT INTO public.users () VALUES ();", "INSERT INTO public.users (id) VALUES ();"])(
    "rejects an empty column or value list (%s)",
    (text) => {
      expect(parse(text, "public.users", ["id", "name"])).toEqual({ kind: "invalid" });
    },
  );
});
