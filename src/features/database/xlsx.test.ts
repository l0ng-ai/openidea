import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXPORT_OPTIONS, type ExportData } from "./export";
import { columnName, sheetName, sheetOf, xlsxFile } from "./xlsx";

/** The archive's files, checked against the directory at its end. */
function unzip(bytes: Uint8Array): Record<string, string> {
  const file = Buffer.from(bytes);
  const end = file.length - 22;
  expect(file.readUInt32LE(end)).toBe(0x06054b50);
  const out: Record<string, string> = {};
  let at = file.readUInt32LE(end + 16);
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    const method = file.readUInt16LE(at + 10);
    const packed = file.readUInt32LE(at + 20);
    const name = file.toString("utf8", at + 46, at + 46 + file.readUInt16LE(at + 28));
    const local = file.readUInt32LE(at + 42);
    const start = local + 30 + file.readUInt16LE(local + 26);
    const data = file.subarray(start, start + packed);
    const text = method === 8 ? inflateRawSync(data) : data;
    expect(text.length).toBe(file.readUInt32LE(at + 24));
    out[name] = text.toString("utf8");
    at += 46 + name.length;
  }
  return out;
}

const SHEET = "xl/worksheets/sheet1.xml";
const orders: ExportData = {
  columns: [
    { name: "id", type: "bigint" },
    { name: "total", type: "numeric(12,2)" },
    { name: "note", type: "text" },
    { name: "day", type: "date" },
  ],
  rows: [
    ["1", "19.50", "=1+1", "2026-12-24"],
    ["9223372036854775807", null, 'a <b> & "c"', null],
  ],
  table: "orders",
  driver: "postgres",
};
const kinds = (type: string, value: string) => {
  const sheet = sheetOf(
    { ...orders, columns: [{ name: "v", type }], rows: [[value]] },
    { columnHeader: false, rowHeader: false, transpose: false },
  );
  return sheet.value(0, 0);
};

afterEach(() => vi.unstubAllGlobals());

it("writes numbers and dates as such and everything else as text", async () => {
  const files = unzip(await xlsxFile(orders, DEFAULT_EXPORT_OPTIONS));
  expect(Object.keys(files)).toContain("[Content_Types].xml");
  expect(files["xl/workbook.xml"]).toContain('<sheet name="orders"');
  const xml = files[SHEET]!;
  expect(xml).toContain('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">id</t></is></c>');
  expect(xml).toContain('<c r="A2"><v>1</v></c><c r="B2"><v>19.50</v></c>');
  expect(xml).toContain('<c r="C2" t="inlineStr"><is><t xml:space="preserve">=1+1</t></is></c>');
  expect(xml).toContain('<c r="D2" s="2"><v>46380</v></c>');
  expect(xml).toContain('<t xml:space="preserve">9223372036854775807</t>');
  expect(xml).toContain("a &lt;b&gt; &amp; &quot;c&quot;");
  expect(xml).not.toContain('r="B3"');
});

it("stores the files uncompressed without a CompressionStream", async () => {
  const compressed = unzip(await xlsxFile(orders, DEFAULT_EXPORT_OPTIONS));
  vi.stubGlobal("CompressionStream", undefined);
  expect(unzip(await xlsxFile(orders, DEFAULT_EXPORT_OPTIONS))).toEqual(compressed);
});

it("keeps every row of a large result", async () => {
  const rows = Array.from({ length: 12_345 }, (_, i) => [String(i), null, `row ${i}`, null]);
  const xml = unzip(await xlsxFile({ ...orders, rows }, DEFAULT_EXPORT_OPTIONS))[SHEET]!;
  expect(xml.match(/<row /g)).toHaveLength(12_346);
  expect(xml).toContain('<c r="A12346"><v>12344</v></c>');
});

describe("values Excel would change stay text", () => {
  it.each([
    ["numeric(38,19)", "1.0000000000000000002", "text"],
    ["bigint", "1234567890123456", "text"],
    ["bigint", "123456789012345", "number"],
    ["int zerofill", "007", "text"],
    ["double precision", "0.30000000000000004", "number"],
    ["double precision", "NaN", "text"],
    ["varchar(20)", "42", "text"],
    ["timestamp", "2026-12-24 10:30:00.125", "date"],
    ["timestamp", "2026-12-24 10:30:00.123456", "text"],
    ["timestamp with time zone", "2026-12-24 10:30:00+05:30", "text"],
    ["date", "1899-12-31", "text"],
    ["date", "2026-02-30", "text"],
    ["text", "2026-12-24", "text"],
  ])("%s %s is %s", (type, value, kind) => {
    expect(kinds(type, value)).toMatchObject({ kind, text: value });
  });
});

it("follows the header and transpose options", () => {
  const texts = (options: Partial<typeof DEFAULT_EXPORT_OPTIONS>) => {
    const sheet = sheetOf(
      {
        ...orders,
        columns: orders.columns.slice(0, 2),
        rows: [
          ["1", "2"],
          ["3", null],
        ],
      },
      { ...DEFAULT_EXPORT_OPTIONS, ...options },
    );
    return Array.from({ length: sheet.rows }, (_, row) =>
      Array.from({ length: sheet.columns }, (_, col) => {
        const value = sheet.value(row, col);
        return value.kind === "empty" ? null : value.text;
      }),
    );
  };
  expect(texts({ rowHeader: true })).toEqual([
    ["#", "id", "total"],
    ["1", "1", "2"],
    ["2", "3", null],
  ]);
  expect(texts({ rowHeader: true, transpose: true })).toEqual([
    ["#", "1", "2"],
    ["id", "1", "3"],
    ["total", "2", null],
  ]);
  expect(texts({ columnHeader: false })).toEqual([
    ["1", "2"],
    ["3", null],
  ]);
});

it("refuses what a sheet can't hold", async () => {
  const long = { ...orders, rows: [["1", "2", "x".repeat(32_768), null]] };
  await expect(xlsxFile(long, DEFAULT_EXPORT_OPTIONS)).rejects.toThrow(/C2/);
  const wide = { ...orders, rows: Array.from({ length: 16_384 }, () => ["1", null, null, null]) };
  await expect(xlsxFile(wide, { ...DEFAULT_EXPORT_OPTIONS, transpose: true })).rejects.toThrow(
    (16_384).toLocaleString(),
  );
});

it("writes characters XML forbids the way Office does", async () => {
  const xml = unzip(
    await xlsxFile({ ...orders, rows: [[null, null, "a\u0007\r\n_x0041_", null]] }, DEFAULT_EXPORT_OPTIONS),
  )[SHEET]!;
  expect(xml).toContain("a_x0007__x000D_\n_x005F_x0041_");
});

it("names columns and sheets as Excel does", () => {
  expect([0, 25, 26, 701, 702, 16_383].map(columnName)).toEqual(["A", "Z", "AA", "ZZ", "AAA", "XFD"]);
  expect(sheetName("a/b[c]")).toBe("a_b_c_");
  expect(sheetName("'quoted'")).toBe("quoted");
  expect(sheetName("t".repeat(40))).toHaveLength(31);
  expect(sheetName("")).toBe("Sheet1");
});
