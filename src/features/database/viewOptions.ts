/** What the tree's view options list: the folders and groups a database can have, and its levels. */
import type { DbDriver, DbTableKind } from "@/platform/ipc";
import { OTHER_FOLDERS, type DbNode, type Folder, type Group, type NamespaceNode } from "./nodes";

const ROUTINES: readonly Folder[] = ["routines", "procedures", "functions"];

/**
 * The folders and groups that can have members per driver, as `ide-db` reads them (`sql.rs`,
 * `snowflake/meta.rs`, `mongo/meta.rs`, the JDBC bridge): what *Empty Groups* shows. Every
 * driver lists tables, views and columns.
 */
const POSSIBLE: Record<DbDriver, { folders: readonly Folder[] } & Partial<Record<DbTableKind, readonly Group[]>>> = {
  sqlite: { folders: [], table: ["keys", "foreignKeys", "indexes", "triggers"], view: ["triggers"] },
  postgres: {
    folders: ["foreignTables", "materializedViews", ...ROUTINES, "sequences"],
    table: ["partitions", "keys", "foreignKeys", "indexes", "checks", "triggers"],
    view: ["triggers"],
    materializedView: ["indexes"],
    foreignTable: ["checks", "triggers"],
  },
  mysql: { folders: ROUTINES, table: ["keys", "foreignKeys", "indexes", "checks", "triggers"] },
  sqlServer: {
    folders: ROUTINES,
    table: ["keys", "foreignKeys", "indexes", "checks", "triggers"],
    view: ["indexes", "triggers"],
  },
  clickhouse: { folders: ["materializedViews"], table: ["keys", "indexes"] },
  oracle: {
    folders: [...ROUTINES, "packages", "sequences"],
    table: ["keys", "foreignKeys", "indexes", "checks", "triggers"],
    view: ["triggers"],
  },
  snowflake: {
    folders: ["materializedViews", ...ROUTINES, "sequences", ...Object.values(OTHER_FOLDERS)],
    table: ["keys", "foreignKeys"],
  },
  mongodb: { folders: [], table: ["keys", "indexes"], view: ["keys"] },
  jdbc: { folders: ["materializedViews"], table: ["keys"] },
};

/** Whether a schema of `driver` can have members in `folder`. */
export const canHaveFolder = (driver: DbDriver, folder: Folder): boolean =>
  folder === "tables" || folder === "views" || POSSIBLE[driver].folders.includes(folder);

/** Whether a table or view of `driver` can have members in `group`. */
export const canHaveGroup = (driver: DbDriver, kind: DbTableKind, group: Group): boolean =>
  !!POSSIBLE[driver][kind]?.includes(group);

/**
 * Whether the members of `group` are listed right under their table while *Object Elements* is off.
 * As in IDEA those are the columns; a partition is a table with no other place in the tree.
 */
export const listedWithoutGroups = (group: Group): boolean => group === "columns" || group === "partitions";

/** The databases or schemas to list: the `selected` ones, and with *All Namespaces* the ones left out too. */
export function listedNames(
  names: readonly string[],
  selected: readonly string[],
  all: boolean,
): { name: string; leftOut: boolean }[] {
  const chosen = new Set(selected);
  return names.flatMap((name) => (all || chosen.has(name) ? [{ name, leftOut: !chosen.has(name) }] : []));
}

export const isNamespace = (n: DbNode): n is NamespaceNode => n.kind === "database" || n.kind === "schema";

/** The database or schema that is the only one of its level: *Single-Object Levels* off shows its rows instead. */
export const onlyNamespace = (level: readonly DbNode[] | undefined): NamespaceNode | null => {
  const listed = level?.filter(isNamespace) ?? [];
  return listed.length === 1 ? listed[0]! : null;
};
