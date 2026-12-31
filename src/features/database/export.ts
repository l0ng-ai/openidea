/**
 * Result-set export formats (IDEA's data extractors): CSV, TSV, JSON, SQL
 * INSERT statements, a Markdown table and One-Row (all values on one `, ` list).
 * Values arrive as text; numeric columns are written unquoted where the format
 * distinguishes them.
 */
import type { DbCompletion, DbDriver } from "@/platform/ipc";
import { jsonNumber } from "@/platform/losslessJson";
import { cellFormat } from "./cellEditors";
import { isNumericColumn, toCsv, toOneRow, toTsv, type Cell } from "./model";
import { analyze } from "./sql/analyze";
import { quoteIdent } from "./sql/complete";
import { lex } from "./sql/lexer";
import { findTable } from "./sql/resolve";
import { literalKind, sqlLiteral } from "./sqlLiteral";

export type ExportFormat =
  | "csv"
  | "tsv"
  | "html"
  | "json"
  | "sql"
  | "sqlUpdates"
  | "sqlDeletes"
  | "where"
  | "markdown"
  | "onerow";

/** The formats written as SQL (highlighted as SQL in the Export Data preview). */
export const SQL_FORMATS: ReadonlySet<ExportFormat> = new Set(["sql", "sqlUpdates", "sqlDeletes", "where"]);

export const EXPORT_FORMATS: ReadonlyArray<{ id: ExportFormat; label: string; extension: string }> = [
  { id: "csv", label: "CSV", extension: "csv" },
  { id: "tsv", label: "TSV", extension: "tsv" },
  { id: "html", label: "HTML", extension: "html" },
  { id: "json", label: "JSON", extension: "json" },
  { id: "sql", label: "SQL Inserts", extension: "sql" },
  { id: "sqlUpdates", label: "SQL Updates", extension: "sql" },
  { id: "sqlDeletes", label: "SQL Deletes", extension: "sql" },
  { id: "where", label: "Where Clause", extension: "sql" },
  { id: "markdown", label: "Markdown", extension: "md" },
  { id: "onerow", label: "One-Row", extension: "txt" },
];

export interface ExportData {
  /** `primaryKey` columns identify a row in SQL Updates, SQL Deletes and Where Clause. */
  columns: ReadonlyArray<{ name: string; type: string; primaryKey?: boolean }>;
  rows: ReadonlyArray<readonly Cell[]>;
  /** Stored values for UPDATE/DELETE predicates when the selection includes pending edits. */
  originalRows?: ReadonlyArray<readonly Cell[]>;
  /** The exported table's name (the query's table, when it reads one). */
  table: string;
  /** The table as SQL statements name it, qualified and quoted; `table` quoted by default. */
  target?: string;
  driver: DbDriver;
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

/** The Export Data dialog's options (CSV, TSV and Markdown; JSON and SQL keep their shape). */
export interface ExportOptions {
  columnHeader: boolean;
  rowHeader: boolean;
  transpose: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = { columnHeader: true, rowHeader: false, transpose: false };

/** The rows as the grid shows them, for the formats read as data; the SQL formats and One-Row write the stored values. */
function shownRows(d: ExportData): Cell[][] {
  const formats = d.columns.map((c) => cellFormat(c.type, d.driver));
  return d.rows.map((r) => r.map((v, i) => (v === null ? v : (formats[i]?.(v) ?? v))));
}

/** Header and rows of a delimited export after the row header / transpose options. */
function laidOut(d: ExportData, o: ExportOptions): { head: string[] | null; rows: Cell[][] } {
  let head = d.columns.map((c) => c.name);
  let rows = shownRows(d);
  if (o.rowHeader) {
    head = ["#", ...head];
    rows = rows.map((r, i) => [String(i + 1), ...r]);
  }
  if (!o.transpose) return { head: o.columnHeader ? head : null, rows };
  return { head: null, rows: head.map((h, c) => [...(o.columnHeader ? [h] : []), ...rows.map((r) => r[c] ?? null)]) };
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

export function exportData(
  format: ExportFormat,
  d: ExportData,
  options: ExportOptions = DEFAULT_EXPORT_OPTIONS,
): string {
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
    case "sql":
    case "sqlUpdates":
    case "sqlDeletes":
    case "where":
      return sqlStatements(format, d, numeric);
    case "html": {
      const { head, rows } = laidOut(d, options);
      // Escape values and column names so browsers render query results as text.
      const rowHtml = (row: readonly Cell[], tag: "th" | "td") => {
        const cells = row.map((value) => {
          const text = (value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
          return `<${tag}>${text}</${tag}>`;
        });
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
 * SQL Inserts, Updates, Deletes and the Where Clause of the rows, one statement per row in
 * their order. A row is identified by its primary key columns; with none known, by every
 * column, which the text says first.
 */
function sqlStatements(format: ExportFormat, d: ExportData, numeric: readonly boolean[]): string {
  const ident = (name: string) => quoteIdent(name, d.driver);
  const names = d.columns.map((c) => ident(c.name));
  const literal = literals(d, numeric);
  const table = d.target ?? ident(d.table);
  if (format === "sql")
    return d.rows
      .map((r) => `INSERT INTO ${table} (${names.join(", ")}) VALUES (${r.map(literal).join(", ")});`)
      .join("\n");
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
  const set =
    keys.length < names.length && keys.length ? names.flatMap((_, i) => (keys.includes(i) ? [] : [i])) : match;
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
