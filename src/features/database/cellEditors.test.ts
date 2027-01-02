import { describe, expect, it } from "vitest";
import {
  booleanLiterals,
  defaultLiteralOf,
  displayedCell,
  enumValuesOfType,
  isBooleanType,
  NULL_INPUT,
  writtenCell,
} from "./cellEditors";

describe("boolean cell editing", () => {
  it("detects the column types that edit as a boolean", () => {
    for (const type of ["boolean", "BOOLEAN", "bool", "tinyint(1)", "TINYINT(1)", "bit", "Bit"])
      expect(isBooleanType(type), type).toBe(true);
    for (const type of ["tinyint", "tinyint(4)", "int", "text", "bit varying", ""])
      expect(isBooleanType(type), type).toBe(false);
  });

  it("does not treat PostgreSQL and MySQL bit strings as booleans", () => {
    expect(isBooleanType("bit", "postgres")).toBe(false);
    expect(isBooleanType("bit", "mysql")).toBe(false);
    expect(isBooleanType("bit", "sqlServer")).toBe(true);
  });

  it("writes the literals the driver renders booleans with", () => {
    expect(booleanLiterals("postgres")).toEqual({ t: "t", f: "f" });
    expect(booleanLiterals("mysql")).toEqual({ t: "1", f: "0" });
    expect(booleanLiterals("sqlite")).toEqual({ t: "1", f: "0" });
    expect(booleanLiterals("sqlServer")).toEqual({ t: "true", f: "false" });
    expect(booleanLiterals("oracle")).toEqual({ t: "true", f: "false" });
    expect(booleanLiterals("snowflake")).toEqual({ t: "true", f: "false" });
    expect(isBooleanType("BOOLEAN", "snowflake")).toBe(true);
    expect(booleanLiterals(undefined)).toEqual({ t: "true", f: "false" });
  });

  it("shows PostgreSQL's t and f as true and false, and writes them back as t and f", () => {
    expect(["t", "f", null, "x"].map((v) => displayedCell(v, "boolean", "postgres"))).toEqual([
      "true",
      "false",
      null,
      "x",
    ]);
    expect(displayedCell("t", "BOOL", "postgres")).toBe("true"); // the type name of a query result
    expect(displayedCell("t", "text", "postgres")).toBe("t");
    expect(displayedCell("1", "tinyint(1)", "mysql")).toBe("1");
    expect(displayedCell("t", "boolean", "sqlite")).toBe("t");
    const typed = ["true", "false", null, "x", "TRUE", "False", "T", "0"];
    expect(typed.map((v) => writtenCell(v, "boolean", "postgres"))).toEqual(["t", "f", null, "x", "t", "f", "t", "f"]);
    expect(writtenCell("true", "text", "postgres")).toBe("true");
    expect(writtenCell("true", "boolean", "sqlite")).toBe("true");
  });

  it("shows a PostgreSQL timestamp with its whole fraction and offset, and writes it back as PostgreSQL sends it", () => {
    const zoned = [
      ["2026-12-30 16:16:42.05828+00", "2026-12-30 16:16:42.058280 +00:00"],
      ["2026-12-30 16:16:42+05:30", "2026-12-30 16:16:42.000000 +05:30"],
      ["0044-03-15 12:00:00+00 BC", "0044-03-15 12:00:00.000000 +00:00 BC"],
      ["1900-01-01 00:00:00+00:19:32", "1900-01-01 00:00:00.000000 +00:19:32"],
      ["infinity", "infinity"],
      [null, null],
    ] as const;
    expect(zoned.map(([sent]) => displayedCell(sent, "timestamp with time zone", "postgres"))).toEqual(
      zoned.map(([, shown]) => shown),
    );
    expect(zoned.map(([, shown]) => writtenCell(shown, "timestamp with time zone", "postgres"))).toEqual(
      zoned.map(([sent]) => sent),
    );
    expect(displayedCell("2026-12-30 16:16:42", "TIMESTAMP", "postgres")).toBe("2026-12-30 16:16:42.000000"); // the type name of a query result
    expect(displayedCell("2026-12-30 16:16:42+00", "text", "postgres")).toBe("2026-12-30 16:16:42+00");
    expect(displayedCell("2026-12-30 16:16:42", "timestamp", "mysql")).toBe("2026-12-30 16:16:42");
    expect(displayedCell("2026-12-30 16:16:42+00", "TIMESTAMPTZ", "postgres")).toBe(
      "2026-12-30 16:16:42.000000 +00:00",
    );
    for (const typed of ["tomorrow", "2026-12-30 16:16:42 -0530"])
      expect(writtenCell(typed, "timestamp with time zone", "postgres")).toBe(typed);
    expect(writtenCell("2026-12-30 16:16:42.500 +00:00", "text", "postgres")).toBe("2026-12-30 16:16:42.500 +00:00");
  });

  it("keeps the select editor's NULL option value off the cell alphabet", () => {
    expect(NULL_INPUT).not.toBe("");
    expect(NULL_INPUT.startsWith("\u0000")).toBe(true);
  });
});

describe("enum cell editing", () => {
  it("lists a MySQL ENUM type's values in definition order", () => {
    expect(enumValuesOfType("enum('a','b','c')")).toEqual(["a", "b", "c"]);
    expect(enumValuesOfType("ENUM( 'x' , 'y' )")).toEqual(["x", "y"]);
    expect(enumValuesOfType("enum('it''s','say \"hi\"','a,b')")).toEqual(["it's", 'say "hi"', "a,b"]);
    expect(enumValuesOfType("enum('')")).toEqual([""]);
    expect(enumValuesOfType(String.raw`enum('it\'s','a\\b','line\nbreak')`)).toEqual(["it's", "a\\b", "line\nbreak"]);
  });

  it("rejects types that don't carry a value list", () => {
    for (const type of [
      "varchar(10)",
      "ENUM",
      "mood",
      "USER-DEFINED",
      "enum()",
      "enum('a',)",
      "enum(a)",
      "enum('a'",
      "enum('a','b",
    ])
      expect(enumValuesOfType(type), type).toBeNull();
  });
});

describe("Set DEFAULT", () => {
  it("uses plain string and number defaults as the cell's literal", () => {
    expect(defaultLiteralOf("'active'")).toBe("active");
    expect(defaultLiteralOf("'active'::character varying")).toBe("active");
    expect(defaultLiteralOf("''::text")).toBe("");
    expect(defaultLiteralOf("'it''s'")).toBe("it's");
    expect(defaultLiteralOf(String.raw`'C:\\it''s'`, "mysql")).toBe(String.raw`C:\it's`);
    expect(defaultLiteralOf(String.raw`'C:\\it''s'`, "postgres")).toBe(String.raw`C:\\it's`);
    expect(defaultLiteralOf("42")).toBe("42");
    expect(defaultLiteralOf("((1))")).toBe("1");
    expect(defaultLiteralOf("('ready')")).toBe("ready");
    expect(defaultLiteralOf("-1.5")).toBe("-1.5");
    expect(defaultLiteralOf("+7")).toBe("+7");
    expect(defaultLiteralOf("true")).toBe("true");
    expect(defaultLiteralOf("FALSE")).toBe("false");
  });

  it("rejects expression defaults the grid's pending edits cannot send", () => {
    for (const d of [
      "now()",
      "nextval('ids'::regclass)",
      "CURRENT_TIMESTAMP",
      "b'0'",
      "'a' || 'b'",
      "'a'::text || 'b'",
      "'a'::text; SELECT 1",
      "",
      "  ",
    ])
      expect(defaultLiteralOf(d), d).toBeNull();
  });
});
