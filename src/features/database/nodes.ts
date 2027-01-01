/** Nodes of the Database tool window tree and the objects they stand for. */
import type {
  DataSource,
  DbCheckInfo,
  DbColumnInfo,
  DbForeignKey,
  DbIndexInfo,
  DbSourceFolder,
  DbObjectKind as DbSchemaObjectKind,
  DbPackageInfo,
  DbRoutineInfo,
  DbSchemaObject,
  DbSequenceInfo,
  DbServerObject,
  DbServerObjectKind,
  DbServerObjects,
  DbTableInfo,
  DbTableKind,
  DbTriggerInfo,
} from "@/platform/ipc";
import type { DbObjectRef } from "./objects";
import type { TableRef } from "./tableInput";
import type { ListedVirtualKey } from "./virtualKeys";

export type Group =
  | "columns"
  | "partitions"
  | "keys"
  | "foreignKeys"
  /** *Virtual Objects*: relations saved with the data source, not in the database. */
  | "virtualForeignKeys"
  | "indexes"
  | "checks"
  | "triggers";

/** The groups that *Place Table Elements Under Schema* also lists for a whole schema. */
export type ElementGroup = Exclude<Group, "columns" | "partitions" | "virtualForeignKeys">;

/** Whose objects without a schema: the server's, or those of one of its databases. */
export type ObjectScope = keyof DbServerObjects;

/** Schema folders; routines can optionally be separated into procedures and functions. */
export type Folder =
  | "tables"
  | "foreignTables"
  | "views"
  | "materializedViews"
  | "routines"
  | "procedures"
  | "functions"
  | "packages"
  | "sequences"
  | OtherFolder;

/** Folders of object kinds only some databases have (Snowflake), by the kind the backend names. */
export const OTHER_FOLDERS = {
  stage: "stages",
  stream: "streams",
  task: "tasks",
  pipe: "pipes",
  fileFormat: "fileFormats",
} as const;

export type OtherFolder = (typeof OTHER_FOLDERS)[keyof typeof OTHER_FOLDERS];

/** The folder an object of `kind` is listed in (unknown kinds are not shown). */
export const otherFolder = (kind: string): OtherFolder | undefined =>
  (OTHER_FOLDERS as Record<string, OtherFolder | undefined>)[kind];

export const FOLDER_LABELS: Record<Folder, string> = {
  tables: "tables",
  foreignTables: "foreign tables",
  views: "views",
  materializedViews: "materialized views",
  routines: "routines",
  procedures: "procedures",
  functions: "functions",
  packages: "packages",
  sequences: "sequences",
  stages: "stages",
  streams: "streams",
  tasks: "tasks",
  pipes: "pipes",
  fileFormats: "file formats",
};

/** What *Filter* offers: the kinds of schema objects, by the folder that lists them, and the objects without a schema. */
export const OBJECT_KINDS = [
  "tables",
  "foreignTables",
  "views",
  "materializedViews",
  "routines",
  "packages",
  "sequences",
  "stages",
  "streams",
  "tasks",
  "pipes",
  "fileFormats",
  "server",
  "database",
] as const satisfies readonly (Folder | ObjectScope)[];

export type ObjectKind = (typeof OBJECT_KINDS)[number];

/** The folder a table, view or materialized view is listed in. */
export function tableFolder(kind: DbTableKind): Folder {
  if (kind === "foreignTable") return "foreignTables";
  return kind === "view" ? "views" : kind === "materializedView" ? "materializedViews" : "tables";
}

export function tableIcon(kind: DbTableKind | undefined): string {
  if (kind === "foreignTable") return "db-foreign-table";
  return kind === "view" ? "db-view" : kind === "materializedView" ? "db-matview" : "db-table";
}

/** A column's icon: its key, and a ring when it takes no NULL. Without `nullable`, as in a computed column, no ring. */
export function columnIcon(c: { primaryKey?: boolean; foreignKey?: boolean; nullable?: boolean }): string {
  const icon = c.primaryKey ? "db-column-key" : c.foreignKey ? "db-column-fk" : "db-column";
  return c.nullable === false ? `${icon}-not-null` : icon;
}

/** A table, a foreign one included, and not a view. */
export const isTable = (kind: DbTableKind): boolean => kind === "table" || kind === "foreignTable";

/** What SQL calls a table, view or materialized view. */
export const TABLE_KIND_SQL: Record<DbTableKind, string> = {
  table: "table",
  foreignTable: "foreign table",
  view: "view",
  materializedView: "materialized view",
};

/** IDEA's *Separate Procedures and Functions* option: the folder a routine is listed in. */
export function routineFolder(kind: DbRoutineInfo["kind"], separate = false): "routines" | "procedures" | "functions" {
  if (!separate) return "routines";
  return kind === "procedure" ? "procedures" : "functions";
}

type InSchema = Pick<TableRef, "id" | "catalog" | "schema">;

/** `leftOut`: the Schemas selection leaves it out, and it is listed for *All Namespaces* only. */
export type NamespaceNode =
  /** DuckDB's `catalog` stays on the session of `id`; other databases have their own target. */
  | {
      kind: "database";
      key: string;
      id: string;
      name: string;
      current: boolean;
      catalog?: string;
      leftOut?: boolean;
    }
  | ({ kind: "schema"; key: string; leftOut?: boolean } & InSchema);

/** An object as its schema's folder lists it. `prefix`: the start of its name, which the group it is in shows. */
export type ObjectNode = { key: string; prefix?: string } & (
  | ({ kind: "table"; table: DbTableInfo } & InSchema)
  | { kind: "routine"; id: string; schema: string; routine: DbRoutineInfo }
  | { kind: "package"; id: string; schema: string; package: DbPackageInfo }
  | { kind: "sequence"; id: string; schema: string; sequence: DbSequenceInfo }
  /** A stage, stream, task, pipe or file format: listed by name. */
  | { kind: "object"; id: string; schema: string; object: DbSchemaObject }
);

/** `underSchema`: in the schema's own folder of these, not under the table. */
type InTable = TableRef & { underSchema?: boolean };

/** What a table has beside its columns. */
export type ElementNode = { key: string } & (
  | ({ kind: "key"; columns: string[] } & InTable)
  | ({ kind: "foreignKey"; fk: DbForeignKey; virtual?: ListedVirtualKey } & InTable)
  | ({ kind: "index"; index: DbIndexInfo } & InTable)
  | ({ kind: "check"; check: DbCheckInfo } & InTable)
  | ({ kind: "trigger"; trigger: DbTriggerInfo } & InTable)
);

export type DbNode =
  | { kind: "workspace"; key: string }
  | { kind: "source"; key: string; source: DataSource }
  | { kind: "sourceFolder"; key: string; folder: DbSourceFolder }
  /** *Databases and Schemas*: the folder around the databases or schemas of a source or database. */
  | { kind: "namespaces"; key: string; id: string; label: "databases" | "schemas"; members: readonly NamespaceNode[] }
  | NamespaceNode
  /** `empty`: shown for *Empty Groups* only. */
  | ({ kind: "folder"; key: string; folder: Folder; empty?: boolean } & InSchema)
  /** *Schema Objects by Prefix*: the objects of one folder whose names start with `prefix`. */
  | ({ kind: "prefixGroup"; key: string; prefix: string; members: readonly ObjectNode[] } & InSchema)
  | ObjectNode
  | ({ kind: "group"; key: string; group: Group; empty?: boolean } & TableRef)
  | ({ kind: "column"; key: string; column: DbColumnInfo; foreignKey: boolean } & TableRef)
  | ElementNode
  /** *Place Table Elements Under Schema*: what the tables of a schema have, one kind of it. */
  | ({
      kind: "elementFolder";
      key: string;
      group: ElementGroup;
      members: readonly ElementNode[];
      empty: boolean;
    } & InSchema)
  /** *Server and Database Objects*: the folders of the objects without a schema that target `id` lists. */
  | { kind: "serverObjects"; key: string; id: string; scope: ObjectScope }
  | {
      kind: "serverFolder";
      key: string;
      id: string;
      objectKind: DbServerObjectKind;
      /** Absent until they are read, which opening the folder does. */
      objects?: readonly DbServerObject[];
      empty: boolean;
    }
  | { kind: "serverObject"; key: string; id: string; objectKind: DbServerObjectKind; object: DbServerObject }
  /** *Query Files*: the consoles and SQL files of data source `id`. */
  | { kind: "queryFiles"; key: string; id: string; files: readonly string[] }
  /** `id`: the connection target the file runs on. */
  | { kind: "queryFile"; key: string; id: string; path: string }
  | { kind: "message"; key: string; text: string; error?: boolean; loading?: boolean };

export function objectName(n: ObjectNode): string {
  switch (n.kind) {
    case "table":
      return n.table.name;
    case "routine":
      return n.routine.name;
    case "package":
      return n.package.name;
    case "sequence":
      return n.sequence.name;
    case "object":
      return n.object.name;
  }
}

/** The connection target a node belongs to. */
export function nodeTarget(n: DbNode): string | null {
  if (n.kind === "workspace") return null;
  if (n.kind === "source") return n.source.id ?? null;
  if (n.kind === "sourceFolder" || n.kind === "message") return null;
  if ("id" in n && typeof n.id === "string") return n.id;
  return n.key.split("/")[0] ?? null;
}

/** The schema a node is, or is inside of; `null` for data sources, databases and messages. */
export function nodeSchema(n: DbNode): string | null {
  return "schema" in n && n.schema ? n.schema : null;
}

/** The table (or view) a node is, or is inside of. */
export function tableOf(n: DbNode): (TableRef & { view: boolean; kind: DbTableKind }) | null {
  if (n.kind === "table")
    return {
      id: n.id,
      catalog: n.catalog,
      schema: n.schema,
      table: n.table.name,
      view: !isTable(n.table.kind),
      kind: n.table.kind,
    };
  if ("table" in n && typeof n.table === "string")
    return { id: n.id, catalog: n.catalog, schema: n.schema, table: n.table, view: false, kind: "table" };
  return null;
}

/** A routine, package, trigger or sequence node: what Go to DDL / Quick Documentation read. */
export function schemaObjectOf(
  n: DbNode,
): { id: string; schema: string; kind: DbSchemaObjectKind; name: string } | null {
  if (n.kind === "routine") return { id: n.id, schema: n.schema, kind: n.routine.kind, name: n.routine.name };
  if (n.kind === "package") return { id: n.id, schema: n.schema, kind: "package", name: n.package.name };
  if (n.kind === "sequence") return { id: n.id, schema: n.schema, kind: "sequence", name: n.sequence.name };
  if (n.kind === "trigger") return { id: n.id, schema: n.schema, kind: "trigger", name: n.trigger.name };
  return null;
}

/** Whether Go to DDL can open something for `n`. It cannot for tables of an attached DuckDB database (`catalog`). */
export function hasDdl(n: DbNode): boolean {
  if (schemaObjectOf(n)) return true;
  const table = tableOf(n);
  return !!table && table.catalog === undefined;
}

/** The schema object a node stands for (Rename, Drop, Copy Reference). */
export function objectOf(n: DbNode): DbObjectRef | null {
  switch (n.kind) {
    case "schema":
      return { kind: "schema", schema: n.schema, name: n.schema };
    case "table":
      return { kind: n.table.kind, schema: n.schema, name: n.table.name };
    case "column":
      return {
        kind: "column",
        schema: n.schema,
        name: n.table,
        column: n.column.name,
        ...(n.column.defaultConstraint ? { defaultConstraint: n.column.defaultConstraint } : {}),
      };
    case "index":
      return { kind: "index", schema: n.schema, name: n.index.name, table: n.table };
    case "routine":
      return { kind: n.routine.kind, schema: n.schema, name: n.routine.name, arguments: n.routine.arguments };
    case "package":
      return { kind: "package", schema: n.schema, name: n.package.name };
    case "sequence":
      return { kind: "sequence", schema: n.schema, name: n.sequence.name };
    case "trigger":
      return { kind: "trigger", schema: n.schema, name: n.trigger.name, table: n.table };
    default:
      return null;
  }
}
