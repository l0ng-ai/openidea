/** Grid values as SQL literals, per dialect. */
import type { DbDriver } from "@/platform/ipc";
import type { Cell } from "./model";

export type LiteralKind = "text" | "number" | "binary";

/** A decimal number every dialect reads, unlike JavaScript's `Number` (`""`, `0x10`). */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** The bytes of a binary column, as the grid shows them. */
const HEX = /^0x(?:[0-9a-f]{2})*$/i;

/**
 * The column types whose bytes the backend sends as `0x…`. Not Oracle's (the grid holds only
 * the start of a BLOB) or Snowflake's; PostgreSQL's `\x…` is the text of a bytea literal.
 */
const BINARY_TYPE: Partial<Record<DbDriver, RegExp>> = {
  sqlite: /blob/i,
  mysql: /blob|binary/i,
  sqlServer: /bin(ary)?\b|image|rowversion|^timestamp$/i,
};

export function literalKind(driver: DbDriver | undefined, type: string, numeric: boolean): LiteralKind {
  if (numeric) return "number";
  return driver && BINARY_TYPE[driver]?.test(type) ? "binary" : "text";
}

/**
 * Text is quoted as the backend's `quote_literal` does: MySQL, ClickHouse and Snowflake read
 * backslash escapes (MySQL unless `NO_BACKSLASH_ESCAPES` is on, which neither side checks).
 */
export function sqlLiteral(v: Cell, driver: DbDriver | undefined, kind: LiteralKind = "text"): string {
  if (v === null) return "NULL";
  if (kind === "number" && DECIMAL.test(v) && Number.isFinite(Number(v))) return v;
  if (kind === "binary" && HEX.test(v)) return driver === "sqlServer" ? v : `X'${v.slice(2)}'`;
  if (driver === "sqlite" && v.includes("\u0000"))
    return v
      .split("\u0000")
      .map((part) => `'${part.replace(/'/g, "''")}'`)
      .join(" || char(0) || ");
  const backslash = driver === "mysql" || driver === "clickhouse" || driver === "snowflake";
  const prefix = driver === "sqlServer" && /[^\p{ASCII}]/u.test(v) ? "N" : "";
  return `${prefix}'${(backslash ? v.replace(/\\/g, "\\\\") : v).replace(/'/g, "''")}'`;
}
