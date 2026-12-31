/**
 * The rows of a schema in the Database tree: what each folder lists, in which order, and the groups
 * of names that start the same.
 */
import type { DbRoutineInfo, DbSchemaObjects, DbTableElements, DbTableInfo } from "@/platform/ipc";
import { inNaturalOrder, passesObjectFilter, schemaNodeKey, treeIdentifier } from "./model";
import {
  objectName,
  otherFolder,
  routineFolder,
  tableFolder,
  type DbNode,
  type ElementGroup,
  type ElementNode,
  type Folder,
  type ObjectKind,
  type ObjectNode,
} from "./nodes";
import { topLevelTables } from "./partitions";
import type { TableRef } from "./tableInput";

type Schema = Pick<TableRef, "id" | "schema" | "catalog">;

export interface SchemaRowOptions {
  /** Schemas tab › Object filter of the data source. */
  objectFilter: string | null | undefined;
  naturalOrder: boolean;
  separateRoutines: boolean;
  byPrefix: boolean;
  /** *Generated Objects*: also the tables that Oracle made itself. */
  generated: boolean;
}

export interface SchemaRows {
  /** A folder's rows, which are objects and groups of them, and how many objects it has; no entry when it has none. */
  folders: ReadonlyMap<Folder, { rows: readonly DbNode[]; size: number }>;
  /** The listed tables and views, partitions included. */
  tables: readonly DbTableInfo[];
}

/** Overloads share a name, and in MySQL a procedure and a function can: the key tells them apart. */
export const routineKey = (folder: string, { name, kind, arguments: args }: DbRoutineInfo) =>
  `${folder}/${name}(${args}) ${kind}`;

/**
 * The start of `name` that *Schema Objects by Prefix* groups by: up to and including its first `_`,
 * `-` or `$`. `null` when it has none, or nothing after it.
 */
export function namePrefix(name: string): string | null {
  const length = name.search(/[_$-]/) + 1;
  return length > 0 && length < name.length ? name.slice(0, length) : null;
}

/** `nodes` of folder `key` with those that share a prefix in one group, at the place of its first member. */
export function groupByPrefix(nodes: readonly ObjectNode[], key: string, schema: Schema): DbNode[] {
  const groups = new Map<string, ObjectNode[]>();
  for (const node of nodes) {
    const prefix = namePrefix(objectName(node));
    if (prefix === null) continue;
    const members = groups.get(prefix) ?? [];
    groups.set(prefix, members);
    members.push({ ...node, prefix });
  }
  return nodes.flatMap((node): DbNode[] => {
    const prefix = namePrefix(objectName(node));
    const members = prefix === null ? undefined : groups.get(prefix);
    if (prefix === null || !members || members.length < 2) return [node];
    if (members[0]!.key !== node.key) return [];
    // No name in the tree starts with a colon, so the group's key is not the key of an object.
    return [{ kind: "prefixGroup", key: `${key}/:${prefix}`, prefix, members, ...schema }];
  });
}

function build(
  at: Schema,
  tables: readonly DbTableInfo[],
  objects: DbSchemaObjects | undefined,
  { objectFilter, naturalOrder, separateRoutines, byPrefix, generated }: SchemaRowOptions,
): SchemaRows {
  const schemaKey = schemaNodeKey(at.id, at.schema, at.catalog);
  const listed = <T extends { name: string }>(list: readonly T[] = []) =>
    (naturalOrder ? inNaturalOrder(list) : list).filter((o) => passesObjectFilter(o.name, objectFilter));
  const lists = new Map<Folder, ObjectNode[]>();
  const add = (folder: Folder, node: (folderKey: string) => ObjectNode) => {
    const nodes = lists.get(folder) ?? [];
    lists.set(folder, nodes);
    nodes.push(node(`${schemaKey}/${folder}`));
  };
  const listedTables = listed(tables).filter((table) => generated || !table.generated);
  // A partition whose parent is listed is under that parent, not here.
  for (const table of topLevelTables(at.schema, listedTables))
    add(tableFolder(table.kind), (folder) => ({
      kind: "table",
      key: `${folder}/${treeIdentifier(table.name, at.catalog)}`,
      table,
      ...at,
    }));
  for (const routine of listed(objects?.routines))
    add(routineFolder(routine.kind, separateRoutines), (folder) => ({
      kind: "routine",
      key: routineKey(folder, routine),
      routine,
      ...at,
    }));
  for (const pkg of listed(objects?.packages))
    add("packages", (folder) => ({ kind: "package", key: `${folder}/${pkg.name}`, package: pkg, ...at }));
  for (const sequence of listed(objects?.sequences))
    add("sequences", (folder) => ({ kind: "sequence", key: `${folder}/${sequence.name}`, sequence, ...at }));
  for (const object of listed(objects?.others)) {
    const kind = otherFolder(object.kind);
    if (kind) add(kind, (folder) => ({ kind: "object", key: `${folder}/${object.name}`, object, ...at }));
  }
  return {
    folders: new Map(
      [...lists].map(([folder, nodes]) => [
        folder,
        { rows: byPrefix ? groupByPrefix(nodes, `${schemaKey}/${folder}`, at) : nodes, size: nodes.length },
      ]),
    ),
    tables: listedTables,
  };
}

type Built<T> = WeakMap<readonly unknown[], { from: readonly unknown[]; rows: T }>;

/**
 * The rows made of `list`. The tree asks several times on every render and a schema can have thousands
 * of objects, so they are made again only when something in `from` changed.
 */
function once<T>(built: Built<T>, list: readonly unknown[], from: readonly unknown[], make: () => T): T {
  const known = built.get(list);
  if (known?.from.every((value, i) => value === from[i])) return known.rows;
  const rows = make();
  built.set(list, { from, rows });
  return rows;
}

const builtRows: Built<SchemaRows> = new WeakMap();

/** The rows of schema `at` with its loaded `tables` and `objects`. */
export function schemaRows(
  at: Schema,
  tables: readonly DbTableInfo[],
  objects: DbSchemaObjects | undefined,
  options: SchemaRowOptions,
): SchemaRows {
  const { objectFilter, naturalOrder, separateRoutines, byPrefix, generated } = options;
  const from = [
    at.id,
    at.schema,
    at.catalog,
    objects,
    objectFilter,
    naturalOrder,
    separateRoutines,
    byPrefix,
    generated,
  ];
  return once(builtRows, tables, from, () => build(at, tables, objects, options));
}

/** The rows of what a table has in `group`. `key`: the row they are under. */
export function elementNodes(
  group: ElementGroup,
  key: string,
  at: TableRef & { underSchema?: boolean },
  { primaryKey, foreignKeys, indexes, checks, triggers }: Omit<DbTableElements, "table">,
): ElementNode[] {
  switch (group) {
    case "keys":
      return primaryKey.length ? [{ kind: "key", key: `${key}/pk`, columns: primaryKey, ...at }] : [];
    case "foreignKeys":
      return foreignKeys.map((fk, i) => ({ kind: "foreignKey", key: `${key}/${i}`, fk, ...at }));
    case "indexes":
      return indexes.map((index) => ({ kind: "index", key: `${key}/${index.name}`, index, ...at }));
    case "checks":
      return checks.map((check) => ({ kind: "check", key: `${key}/${check.name}`, check, ...at }));
    case "triggers":
      return triggers.map((trigger) => ({ kind: "trigger", key: `${key}/${trigger.name}`, trigger, ...at }));
  }
}

const ELEMENT_GROUPS: readonly ElementGroup[] = ["keys", "foreignKeys", "indexes", "checks", "triggers"];

/** What the tree sorts an element by. Keys have no names there. */
function elementName(n: ElementNode): string {
  if (n.kind === "index") return n.index.name;
  if (n.kind === "check") return n.check.name;
  return n.kind === "trigger" ? n.trigger.name : n.table;
}

type ElementRows = ReadonlyMap<ElementGroup, readonly ElementNode[]>;
const builtElements: Built<ElementRows> = new WeakMap();

/** *Place Table Elements Under Schema*: the `elements` of schema `at` per group, of its `tables` that *Filter* does not hide. */
export function elementRows(
  { id, schema }: Schema,
  elements: readonly DbTableElements[],
  tables: readonly DbTableInfo[],
  hiddenKinds: readonly ObjectKind[],
  naturalOrder: boolean,
): ElementRows {
  return once(builtElements, elements, [id, schema, tables, hiddenKinds, naturalOrder], () => {
    const hidden: readonly string[] = hiddenKinds;
    const listed = new Set(tables.filter((t) => !hidden.includes(tableFolder(t.kind))).map((t) => t.name));
    const rows = (group: ElementGroup) => {
      const key = `${schemaNodeKey(id, schema)}/:${group}`;
      const nodes = elements.flatMap(({ table, ...e }) =>
        listed.has(table)
          ? elementNodes(group, `${key}/${table}`, { id, schema, table, underSchema: true }, e).map((node) => ({
              name: elementName(node),
              node,
            }))
          : [],
      );
      return (naturalOrder ? inNaturalOrder(nodes) : nodes).map(({ node }) => node);
    };
    return new Map(ELEMENT_GROUPS.map((group) => [group, rows(group)]));
  });
}
