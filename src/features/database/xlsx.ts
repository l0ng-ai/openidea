/**
 * Export Data's Excel workbook: one sheet named after the table. Numbers and dates are written as
 * such where Excel keeps them exactly; every other value is text, so nothing is rounded and no
 * value is run as a formula.
 */
import { tx } from "@/platform/i18n";
import type { ExportData, ExportOptions } from "./export";
import { isNumericColumn } from "./Grid";
import type { Cell } from "./model";
import { zip } from "./zip";

/** Excel's own limits; it repairs or refuses a file that goes over them. */
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;
const MAX_CELL = 32_767;

type SheetValue =
  | { kind: "empty" }
  | { kind: "header" | "text"; text: string }
  | { kind: "number"; text: string }
  | { kind: "date"; text: string; serial: number; style: number };

export interface Sheet {
  rows: number;
  columns: number;
  value: (row: number, col: number) => SheetValue;
}

/** Positions in the `cellXfs` of `STYLES`. */
const STYLE = { header: 1, date: 2, dateTime: 3, dateTimeMs: 4, integer: 5 };

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
/** Types whose values are binary floating point already, like Excel's own numbers. */
const APPROXIMATE = /float|double|real/i;
const EXACT_DIGITS = 15;

/** Whether Excel shows this number with all its digits (it keeps 15). */
function fitsExcel(value: string, type: string): boolean {
  if (!NUMBER.test(value) || !Number.isFinite(Number(value))) return false;
  if (APPROXIMATE.test(type)) return true;
  const digits = value.replace(/e.*$/i, "").replace(/\D/g, "").replace(/^0+/, "");
  return digits.length <= EXACT_DIGITS;
}

const DATE_TYPE = /date|timestamp/i;
const DATE = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)?)?$/;
const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);
/** 1900-03-01: Excel counts a 29 February 1900, so earlier serials are a day off. */
const FIRST_SERIAL = 61;

/** A date or a time without a zone as Excel's day number; null when Excel can't hold it exactly. */
function dateValue(value: string): SheetValue | null {
  const match = DATE.exec(value);
  if (!match) return null;
  const [, day, minutes, seconds = "00", fraction = ""] = match;
  const ms = fraction.replace(/0+$/, "");
  if (ms.length > 3) return null;
  const iso = `${day}T${minutes ?? "00:00"}:${seconds}.${ms.padEnd(3, "0")}Z`;
  const time = Date.parse(iso);
  if (Number.isNaN(time) || new Date(time).toISOString() !== iso) return null;
  const serial = (time - EPOCH) / DAY_MS;
  if (serial < FIRST_SERIAL) return null;
  const style = ms ? STYLE.dateTimeMs : minutes ? STYLE.dateTime : STYLE.date;
  return { kind: "date", text: value, serial, style };
}

/** The sheet the data and the dialog's options give; values are worked out as they are asked for. */
export function sheetOf(d: ExportData, o: ExportOptions): Sheet {
  const numeric = d.columns.map((c, i) =>
    isNumericColumn(
      c.type,
      d.rows.slice(0, 50).map((r) => r[i] ?? null),
    ),
  );
  const typed = (field: number, v: Cell): SheetValue => {
    if (v === null) return { kind: "empty" };
    const { type } = d.columns[field]!;
    if (numeric[field] && fitsExcel(v, type)) return { kind: "number", text: v };
    return (DATE_TYPE.test(type) && dateValue(v)) || { kind: "text", text: v };
  };
  const beforeRecords = o.columnHeader ? 1 : 0;
  const beforeFields = o.rowHeader ? 1 : 0;
  const at = (record: number, field: number): SheetValue => {
    if (record < 0) return { kind: "header", text: field < 0 ? "#" : d.columns[field]!.name };
    return field < 0 ? { kind: "number", text: String(record + 1) } : typed(field, d.rows[record]![field] ?? null);
  };
  const records = d.rows.length + beforeRecords;
  const fields = d.columns.length + beforeFields;
  return o.transpose
    ? { rows: fields, columns: records, value: (row, col) => at(col - beforeRecords, row - beforeFields) }
    : { rows: records, columns: fields, value: (row, col) => at(row - beforeRecords, col - beforeFields) };
}

/** A column's letters: 0 is A, 26 is AA. */
export function columnName(col: number): string {
  let name = "";
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** Text for XML; a character XML can't hold is written as Office writes it, `_x0007_`. */
function escapeXml(text: string): string {
  return (
    text
      // Text that already looks like such an escape would otherwise be read as one.
      .replace(/_(?=x[\da-f]{4}_)/gi, "_x005F_")
      // oxlint-disable-next-line no-control-regex -- these are the characters XML forbids
      .replace(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]/g, (c) => {
        return `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`;
      })
      .replace(/[&<>"]/g, (c) => ENTITIES[c]!)
  );
}

function cellXml(value: SheetValue, ref: string): string {
  switch (value.kind) {
    case "empty":
      return "";
    case "number": {
      // Excel's General format turns a whole number of more than 11 digits into 1.23E+11.
      const style = /^-?\d{12,}$/.test(value.text) ? ` s="${STYLE.integer}"` : "";
      return `<c r="${ref}"${style}><v>${value.text}</v></c>`;
    }
    case "date":
      return `<c r="${ref}" s="${value.style}"><v>${value.serial}</v></c>`;
    default: {
      const style = value.kind === "header" ? ` s="${STYLE.header}"` : "";
      return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value.text)}</t></is></c>`;
    }
  }
}

const WIDTH_ROWS = 100;
const MAX_WIDTH = 60;

/** Room for the first rows' values: East Asian characters take two places. */
function columnWidth(sheet: Sheet, col: number): number {
  let width = 8;
  for (let row = 0; row < Math.min(sheet.rows, WIDTH_ROWS); row++) {
    const value = sheet.value(row, col);
    if (value.kind === "empty") continue;
    const line = value.text.slice(0, MAX_WIDTH).split("\n", 1)[0]!;
    width = Math.max(width, line.length + (line.match(/[\u2e80-\uffdc]/g)?.length ?? 0));
  }
  return Math.min(width, MAX_WIDTH) + 2;
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const OFFICE = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const ROWS_PER_PART = 500;

function* sheetXml(sheet: Sheet, o: ExportOptions): Generator<string> {
  const pane = o.transpose
    ? '<pane xSplit="1" topLeftCell="B1" activePane="topRight" state="frozen"/>'
    : '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>';
  yield `${HEAD}<worksheet xmlns="${MAIN}">`;
  if (o.columnHeader) yield `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>`;
  const names = Array.from({ length: sheet.columns }, (_, col) => columnName(col));
  if (names.length) {
    const cols = names.map(
      (_, col) => `<col min="${col + 1}" max="${col + 1}" width="${columnWidth(sheet, col)}" customWidth="1"/>`,
    );
    yield `<cols>${cols.join("")}</cols>`;
  }
  yield "<sheetData>";
  let part = "";
  for (let row = 0; row < sheet.rows; row++) {
    part += `<row r="${row + 1}">`;
    for (let col = 0; col < sheet.columns; col++) {
      const value = sheet.value(row, col);
      const cell = `${names[col]}${row + 1}`;
      if (value.kind === "text" && value.text.length > MAX_CELL) {
        const limit = MAX_CELL.toLocaleString();
        throw new Error(tx`Cell ${cell} is too long for Excel, which allows ${limit} characters in a cell`);
      }
      part += cellXml(value, cell);
    }
    part += "</row>";
    if ((row + 1) % ROWS_PER_PART === 0) {
      yield part;
      part = "";
    }
  }
  yield `${part}</sheetData></worksheet>`;
}

const xf = (numFmt: number, font = 0) =>
  `<xf numFmtId="${numFmt}" fontId="${font}" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`;

const STYLES =
  `${HEAD}<styleSheet xmlns="${MAIN}">` +
  '<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/>' +
  '<numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/>' +
  '<numFmt numFmtId="166" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss.000"/></numFmts>' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  `<cellXfs count="6">${xf(0)}${xf(0, 1)}${xf(164)}${xf(165)}${xf(166)}${xf(1)}</cellXfs>` +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

/** A name Excel accepts for a sheet: at most 31 characters, none of `[]:*?/\`, no quote at either end. */
export function sheetName(table: string): string {
  const name = table
    .replace(/[[\]:*?/\\\p{Cc}]/gu, "_")
    .slice(0, 31)
    .replace(/^'+|'+$/g, "")
    .trim();
  // Excel keeps "History" for itself.
  return !name || /^history$/i.test(name) ? "Sheet1" : name;
}

export async function xlsxFile(d: ExportData, options: ExportOptions): Promise<Uint8Array> {
  const sheet = sheetOf(d, options);
  if (sheet.rows > MAX_ROWS) {
    const limit = MAX_ROWS.toLocaleString();
    throw new Error(tx`An Excel sheet holds at most ${limit} rows`);
  }
  if (sheet.columns > MAX_COLUMNS) {
    const limit = MAX_COLUMNS.toLocaleString();
    throw new Error(tx`An Excel sheet holds at most ${limit} columns`);
  }
  const part = (name: string, type: string) => `<Override PartName="${name}" ContentType="${OFFICE}.${type}+xml"/>`;
  const relation = (id: number, type: string, target: string) =>
    `<Relationship Id="rId${id}" Type="${DOCUMENT}/${type}" Target="${target}"/>`;
  return zip([
    {
      name: "[Content_Types].xml",
      text: [
        `${HEAD}<Types xmlns="${PACKAGE}/content-types">`,
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        part("/xl/workbook.xml", "sheet.main"),
        part("/xl/worksheets/sheet1.xml", "worksheet"),
        part("/xl/styles.xml", "styles"),
        "</Types>",
      ],
    },
    {
      name: "_rels/.rels",
      text: [
        `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">`,
        relation(1, "officeDocument", "xl/workbook.xml"),
        "</Relationships>",
      ],
    },
    {
      name: "xl/workbook.xml",
      text: [
        `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${DOCUMENT}"><sheets>`,
        `<sheet name="${escapeXml(sheetName(d.table))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ],
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: [
        `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">`,
        relation(1, "worksheet", "worksheets/sheet1.xml"),
        relation(2, "styles", "styles.xml"),
        "</Relationships>",
      ],
    },
    { name: "xl/styles.xml", text: [STYLES] },
    { name: "xl/worksheets/sheet1.xml", text: sheetXml(sheet, options) },
  ]);
}
