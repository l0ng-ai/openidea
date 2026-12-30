/**
 * Database tool window (IDEA's layout): data source → database (PostgreSQL) → schema → `tables` /
 * `foreign tables` / `views` / `materialized views` / `routines` (optionally `procedures` / `functions`) /
 * `packages` / `sequences` folders → table → `columns` / `keys` / `foreign keys` / `indexes` / `checks` /
 * `triggers`, with counts and column types, loaded lazily. A row's key never names a prefix group, which only
 * a view option adds, so what is expanded, selected and navigated to stays the same.
 * Double-click a table to open its data, a data source to open its query console.
 */
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DbDatabases, DbTableDetails } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import {
  Button,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  Menu,
  registerDropTarget,
  Toolbar,
  Tree,
  showContextMenu,
  tooltipAttrs,
  type TreeHandle,
  T,
} from "@/ui";
import { databaseKey, schemaNodeKey, shownNames, sourceIcon, splitTarget, targetOf, treeIdentifier } from "./model";
import { runsSql } from "./objects";
import { IntrospectionPicker } from "./IntrospectionPicker";
import {
  FOLDER_LABELS,
  nodeSchema,
  nodeTarget,
  objectName,
  routineFolder,
  schemaObjectOf,
  tableIcon,
  type DbNode as Node,
  type Folder,
  type Group,
} from "./nodes";
import {
  connect,
  detailsKey,
  duckdbCatalogTree,
  listsTreeDatabases,
  loadDatabases,
  loadDetails,
  loadSchemas,
  loadSources,
  loadSourceFolders,
  loadTableSizes,
  loadTables,
  moveSourcesToFolder,
  openConsole,
  openObjectDdl,
  saveSourceVisibility,
  schemasKey,
  tablesKey,
  useDatabase,
  type Loaded,
} from "./store";
import { DB_COLUMNS_DRAG } from "./columnDrop";
import { partitionsOf } from "./partitions";
import { routineKey, schemaRows } from "./schemaRows";
import { DB_VIEW_FOCUS, databaseTree, openTableData, useViewOptionsMenu } from "./treeActions";
import { newMenu, nodeMenu } from "./treeMenu";
import styles from "./Database.module.css";
import { formatMessage, tx, useI18n, useTx } from "@/platform/i18n";
import { databaseRequest } from "./requests";

const GROUP_LABELS: Record<Group, string> = {
  columns: "columns",
  partitions: "partitions",
  keys: "keys",
  foreignKeys: "foreign keys",
  indexes: "indexes",
  checks: "checks",
  triggers: "triggers",
};

const OTHERS: readonly Folder[] = ["stages", "streams", "tasks", "pipes", "fileFormats"];
const FOLDERS: readonly Folder[] = [
  "tables",
  "foreignTables",
  "views",
  "materializedViews",
  "routines",
  "packages",
  "sequences",
  ...OTHERS,
];
const SEPARATE_FOLDERS: readonly Folder[] = [
  "tables",
  "foreignTables",
  "views",
  "materializedViews",
  "procedures",
  "functions",
  "packages",
  "sequences",
  ...OTHERS,
];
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

function status<T>(key: string, l: Loaded<T> | undefined, map: (v: T) => Node[]): Node[] | undefined {
  if (!l) return undefined;
  if (l.status === "loading") return undefined;
  if (l.status === "error") return [{ kind: "message", key: `${key}/err`, text: l.message, error: true }];
  const nodes = map(l.value);
  return nodes.length ? nodes : [{ kind: "message", key: `${key}/empty`, text: "Empty" }];
}

const primaryKey = (d: DbTableDetails) => d.columns.filter((c) => c.primaryKey).map((c) => c.name);

/** Rows under a table: IDEA's columns / keys / foreign keys / indexes / checks folders (empty ones left out). */
function groupsOf(d: DbTableDetails, partitions: number): Group[] {
  const g: Group[] = ["columns"];
  // A partitioned table's partitions sit with its columns and indexes (issue #13735).
  if (partitions) g.push("partitions");
  if (primaryKey(d).length) g.push("keys");
  if (d.foreignKeys.length) g.push("foreignKeys");
  if (d.indexes.length) g.push("indexes");
  if (d.checks?.length) g.push("checks");
  if (d.triggers.length) g.push("triggers");
  return g;
}

function groupSize(d: DbTableDetails, g: Group): number {
  if (g === "columns") return d.columns.length;
  if (g === "partitions") return 0; // counted from the schema's table list, not the details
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
      databases: s.databases,
      schemas: s.schemas,
      tables: s.tables,
      tableSizes: s.tableSizes,
      details: s.details,
      objects: s.objects,
      groupByPrefix: s.groupByPrefix,
      separateProceduresAndFunctions: s.separateProceduresAndFunctions,
      naturalOrder: s.naturalOrder,
      showTableComments: s.showTableComments,
      showTableSizes: s.showTableSizes,
      treeExpanded: s.treeExpanded,
      treeReveal: s.treeReveal,
    })),
  );
  const folders = st.separateProceduresAndFunctions ? SEPARATE_FOLDERS : FOLDERS;
  const tree = useRef<TreeHandle>(null);
  const treeHost = useRef<HTMLDivElement>(null);
  const retrying = useRef(new Set<string>());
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
    return [
      ...[...st.folders]
        .sort((a, b) => a.order - b.order || byName(a, b))
        .map((folder): Node => ({ kind: "sourceFolder", key: `source-folder:${folder.id}`, folder })),
      ...st.sources
        .filter((source) => !grouped.has(source.id ?? ""))
        .sort(byName)
        .map((source): Node => ({ kind: "source", key: source.id ?? "", source })),
      { kind: "workspace", key: ":query-workspace" },
    ];
  }, [st.folders, st.sources]);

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
    });
  };
  const detailsOf = (id: string, schema: string, table: string, catalog?: string) => {
    const d = st.details[detailsKey(id, schema, table, catalog)];
    return d?.status === "ok" ? d.value : null;
  };

  const sourceOf = (target: string) => st.sources.find((s) => s.id === splitTarget(target).id);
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
      shownSchemas(id, v, database).map((schema): Node => ({
        kind: "schema",
        key: schemaNodeKey(id, schema, catalog),
        id,
        schema,
        catalog,
      })),
    );

  const children = (n: Node): readonly Node[] | undefined => {
    switch (n.kind) {
      case "sourceFolder":
        return n.folder.sources
          .flatMap((id) => {
            const source = st.sources.find((candidate) => candidate.id === id);
            return source ? [{ kind: "source" as const, key: source.id ?? "", source }] : [];
          })
          .sort((a, b) => byName(a.source, b.source));
      case "source": {
        const id = n.source.id ?? "";
        if (listsTreeDatabases(n.source)) {
          const duckdb = duckdbCatalogTree(n.source);
          return status(n.key, st.databases[id], (v) =>
            shownDatabases(id, v).map((name) => ({
              kind: "database",
              key: databaseKey(id, name, duckdb),
              id: duckdb ? id : targetOf(id, name, v.current),
              name,
              current: name === v.current,
              catalog: duckdb ? name : undefined,
            })),
          );
        }
        return schemasOf(n.key, id, null);
      }
      case "database":
        return schemasOf(n.key, n.id, n.name, n.catalog);
      case "schema":
        return status(n.key, st.tables[tablesKey(n.id, n.schema, n.catalog)], () =>
          folders
            .filter((f) => rowsOf(n)?.folders.has(f))
            .map((folder): Node => ({
              kind: "folder",
              key: `${n.key}/${folder}`,
              id: n.id,
              schema: n.schema,
              catalog: n.catalog,
              folder,
            })),
        );
      case "folder":
        return rowsOf(n)?.folders.get(n.folder)?.rows ?? [];
      case "prefixGroup":
        return n.members;
      case "table": {
        const d = st.details[detailsKey(n.id, n.schema, n.table.name, n.catalog)];
        if (!d || d.status === "loading") return undefined;
        if (d.status === "error") return [{ kind: "message", key: `${n.key}/err`, text: d.message, error: true }];
        const partitions = partitionsOf(`${n.schema}.${n.table.name}`, rowsOf(n)?.tables ?? []).length;
        return groupsOf(d.value, partitions).map((group) => ({
          kind: "group",
          key: `${n.key}/${group}`,
          id: n.id,
          schema: n.schema,
          table: n.table.name,
          catalog: n.catalog,
          group,
        }));
      }
      case "group": {
        const d = detailsOf(n.id, n.schema, n.table, n.catalog);
        if (!d) return undefined;
        const fkCols = new Set(d.foreignKeys.flatMap((k) => k.columns));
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
          case "keys":
            return [{ kind: "key", key: `${n.key}/pk`, columns: primaryKey(d), ...at }];
          case "foreignKeys":
            return d.foreignKeys.map((fk, i) => ({ kind: "foreignKey", key: `${n.key}/${i}`, fk, ...at }));
          case "indexes":
            return d.indexes.map((index) => ({ kind: "index", key: `${n.key}/${index.name}`, index, ...at }));
          case "checks":
            return (d.checks ?? []).map((check) => ({ kind: "check", key: `${n.key}/${check.name}`, check, ...at }));
          case "triggers":
            return d.triggers.map((trigger) => ({ kind: "trigger", key: `${n.key}/${trigger.name}`, trigger, ...at }));
        }
        return undefined;
      }
      default:
        return undefined;
    }
  };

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
  };

  const failed = (n: Node): boolean => {
    if (n.kind === "source") {
      const id = n.source.id ?? "";
      return (listsTreeDatabases(n.source) ? st.databases[id] : st.schemas[id])?.status === "error";
    }
    return n.kind === "database" && st.schemas[schemasKey(n.id, n.catalog)]?.status === "error";
  };
  const expand = (keys: readonly string[]) => {
    if (keys.length) useDatabase.setState((s) => ({ treeExpanded: new Set([...s.treeExpanded, ...keys]) }));
  };
  /** Connects a node whose last connection failed again, once at a time: a retry may be asking for a password. */
  const retry = async (n: Node) => {
    if (retrying.current.has(n.key)) return;
    retrying.current.add(n.key);
    expand([n.key]);
    try {
      await load(n);
    } finally {
      retrying.current.delete(n.key);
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
    const kind =
      listDatabases || source.driver === "clickhouse" || source.vendor === "clickhouse" || source.driver === "mongodb"
        ? "databases"
        : "schemas";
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
    n.kind === "database" ||
    n.kind === "schema" ||
    n.kind === "folder" ||
    n.kind === "prefixGroup" ||
    n.kind === "table" ||
    n.kind === "group";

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

  /** The closed prefix groups that hold rows of `keys`. Only the tree knows these groups, so it opens them itself. */
  const groupsHolding = (keys: ReadonlySet<string>): string[] => {
    const out: string[] = [];
    const walk = (nodes: readonly Node[]) => {
      for (const n of nodes) {
        const open = st.treeExpanded.has(n.key);
        if (!open && n.kind !== "prefixGroup") continue;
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

  // A view option can hide the selected row. Its nearest shown parent is selected instead, so that no
  // action runs on a row that is not there.
  const grouping = [st.groupByPrefix, st.separateProceduresAndFunctions].join();
  const lastGrouping = useRef(grouping);
  useEffect(() => {
    if (lastGrouping.current === grouping) return;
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
      if (key !== lead.key && !treeExpanded.has(folder)) return expand([folder]);
    }
    const keys = new Set((lead ? [lead, ...selectedNodes] : []).map((n) => n.key));
    // What was open or selected may be in a new group now. Once that is open, this runs again.
    const groups = groupsHolding(new Set([...treeExpanded, ...keys, key]));
    if (groups.length) return expand(groups);
    lastGrouping.current = grouping;
    if (!lead || shownNodes(keys).length === keys.size) return;
    const path = key.split("/");
    path.some((_, i) => tree.current?.reveal(path.slice(0, path.length - i).join("/")));
  });

  useEffect(() => {
    if (!st.showTableSizes) return;
    const visitExpanded = (nodes: readonly Node[]) => {
      for (const node of nodes) {
        if (!st.treeExpanded.has(node.key)) continue;
        if (node.kind === "schema") {
          if (node.catalog === undefined && st.tables[tablesKey(node.id, node.schema)]?.status === "ok")
            void loadTableSizes(node.id, node.schema);
        } else if (node.kind === "sourceFolder" || node.kind === "source" || node.kind === "database") {
          visitExpanded(children(node) ?? []);
        }
      }
    };
    visitExpanded(roots);
  });

  const tableSize = (n: Extract<Node, { kind: "table" }>) => {
    if (!st.showTableSizes || n.catalog !== undefined) return undefined;
    const sizes = st.tableSizes[tablesKey(n.id, n.schema)];
    return sizes?.status === "ok" ? sizes.value.get(n.table.name) : undefined;
  };

  const columnType = (n: Extract<Node, { kind: "column" }>) =>
    n.column.default ? `${n.column.dataType} = ${n.column.default}` : n.column.dataType;
  const columnComment = (n: Extract<Node, { kind: "column" }>) =>
    st.showTableComments ? n.column.comment?.replace(/\s+/g, " ").trim() || undefined : undefined;

  const tooltip = (n: Node): string | undefined => {
    // The row of an object in a group shows the rest of its name only.
    const name = "prefix" in n && n.kind !== "prefixGroup" && n.prefix ? label(n) : undefined;
    return [name, hint(n)].filter(Boolean).join("\n") || undefined;
  };
  const hint = (n: Node): string | undefined => {
    if (n.kind === "source") return n.source.comment || undefined;
    if (n.kind === "column") {
      const comment = columnComment(n);
      return comment ? `${columnType(n)} · ${comment}` : undefined;
    }
    if (n.kind !== "table") return undefined;
    const comment = st.showTableComments ? n.table.comment?.trim() : undefined;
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

  /** Grey text after the label: counts, column types, key columns. */
  const detail = (n: Node): string | undefined => {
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
        return String(rowsOf(n)?.folders.get(n.folder)?.size ?? 0);
      case "prefixGroup":
        return String(n.members.length);
      case "routine":
        return `(${n.routine.arguments})${n.routine.returns ? `: ${n.routine.returns}` : ""}`;
      case "sequence":
        return n.sequence.dataType;
      case "object":
        return n.object.detail || undefined;
      case "trigger":
        return `${n.trigger.timing} ${n.trigger.events}`.trim();
      case "group": {
        if (n.group === "partitions")
          return String(partitionsOf(`${n.schema}.${n.table}`, rowsOf(n)?.tables ?? []).length);
        const d = detailsOf(n.id, n.schema, n.table, n.catalog);
        if (!d) return undefined;
        const size = groupSize(d, n.group);
        // Collections have no schema: the backend reads the fields off a sample of documents.
        return n.group === "columns" && isMongo(n.id) ? tx`${size} inferred` : String(size);
      }
      case "column": {
        const comment = columnComment(n);
        return comment ? `${columnType(n)} · ${clipComment(comment, 40)}` : columnType(n);
      }
      case "key":
        return `(${n.columns.join(", ")})`;
      case "foreignKey":
        return `(${n.fk.columns.join(", ")}) → ${n.fk.refTable} (${n.fk.refColumns.join(", ")})`;
      case "index":
        return `${n.index.unique ? "unique " : ""}(${n.index.columns.join(", ")})`;
      case "check":
        return n.check.expression;
      case "table": {
        const comment = st.showTableComments ? n.table.comment?.replace(/\s+/g, " ").trim() : undefined;
        const size = tableSize(n);
        return [size && sizeText(size.totalBytes, sizeFormat), comment].filter(Boolean).join(" · ") || undefined;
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
      case "folder":
      case "group":
        return "db-folder";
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
        return n.column.primaryKey ? "db-column-key" : n.foreignKey ? "db-column-fk" : "db-column";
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
          loadChildren={load}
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
            const counted =
              n.kind === "source" ||
              n.kind === "sourceFolder" ||
              n.kind === "folder" ||
              n.kind === "prefixGroup" ||
              n.kind === "group";
            const labelClass =
              n.kind === "message" && n.error
                ? styles.treeError
                : n.kind === "key" || n.kind === "foreignKey"
                  ? styles.keyLabel
                  : styles.nodeLabel;
            // Under `account_`, `account_users` shows as `users`; search still finds the full name.
            const hidden = n.kind !== "prefixGroup" && "prefix" in n ? (n.prefix?.length ?? 0) : 0;
            const live = n.kind === "source" && [...st.connected].some((t) => splitTarget(t).id === n.source.id);
            return (
              <span className={styles.nodeRow} title={tooltip(n)}>
                {i && (
                  <span className={styles.nodeIcon}>
                    <Icon name={i} size={16} />
                    {/* IDEA: a green dot on the data source icon while connected. */}
                    {live && <span className={styles.connectedDot} title={tx("Connected")} />}
                  </span>
                )}
                <HighlightedText
                  className={labelClass}
                  text={label(n).slice(hidden)}
                  indices={hidden ? state.matches?.flatMap((i) => (i < hidden ? [] : [i - hidden])) : state.matches}
                />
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
                        : counted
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
            if (n.kind === "workspace") void executeAction("db.queryWorkspace");
            else if (failed(n)) void retry(n);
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
          activateExpandable={(n) => (n.kind === "table" && !isMongo(n.id)) || failed(n)}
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

/**
 * The toolbar row of IDEA's Database tool window, always shown under the
 * title: New ▸, Properties | Refresh, Deactivate | Jump to Query Console,
 * Edit Data, DDL | View Options.
 */
function DatabaseToolbar() {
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
  const button = { size: "small", iconSize: 16 } as const;
  return (
    <Toolbar className={styles.dbToolbar} aria-label="Database actions">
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
        disabled={!table || !sql}
        onClick={() => void executeAction("db.goToDdl")}
        {...tooltipAttrs("Go to DDL", shortcutLabel("db.goToDdl"))}
      >
        <T>DDL</T>
      </button>
      <span className={styles.dbToolbarSep} />
      <IconButton
        ref={eye}
        {...button}
        icon="eye"
        title="View Options"
        aria-haspopup="menu"
        aria-expanded={viewOpen}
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
