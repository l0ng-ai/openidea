/**
 * Result-set export formats (IDEA's data extractors): delimited text, SQL statements, JSON, XML,
 * HTML, a Markdown or plain text table, a pandas DataFrame and One-Row (all values on one `, ` list).
 * Values arrive as text; numeric columns are written unquoted where the format
 * distinguishes them.
 */
import { tx } from "@/platform/i18n";
import type { CsvFormat_Serialize as CsvFormat, DbColumnGeneration, DbCompletion, DbDriver } from "@/platform/ipc";
import { jsonNumber } from "@/platform/losslessJson";
import { notifications } from "@/workbench/contributions";
import { cellFormat, isBooleanType } from "./cellEditors";
import { isNumericColumn, toCsv, toOneRow, toSeparated, toTsv, type Cell } from "./model";
import { analyze } from "./sql/analyze";
import { quoteIdent } from "./sql/complete";
import { columnKey } from "./sql/dialect";
import { lex } from "./sql/lexer";
import { findTable } from "./sql/resolve";
import { literalKind, sqlLiteral } from "./sqlLiteral";
import { COLUMN_SKIPS, csvFormats, skippedColumns } from "./store";

/** The Export Data dialog's options. */
export interface ExportOptions {
  columnHeader: boolean;
  rowHeader: boolean;
  transpose: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = { columnHeader: true, rowHeader: false, transpose: false };
/** IDEA defines Pipe- and Semicolon-separated without a header. */
const WITHOUT_HEADER: ExportOptions = { ...DEFAULT_EXPORT_OPTIONS, columnHeader: false };

/** What sets a format apart. The menus, the options and the types of the formats all follow from it. */
export interface FormatEntry {
  id: string;
  label: string;
  extension: string;
  /** Written as SQL (highlighted as SQL in the Export Data preview). */
  sql?: true;
  /** Writes values into the table, without the columns that `COLUMN_SKIPS` leaves out. */
  writes?: true;
  /** What stands between two fields of delimited text. */
  separator?: string;
  /** The definition of a format of the user's own. */
  own?: CsvFormat;
  /** The Export Data options that apply, as the format starts with them. */
  options?: Partial<ExportOptions>;
}

const FORMATS = [
  { id: "csv", label: "CSV", extension: "csv", separator: ",", options: DEFAULT_EXPORT_OPTIONS },
  { id: "tsv", label: "TSV", extension: "tsv", separator: "\t", options: DEFAULT_EXPORT_OPTIONS },
  { id: "pipe", label: "Pipe-separated", extension: "txt", separator: "|", options: WITHOUT_HEADER },
  { id: "semicolon", label: "Semicolon-separated", extension: "txt", separator: ";", options: WITHOUT_HEADER },
  { id: "html", label: "HTML", extension: "html", options: DEFAULT_EXPORT_OPTIONS },
  { id: "json", label: "JSON", extension: "json" },
  { id: "sql", label: "SQL Inserts", extension: "sql", sql: true, writes: true },
  { id: "sqlMultirow", label: "SQL-Insert-Multirow", extension: "sql", sql: true, writes: true },
  { id: "sqlUpdates", label: "SQL Updates", extension: "sql", sql: true, writes: true },
  { id: "sqlDeletes", label: "SQL Deletes", extension: "sql", sql: true },
  { id: "where", label: "Where Clause", extension: "sql", sql: true },
  { id: "markdown", label: "Markdown", extension: "md", options: DEFAULT_EXPORT_OPTIONS },
  { id: "onerow", label: "One-Row", extension: "txt" },
  { id: "pretty", label: "Pretty", extension: "txt", options: { transpose: false } },
  { id: "python", label: "Python-DataFrame", extension: "py" },
  { id: "xml", label: "XML", extension: "xml", options: { transpose: false } },
] as const satisfies readonly FormatEntry[];

type Format = (typeof FORMATS)[number];
/** Names a format of the user's own, which no built-in format's id can equal. */
export type OwnFormat = `own:${string}`;
export const isOwnFormat = (format: string): format is OwnFormat => format.startsWith("own:");
export type ExportFormat = Format["id"] | OwnFormat;
export type SqlFormat = Extract<Format, { sql: true }>["id"];
type Entry = FormatEntry & { id: ExportFormat };

const BUILT_IN: readonly Entry[] = FORMATS;
export const SQL_FORMATS: ReadonlySet<ExportFormat> = new Set(BUILT_IN.flatMap((f) => (f.sql ? [f.id] : [])));

const ownEntry = (own: CsvFormat): Entry => ({
  id: `own:${own.id}`,
  label: own.name,
  // A file of its separator's own type, as the built-in formats have it.
  extension: BUILT_IN.find((f) => f.separator === own.valueSeparator)?.extension ?? "txt",
  separator: own.valueSeparator,
  options: { columnHeader: own.columnHeader, rowHeader: own.rowHeader, transpose: false },
  own,
});

/**
 * Every format, those of the user's own after the built-in delimited ones. The extractor lists, Copy as and
 * Export Data all read this list, so that they offer the same formats.
 */
export function exportFormats(settings?: unknown): readonly Entry[] {
  const after = BUILT_IN.findLastIndex((f) => f.separator) + 1;
  return [...BUILT_IN.slice(0, after), ...csvFormats(settings).map(ownEntry), ...BUILT_IN.slice(after)];
}

/** The Export Data dialog's formats: the text ones, and Excel, which only a file can hold. */
export type FileFormat = ExportFormat | "xlsx";
export const fileFormats = (settings?: unknown): ReadonlyArray<FormatEntry & { id: FileFormat }> => [
  ...exportFormats(settings),
  { id: "xlsx", label: "Excel", extension: "xlsx", options: DEFAULT_EXPORT_OPTIONS },
];

/** The chosen format, or CSV once a format of the user's own is deleted. */
export function availableFormat<F extends string>(format: F, settings?: unknown): F | "csv" {
  return !isOwnFormat(format) || exportFormats(settings).some((f) => f.id === format) ? format : "csv";
}

const entryOf = (format: ExportFormat) => exportFormats().find((f) => f.id === format)!;

/** The options a format is written with: those of `chosen` that apply to it, the rest as it starts. */
export function exportOptions({ options = {} }: FormatEntry, chosen: Partial<ExportOptions> = {}): ExportOptions {
  const applied = Object.entries(chosen).filter(([option]) => option in options);
  return { ...DEFAULT_EXPORT_OPTIONS, ...options, ...Object.fromEntries(applied) };
}

/** Why an export failed, for the notification and in place of the preview. */
export const exportFailure = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs an export or a copy. One that fails says so, such as a text longer than the engine can hold. */
export async function exportOrReport(run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot export data",
      body: exportFailure(e),
    });
  }
}

export interface ExportData {
  /**
   * `primaryKey` columns identify a row in SQL Updates, SQL Deletes and Where Clause. `generation` tells how
   * the database fills a table's column; a result that is not tied to a table has none, so none is skipped.
   */
  columns: ReadonlyArray<{
    name: string;
    type: string;
    primaryKey?: boolean;
    generation?: DbColumnGeneration | null;
  }>;
  rows: ReadonlyArray<readonly Cell[]>;
  /** Stored values for UPDATE/DELETE predicates when the selection includes pending edits. */
  originalRows?: ReadonlyArray<readonly Cell[]>;
  /** The exported table's name (the query's table, when it reads one). */
  table: string;
  /** The table as SQL statements name it, qualified and quoted; `table` quoted by default. */
  target?: string;
  driver: DbDriver;
  /** The number the grid shows for a row, for a message about it; counted from 1 by default. */
  rowNumber?: (row: number) => number;
}

const isMain = (driver: DbDriver, schema: string) => driver === "sqlite" && schema === "main";

/** A catalog table as statements name it; SQLite's `main` is left out, like an empty schema. */
export function tableTarget(driver: DbDriver, schema: string, table: string, catalog?: string): string {
  const parts = [catalog, isMain(driver, schema) ? "" : schema, table];
  return parts.flatMap((name) => (name ? [quoteIdent(name, driver)] : [])).join(".");
}

/**
 * The table a query reads, else IDEA's placeholder. Statements name it as the query does; a name
 * without a schema gets the one the query ran in (`schema`) when that is known to have the table.
 */
export function queryTable(
  text: string,
  driver: DbDriver,
  schema: string | undefined,
  model: DbCompletion | null,
): Pick<ExportData, "table" | "target"> {
  const ref = analyze(text, text.length, driver).refs.find((r) => r.depth === 0 && r.kind === "table");
  if (!ref) return { table: "MY_TABLE" };
  const tokens = lex(text, driver).tokens;
  let first = tokens.findIndex((t) => t.from === ref.from);
  while (tokens[first - 1]?.text === ".") first -= 2;
  const written = text.slice(tokens[first]!.from, ref.to);
  const ranIn = schema ?? model?.defaultSchema;
  const known = !ref.schema && ranIn && !isMain(driver, ranIn) && findTable(model, ranIn, ref.name, driver);
  return { table: ref.name, target: known ? `${quoteIdent(ranIn, driver)}.${written}` : written };
}

/** How the rows' values are written as SQL literals, per column. */
function literals(d: ExportData, numeric: readonly boolean[]): (v: Cell | undefined, col: number) => string {
  const kinds = d.columns.map((c, i) => literalKind(d.driver, c.type, numeric[i]!));
  return (v, col) => sqlLiteral(v ?? null, d.driver, kinds[col]);
}

/** The rows as the grid shows them, as IDEA's extractors write them; the SQL formats of one statement per row and One-Row write the stored values. */
function shownRows(d: ExportData): Cell[][] {
  const formats = d.columns.map((c) => cellFormat(c.type, d.driver));
  return d.rows.map((r) => r.map((v, i) => (v === null ? v : (formats[i]?.(v) ?? v))));
}

/** Header and rows of a delimited export after the row header / transpose options. */
function laidOut(
  d: ExportData,
  o: ExportOptions,
  rowNumber = (row: number) => row + 1,
): { head: string[] | null; rows: Cell[][] } {
  let head = d.columns.map((c) => c.name);
  let rows = shownRows(d);
  if (o.rowHeader) {
    head = ["#", ...head];
    rows = rows.map((r, i) => [String(rowNumber(i)), ...r]);
  }
  if (!o.transpose) return { head: o.columnHeader ? head : null, rows };
  return { head: null, rows: head.map((h, c) => [...(o.columnHeader ? [h] : []), ...rows.map((r) => r[c] ?? null)]) };
}

/** The first name that an earlier one repeats; two names are one when `key` gives the same for both. */
function repeatedName(names: readonly string[], key = (name: string) => name): string | undefined {
  const keys = names.map(key);
  return names.find((_, i) => keys.indexOf(keys[i]!) < i);
}

/** A cell as JSON: numeric columns keep their exact digits, everything else is a string. */
function jsonCell(v: Cell, numeric: boolean): string {
  if (v === null) return "null";
  if (!numeric) return JSON.stringify(v);
  const literal = jsonNumber(v);
  if (literal !== null) return literal;
  const number = Number(v);
  return Number.isFinite(number) ? JSON.stringify(number) : JSON.stringify(v);
}

const escapeTags = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Lines of a value as IDEA's Pretty splits it: a run of breaks counts once, without the spaces around it or empty last lines. */
function linesOf(text: string): string[] {
  const lines = text.split(/[\r\n]+/);
  const last = lines.length - 1;
  if (!last) return lines;
  // Loops, as a pattern for the spaces before a break takes time that grows with the square of their number.
  const trimmed = lines.map((line, i) => {
    let from = 0;
    let to = line.length;
    if (i > 0) while (line[from] === " ") from++;
    if (i < last) while (to > from && line[to - 1] === " ") to--;
    return line.slice(from, to);
  });
  return trimmed.slice(0, trimmed.findLastIndex(Boolean) + 1);
}

/**
 * IDEA's Pretty: a text table. A value with line breaks takes several lines, in a column as wide as the
 * longest of them (IDEA makes it as wide as the whole value). Transposed, a column is a record of its
 * name and its values.
 */
function prettyTable(names: readonly string[], rows: ReadonlyArray<readonly Cell[]>, transpose: boolean): string {
  const head = names.map(linesOf);
  const body = rows.map((r) => names.map((_, i) => linesOf(r[i] ?? "null")));
  const records = transpose ? head.map((name, i) => [name, ...body.map((r) => r[i]!)]) : [head, ...body];
  const longest = (texts: ReadonlyArray<string | readonly string[]>) =>
    texts.reduce((n, t) => Math.max(n, t.length), 0);
  const widths = (records[0] ?? []).map((_, i) => longest(records.flatMap((cells) => cells[i]!)));
  const texts = records.map((cells) => {
    // A value that is only a line break has no lines, but its record is still one.
    const height = Math.max(1, longest(cells));
    const line = (_: unknown, n: number) =>
      `|${cells.map((lines, i) => `${(lines[n] ?? "").padEnd(widths[i]!)}|`).join("")}\n`;
    return Array.from({ length: height }, line).join("");
  });
  const [first = "", ...others] = widths.map((width) => "-".repeat(width));
  if (transpose) {
    const border = `+${[first, ...(others.length ? [others.join("-")] : [])].join("+")}+\n`;
    return [...texts.map((text) => border + text), border].join("");
  }
  const border = `+${[first, ...others].join("+")}+\n`;
  return [border, texts[0], ...(rows.length ? [border, ...texts.slice(1)] : []), border].join("");
}

/** A number as Python reads it: a leading zero makes `02134` a syntax error there. */
const PYTHON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?(e[+-]?\d+)?$/i;

/**
 * IDEA's Python-DataFrame, but for two things that lose data there. Line breaks and NUL are escaped, as Python ends
 * a text at the first and reads no file with the second. When a column name repeats, the data is a list of rows, as
 * a dictionary keeps one column per name.
 */
function pythonDataFrame(d: ExportData, numeric: readonly boolean[]): string {
  const text = (s: string) => {
    const quoted = s.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
    return `'${quoted.replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\0", "\\x00")}'`;
  };
  const list = (items: readonly string[]) => `[${items.join(", ")}]`;
  const booleans = d.columns.map((c) => isBooleanType(c.type, d.driver));
  const literal = (v: Cell, col: number) => {
    if (v === null) return "None";
    if (booleans[col] && (v === "true" || v === "false")) return v === "true" ? "True" : "False";
    return (booleans[col] || numeric[col]) && PYTHON_NUMBER.test(v) ? v : text(v);
  };
  const names = d.columns.map((c) => text(c.name));
  const rows = shownRows(d).map((r) => names.map((_, col) => literal(r[col] ?? null, col)));
  const script = (data: string, options = "") =>
    `import pandas as pd\n\ndata = ${data}\ndf = pd.DataFrame(data${options})\n`;
  if (repeatedName(names) !== undefined) return script(list(rows.map((r) => list(r))), `, columns=${list(names)}`);
  const columns = names.map((name, col) => `${name}: ${list(rows.map((r) => r[col]!))}`);
  return script(`{${columns.join(", ")}}`);
}

/** Whether a value parses as the content of an element, so that it cannot end that element or break the document. */
const isXmlContent = (text: string) =>
  !new DOMParser().parseFromString(`<value>${text}</value>`, "application/xml").querySelector("parsererror");

/** What XML 1.0 has no way to write, not even as a character reference; a lone surrogate is one of them. */
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

/**
 * IDEA's XML: NULL is the text `null`, and a value that is well-formed XML already goes in as it is (IDEA does
 * not check that it is). Transposed, an element per column holds its value of every row.
 */
function xmlDocument(d: ExportData, transpose: boolean): string {
  const rows = shownRows(d);
  for (const [i, r] of rows.entries())
    for (const [col, v] of r.entries()) {
      const code = NOT_XML.exec(v ?? "")?.[0].charCodeAt(0);
      if (code === undefined) continue;
      const row = d.rowNumber?.(i) ?? i + 1;
      const hex = code.toString(16).toUpperCase().padStart(4, "0");
      throw new Error(
        tx`Row ${row}, column '${d.columns[col]!.name}' holds a character that XML cannot contain (U+${hex}).`,
      );
    }
  const tags = d.columns.map(({ name }) => {
    const tag = name.replace(/\W/gu, "_");
    return /^[a-z]/i.test(tag) ? tag : `_${tag}`;
  });
  // A parser reads a carriage return as a line feed, unless it is written as a reference.
  const content = (v: string) =>
    v.startsWith("<") && v.endsWith(">") && (v.includes("</") || v.includes("/>")) && isXmlContent(v)
      ? v
      : escapeTags(v).replaceAll("'", "&#39;").replaceAll('"', "&quot;").replaceAll("\r", "&#13;");
  const element = (tag: string, children: readonly string[], values: readonly Cell[]) => [
    `<${tag}>`,
    ...children.map((child, i) => `  <${child}>${content(values[i] ?? "null")}</${child}>`),
    `</${tag}>`,
  ];
  const rowTags = rows.map((_, i) => `row${i + 1}`);
  const lines = transpose
    ? tags.flatMap((tag, col) =>
        element(
          tag,
          rowTags,
          rows.map((r) => r[col] ?? null),
        ),
      )
    : rows.flatMap((r) => element("row", tags, r));
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<data>", ...lines, "</data>", ""].join("\n");
}

/** Those of the columns `cols` that an INSERT or UPDATE writes: all but the `skipped` ones. */
function writtenColumns(d: ExportData, cols: readonly number[], skipped: readonly DbColumnGeneration[]): number[] {
  const isOf = (generation: DbColumnGeneration) => (col: number) => d.columns[col]!.generation === generation;
  const written = cols.filter((col) => !skipped.some((generation) => isOf(generation)(col)));
  if (written.length || !cols.length || !d.rows.length) return written;
  const switches = COLUMN_SKIPS.filter(({ generation }) => cols.some(isOf(generation))).map(({ label }) => tx(label));
  throw new Error(tx`No column is left to write. Skipped by: ${switches.join(", ")}.`);
}

/** The data an INSERT writes: without the skipped columns. */
function insertedData(d: ExportData, skipped: readonly DbColumnGeneration[]): ExportData {
  const cols = writtenColumns(d, [...d.columns.keys()], skipped);
  return { ...d, columns: cols.map((i) => d.columns[i]!), rows: d.rows.map((r) => cols.map((i) => r[i] ?? null)) };
}

/** The rows in a format of the user's own, which need not be saved yet. Its row header has the grid's row numbers. */
export function ownFormatText(
  own: CsvFormat,
  d: ExportData,
  options: ExportOptions = exportOptions(ownEntry(own)),
): string {
  const t = laidOut(d, options, d.rowNumber);
  return toSeparated(own.valueSeparator, t.head, t.rows, own);
}

export function exportData(
  format: ExportFormat,
  data: ExportData,
  options: ExportOptions = exportOptions(entryOf(format)),
  skipped: readonly DbColumnGeneration[] = skippedColumns(),
): string {
  const d = format === "sql" || format === "sqlMultirow" ? insertedData(data, skipped) : data;
  const names = d.columns.map((c) => c.name);
  const numeric = d.columns.map((c, i) =>
    isNumericColumn(
      c.type,
      d.rows.slice(0, 50).map((r) => r[i] ?? null),
    ),
  );
  switch (format) {
    case "csv": {
      const t = laidOut(d, options);
      return toCsv(t.head, t.rows);
    }
    case "tsv": {
      const t = laidOut(d, options);
      return toTsv(t.head, t.rows);
    }
    case "json": {
      const rows = shownRows(d).map((r) => {
        const cells = Object.fromEntries(names.map((n, i) => [n, jsonCell(r[i] ?? null, numeric[i]!)]));
        const members = Object.entries(cells).map(([name, value]) => `    ${JSON.stringify(name)}: ${value}`);
        return members.length ? `  {\n${members.join(",\n")}\n  }` : "  {}";
      });
      return rows.length ? `[\n${rows.join(",\n")}\n]` : "[]";
    }
    case "sqlMultirow":
      return multirowInsert(d, numeric);
    case "sql":
    case "sqlUpdates":
    case "sqlDeletes":
    case "where":
      return sqlStatements(format, d, numeric, skipped);
    case "html": {
      const { head, rows } = laidOut(d, options);
      // Escape values and column names so browsers render query results as text.
      const rowHtml = (row: readonly Cell[], tag: "th" | "td") => {
        const cells = row.map((value) => `<${tag}>${escapeTags(value ?? "")}</${tag}>`);
        return `<tr>${cells.join("")}</tr>`;
      };
      const lines = ["<table>"];
      if (head) lines.push(`<thead>${rowHtml(head, "th")}</thead>`);
      lines.push("<tbody>");
      for (const row of rows) lines.push(rowHtml(row, "td"));
      return [...lines, "</tbody>", "</table>"].join("\n");
    }
    case "markdown": {
      // A pipe needs an odd number of backslashes. Double the literal ones before escaping the pipe.
      const cell = (v: Cell) =>
        (v ?? "")
          .replace(/\\+/g, (run, at: number, text: string) => (text[at + run.length] === "|" ? run + run : run))
          .replace(/\|/g, "\\|")
          .replace(/\r\n?|\n/g, " ");
      const t = laidOut(d, options);
      const width = t.head?.length ?? t.rows[0]?.length ?? 0;
      // A Markdown table always has a header row: blank when left out.
      const head = t.head ?? Array.from({ length: width }, () => "");
      const align =
        options.transpose || t.head === null
          ? head.map(() => "---")
          : [...(options.rowHeader ? ["--:"] : []), ...numeric.map((n) => (n ? "--:" : "---"))];
      return [head.map(cell), align, ...t.rows.map((r) => r.map(cell))].map((r) => `| ${r.join(" | ")} |`).join("\n");
    }
    case "onerow":
      return toOneRow(d.rows, literals(d, numeric));
    case "pretty":
      return prettyTable(names, shownRows(d), options.transpose);
    case "python":
      return pythonDataFrame(d, numeric);
    case "xml":
      return xmlDocument(d, options.transpose);
    default: {
      // The type check asks for a case for any other format.
      const delimited: "pipe" | "semicolon" | OwnFormat = format;
      const { own, separator } = entryOf(delimited);
      if (own) return ownFormatText(own, d, options);
      const t = laidOut(d, options);
      return toSeparated(separator!, t.head, t.rows);
    }
  }
}

/** A WHERE clause of the selected cells: one column uses IN, multiple columns OR their row conditions. */
export function selectionWhere(d: ExportData, rows: readonly number[], cols: readonly number[]): string {
  const picked = rows.flatMap((row) => (d.rows[row] ? [d.rows[row]] : []));
  const selected = cols.filter((col) => d.columns[col]);
  if (!picked.length || !selected.length) return "";
  const numeric = d.columns.map((c, i) =>
    isNumericColumn(
      c.type,
      d.rows.slice(0, 50).map((r) => r[i] ?? null),
    ),
  );
  const ident = (col: number) => quoteIdent(d.columns[col]!.name, d.driver);
  const literal = literals(d, numeric);
  const comparison = (row: readonly Cell[], col: number) =>
    row[col] == null ? `${ident(col)} IS NULL` : `${ident(col)} = ${literal(row[col], col)}`;

  if (selected.length === 1) {
    const col = selected[0]!;
    const values = [...new Set(picked.map((row) => row[col] ?? null))];
    if (values.length === 1) return `WHERE ${comparison(picked[0]!, col)}`;
    const nonNull = values.filter((value): value is string => value !== null);
    const parts = [
      ...(nonNull.length === 1
        ? [`${ident(col)} = ${literal(nonNull[0], col)}`]
        : nonNull.length
          ? [`${ident(col)} IN (${nonNull.map((value) => literal(value, col)).join(", ")})`]
          : []),
      ...(values.includes(null) ? [`${ident(col)} IS NULL`] : []),
    ];
    return `WHERE ${parts.join(" OR ")}`;
  }

  const conditions = picked.map((row) => selected.map((col) => comparison(row, col)).join(" AND "));
  return conditions.length === 1 ? `WHERE ${conditions[0]}` : `WHERE ${conditions.map((c) => `(${c})`).join(" OR ")}`;
}

/**
 * An INSERT up to its values. A result with a column name that repeats has none: SQLite accepts such a
 * statement and stores only one of the two values.
 */
function insertInto(d: ExportData): string {
  const names = d.columns.map((c) => c.name);
  const name = repeatedName(names, (n) => columnKey(n, d.driver));
  if (name !== undefined)
    throw new Error(
      tx`More than one column is named '${name}', and an INSERT sets a column only once. Rename them in the query with AS.`,
    );
  const ident = (n: string) => quoteIdent(n, d.driver);
  return `INSERT INTO ${d.target ?? ident(d.table)} (${names.map(ident).join(", ")})`;
}

/**
 * IDEA's SQL-Insert-Multirow: one INSERT with a tuple per row. Unlike SQL Inserts, booleans are words
 * (SQL Server has none, so its `bit` stays quoted) and every other SQL Server text is Unicode.
 */
function multirowInsert(d: ExportData, numeric: readonly boolean[]): string {
  const insert = insertInto(d);
  const booleans = d.columns.map((c) => isBooleanType(c.type, d.driver));
  const literal = literals(
    d,
    numeric.map((n, i) => n || booleans[i]!),
  );
  const sqlServer = d.driver === "sqlServer";
  const cell = (v: Cell, col: number) => {
    const text = literal(v, col);
    if (booleans[col]) return !sqlServer && (v === "true" || v === "false") ? v : text;
    return sqlServer && text.startsWith("'") ? `N${text}` : text;
  };
  const tuples = shownRows(d).map((r) => `(${r.map(cell).join(", ")})`);
  return tuples.length ? `${insert}\nVALUES  ${tuples.join(",\n        ")};` : ";";
}

/**
 * SQL Inserts, Updates, Deletes and the Where Clause of the rows, one statement per row in
 * their order. A row is identified by its primary key columns; with none known, by every
 * column, which the text says first.
 */
function sqlStatements(
  format: ExportFormat,
  d: ExportData,
  numeric: readonly boolean[],
  skipped: readonly DbColumnGeneration[],
): string {
  const literal = literals(d, numeric);
  if (format === "sql") {
    const insert = insertInto(d);
    return d.rows.map((r) => `${insert} VALUES (${r.map(literal).join(", ")});`).join("\n");
  }
  const names = d.columns.map((c) => quoteIdent(c.name, d.driver));
  const table = d.target ?? quoteIdent(d.table, d.driver);
  const keys = d.columns.flatMap((c, i) => (c.primaryKey ? [i] : []));
  const match = keys.length ? keys : names.map((_, i) => i);
  const where = (r: readonly Cell[]) =>
    match.map((i) => (r[i] == null ? `${names[i]} IS NULL` : `${names[i]} = ${literal(r[i], i)}`)).join(" AND ");
  const note = keys.length || !d.rows.length ? "" : "-- No primary key is known: rows are matched on every column.\n";
  if (format === "where") {
    if (!d.rows.length) return "";
    const body = d.rows.length === 1 ? where(d.rows[0]!) : d.rows.map((r) => `(${where(r)})`).join(" OR ");
    return `${note}WHERE ${body}`;
  }
  const originals = d.originalRows ?? d.rows;
  if (format === "sqlDeletes") return note + originals.map((r) => `DELETE FROM ${table} WHERE ${where(r)};`).join("\n");
  // Updates set the other columns (every column when no key is known or all are keys).
  const others =
    keys.length < names.length && keys.length ? names.flatMap((_, i) => (keys.includes(i) ? [] : [i])) : match;
  const set = writtenColumns(d, others, skipped);
  return (
    note +
    d.rows
      .map(
        (r, index) =>
          `UPDATE ${table} SET ${set.map((i) => `${names[i]} = ${literal(r[i], i)}`).join(", ")} WHERE ${where(originals[index]!)};`,
      )
      .join("\n")
  );
}
