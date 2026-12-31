/**
 * Database tool window (IDEA's layout): data source → database (PostgreSQL) → schema → `tables` /
 * `foreign tables` / `views` / `materialized views` / `routines` (optionally `procedures` / `functions`) /
 * `packages` / `sequences` folders → table → `columns` / `keys` / `foreign keys` / `indexes` / `checks` /
 * `triggers`, with counts and column types, loaded lazily. After the databases come the objects that belong
 * to no schema and the data source's `query files`. Folders and groups are view options: a row's
 * key names the folder and group it belongs to even while they are not shown, and never a group that only
 * an option adds, so what is expanded, selected and navigated to stays the same.
 * Double-click a table to open its data, a data source to open its query console.
 */
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import clsx from "clsx";
import type {
  DataSource,
  DbDatabases,
  DbForeignKey,
  DbServerObject,
  DbServerObjectKind,
  DbTableDetails,
} from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { formatClock, formatDateTime } from "@/platform/dateFormat";
import { shortcutLabel } from "@/platform/keymap";
import { basename } from "@/platform/project";
import {
  Button,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  Menu,
  registerDropTarget,
  Spinner,
  Toolbar,
  Tree,
  showContextMenu,
  tooltipAttrs,
  type TreeHandle,
  T,
} from "@/ui";
import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import { databaseSelectionWhen, useMenuSlotItems } from "@/workbench/contributions";
import {
  databaseKey,
  inNaturalOrder,
  schemaNodeKey,
  shownNames,
  sourceIcon,
  splitTarget,
  targetOf,
  treeIdentifier,
} from "./model";
import { runsSql } from "./objects";
import { IntrospectionPicker } from "./IntrospectionPicker";
import {
  FOLDER_LABELS,
  OBJECT_KINDS,
  columnIcon,
  hasDdl,
  nodeSchema,
  nodeTarget,
  objectName,
  routineFolder,
  schemaObjectOf,
  tableIcon,
  type DbNode as Node,
  type Folder,
  type Group,
  type NamespaceNode,
  type ObjectScope,
} from "./nodes";
import {
  connect,
  consoleSource,
  detailsKey,
  duckdbCatalogTree,
  listsTreeDatabases,
  loadDatabases,
  loadDetails,
  loadSchemas,
  loadServerObjects,
  loadSources,
  loadSourceFolders,
  loadTableElements,
  loadTableSizes,
  loadTables,
  moveSourcesToFolder,
  openConsole,
  openConsoleFile,
  openObjectDdl,
  saveSourceVisibility,
  schemasKey,
  tablesKey,
  tablesReadAt,
  useDatabase,
  type Loaded,
} from "./store";
import { DB_COLUMNS_DRAG } from "./columnDrop";
import { partitionsOf } from "./partitions";
import { openQueryFiles, useQueryFiles } from "./queryFiles";
import { elementNodes, elementRows, routineKey, schemaRows } from "./schemaRows";
import { MANAGED_CONSOLE_PATH } from "./sqlLanguage";
import { DB_VIEW_FOCUS, canCompareStructure, databaseTree, openTableData, useViewOptionsMenu } from "./treeActions";
import { databaseSelection, newMenu, nodeMenu } from "./treeMenu";
import {
  SERVER_OBJECT_KINDS,
  canHaveFolder,
  canHaveGroup,
  isNamespace,
  listedNames,
  listedWithoutGroups,
  objectScopes,
  onlyNamespace,
  readsTableElements,
  serverObjectKinds,
} from "./viewOptions";
import { listedVirtualKeys } from "./virtualKeys";
import styles from "./Database.module.css";
import { formatMessage, tx, useI18n, useTx } from "@/platform/i18n";
import { databaseRequest } from "./requests";

const GROUP_LABELS: Record<Group, string> = {
  columns: "columns",
  partitions: "partitions",
  keys: "keys",
  foreignKeys: "foreign keys",
  virtualForeignKeys: "virtual foreign keys",
  indexes: "indexes",
  checks: "checks",
  triggers: "triggers",
};

const GROUPS = Object.keys(GROUP_LABELS) as Group[];

const SOURCE_DRAG = "application/x-openidea-db-sources";

/** Ghost for a column drag: the dragged names only, one per line — not the full-width row. */
function columnDragGhost(payload: string): HTMLElement {
  const ghost = document.createElement("div");
  ghost.className = styles.dragGhost!;
  for (const name of JSON.parse(payload) as string[]) {
    const line = document.createElement("div");
    line.textContent = name;
    ghost.appendChild(line);
  }
  return ghost;
}

/** IntelliJ lists data sources alphabetically, not in save order. */
const byName = (a: { name?: string }, b: { name?: string }) => (a.name ?? "").localeCompare(b.name ?? "");

type SourceNode = Extract<Node, { kind: "source" }>;
type DatabaseNode = Extract<Node, { kind: "database" }>;
/** A row whose children are databases or schemas, or the rows of the only one (*Single-Object Levels*). */
const holdsNamespaces = (n: Node): n is SourceNode | DatabaseNode => n.kind === "source" || n.kind === "database";
/** Rows whose grey text is a count. */
const COUNTED = new Set<Node["kind"]>([
  "source",
  "sourceFolder",
  "namespaces",
  "folder",
  "prefixGroup",
  "group",
  "elementFolder",
  "serverFolder",
  "queryFiles",
]);
/** Rows whose grey text describes the object, which *Comments Instead of Details* replaces. */
const DETAILED = new Set<Node["kind"]>([
  "table",
  "column",
  "routine",
  "sequence",
  "object",
  "trigger",
  "key",
  "foreignKey",
  "index",
  "check",
  "serverObject",
]);
const hasDetails = (n: Node) => DETAILED.has(n.kind);
/** A row that only a view option adds, around rows that are listed without it too. */
const isAddedGroup = (n: Node) => n.kind === "namespaces" || n.kind === "prefixGroup" || n.kind === "serverObjects";

const sourceNode = (source: DataSource): SourceNode => ({ kind: "source", key: source.id ?? "", source });

/** What the tree calls the level of names under a source or database: these keep tables right in their databases. */
const levelLabel = (source: DataSource | undefined, databases: boolean) =>
  databases || source?.driver === "clickhouse" || source?.vendor === "clickhouse" || source?.driver === "mongodb"
    ? "databases"
    : "schemas";

function status<T>(key: string, l: Loaded<T> | undefined, map: (v: T) => Node[]): Node[] | undefined {
  if (!l) return undefined;
  if (l.status === "loading") return undefined;
  if (l.status === "error") return [{ kind: "message", key: `${key}/err`, text: l.message, error: true }];
  const nodes = map(l.value);
  return nodes.length ? nodes : [{ kind: "message", key: `${key}/empty`, text: "Empty" }];
}

/** Rows listed beside others: while they load a row of their own says so, as the others can be there already. */
function extraRows<T>(key: string, l: Loaded<T> | undefined, map: (v: T) => Node[]): Node[] {
  if (l?.status === "loading") return [{ kind: "message", key: `${key}/loading`, text: tx("Loading…"), loading: true }];
  return l?.status === "ok" ? map(l.value) : (status(key, l, map) ?? []);
}

const primaryKey = (d: DbTableDetails) => d.columns.filter((c) => c.primaryKey).map((c) => c.name);

const relationText = (k: DbForeignKey) => `(${k.columns.join(", ")}) → ${k.refTable} (${k.refColumns.join(", ")})`;

/** How many members the details of a table list in `g`. */
function groupSize(d: DbTableDetails, g: Exclude<Group, "partitions" | "virtualForeignKeys">): number {
  if (g === "columns") return d.columns.length;
  if (g === "keys") return primaryKey(d).length ? 1 : 0;
  if (g === "foreignKeys") return d.foreignKeys.length;
  if (g === "checks") return d.checks?.length ?? 0;
  if (g === "triggers") return d.triggers.length;
  return d.indexes.length;
}

const SIZE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

function sizeText(bytes: number, format: Intl.NumberFormat): string {
  let unit = 0;
  while (bytes >= 1024 && unit < SIZE_UNITS.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${format.format(bytes)} ${SIZE_UNITS[unit]}`;
}

/** Keeps inline column comments short; the row tooltip carries the full text. */
function clipComment(comment: string, max: number): string {
  return comment.length <= max ? comment : `${comment.slice(0, max - 1).trimEnd()}…`;
}

export function DatabaseView() {
  const t = useTx();
  const locale = useI18n((s) => s.locale);
  const sizeFormat = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }), [locale]);
  // Only what the tree shows: query output, results and executions change on every streamed row.
  const st = useDatabase(
    useShallow((s) => ({
      sources: s.sources,
      folders: s.folders,
      loaded: s.loaded,
      foldersLoaded: s.foldersLoaded,
      connected: s.connected,
      unencrypted: s.unencrypted,
      databases: s.databases,
      schemas: s.schemas,
      tables: s.tables,
      tableSizes: s.tableSizes,
      elements: s.elements,
      serverObjects: s.serverObjects,
      details: s.details,
      objects: s.objects,
      hiddenKinds: s.hiddenKinds,
      groupNamespaces: s.groupNamespaces,
      groupServerObjects: s.groupServerObjects,
      groupSchemaObjects: s.groupSchemaObjects,
      groupObjectElements: s.groupObjectElements,
      groupByPrefix: s.groupByPrefix,
      separateProceduresAndFunctions: s.separateProceduresAndFunctions,
      elementsUnderSchema: s.elementsUnderSchema,
      naturalOrder: s.naturalOrder,
      sortSources: s.sortSources,
      showAllNamespaces: s.showAllNamespaces,
      showEmptyGroups: s.showEmptyGroups,
      showSingleLevels: s.showSingleLevels,
      showGenerated: s.showGenerated,
      showVirtualObjects: s.showVirtualObjects,
      showQueryFiles: s.showQueryFiles,
      showTableComments: s.showTableComments,
      showTableSizes: s.showTableSizes,
      commentsInsteadOfDetails: s.commentsInsteadOfDetails,
      showRefreshTime: s.showRefreshTime,
      boldSources: s.boldSources,
      treeExpanded: s.treeExpanded,
      treeReveal: s.treeReveal,
    })),
  );
  const queryFiles = useQueryFiles((s) => s.files);
  const folders = OBJECT_KINDS.flatMap((kind): readonly Folder[] => {
    if (st.hiddenKinds.includes(kind) || kind === "server" || kind === "database") return [];
    return kind === "routines" && st.separateProceduresAndFunctions ? ["procedures", "functions"] : [kind];
  });
  const tree = useRef<TreeHandle>(null);
  const treeHost = useRef<HTMLDivElement>(null);
  const connecting = useRef(new Set<string>());
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  useEffect(() => {
    if (!st.loaded) void loadSources();
  }, [st.loaded]);
  useEffect(() => {
    if (!st.foldersLoaded) void loadSourceFolders();
  }, [st.foldersLoaded]);
  useEffect(() => {
    const host = treeHost.current;
    if (!host) return;
    const folderAt = (x: number, y: number) => {
      const key = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tree-key]")?.dataset.treeKey;
      return key?.startsWith("source-folder:")
        ? useDatabase.getState().folders.find((folder) => key === `source-folder:${folder.id}`)
        : undefined;
    };
    return registerDropTarget(host, {
      accepts: (type) => type === SOURCE_DRAG,
      over: (_data, x, y) => setDropFolder(folderAt(x, y)?.id ?? null),
      leave: () => setDropFolder(null),
      drop: (data, x, y) => {
        const folder = folderAt(x, y);
        setDropFolder(null);
        if (!folder) return;
        try {
          const sources = JSON.parse(data.payload) as unknown;
          if (Array.isArray(sources) && sources.every((source) => typeof source === "string"))
            void moveSourcesToFolder(sources, folder.id);
        } catch {
          // A malformed payload can only come from this view; ignore it.
        }
      },
    });
  }, [st.folders.length, st.sources.length]);
  const roots = useMemo<Node[]>(() => {
    const grouped = new Set(st.folders.flatMap((folder) => folder.sources));
    const sourceFolders = [...st.folders];
    const ungrouped = st.sources.filter((source) => !grouped.has(source.id ?? ""));
    if (st.sortSources) {
      sourceFolders.sort((a, b) => a.order - b.order || byName(a, b));
      ungrouped.sort(byName);
    }
    return [
      ...sourceFolders.map((folder): Node => ({ kind: "sourceFolder", key: `source-folder:${folder.id}`, folder })),
      ...ungrouped.map(sourceNode),
      { kind: "workspace", key: ":query-workspace" },
    ];
  }, [st.folders, st.sources, st.sortSources]);

  /** What the loaded schema `n` is, or is in, lists. */
  const rowsOf = (n: { id: string; schema: string; catalog?: string }) => {
    const { id, schema, catalog } = n;
    const tables = st.tables[tablesKey(id, schema, catalog)];
    if (tables?.status !== "ok") return undefined;
    // A DuckDB catalog lists tables and views only.
    const objects = catalog === undefined ? st.objects[tablesKey(id, schema)] : undefined;
    return schemaRows({ id, schema, catalog }, tables.value, objects, {
      objectFilter: sourceOf(id)?.introspection?.objectFilter,
      naturalOrder: st.naturalOrder,
      separateRoutines: st.separateProceduresAndFunctions,
      byPrefix: st.groupByPrefix,
      generated: st.showGenerated,
    });
  };
  const detailsOf = (id: string, schema: string, table: string, catalog?: string) => {
    const d = st.details[detailsKey(id, schema, table, catalog)];
    return d?.status === "ok" ? d.value : null;
  };

  const sourceOf = (target: string) => st.sources.find((s) => s.id === splitTarget(target).id);
  const driverOf = (target: string) => sourceOf(target)?.driver ?? "sqlite";
  const schemaOverride = (target: string, database: string | null) => {
    const overrides = sourceOf(target)?.introspection?.schemasByDatabase;
    return database !== null && overrides && Object.hasOwn(overrides, database) ? overrides[database] : undefined;
  };
  const defaultSchemas = (target: string, names: string[]) => {
    const i = sourceOf(target)?.introspection;
    return shownNames(names, i?.allSchemas, i?.schemas);
  };
  const exactNames = (available: string[], choice: readonly string[]) => {
    const picked = new Set(choice);
    return available.filter((name) => picked.has(name));
  };
  const shownSchemas = (target: string, names: string[], database: string | null) => {
    const override = schemaOverride(target, database);
    if (!override) return defaultSchemas(target, names);
    return override.all ? names : exactNames(names, override.names ?? []);
  };
  const shownDatabases = (id: string, v: DbDatabases) => {
    const i = sourceOf(id)?.introspection;
    return shownNames(v.names, i?.allDatabases, i?.databases, v.current);
  };

  const schemasOf = (key: string, id: string, database: string | null, catalog?: string) =>
    status(key, st.schemas[schemasKey(id, catalog)], (v) =>
      listedNames(v, shownSchemas(id, v, database), st.showAllNamespaces).map(({ name, leftOut }): Node => ({
        kind: "schema",
        key: schemaNodeKey(id, name, catalog),
        id,
        schema: name,
        catalog,
        leftOut,
      })),
    );

  /** The databases or schemas listed under `n`; `undefined` while they are not loaded. */
  const namespacesOf = (n: SourceNode | DatabaseNode): Node[] | undefined => {
    if (n.kind === "database") return schemasOf(n.key, n.id, n.name, n.catalog);
    const id = n.source.id ?? "";
    if (!listsTreeDatabases(n.source)) return schemasOf(n.key, id, null);
    const duckdb = duckdbCatalogTree(n.source);
    return status(n.key, st.databases[id], (v) =>
      listedNames(v.names, shownDatabases(id, v), st.showAllNamespaces).map(({ name, leftOut }) => ({
        kind: "database",
        key: databaseKey(id, name, duckdb),
        id: duckdb ? id : targetOf(id, name, v.current),
        name,
        current: name === v.current,
        catalog: duckdb ? name : undefined,
        leftOut,
      })),
    );
  };

  /** The database or schema under `n` that has no row of its own (*Single-Object Levels*). */
  const hiddenLevel = (n: SourceNode | DatabaseNode) => (st.showSingleLevels ? null : onlyNamespace(namespacesOf(n)));

  /** The databases or schemas of `n`, followed by `others`. */
  const namespaceRows = (n: SourceNode | DatabaseNode, others: readonly Node[] = []): readonly Node[] | undefined => {
    const hidden = hiddenLevel(n);
    const rows = hidden ? children(hidden) : namespacesOf(n);
    const members = hidden ? [] : (rows?.filter(isNamespace) ?? []);
    // Without `others` the folder is the only row of its level, which *Single-Object Levels* off leaves out.
    if (!rows || !members.length || !st.groupNamespaces || (!st.showSingleLevels && !others.length))
      return rows && others.length ? [...rows, ...others] : rows;
    const [source, id] = n.kind === "source" ? [n.source, n.source.id ?? ""] : [sourceOf(n.id), n.id];
    const label = levelLabel(source, n.kind === "source" && listsTreeDatabases(n.source));
    return [{ kind: "namespaces", key: `${n.key}/:${label}`, id, label, members }, ...others];
  };

  /** Whose objects without a schema are listed under `n`: next to the databases the server's, next to the schemas the rest. */
  const scopesOf = (n: SourceNode | DatabaseNode): readonly ObjectScope[] => {
    if (loadedOf(n)?.status !== "ok") return [];
    const scopes = objectScopes(driverOf(nodeTarget(n) ?? "")).filter((scope) => !st.hiddenKinds.includes(scope));
    if (n.kind === "source" && !listsTreeDatabases(n.source)) return scopes;
    return scopes.filter((scope) => scope === (n.kind === "source" ? "server" : "database"));
  };

  /** The folders with objects of `scope`, or until these are read, every folder that can have some. */
  const serverFolders = (id: string, scope: ObjectScope): Node[] => {
    const all = st.serverObjects[id];
    const kinds: { kind: DbServerObjectKind; objects?: readonly DbServerObject[] }[] =
      all?.status === "ok" ? all.value[scope] : serverObjectKinds(driverOf(id), scope).map((kind) => ({ kind }));
    return kinds.flatMap(({ kind, objects }): Node[] => {
      const empty = objects?.length === 0;
      if (empty && !st.showEmptyGroups) return [];
      return [{ kind: "serverFolder", key: `${id}/:${scope}/${kind}`, id, objectKind: kind, objects, empty }];
    });
  };

  const serverObjectRows = (n: SourceNode | DatabaseNode): Node[] => {
    const id = nodeTarget(n) ?? "";
    const scopes = scopesOf(n);
    if (st.groupServerObjects)
      return scopes.map((scope) => ({ kind: "serverObjects", key: `${id}/:${scope}`, id, scope }));
    return scopes.flatMap((scope) => serverFolders(id, scope));
  };

  /** *Place Table Elements Under Schema*: the elements of the tables that schema `n` lists. */
  const elementFolders = (n: Extract<Node, { kind: "schema" }>): Node[] => {
    const { id, schema } = n;
    const driver = driverOf(id);
    if (!st.elementsUnderSchema || !readsTableElements(driver)) return [];
    return extraRows(`${n.key}/:elements`, st.elements[tablesKey(id, schema)], (elements) =>
      [...elementRows(n, elements, rowsOf(n)?.tables ?? [], st.hiddenKinds, st.naturalOrder)].flatMap(
        ([group, members]): Node[] => {
          const empty = !members.length;
          if (empty && !(st.showEmptyGroups && canHaveGroup(driver, "table", group))) return [];
          return [{ kind: "elementFolder", key: `${n.key}/:${group}`, group, members, empty, id, schema }];
        },
      ),
    );
  };

  const queryFileRows = (id: string): Node[] => {
    const files = (st.showQueryFiles && queryFiles[id]) || [];
    return files.length ? [{ kind: "queryFiles", key: `${id}/:files`, id, files }] : [];
  };

  const virtualKeys = (n: { id: string; schema: string; catalog?: string }, table: string, d: DbTableDetails) =>
    // They are declared for the databases of a connection, not for a DuckDB catalog.
    st.showVirtualObjects && n.catalog === undefined ? listedVirtualKeys(n.id, n.schema, table, d) : [];

  /** How many members `group` of `table` has. Only the partitions need the schema's tables, which can be thousands. */
  const sizeOf = (
    n: { id: string; schema: string; catalog?: string },
    table: string,
    d: DbTableDetails,
    group: Group,
  ) =>
    group === "partitions"
      ? partitionsOf(`${n.schema}.${table}`, rowsOf(n)?.tables ?? []).length
      : group === "virtualForeignKeys"
        ? virtualKeys(n, table, d).length
        : groupSize(d, group);

  const children = (n: Node): readonly Node[] | undefined => {
    switch (n.kind) {
      case "sourceFolder": {
        const sources = n.folder.sources.flatMap((id) => st.sources.find((candidate) => candidate.id === id) ?? []);
        return (st.sortSources ? sources.sort(byName) : sources).map(sourceNode);
      }
      case "source":
        return namespaceRows(n, [...serverObjectRows(n), ...queryFileRows(n.source.id ?? "")]);
      case "database":
        return namespaceRows(n, serverObjectRows(n));
      case "serverObjects":
        return status(n.key, st.serverObjects[n.id], () => serverFolders(n.id, n.scope));
      case "serverFolder":
        if (!n.objects) return status(n.key, st.serverObjects[n.id], () => []);
        return (st.naturalOrder ? inNaturalOrder(n.objects) : n.objects).map((object) => ({
          kind: "serverObject",
          key: `${n.key}/${object.name}`,
          id: n.id,
          objectKind: n.objectKind,
          object,
        }));
      case "queryFiles":
        return n.files.map((path) => ({
          kind: "queryFile",
          key: `${n.key}/${path}`,
          id: consoleSource(path) ?? n.id,
          path,
        }));
      case "namespaces":
      case "prefixGroup":
      case "elementFolder":
        return n.members;
      case "schema":
        return status(n.key, st.tables[tablesKey(n.id, n.schema, n.catalog)], () => {
          // Only DuckDB's nodes have a catalog, and DuckDB has no materialized views.
          const possible = (folder: Folder) =>
            canHaveFolder(driverOf(n.id), folder) && (folder !== "materializedViews" || n.catalog === undefined);
          const listed = rowsOf(n)?.folders;
          const nodes = folders.flatMap((folder): Node[] => {
            const empty = !listed?.has(folder);
            if (empty && !(st.showEmptyGroups && possible(folder))) return [];
            const at = { id: n.id, schema: n.schema, catalog: n.catalog };
            return [{ kind: "folder", key: `${n.key}/${folder}`, folder, empty, ...at }];
          });
          nodes.push(...elementFolders(n));
          const shown = st.groupSchemaObjects
            ? nodes
            : nodes.flatMap((folder) => (folder.kind === "message" ? folder : (children(folder) ?? [])));
          if (!shown.length && listed?.size)
            return [{ kind: "message", key: `${n.key}/filtered`, text: t("Hidden by the filter") }];
          return shown;
        });
      case "folder":
        return rowsOf(n)?.folders.get(n.folder)?.rows ?? [];
      case "table":
        return status(n.key, st.details[detailsKey(n.id, n.schema, n.table.name, n.catalog)], (d) => {
          const possible = (group: Group) =>
            canHaveGroup(driverOf(n.id), n.table.kind, group) && (group !== "partitions" || !!d.partitioning);
          const nodes = GROUPS.flatMap((group): Node[] => {
            // The columns are listed even when there are none.
            const empty = group !== "columns" && sizeOf(n, n.table.name, d, group) === 0;
            if (empty && !(st.showEmptyGroups && possible(group))) return [];
            if (!st.groupObjectElements && !listedWithoutGroups(group)) return [];
            const at = { id: n.id, schema: n.schema, table: n.table.name, catalog: n.catalog };
            return [{ kind: "group", key: `${n.key}/${group}`, group, empty, ...at }];
          });
          return st.groupObjectElements ? nodes : nodes.flatMap((group) => children(group) ?? []);
        });
      case "group": {
        const d = detailsOf(n.id, n.schema, n.table, n.catalog);
        if (!d) return undefined;
        const used = virtualKeys(n, n.table, d).flatMap((v) => (v.unused ? [] : [v.key]));
        const fkCols = new Set([...d.foreignKeys, ...used].flatMap((k) => k.columns));
        const at = { id: n.id, schema: n.schema, table: n.table, catalog: n.catalog };
        switch (n.group) {
          case "partitions":
            return partitionsOf(`${n.schema}.${n.table}`, rowsOf(n)?.tables ?? []).map((table) => ({
              kind: "table" as const,
              key: `${n.key}/${treeIdentifier(table.name, n.catalog)}`,
              id: n.id,
              schema: n.schema,
              catalog: n.catalog,
              table,
            }));
          case "columns":
            return d.columns.map((column) => ({
              kind: "column",
              key: `${n.key}/${treeIdentifier(column.name, n.catalog)}`,
              column,
              foreignKey: fkCols.has(column.name),
              ...at,
            }));
          case "virtualForeignKeys":
            return virtualKeys(n, n.table, d).map((virtual, i) => ({
              kind: "foreignKey",
              key: `${n.key}/${i}`,
              fk: virtual.key,
              virtual,
              ...at,
            }));
          default:
            return elementNodes(n.group, n.key, at, { ...d, primaryKey: primaryKey(d), checks: d.checks ?? [] });
        }
      }
      default:
        return undefined;
    }
  };

  /** Connects to and reads what `n` lists. */
  const load = async (n: Node) => {
    if (n.kind === "source") {
      const id = n.source.id ?? "";
      const current = databaseRequest(id);
      const connected = await connect(id);
      if (!current()) return;
      if (!connected) {
        const err = { status: "error" as const, message: tx("Cannot connect") };
        if (listsTreeDatabases(n.source)) useDatabase.setState((s) => ({ databases: { ...s.databases, [id]: err } }));
        else useDatabase.setState((s) => ({ schemas: { ...s.schemas, [id]: err } }));
        return;
      }
      if (listsTreeDatabases(n.source)) await loadDatabases(id);
      else await loadSchemas(id);
    } else if (n.kind === "database") {
      const current = databaseRequest(n.id);
      const connected = await connect(n.id);
      if (!current()) return;
      if (!connected) {
        useDatabase.setState((s) => ({
          schemas: { ...s.schemas, [schemasKey(n.id, n.catalog)]: { status: "error", message: tx("Cannot connect") } },
        }));
        return;
      }
      await loadSchemas(n.id, n.catalog);
    } else if (n.kind === "schema") await loadTables(n.id, n.schema, n.catalog);
    else if (n.kind === "table") await loadDetails(n.id, n.schema, n.table.name, n.catalog);
    else if (n.kind === "serverObjects" || n.kind === "serverFolder") {
      // One read answers for every folder: a second one opened meanwhile waits for it.
      if (!useDatabase.getState().serverObjects[n.id]) await loadServerObjects(n.id);
    }
  };

  /** What was read of a source, database or schema: databases, schemas or tables. */
  const loadedOf = (n: SourceNode | NamespaceNode): Loaded<unknown> | undefined => {
    const now = useDatabase.getState();
    if (n.kind === "schema") return now.tables[tablesKey(n.id, n.schema, n.catalog)];
    if (n.kind === "database") return now.schemas[schemasKey(n.id, n.catalog)];
    const id = n.source.id ?? "";
    return listsTreeDatabases(n.source) ? now.databases[id] : now.schemas[id];
  };
  /** `n`, or the hidden database under it, when its last connection failed. */
  const failedLevel = (n: Node): SourceNode | DatabaseNode | null => {
    if (!holdsNamespaces(n)) return null;
    if (loadedOf(n)?.status === "error") return n;
    const hidden = hiddenLevel(n);
    return hidden && failedLevel(hidden);
  };
  const expand = (keys: readonly string[]) => {
    if (keys.length) useDatabase.setState((s) => ({ treeExpanded: new Set([...s.treeExpanded, ...keys]) }));
  };
  /** Opens and loads `n`, once at a time: connecting may be asking for a password. */
  const loadOnce = async (n: Node) => {
    if (connecting.current.has(n.key)) return;
    connecting.current.add(n.key);
    expand([n.key]);
    try {
      await load(n);
    } finally {
      connecting.current.delete(n.key);
    }
  };

  const picker = (n: Node, lead: boolean) => {
    if (n.kind !== "source" && n.kind !== "database") return null;
    const source = n.kind === "source" ? n.source : sourceOf(n.id);
    if (!source?.id || source.driver === "sqlite") return null;
    const sourceId = source.id;
    const database = n.kind === "database" ? n.name : null;
    const target = n.kind === "database" ? n.id : sourceId;
    const listDatabases = database === null && listsTreeDatabases(source);
    const databases = listDatabases ? st.databases[sourceId] : undefined;
    const schemas = listDatabases
      ? undefined
      : st.schemas[schemasKey(target, n.kind === "database" ? n.catalog : undefined)];
    const intro = source.introspection;
    const name = label(n);
    const kind = levelLabel(source, listDatabases);
    const title = kind === "databases" ? tx("Choose databases for {name}") : tx("Choose schemas for {name}");
    const override = schemaOverride(target, database);
    const hasPattern = (value: string) => /[*?]/.test(value);
    const protectedRules = database === null && (listDatabases ? intro?.databases : intro?.schemas)?.some(hasPattern);
    const names =
      databases?.status === "ok"
        ? {
            available: databases.value.names,
            visible: shownDatabases(sourceId, databases.value),
            current: databases.value.current,
            restore: () => shownNames(databases.value.names, false, intro?.databases, databases.value.current),
          }
        : schemas?.status === "ok"
          ? {
              available: schemas.value,
              visible: shownSchemas(target, schemas.value, database),
              defaults: database === null ? undefined : defaultSchemas(target, schemas.value),
              restore: () =>
                database === null
                  ? shownNames(schemas.value, false, intro?.schemas)
                  : override
                    ? exactNames(schemas.value, override.names ?? [])
                    : defaultSchemas(target, schemas.value),
            }
          : undefined;
    const initial =
      database !== null
        ? override
          ? { all: !!override.all, names: override.names ?? [] }
          : null
        : listDatabases
          ? { all: intro?.allDatabases !== false, names: intro?.databases ?? [] }
          : { all: intro?.allSchemas !== false, names: intro?.schemas ?? [] };
    const metadata = databases ?? schemas;
    return (
      <IntrospectionPicker
        title={formatMessage(title, { name })}
        kind={kind}
        names={names}
        initial={initial}
        tabIndex={lead ? 0 : -1}
        protectedRules={!!protectedRules}
        editableName={(name) => database !== null || (!protectedRules && !hasPattern(name))}
        loadError={metadata?.status === "error" ? metadata.message : undefined}
        onLoad={() => {
          if (metadata?.status !== "loading") void load(n);
        }}
        onApply={async (selection) => {
          const available = names?.available ?? [];
          if (database !== null) {
            await saveSourceVisibility(sourceId, available, { kind: "databaseSchemas", database, selection });
          } else if (selection) {
            await saveSourceVisibility(sourceId, available, {
              kind: listDatabases ? "databases" : "schemas",
              selection,
            });
          }
        }}
      />
    );
  };

  const expandable = (n: Node) =>
    n.kind === "source" ||
    n.kind === "sourceFolder" ||
    isNamespace(n) ||
    isAddedGroup(n) ||
    n.kind === "queryFiles" ||
    n.kind === "table" ||
    ((n.kind === "folder" || n.kind === "group" || n.kind === "elementFolder" || n.kind === "serverFolder") &&
      !n.empty);

  /** The shown nodes with keys in `keys`, in tree order. */
  const shownNodes = (keys: ReadonlySet<string>): Node[] => {
    const out: Node[] = [];
    const walk = (nodes: readonly Node[]) => {
      for (const n of nodes) {
        if (keys.has(n.key)) out.push(n);
        if (st.treeExpanded.has(n.key)) walk(children(n) ?? []);
      }
    };
    walk(roots);
    return out;
  };

  // Expand All opens the nodes already loaded: it connects to nothing and runs no query.
  useEffect(() => {
    databaseTree.expandAll = () => {
      const next = new Set(useDatabase.getState().treeExpanded);
      const walk = (nodes: readonly Node[]) => {
        for (const n of nodes) {
          const kids = expandable(n) ? children(n) : undefined;
          if (!kids) continue;
          next.add(n.key);
          walk(kids);
        }
      };
      walk(roots);
      useDatabase.setState({ treeExpanded: next });
    };
    databaseTree.shows = (nodes) => {
      const keys = new Set(nodes.map((n) => n.key));
      return shownNodes(keys).length === keys.size;
    };
    return () => {
      databaseTree.expandAll = null;
      databaseTree.shows = null;
    };
  });

  /** The closed groups that hold rows of `keys`. Nothing else knows these groups, so what is in them opens them here. */
  const groupsHolding = (keys: ReadonlySet<string>, isGroup: (n: Node) => boolean = isAddedGroup): string[] => {
    const out: string[] = [];
    const walk = (nodes: readonly Node[]) => {
      for (const n of nodes) {
        const open = st.treeExpanded.has(n.key);
        if (!open && !isGroup(n)) continue;
        const members = children(n) ?? [];
        if (!open && members.some((member) => keys.has(member.key))) out.push(n.key);
        walk(members);
      }
    };
    walk(roots);
    return out;
  };

  const openGroupsOf = useEffectEvent((path: readonly string[]) => expand(groupsHolding(new Set(path))));
  // Go to Declaration from a console, Select Opened File: the rows exist once the expanded nodes render.
  useEffect(() => {
    if (!st.treeReveal) return;
    const path = st.treeReveal.path;
    openGroupsOf(path);
    const frame = requestAnimationFrame(() => {
      // Spread + reverse instead of toReversed(), which needs Safari 16.4 (the floor is 15.4).
      [...path].reverse().some((key) => tree.current?.reveal(key));
      tree.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [st.treeReveal]);

  /** The open sources, databases and schemas. `row` shows a level that has no row of its own. */
  const openLevels = () => {
    const out: { level: SourceNode | NamespaceNode; row?: Node }[] = [];
    const visit = (n: Node, row?: Node): void => {
      if (n.kind === "source" || isNamespace(n)) out.push({ level: n, row });
      const hidden = holdsNamespaces(n) && hiddenLevel(n);
      if (hidden) return visit(hidden, row ?? n);
      if (!holdsNamespaces(n) && n.kind !== "sourceFolder" && n.kind !== "namespaces") return;
      for (const child of children(n) ?? []) if (st.treeExpanded.has(child.key)) visit(child);
    };
    for (const root of roots) if (st.treeExpanded.has(root.key)) visit(root);
    return out;
  };

  // A level without a row is open while the row that shows its children is, and nothing but this loads it.
  const hiddenOpen = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (st.showSingleLevels) {
      hiddenOpen.current = new Set();
      return;
    }
    const hidden = openLevels().filter(({ row }) => row);
    const wasOpen = hiddenOpen.current;
    hiddenOpen.current = new Set(hidden.map(({ level }) => level.key));
    const { treeExpanded } = useDatabase.getState();
    const closed = hidden.filter(({ level }) => !treeExpanded.has(level.key));
    // Disconnecting closes what it forgets: the row closes too, or this would connect again.
    const disconnected = closed.flatMap(({ level, row }) => (wasOpen.has(level.key) ? [row!.key] : []));
    if (disconnected.length) {
      useDatabase.setState((s) => ({
        treeExpanded: new Set([...s.treeExpanded].filter((key) => !disconnected.includes(key))),
      }));
      return;
    }
    expand(closed.map(({ level }) => level.key));
    // Later, as a refresh that dropped the level reads it again itself.
    const timer = setTimeout(() => {
      for (const { level } of hidden) if (!loadedOf(level)) void loadOnce(level);
    });
    return () => clearTimeout(timer);
  });

  /** Selects row `key` of `n`, or its nearest shown parent. */
  const selectNearest = (n: Node, key: string) => {
    const path = key.split("/");
    const parents = path.map((_, i) => path.slice(0, path.length - i).join("/"));
    const { id, database } = splitTarget(nodeTarget(n) ?? "");
    const databases = st.databases[id];
    const name = database ?? (databases?.status === "ok" ? databases.value.current : null);
    // The key of a schema does not name the row of its database. The other rows right under the source,
    // such as the query files, are in none, and DuckDB's keys name theirs (`@`), which need not be the
    // current one.
    const ofSource = /^[:@]/.test(path[1] ?? "") && path[1] !== ":database";
    if (name && !ofSource) parents.splice(-1, 0, databaseKey(id, name));
    [...parents, id].some((parent) => tree.current?.reveal(parent));
  };

  // A view option can hide the selected row. Its nearest shown parent is selected instead, so that no
  // action runs on a row that is not there.
  const grouping = [
    st.hiddenKinds,
    st.groupNamespaces,
    st.groupServerObjects,
    st.groupSchemaObjects,
    st.groupObjectElements,
    st.groupByPrefix,
    st.separateProceduresAndFunctions,
    st.elementsUnderSchema,
    st.showAllNamespaces,
    st.showEmptyGroups,
    st.showSingleLevels,
    st.showGenerated,
    st.showVirtualObjects,
    st.showQueryFiles,
  ].join();
  const { groupSchemaObjects, groupObjectElements } = st;
  const lastGrouping = useRef({ grouping, groupSchemaObjects, groupObjectElements });
  useEffect(() => {
    const last = lastGrouping.current;
    if (last.grouping === grouping) return;
    const { selectedNode: lead, selectedNodes, treeExpanded } = useDatabase.getState();
    // The rows of a schema are gone while it is read again. Once they are back, this runs again.
    const schema = lead && nodeSchema(lead);
    const catalog = lead && "catalog" in lead ? lead.catalog : undefined;
    if (schema && st.tables[tablesKey(nodeTarget(lead) ?? "", schema, catalog)]?.status === "loading") return;
    let key = lead?.key ?? "";
    if (lead?.kind === "routine") {
      const folder = `${schemaNodeKey(lead.id, lead.schema)}/${routineFolder(lead.routine.kind, st.separateProceduresAndFunctions)}`;
      key = routineKey(folder, lead.routine);
      // Separating the routines gave it another folder. Once that is open, this runs again and selects it.
      if (key !== lead.key && !treeExpanded.has(folder)) {
        useDatabase.setState({ treeExpanded: new Set([...treeExpanded, folder]) });
        return;
      }
    }
    const keys = new Set((lead ? [lead, ...selectedNodes] : []).map((n) => n.key));
    // What was open or selected may be in a new group or folder now. Once that is open, this runs again.
    const isNew = (n: Node) =>
      isAddedGroup(n) ||
      (!last.groupSchemaObjects && (n.kind === "folder" || n.kind === "elementFolder")) ||
      (!last.groupObjectElements && n.kind === "group");
    const groups = groupsHolding(new Set([...treeExpanded, ...keys, key]), isNew);
    if (groups.length) return expand(groups);
    lastGrouping.current = { grouping, groupSchemaObjects, groupObjectElements };
    if (lead && shownNodes(keys).length !== keys.size) selectNearest(lead, key);
  });
  // An opened folder of server or database objects is not listed any more once it turns out to be empty.
  useEffect(() => {
    const { selectedNode: lead, serverObjects } = useDatabase.getState();
    if (lead?.kind !== "serverFolder" || serverObjects[lead.id]?.status !== "ok") return;
    if (!shownNodes(new Set([lead.key])).length) selectNearest(lead, lead.key);
  });

  useEffect(() => {
    if (!st.showQueryFiles) return;
    for (const { id, driver } of st.sources) if (id && st.treeExpanded.has(id) && runsSql(driver)) openQueryFiles(id);
    // `queryFiles`: they are forgotten when another project opens.
  }, [st.showQueryFiles, st.sources, st.treeExpanded, queryFiles]);

  // What only a view option shows of an open row. A refresh forgets it, and this reads it again.
  useEffect(() => {
    for (const { level } of openLevels()) {
      const { connected, elements, serverObjects } = useDatabase.getState();
      const id = nodeTarget(level) ?? "";
      if (loadedOf(level)?.status !== "ok" || !connected.has(id)) continue;
      if (level.kind !== "schema") {
        if (!serverObjects[id] && serverObjectRows(level).some((row) => st.treeExpanded.has(row.key)))
          void loadServerObjects(id);
      } else if (level.catalog === undefined) {
        if (st.showTableSizes) void loadTableSizes(id, level.schema);
        if (st.elementsUnderSchema && readsTableElements(driverOf(id)) && !elements[tablesKey(id, level.schema)])
          void loadTableElements(id, level.schema);
      }
    }
  });

  const tableSize = (n: Extract<Node, { kind: "table" }>) => {
    if (!st.showTableSizes || n.catalog !== undefined) return undefined;
    const sizes = st.tableSizes[tablesKey(n.id, n.schema)];
    return sizes?.status === "ok" ? sizes.value.get(n.table.name) : undefined;
  };

  const columnType = (n: Extract<Node, { kind: "column" }>) =>
    n.column.default ? `${n.column.dataType} = ${n.column.default}` : n.column.dataType;
  /** The comment of a table or column on one line, when a view option shows it. */
  const commentOf = (n: Node): string | undefined => {
    if (!st.showTableComments && !st.commentsInsteadOfDetails) return undefined;
    const comment = n.kind === "table" ? n.table.comment : n.kind === "column" ? n.column.comment : undefined;
    return comment?.replace(/\s+/g, " ").trim() || undefined;
  };

  const tooltip = (n: Node): string | undefined => {
    // The row of an object in a group shows the rest of its name only.
    const name = "prefix" in n && n.kind !== "prefixGroup" && n.prefix ? label(n) : undefined;
    return [name, hint(n)].filter(Boolean).join("\n") || undefined;
  };
  const hint = (n: Node): string | undefined => {
    if (n.kind === "source") return n.source.comment || undefined;
    if (n.kind === "queryFile") return n.path;
    if (n.kind === "column") {
      const comment = commentOf(n);
      return comment || st.commentsInsteadOfDetails ? [columnType(n), comment].filter(Boolean).join(" · ") : undefined;
    }
    if (n.kind === "foreignKey" && n.virtual)
      return `${relationText(n.fk)}\n${t(n.virtual.unused ?? "Virtual foreign key: saved with the data source, not in the database.")}`;
    // What the row leaves out.
    if (n.kind !== "table") return st.commentsInsteadOfDetails && hasDetails(n) ? detailsOfNode(n) : undefined;
    const comment = commentOf(n) && n.table.comment?.trim();
    const size = tableSize(n);
    if (!size) return comment || undefined;
    const data = sizeText(size.dataBytes, sizeFormat);
    const breakdown =
      size.indexBytes === null
        ? formatMessage(t("Data {data}"), { data })
        : formatMessage(
            sourceOf(n.id)?.driver === "postgres"
              ? t("Data (including TOAST) {data} · Indexes {indexes}")
              : t("Data {data} · Indexes {indexes}"),
            { data, indexes: sizeText(size.indexBytes, sizeFormat) },
          );
    return [comment, breakdown].filter(Boolean).join("\n") || undefined;
  };

  const isMongo = (target: string) => !runsSql(sourceOf(target)?.driver);

  const label = (n: Node): string => {
    switch (n.kind) {
      case "workspace":
        return t("Query Workspace");
      case "source":
        return n.source.pluginOwner ? `${n.source.name} (${n.source.pluginOwner})` : (n.source.name ?? "");
      case "sourceFolder":
        return n.folder.name;
      case "database":
        return n.name;
      case "schema":
        return n.schema;
      case "namespaces":
        return t(n.label);
      case "folder":
        return n.folder === "tables" && isMongo(n.id) ? t("collections") : t(FOLDER_LABELS[n.folder]);
      case "prefixGroup":
        return n.prefix;
      case "table":
      case "routine":
      case "package":
      case "sequence":
      case "object":
        return objectName(n);
      case "trigger":
        return n.trigger.name;
      case "group":
        return n.group === "columns" && isMongo(n.id) ? t("fields") : t(GROUP_LABELS[n.group]);
      case "elementFolder":
        return t(GROUP_LABELS[n.group]);
      case "serverObjects":
        return n.scope === "server" ? t("Server Objects") : t("Database Objects");
      case "serverFolder":
        return t(SERVER_OBJECT_KINDS[n.objectKind].label);
      case "serverObject":
        return n.object.name;
      case "queryFiles":
        return t("query files");
      case "queryFile":
        return basename(n.path);
      case "column":
        return n.column.name;
      // Unnamed (SQLite) keys are numbered like IDEA's `key #1` / `foreign-key #1`.
      case "key":
        return "key #1";
      case "foreignKey":
        return `foreign-key #${Number(n.key.slice(n.key.lastIndexOf("/") + 1)) + 1}`;
      case "index":
        return n.index.name;
      case "check":
        return n.check.name;
      case "message":
        return n.text;
    }
  };

  /** Grey text after the label. */
  const detail = (n: Node): string | undefined => {
    const about = () => {
      if (!st.commentsInsteadOfDetails || !hasDetails(n)) return detailsOfNode(n);
      const comment = commentOf(n);
      return comment && n.kind === "column" ? clipComment(comment, 40) : comment;
    };
    return "underSchema" in n && n.underSchema ? [n.table, about()].filter(Boolean).join(" · ") : about();
  };
  /** Counts, column types, key columns. */
  const detailsOfNode = (n: Node): string | undefined => {
    switch (n.kind) {
      case "source": {
        if (n.source.driver !== "sqlite") return undefined;
        const id = n.source.id ?? "";
        const s = st.schemas[id];
        return s?.status === "ok" ? String(shownSchemas(id, s.value, null).length) : undefined;
      }
      case "sourceFolder":
        return String(n.folder.sources.length);
      case "folder":
        return n.empty ? undefined : String(rowsOf(n)?.folders.get(n.folder)?.size ?? 0);
      case "namespaces":
      case "prefixGroup":
        return String(n.members.length);
      case "elementFolder":
        return n.empty ? undefined : String(n.members.length);
      case "serverFolder":
        return n.objects?.length ? String(n.objects.length) : undefined;
      case "serverObject":
        return n.object.detail || undefined;
      case "queryFiles":
        return String(n.files.length);
      case "queryFile":
        // Two files called `console.sql` differ in their database.
        return splitTarget(n.id).database ?? undefined;
      case "schema": {
        const tables = st.showRefreshTime ? st.tables[tablesKey(n.id, n.schema, n.catalog)] : undefined;
        const readAt = tables?.status === "ok" ? tablesReadAt(tables.value) : undefined;
        if (!readAt) return undefined;
        return readAt.toDateString() === new Date().toDateString() ? formatClock(readAt) : formatDateTime(readAt);
      }
      case "routine":
        return `(${n.routine.arguments})${n.routine.returns ? `: ${n.routine.returns}` : ""}`;
      case "sequence":
        return n.sequence.dataType;
      case "object":
        return n.object.detail || undefined;
      case "trigger":
        return `${n.trigger.timing} ${n.trigger.events}`.trim();
      case "group": {
        const d = detailsOf(n.id, n.schema, n.table, n.catalog);
        if (!d || n.empty) return undefined;
        const size = sizeOf(n, n.table, d, n.group);
        // Collections have no schema: the backend reads the fields off a sample of documents.
        return n.group === "columns" && isMongo(n.id) ? tx`${size} inferred` : String(size);
      }
      case "column": {
        const comment = commentOf(n);
        return comment ? `${columnType(n)} · ${clipComment(comment, 40)}` : columnType(n);
      }
      case "key":
        return `(${n.columns.join(", ")})`;
      case "foreignKey":
        return relationText(n.fk);
      case "index":
        return `${n.index.unique ? "unique " : ""}(${n.index.columns.join(", ")})`;
      case "check":
        return n.check.expression;
      case "table": {
        const size = tableSize(n);
        return [size && sizeText(size.totalBytes, sizeFormat), commentOf(n)].filter(Boolean).join(" · ") || undefined;
      }
      default:
        return undefined;
    }
  };

  const icon = (n: Node): string | undefined => {
    switch (n.kind) {
      case "workspace":
        return "db-console";
      case "source":
        return sourceIcon(n.source);
      case "sourceFolder":
        return "db-folder";
      case "database":
        return "db-database";
      case "schema":
        return "db-schema";
      case "namespaces":
      case "folder":
      case "elementFolder":
      case "serverFolder":
      case "queryFiles":
        return "db-folder";
      case "serverObjects":
        return n.scope === "server" ? "db-server-objects" : "db-database-objects";
      case "serverObject":
        return SERVER_OBJECT_KINDS[n.objectKind].icon;
      case "group":
        return n.group === "virtualForeignKeys" ? "db-virtual-folder" : "db-folder";
      case "queryFile":
        return MANAGED_CONSOLE_PATH.test(n.path) ? "db-console" : "file-sql";
      case "prefixGroup":
        return "db-prefix-group";
      case "table":
        return tableIcon(n.table.kind);
      case "routine":
        return "db-routine";
      case "package":
        return "db-routine";
      case "sequence":
        return "db-sequence";
      case "object":
        return n.object.kind === "stage" ? "db-folder" : n.object.kind === "stream" ? "db-table" : "db-routine";
      case "trigger":
        return "db-trigger";
      case "column":
        // MongoDB's fields are read off a sample of documents, so none is known to take no null.
        return columnIcon({ ...n.column, foreignKey: n.foreignKey, nullable: isMongo(n.id) || n.column.nullable });
      case "key":
        return "db-key";
      case "foreignKey":
        return "db-foreign-key";
      case "index":
        return "db-index";
      case "check":
        return "db-check";
      case "message":
        return n.error ? "error" : undefined;
    }
  };

  const labelClass = (n: Node) => {
    if (n.kind === "message" && n.error) return styles.treeError;
    if (n.kind === "foreignKey" && n.virtual?.unused) return clsx(styles.keyLabel, styles.unusedKey);
    if (n.kind === "key" || n.kind === "foreignKey") return styles.keyLabel;
    if (isNamespace(n) && n.leftOut) return styles.leftOutLabel;
    if (st.boldSources && (n.kind === "source" || n.kind === "sourceFolder")) return styles.boldLabel;
    return styles.nodeLabel;
  };

  const empty = st.loaded && st.foldersLoaded && !st.sources.length && !st.folders.length;
  return (
    <div className={styles.dbView}>
      <DatabaseToolbar />
      <div className={styles.treeHost} ref={treeHost} data-empty={empty ? "" : undefined}>
        <Tree<Node>
          aria-label="Data sources"
          focusContext={DB_VIEW_FOCUS}
          roots={roots}
          handleRef={tree}
          expanded={st.treeExpanded}
          onExpandedChange={(treeExpanded) => useDatabase.setState({ treeExpanded })}
          getKey={(n) => n.key}
          getLabel={label}
          getChildren={children}
          isExpandable={expandable}
          loadChildren={(n) => (holdsNamespaces(n) && hiddenLevel(n) ? undefined : load(n))}
          getIcon={(n) => icon(n)}
          getDetail={detail}
          getTooltip={tooltip}
          rowClassName={(n) =>
            n.kind === "sourceFolder" && dropFolder === n.folder.id ? styles.sourceFolderDrop : undefined
          }
          getColor={(n) => (n.kind === "message" && n.error ? "var(--danger)" : undefined)}
          rowTint={(n) => {
            // IDEA tints every row of a coloured data source across its full width and height.
            const target = nodeTarget(n);
            const color = target ? sourceOf(target)?.color : null;
            return color ? `var(--db-color-${color})` : undefined;
          }}
          speedSearchField
          horizontalScroll
          getDragData={(nodes) => {
            const columns = nodes.flatMap((node) => (node.kind === "column" ? [node.column.name] : []));
            if (columns.length) return { type: DB_COLUMNS_DRAG, payload: JSON.stringify(columns) };
            const ids = nodes.flatMap((node) => (node.kind === "source" ? [node.source.id ?? ""] : [])).filter(Boolean);
            return ids.length ? { type: SOURCE_DRAG, payload: JSON.stringify(ids) } : null;
          }}
          getDragGhost={(data) => (data.type === DB_COLUMNS_DRAG ? columnDragGhost(data.payload) : null)}
          renderNode={(n: Node, state) => {
            const i = icon(n);
            const d = detail(n);
            // Under `account_`, `account_users` shows as `users`; search still finds the full name.
            const hidden = n.kind !== "prefixGroup" && "prefix" in n ? (n.prefix?.length ?? 0) : 0;
            const targets =
              n.kind === "source" ? [...st.connected].filter((t) => splitTarget(t).id === n.source.id) : [];
            const live = targets.length > 0;
            const unencrypted = targets.some((t) => st.unencrypted.has(t));
            return (
              <span className={styles.nodeRow} title={tooltip(n)}>
                {n.kind === "message" && n.loading && <Spinner size={12} />}
                {i && (
                  <span className={styles.nodeIcon}>
                    <Icon name={i} size={16} />
                    {/* IDEA: a green dot on the data source icon while connected. */}
                    {live && <span className={styles.connectedDot} title={tx("Connected")} />}
                  </span>
                )}
                <HighlightedText
                  className={labelClass(n)}
                  text={label(n).slice(hidden)}
                  indices={hidden ? state.matches?.flatMap((i) => (i < hidden ? [] : [i - hidden])) : state.matches}
                />
                {unencrypted && (
                  <span
                    className={styles.treeWarning}
                    role="img"
                    aria-label={tx("Not encrypted")}
                    title={tx("The TLS handshake failed, so this connection is not encrypted.")}
                  >
                    <Icon name="warning" size={16} />
                  </span>
                )}
                {n.kind === "source" && n.source.global && (
                  <span className={styles.treeDetail} title={tx("Available in all projects")}>
                    {tx("global")}
                  </span>
                )}
                {picker(n, state.lead)}
                {d && (
                  <span
                    className={
                      n.kind === "source"
                        ? styles.treeBadge
                        : COUNTED.has(n.kind)
                          ? styles.treeCount
                          : n.kind === "column"
                            ? styles.treeType
                            : styles.treeDetail
                    }
                  >
                    {d}
                  </span>
                )}
              </span>
            );
          }}
          onSelectionChange={(selected, lead) =>
            useDatabase.setState({
              selectedSource: lead ? nodeTarget(lead) : null,
              selectedNode: lead,
              // Not just the lead: a ⌘-click that deselects a row still makes it the lead.
              selectedNodes: shownNodes(selected),
            })
          }
          onActivate={(n) => {
            const failed = failedLevel(n);
            if (n.kind === "workspace") void executeAction("db.queryWorkspace");
            else if (failed) {
              // The level that failed can have no row of its own.
              expand([n.key]);
              void loadOnce(failed);
            } else if (n.kind === "queryFile") void openConsoleFile(n.id, n.path);
            else if (isMongo(nodeTarget(n) ?? "")) return;
            else if (n.kind === "table") openTableData(n.id, n.schema, n.table.name, n.catalog);
            else if (n.kind === "column") openTableData(n.id, n.schema, n.table, n.catalog, n.column.name);
            else if (n.kind === "source") void openConsole(n.source.id ?? "");
            else if (n.kind === "database" && n.catalog === undefined) void openConsole(n.id);
            else {
              const o = schemaObjectOf(n);
              if (o) void openObjectDdl(o.id, o.schema, o.kind, o.name);
            }
          }}
          activateExpandable={(n) => (n.kind === "table" && !isMongo(n.id)) || !!failedLevel(n)}
          onContextMenu={(n, selection, e) => {
            const items = nodeMenu(n, shownNodes(selection));
            if (items.length) showContextMenu(e, items);
          }}
          speedSearch
        />
        {empty && (
          <EmptyState title="No data sources">
            <Button variant="ghost" onClick={() => void executeAction("db.newDataSource")}>
              <T>New Data Source…</T>
            </Button>
            <Button variant="ghost" onClick={() => void executeAction("db.newSourceFolder")}>
              <T>New Folder…</T>
            </Button>
          </EmptyState>
        )}
      </div>
    </div>
  );
}

/** How many plugin buttons fit in `bar` beside its own controls, which keep their places. */
function useFittingButtons(bar: RefObject<HTMLDivElement | null>): number {
  const [fitting, setFitting] = useState(Infinity);
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const size = (value: string) => parseFloat(value) || 0;
    const measure = () => {
      const { columnGap, paddingLeft, paddingRight } = getComputedStyle(el);
      const gap = size(columnGap);
      let room = el.clientWidth - size(paddingLeft) - size(paddingRight);
      if (room <= 0) return;
      for (const child of el.querySelectorAll<HTMLElement>(":scope > :not([data-plugin-actions])")) {
        const { marginLeft, marginRight } = getComputedStyle(child);
        room -= child.offsetWidth + size(marginLeft) + size(marginRight) + gap;
      }
      const button = el.querySelector("button")!.offsetWidth + gap;
      setFitting(Math.max(0, Math.floor(room / button)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bar]);
  return fitting;
}

/** The buttons plugins add, for the selected nodes. */
function PluginButtons({ fitting }: { fitting: number }) {
  const nodes = useDatabase((s) => s.selectedNodes);
  const sources = useDatabase((s) => s.sources);
  // The tree reports a selection as it was when it was made: a data source may be gone since.
  const ids = new Set(sources.map((source) => source.id));
  const present = nodes.filter((node) => {
    const target = nodeTarget(node);
    return !target || ids.has(splitTarget(target).id);
  });
  // Nothing while a folder or another node plugins know nothing of is selected.
  const selection = databaseSelection(present) ?? databaseSelection([])!;
  return (
    <div className={styles.dbToolbarPlugins} data-plugin-actions="">
      <ContributedToolbar
        slot="database.toolbar"
        whenContext={databaseSelectionWhen(selection)}
        defaultArg={JSON.stringify(selection)}
        fitting={fitting}
      />
    </div>
  );
}

/**
 * The toolbar row of IDEA's Database tool window, always shown under the
 * title: New ▸, Properties | Refresh, Deactivate | Jump to Query Console,
 * Edit Data, DDL, Compare Structure, plugin actions | View Options.
 */
function DatabaseToolbar() {
  const bar = useRef<HTMLDivElement>(null);
  const node = useDatabase((s) => s.selectedNode);
  const selectedNodes = useDatabase((s) => s.selectedNodes);
  const connected = useDatabase((s) => s.connected);
  const sources = useDatabase((s) => s.sources);
  const plus = useRef<HTMLButtonElement>(null);
  const newOpen = useDatabase((s) => s.newMenuOpen);
  const setNewOpen = (v: boolean) => useDatabase.setState({ newMenuOpen: v });
  const eye = useRef<HTMLButtonElement>(null);
  const viewOpen = useDatabase((s) => s.viewMenuOpen);
  const setViewOpen = (v: boolean) => useDatabase.setState({ viewMenuOpen: v });
  const viewOptions = useViewOptionsMenu();
  const filtered = useDatabase((s) => s.hiddenKinds.length > 0);
  const table = node?.kind === "table" || node?.kind === "column" || node?.kind === "group";
  const target = node ? nodeTarget(node) : sources.length === 1 ? (sources[0]!.id ?? null) : null;
  const selectedSources = selectedNodes.filter((selected) => selected.kind === "source");
  const multiSource = selectedSources.length > 1;
  const active = multiSource
    ? selectedSources.some((selected) =>
        [...connected].some((connectedTarget) => splitTarget(connectedTarget).id === selected.source.id),
      )
    : !!target && [...connected].some((t) => splitTarget(t).id === splitTarget(target).id);
  const sql = runsSql(sources.find((s) => !!target && s.id === splitTarget(target).id)?.driver);
  const fitting = useFittingButtons(bar);
  const hasPlugins = useMenuSlotItems((s) => !!s.slots["database.toolbar"]?.length);
  const plugins = hasPlugins && <PluginButtons fitting={fitting} />;
  const button = { size: "small", iconSize: 16 } as const;
  return (
    <Toolbar
      ref={bar}
      className={hasPlugins ? styles.dbToolbarWithPlugins : styles.dbToolbar}
      aria-label="Database actions"
    >
      <IconButton
        ref={plus}
        {...button}
        icon="db-add"
        title="New"
        shortcut={shortcutLabel("db.new")}
        aria-haspopup="menu"
        aria-expanded={newOpen}
        onClick={() => setNewOpen(!newOpen)}
      />
      <Menu
        open={newOpen}
        anchor={plus}
        items={newMenu()}
        placement="bottom-start"
        onClose={() => setNewOpen(false)}
        aria-label="New"
      />
      <IconButton
        {...button}
        icon="db-properties"
        action="db.properties"
        disabled={!sources.length || multiSource || node?.kind === "sourceFolder"}
      />
      <span className={styles.dbToolbarSep} />
      <IconButton {...button} icon="refresh" action="db.refresh" disabled={!sources.length} />
      <IconButton
        {...button}
        icon="db-disconnect"
        action="db.disconnect"
        disabled={multiSource ? !active : node ? !active : !connected.size}
      />
      <span className={styles.dbToolbarSep} />
      <IconButton {...button} icon="db-console" action="db.jumpToConsole" disabled={!target || !sql} />
      <IconButton {...button} icon="db-table-outline" action="db.editData" disabled={!table || !sql} />
      {/* IDEA labels this one with text. */}
      <button
        type="button"
        className={styles.textTool}
        aria-label={tx("Go to DDL")}
        disabled={!node || !hasDdl(node) || !sql}
        onClick={() => void executeAction("db.goToDdl")}
        {...tooltipAttrs("Go to DDL", shortcutLabel("db.goToDdl"))}
      >
        <T>DDL</T>
      </button>
      <IconButton
        {...button}
        icon="diff"
        action="db.compareSchemas"
        disabled={!sources.length || !canCompareStructure()}
      />
      {fitting > 0 && plugins}
      <span className={styles.dbToolbarSep} />
      <IconButton
        ref={eye}
        {...button}
        icon="eye"
        title="View Options"
        aria-haspopup="menu"
        aria-expanded={viewOpen}
        pressed={filtered}
        onClick={() => setViewOpen(!viewOpen)}
      />
      <Menu
        open={viewOpen}
        anchor={eye}
        items={viewOptions}
        placement="bottom-start"
        onClose={() => setViewOpen(false)}
        aria-label="View Options"
      />
      {/* No room beside the built-in buttons: after them, so that only this one wraps. */}
      {fitting <= 0 && plugins}
    </Toolbar>
  );
}

/** Header controls (shown on hover, like IDEA's): Select Opened File, Expand All, Collapse All. */
export function DatabaseHeaderActions() {
  return (
    <>
      <IconButton icon="locate" action="db.selectOpened" size="small" iconSize={16} />
      <IconButton icon="expand-all" action="db.expandAll" size="small" iconSize={16} />
      <IconButton icon="collapse-all" action="db.collapseAll" size="small" iconSize={16} />
    </>
  );
}
