import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CsvFormat_Serialize as CsvFormat } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { moved } from "@/features/settings/pages/ScopesBody";
import { BUILT_IN_CSV, csvFormatProblem, newCsvFormat, shownSeparator, typedSeparator } from "./csvFormats";
import { exportMenu, extractorGroups, useExtractor } from "./DataView";
import { exportData, exportFormats, ownFormatText, type ExportData } from "./export";

const own = (values: Partial<CsvFormat> = {}): CsvFormat => ({
  id: "f1",
  name: "Orders",
  valueSeparator: ";",
  rowSeparator: "\n",
  nullText: "NULL",
  rowPrefix: "",
  rowSuffix: "",
  quote: '"',
  quoteEscape: "doubled",
  quoting: "whenNeeded",
  columnHeader: false,
  rowHeader: false,
  ...values,
});

const save = (...formats: CsvFormat[]) => useProject.setState({ settings: { database: { csvFormats: formats } } });
afterEach(() => useProject.setState({ settings: null }));

const notes: ExportData = {
  columns: [
    { name: "id", type: "integer" },
    { name: "note", type: "text" },
  ],
  rows: [
    ["1", null],
    ["2", 'say "hi"; go'],
    ["3", "NULL"],
    ["4", ""],
  ],
  table: "orders",
  driver: "postgres",
};
const text = (...values: string[]): ExportData => ({
  ...notes,
  columns: values.map((_, i) => ({ name: `c${i + 1}`, type: "text" })),
  rows: [values],
});

describe("a delimited format of the user's own", () => {
  it.each<[string, Partial<CsvFormat>, string]>([
    ["when needed", {}, '1;NULL\n2;"say ""hi""; go"\n3;"NULL"\n4;\n'],
    ["when needed, with an empty NULL text", { nullText: "" }, '1;\n2;"say ""hi""; go"\n3;NULL\n4;""\n'],
    ["always, but NULL", { quoting: "always" }, '"1";NULL\n"2";"say ""hi""; go"\n"3";"NULL"\n"4";""\n'],
    ["never", { quoting: "never" }, '1;NULL\n2;say "hi"; go\n3;NULL\n4;\n'],
  ])("quotes %s", (_, values, expected) => {
    expect(ownFormatText(own(values), notes)).toBe(expected);
  });

  it("quotes an empty text alone in its row, which would be a blank line", () => {
    const column = { ...text("x"), rows: [["x"], [""], [null], ["y"]] };
    expect(ownFormatText(own(), column)).toBe('x\n""\nNULL\ny\n');
  });

  it("escapes a quote, and then the backslash itself, with a backslash", () => {
    const values = text('5" pipe', "C:\\tmp", "it's");
    expect(ownFormatText(own({ quoteEscape: "backslash" }), values)).toBe('"5\\" pipe";"C:\\\\tmp";it\'s\n');
    expect(ownFormatText(own({ quote: "'" }), values)).toBe("5\" pipe;C:\\tmp;'it''s'\n");
  });

  it("quotes a value in which a reader would find a separator early", () => {
    expect(ownFormatText(own({ valueSeparator: "||", rowSeparator: "#" }), text("a|", "b", "c#d"))).toBe(
      '"a|"||b||"c#d"#',
    );
  });

  it("writes CR LF rows with a prefix, a suffix, the column names and the grid's row numbers", () => {
    const format = own({ rowSeparator: "\r\n", rowPrefix: "<", rowSuffix: ">", columnHeader: true, rowHeader: true });
    const page = { ...notes, rows: notes.rows.slice(0, 2), rowNumber: (row: number) => 501 + row };
    expect(ownFormatText(format, page)).toBe('<#;id;note>\r\n<501;1;NULL>\r\n<502;2;"say ""hi""; go">\r\n');
  });

  it("is exported by its id, with the header options and Transpose of the Export Data dialog", () => {
    save(own({ columnHeader: true }));
    const data = { ...notes, rows: notes.rows.slice(0, 2) };
    expect(exportData("own:f1", data)).toBe('id;note\n1;NULL\n2;"say ""hi""; go"\n');
    expect(exportData("own:f1", data, { columnHeader: false, rowHeader: false, transpose: false })).toBe(
      '1;NULL\n2;"say ""hi""; go"\n',
    );
    expect(exportData("own:f1", data, { columnHeader: true, rowHeader: false, transpose: true })).toBe(
      'id;1;2\nnote;NULL;"say ""hi""; go"\n',
    );
  });
});

describe("the one list of formats", () => {
  it("has the user's own formats after the built-in delimited ones, in every menu", () => {
    save(own(), own({ id: "f2", name: "Customers", valueSeparator: "," }));
    expect(exportFormats().map((f) => `${f.label}.${f.extension}`)).toEqual([
      "CSV.csv",
      "TSV.tsv",
      "Pipe-separated.txt",
      "Semicolon-separated.txt",
      "Orders.txt",
      "Customers.csv",
      "HTML.html",
      "JSON.json",
      "SQL Inserts.sql",
      "SQL-Insert-Multirow.sql",
      "SQL Updates.sql",
      "SQL Deletes.sql",
      "Where Clause.sql",
      "Markdown.md",
      "One-Row.txt",
      "Pretty.txt",
      "Python-DataFrame.py",
      "XML.xml",
    ]);
    expect(extractorGroups().map(({ label, items }) => [label, items.map((item) => item.label)])).toEqual([
      ["SQL", ["SQL Inserts", "SQL-Insert-Multirow", "SQL Updates", "SQL Deletes", "Where Clause"]],
      [
        "Delimited text",
        [
          "CSV",
          "CSV with header",
          "TSV",
          "TSV with header",
          "Pipe-separated",
          "Semicolon-separated",
          "Orders",
          "Customers",
        ],
      ],
      ["Other formats", ["HTML", "JSON", "Markdown", "One-Row", "Pretty", "Python-DataFrame", "XML"]],
    ]);
    const copies = exportMenu(notes, "orders").flatMap((item) => ("label" in item ? [item.label] : []));
    expect(copies.slice(4, 8)).toEqual([
      "Copy as Semicolon-separated",
      "Copy as Orders",
      "Copy as Customers",
      "Copy as HTML",
    ]);
  });

  it("gives a tab CSV again when its format is deleted, and keeps the format when it is renamed", () => {
    save(own());
    const { result } = renderHook(() => useExtractor());
    expect(result.current[0]).toBe("csv");
    act(() => result.current[1]("own:f1"));
    act(() => save(own({ name: "Orders 2027" })));
    expect(result.current[0]).toBe("own:f1");
    act(() => save());
    expect(result.current[0]).toBe("csv");
  });
});

describe("Configure CSV Formats", () => {
  it.each<[Partial<CsvFormat>, string | null]>([
    [{}, null],
    [{ name: "  " }, "Enter a name."],
    [{ name: "customers " }, "Another format already has this name."],
    [{ name: "CSV with header" }, "Another format already has this name."],
    [{ name: "excel" }, "Another format already has this name."],
    [{ valueSeparator: "" }, "Enter a value separator."],
    [{ rowSeparator: "" }, "Enter a row separator."],
    [{ valueSeparator: "\n" }, "The value separator and the row separator must be different."],
    [{ valueSeparator: "'", quote: "'" }, "The value separator and the quote character must be different."],
  ])("checks %o", (values, reason) => {
    expect(csvFormatProblem(own(values), [own({ id: "f2", name: "Customers" })])).toBe(reason);
  });

  it("copies a built-in format under the next free name", () => {
    const semicolon = BUILT_IN_CSV.find((f) => f.id === "semicolon")!;
    const first = newCsvFormat("Semicolon-separated (copy)", [], semicolon);
    const second = newCsvFormat("Semicolon-separated (copy)", [first], semicolon);
    expect([first.name, second.name]).toEqual(["Semicolon-separated (copy)", "Semicolon-separated (copy) 2"]);
    expect(first.id).not.toBe(second.id);
    expect(ownFormatText(first, notes)).toBe('1;\n2;"say ""hi""; go"\n3;NULL\n4;""\n');
  });

  it("starts a copy of CSV and of TSV as the extractor list copies them", () => {
    const copyOf = (id: string) =>
      newCsvFormat(
        "Copy",
        [],
        BUILT_IN_CSV.find((f) => f.id === id),
      );
    const data = { ...notes, rows: notes.rows.slice(0, 2) };
    expect(ownFormatText(copyOf("csv"), data)).toBe('1,\r\n2,"say ""hi""; go"\r\n');
    expect(ownFormatText(copyOf("tsv"), data)).toBe('1\t\n2\tsay "hi"; go\n');
  });

  it("moves a format up and down among the user's own, which is their order in the extractor list", () => {
    const formats = ["Orders", "Customers", "Invoices"].map((name, i) => own({ id: `f${i}`, name }));
    const delimited = () => {
      const labels = extractorGroups()[1]!.items.map(({ label }) => label);
      return labels.slice(labels.indexOf("Semicolon-separated") + 1);
    };
    save(...formats);
    expect(delimited()).toEqual(["Orders", "Customers", "Invoices"]);
    save(...moved(formats, 2, -1)!);
    expect(delimited()).toEqual(["Orders", "Invoices", "Customers"]);
    save(...moved(formats, 0, 1)!);
    expect(delimited()).toEqual(["Customers", "Orders", "Invoices"]);
  });

  it("reads a typed escape as its character", () => {
    expect([typedSeparator("\\t"), typedSeparator("\\r\\n"), typedSeparator("||")]).toEqual(["\t", "\r\n", "||"]);
    expect([shownSeparator("\t"), shownSeparator("\r\n"), shownSeparator(" ")]).toEqual(["\\t", "\\r\\n", " "]);
  });
});
