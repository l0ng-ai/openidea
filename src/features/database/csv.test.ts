import { describe, expect, it } from "vitest";
import { csvCellAt, detectDelimiter, looksLikeHeader, parseCsv } from "./csv";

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
