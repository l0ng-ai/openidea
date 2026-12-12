import { describe, expect, it } from "vitest";
import {
  csvField,
  csvFieldRange,
  csvAddColumn,
  csvAddRow,
  csvDeleteColumns,
  csvDeleteRows,
  csvMoveColumns,
  csvRecords,
  applyCsvChange,
} from "./csv";
import { csvCellAt, detectDelimiter, looksLikeHeader, parseCsv } from "./csv";
import { toCsv } from "./model";

const BOM = String.fromCharCode(0xfeff);

describe("csv", () => {
  it("detects the delimiter that splits rows evenly", () => {
    expect(detectDelimiter("a,b,c\n1,2,3\n", "x.csv")).toBe(",");
    expect(detectDelimiter('name;price\n"a,b";1,5\nc;2,0\n', "x.csv")).toBe(";");
    expect(detectDelimiter("a\tb\n1\t2\n", "x.csv")).toBe("\t");
    expect(detectDelimiter("a|b|c\n1|2|3\n", "x.csv")).toBe("|");
    // .tsv is always tab-separated, even when commas split more.
    expect(detectDelimiter("a,b,c\td\n", "x.tsv")).toBe("\t");
    expect(detectDelimiter("one column\nvalue\n", "x.csv")).toBe(",");
  });

  it.each(["\n", "\r\n"])("keeps quoted empty records aligned with cells using %j", (eol) => {
    const text = ["name", "", '""', "Bob", '""'].join(eol);
    const table = parseCsv(text, "people.csv");
    expect(table.rows).toEqual([[""], ["Bob"], [""]]);
    const offset = text.indexOf("Bob");
    expect(csvCellAt(text, table.delimiter, offset)).toEqual({ record: 2, col: 0 });
    expect(csvCellAt(text, table.delimiter, text.length)).toEqual({ record: 3, col: 0 });
    const bob = table.rows.findIndex(([name]) => name === "Bob") + 1;
    const field = csvFieldRange(text, table.delimiter, bob, 0)!;
    expect(applyCsvChange(text, { ...field, insert: "Bobby" })).toBe(text.replace("Bob", "Bobby"));
    const added = applyCsvChange(text, csvAddRow(text, table.delimiter, 1));
    expect(parseCsv(added, "people.csv").rows).toEqual([[""], ["Bob"], [""], [""]]);
  });

  it("detects the delimiter even when most records are quoted empty fields", () => {
    const table = parseCsv('id;name\n1;Alice\n""\n""\n""\n', "people.csv");
    expect(table.delimiter).toBe(";");
    expect(table.rows).toEqual([
      ["1", "Alice"],
      ["", ""],
      ["", ""],
      ["", ""],
    ]);
  });

  it.each([false, true])("round-trips single-field CSV records with trailing CRLF: %j", (trailing) => {
    const rows = [[""], ['line one\r\nline two, "quoted"'], [""]];
    const text = toCsv(["name"], rows);
    expect(text).toBe('name\r\n""\r\n"line one\r\nline two, ""quoted"""\r\n""');
    expect(parseCsv(text + (trailing ? "\r\n" : ""), "x.csv").rows).toEqual(rows);
  });

  it("takes the first row as the header only when it looks like one", () => {
    expect(
      looksLikeHeader([
        ["id", "name"],
        ["1", "a"],
      ]),
    ).toBe(true);
    expect(
      looksLikeHeader([
        ["1", "a"],
        ["2", "b"],
      ]),
    ).toBe(false);
    expect(
      looksLikeHeader([
        ["id", ""],
        ["1", "a"],
      ]),
    ).toBe(false);
    expect(looksLikeHeader([["id", "name"]])).toBe(false);
  });

  it("parses quoted fields with line breaks, a BOM and ragged rows", () => {
    const t = parseCsv(BOM + 'id,note\n1,"two\nlines, ""quoted"""\n\n2\n', "x.csv");
    expect(t).toEqual({
      delimiter: ",",
      header: true,
      columns: ["id", "note"],
      rows: [
        ["1", 'two\nlines, "quoted"'],
        ["2", ""],
      ],
    });
  });

  it("names columns without a header and keeps repeated names apart", () => {
    expect(parseCsv("1,2\n3,4\n", "x.csv").columns).toEqual(["C1", "C2"]);
    expect(parseCsv("a,a,\n1,2,3\n", "x.csv", true).columns).toEqual(["a", "a_2", "C3"]);
    const forced = parseCsv("id,name\n1,a\n", "x.csv", false);
    expect([forced.header, forced.rows.length]).toEqual([false, 2]);
  });
});

describe("csvCellAt", () => {
  const text = 'name,age,city\nAlice,20,London\n\nBob,25,"Tokyo, ""JP"""\r\nCharlie,30,"Paris\nFR"\n';
  const at = (needle: string) => csvCellAt(text, ",", text.indexOf(needle));

  it("finds the record and field of an offset as parseCsv reads them", () => {
    const { rows } = parseCsv(text, "x.csv");
    expect(at("city")).toEqual({ record: 0, col: 2 });
    expect(at("London")).toEqual({ record: 1, col: 2 });
    // The blank line is skipped; quoted delimiters, doubled quotes and CRLF stay inside one field.
    expect(at("Bob")).toEqual({ record: 2, col: 0 });
    expect(at("JP")).toEqual({ record: 2, col: 2 });
    expect(rows[1]![2]).toBe('Tokyo, "JP"');
    // A line break inside quotes doesn't end the record.
    expect(at("FR")).toEqual({ record: 3, col: 2 });
    expect(rows[2]![2]).toBe("Paris\nFR");
  });

  it("is null on a blank line", () => {
    expect(csvCellAt(text, ",", text.indexOf("\n\n") + 1)).toBeNull();
  });
});

describe("csvFieldRange", () => {
  const text = 'id,name,note\r\n1,"a, b",x\n\n2,"say ""hi""\nthere"\n3';
  const field = (record: number, col: number) => {
    const r = csvFieldRange(text, ",", record, col);
    return r && { text: text.slice(r.from, r.to), missing: r.missing };
  };
  it("finds quoted, multi-line and missing fields, skipping blank lines", () => {
    expect(field(0, 2)).toEqual({ text: "note", missing: 0 });
    expect(field(1, 1)).toEqual({ text: '"a, b"', missing: 0 });
    expect(field(1, 2)).toEqual({ text: "x", missing: 0 });
    expect(field(2, 1)).toEqual({ text: '"say ""hi""\nthere"', missing: 0 });
    // A short record: the end of its line, with the delimiters still to add.
    expect(field(2, 2)).toEqual({ text: "", missing: 1 });
    expect(field(3, 0)).toEqual({ text: "3", missing: 0 });
    expect(field(3, 2)).toEqual({ text: "", missing: 2 });
    expect(field(4, 0)).toBeNull();
  });
  it.each(["\n", "\r\n"])("edits the first field after blank lines with %j line endings", (eol) => {
    const source = ["id,name", "1,A", "", "", "2,B", ""].join(eol);
    const range = csvFieldRange(source, ",", 2, 0)!;
    expect(applyCsvChange(source, { ...range, insert: "20" })).toBe(["id,name", "1,A", "", "", "20,B", ""].join(eol));
    expect(csvFieldRange(source, ",", 3, 0)).toBeNull();
  });

  it("quotes a value only when it needs to", () => {
    expect(csvField("plain", ",")).toBe("plain");
    expect(csvField("a,b", ",")).toBe('"a,b"');
    expect(csvField('say "hi"', ";")).toBe('"say ""hi"""');
    expect(csvField("two\nlines", "\t")).toBe('"two\nlines"');
    expect(csvField("a,b", ";")).toBe("a,b");
  });
});

describe("row and column edits", () => {
  const apply = applyCsvChange;
  const text = 'a,b,c\n1,"x,y",3\n\n4,5\n';
  it("reads records with field ranges, skipping blank lines", () => {
    const records = csvRecords(text, ",");
    expect(records.map((r) => r.fields.map((f) => text.slice(f.from, f.to)))).toEqual([
      ["a", "b", "c"],
      ["1", '"x,y"', "3"],
      ["4", "5"],
    ]);
  });
  it("adds an empty row after a record or at the end, keeping the line breaks", () => {
    expect(apply(text, [csvAddRow(text, ",", 3, 0)])).toBe('a,b,c\n,,\n1,"x,y",3\n\n4,5\n');
    expect(apply(text, [csvAddRow(text, ",", 3)])).toBe(text + ",,\n");
    expect(apply("a,b\r\n1,2", [csvAddRow("a,b\r\n1,2", ",", 2)])).toBe("a,b\r\n1,2\r\n,\r\n");
    expect(apply("a\n", [csvAddRow("a\n", ",", 1)])).toBe('a\n""\n');
  });
  it("deletes rows with their line breaks", () => {
    expect(apply(text, csvDeleteRows(text, ",", [1]))).toBe("a,b,c\n4,5\n");
    expect(apply(text, csvDeleteRows(text, ",", [2, 0]))).toBe('1,"x,y",3\n\n');
  });
  it.each([1, 2])("inserts and deletes records around a quoted empty row at width %j", (width) => {
    const header = width === 1 ? "name" : "name,note";
    const multiline = width === 1 ? '"two\r\nlines"' : '"two\r\nlines",note';
    const last = width === 1 ? "last" : "last,";
    const source = [header, '""', "", multiline, last, ""].join("\r\n");
    const table = parseCsv(source, "x.csv");
    expect(table.columns).toHaveLength(width);
    expect(table.rows).toHaveLength(3);
    const inserted = apply(source, csvAddRow(source, table.delimiter, width, 1));
    expect(parseCsv(inserted, "x.csv").rows).toEqual([
      table.rows[0],
      Array<string>(width).fill(""),
      table.rows[1],
      table.rows[2],
    ]);
    const removed = apply(inserted, csvDeleteRows(inserted, table.delimiter, [2]));
    expect(parseCsv(removed, "x.csv").rows).toEqual(table.rows);
    expect(apply(source, csvDeleteRows(source, table.delimiter, [2]))).toBe([header, '""', "", last, ""].join("\r\n"));
    const field = csvFieldRange(source, table.delimiter, 3, 0)!;
    expect(apply(source, { ...field, insert: "edited" })).toBe(source.replace("last", "edited"));
  });
  it("adds a column after another, named in the header record", () => {
    expect(apply(text, csvAddColumn(text, ",", 1, "new"))).toBe('a,b,new,c\n1,"x,y",,3\n\n4,5,\n');
    // Past the end of a short record the column is already implied.
    expect(apply(text, csvAddColumn(text, ",", 2, null))).toBe('a,b,c,\n1,"x,y",3,\n\n4,5\n');
  });
  it("deletes columns with one delimiter each", () => {
    expect(apply(text, csvDeleteColumns(text, ",", [1]))).toBe("a,c\n1,3\n\n4\n");
    expect(apply(text, csvDeleteColumns(text, ",", [0, 1]))).toBe('c\n3\n\n""\n');
    expect(apply(text, csvDeleteColumns(text, ",", [0, 2]))).toBe('b\n"x,y"\n\n5\n');
  });
  it("preserves a record when deleting columns leaves it with a single empty field", () => {
    const text = "id,note\r\n1,\r\n2,Bob\r\n";
    const edited = apply(text, csvDeleteColumns(text, ",", [0]));
    expect(edited).toBe('note\r\n""\r\nBob\r\n');
    expect(parseCsv(edited, "x.csv").rows).toEqual([[""], ["Bob"]]);
  });
  it("reorders columns into one record, quoting fields kept intact", () => {
    expect(apply(text, csvMoveColumns(text, ",", [2, 0, 1]))).toBe('c,a,b\n3,1,"x,y"\n\n,4,5\n');
    // A byte-order mark and a missing final line break stay as they were.
    expect(apply("\ufeffa,b\n1,2", csvMoveColumns("\ufeffa,b\n1,2", ",", [1, 0]))).toBe("\ufeffb,a\n2,1");
    expect(apply(text, csvMoveColumns(text, ",", [1, 2, 0])).split("\n")[0]).toBe("b,c,a");
    expect(apply("a,b\r\n1,2\r\n", csvMoveColumns("a,b\r\n1,2\r\n", ",", [1, 0]))).toBe("b,a\r\n2,1\r\n");
    expect(apply('"x,y"\t"q""z"\n', csvMoveColumns('"x,y"\t"q""z"\n', "\t", [1, 0]))).toBe('"q""z"\t"x,y"\n');
  });
});
