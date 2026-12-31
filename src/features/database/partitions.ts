/** PostgreSQL declarative partitions in the schema's table list (issue #13735). */
import type { DbTableInfo } from "@/platform/ipc";

/** A table's parent partitioned table as `schema.name`; `undefined` for plain tables and views. */
export const parentOf = (t: DbTableInfo): string | undefined => t.parent || undefined;

/** The qualified `schema.name` of a table listed in `schema`. */
const qualified = (schema: string, name: string): string => `${schema}.${name}`;

/** The tables and views listed directly under a schema's folders: a partition (which may be a
 * foreign table) whose parent partitioned table appears in the same list moves into that parent's
 * `partitions` group instead, so it is not counted or listed twice. A partition whose parent is not shown
 * (another schema, hidden by the object filter, or a plain `INHERITS` child) stays in the
 * flat list. */
export function topLevelTables(schema: string, tables: readonly DbTableInfo[]): DbTableInfo[] {
  const shown = new Set(tables.filter((t) => t.kind === "table").map((t) => qualified(schema, t.name)));
  return tables.filter((t) => !parentOf(t) || !shown.has(parentOf(t)!));
}

/** The partitions of `table`, given its qualified `schema.name`, that are grouped under it. */
export function partitionsOf(table: string, tables: readonly DbTableInfo[]): DbTableInfo[] {
  return tables.filter((t) => parentOf(t) === table);
}

/** The chain of shown parent partitioned tables (outermost first) above `table` in `schema`. */
export function partitionAncestors(
  schema: string,
  table: string,
  tables: readonly DbTableInfo[],
  matchName: (left: string, right: string) => boolean = (left, right) => left === right,
): string[] {
  const byQualifiedName = new Map<string, DbTableInfo>();
  for (const entry of tables) {
    if (entry.kind === "table") byQualifiedName.set(qualified(schema, entry.name), entry);
  }
  const match = tables.find((entry) => matchName(entry.name, table));
  if (!match) return [];
  const ancestors: string[] = [];
  const visited = new Set<string>([qualified(schema, match.name)]);
  for (let current: DbTableInfo | undefined = match; current && ancestors.length < tables.length;) {
    const parentQualified = parentOf(current);
    if (!parentQualified || visited.has(parentQualified)) break;
    visited.add(parentQualified);
    const parent = byQualifiedName.get(parentQualified);
    if (!parent) break;
    ancestors.unshift(parent.name);
    current = parent;
  }
  return ancestors;
}
