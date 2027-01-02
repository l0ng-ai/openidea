import { describe, expect, it } from "vitest";
import type { DbDriver } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { exportData, selectionWhere, type ExportData, type ExportFormat } from "./export";

const data = (value: string, type = "NUMERIC", driver: DbDriver = "postgres"): ExportData => ({
  columns: [{ name: "value", type }],
  rows: [[value]],
  table: "numbers",
  driver,
});

it("escapes HTML headers and values, keeping NULL as an empty cell", () => {
  const result = { ...data("<img>&", "TEXT"), columns: [{ name: "a&b<c>", type: "TEXT" }], rows: [["<img>&"], [null]] };
  const html = exportData("html", result);
  expect(html).toContain("<th>a&amp;b&lt;c&gt;</th>");
  expect(html).toContain("<td>&lt;img&gt;&amp;</td>");
  expect(html).toContain("<td></td>");
  expect(exportData("html", result, { columnHeader: false, rowHeader: true, transpose: true })).not.toContain(
    "<thead>",
  );
});

const jsonNumber = (value: string) => `[\n  {\n    "value": ${value}\n  }\n]`;

it.each(["ENUM", "enum('001','1')"])("keeps numeric-looking %s labels as text in JSON and SQL", (type) => {
  const codes: ExportData = {
    columns: [{ name: "code", type }],
    rows: [["001"], ["1"]],
    table: "codes",
    driver: "mysql",
  };
  expect(JSON.parse(exportData("json", codes))).toEqual([{ code: "001" }, { code: "1" }]);
  expect(exportData("sql", codes)).toBe(
    "INSERT INTO codes (code) VALUES ('001');\nINSERT INTO codes (code) VALUES ('1');",
  );
});

it("keeps numeric-looking labels of wrapped ClickHouse enums as text (#16123)", () => {
  const wrapped = data("001", "Nullable(Enum8('001' = 1, '002' = 2))", "clickhouse");
  expect(JSON.parse(exportData("json", wrapped))).toEqual([{ value: "001" }]);
  expect(exportData("sql", wrapped)).toBe("INSERT INTO numbers (value) VALUES ('001');");
  expect(JSON.parse(exportData("json", data("42", "Nullable(UInt32)", "clickhouse")))).toEqual([{ value: 42 }]);
});

it("exports PostgreSQL booleans as true and false, and as the stored literals in SQL", () => {
  const flags: ExportData = {
    columns: [{ name: "ok", type: "boolean" }],
    rows: [["t"], ["f"], [null]],
    table: "flags",
    driver: "postgres",
  };
  expect(exportData("csv", flags)).toBe('ok\r\ntrue\r\nfalse\r\n""');
  expect(JSON.parse(exportData("json", flags))).toEqual([{ ok: "true" }, { ok: "false" }, { ok: null }]);
  expect(exportData("onerow", flags)).toBe("'t', 'f', NULL");
  expect(exportData("sql", { ...flags, rows: [["t"]] })).toBe("INSERT INTO flags (ok) VALUES ('t');");
});

it("keeps a backslash before a pipe from splitting a Markdown cell", () => {
  const result: ExportData = {
    ...data(""),
    columns: [
      { name: "a\\|b", type: "TEXT" },
      { name: "other", type: "TEXT" },
    ],
    rows: [
      ["x\\|y", "end"],
      ["a|b", "C:\\temp"],
    ],
  };
  expect(exportData("markdown", result)).toBe(
    ["| a\\\\\\|b | other |", "| --- | --- |", "| x\\\\\\|y | end |", "| a\\|b | C:\\temp |"].join("\n"),
  );
});

it("keeps Markdown headers and cells on one line for CR, LF and CRLF", () => {
  const result: ExportData = {
    driver: "sqlite",
    table: "notes",
    columns: [{ name: "first\rlast", type: "text" }],
    rows: [["one\rtwo"], ["one\ntwo"], ["one\r\ntwo"]],
  };
  expect(exportData("markdown", result)).toBe(
    ["| first last |", "| --- |", "| one two |", "| one two |", "| one two |"].join("\n"),
  );
  expect(exportData("csv", result)).toContain('"one\rtwo"');
});

describe("exact JSON number export", () => {
  it.each([
    ["9007199254740993", "BIGINT", "postgres"],
    ["9223372036854775807", "BIGINT", "postgres"],
    ["-9223372036854775808", "BIGINT", "sqlite"],
    ["18446744073709551615", "BIGINT UNSIGNED", "mysql"],
    ["-9007199254740993", "Int64", "clickhouse"],
    ["12345678901234567890123456789012345678", "NUMBER(38,0)", "snowflake"],
    ["1.0000000000000000002", "DECIMAL(38,19)", "sqlServer"],
    ["-1.0000000000000000002", "NUMERIC(38,19)", "postgres"],
    ["1234567890.12345678901234567890", "DECIMAL(38,20)", "mysql"],
    ["0.0000000000000000001", "NUMERIC", "postgres"],
    ["1e-400", "NUMERIC", "postgres"],
    ["1e-325", "NUMERIC", "postgres"],
    ["1e-9007199254740993", "NUMERIC", "postgres"],
    ["-2e-999999999999999999999", "NUMERIC", "postgres"],
    ["99999999999999999999.99999999999999999999", "NUMERIC", "postgres"],
    ["0.10000000000000000000000000001", "DECIMAL(38,29)", "mysql"],
    ["1.797693134862315708145274237317043567981e308", "DOUBLE", "mysql"],
    ["-2e-400", "NUMERIC", "postgres"],
    ["1.0000000000000000002E+100", "NUMERIC", "postgres"],
  ] as const)("preserves %s (%s, %s) as a JSON number", (value, type, driver) => {
    const json = exportData("json", data(value, type, driver));
    expect(json).toBe(jsonNumber(value));
    expect(typeof JSON.parse(json)[0].value).toBe("number");
  });

  it.each([
    ["+9007199254740993", "9007199254740993"],
    ["09007199254740993", "9007199254740993"],
    ["-09223372036854775807", "-9223372036854775807"],
    [" \t+001.0000000000000000002\n", "1.0000000000000000002"],
    [".0000000000000000001", "0.0000000000000000001"],
    ["-.0000000000000000001", "-0.0000000000000000001"],
    ["0001.", "1"],
    ["+001.25e-003", "1.25e-003"],
    ["1.e-400", "1e-400"],
    ["-000.0000000000000000001", "-0.0000000000000000001"],
    ["+.0000000000000000001E-400", "0.0000000000000000001E-400"],
  ])("normalizes %s to valid JSON without rounding", (value, expected) => {
    const json = exportData("json", data(value));
    expect(json).toBe(jsonNumber(expected));
    expect(typeof JSON.parse(json)[0].value).toBe("number");
  });

  it.each(["0", "-0", "-000.000e99999", "42", "-12.5", "+1", ".5", "1.", "", " \t ", "0x10", "0b10", "0o10"])(
    "keeps ordinary numeric coercion for %s",
    (value) => {
      expect(JSON.parse(exportData("json", data(value)))).toEqual([
        { value: JSON.parse(JSON.stringify(Number(value))) },
      ]);
    },
  );

  it.each(["NaN", "Infinity", "-Infinity", "1e400", "-1e999999999999999999999", "1e", '0,"injected":true', "1\n2"])(
    "keeps non-finite or invalid numeric text %s quoted",
    (value) => {
      expect(JSON.parse(exportData("json", data(value)))).toEqual([{ value }]);
    },
  );

  it.each(["TEXT", "VARCHAR(100)", "jsonb", "BOOLEAN", "POINT", "INTERVAL"])(
    "keeps numeric-looking %s as text",
    (type) => {
      expect(JSON.parse(exportData("json", data("9007199254740993", type)))).toEqual([{ value: "9007199254740993" }]);
    },
  );

  it.each(["", "unknown", "NULL"])("preserves exact numbers inferred from %s types", (type) => {
    expect(exportData("json", data("9007199254740993", type))).toBe(jsonNumber("9007199254740993"));
  });

  it("keeps a mixed unknown column as text", () => {
    const d = { ...data("9007199254740993", "unknown"), rows: [["9007199254740993"], ["text"]] };
    expect(JSON.parse(exportData("json", d))).toEqual([{ value: "9007199254740993" }, { value: "text" }]);
  });

  it("escapes column names and text and keeps NULL and missing cells", () => {
    const d: ExportData = {
      columns: [
        { name: 'a"\n', type: "TEXT" },
        { name: "empty", type: "NUMERIC" },
        { name: "missing", type: "TEXT" },
      ],
      rows: [['中文 \\ \t "quote"\n\u0000', null]],
      table: "numbers",
      driver: "postgres",
    };
    expect(exportData("json", d)).toBe(
      JSON.stringify([{ ['a"\n']: '中文 \\ \t "quote"\n\u0000', empty: null, missing: null }], null, 2),
    );
  });

  it("keeps duplicate columns last-wins, integer key order and literal __proto__ keys", () => {
    const d: ExportData = {
      columns: [
        { name: "2", type: "NUMERIC" },
        { name: "10", type: "TEXT" },
        { name: "1", type: "TEXT" },
        { name: "2", type: "TEXT" },
        { name: "__proto__", type: "TEXT" },
      ],
      rows: [["9007199254740993", "ten", "one", "9007199254740993", "literal"]],
      table: "numbers",
      driver: "postgres",
    };
    const row = Object.fromEntries([
      ["2", "9007199254740993"],
      ["10", "ten"],
      ["1", "one"],
      ["__proto__", "literal"],
    ]);
    const json = exportData("json", d);
    expect(json).toBe(JSON.stringify([row], null, 2));
    expect(Object.hasOwn(JSON.parse(json)[0], "__proto__")).toBe(true);
  });

  it("keeps empty results, zero-column rows and ignored extra cells", () => {
    expect(exportData("json", { ...data("1"), rows: [] })).toBe("[]");
    expect(exportData("json", { ...data("1"), columns: [], rows: [[], []] })).toBe("[\n  {},\n  {}\n]");
    expect(exportData("json", { ...data("1"), rows: [["1", "ignored"]] })).toBe(jsonNumber("1"));
  });

  it("keeps all-NULL inference samples from changing later values to numbers", () => {
    const rows = [...Array.from({ length: 50 }, () => [null]), ["9007199254740993"]];
    const json = exportData("json", { ...data("", "unknown"), rows });
    expect(JSON.parse(json)[50]).toEqual({ value: "9007199254740993" });
  });

  it("keeps numeric inference when later rows include text and NULL", () => {
    const rows = [...Array.from({ length: 50 }, () => ["9007199254740993"]), ["text"], [null]];
    const json = exportData("json", { ...data("", "unknown"), rows });
    expect(json.match(/"value": 9007199254740993/g)).toHaveLength(50);
    expect(JSON.parse(json).slice(50)).toEqual([{ value: "text" }, { value: null }]);
  });

  it("retains the exact numeric value when the last duplicate column is numeric", () => {
    const d: ExportData = {
      ...data(""),
      columns: [
        { name: "value", type: "TEXT" },
        { name: "value", type: "BIGINT" },
      ],
      rows: [["discarded", "9223372036854775807"]],
    };
    expect(exportData("json", d)).toBe(jsonNumber("9223372036854775807"));
  });

  it("agrees with independent integer arithmetic over 250 decimal scales and exponents", () => {
    let seed = 0x20261113;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const exponents = [-450, -400, -40, -1, 0, 1, 40, 200];
    for (let i = 0; i < 250; i++) {
      const absolute = 10n ** 36n + BigInt(random()) * 10n ** 27n + BigInt(random());
      const coefficient = i % 2 ? absolute : -absolute;
      const scale = (random() >>> 16) % 45;
      const exponent = exponents[(random() >>> 16) % exponents.length]!;
      const digits = absolute.toString().padStart(scale + 1, "0");
      const mantissa = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
      const sign = coefficient < 0n ? "-" : i % 3 ? "" : "+";
      const input = `\t${sign}${i % 5 ? "" : "00"}${mantissa}E${exponent >= 0 ? "+" : ""}${exponent} `;
      const json = exportData("json", data(input));
      expect(typeof JSON.parse(json)[0].value, input).toBe("number");
      const token = /"value": ([^\n]+)\n/.exec(json)![1]!;
      const [whole, exp = "0"] = token.toLowerCase().split("e");
      const point = whole!.indexOf(".");
      const actual = BigInt(whole!.replace(".", ""));
      const power = Number(exp) - (point < 0 ? 0 : whole!.length - point - 1);
      const expectedPower = exponent - scale;
      const common = Math.min(power, expectedPower);
      expect(actual * 10n ** BigInt(power - common), input).toBe(coefficient * 10n ** BigInt(expectedPower - common));
    }
  });

  it("writes long numbers without losing trailing digits or expanding exponents", () => {
    const value = `1.${"0".repeat(20_000)}1e-400`;
    expect(exportData("json", data(value))).toBe(jsonNumber(value));
  });
});

it.each<ExportFormat>(["csv", "tsv", "sql", "markdown", "onerow"])("%s retains exact numeric digits", (format) => {
  const value = "9223372036854775807";
  expect(exportData(format, data(value))).toContain(value);
});

describe("SQL statements of rows (#6143)", () => {
  const rows: ExportData = {
    columns: [
      { name: "id", type: "INTEGER", primaryKey: true },
      { name: "name", type: "TEXT" },
      { name: "note", type: "TEXT" },
    ],
    rows: [
      ["2", "O'Hara", null],
      ["1", "Ann", "x"],
    ],
    table: "people",
    driver: "postgres",
  };

  it("matches keyless updates on original values including NULL", () => {
    const data: ExportData = {
      columns: [
        { name: "name", type: "text" },
        { name: "note", type: "text" },
      ],
      rows: [["New", "edited"]],
      originalRows: [["Old", null]],
      table: "people",
      driver: "postgres",
    };
    expect(exportData("sqlUpdates", data)).toContain(
      "UPDATE people SET name = 'New', note = 'edited' WHERE name = 'Old' AND note IS NULL;",
    );
    expect(exportData("sqlDeletes", data)).toContain("DELETE FROM people WHERE name = 'Old' AND note IS NULL;");
  });

  it("writes one statement per row, in order, matching rows by the primary key", () => {
    expect(exportData("sql", rows)).toBe(
      [
        `INSERT INTO people (id, name, note) VALUES (2, 'O''Hara', NULL);`,
        `INSERT INTO people (id, name, note) VALUES (1, 'Ann', 'x');`,
      ].join("\n"),
    );
    expect(exportData("sqlUpdates", rows)).toBe(
      [
        `UPDATE people SET name = 'O''Hara', note = NULL WHERE id = 2;`,
        `UPDATE people SET name = 'Ann', note = 'x' WHERE id = 1;`,
      ].join("\n"),
    );
    expect(exportData("sqlDeletes", rows)).toBe(
      [`DELETE FROM people WHERE id = 2;`, `DELETE FROM people WHERE id = 1;`].join("\n"),
    );
    expect(exportData("where", rows)).toBe(`WHERE (id = 2) OR (id = 1)`);
    expect(exportData("where", { ...rows, rows: rows.rows.slice(1) })).toBe(`WHERE id = 1`);
  });

  it("writes a selected column as IN and a single value as equality", () => {
    expect(selectionWhere(rows, [0, 1], [0])).toBe(`WHERE id IN (2, 1)`);
    expect(selectionWhere(rows, [0], [1])).toBe(`WHERE name = 'O''Hara'`);
    expect(selectionWhere(rows, [0, 1], [1])).toBe(`WHERE name IN ('O''Hara', 'Ann')`);
    expect(selectionWhere(rows, [0], [1, 2])).toBe(`WHERE name = 'O''Hara' AND note IS NULL`);
  });

  it("matches on every column, saying so, when no key is known, and writes IS NULL for a null", () => {
    const keyless = { ...rows, columns: rows.columns.map((c) => ({ ...c, primaryKey: false })), rows: [rows.rows[0]!] };
    expect(exportData("sqlDeletes", keyless)).toBe(
      `-- No primary key is known: rows are matched on every column.\n` +
        `DELETE FROM people WHERE id = 2 AND name = 'O''Hara' AND note IS NULL;`,
    );
    // A null key value too.
    const nullKey = { ...rows, rows: [[null, "x", "y"]] };
    expect(exportData("sqlDeletes", nullKey)).toBe(`DELETE FROM people WHERE id IS NULL;`);
  });

  it("escapes backslashes for drivers that read them, as SQL Inserts did", () => {
    const d: ExportData = {
      columns: [{ name: "p", type: "String" }],
      rows: [["a\\b'"]],
      table: "t",
      driver: "clickhouse",
    };
    expect(exportData("sql", d)).toBe(`INSERT INTO t (p) VALUES ('a\\\\b''');`);
  });

  const values = (driver: DbDriver, type: string, cells: Array<string | null>) =>
    exportData("sql", {
      columns: cells.map((_, i) => ({ name: `c${i}`, type })),
      rows: [cells],
      table: "t",
      driver,
    }).replace(/^INSERT INTO .* VALUES /, "");

  it.each([
    ["mysql", String.raw`('ends\\', 'a\\''b')`],
    ["clickhouse", String.raw`('ends\\', 'a\\''b')`],
    ["snowflake", String.raw`('ends\\', 'a\\''b')`],
    ["postgres", String.raw`('ends\', 'a\''b')`],
    ["sqlite", String.raw`('ends\', 'a\''b')`],
    ["sqlServer", String.raw`('ends\', 'a\''b')`],
    ["oracle", String.raw`('ends\', 'a\''b')`],
  ] as const)("escapes a %s backslash", (driver, expected) => {
    const cells = ["ends\\", "a\\'b"];
    expect(values(driver, "TEXT", cells)).toBe(`${expected};`);
    expect(exportData("onerow", { columns: [{ name: "c", type: "TEXT" }], rows: [cells], table: "t", driver })).toBe(
      expected.slice(1, -1),
    );
  });

  it("exports non-ASCII text as Unicode literals for sqlServer", () => {
    expect(values("sqlServer", "nvarchar", ["用户", "O'林", "ascii", null])).toBe(
      "(N'用户', N'O''林', 'ascii', NULL);",
    );
  });

  it("quotes what is not a decimal number in a numeric column", () => {
    expect(values("sqlite", "INTEGER", ["", " ", "0x10", "0b1", "1e999", "NaN", "abc"])).toBe(
      "('', ' ', '0x10', '0b1', '1e999', 'NaN', 'abc');",
    );
    expect(values("sqlite", "NUMERIC", ["0", "-1.50", "+2", ".5", "1.", "1e-400", "9007199254740993"])).toBe(
      "(0, -1.50, +2, .5, 1., 1e-400, 9007199254740993);",
    );
  });

  it.each([
    ["sqlite", "BLOB", "(X'CAFE', X'', NULL);"],
    ["mysql", "varbinary(16)", "(X'CAFE', X'', NULL);"],
    ["mysql", "longblob", "(X'CAFE', X'', NULL);"],
    ["sqlServer", "varbinary(max)", "(0xCAFE, 0x, NULL);"],
    ["sqlServer", "BigVarBin", "(0xCAFE, 0x, NULL);"],
  ] as const)("writes the bytes a %s %s cell shows as hex", (driver, type, expected) => {
    expect(values(driver, type, ["0xCAFE", "0x", null])).toBe(expected);
  });

  it("keeps hex-looking text and other text in binary columns quoted", () => {
    expect(values("mysql", "varchar(16)", ["0xCAFE"])).toBe("('0xCAFE');");
    expect(values("sqlite", "BLOB", ["0xCAF", "plain"])).toBe("('0xCAF', 'plain');");
    expect(values("postgres", "bytea", [String.raw`\xcafe`])).toBe(String.raw`('\xcafe');`);
  });

  it("joins a SQLite value holding a NUL with char(0), in both INSERT extractors", () => {
    expect(values("sqlite", "TEXT", ["a\u0000b", "a'b\u0000c", "\u0000", ""])).toBe(
      `('a' || char(0) || 'b', 'a''b' || char(0) || 'c', '' || char(0) || '', '');`,
    );
    expect(
      exportData("sqlMultirow", {
        columns: [{ name: "value", type: "TEXT" }],
        rows: [["a\u0000b"]],
        table: "t",
        driver: "sqlite",
      }),
    ).toBe("INSERT INTO t (value)\nVALUES  ('a' || char(0) || 'b');");
  });

  it("writes a SQLite value without a NUL as it is", () => {
    expect(values("sqlite", "TEXT", ["a\u0001b"])).toBe("('a\u0001b');");
  });

  it("sets the key columns in updates of a table that has no others", () => {
    const keys = { ...rows, columns: rows.columns.map((c) => ({ ...c, primaryKey: true })), rows: [["1", "a", "b"]] };
    expect(exportData("sqlUpdates", keys)).toBe(
      "UPDATE people SET id = 1, name = 'a', note = 'b' WHERE id = 1 AND name = 'a' AND note = 'b';",
    );
  });
});

describe("columns the database fills", () => {
  const orders: ExportData = {
    columns: [
      { name: "id", type: "INTEGER", primaryKey: true, generation: "generated" },
      { name: "state", type: "TEXT" },
      { name: "total", type: "NUMERIC", generation: "computed" },
    ],
    rows: [
      ["1", "new", "19.90"],
      ["2", "paid", "5"],
    ],
    table: "orders",
    target: "public.orders",
    driver: "postgres",
  };
  const only = (...names: string[]): ExportData => {
    const cols = orders.columns.flatMap((c, i) => (names.includes(c.name) ? [i] : []));
    return {
      ...orders,
      columns: cols.map((i) => orders.columns[i]!),
      rows: orders.rows.map((r) => cols.map((i) => r[i]!)),
    };
  };

  it.each([
    [
      [],
      "INSERT INTO public.orders (id, state, total) VALUES (1, 'new', 19.90);\nINSERT INTO public.orders (id, state, total) VALUES (2, 'paid', 5);",
      "INSERT INTO public.orders (id, state, total)\nVALUES  (1, 'new', 19.90),\n        (2, 'paid', 5);",
      "UPDATE public.orders SET state = 'new', total = 19.90 WHERE id = 1;\nUPDATE public.orders SET state = 'paid', total = 5 WHERE id = 2;",
    ],
    [
      ["computed"],
      "INSERT INTO public.orders (id, state) VALUES (1, 'new');\nINSERT INTO public.orders (id, state) VALUES (2, 'paid');",
      "INSERT INTO public.orders (id, state)\nVALUES  (1, 'new'),\n        (2, 'paid');",
      "UPDATE public.orders SET state = 'new' WHERE id = 1;\nUPDATE public.orders SET state = 'paid' WHERE id = 2;",
    ],
    [
      ["generated"],
      "INSERT INTO public.orders (state, total) VALUES ('new', 19.90);\nINSERT INTO public.orders (state, total) VALUES ('paid', 5);",
      "INSERT INTO public.orders (state, total)\nVALUES  ('new', 19.90),\n        ('paid', 5);",
      "UPDATE public.orders SET state = 'new', total = 19.90 WHERE id = 1;\nUPDATE public.orders SET state = 'paid', total = 5 WHERE id = 2;",
    ],
    [
      ["computed", "generated"],
      "INSERT INTO public.orders (state) VALUES ('new');\nINSERT INTO public.orders (state) VALUES ('paid');",
      "INSERT INTO public.orders (state)\nVALUES  ('new'),\n        ('paid');",
      "UPDATE public.orders SET state = 'new' WHERE id = 1;\nUPDATE public.orders SET state = 'paid' WHERE id = 2;",
    ],
  ] as const)("leaves out %j", (skipped, inserts, multirow, updates) => {
    expect(exportData("sql", orders, undefined, skipped)).toBe(inserts);
    expect(exportData("sqlMultirow", orders, undefined, skipped)).toBe(multirow);
    expect(exportData("sqlUpdates", orders, undefined, skipped)).toBe(updates);
  });

  it("follows the settings: computed columns are left out and generated ones kept unless changed", () => {
    const insert = () => exportData("sql", { ...orders, rows: [["1", "new", "19.90"]] });
    expect(insert()).toBe("INSERT INTO public.orders (id, state) VALUES (1, 'new');");
    useProject.setState({ settings: { database: { skipComputedColumns: false, skipGeneratedColumns: true } } });
    try {
      expect(insert()).toBe("INSERT INTO public.orders (state, total) VALUES ('new', 19.90);");
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("keeps every column in a WHERE, a DELETE and the formats that are not SQL", () => {
    const all = ["computed", "generated"] as const;
    const keyless = { ...only("state", "total"), rows: [["new", "19.90"]] };
    const where = "-- No primary key is known: rows are matched on every column.\n";
    expect(exportData("where", orders, undefined, all)).toBe("WHERE (id = 1) OR (id = 2)");
    expect(exportData("where", keyless, undefined, all)).toBe(`${where}WHERE state = 'new' AND total = 19.90`);
    expect(exportData("sqlDeletes", keyless, undefined, all)).toBe(
      `${where}DELETE FROM public.orders WHERE state = 'new' AND total = 19.90;`,
    );
    expect(exportData("sqlUpdates", keyless, undefined, all)).toBe(
      `${where}UPDATE public.orders SET state = 'new' WHERE state = 'new' AND total = 19.90;`,
    );
    expect(exportData("csv", orders, undefined, all)).toBe("id,state,total\r\n1,new,19.90\r\n2,paid,5");
  });

  it.each([
    ["sql", ["total"], "No column is left to write. Skipped by: Skip Computed Columns.", ""],
    [
      "sqlMultirow",
      ["id", "total"],
      "No column is left to write. Skipped by: Skip Computed Columns, Skip Generated Columns.",
      ";",
    ],
    // The key is not among the columns an UPDATE sets, so only one switch left a column out.
    ["sqlUpdates", ["id", "total"], "No column is left to write. Skipped by: Skip Computed Columns.", ""],
  ] as const)("refuses rows of %s with no column left to write in %j", (format, names, refusal, withoutRows) => {
    const data = only(...names);
    const skipped = ["computed", "generated"] as const;
    expect(() => exportData(format, data, undefined, skipped)).toThrow(new Error(refusal));
    expect(exportData(format, { ...data, rows: [] }, undefined, skipped)).toBe(withoutRows);
  });

  it("skips nothing in a result that does not know how its columns are filled", () => {
    const unknown = {
      ...orders,
      columns: orders.columns.map(({ name, type }) => ({ name, type })),
      rows: [["1", "new", "5"]],
    };
    expect(exportData("sql", unknown, undefined, ["computed", "generated"])).toBe(
      "INSERT INTO public.orders (id, state, total) VALUES (1, 'new', 5);",
    );
  });
});

/**
 * Expected texts are worked out from IDEA's bundled extractor scripts and its predefined delimited formats,
 * but for the line break that Python-DataFrame escapes here.
 */
describe("IDEA's extractors", () => {
  const orders: ExportData = {
    columns: [
      { name: "id", type: "integer", primaryKey: true },
      { name: "note", type: "text" },
      { name: "total", type: "numeric(10,2)" },
      { name: "paid", type: "boolean" },
    ],
    rows: [
      ["1", null, "19.90", "t"],
      ["2", "it's new", "5", "f"],
      ["3", 'C:\\new "hi"', "0.50", "t"],
      ["4", "a|b;c", "100", "f"],
      ["5", "line one\nline two", "7.25", null],
      ["6", "Größe 東京", "12", "f"],
      ["7", "", null, "t"],
    ],
    table: "orders",
    target: "public.orders",
    driver: "postgres",
  };

  it("writes Pretty", () => {
    expect(exportData("pretty", orders)).toBe(
      [
        "+--+-----------+-----+-----+",
        "|id|note       |total|paid |",
        "+--+-----------+-----+-----+",
        "|1 |null       |19.90|true |",
        "|2 |it's new   |5    |false|",
        '|3 |C:\\new "hi"|0.50 |true |',
        "|4 |a|b;c      |100  |false|",
        "|5 |line one   |7.25 |null |",
        "|  |line two   |     |     |",
        "|6 |Größe 東京   |12   |false|",
        "|7 |           |null |true |",
        "+--+-----------+-----+-----+",
        "",
      ].join("\n"),
    );
  });

  const transposed = { columnHeader: true, rowHeader: false, transpose: true };
  const three = { ...orders, rows: orders.rows.slice(3, 6) };

  it("writes Pretty transposed, a record per column", () => {
    expect(exportData("pretty", three, transposed)).toBe(
      [
        "+-----+-----------------------+",
        "|id   |4    |5       |6       |",
        "+-----+-----------------------+",
        "|note |a|b;c|line one|Größe 東京|",
        "|     |     |line two|        |",
        "+-----+-----------------------+",
        "|total|100  |7.25    |12      |",
        "+-----+-----------------------+",
        "|paid |false|null    |false   |",
        "+-----+-----------------------+",
        "",
      ].join("\n"),
    );
  });

  it("writes Pretty of no rows, and no spaces or empty last lines around a value's line breaks", () => {
    expect(exportData("pretty", { ...orders, rows: [] })).toBe(
      ["+--+----+-----+----+", "|id|note|total|paid|", "+--+----+-----+----+", ""].join("\n"),
    );
    const note = { ...data("first  \r\n\n  second \n", "TEXT"), columns: [{ name: "note", type: "TEXT" }] };
    expect(exportData("pretty", note)).toBe(
      ["+------+", "|note  |", "+------+", "|first |", "|second|", "+------+", ""].join("\n"),
    );
  });

  it("writes Python-DataFrame", () => {
    expect(exportData("python", orders)).toBe(
      [
        "import pandas as pd",
        "",
        "data = {'id': [1, 2, 3, 4, 5, 6, 7], " +
          "'note': [None, 'it\\'s new', 'C:\\\\new \"hi\"', 'a|b;c', 'line one\\nline two', 'Größe 東京', ''], " +
          "'total': [19.90, 5, 0.50, 100, 7.25, 12, None], " +
          "'paid': [True, False, True, False, None, False, True]}",
        "df = pd.DataFrame(data)",
        "",
      ].join("\n"),
    );
  });

  it("quotes a number Python cannot read, in columns with and without a type", () => {
    const codes: ExportData = {
      columns: [
        { name: "zip", type: "" },
        { name: "code", type: "int(5) unsigned zerofill" },
      ],
      rows: [
        ["02134", "00042"],
        ["0", "0"],
        ["0.5", "12345"],
        ["-12", null],
        ["1e5", "00000"],
      ],
      table: "customers",
      driver: "mysql",
    };
    expect(exportData("python", codes)).toBe(
      "import pandas as pd\n\n" +
        "data = {'zip': ['02134', 0, 0.5, -12, 1e5], 'code': ['00042', 0, 12345, None, '00000']}\n" +
        "df = pd.DataFrame(data)\n",
    );
  });

  it("writes SQL-Insert-Multirow", () => {
    expect(exportData("sqlMultirow", orders)).toBe(
      [
        "INSERT INTO public.orders (id, note, total, paid)",
        "VALUES  (1, NULL, 19.90, true),",
        "        (2, 'it''s new', 5, false),",
        "        (3, 'C:\\new \"hi\"', 0.50, true),",
        "        (4, 'a|b;c', 100, false),",
        "        (5, 'line one",
        "line two', 7.25, NULL),",
        "        (6, 'Größe 東京', 12, false),",
        "        (7, '', NULL, true);",
      ].join("\n"),
    );
    expect(exportData("sqlMultirow", { ...orders, rows: [] })).toBe(";");
  });

  it("writes XML", () => {
    const row = (id: string, note: string, total: string, paid: string) => [
      "<row>",
      `  <id>${id}</id>`,
      `  <note>${note}</note>`,
      `  <total>${total}</total>`,
      `  <paid>${paid}</paid>`,
      "</row>",
    ];
    expect(exportData("xml", orders)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<data>",
        ...row("1", "null", "19.90", "true"),
        ...row("2", "it&#39;s new", "5", "false"),
        ...row("3", "C:\\new &quot;hi&quot;", "0.50", "true"),
        ...row("4", "a|b;c", "100", "false"),
        ...row("5", "line one\nline two", "7.25", "null"),
        ...row("6", "Größe 東京", "12", "false"),
        ...row("7", "", "null", "true"),
        "</data>",
        "",
      ].join("\n"),
    );
  });

  it("writes XML transposed, an element per column", () => {
    const column = (tag: string, ...values: string[]) => [
      `<${tag}>`,
      ...values.map((value, i) => `  <row${i + 1}>${value}</row${i + 1}>`),
      `</${tag}>`,
    ];
    expect(exportData("xml", three, transposed)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<data>",
        ...column("id", "4", "5", "6"),
        ...column("note", "a|b;c", "line one\nline two", "Größe 東京"),
        ...column("total", "100", "7.25", "12"),
        ...column("paid", "false", "null", "false"),
        "</data>",
        "",
      ].join("\n"),
    );
  });

  it("writes Pipe-separated, with no header unless asked for", () => {
    const records = [
      "1||19.90|true",
      "2|it's new|5|false",
      '3|"C:\\new ""hi"""|0.50|true',
      '4|"a|b;c"|100|false',
      '5|"line one',
      'line two"|7.25|',
      "6|Größe 東京|12|false",
      '7|""||true',
      "",
    ].join("\n");
    expect(exportData("pipe", orders)).toBe(records);
    expect(exportData("pipe", orders, { columnHeader: true, rowHeader: false, transpose: false })).toBe(
      `id|note|total|paid\n${records}`,
    );
  });

  it("writes Semicolon-separated", () => {
    expect(exportData("semicolon", orders)).toBe(
      [
        "1;;19.90;true",
        "2;it's new;5;false",
        '3;"C:\\new ""hi""";0.50;true',
        '4;"a|b;c";100;false',
        '5;"line one',
        'line two";7.25;',
        "6;Größe 東京;12;false",
        '7;"";;true',
        "",
      ].join("\n"),
    );
  });

  it("makes XML tags of column names and keeps values that are XML already", () => {
    const d = {
      ...data("<a>1</a>", "TEXT"),
      columns: [{ name: "2nd price (€)", type: "TEXT" }],
      rows: [["<a>1</a>"], ["<&>"]],
    };
    expect(exportData("xml", d)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<data>",
        "<row>",
        "  <_2nd_price____><a>1</a></_2nd_price____>",
        "</row>",
        "<row>",
        "  <_2nd_price____>&lt;&amp;&gt;</_2nd_price____>",
        "</row>",
        "</data>",
        "",
      ].join("\n"),
    );
  });

  it("marks SQL Server texts as Unicode and keeps its bits texts", () => {
    const d: ExportData = {
      columns: [
        { name: "name", type: "varchar(20)" },
        { name: "paid", type: "bit" },
      ],
      rows: [["O'Hara", "true"]],
      table: "customers",
      driver: "sqlServer",
    };
    expect(exportData("sqlMultirow", d)).toBe("INSERT INTO customers (name, paid)\nVALUES  (N'O''Hara', 'true');");
  });
});

describe("every column and record of a result is written", () => {
  /** A join's result: two columns with the given names. */
  const joined = (first: string, second: string, driver: DbDriver = "sqlite"): ExportData => ({
    columns: [
      { name: first, type: "TEXT" },
      { name: second, type: "TEXT" },
    ],
    rows: [["left", "right"]],
    table: "customers",
    driver,
  });
  const texts = (...cells: string[]): ExportData => ({ ...data("", "TEXT"), rows: cells.map((cell) => [cell]) });

  it.each(["sql", "sqlMultirow"] as const)("%s refuses two columns that are one to the database", (format) => {
    const reason = (name: string) =>
      `More than one column is named '${name}', and an INSERT sets a column only once. ` +
      "Rename them in the query with AS.";
    expect(() => exportData(format, joined("name", "name"))).toThrow(reason("name"));
    expect(() => exportData(format, joined("name", "Name"))).toThrow(reason("Name"));
  });

  it("writes an INSERT for names PostgreSQL tells apart by case", () => {
    const cased = joined("name", "Name", "postgres");
    expect(exportData("sql", cased)).toBe(`INSERT INTO customers (name, "Name") VALUES ('left', 'right');`);
    expect(exportData("sqlMultirow", cased)).toBe(`INSERT INTO customers (name, "Name")\nVALUES  ('left', 'right');`);
  });

  it("writes an INSERT for names SQLite tells apart, as it folds only ASCII letters", () => {
    const umlauts = joined("Ä", "ä");
    expect(exportData("sql", umlauts)).toBe(`INSERT INTO customers ("Ä", "ä") VALUES ('left', 'right');`);
    expect(exportData("sqlMultirow", umlauts)).toBe(`INSERT INTO customers ("Ä", "ä")\nVALUES  ('left', 'right');`);
  });

  it("writes Python-DataFrame as rows when a column name repeats", () => {
    expect(exportData("python", joined("name", "name"))).toBe(
      [
        "import pandas as pd",
        "",
        "data = [['left', 'right']]",
        "df = pd.DataFrame(data, columns=['name', 'name'])",
        "",
      ].join("\n"),
    );
  });

  it("escapes line breaks in Python-DataFrame", () => {
    const d = { ...texts("one\ntwo", "one\r\ntwo"), columns: [{ name: "first\nlast", type: "TEXT" }] };
    expect(exportData("python", d)).toBe(
      [
        "import pandas as pd",
        "",
        "data = {'first\\nlast': ['one\\ntwo', 'one\\r\\ntwo']}",
        "df = pd.DataFrame(data)",
        "",
      ].join("\n"),
    );
  });

  it("escapes a NUL character in Python-DataFrame, as Python reads no source file with one", () => {
    const d = { ...texts("a\u0000b", "C:\\\u0000"), columns: [{ name: "x\u0000y", type: "TEXT" }] };
    expect(exportData("python", d)).toBe(
      ["import pandas as pd", "", "data = {'x\\x00y': ['a\\x00b', 'C:\\\\\\x00']}", "df = pd.DataFrame(data)", ""].join(
        "\n",
      ),
    );
  });

  it("keeps carriage returns and every other character XML allows", () => {
    const cells = ["a\rb", "a\r\nb", "\t\n \uD7FF\uE000\uFFFD\u{10000}\u{10FFFF}"];
    const doc = new DOMParser().parseFromString(exportData("xml", texts(...cells)), "application/xml");
    expect([...doc.querySelectorAll("row > value")].map((cell) => cell.textContent)).toEqual(cells);
  });

  it.each([
    ["a\u0001b", "U+0001"],
    ["<b>a\u000Bb</b>", "U+000B"],
    ["a\uFFFEb", "U+FFFE"],
    ["a\uD800b", "U+D800"],
  ])("refuses XML for %j and names the cell", (cell, code) => {
    const d = texts("one", "two", cell);
    const reason = `Row 3, column 'value' holds a character that XML cannot contain (${code}).`;
    expect(() => exportData("xml", d)).toThrow(reason);
    expect(() => exportData("xml", d, { columnHeader: true, rowHeader: false, transpose: true })).toThrow(reason);
  });

  it("escapes an XML value that would add a record or break the document", () => {
    const rowsOf = (...cells: string[]) => {
      const doc = new DOMParser().parseFromString(exportData("xml", texts(...cells)), "application/xml");
      return [...doc.querySelectorAll("data > row")].map((row) => row.firstElementChild!.innerHTML);
    };
    expect(rowsOf("</value></row><row><value/> <value>")).toEqual([
      "&lt;/value&gt;&lt;/row&gt;&lt;row&gt;&lt;value/&gt; &lt;value&gt;",
    ]);
    expect(rowsOf("<a></b>", "<b>x</b>")).toEqual(["&lt;a&gt;&lt;/b&gt;", "<b>x</b>"]);
  });

  it("gives a Pretty value that is only a line break a line of its own", () => {
    const breaks = texts("a", "\n", "b");
    expect(exportData("pretty", breaks)).toBe(
      ["+-----+", "|value|", "+-----+", "|a    |", "|     |", "|b    |", "+-----+", ""].join("\n"),
    );
    // Transposed, the record is a column's name and its values.
    const unnamed = { ...texts("\n"), columns: [{ name: "\n", type: "TEXT" }] };
    expect(exportData("pretty", unnamed, { columnHeader: true, rowHeader: false, transpose: true })).toBe(
      ["+++", "|||", "+++", ""].join("\n"),
    );
  });
});
