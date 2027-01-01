/**
 * Compare Structure (DataGrip's schema comparison): the differences between a source and a
 * target schema — tables, columns, indexes and foreign keys — and the migration SQL that
 * makes the chosen parts of the target match the source. Pure functions; nothing is run.
 */
import type { DbColumnInfo, DbDriver, DbForeignKey, DbIndexInfo, DbKeyKind, DbTableKind } from "@/platform/ipc";
import {
  addForeignKeySql,
  addKeySql,
  alterTableSql,
  createIndexSql,
  createTableSql,
  draftOf,
  dropIndexSql,
  dropKeySql,
  ident,
  keySupport,
  qualifiedName,
  type ColumnDraft,
} from "./objects";

export interface TableSnapshot {
  name: string;
  kind: DbTableKind;
  columns: DbColumnInfo[];
  indexes: DbIndexInfo[];
  foreignKeys: DbForeignKey[];
}

/** `added`: only in the source (the migration creates it); `removed`: only in the target (it drops it). */
export type DiffState = "added" | "removed" | "changed" | "same";

export interface ItemDiff<T> {
  /** Selection key, unique in the comparison. */
  key: string;
  name: string;
  state: DiffState;
  source?: T;
  target?: T;
  /** What differs, for a changed item: `type`, `nullable`, `default`, `primary key`, `unique`, `columns`, `references`. */
  changes: string[];
}

export interface TableDiff extends ItemDiff<TableSnapshot> {
  columns: ItemDiff<DbColumnInfo>[];
  indexes: ItemDiff<DbIndexInfo>[];
  foreignKeys: ItemDiff<DbForeignKey>[];
}

const norm = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** A column default compared as SQL: case and spacing count only inside string literals. */
const normDefault = (s: string | null | undefined) =>
  (s ?? "")
    .trim()
    .split(/('(?:[^']|'')*')/)
    .map((part, i) => (i % 2 ? part : norm(part)))
    .join("");

/** Pairs items by name: exact first, then ignoring case. */
function pair<T>(
  source: readonly T[],
  target: readonly T[],
  name: (t: T) => string,
): Array<[T | undefined, T | undefined]> {
  const left = new Set(target);
  const out: Array<[T | undefined, T | undefined]> = [];
  for (const s of source) {
    const n = name(s);
    let t = [...left].find((x) => name(x) === n);
    t ??= [...left].find((x) => name(x).toLowerCase() === n.toLowerCase());
    if (t) left.delete(t);
    out.push([s, t]);
  }
  for (const t of target) if (left.has(t)) out.push([undefined, t]);
  return out;
}

/**
 * Pairs indexes: one that enforces a key by its kind and columns, since its name is the
 * server's (PostgreSQL `orders_pkey`, SQL Server `PK__orders__…`, Oracle `SYS_C…`); the rest by name.
 */
function pairIndexes(source: readonly DbIndexInfo[], target: readonly DbIndexInfo[]) {
  const left = new Set(target);
  const pairs: Array<[DbIndexInfo | undefined, DbIndexInfo | undefined]> = [];
  const unpaired: DbIndexInfo[] = [];
  const sameColumns = (a: readonly string[], b: readonly string[]) => norm(a.join(",")) === norm(b.join(","));
  for (const s of source) {
    if (!s.key) {
      unpaired.push(s);
      continue;
    }
    const t = [...left].find((x) => x.key === s.key && sameColumns(x.columns, s.columns));
    if (t) {
      left.delete(t);
      pairs.push([s, t]);
    } else unpaired.push(s);
  }
  for (const s of unpaired) {
    let t = [...left].find((x) => x.name === s.name);
    t ??= [...left].find((x) => x.name.toLowerCase() === s.name.toLowerCase());
    if (t) left.delete(t);
    pairs.push([s, t]);
  }
  for (const t of target) if (left.has(t)) pairs.push([undefined, t]);
  return pairs;
}

function stateOf(source: unknown, target: unknown, changes: string[]): DiffState {
  if (!target) return "added";
  if (!source) return "removed";
  return changes.length ? "changed" : "same";
}

function columnChanges(s: DbColumnInfo, t: DbColumnInfo, keys: boolean): string[] {
  const out: string[] = [];
  if (norm(s.dataType) !== norm(t.dataType)) out.push("type");
  if (s.nullable !== t.nullable) out.push("nullable");
  if (normDefault(s.default) !== normDefault(t.default)) out.push("default");
  if (keys && s.primaryKey !== t.primaryKey) out.push("primary key");
  return out;
}

/** The referenced table, schema-qualified only when it lies outside the foreign key's own schema. */
const refName = (k: DbForeignKey) =>
  k.refSchema && k.refSchema !== k.schema ? `${k.refSchema}.${k.refTable}` : k.refTable;

const fkName = (k: DbForeignKey) => `(${k.columns.join(", ")}) → ${refName(k)}(${k.refColumns.join(", ")})`;

export function diffSchemas(source: readonly TableSnapshot[], target: readonly TableSnapshot[]): TableDiff[] {
  return pair(source, target, (t) => t.name)
    .map(([s, t]): TableDiff => {
      const name = (s ?? t)!.name;
      // A foreign table has no index or key, so it does not differ from a table in them.
      const keys = s?.kind !== "foreignTable" && t?.kind !== "foreignTable";
      const columns = pair(s?.columns ?? [], t?.columns ?? [], (c) => c.name).map(([a, b]) => {
        const changes = a && b ? columnChanges(a, b, keys) : [];
        return {
          key: `c:${name}.${(a ?? b)!.name}`,
          name: (a ?? b)!.name,
          state: stateOf(a, b, changes),
          source: a,
          target: b,
          changes,
        };
      });
      const indexes = pairIndexes((keys && s?.indexes) || [], (keys && t?.indexes) || []).map(([a, b]) => {
        const changes: string[] = [];
        if (a && b) {
          if (a.unique !== b.unique) changes.push("unique");
          if (norm(a.columns.join(",")) !== norm(b.columns.join(","))) changes.push("columns");
          if (a.key && b.key && a.key !== b.key) changes.push("primary key");
        }
        return {
          key: `i:${name}.${(a ?? b)!.name}`,
          name: (a ?? b)!.name,
          state: stateOf(a, b, changes),
          source: a,
          target: b,
          changes,
        };
      });
      // Foreign keys have no comparable name across databases: they pair by what they link.
      const foreignKeys = pair((keys && s?.foreignKeys) || [], (keys && t?.foreignKeys) || [], (k) =>
        norm(fkName(k)),
      ).map(([a, b]) => ({
        key: `f:${name}.${fkName((a ?? b)!)}`,
        name: fkName((a ?? b)!),
        state: stateOf(a, b, []),
        source: a,
        target: b,
        changes: [],
      }));
      const changes: string[] = [];
      if (s && t && [...columns, ...indexes, ...foreignKeys].some((d) => d.state !== "same")) changes.push("content");
      return {
        key: `t:${name}`,
        name,
        state: stateOf(s, t, changes),
        source: s,
        target: t,
        changes,
        columns,
        indexes,
        foreignKeys,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every key of a difference (not of identical items): the default selection. */
export function differenceKeys(diffs: readonly TableDiff[]): Set<string> {
  const keys = new Set<string>();
  for (const t of diffs) {
    if (t.state === "same") continue;
    keys.add(t.key);
    for (const d of [...t.columns, ...t.indexes, ...t.foreignKeys]) if (d.state !== "same") keys.add(d.key);
  }
  return keys;
}

/**
 * The statements making the selected differences of the target (`schema` on `driver`)
 * match the source: drops of foreign keys and indexes first, then tables and columns,
 * then new indexes and foreign keys. A dropped foreign key has no portable name and a new
 * foreign table no known server: they are left as comments to write by hand.
 */
export function migrationSql(
  driver: DbDriver,
  schema: string,
  diffs: readonly TableDiff[],
  selected: ReadonlySet<string>,
): string {
  const first: string[] = [];
  const tables: string[] = [];
  const last: string[] = [];
  const foreign = new Set(diffs.filter((d) => (d.target ?? d.source)?.kind === "foreignTable").map((d) => d.name));
  // An unnamed key without actions: the comparison matches keys by their columns alone.
  const addForeignKeyConstraint = (table: string, k: DbForeignKey) =>
    foreign.has(refName(k))
      ? `-- no foreign key ${fkName(k)} on ${qualifiedName(driver, schema, table)}: a key cannot reference a foreign table`
      : addForeignKeySql(driver, schema, table, { ...k, name: null, onDelete: null, onUpdate: null });
  const keySupported = (key: DbKeyKind, foreignTable: boolean) => {
    const support = keySupport(driver, foreignTable);
    return key === "primary" ? support.primaryKey : support.uniqueKey;
  };
  const addKeyConstraint = (table: string, i: DbIndexInfo, foreignTable: boolean) =>
    keySupported(i.key!, foreignTable)
      ? addKeySql(driver, schema, table, i.key!, i.name, i.columns)
      : `-- add the ${i.key === "primary" ? "primary key" : "unique key"} ${i.name} on ${qualifiedName(driver, schema, table)} (${ident(driver, i.columns.join(", "))}) by hand`;
  const dropKeyConstraint = (table: string, i: DbIndexInfo, foreignTable: boolean) =>
    keySupported(i.key!, foreignTable)
      ? dropKeySql(driver, schema, table, i.key!, i.name)
      : `-- drop the ${i.key === "primary" ? "primary key" : "unique key"} ${i.name} of ${qualifiedName(driver, schema, table)} by hand`;
  for (const t of diffs) {
    const pick = (d: ItemDiff<unknown>) => selected.has(d.key) && d.state !== "same";
    if (t.state === "added") {
      if (!selected.has(t.key) || !t.source) continue;
      if (t.source.kind === "foreignTable") {
        tables.push(
          `-- create the foreign table ${qualifiedName(driver, schema, t.name)} (its server and options are not compared)`,
        );
        continue;
      }
      tables.push(
        createTableSql(
          driver,
          schema,
          t.name,
          t.source.columns.map((c, i) => ({ ...draftOf(c, i), original: null })),
        ).trimEnd(),
      );
      // The primary key's own index comes with the table.
      const key = t.source.columns.filter((c) => c.primaryKey).map((c) => norm(c.name));
      const isKey = (i: DbIndexInfo) =>
        i.unique && i.columns.length === key.length && i.columns.every((c) => key.includes(norm(c)));
      for (const i of t.source.indexes) {
        if (i.key === "primary") continue;
        if (i.key === "unique") last.push(addKeyConstraint(t.name, i, false));
        else if (!isKey(i)) last.push(createIndexSql(driver, schema, t.name, i));
      }
      for (const k of t.source.foreignKeys) last.push(addForeignKeyConstraint(t.name, k));
      continue;
    }
    if (t.state === "removed") {
      const kind = t.target?.kind === "foreignTable" ? "foreign table" : "table";
      if (selected.has(t.key)) tables.push(`drop ${kind} ${qualifiedName(driver, schema, t.name)};`);
      continue;
    }
    for (const k of t.foreignKeys)
      if (pick(k) && k.state === "removed")
        first.push(
          `-- drop the foreign key ${k.name} of ${qualifiedName(driver, schema, t.name)} (constraint name differs per database)`,
        );
    const foreignTable = t.target?.kind === "foreignTable" || t.source?.kind === "foreignTable";
    for (const i of t.indexes)
      if (pick(i) && (i.state === "removed" || i.state === "changed"))
        first.push(
          i.target!.key
            ? dropKeyConstraint(t.name, i.target!, foreignTable)
            : dropIndexSql(driver, schema, t.name, i.target!.name),
        );
    const drafts: ColumnDraft[] = [];
    t.columns.forEach((c, n) => {
      if (!pick(c)) return;
      if (c.state === "added") drafts.push({ ...draftOf(c.source!, n), original: null });
      else if (c.state === "removed") drafts.push({ ...draftOf(c.target!, n), dropped: true });
      else {
        const s = c.source!;
        drafts.push({ ...draftOf(c.target!, n), dataType: s.dataType, notNull: !s.nullable, default: s.default ?? "" });
      }
    });
    if (drafts.length) tables.push(...alterTableSql(driver, schema, t.name, t.name, drafts));
    // SQLite only adds and drops columns: a changed one is rebuilt by hand.
    if (driver === "sqlite")
      for (const c of t.columns)
        if (pick(c) && c.state === "changed")
          tables.push(
            `-- SQLite cannot alter ${qualifiedName(driver, schema, t.name)}.${ident(driver, c.name)} (${c.changes.join(", ")}): rebuild the table`,
          );
    const primaryKeyIndexHandled = t.indexes.some(
      (i) => pick(i) && (i.state === "added" || i.state === "changed") && i.source?.key === "primary",
    );
    const addedPrimaryKey = t.columns.some((c) => pick(c) && c.state === "added" && c.source?.primaryKey === true);
    if (!primaryKeyIndexHandled) {
      for (const c of t.columns)
        if (pick(c) && c.changes.includes("primary key"))
          last.push(
            `-- the primary key of ${qualifiedName(driver, schema, t.name)} changes at ${ident(driver, c.name)}`,
          );
      if (addedPrimaryKey)
        last.push(
          `-- the primary key of ${qualifiedName(driver, schema, t.name)} is not added: pick its key in the list or write it by hand`,
        );
    }
    for (const i of t.indexes)
      if (pick(i) && (i.state === "added" || i.state === "changed")) {
        if (i.source!.key) last.push(addKeyConstraint(t.name, i.source!, foreignTable));
        else last.push(createIndexSql(driver, schema, t.name, i.source!));
      }
    for (const k of t.foreignKeys)
      if (pick(k) && k.state === "added") last.push(addForeignKeyConstraint(t.name, k.source!));
  }
  const all = [...first, ...tables, ...last];
  return all.length ? `${all.join("\n")}\n` : "";
}
