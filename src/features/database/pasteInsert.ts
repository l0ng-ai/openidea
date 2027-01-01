/**
 * Copy as SQL INSERT writes one statement per row; pasting one into a new grid
 * row maps its named columns back to pending edits without running SQL.
 */
import type { DbDriver } from "@/platform/ipc";
import type { Cell } from "./model";

export type InsertPaste = { kind: "none" } | { kind: "invalid" } | { kind: "row"; values: Map<string, Cell> };

const BACKSLASH_DRIVERS: ReadonlySet<DbDriver> = new Set(["mysql", "clickhouse", "snowflake"]);
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i;
const WORD = /^[A-Za-z_][A-Za-z0-9_$]*/;
const HEX = /^(?:[0-9a-f]{2})*$/i;

class Cursor {
  i = 0;
  constructor(
    readonly text: string,
    readonly driver: DbDriver,
  ) {}

  skipSpace() {
    while (this.i < this.text.length && /\s/.test(this.text[this.i]!)) this.i++;
  }

  atEnd() {
    return this.i >= this.text.length;
  }

  take(char: string): boolean {
    this.skipSpace();
    if (this.text[this.i] !== char) return false;
    this.i++;
    return true;
  }

  keyword(word: string): boolean {
    this.skipSpace();
    const end = this.i + word.length;
    if (this.text.slice(this.i, end).toUpperCase() !== word) return false;
    const next = this.text[end];
    if (next !== undefined && /[A-Za-z0-9_$]/.test(next)) return false;
    this.i = end;
    return true;
  }

  ident(): string | null {
    this.skipSpace();
    const quote = this.text[this.i];
    if (quote === undefined) return null;
    if (quote === '"' || quote === "`" || quote === "[") {
      if (quote === '"' && this.driver === "mysql") return null;
      if (quote === "`" && this.driver !== "mysql" && this.driver !== "clickhouse" && this.driver !== "sqlite")
        return null;
      if (quote === "[" && this.driver !== "sqlite" && this.driver !== "sqlServer") return null;
      const close = quote === "[" ? "]" : quote;
      let out = "";
      this.i++;
      while (this.i < this.text.length) {
        const ch = this.text[this.i]!;
        if (ch === close) {
          if ((close !== "]" || this.driver === "sqlServer") && this.text[this.i + 1] === close) {
            out += close;
            this.i += 2;
            continue;
          }
          this.i++;
          return out;
        }
        if (this.driver === "clickhouse" && close === '"' && ch === "\\") {
          const next = this.text[this.i + 1];
          if (next === undefined || !/["'`\\]/.test(next)) return null;
          out += next;
          this.i += 2;
          continue;
        }
        out += ch;
        this.i++;
      }
      return null;
    }
    const word = WORD.exec(this.text.slice(this.i));
    if (!word) return null;
    this.i += word[0].length;
    return word[0];
  }

  chain(maxParts: number): string[] | null {
    const first = this.ident();
    if (first === null) return null;
    const parts = [first];
    while (true) {
      this.skipSpace();
      if (this.text[this.i] !== ".") break;
      this.i++;
      if (parts.length >= maxParts) return null;
      const part = this.ident();
      if (part === null) return null;
      parts.push(part);
    }
    return parts;
  }

  string(): string | null {
    if (this.text[this.i] !== "'") return null;
    this.i++;
    let out = "";
    while (this.i < this.text.length) {
      const ch = this.text[this.i]!;
      if (ch === "'") {
        if (this.text[this.i + 1] === "'") {
          out += "'";
          this.i += 2;
          continue;
        }
        this.i++;
        return out;
      }
      if (ch === "\\" && BACKSLASH_DRIVERS.has(this.driver)) {
        if (this.text[this.i + 1] !== "\\") return null;
        out += "\\";
        this.i += 2;
        continue;
      }
      out += ch;
      this.i++;
    }
    return null;
  }

  value(): { value: Cell } | null {
    this.skipSpace();
    if (this.keyword("NULL")) return { value: null };
    const ch = this.text[this.i];
    const unicode = this.driver === "sqlServer" && ch === "N" && this.text[this.i + 1] === "'";
    if (ch === "'" || unicode) {
      if (unicode) this.i++;
      const value = this.string();
      return value === null ? null : { value };
    }
    if ((ch === "X" || ch === "x") && this.text[this.i + 1] === "'") {
      const end = this.text.indexOf("'", this.i + 2);
      if (end < 0) return null;
      const hex = this.text.slice(this.i + 2, end);
      if (!HEX.test(hex)) return null;
      this.i = end + 1;
      return { value: `0x${hex}` };
    }
    if (this.driver === "sqlServer" && ch === "0" && (this.text[this.i + 1] === "x" || this.text[this.i + 1] === "X")) {
      let end = this.i + 2;
      while (end < this.text.length && /[0-9a-f]/i.test(this.text[end]!)) end++;
      const literal = this.text.slice(this.i, end);
      if (!/^0x(?:[0-9a-f]{2})*$/i.test(literal)) return null;
      this.i = end;
      return { value: literal };
    }
    const number = DECIMAL.exec(this.text.slice(this.i));
    if (!number || !Number.isFinite(Number(number[0]))) return null;
    this.i += number[0].length;
    return { value: number[0] };
  }
}

function parseTarget(text: string, driver: DbDriver): string[] | null {
  const cursor = new Cursor(text, driver);
  const parts = cursor.chain(3);
  if (!parts) return null;
  cursor.skipSpace();
  return cursor.atEnd() ? parts : null;
}

function sameParts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

/**
 * `none` when `text` is not Copy as INSERT shape (CSV/TSV, plain text, or no
 * table target and column list, for the normal paste); `invalid` for malformed
 * statements, other tables, unknown or repeated columns and multiple
 * statements; `row` with the named values.
 */
export function parseInsertPaste(
  text: string,
  driver: DbDriver,
  target: string,
  columnNames: readonly string[],
): InsertPaste {
  const cursor = new Cursor(text, driver);
  if (!cursor.keyword("INSERT") || !cursor.keyword("INTO")) return { kind: "none" };
  const actualTarget = cursor.chain(3);
  if (!actualTarget) return { kind: "none" };
  cursor.skipSpace();
  if (cursor.text[cursor.i] !== "(") return { kind: "none" };
  const expectedTarget = parseTarget(target, driver);
  if (!expectedTarget || !sameParts(actualTarget, expectedTarget)) return { kind: "invalid" };
  cursor.take("(");
  const columns: string[] = [];
  if (!cursor.take(")")) {
    while (true) {
      const name = cursor.ident();
      if (name === null) return { kind: "invalid" };
      columns.push(name);
      if (cursor.take(")")) break;
      if (!cursor.take(",")) return { kind: "invalid" };
    }
  }
  if (!columns.length) return { kind: "invalid" };
  if (!cursor.keyword("VALUES") || !cursor.take("(")) return { kind: "invalid" };
  const values: Cell[] = [];
  if (!cursor.take(")")) {
    while (true) {
      const value = cursor.value();
      if (!value) return { kind: "invalid" };
      values.push(value.value);
      if (cursor.take(")")) break;
      if (!cursor.take(",")) return { kind: "invalid" };
    }
  }
  if (!cursor.take(";") || values.length !== columns.length) return { kind: "invalid" };
  cursor.skipSpace();
  if (!cursor.atEnd()) return { kind: "invalid" };
  const available = new Set(columnNames);
  const mapped = new Map<string, Cell>();
  for (let i = 0; i < columns.length; i++) {
    const name = columns[i]!;
    if (mapped.has(name) || !available.has(name)) return { kind: "invalid" };
    mapped.set(name, values[i]!);
  }
  return { kind: "row", values: mapped };
}
