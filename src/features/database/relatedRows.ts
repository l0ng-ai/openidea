/**
 * DataGrip's Go to Related Rows: from a row of a table, the rows its foreign keys point to
 * (referenced) and the rows whose foreign keys point to it (referencing), as a WHERE filter
 * on the other table.
 */
import type { DbDriver, DbForeignKey } from "@/platform/ipc";
import type { Cell } from "./model";
import { quoteIdent } from "./sql/complete";
import { literalKind, sqlLiteral } from "./sqlLiteral";

export interface RelatedRows {
  /** Table the rows are in. */
  schema: string;
  table: string;
  /** Its columns the filter compares, in key order: the name the menu shows. */
  columns: string[];
  direction: "referenced" | "referencing";
  /** WHERE matching the row; null when a key value is NULL, so no row can match. */
  where: string | null;
}

const NUMERIC = /int|numeric|decimal|number|float|double|real|money|serial/i;

/**
 * The related rows of one row of `schema.table`: `keys` are the source's foreign keys, `value`
 * reads the row's cell of a column (undefined when the grid doesn't show it), `type` its type.
 */
export function relatedRows(
  schema: string,
  table: string,
  keys: readonly DbForeignKey[],
  value: (column: string) => Cell | undefined,
  type: (column: string) => string,
  driver: DbDriver | undefined,
): RelatedRows[] {
  const where = (targetColumns: string[], from: string[]): string | null | undefined => {
    const values = from.map(value);
    if (values.some((v) => v === undefined)) return undefined;
    if (values.some((v) => v === null)) return null;
    return targetColumns
      .map((c, i) => {
        const kind = literalKind(driver, type(from[i]!), NUMERIC.test(type(from[i]!)));
        return `${quoteIdent(c, driver ?? "sqlite")} = ${sqlLiteral(values[i]!, driver, kind)}`;
      })
      .join(" AND ");
  };
  const out: RelatedRows[] = [];
  for (const k of keys) {
    if (k.schema === schema && k.table === table) {
      const w = where(k.refColumns, k.columns);
      if (w !== undefined)
        out.push({ schema: k.refSchema, table: k.refTable, columns: k.refColumns, direction: "referenced", where: w });
    }
  }
  for (const k of keys) {
    if (k.refSchema === schema && k.refTable === table) {
      const w = where(k.columns, k.refColumns);
      if (w !== undefined)
        out.push({ schema: k.schema, table: k.table, columns: k.columns, direction: "referencing", where: w });
    }
  }
  return out;
}
