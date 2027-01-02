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
  createTableKeySql,
  createTableSql,
  draftOf,
  dropIndexSql,
  dropKeySql,
  filledDefinition,
  ident,
  identityKindSql,
  identitySql,
  identityStart,
  indexDraftOf,
  keyName,
  keySupport,
  literal,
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
  /**
   * What differs, for a changed item: `type`, `nullable`, `default`, `primary key`, `unique`, `columns`, `references`,
   * `generated` (computed or not, stored or virtual), `expression`, `identity`.
   */
  changes: string[];
}

export interface TableDiff extends ItemDiff<TableSnapshot> {
  columns: ItemDiff<DbColumnInfo>[];
  indexes: ItemDiff<DbIndexInfo>[];
  foreignKeys: ItemDiff<DbForeignKey>[];
}

const norm = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * A column default or expression compared as SQL: case and spacing count only inside string literals. In MySQL
 * `\'` is a quote in one, elsewhere a backslash and its end: the text has both readings, so that either one
 * tells a difference.
 */
const normDefault = (s: string | null | undefined) =>
  [/('(?:[^']|'')*')/, /('(?:[^'\\]|''|\\[\s\S])*')/]
    .map((text) =>
      (s ?? "")
        .trim()
        .split(text)
        .map((part, i) => (i % 2 ? part : norm(part)))
        .join(""),
    )
    .join("\n");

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
 * Pairs indexes: one that enforces a key by its kind and columns, since its name is often the
 * server's (PostgreSQL `orders_pkey`, SQL Server `PK__orders__…`, Oracle `SYS_C…`); the rest by name.
 */
function pairIndexes(source: readonly DbIndexInfo[], target: readonly DbIndexInfo[]) {
  const left = new Set(target);
  const take = (of: (t: DbIndexInfo) => boolean) => {
    const t = [...left].find(of);
    if (t) left.delete(t);
    return t;
  };
  const columns = (i: DbIndexInfo) => norm(i.columns.join(","));
  const sameKeys = new Map(
    source.flatMap((s) => {
      const t = s.key && take((x) => x.key === s.key && columns(x) === columns(s));
      return t ? [[s, t] as const] : [];
    }),
  );
  const pairs = source.map((s): [DbIndexInfo | undefined, DbIndexInfo | undefined] => [
    s,
    sameKeys.get(s) ??
      // A table has one primary key: another one replaces it.
      (s.key === "primary"
        ? take((t) => t.key === "primary")
        : (take((t) => t.name === s.name) ?? take((t) => t.name.toLowerCase() === s.name.toLowerCase()))),
  ]);
  return [...pairs, ...[...left].map((t): [undefined, DbIndexInfo] => [undefined, t])];
}

function stateOf(source: unknown, target: unknown, changes: string[]): DiffState {
  if (!target) return "added";
  if (!source) return "removed";
  return changes.length ? "changed" : "same";
}

const isComputed = (c: DbColumnInfo) => c.generation === "computed";

/** `null` for a column that is no identity, as PostgreSQL's serial. */
const identityKind = (c: DbColumnInfo) => (c.generation === "generated" && c.generationKind) || null;

/** Whether two texts of a column differ. What one side doesn't tell can't be compared (SQLite's expressions). */
const differ = (a?: string | null, b?: string | null) => !!a && !!b && normDefault(a) !== normDefault(b);

/** Whether two identities start at another number or have another step. */
const startsElse = (s: DbColumnInfo, t: DbColumnInfo) => differ(s.identitySeed, t.identitySeed);

function columnChanges(s: DbColumnInfo, t: DbColumnInfo, keys: boolean): string[] {
  const out: string[] = [];
  if (norm(s.dataType) !== norm(t.dataType)) out.push("type");
  if (s.nullable !== t.nullable) out.push("nullable");
  if (normDefault(s.default) !== normDefault(t.default)) out.push("default");
  if (keys && s.primaryKey !== t.primaryKey) out.push("primary key");
  const bothComputed = isComputed(s) && isComputed(t);
  if (isComputed(s) !== isComputed(t) || (bothComputed && differ(s.generationKind, t.generationKind)))
    out.push("generated");
  if (differ(s.generationExpression, t.generationExpression)) out.push("expression");
  if (identityKind(s) !== identityKind(t) || startsElse(s, t)) out.push("identity");
  return out;
}

/** Oracle gives a computed column's expression and an identity's own sequence as the default too. */
const withOwnDefault = (c: DbColumnInfo) => (c.generationKind ? { ...c, default: null } : c);

/** A column as the list of differences shows it, in the words of `driver`. */
export function columnText(driver: DbDriver, c: DbColumnInfo): string {
  const filled = filledDefinition(driver, c);
  // SQL Server and Oracle write a computed column without its type.
  if (filled) return filled.startsWith(`${c.dataType} `) ? filled : `${c.dataType} ${filled}`;
  const unknown = filled === null ? (isComputed(c) ? " generated" : " identity") : "";
  return `${c.dataType}${unknown}${c.nullable ? "" : " not null"}${c.default ? ` default ${c.default}` : ""}`;
}

const PLAIN_IDENTITY = "identity column: written as a plain one";

/** What the line of a new column says when the column can differ from the source's. */
function newNote(driver: DbDriver, c: DbColumnInfo, filled: string | null | undefined): Pick<ColumnDraft, "note"> {
  if (filled === null) {
    if (!isComputed(c)) return { note: PLAIN_IDENTITY };
    return {
      note: `generated column: ${c.generationExpression ? "written as a plain one" : "its expression is missing"}`,
    };
  }
  if (driver === "oracle" && isComputed(c))
    return { note: "Oracle takes the type from the expression: it can differ from the source's" };
  return {};
}

/** A column to create as the source has it. */
function newDraft(driver: DbDriver, c: DbColumnInfo, key: number, added: boolean): ColumnDraft {
  const filled = filledDefinition(driver, c, added);
  return { ...draftOf(c, key), original: null, filled, ...newNote(driver, c, filled) };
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
      const of = (x?: TableSnapshot) => (x?.columns ?? []).map(withOwnDefault);
      const columns = pair(of(s), of(t), (c) => c.name).map(([a, b]) => {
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

/** What makes a changed column of the target be filled as the source's is, besides its new definition. */
interface FillChange {
  /** Statements before and after the column's other changes. */
  before?: string;
  after?: string;
  /** Dropped and added again, as the engine can't change it in place. */
  rebuild?: boolean;
  /** A comment above the statement that removes the values typed into the column. */
  lost?: string;
  /** Not altered: a comment that says what to do. */
  byHand?: string;
}

/** The engine of the script, and that of the source. */
interface Engines {
  driver: DbDriver;
  from: DbDriver;
}

/** Moves the new identity `col` of `q` past the numbers its rows hold, which PostgreSQL would give out again. */
function moveIdentitySql(q: string, col: string, name: string, source: DbColumnInfo): string {
  const [start, step] = identityStart(source);
  const next = step.startsWith("-")
    ? `least((select min(${col}) - 1 from ${q}), ${start})`
    : `greatest((select max(${col}) + 1 from ${q}), ${start})`;
  // Not `pg_get_serial_sequence`: for a column that was a serial it gives the serial's sequence.
  return (
    `select setval(d.objid, ${next}, false) from pg_depend d` +
    ` join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid` +
    ` where d.refobjid = ${literal(q)}::regclass and a.attname = ${literal(name)} and d.deptype = 'i';`
  );
}

/** What a column that is dropped to be added again loses. */
const GOES_TOO =
  "the column's checks, foreign key rules, grants and indexes can go with it: only the indexes listed here are created again";

function fillChange(
  { driver, from }: Engines,
  schema: string,
  table: string,
  { source, target, changes }: ItemDiff<DbColumnInfo>,
): FillChange {
  const [s, t] = [source!, target!];
  // SQLite alters no column: a comment says to rebuild the table.
  if (driver === "sqlite" || changes.every((c) => c === "primary key")) return {};
  const q = qualifiedName(driver, schema, table);
  const col = ident(driver, t.name);
  const cannot = (how: string) => `-- cannot alter ${q}.${col} (${changes.join(", ")}): ${how}`;
  if (isComputed(s)) {
    if (!s.generationExpression) return { byHand: cannot("the source's expression is missing") };
    if (!filledDefinition(driver, s)) return { byHand: cannot("generated columns are not written for this engine") };
    const lost = isComputed(t) ? {} : { lost: `-- the values in ${q}.${col} are lost: it becomes a generated column` };
    // MySQL alters a computed column in place, and a plain one to a stored one, but none from or to a virtual one.
    if (driver === "mysql" && s.generationKind === (isComputed(t) ? t.generationKind : "stored")) return lost;
    // Once the column is dropped, this engine can refuse the other one's expression.
    if (driver !== from) {
      const definition = columnText(from, s).replace(/\r\n?|\n/g, "\n-- ");
      return { byHand: cannot(`drop it and add it by hand, as the source is another engine: ${definition}`) };
    }
    return { rebuild: true, ...lost };
  }
  const alter = (what: string) => `alter table ${q} alter column ${col} ${what};`;
  let before: string | undefined;
  if (isComputed(t)) {
    // Only these two turn a stored column into a plain one that keeps its values.
    if (t.generationKind !== "stored" || (driver !== "postgres" && driver !== "mysql"))
      return { byHand: cannot("add a plain column, copy the values into it and drop this one") };
    if (driver === "postgres") before = alter("drop expression");
  }
  const [kind, had] = [identityKind(s), identityKind(t)];
  // MySQL's auto-increment is part of the definition.
  if (driver === "mysql" || !changes.includes("identity")) return { before };
  if (driver === "postgres") {
    if (!kind) return { before: alter("drop identity") };
    if (!had) return { before, after: `${alter(`add ${identitySql(s)}`)}\n${moveIdentitySql(q, col, t.name, s)}` };
    const [start, step] = identityStart(s);
    const set = [
      ...(kind === had ? [] : [`set ${identityKindSql(s)}`]),
      ...(startsElse(s, t) ? [`set start with ${start} set increment by ${step}`] : []),
    ];
    return { after: alter(set.join(" ")) };
  }
  if (driver === "oracle" && had) {
    const modify = (what: string) => `alter table ${q} modify (${col} ${what});`;
    if (!kind) return { before: modify("drop identity") };
    const [start, step] = identityStart(s);
    const options = startsElse(s, t) ? ` (increment by ${step})` : "";
    const after = modify(`${identityKindSql(s)} as identity${options}`);
    if (!options || start === identityStart(t)[0]) return { after };
    // Unlike PostgreSQL, Oracle counts from a new start at once.
    return {
      after: `${after}\n${cannot(`the start stays, a new one (${start}) can give out numbers the column already holds`)}`,
    };
  }
  return { before: cannot("rebuild the table") };
}

/**
 * The statements making the selected differences of the target (`schema` on `driver`)
 * match the source (on `from`): drops of foreign keys and indexes first, then tables and columns,
 * then new indexes and foreign keys. A dropped foreign key has no portable name and a new
 * foreign table no known server: they are left as comments to write by hand, like a change of a
 * generated or identity column that the script can't make. A comment also tells what a statement
 * loses and what was not compared.
 */
export function migrationSql(
  driver: DbDriver,
  schema: string,
  diffs: readonly TableDiff[],
  selected: ReadonlySet<string>,
  from: DbDriver = driver,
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
  const supported = (key: DbKeyKind) => keySupport(driver)[key === "primary" ? "primaryKey" : "uniqueKey"];
  const keyLabel = (i: DbIndexInfo) => `${i.key === "primary" ? "primary" : "unique"} key`;
  /** An index, or the key that one enforces. */
  const addIndex = (table: string, i: DbIndexInfo) => {
    if (i.key && supported(i.key)) return addKeySql(driver, schema, table, i.key, i.name, i.columns);
    if (i.key === "primary") {
      const columns = i.columns.map((c) => ident(driver, c)).join(", ");
      return `-- cannot add the primary key (${columns}) to ${qualifiedName(driver, schema, table)}: rebuild the table`;
    }
    // A unique index does the key's work. SQLite keeps the names of its own for itself.
    const name = /^sqlite_/i.test(i.name) ? keyName(driver, table, `${i.columns.join("_")}_uindex`) : i.name;
    return createIndexSql(driver, schema, table, { ...i, name });
  };
  const dropIndex = (table: string, i: DbIndexInfo) => {
    if (!i.key) return dropIndexSql(driver, schema, table, i.name);
    return supported(i.key)
      ? dropKeySql(driver, schema, table, i.key, i.name)
      : `-- cannot drop the ${keyLabel(i)} ${i.name} of ${qualifiedName(driver, schema, table)}: rebuild the table`;
  };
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
      // The primary key's own index comes with the table.
      const key = t.source.columns.filter((c) => c.primaryKey).map((c) => norm(c.name));
      const isKey = (i: DbIndexInfo) =>
        i.unique && i.columns.length === key.length && i.columns.every((c) => key.includes(norm(c)));
      const indexes = t.source.indexes.filter((i) => i.key !== "primary" && (i.key === "unique" || !isKey(i)));
      // MySQL takes an auto-increment only on the first column of a key. A column that doesn't start the primary key
      // gets it once its own index is there.
      const late = driver === "mysql" && t.source.columns.find((c) => identityKind(c) && norm(c.name) !== key[0]);
      const indexed = late && indexes.some((i) => norm(i.columns[0]) === norm(late.name));
      const drafts = t.columns.map(({ source: s }, i) =>
        late && s!.name === late.name
          ? { ...draftOf(s!, i), original: null, ...(!indexed && { note: PLAIN_IDENTITY }) }
          : newDraft(driver, s!, i, false),
      );
      tables.push(createTableSql(driver, schema, t.name, drafts).trimEnd());
      (indexed ? tables : last).push(...indexes.map((i) => addIndex(t.name, i)));
      if (indexed) {
        const draft = { ...draftOf(late, 0), filled: filledDefinition(driver, late) ?? null };
        tables.push(...alterTableSql(driver, schema, t.name, t.name, [draft]));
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
    for (const i of t.indexes)
      if (pick(i) && (i.state === "removed" || i.state === "changed")) first.push(dropIndex(t.name, i.target!));
    // A computed column reads others, in MySQL also computed ones before it: it is dropped before they are, and
    // added after they are. So the steps are, below 0: drop computed columns, the last one first, 0: drop others to
    // add them as computed ones, 1: add and change others, 2: add and change computed ones, 3: drop others.
    const steps: [order: number, draft: ColumnDraft, above?: string][] = [];
    const places = t.target!.columns.map((c) => c.name);
    const dropped = (o: DbColumnInfo, other: number) => (isComputed(o) ? -1 - places.indexOf(o.name) : other);
    const before: string[] = [];
    const after: string[] = [];
    const rebuilt = new Set<string>();
    t.columns.forEach((c, n) => {
      if (!pick(c)) return;
      const { source: s, target: o } = c;
      const gone = o && { ...draftOf(o, n), dropped: true };
      const change = s && o ? fillChange({ driver, from }, schema, t.name, c) : {};
      if (change.before) before.push(change.before);
      if (change.after) after.push(change.after);
      if (change.byHand) after.push(change.byHand);
      else if (!s) steps.push([dropped(o!, 3), gone!]);
      else if (!o) steps.push([isComputed(s) ? 2 : 1, newDraft(driver, s, n, true)]);
      else {
        const filled = s.generation || o.generation ? (filledDefinition(driver, s) ?? null) : undefined;
        const was = { ...draftOf(o, n), original: change.rebuild ? null : o };
        const draft = { ...was, dataType: s.dataType, notNull: !s.nullable, default: s.default ?? "", filled };
        if (change.rebuild) {
          steps.push([dropped(o, 0), { ...gone!, note: GOES_TOO }, change.lost]);
          steps.push([2, { ...draft, ...newNote(driver, s, filled) }]);
          rebuilt.add(norm(o.name));
        } else steps.push([isComputed(s) ? 2 : 1, draft, change.lost]);
      }
    });
    tables.push(...before);
    for (const [, draft, above] of steps.sort(([a], [b]) => a - b))
      tables.push(...(above ? [above] : []), ...alterTableSql(driver, schema, t.name, t.name, [draft]));
    tables.push(...after);
    for (const { name, source: s, target: o } of t.columns)
      if (s && o && isComputed(s) && isComputed(o) && !(s.generationExpression && o.generationExpression))
        tables.push(
          `-- not compared: the expression of ${qualifiedName(driver, schema, t.name)}.${ident(driver, name)} could not be read on ${s.generationExpression || o.generationExpression ? "one side" : "both sides"}`,
        );
    // The keys and indexes of a rebuilt column go with it.
    const isRebuilt = (names: readonly string[]) => names.some((c) => rebuilt.has(norm(c)));
    const kept = t.indexes.flatMap((i, n) =>
      i.target && !pick(i) && isRebuilt(i.target.columns) ? (indexDraftOf(i.target, n) ?? []) : [],
    );
    const indexes = kept.map((i) => ({ ...i, dropped: true }));
    first.push(...alterTableSql(driver, schema, t.name, t.name, [], undefined, { indexes }));
    for (const i of kept) {
      const create = createTableKeySql(driver, schema, t.name, [{ ...i, original: null }]).join("\n");
      if (i.kind === "index")
        last.push("-- only the columns and uniqueness of the next index are known: check the rest");
      last.push(create);
    }
    // SQLite only adds and drops columns: a changed one is rebuilt by hand.
    if (driver === "sqlite")
      for (const c of t.columns)
        if (pick(c) && c.state === "changed")
          tables.push(
            `-- SQLite cannot alter ${qualifiedName(driver, schema, t.name)}.${ident(driver, c.name)} (${c.changes.join(", ")}): rebuild the table`,
          );
    // MySQL's added auto-increment column brings the key along.
    const withKey = steps.some(([, d]) => !d.original && !d.dropped && d.filled?.endsWith(" primary key"));
    const added = t.indexes.filter((i) => pick(i) && (i.state === "added" || i.state === "changed"));
    const newKey = withKey || added.some((i) => i.source!.key === "primary");
    for (const c of t.columns) {
      if (!pick(c) || newKey) continue;
      if (c.changes.includes("primary key") || (isRebuilt([c.name]) && c.target!.primaryKey))
        last.push(`-- the primary key of ${qualifiedName(driver, schema, t.name)} changes at ${ident(driver, c.name)}`);
      else if (c.state === "added" && c.source!.primaryKey)
        last.push(
          `-- ${ident(driver, c.name)} is not in the primary key of ${qualifiedName(driver, schema, t.name)} yet`,
        );
    }
    for (const { source: i } of added) if (!(withKey && i!.key === "primary")) last.push(addIndex(t.name, i!));
    for (const k of t.foreignKeys)
      if (pick(k) ? k.state === "added" : k.target && isRebuilt(k.target.columns))
        last.push(addForeignKeyConstraint(t.name, (k.source ?? k.target)!));
  }
  const all = [...first, ...tables, ...last];
  return all.length ? `${all.join("\n")}\n` : "";
}
