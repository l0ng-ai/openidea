/** What the tree's view options list: the folders and groups a database can have, and its levels. */
import type { DbDriver, DbServerObjectKind, DbTableKind } from "@/platform/ipc";
import {
  OTHER_FOLDERS,
  type DbNode,
  type Folder,
  type Group,
  type NamespaceNode,
  type ObjectKind,
  type ObjectScope,
} from "./nodes";

/** The kinds of objects that belong to no schema: the label of their folder, and the icon of each. */
export const SERVER_OBJECT_KINDS: Record<DbServerObjectKind, { label: string; icon: string }> = {
  accessMethod: { label: "access methods", icon: "db-index" },
  cast: { label: "casts", icon: "db-routine" },
  collation: { label: "collations", icon: "db-sort" },
  eventTrigger: { label: "event triggers", icon: "db-trigger" },
  extension: { label: "extensions", icon: "plugin" },
  foreignDataWrapper: { label: "foreign data wrappers", icon: "plugin" },
  foreignServer: { label: "foreign servers", icon: "db-database" },
  language: { label: "languages", icon: "db-routine" },
  linkedServer: { label: "linked servers", icon: "db-database" },
  login: { label: "logins", icon: "review-default-avatar" },
  publication: { label: "publications", icon: "db-table" },
  role: { label: "roles", icon: "review-default-avatar" },
  serverRole: { label: "server roles", icon: "review-default-avatar" },
  tablespace: { label: "tablespaces", icon: "db-folder" },
  user: { label: "users", icon: "review-default-avatar" },
};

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
    folders: ["materializedViews", ...ROUTINES, "packages", "sequences"],
    table: ["keys", "foreignKeys", "indexes", "checks", "triggers"],
    view: ["triggers"],
    materializedView: ["keys", "foreignKeys", "indexes", "checks", "triggers"],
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

/** The kinds of objects without a schema that `sql::server_objects` in `ide-db` reads per driver, in its order. */
const SERVER_OBJECTS: Partial<Record<DbDriver, Partial<Record<ObjectScope, readonly DbServerObjectKind[]>>>> = {
  postgres: {
    server: ["role", "tablespace"],
    database: [
      "accessMethod",
      "cast",
      "extension",
      "foreignDataWrapper",
      "foreignServer",
      "language",
      "eventTrigger",
      "publication",
    ],
  },
  mysql: { server: ["user", "collation"] },
  sqlServer: { server: ["login", "serverRole", "linkedServer"], database: ["user", "role"] },
  oracle: { server: ["user", "role", "tablespace"] },
};
export const serverObjectKinds = (driver: DbDriver, scope: ObjectScope): readonly DbServerObjectKind[] =>
  SERVER_OBJECTS[driver]?.[scope] ?? [];
export const objectScopes = (driver: DbDriver): readonly ObjectScope[] =>
  (["database", "server"] as const).filter((scope) => serverObjectKinds(driver, scope).length);

/** The drivers whose tables' elements can be read for a whole schema (`table_elements` in `ide-db`). */
const READS_ELEMENTS: readonly DbDriver[] = ["sqlite", "postgres", "mysql", "sqlServer", "oracle"];
export const readsTableElements = (driver: DbDriver): boolean => READS_ELEMENTS.includes(driver);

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

/** Whether the tree can list objects of `kind` for a data source of `driver`. */
export function canListKind(driver: DbDriver, kind: ObjectKind): boolean {
  if (kind === "server" || kind === "database") return serverObjectKinds(driver, kind).length > 0;
  // Some JDBC drivers report foreign tables. *Empty Groups* leaves the folder out, as most have none.
  return canHaveFolder(driver, kind) || (driver === "jdbc" && kind === "foreignTables");
}
