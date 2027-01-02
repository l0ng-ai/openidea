/**
 * SQL that the Database tree's object actions run or paste (IDEA: Rename,
 * Drop, Truncate, SQL Scripts › …, Modify Table, Copy Reference), per dialect.
 * Pure functions.
 */
import type {
  DbCheckInfo,
  DbColumnInfo,
  DbDriver,
  DbForeignKey,
  DbIndexInfo,
  DbKeyKind,
  DbPersistence,
  DbReferentialAction,
  DbTableDetails,
  DbTableGrant,
} from "@/platform/ipc";
import { isReserved } from "./sql/dialect";

export function quoteIdent(driver: DbDriver, name: string): string {
  if (driver === "clickhouse") return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  if (driver === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  if (driver === "sqlServer") return `[${name.replace(/]/g, "]]")}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quotes only when needed: lower-case (PostgreSQL) / UPPER-case (Oracle, Snowflake) / plain words stay bare, like IDEA's SQL. */
export function ident(driver: DbDriver, name: string): string {
  const plain =
    driver === "postgres"
      ? /^[a-z_][a-z0-9_$]*$/
      : // Oracle and Snowflake fold unquoted names to upper case.
        driver === "oracle" || driver === "snowflake"
        ? /^[A-Z_][A-Z0-9_$]*$/
        : driver === "clickhouse"
          ? /^[A-Za-z_][A-Za-z0-9_]*$/
          : /^[A-Za-z_][A-Za-z0-9_$]*$/;
  const reserved = RESERVED.has(name.toUpperCase()) || (driver === "snowflake" && isReserved(name, driver));
  return plain.test(name) && !reserved ? name : quoteIdent(driver, name);
}

const RESERVED = new Set(
  (
    "ALL AND AS ASC BETWEEN BY CASE CHECK COLUMN CONSTRAINT CREATE CROSS DEFAULT DELETE DESC DISTINCT DROP " +
    "ELSE END EXISTS FOREIGN FROM FULL GROUP HAVING IN INDEX INNER INSERT INTO IS JOIN KEY LEFT LIKE LIMIT NOT " +
    "NULL OFFSET ON OR ORDER OUTER PRIMARY REFERENCES RIGHT SELECT SET TABLE THEN TO UNION UNIQUE UPDATE USER " +
    "USING VALUES VIEW WHEN WHERE WITH"
  ).split(" "),
);

/** `schema.name`; SQLite's `main` and an empty schema are left out. */
export function qualifiedName(driver: DbDriver, schema: string, name: string): string {
  if (!schema || (driver === "sqlite" && schema === "main")) return ident(driver, name);
  return `${ident(driver, schema)}.${ident(driver, name)}`;
}

export type DbObjectKind =
  | "table"
  | "foreignTable"
  | "view"
  | "materializedView"
  | "column"
  | "index"
  | "schema"
  | "function"
  | "procedure"
  | "package"
  | "trigger"
  | "sequence";

/** A schema object of a data source, as the tree actions see it. */
export interface DbObjectRef {
  kind: DbObjectKind;
  schema: string;
  /** Table / view / index / schema / routine / trigger / sequence name; the column's table for a column. */
  name: string;
  /** Column name (kind `column`). */
  column?: string;
  /** The constraint holding the column's default, which SQL Server drops with the column. */
  defaultConstraint?: string;
  /** Table of an index or trigger (MySQL drops an index `ON` its table, PostgreSQL a trigger). */
  table?: string;
  /** Argument types of a PostgreSQL routine (tells overloads apart). */
  arguments?: string;
}

/** IDEA's Copy Reference: the object's qualified name. */
export function reference(driver: DbDriver, o: DbObjectRef): string {
  if (o.kind === "schema") return ident(driver, o.name);
  const q = qualifiedName(driver, o.schema, o.name);
  return o.kind === "column" && o.column ? `${q}.${ident(driver, o.column)}` : q;
}

/** Copy Reference of a column: catalog.schema.table.column with an attached catalog, else the tree's reference. */
export function columnReference(
  driver: DbDriver,
  schema: string,
  table: string,
  column: string,
  catalog?: string,
): string {
  if (!catalog) return reference(driver, { kind: "column", schema, name: table, column });
  return [catalog, schema, table, column]
    .filter((part) => part !== "")
    .map((part) => quoteIdent(driver, part))
    .join(".");
}

/** Snowflake has no indexes or triggers. */
const exists = (driver: DbDriver, o: DbObjectRef) =>
  driver !== "snowflake" || (o.kind !== "index" && o.kind !== "trigger");

/** The schema of the Oracle user a data source's `user` names: `scott` is `SCOTT`, `"scott"` stays. */
const oracleSchema = (user: string) => {
  const name = user.trim();
  return /^".+"$/.test(name) ? name.slice(1, -1) : name.toUpperCase();
};

/** MongoDB data sources can only be browsed so far: no console, table data, DDL or changes. */
export const runsSql = (driver: DbDriver | undefined) => driver !== "mongodb";

/** Whether Compare Structure can read the schemas of the driver's data sources. */
export const hasComparableSchemas = (driver: DbDriver | undefined) => runsSql(driver) && driver !== "jdbc";

/** `user` is the data source's: Oracle renames a view only in the connected user's own schema. */
export const canRename = (driver: DbDriver, o: DbObjectRef, user = "") =>
  driver !== "jdbc" &&
  runsSql(driver) &&
  (o.kind === "table" ||
    o.kind === "foreignTable" ||
    o.kind === "column" ||
    (o.kind === "view" && driver !== "sqlite" && (driver !== "oracle" || o.schema === oracleSchema(user))) ||
    (o.kind === "index" && driver === "postgres") ||
    (o.kind === "schema" && (driver === "postgres" || driver === "snowflake")));

/** SQL Server renames with `sp_rename`, which takes the old name as a string and a bare new one. */
const spRename = (name: string, to: string, kind?: string) =>
  `exec sp_rename N${literal(name)}, N${literal(to)}${kind ? `, N${literal(kind)}` : ""};`;

/** The statement renaming `o` to `to`. */
export function renameSql(driver: DbDriver, o: DbObjectRef, to: string): string {
  const q = qualifiedName(driver, o.schema, o.name);
  // T-SQL has no ALTER … RENAME; `canRename` allows tables, views and columns here.
  if (driver === "sqlServer")
    return o.kind === "column" ? spRename(`${q}.${ident(driver, o.column ?? "")}`, to, "COLUMN") : spRename(q, to);
  switch (o.kind) {
    case "schema":
      return `alter schema ${ident(driver, o.name)} rename to ${ident(driver, to)};`;
    case "column":
      return `alter table ${q} rename column ${ident(driver, o.column ?? "")} to ${ident(driver, to)};`;
    case "index":
      return `alter index ${q} rename to ${ident(driver, to)};`;
    case "view":
      // Snowflake resolves an unqualified new name in the session's schema: a rename could move the object.
      if (driver === "snowflake") return `alter view ${q} rename to ${qualifiedName(driver, o.schema, to)};`;
      if (driver === "postgres") return `alter view ${q} rename to ${ident(driver, to)};`;
      // Oracle's RENAME takes no schema.
      if (driver === "oracle") return `rename ${ident(driver, o.name)} to ${ident(driver, to)};`;
      return `rename table ${q} to ${qualifiedName(driver, o.schema, to)};`;
    default:
      if (driver === "mysql" || driver === "clickhouse")
        return `rename table ${q} to ${qualifiedName(driver, o.schema, to)};`;
      if (driver === "snowflake") return `alter table ${q} rename to ${qualifiedName(driver, o.schema, to)};`;
      return `alter table ${q} rename to ${ident(driver, to)};`;
  }
}

export interface DropOptions {
  ifExists: boolean;
  /** PostgreSQL `CASCADE`. */
  cascade: boolean;
}

export const canDrop = (driver: DbDriver, o: DbObjectRef) =>
  driver !== "jdbc" &&
  runsSql(driver) &&
  (driver === "clickhouse"
    ? ["table", "view", "materializedView", "column", "schema"].includes(o.kind)
    : !(o.kind === "schema" && driver === "sqlite") && exists(driver, o));

export const canModifyTable = (driver: DbDriver) => driver !== "clickhouse" && driver !== "jdbc" && runsSql(driver);

/** IDEA's Confirm Drop preview. */
export function dropSql(driver: DbDriver, o: DbObjectRef, opts: DropOptions): string {
  const ifExists = opts.ifExists ? "if exists " : "";
  const cascade = opts.cascade && driver === "postgres" ? " cascade" : "";
  switch (o.kind) {
    case "column":
      if (driver === "sqlServer" && o.defaultConstraint)
        return `alter table ${qualifiedName(driver, o.schema, o.name)} drop constraint ${ident(driver, o.defaultConstraint)}, column ${ident(driver, o.column ?? "")};`;
      return `alter table ${qualifiedName(driver, o.schema, o.name)} drop column ${ifExists && driver === "postgres" ? ifExists : ""}${ident(driver, o.column ?? "")}${cascade};`;
    case "index":
      if (driver === "mysql")
        return `drop index ${ident(driver, o.name)} on ${qualifiedName(driver, o.schema, o.table ?? "")};`;
      // SQL Server names an index within its table.
      if (driver === "sqlServer")
        return `drop index ${ifExists}${ident(driver, o.name)} on ${qualifiedName(driver, o.schema, o.table ?? "")};`;
      // Oracle's DROP INDEX takes no IF EXISTS.
      if (driver === "oracle") return `drop index ${qualifiedName(driver, o.schema, o.name)};`;
      return `drop index ${ifExists}${qualifiedName(driver, o.schema, o.name)}${cascade};`;
    case "schema":
      if (driver === "oracle") return `drop user ${ident(driver, o.name)} cascade;`;
      return `drop ${driver === "mysql" || driver === "clickhouse" ? "database" : "schema"} ${ifExists}${ident(driver, o.name)}${cascade};`;
    case "foreignTable":
      return `drop foreign table ${ifExists}${qualifiedName(driver, o.schema, o.name)}${cascade};`;
    case "materializedView":
      if (driver === "clickhouse") return `drop table ${ifExists}${qualifiedName(driver, o.schema, o.name)};`;
      return `drop materialized view ${ifExists}${qualifiedName(driver, o.schema, o.name)}${cascade};`;
    case "function":
    case "procedure": {
      // Snowflake, like PostgreSQL, identifies a routine by its argument types.
      const args = driver === "postgres" || driver === "snowflake" ? `(${o.arguments ?? ""})` : "";
      return `drop ${o.kind} ${ifExists}${qualifiedName(driver, o.schema, o.name)}${args}${cascade};`;
    }
    // Oracle has no DROP PACKAGE IF EXISTS before 23ai, and dropping the
    // specification drops the body with it.
    case "package":
      return `drop package ${qualifiedName(driver, o.schema, o.name)};`;
    case "trigger":
      if (driver === "postgres")
        return `drop trigger ${ifExists}${ident(driver, o.name)} on ${qualifiedName(driver, o.schema, o.table ?? "")}${cascade};`;
      return `drop trigger ${ifExists}${qualifiedName(driver, o.schema, o.name)};`;
    default:
      return `drop ${o.kind} ${ifExists}${qualifiedName(driver, o.schema, o.name)}${cascade};`;
  }
}

/** Object Actions › Truncate (SQLite has no TRUNCATE: `delete from`). */
export function truncateSql(
  driver: DbDriver,
  schema: string,
  table: string,
  opts: { restartIdentity: boolean; cascade: boolean },
): string {
  const q = qualifiedName(driver, schema, table);
  if (driver === "sqlite") return `delete from ${q};`;
  if (
    driver === "mysql" ||
    driver === "sqlServer" ||
    driver === "clickhouse" ||
    driver === "oracle" ||
    driver === "snowflake"
  )
    return `truncate table ${q};`;
  return `truncate table ${q}${opts.restartIdentity ? " restart identity" : ""}${opts.cascade ? " cascade" : ""};`;
}

export const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Options of New › Database / New › Schema; an empty or absent one is left to the server. */
export interface CreateOptions {
  owner?: string;
  template?: string;
  encoding?: string;
  tablespace?: string;
  charset?: string;
  collation?: string;
}

/** New › Database (PostgreSQL, SQL Server). */
export function createDatabaseSql(driver: DbDriver, name: string, opts: CreateOptions): string {
  const clauses: string[] = [];
  const add = (keyword: string, value: string | undefined, quote = (v: string) => ident(driver, v)) => {
    if (value?.trim()) clauses.push(`${keyword} ${quote(value.trim())}`);
  };
  if (driver === "postgres") {
    add("owner", opts.owner);
    add("template", opts.template);
    add("encoding", opts.encoding, literal);
    add("tablespace", opts.tablespace);
  } else if (driver === "sqlServer") {
    add("collate", opts.collation, (v) => v);
  }
  return `create database ${ident(driver, name)}${clauses.map((c) => ` ${c}`).join("")};`;
}

/** The database the server copies for New › Database: the chosen template on PostgreSQL, `model` on SQL Server. */
export function templateOf(driver: DbDriver, opts: CreateOptions): string {
  return driver === "sqlServer" ? "model" : opts.template?.trim() || "template1";
}

/** New › Schema; on MySQL a schema is a database, with a character set and collation instead of an owner. */
export function createSchemaSql(driver: DbDriver, name: string, opts: CreateOptions): string {
  if (driver === "mysql") {
    const charset = opts.charset?.trim() ? ` character set ${opts.charset.trim()}` : "";
    const collation = opts.collation?.trim() ? ` collate ${opts.collation.trim()}` : "";
    return `create database ${ident(driver, name)}${charset}${collation};`;
  }
  const owner = opts.owner?.trim() ? ` authorization ${ident(driver, opts.owner.trim())}` : "";
  return `create schema ${ident(driver, name)}${owner};`;
}

/**
 * Drop on a database node. `force` ends the sessions of other clients first:
 * `with (force)` on PostgreSQL 13+, single-user mode on SQL Server.
 */
export function dropDatabaseSql(driver: DbDriver, name: string, force: boolean): string {
  const db = ident(driver, name);
  // One batch: the session that sets single-user mode is the single user, so it must drop too.
  if (driver === "sqlServer" && force)
    return `alter database ${db} set single_user with rollback immediate;\ndrop database ${db};`;
  return `drop database ${db}${force && driver === "postgres" ? " with (force)" : ""};`;
}

/** The statement renaming database `name` of a server to `to` (PostgreSQL, SQL Server). */
export function renameDatabaseSql(driver: DbDriver, name: string, to: string): string {
  if (driver === "sqlServer") return `alter database ${ident(driver, name)} modify name = ${ident(driver, to)};`;
  return `alter database ${ident(driver, name)} rename to ${ident(driver, to)};`;
}

export type ScriptKind = "selectAll" | "selectFirst" | "insert" | "update" | "delete";

export const SCRIPT_LABELS: Record<ScriptKind, string> = {
  selectAll: "Select all rows from a table",
  selectFirst: "Select first N rows from a table",
  insert: "Insert rows into a table",
  update: "Update values in a table",
  delete: "Delete rows from a table",
};

/** SQL Scripts › … templates (IDEA's live templates `sel`, `selc`, `ins`, `upd`, `del`). */
export function scriptSql(
  driver: DbDriver,
  kind: ScriptKind,
  schema: string,
  table: string,
  columns: readonly DbColumnInfo[],
): string {
  const q = qualifiedName(driver, schema, table);
  const names = columns.map((c) => ident(driver, c.name));
  const written = columns.filter((c) => c.generation !== "computed");
  const values = written.map((c) => ident(driver, c.name));
  const keys = columns.filter((c) => c.primaryKey).map((c) => ident(driver, c.name));
  const where = (keys.length ? keys : names.slice(0, 1)).map((k) => `${k} = ?`).join(" and ") || "1 = 0";
  switch (kind) {
    case "selectAll":
      return `select *\nfrom ${q};\n`;
    case "selectFirst":
      return driver === "oracle"
        ? `select *\nfrom ${q}\nfetch first 10 rows only;\n`
        : `select *\nfrom ${q}\nlimit 10;\n`;
    case "insert":
      return `insert into ${q} (${values.join(", ")})\nvalues (${values.map(() => "?").join(", ")});\n`;
    case "update": {
      const set = written.filter((c) => !c.primaryKey).map((c) => `${ident(driver, c.name)} = ?`);
      if (driver === "clickhouse") {
        if (!set.length) throw new Error("ClickHouse sorting key columns cannot be updated.");
        return `alter table ${q}\nupdate ${set.join(",\n       ")}\nwhere 1 = 0;\n`;
      }
      return `update ${q}\nset ${(set.length ? set : values.map((n) => `${n} = ?`)).join(",\n    ")}\nwhere ${where};\n`;
    }
    case "delete":
      if (driver === "clickhouse") return `alter table ${q}\ndelete\nwhere 1 = 0;\n`;
      return `delete\nfrom ${q}\nwhere ${where};\n`;
  }
}

// ---- Modify Table ------------------------------------------------------------

/** A column row of the Modify Table dialog; `original` is the column it started as (absent: new). */
export interface ColumnDraft {
  key: number;
  original: DbColumnInfo | null;
  name: string;
  dataType: string;
  notNull: boolean;
  /** SQL expression; empty for none. */
  default: string;
  primaryKey: boolean;
  /** Empty for none. */
  comment: string;
  dropped: boolean;
  /**
   * Set by Compare Structure for a column the database fills: its definition (see `filledDefinition`), or
   * `null` to write it as a plain one. The dialogs leave it out: MySQL's statement then keeps what the column has.
   */
  filled?: string | null;
  /** What the script says about a new or dropped column: a comment on its line in `create table`, else on the line above its statement. */
  note?: string;
}

export function draftOf(c: DbColumnInfo, key: number): ColumnDraft {
  return {
    key,
    original: c,
    name: c.name,
    dataType: c.dataType,
    notNull: !c.nullable,
    default: c.default ?? "",
    primaryKey: c.primaryKey,
    comment: c.comment ?? "",
    dropped: false,
  };
}

/**
 * The definition, after its name, of a column the database fills: a computed one or an identity, with the
 * clauses of the DDL action. `undefined` for any other column; `null` when it can't be written, because its
 * expression is not known or `driver` has no such column. `added`: the column joins an existing table.
 */
export function filledDefinition(driver: DbDriver, c: DbColumnInfo, added = false): string | null | undefined {
  const { generationKind: kind, generationExpression: expression } = c;
  const type = driver === "mysql" ? collatedType(c.dataType, c.collation) : c.dataType;
  const notNull = c.nullable ? "" : " not null";
  if (c.generation === "computed") {
    if (!expression) return null;
    switch (driver) {
      case "postgres":
      case "mysql":
      case "sqlite":
        return `${type} generated always as (${expression}) ${kind === "virtual" ? "virtual" : "stored"}${notNull}`;
      // The expression gives the type: the catalog's has no length.
      case "oracle":
        return `generated always as (${expression}) virtual${notNull}`;
      // The expression gives the type, and only a stored column takes `not null`.
      case "sqlServer":
        return `as ${expression}${kind === "stored" ? ` persisted${notNull}` : ""}`;
      default:
        return null;
    }
  }
  // PostgreSQL's serial is a column with a default.
  if (!c.generation || (!kind && c.default)) return undefined;
  if (!kind) return null;
  switch (driver) {
    case "postgres":
    case "oracle":
      return `${type} ${identitySql(c)}`;
    case "sqlServer":
      return `${type} identity(${c.identitySeed ?? "1, 1"})${notNull}`;
    // MySQL takes an auto-increment only with its key, which an added column brings along.
    case "mysql":
      if (added && !c.primaryKey) return null;
      return `${type}${notNull} auto_increment${added ? " primary key" : ""}`;
    case "sqlite":
      return !added && c.primaryKey && /^integer$/i.test(type) ? `${type} primary key autoincrement` : null;
    default:
      return null;
  }
}

/** MySQL resets what a column's new definition leaves out, so its collation is written with a type that takes one. */
function collatedType(type: string, collation?: string | null): string {
  const text = /^\s*((tiny|medium|long)?text|(n|national )?(var)?char|enum|set|character|nvarchar)\b/i.test(type);
  return collation && text && !/\b(collate|character set|charset)\b/i.test(type)
    ? `${type.trim()} collate ${collation}`
    : type;
}

/** The other clauses of a MySQL column that its new definition has to repeat, as far as `type` takes them. */
function keptAttributes(type: string, attributes?: string | null): string {
  if (!attributes) return "";
  const time = /^\s*(datetime|timestamp)\s*(\(\s*\d+\s*\))?/i.exec(type);
  // Its precision has to be the type's.
  const kept = attributes.replace(/\s*on update (\w+)(\(\d*\))?/i, (_, now: string) =>
    time ? ` on update ${now}${time[2] ?? ""}` : "",
  );
  return kept.trim() && ` ${kept.trim()}`;
}

/** The kind of an identity column, in the words of PostgreSQL and Oracle. */
export const identityKindSql = (c: DbColumnInfo) =>
  c.generationKind === "always" ? "generated always" : "generated by default";

/** Where an identity starts and its step: 1 and 1 when the engine doesn't tell. */
export function identityStart(c: DbColumnInfo): [start: string, step: string] {
  const [start = "1", step = "1"] = c.identitySeed?.split(", ") ?? [];
  return [start, step];
}

/** An identity column's definition after its type (PostgreSQL, Oracle). */
export function identitySql(c: DbColumnInfo): string {
  const [start, step] = identityStart(c);
  const options = start === "1" && step === "1" ? "" : ` (start with ${start} increment by ${step})`;
  return `${identityKindSql(c)} as identity${options}`;
}

function columnDefinition(driver: DbDriver, c: ColumnDraft): string {
  const fallback =
    driver === "clickhouse"
      ? "String"
      : driver === "sqlite"
        ? "TEXT"
        : driver === "oracle"
          ? "VARCHAR2(255)"
          : driver === "snowflake"
            ? "VARCHAR"
            : "text";
  const mysql = driver === "mysql";
  const type = c.dataType.trim() || fallback;
  let s = `${ident(driver, c.name)} ${c.filled || (mysql ? collatedType(type, c.original?.collation) : type)}`;
  if (!c.filled && c.default.trim()) s += ` default ${c.default.trim()}`;
  if (!c.filled && c.notNull && driver !== "clickhouse") s += " not null";
  if (mysql) s += keptAttributes(type, c.original?.attributes);
  // MySQL keeps a column's comment in its definition: `change column` without it drops the comment.
  if (mysql && c.comment) s += ` comment ${commentLiteral(driver, c.comment)}`;
  return s;
}

/** Engines whose table and column comments the Modify Table dialog reads and edits. */
export function commentsSupported(driver: DbDriver): boolean {
  return driver === "postgres" || driver === "mysql" || driver === "oracle" || driver === "snowflake";
}

/** A comment as a string literal (MySQL and Snowflake read backslash escapes). */
function commentLiteral(driver: DbDriver, text: string): string {
  const escaped = driver === "mysql" || driver === "snowflake" ? text.replace(/\\/g, "\\\\") : text;
  return `'${escaped.replace(/'/g, "''")}'`;
}

/** A table comment as the dialog started (`original`) and as edited. */
export interface CommentEdit {
  original: string;
  value: string;
  /** PostgreSQL comments on a foreign table by that name. */
  foreignTable?: boolean;
}

/**
 * The statements setting the table's comment and its columns' (`comment on …` where the
 * engine has it; MySQL's column comments are part of the definition, see `columnDefinition`).
 * Columns are named as they end up; the table as it is (a rename comes after).
 */
function commentSql(
  driver: DbDriver,
  schema: string,
  table: string,
  columns: readonly ColumnDraft[],
  comment: CommentEdit | undefined,
): string[] {
  if (!commentsSupported(driver)) return [];
  const q = qualifiedName(driver, schema, table);
  const out: string[] = [];
  if (comment && comment.value !== comment.original) {
    const v = comment.value;
    if (driver === "mysql") out.push(`alter table ${q} comment = ${commentLiteral(driver, v)};`);
    else if (!v && driver === "snowflake") out.push(`alter table ${q} unset comment;`);
    else
      out.push(
        `comment on ${comment.foreignTable ? "foreign table" : "table"} ${q} is ${v || driver !== "postgres" ? commentLiteral(driver, v) : "null"};`,
      );
  }
  if (driver === "mysql") return out;
  for (const c of columns) {
    const name = c.name.trim() || c.original?.name;
    if (c.dropped || !name || c.comment === (c.original?.comment ?? "")) continue;
    const col = ident(driver, name);
    if (!c.comment && driver === "snowflake") out.push(`alter table ${q} alter column ${col} unset comment;`);
    else
      out.push(
        `comment on column ${q}.${col} is ${c.comment || driver !== "postgres" ? commentLiteral(driver, c.comment) : "null"};`,
      );
  }
  return out;
}

/** `create table` for New › Table. */
export function createTableSql(
  driver: DbDriver,
  schema: string,
  name: string,
  columns: readonly ColumnDraft[],
  comment = "",
): string {
  const live = columns.filter((c) => !c.dropped && c.name.trim());
  const keys = live.filter((c) => c.primaryKey).map((c) => ident(driver, c.name));
  const items: [definition: string, note?: string][] = live.map((c) => [columnDefinition(driver, c), c.note]);
  // SQLite's auto-increment names the key in the column.
  const keyed = driver === "sqlite" && live.some((c) => c.filled?.endsWith(" primary key autoincrement"));
  if (keys.length && !keyed && driver !== "clickhouse") items.push([`primary key (${keys.join(", ")})`]);
  const lines = items.map(
    ([definition, note], i) => `    ${definition}${i < items.length - 1 ? "," : ""}${note ? ` -- ${note}` : ""}`,
  );
  const options =
    driver === "clickhouse"
      ? "\nengine = MergeTree\norder by tuple()"
      : driver === "mysql" && comment
        ? `\ncomment = ${commentLiteral(driver, comment)}`
        : "";
  return `create table ${qualifiedName(driver, schema, name)}\n(\n${lines.join("\n")}\n)${options};\n`;
}

/** The `comment on` statements following New › Table's `create table` (MySQL takes them inline). */
export function createTableCommentSql(
  driver: DbDriver,
  schema: string,
  name: string,
  columns: readonly ColumnDraft[],
  comment: string,
): string[] {
  if (driver === "mysql") return [];
  const live = columns.filter((c) => !c.dropped && c.name.trim());
  return commentSql(driver, schema, name, live, { original: "", value: comment });
}

/** Whether `alterTableSql` can express changing column `c` (SQLite only renames, adds and drops). */
export function canAlterColumn(driver: DbDriver, c: ColumnDraft): boolean {
  return driver !== "sqlite" || !c.original;
}

// ---- Keys and indexes ----------------------------------------------------------

/** What Modify Table adds, changes and drops besides columns, per engine. */
export interface KeySupport {
  /** The primary key of an existing table (a new table's is part of `create table`). */
  primaryKey: boolean;
  /** Unique constraints (the Keys group). */
  uniqueKey: boolean;
  /** Indexes, unique or not. */
  index: boolean;
  /** Foreign keys. */
  foreignKey: boolean;
  /** Check constraints. */
  check: boolean;
}

export function keySupport(driver: DbDriver, foreignTable = false): KeySupport {
  // PostgreSQL checks the rows of a foreign table, and has no index or key of them.
  if (foreignTable) return { primaryKey: false, uniqueKey: false, index: false, foreignKey: false, check: true };
  switch (driver) {
    case "postgres":
    case "mysql":
    case "sqlServer":
    case "oracle":
      return { primaryKey: true, uniqueKey: true, index: true, foreignKey: true, check: true };
    // SQLite's ALTER TABLE adds and drops no constraint (that takes rebuilding the table); a unique index does a unique key's work.
    case "sqlite":
      return { primaryKey: false, uniqueKey: false, index: true, foreignKey: false, check: false };
    // Snowflake has no indexes, and its unique and foreign keys (not enforced) are not read back.
    case "snowflake":
      return { primaryKey: true, uniqueKey: false, index: false, foreignKey: false, check: false };
    default:
      return { primaryKey: false, uniqueKey: false, index: false, foreignKey: false, check: false };
  }
}

/** Engines that drop a primary key by its constraint name rather than with `drop primary key`. */
const dropsKeyByName = (driver: DbDriver) => driver === "postgres" || driver === "sqlServer";

/**
 * Whether Modify Table can change the primary key of a table whose primary-key index is
 * `pkIndex`: PostgreSQL and SQL Server drop the key by its name, which the index carries.
 */
export function canChangePrimaryKey(driver: DbDriver, columns: readonly ColumnDraft[], pkIndex?: string): boolean {
  if (!keySupport(driver).primaryKey) return false;
  return !dropsKeyByName(driver) || !!pkIndex || !columns.some((c) => c.original?.primaryKey);
}

/**
 * A unique key or an index of the Modify Table dialog; `original` is the one it started as
 * (absent: new). An existing one is kept or dropped, not edited: the catalog doesn't read
 * everything that defines it (predicates, expressions, included columns), so it can't be rebuilt.
 */
export interface IndexDraft {
  key: number;
  /** `unique`: a unique constraint (Keys); `index`: an index (Indexes). */
  kind: "unique" | "index";
  original: DbIndexInfo | null;
  name: string;
  columns: string[];
  /** A unique index (kind `index`; a unique key always is). */
  unique: boolean;
  dropped: boolean;
}

/** The draft of an existing index; `null` for the primary key's, which follows the columns' Primary key flags. */
export function indexDraftOf(i: DbIndexInfo, key: number): IndexDraft | null {
  if (i.key === "primary") return null;
  const kind = i.key === "unique" ? "unique" : "index";
  return { key, kind, original: i, name: i.name, columns: [...i.columns], unique: i.unique, dropped: false };
}

/** Whether Modify Table can drop the existing key or index `d` (SQLite's constraint indexes stay). */
export function canAlterIndex(driver: DbDriver, d: IndexDraft): boolean {
  const s = keySupport(driver);
  return d.kind === "unique" ? s.uniqueKey : s.index;
}

/** A name for a new key or index of `table`, as DataGrip names them (`orders_pk`, `orders_name_uindex`). */
export function keyName(driver: DbDriver, table: string, suffix: string): string {
  const n = `${table}_${suffix}`;
  // Oracle and Snowflake fold unquoted names to upper case.
  return driver === "oracle" || driver === "snowflake" ? n.toUpperCase() : n;
}

const columnList = (driver: DbDriver, names: readonly string[]) => names.map((c) => ident(driver, c)).join(", ");

/** `create [unique] index` on `table` (Modify Table, Compare Structure's migration). */
export function createIndexSql(
  driver: DbDriver,
  schema: string,
  table: string,
  i: Pick<DbIndexInfo, "name" | "unique" | "columns">,
): string {
  const unique = i.unique ? "unique " : "";
  const cols = columnList(driver, i.columns);
  // SQLite and Oracle put the index in a schema by its name (SQLite's table is then unqualified);
  // PostgreSQL, MySQL and SQL Server create it in the table's.
  if (driver === "sqlite")
    return `create ${unique}index ${qualifiedName(driver, schema, i.name)} on ${ident(driver, table)} (${cols});`;
  const name = driver === "oracle" ? qualifiedName(driver, schema, i.name) : ident(driver, i.name);
  return `create ${unique}index ${name} on ${qualifiedName(driver, schema, table)} (${cols});`;
}

/** `drop index` of `table`'s index `name`. */
export function dropIndexSql(driver: DbDriver, schema: string, table: string, name: string): string {
  return dropSql(driver, { kind: "index", schema, name, table }, { ifExists: false, cascade: false });
}

/** `alter table … add` of a key-enforcing index (Compare Structure's migration). */
export function addKeySql(
  driver: DbDriver,
  schema: string,
  table: string,
  key: DbKeyKind,
  name: string,
  columns: readonly string[],
): string {
  const q = qualifiedName(driver, schema, table);
  if (key === "primary" && driver === "mysql")
    return `alter table ${q} add primary key (${columnList(driver, columns)});`;
  const constraint = ident(driver, name || keyName(driver, table, key === "primary" ? "pk" : "uk"));
  return key === "primary"
    ? `alter table ${q} add constraint ${constraint} primary key (${columnList(driver, columns)});`
    : `alter table ${q} add constraint ${constraint} unique (${columnList(driver, columns)});`;
}

/** `alter table … drop` of the constraint behind a key-enforcing index (`name` is its constraint's). */
export function dropKeySql(driver: DbDriver, schema: string, table: string, key: DbKeyKind, name: string): string {
  const q = qualifiedName(driver, schema, table);
  if (key === "primary")
    return dropsKeyByName(driver)
      ? `alter table ${q} drop constraint ${ident(driver, name)};`
      : `alter table ${q} drop primary key;`;
  return driver === "mysql"
    ? `alter table ${q} drop index ${ident(driver, name)};`
    : `alter table ${q} drop constraint ${ident(driver, name)};`;
}

function primaryKeyChanged(columns: readonly ColumnDraft[]): boolean {
  const before = columns.filter((c) => c.original?.primaryKey).map((c) => c.key);
  const after = columns.filter((c) => c.primaryKey && !c.dropped && c.name.trim()).map((c) => c.key);
  return before.length !== after.length || before.some((k) => !after.includes(k));
}

/**
 * A foreign key of the Modify Table dialog; `original` is the one it started as (absent: new).
 * An existing one is kept or dropped, not edited, as an index is.
 */
export interface ForeignKeyDraft {
  key: number;
  original: DbForeignKey | null;
  name: string;
  columns: string[];
  /** The referenced table's schema; empty: the table's own. */
  refSchema: string;
  refTable: string;
  /** The referenced column of each of `columns`, in the same order. */
  refColumns: string[];
  onDelete: DbReferentialAction;
  onUpdate: DbReferentialAction;
  dropped: boolean;
}

export function foreignKeyDraftOf(k: DbForeignKey, key: number): ForeignKeyDraft {
  return {
    key,
    original: k,
    name: k.name ?? "",
    columns: [...k.columns],
    refSchema: k.refSchema,
    refTable: k.refTable,
    refColumns: [...k.refColumns],
    onDelete: k.onDelete ?? "noAction",
    onUpdate: k.onUpdate ?? "noAction",
    dropped: false,
  };
}

/** Whether Modify Table can drop the existing foreign key `d`: it takes the constraint's name. */
export function canAlterForeignKey(driver: DbDriver, d: ForeignKeyDraft): boolean {
  return keySupport(driver).foreignKey && (!d.original || !!d.original.name);
}

/**
 * The columns of the primary and unique keys of a table, which a foreign key can reference. A unique
 * index counts as a key, except on Oracle, which takes constraints only.
 */
export function referenceableColumns(
  driver: DbDriver,
  columns: readonly Pick<DbColumnInfo, "name" | "primaryKey">[],
  indexes: readonly Pick<DbIndexInfo, "unique" | "columns" | "key">[],
): Set<string> {
  return new Set([
    ...columns.filter((c) => c.primaryKey).map((c) => c.name),
    ...indexes.filter((i) => (driver === "oracle" ? i.key === "unique" : i.unique)).flatMap((i) => i.columns),
  ]);
}

/**
 * The actions a foreign key of `driver` can take on delete and on update, the default
 * (`noAction`) first. Oracle has no `on update`, and no `restrict` or `set default`.
 */
export function referentialActions(driver: DbDriver): {
  onDelete: DbReferentialAction[];
  onUpdate: DbReferentialAction[];
} {
  switch (driver) {
    case "postgres":
    case "sqlite": {
      const all: DbReferentialAction[] = ["noAction", "restrict", "cascade", "setNull", "setDefault"];
      return { onDelete: all, onUpdate: all };
    }
    // InnoDB rejects `set default`.
    case "mysql": {
      const all: DbReferentialAction[] = ["noAction", "restrict", "cascade", "setNull"];
      return { onDelete: all, onUpdate: all };
    }
    case "sqlServer": {
      const all: DbReferentialAction[] = ["noAction", "cascade", "setNull", "setDefault"];
      return { onDelete: all, onUpdate: all };
    }
    case "oracle":
      return { onDelete: ["noAction", "cascade", "setNull"], onUpdate: [] };
    default:
      return { onDelete: [], onUpdate: [] };
  }
}

const ACTION_SQL: Record<DbReferentialAction, string> = {
  noAction: "no action",
  restrict: "restrict",
  cascade: "cascade",
  setNull: "set null",
  setDefault: "set default",
};

/** `on delete cascade` and the like; empty for `noAction`, the default (and the only one Oracle can't spell). */
export function referentialActionSql(
  when: "delete" | "update",
  action: DbReferentialAction | null | undefined,
): string {
  return action && action !== "noAction" ? `on ${when} ${ACTION_SQL[action]}` : "";
}

/**
 * `alter table … add [constraint name] foreign key` on `table` (Modify Table, Compare Structure's
 * migration). A key referencing its own schema references `schema`, which may be another one.
 */
export function addForeignKeySql(
  driver: DbDriver,
  schema: string,
  table: string,
  k: Pick<DbForeignKey, "schema" | "columns" | "refSchema" | "refTable" | "refColumns" | "onDelete" | "onUpdate"> & {
    name?: string | null;
  },
): string {
  const ref = qualifiedName(driver, k.refSchema && k.refSchema !== k.schema ? k.refSchema : schema, k.refTable);
  const named = k.name ? `constraint ${ident(driver, k.name)} ` : "";
  const actions = [referentialActionSql("delete", k.onDelete), referentialActionSql("update", k.onUpdate)]
    .filter(Boolean)
    .map((a) => ` ${a}`)
    .join("");
  return `alter table ${qualifiedName(driver, schema, table)} add ${named}foreign key (${columnList(driver, k.columns)}) references ${ref} (${columnList(driver, k.refColumns)})${actions};`;
}

/** `alter table … drop` of `table`'s foreign key `name` (MySQL: `drop foreign key`). */
export function dropForeignKeySql(driver: DbDriver, schema: string, table: string, name: string): string {
  const what = driver === "mysql" ? "foreign key" : "constraint";
  return `alter table ${qualifiedName(driver, schema, table)} drop ${what} ${ident(driver, name)};`;
}

/**
 * A check constraint of the Modify Table dialog; `original` is the one it started as (absent: new).
 * An existing one is kept or dropped, not edited, as an index is.
 */
export interface CheckDraft {
  key: number;
  original: DbCheckInfo | null;
  name: string;
  /** The condition, with or without parentheses around it. */
  expression: string;
  dropped: boolean;
}

export function checkDraftOf(c: DbCheckInfo, key: number): CheckDraft {
  return { key, original: c, name: c.name, expression: c.expression, dropped: false };
}

/** The keys and indexes Modify Table edits: the primary key's constraint name, the unique keys, indexes, foreign keys and checks. */
export interface KeyEdits {
  /** The primary key's index, named as its constraint (PostgreSQL, SQL Server drop it by that name). */
  primaryKeyName?: string;
  indexes: readonly IndexDraft[];
  foreignKeys?: readonly ForeignKeyDraft[];
  checks?: readonly CheckDraft[];
}

/**
 * The statements dropping (`drops`, run before the column changes) and adding (`adds`, run
 * after them, with the columns' new names) the primary key, unique keys, indexes, checks and foreign
 * keys of `table`. A changed primary key is dropped and added again. Foreign keys are dropped first and
 * added last, as one may reference a key of the same table.
 */
function keySql(
  driver: DbDriver,
  schema: string,
  table: string,
  columns: readonly ColumnDraft[],
  keys: KeyEdits,
): { drops: string[]; adds: string[] } {
  const support = keySupport(driver);
  const q = qualifiedName(driver, schema, table);
  const drops: string[] = [];
  const adds: string[] = [];
  const foreignKeys = support.foreignKey ? (keys.foreignKeys ?? []) : [];
  for (const d of foreignKeys)
    if (d.original?.name && d.dropped) drops.push(dropForeignKeySql(driver, schema, table, d.original.name));
  const checks = support.check ? (keys.checks ?? []) : [];
  for (const d of checks)
    if (d.original && d.dropped) drops.push(`alter table ${q} drop constraint ${ident(driver, d.original.name)};`);
  const pk = columns.filter((c) => c.primaryKey && !c.dropped && c.name.trim()).map((c) => c.name.trim());
  if (canChangePrimaryKey(driver, columns, keys.primaryKeyName) && primaryKeyChanged(columns)) {
    if (columns.some((c) => c.original?.primaryKey))
      drops.push(
        dropsKeyByName(driver)
          ? `alter table ${q} drop constraint ${ident(driver, keys.primaryKeyName ?? "")};`
          : `alter table ${q} drop primary key;`,
      );
    // MySQL names every primary key PRIMARY.
    if (pk.length)
      adds.push(
        driver === "mysql"
          ? `alter table ${q} add primary key (${columnList(driver, pk)});`
          : `alter table ${q} add constraint ${ident(driver, keyName(driver, table, "pk"))} primary key (${columnList(driver, pk)});`,
      );
  }
  for (const d of keys.indexes) {
    if (d.kind === "unique" ? !support.uniqueKey : !support.index) continue;
    const o = d.original;
    if (o) {
      if (d.dropped)
        drops.push(
          d.kind === "index"
            ? dropIndexSql(driver, schema, table, o.name)
            : // MySQL's unique key is its unique index.
              driver === "mysql"
              ? `alter table ${q} drop index ${ident(driver, o.name)};`
              : `alter table ${q} drop constraint ${ident(driver, o.name)};`,
        );
      continue;
    }
    if (d.dropped || !d.name.trim() || !d.columns.length) continue;
    adds.push(
      d.kind === "index"
        ? createIndexSql(driver, schema, table, { name: d.name.trim(), unique: d.unique, columns: d.columns })
        : `alter table ${q} add constraint ${ident(driver, d.name.trim())} unique (${columnList(driver, d.columns)});`,
    );
  }
  for (const d of checks) {
    if (d.original || d.dropped || !d.name.trim() || !d.expression.trim()) continue;
    adds.push(`alter table ${q} add constraint ${ident(driver, d.name.trim())} check (${d.expression.trim()});`);
  }
  for (const d of foreignKeys) {
    const complete =
      d.name.trim() &&
      d.refTable &&
      d.columns.length &&
      d.refColumns.length === d.columns.length &&
      d.refColumns.every(Boolean);
    if (d.original || d.dropped || !complete) continue;
    adds.push(addForeignKeySql(driver, schema, table, { ...d, schema, name: d.name.trim() }));
  }
  return { drops, adds };
}

/** The unique keys, indexes, checks and foreign keys added with New › Table, after its `create table`. */
export function createTableKeySql(
  driver: DbDriver,
  schema: string,
  name: string,
  indexes: readonly IndexDraft[],
  foreignKeys: readonly ForeignKeyDraft[] = [],
  checks: readonly CheckDraft[] = [],
): string[] {
  return keySql(driver, schema, name, [], {
    indexes: indexes.filter((d) => !d.original),
    foreignKeys: foreignKeys.filter((d) => !d.original),
    checks: checks.filter((d) => !d.original),
  }).adds;
}

// ---- Table properties ----------------------------------------------------------

/**
 * The table properties Modify Table changes, per engine. Partitioning, and an access method that
 * isn't supported here, are shown read-only where the catalog reports them.
 */
export interface PropertySupport {
  /** MySQL's storage engine. */
  accessMethod: boolean;
  owner: boolean;
  tablespace: boolean;
  storageOptions: boolean;
  /** Logged / unlogged (a temporary table stays temporary). */
  persistence: boolean;
}

export function propertySupport(driver: DbDriver): PropertySupport {
  // SQL Server's only editable property is its data compression, which isn't one of these.
  const pg = driver === "postgres";
  const mysql = driver === "mysql";
  const storage = pg || mysql || driver === "oracle";
  return { accessMethod: mysql, owner: pg, tablespace: storage, storageOptions: storage, persistence: pg };
}

/** The table properties Modify Table edits, as its fields show them. */
export interface TableProperties {
  accessMethod: string;
  owner: string;
  tablespace: string;
  /** MySQL's row format; empty on the other engines. */
  rowFormat: string;
  /** SQL Server's (`mixed…` when the partitions differ) and Oracle's data compression; empty on the other engines. */
  compression: string;
  /** `name=value, …`, without the row format and data compression. */
  storageOptions: string;
  persistence: DbPersistence | null;
}

/** Whether the catalog reported any table property, so the dialog has a Properties tab. */
export function hasTableProperties(d: DbTableDetails | undefined): boolean {
  if (!d) return false;
  return [d.owner, d.tablespace, d.accessMethod, d.storageOptions, d.partitioning, d.persistence].some(
    (v) => v !== undefined && v !== null,
  );
}

export function tablePropertiesOf(d: DbTableDetails | undefined): TableProperties {
  return {
    accessMethod: d?.accessMethod ?? "",
    owner: d?.owner ?? "",
    tablespace: d?.tablespace ?? "",
    rowFormat: d?.storageOptions?.find(([k]) => k === "row_format")?.[1] ?? "",
    compression: d?.storageOptions?.find(([k]) => k === "data_compression")?.[1] ?? "",
    storageOptions: (d?.storageOptions ?? [])
      .filter(([k]) => k !== "row_format" && k !== "data_compression")
      .map(([k, v]) => `${k}=${v}`)
      .join(", "),
    persistence: d?.persistence ?? null,
  };
}

/** `name=value, …` as typed: names trimmed, the last value of a name wins, entries without `=` left out. */
function parseStorageOptions(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of text.split(",")) {
    const at = entry.indexOf("=");
    const name = entry.slice(0, Math.max(0, at)).trim();
    const value = entry.slice(at + 1).trim();
    if (at > 0 && name && value) out.set(name, value);
  }
  return out;
}

/** A storage parameter's value: a word or number as is, anything else as a string literal. */
const optionValue = (v: string) => (/^[\w.+-]+$/.test(v) ? v : `'${v.replace(/'/g, "''")}'`);

const MYSQL_ROW_FORMATS: Record<string, string[]> = {
  innodb: ["dynamic", "compact", "redundant", "compressed"],
  myisam: ["dynamic", "fixed", "compressed"],
  aria: ["page", "dynamic", "fixed"],
};

/** The row formats MySQL's `engine` takes, with `current` among them. */
export function mysqlRowFormats(engine: string, current: string): string[] {
  return [...new Set([current, "default", ...(MYSQL_ROW_FORMATS[engine.toLowerCase()] ?? [])])].filter(Boolean);
}

/** The data compressions a table stored as `original` takes; SQL Server's columnstore has its own. */
export function dataCompressions(driver: DbDriver, original: string): string[] {
  if (driver === "oracle") return [...new Set(["none", "basic", "advanced", original])];
  const all = original.includes("columnstore") ? ["columnstore", "columnstore_archive"] : ["none", "row", "page"];
  return original.startsWith("mixed") ? [original, ...all] : all;
}

/** What clears a MySQL table option: it has no `reset`, and most numeric options refuse `default`. */
const MYSQL_OPTION_CLEARED: Record<string, string> = {
  autoextend_size: "0",
  avg_row_length: "0",
  checksum: "0",
  compression: "''",
  delay_key_write: "0",
  encryption: "'N'",
  key_block_size: "0",
  max_rows: "0",
  min_rows: "0",
};

/** MySQL's property changes as one statement: each `alter table` may rebuild the table. */
function mysqlPropertySql(q: string, { original: o, value: v }: PropertyEdits): string[] {
  const options = (text: string) => new Map([...parseStorageOptions(text)].map(([k, x]) => [k.toLowerCase(), x]));
  const before = options(o.storageOptions);
  const after = options(v.storageOptions);
  const engine = v.accessMethod.trim();
  const tablespace = v.tablespace.trim();
  const changes = [
    ...(engine && engine !== o.accessMethod ? [`engine = ${ident("mysql", engine)}`] : []),
    ...(v.rowFormat && v.rowFormat !== o.rowFormat ? [`row_format = ${v.rowFormat}`] : []),
    ...[...before.keys()].filter((k) => !after.has(k)).map((k) => `${k} = ${MYSQL_OPTION_CLEARED[k] ?? "default"}`),
    ...[...after]
      .filter(([k, x]) => before.get(k) !== x)
      .map(([k, x]) => `${k} = ${k === "compression" || k === "encryption" ? literal(x) : optionValue(x)}`),
    ...(tablespace && tablespace !== o.tablespace ? [`tablespace ${ident("mysql", tablespace)}`] : []),
  ];
  return changes.length ? [`alter table ${q} ${changes.join(", ")};`] : [];
}

/** Oracle's defaults: its physical attributes can't be cleared. */
const ORACLE_OPTION_CLEARED: Record<string, string> = { pctfree: "10", initrans: "1" };

/** Oracle's property changes as one statement: a tablespace or compression change moves the table. */
function oraclePropertySql(q: string, { original: o, value: v }: PropertyEdits): string[] {
  const options = (text: string) => new Map([...parseStorageOptions(text)].map(([k, x]) => [k.toLowerCase(), x]));
  const before = options(o.storageOptions);
  const after = options(v.storageOptions);
  for (const [k, x] of Object.entries(ORACLE_OPTION_CLEARED)) if (before.has(k) && !after.has(k)) after.set(k, x);
  const compresses = v.compression !== o.compression;
  // A move to basic compression sets a `pctfree` it doesn't name to 0.
  const named = (k: string) => compresses && v.compression === "basic" && k === "pctfree";
  const attributes = [...after]
    .filter(([k, x]) => before.get(k) !== x || named(k))
    .map(([k, x]) => `${k} ${optionValue(x)}`);
  const tablespace = v.tablespace !== o.tablespace ? [`tablespace ${ident("oracle", v.tablespace)}`] : [];
  const compression = compresses
    ? [v.compression === "none" ? "nocompress" : `row store compress ${v.compression}`]
    : [];
  if (!tablespace.length && !compression.length)
    return attributes.length ? [`alter table ${q} ${attributes.join(" ")};`] : [];
  // Without `update indexes` the move leaves every index of the table unusable.
  return [`alter table ${q} move ${[...tablespace, ...attributes, ...compression].join(" ")} update indexes;`];
}

/** The table's properties as the dialog started (`original`) and as edited. */
export interface PropertyEdits {
  original: TableProperties;
  value: TableProperties;
}

/**
 * The statements changing `table`'s properties: storage first (`storage`, naming the table as
 * it was), the owner last (`owner`, after any rename: renaming needs the table's ownership).
 */
function propertySql(
  driver: DbDriver,
  schema: string,
  table: string,
  { original: o, value: v }: PropertyEdits,
): { storage: string[]; owner: (name: string) => string[] } {
  const s = propertySupport(driver);
  const q = qualifiedName(driver, schema, table);
  if (driver === "mysql") return { storage: mysqlPropertySql(q, { original: o, value: v }), owner: () => [] };
  if (driver === "oracle") return { storage: oraclePropertySql(q, { original: o, value: v }), owner: () => [] };
  if (driver === "sqlServer") {
    const changed = v.compression && v.compression !== o.compression;
    // Without a partition number the rebuild covers every partition.
    return {
      storage: changed ? [`alter table ${q} rebuild with (data_compression = ${v.compression});`] : [],
      owner: () => [],
    };
  }
  const storage: string[] = [];
  if (s.persistence && v.persistence !== o.persistence && o.persistence !== "temporary") {
    if (v.persistence === "unlogged") storage.push(`alter table ${q} set unlogged;`);
    else if (v.persistence === "permanent") storage.push(`alter table ${q} set logged;`);
  }
  if (s.storageOptions) {
    const before = parseStorageOptions(o.storageOptions);
    const after = parseStorageOptions(v.storageOptions);
    const reset = [...before.keys()].filter((k) => !after.has(k));
    const set = [...after].filter(([k, value]) => before.get(k) !== value);
    if (reset.length) storage.push(`alter table ${q} reset (${reset.join(", ")});`);
    if (set.length)
      storage.push(`alter table ${q} set (${set.map(([k, value]) => `${k} = ${optionValue(value)}`).join(", ")});`);
  }
  const tablespace = v.tablespace.trim();
  if (s.tablespace && tablespace && tablespace !== o.tablespace)
    storage.push(`alter table ${q} set tablespace ${ident(driver, tablespace)};`);
  const owner = v.owner.trim();
  return {
    storage,
    owner: (name) =>
      s.owner && owner && owner !== o.owner
        ? [`alter table ${qualifiedName(driver, schema, name)} owner to ${ident(driver, owner)};`]
        : [],
  };
}

/**
 * SQL Server's statements for a changed column, named `name` by now. `alter column` takes the type and
 * nullability together. The default is a constraint, and has to go for as long as the type changes.
 */
function alterSqlServerColumn(q: string, name: string, c: ColumnDraft, o: DbColumnInfo): string[] {
  const type = c.dataType.trim() || o.dataType;
  const value = c.default.trim();
  const typeChanged = type !== o.dataType;
  const defaultChanged = value !== (o.default ?? "").trim();
  const col = ident("sqlServer", name);
  const named = o.defaultConstraint ? ident("sqlServer", o.defaultConstraint) : "";
  const out: string[] = [];
  if (named && (typeChanged || defaultChanged)) out.push(`alter table ${q} drop constraint ${named};`);
  if (typeChanged || c.notNull !== !o.nullable)
    out.push(`alter table ${q} alter column ${col} ${type} ${c.notNull ? "not null" : "null"};`);
  if (value && (defaultChanged || (named && typeChanged)))
    out.push(`alter table ${q} add ${named ? `constraint ${named} ` : ""}default ${value} for ${col};`);
  return out;
}

/**
 * The statements turning the table `table` into `name` with `columns`
 * (Modify Table): renames, added / dropped columns, and — PostgreSQL / MySQL /
 * SQL Server / Oracle / Snowflake — type, nullability, default and comment changes, and the table's comment;
 * with `keys`, the primary key, unique keys, indexes, checks and foreign keys (see `keySupport`); with `properties`,
 * the engine, owner, tablespace, storage options and persistence (see `propertySupport`), and
 * SQL Server's data compression.
 */
export function alterTableSql(
  driver: DbDriver,
  schema: string,
  table: string,
  name: string,
  columns: readonly ColumnDraft[],
  comment?: CommentEdit,
  keys?: KeyEdits,
  properties?: PropertyEdits,
): string[] {
  if (!canModifyTable(driver)) return [];
  const { drops, adds } = keys ? keySql(driver, schema, table, columns, keys) : { drops: [], adds: [] };
  // Keys and indexes go first: a dropped column may be part of one.
  const out: string[] = [...drops];
  const q = () => qualifiedName(driver, schema, table);
  for (const c of columns) {
    const o = c.original;
    const note = c.note ? [`-- ${c.note}`] : [];
    if (!o) {
      if (!c.dropped && c.name.trim()) {
        // Oracle takes the added column's definition in parentheses.
        const add =
          driver === "oracle"
            ? `alter table ${q()} add (${columnDefinition(driver, c)});`
            : // T-SQL's ALTER TABLE ADD takes the definition without the COLUMN keyword.
              driver === "sqlServer"
              ? `alter table ${q()} add ${columnDefinition(driver, c)};`
              : `alter table ${q()} add column ${columnDefinition(driver, c)};`;
        out.push(...note, add);
      }
      continue;
    }
    if (c.dropped) {
      if (o.defaultConstraint) out.push(`alter table ${q()} drop constraint ${ident(driver, o.defaultConstraint)};`);
      out.push(...note, `alter table ${q()} drop column ${ident(driver, o.name)};`);
      continue;
    }
    const renamed = c.name.trim() && c.name !== o.name;
    const changed =
      c.dataType.trim() !== o.dataType ||
      c.notNull !== !o.nullable ||
      c.default.trim() !== (o.default ?? "").trim() ||
      (driver === "mysql" && (c.comment !== (o.comment ?? "") || c.filled !== undefined));
    if (driver === "mysql" && (renamed || changed)) {
      let draft = c;
      if (c.filled === undefined && o.generation) {
        const filled = filledDefinition(driver, {
          ...o,
          dataType: c.dataType.trim() || o.dataType,
          nullable: !c.notNull,
        });
        if (filled === null) {
          out.push(
            `-- ${ident(driver, o.name)} is left as it is: the expression of this generated column is not known`,
          );
          continue;
        }
        draft = { ...c, filled };
      }
      out.push(`alter table ${q()} change column ${ident(driver, o.name)} ${columnDefinition(driver, draft)};`);
      continue;
    }
    if (driver === "oracle") {
      const col = ident(driver, o.name);
      if (c.dataType.trim() && c.dataType.trim() !== o.dataType) {
        out.push(`alter table ${q()} modify (${col} ${c.dataType.trim()}${c.notNull ? " not null" : ""});`);
      }
      if (c.notNull !== !o.nullable) {
        out.push(
          c.notNull ? `alter table ${q()} modify (${col} not null);` : `alter table ${q()} modify (${col} null);`,
        );
      }
      if (c.default.trim() !== (o.default ?? "").trim()) {
        out.push(
          c.default.trim()
            ? `alter table ${q()} modify (${col} default ${c.default.trim()});`
            : `alter table ${q()} modify (${col} default null);`,
        );
      }
      if (renamed) out.push(`alter table ${q()} rename column ${col} to ${ident(driver, c.name)};`);
      continue;
    }
    if (driver === "sqlServer") {
      if (renamed) out.push(spRename(`${q()}.${ident(driver, o.name)}`, c.name, "COLUMN"));
      out.push(...alterSqlServerColumn(q(), renamed ? c.name : o.name, c, o));
      continue;
    }
    if (renamed) out.push(`alter table ${q()} rename column ${ident(driver, o.name)} to ${ident(driver, c.name)};`);
    if (driver === "snowflake") {
      const col = ident(driver, c.name.trim() || o.name);
      if (c.dataType.trim() && c.dataType.trim() !== o.dataType)
        out.push(`alter table ${q()} alter column ${col} set data type ${c.dataType.trim()};`);
      if (c.notNull !== !o.nullable)
        out.push(`alter table ${q()} alter column ${col} ${c.notNull ? "set" : "drop"} not null;`);
      // An existing column's default can only be dropped.
      if (!c.default.trim() && (o.default ?? "").trim())
        out.push(`alter table ${q()} alter column ${col} drop default;`);
      continue;
    }
    if (driver !== "postgres") continue;
    const col = ident(driver, renamed ? c.name : o.name);
    if (c.dataType.trim() && c.dataType.trim() !== o.dataType)
      out.push(`alter table ${q()} alter column ${col} type ${c.dataType.trim()};`);
    if (c.notNull !== !o.nullable)
      out.push(`alter table ${q()} alter column ${col} ${c.notNull ? "set" : "drop"} not null;`);
    if (c.default.trim() !== (o.default ?? "").trim())
      out.push(
        `alter table ${q()} alter column ${col} ${c.default.trim() ? `set default ${c.default.trim()}` : "drop default"};`,
      );
  }
  const props = properties && propertySql(driver, schema, table, properties);
  // MySQL's engine goes before the added keys: MyISAM drops a foreign key without an error.
  if (props && driver === "mysql") out.push(...props.storage);
  out.push(...adds);
  out.push(...commentSql(driver, schema, table, columns, comment));
  if (props && driver !== "mysql") out.push(...props.storage);
  // Renamed last: the column statements above name the table as it was.
  const renamed = name.trim() && name.trim() !== table;
  if (renamed) out.push(renameSql(driver, { kind: "table", schema, name: table }, name.trim()));
  if (props) out.push(...props.owner(renamed ? name.trim() : table));
  return out;
}

// ---- Grants -------------------------------------------------------------------

/** Engines whose table privileges the Modify Table dialog shows (others run no query). */
export function grantsSupported(driver: DbDriver): boolean {
  return driver === "postgres" || driver === "mysql";
}

/** Column order of the Grants table: the SQL standard's table privileges, then the engine's own. */
const PRIVILEGE_ORDER = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "MAINTAIN",
  "INDEX",
  "ALTER",
  "CREATE",
  "DROP",
  "CREATE VIEW",
  "SHOW VIEW",
  "DELETE HISTORY",
];

export interface GrantRow {
  grantee: string;
  grantor: string | null;
  /** Privilege → granted with GRANT OPTION. */
  privileges: Map<string, boolean>;
}

/** One row per grantee and grantor, with the privileges they hold as columns. */
export function grantMatrix(grants: DbTableGrant[]): { privileges: string[]; rows: GrantRow[] } {
  const rows = new Map<string, GrantRow>();
  const seen = new Set<string>();
  for (const g of grants) {
    const key = JSON.stringify([g.grantee, g.grantor]);
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { grantee: g.grantee, grantor: g.grantor, privileges: new Map() }));
    row.privileges.set(g.privilege, (row.privileges.get(g.privilege) ?? false) || g.grantable);
    seen.add(g.privilege);
  }
  const rank = (p: string) => {
    const i = PRIVILEGE_ORDER.indexOf(p);
    return i < 0 ? PRIVILEGE_ORDER.length : i;
  };
  const privileges = [...seen].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return { privileges, rows: [...rows.values()] };
}
