/** Menus of the Database tool window, laid out like IDEA's (New ▸, Copy/Paste ▸, SQL Scripts ▸ …). */
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import type { MenuItem } from "@/ui";
import {
  databaseColumnMenuItems,
  databaseSchemaMenuItems,
  databaseSourceMenuItems,
  databaseTableMenuItems,
  notifications,
} from "@/workbench/contributions";
import { fileSourceName, parseSourceUrl } from "./model";
import { VENDORS, vendorById, vendorOf, vendorPreset, type DbVendor } from "./vendors";
import { MAX_RECENT_VENDORS, readRecentVendors } from "./recentVendors";
import { nodeTarget, objectOf, tableOf, type DbNode } from "./nodes";
import {
  SCRIPT_LABELS,
  canDrop,
  canModifyTable,
  canRename,
  runsSql,
  type DbObjectRef,
  type ScriptKind,
} from "./objects";
import {
  connectedTargets,
  createsDatabases,
  databaseDropTarget,
  isGenerated,
  moveSourcesToFolder,
  newSchemaTarget,
  openDialog,
  openSourceDialog,
  sourceById,
  tableDropTarget,
  useDatabase,
} from "./store";
import { readClipboardPlainText } from "@/platform/clipboard";
import { commandSession } from "@/platform/hostCommands";
import { dumpScope, mysqlDumpScope } from "./dumpTools";

const act = (
  action: string,
  node: DbNode | null,
  extra: Partial<{ label: string; disabled: boolean; icon: string }> = {},
): MenuItem => ({
  kind: "action",
  action,
  arg: node ?? undefined,
  ...extra,
});

const sep: MenuItem = { kind: "separator" };

async function sourceFromFile() {
  const file = await choosePath({ directory: false, title: tx("Database File") });
  if (file === null) return;
  const preset = /\.duckdb$/i.test(file) ? vendorPreset(vendorById("duckdb")!) : { driver: "sqlite" as const };
  openSourceDialog(null, { ...preset, file, name: fileSourceName(file) });
}

const vendorItem = (v: (typeof VENDORS)[number]): MenuItem => ({
  label: v.label,
  icon: v.icon,
  run: () => openSourceDialog(null, vendorPreset(v)),
});

/** Explicit history first; existing sources seed it after an upgrade or on first use. */
function recentVendors(): DbVendor[] {
  const seen = new Set<string>();
  const recent: DbVendor[] = [];
  const add = (vendor: DbVendor) => {
    if (seen.has(vendor.id) || recent.length >= MAX_RECENT_VENDORS) return;
    seen.add(vendor.id);
    recent.push(vendor);
  };
  for (const vendor of readRecentVendors()) add(vendor);
  for (const source of [...useDatabase.getState().sources].reverse()) add(vendorOf(source));
  return recent;
}

/** New ▸ Data Source ▸ — recently added types first, then built-in and JDBC presets, A–Z. */
function dataSourceItems(): MenuItem[] {
  const recent = recentVendors();
  const recentIds = new Set(recent.map((v) => v.id));
  return [
    {
      label: "Data Source",
      icon: "toolwindow-database",
      submenu: [
        ...(recent.length ? [{ kind: "header" as const, label: "Recent" }, ...recent.map(vendorItem), sep] : []),
        ...VENDORS.filter((v) => !recentIds.has(v.id)).map(vendorItem),
      ],
    },
    { label: "Data Source from File…", icon: "folder", run: () => void sourceFromFile() },
    { label: "Data Source from URL…", icon: "web", run: () => openDialog({ kind: "sourceUrl" }) },
    { label: "Import from Clipboard", icon: "paste", run: () => void sourceFromClipboard() },
  ];
}

/** New ▸ Import from Clipboard: a connection URL (JDBC or native) on the clipboard becomes a new data source. */
async function sourceFromClipboard() {
  let text = "";
  try {
    text = await readClipboardPlainText();
  } catch {
    // Unreadable clipboard: reported below like an unknown one.
  }
  const parsed = text.trim() ? parseSourceUrl(text.trim()) : null;
  if (parsed) openSourceDialog(null, parsed.source, parsed.password);
  else
    notifications().notify({
      level: "info",
      title: "No data source on the clipboard",
      body: "Copy a connection URL such as postgresql://user@host:5432/db or jdbc:sqlite:/path/app.db.",
      key: "db-clipboard",
    });
}

/** The toolbar's "+" menu (IDEA: New). */
export function newMenu(): MenuItem[] {
  return [
    { kind: "action", action: "db.newConsole", label: "Query Console" },
    { kind: "action", action: "db.queryWorkspace", label: "Query Workspace" },
    sep,
    ...dataSourceItems(),
    sep,
    { kind: "action", action: "db.newSourceFolder", label: "Folder…", icon: "folder" },
  ];
}

function sqlScripts(n: DbNode, table: boolean): MenuItem {
  const scripts: MenuItem[] = table
    ? (Object.keys(SCRIPT_LABELS) as ScriptKind[]).map((kind) => ({
        kind: "action",
        action: "db.sqlScript",
        arg: { node: n, kind },
        label: SCRIPT_LABELS[kind],
      }))
    : [act("db.runSqlScript", n)];
  return { label: "SQL Scripts", submenu: [act("db.ddlToClipboard", n), act("db.ddlToConsole", n), sep, ...scripts] };
}

/** Export / Restore with the client tools of a PostgreSQL or MySQL node; they run on this machine, so not in remote windows. */
function dumpItems(n: DbNode, restore: boolean): MenuItem[] {
  const source = sourceById(nodeTarget(n));
  if (commandSession()) return [];
  const [dump, load] = dumpScope(n, source)
    ? ["db.dumpWithPgDump", "db.restoreWithPgRestore"]
    : mysqlDumpScope(n, source)
      ? ["db.dumpWithMysqldump", "db.restoreWithMysql"]
      : [];
  if (!dump || !load) return [];
  return [act(dump, n), ...(restore ? [act(load, n, { disabled: !!source?.readOnly })] : [])];
}

function importExport(items: MenuItem[]): MenuItem[] {
  return items.length ? [{ label: "Import/Export", submenu: items }] : [];
}

/** Diagrams ▸ Show Diagram / Show Diagram Popup, of the tree's selection when it holds `n`. */
const diagrams = (n: DbNode): MenuItem => ({
  label: "Diagrams",
  submenu: [act("db.showDiagram", n), act("db.showDiagramPopup", n)],
});

/** Move data source `sources` into one of the project's folders, a new one, or the root. */
function moveSourcesMenu(sources: Extract<DbNode, { kind: "source" }>[]): MenuItem {
  const ids = sources.map((source) => source.source.id ?? "").filter(Boolean);
  const folders = [...useDatabase.getState().folders].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return {
    label: "Move to Folder",
    icon: "folder",
    submenu: [
      ...folders.map((folder) => ({
        label: folder.name,
        icon: "db-folder",
        run: () => void moveSourcesToFolder(ids, folder.id),
      })),
      ...(folders.length ? [sep] : []),
      {
        label: "New Folder…",
        icon: "folder",
        run: () => openDialog({ kind: "sourceFolder", folder: null, sources: ids }),
      },
      {
        label: "Move to Root",
        disabled: !folders.some((folder) => folder.sources.some((id) => ids.includes(id))),
        run: () => void moveSourcesToFolder(ids, null),
      },
    ],
  };
}

/** The short menu of several selected data sources: only the operations with batch semantics. */
function batchSourceMenu(sources: Extract<DbNode, { kind: "source" }>[]): MenuItem[] {
  const count = sources.length;
  const connected = sources.some((source) => connectedTargets(source.source.id ?? "").length > 0);
  return [
    act("db.refresh", sources[0]!, { label: tx`Refresh ${count} Data Sources` }),
    act("db.disconnect", sources[0]!, {
      label: tx`Deactivate ${count} Data Sources`,
      disabled: !connected,
    }),
    sep,
    // Runs the picked script on every selected data source, one after the other.
    { label: "SQL Scripts", submenu: [act("db.runSqlScript", sources[0]!)] },
    sep,
    moveSourcesMenu(sources),
    sep,
    act("db.drop", sources[0]!, { label: tx`Remove ${count} Data Sources…` }),
  ];
}

function batchTableDropLabel(objects: readonly DbObjectRef[]): string | undefined {
  const count = objects.length;
  if (count <= 1) return undefined;
  if (objects.some((object) => object.kind !== objects[0]!.kind)) return tx`Drop ${count} Objects…`;
  switch (objects[0]?.kind) {
    case "table":
      return tx`Drop ${count} Tables…`;
    case "foreignTable":
      return tx`Drop ${count} Foreign Tables…`;
    case "view":
      return tx`Drop ${count} Views…`;
    case "materializedView":
      return tx`Drop ${count} Materialized Views…`;
    default:
      return undefined;
  }
}

/** Context menu of a tree node (`null`: the empty area). */
export function nodeMenu(n: DbNode | null, selection: readonly DbNode[] = []): MenuItem[] {
  if (!n) return builtinNodeMenu(null);
  const selected = selection.some((node) => node.key === n.key) ? selection : [n];
  let builtin = builtinNodeMenu(n, selected);
  if (selected.some((node) => node.kind === "database")) {
    const disabled = !databaseDropTarget(selected);
    builtin = builtin.map((item) =>
      "action" in item && item.action === "db.drop" ? { ...item, arg: selected, disabled } : item,
    );
  } else if (selected.some((node) => node.kind === "table")) {
    const target = tableDropTarget(selected);
    const label = target ? batchTableDropLabel(target.objects) : undefined;
    builtin = builtin.map((item) =>
      "action" in item && item.action === "db.drop"
        ? { ...item, arg: selected, disabled: !target, ...(label ? { label } : {}) }
        : item,
    );
  }
  let plugins: MenuItem[] = [];
  if (n.kind === "source") {
    const sources = selected.filter(
      (node): node is Extract<DbNode, { kind: "source" }> => node.kind === "source" && !!node.source.id,
    );
    if (sources.length === selected.length) {
      plugins = databaseSourceMenuItems(
        sources.map((node) => ({
          sourceId: node.source.id!,
          name: node.source.name ?? "",
          driver: node.source.driver ?? "",
          readOnly: !!node.source.readOnly,
        })),
      );
    }
  } else if (n.kind === "schema" || n.kind === "database") {
    const schemas = selected.filter(
      (node): node is Extract<DbNode, { kind: "schema" | "database" }> =>
        node.kind === "schema" || node.kind === "database",
    );
    if (schemas.length === selected.length) {
      plugins = databaseSchemaMenuItems(
        schemas.map((node) => ({
          sourceId: node.id,
          catalog: node.catalog ?? null,
          schema: node.kind === "schema" ? node.schema : node.name,
          kind: node.kind,
          driver: sourceById(node.id)?.driver ?? "",
        })),
      );
    }
  } else if (n.kind === "table") {
    // Mixed selections cannot be represented as a table command; do not silently drop nodes.
    const tableNodes = selected.filter((node): node is Extract<DbNode, { kind: "table" }> => node.kind === "table");
    if (tableNodes.length === selected.length) {
      const tables = tableNodes.map((node) => ({
        sourceId: node.id,
        catalog: node.catalog ?? null,
        schema: node.schema,
        table: node.table.name,
        kind: node.table.kind,
        driver: sourceById(node.id)?.driver ?? "",
      }));
      plugins = databaseTableMenuItems(tables);
    }
  } else if (n.kind === "column") {
    const columnNodes = selected.filter((node): node is Extract<DbNode, { kind: "column" }> => node.kind === "column");
    if (columnNodes.length === selected.length) {
      plugins = databaseColumnMenuItems(
        columnNodes.map((node) => ({
          sourceId: node.id,
          catalog: node.catalog ?? null,
          schema: node.schema,
          table: node.table,
          column: node.column.name,
          typeName: node.column.dataType,
          nullable: node.column.nullable,
          primaryKey: node.column.primaryKey,
          foreignKey: node.foreignKey,
          driver: sourceById(node.id)?.driver ?? "",
        })),
      );
    }
  }
  return plugins.length ? [...builtin, sep, ...plugins] : builtin;
}

const virtualKeyItems = (n: DbNode): MenuItem[] => [
  act("db.goToReferencedTable", n),
  sep,
  act("db.drop", n, { label: "Remove Virtual Foreign Key…" }),
];

function builtinNodeMenu(n: DbNode | null, selection: readonly DbNode[] = []): MenuItem[] {
  if (!n) return [{ label: "New", icon: "plus", submenu: newMenu() }];
  if (n.kind === "workspace")
    return [
      { kind: "action", action: "db.queryWorkspace", label: "Query Workspace", icon: "db-console" },
      { kind: "action", action: "db.queryWorkspace", label: "Workspace Settings…", icon: "settings", arg: "configure" },
    ];
  if (n.kind === "source") {
    const sources = selection.filter((node): node is Extract<DbNode, { kind: "source" }> => node.kind === "source");
    if (sources.length > 1) return batchSourceMenu(sources);
  }
  const id = nodeTarget(n) ?? "";
  const driver = sourceById(id)?.driver ?? "sqlite";
  const o = objectOf(n);
  const t = tableOf(n);
  const newConsole = act("db.newConsole", n, { label: "Query Console", icon: "db-console" });
  const refresh = act("db.refresh", n);
  // Nothing in the database stands behind these rows.
  if (n.kind === "namespaces" || n.kind === "prefixGroup" || n.kind === "elementFolder" || n.kind === "queryFiles")
    return [refresh];
  if (n.kind === "serverObjects" || n.kind === "serverFolder") return [refresh];
  if (n.kind === "serverObject") return [act("db.copyReference", n, { label: "Copy Name" }), refresh];
  if (n.kind === "queryFile") {
    const paths = selection.flatMap((node) => (node.kind === "queryFile" ? [node.path] : []));
    return [
      { kind: "action", action: "project.copyPath", label: "Copy Path", arg: { kind: "absolute", paths } },
      refresh,
    ];
  }
  const quickDoc = act("db.quickDoc", n);
  const fixed = isGenerated(n);
  const rename = act("db.rename", n, {
    disabled: !(n.kind === "source" || (o && !fixed && canRename(driver, o, sourceById(id)?.user))),
  });
  const copyRef = act("db.copyReference", n);
  const readOnly = !!sourceById(id)?.readOnly;
  const newVirtualKey = act("db.newVirtualForeignKey", n, { label: "Virtual Foreign Key…" });
  const drop = act("db.drop", n, { disabled: !o || fixed || !canDrop(driver, o) || readOnly });
  const newSchema = newSchemaTarget(n) ? [act("db.newSchema", n, { disabled: readOnly })] : [];
  const navigation = (extra: MenuItem[] = []): MenuItem => ({
    label: "Navigation",
    submenu: [...extra, act("db.jumpToConsole", n)],
  });

  if ("catalog" in n && n.catalog !== undefined) {
    return [
      ...(t ? [act("db.editData", n, { label: "View Data" })] : []),
      refresh,
      { label: "Copy/Paste", submenu: [copyRef] },
    ];
  }

  if (driver === "jdbc" && n.kind !== "source" && n.kind !== "sourceFolder") {
    return [
      ...(n.kind === "foreignKey" && n.virtual ? virtualKeyItems(n) : []),
      newConsole,
      ...(n.kind === "table" || n.kind === "column" ? [{ label: "New", icon: "plus", submenu: [newVirtualKey] }] : []),
      ...(t ? [act("db.editData", n)] : []),
      refresh,
      { label: "Copy/Paste", submenu: [copyRef] },
      navigation(),
    ];
  }

  if (!runsSql(driver)) {
    if (n.kind !== "source") return [refresh, ...(o ? [{ label: "Copy/Paste", submenu: [copyRef] }] : [])];
    return [
      act("db.properties", n, { label: "Properties" }),
      sep,
      { label: "New", icon: "plus", submenu: dataSourceItems() },
      { label: "Copy/Paste", submenu: [copyRef, act("db.duplicateSource", n)] },
      moveSourcesMenu([n]),
      refresh,
      act("db.disconnect", n, { disabled: !connectedTargets(n.source.id ?? "").length }),
      sep,
      rename,
      sep,
      act("db.drop", n, { label: "Remove Data Source…" }),
    ];
  }

  switch (n.kind) {
    case "sourceFolder":
      return [
        act("db.refresh", n, { label: "Refresh", icon: "refresh" }),
        sep,
        act("db.renameSourceFolder", n, { label: "Rename Folder…", icon: "edit" }),
        sep,
        act("db.deleteSourceFolder", n, { label: "Delete Folder…", icon: "trash" }),
      ];
    case "source": {
      const connected = connectedTargets(n.source.id ?? "").length > 0;
      const selectedSources = selection.filter(
        (node): node is Extract<DbNode, { kind: "source" }> => node.kind === "source",
      );
      const movable = selectedSources.length ? selectedSources : [n];
      return [
        act("db.properties", n, { label: "Properties" }),
        sep,
        {
          label: "New",
          icon: "plus",
          submenu: [
            newConsole,
            sep,
            ...(createsDatabases(n.source) ? [act("db.newDatabase", n, { disabled: readOnly })] : []),
            ...newSchema,
            ...(createsDatabases(n.source) || newSchema.length ? [sep] : []),
            ...dataSourceItems(),
          ],
        },
        { label: "Copy/Paste", submenu: [copyRef, act("db.duplicateSource", n)] },
        moveSourcesMenu(movable),
        refresh,
        ...(n.source.driver === "snowflake" ? [act("db.introspect", n)] : []),
        act("db.disconnect", n, { disabled: !connected }),
        sep,
        rename,
        sep,
        quickDoc,
        navigation(),
        sep,
        ...(driver === "jdbc" ? [act("db.runSqlScript", n)] : [sqlScripts(n, false), act("db.compareSchemas", n)]),
        ...importExport(dumpItems(n, true)),
        sep,
        act("db.drop", n, { label: "Remove Data Source…" }),
      ];
    }
    case "database":
      return [
        { label: "New", icon: "plus", submenu: [newConsole, ...(newSchema.length ? [sep, ...newSchema] : [])] },
        { label: "Copy/Paste", submenu: [copyRef] },
        refresh,
        act("db.disconnect", n, { disabled: !useDatabase.getState().connected.has(id) || n.current }),
        ...(createsDatabases(sourceById(id)) ? [sep, act("db.rename", n, { disabled: n.current || readOnly })] : []),
        sep,
        navigation(),
        sqlScripts(n, false),
        ...importExport(dumpItems(n, true)),
        ...(createsDatabases(sourceById(id)) ? [sep, act("db.drop", n, { disabled: n.current || readOnly })] : []),
      ];
    case "schema":
    case "folder":
      return [
        { label: "New", icon: "plus", submenu: [newConsole, sep, act("db.newTable", n)] },
        ...(n.kind === "schema" ? [{ label: "Copy/Paste", submenu: [copyRef] }] : []),
        refresh,
        sep,
        ...(n.kind === "schema" ? [rename, sep, quickDoc] : []),
        navigation(),
        sep,
        sqlScripts(n, false),
        ...(n.kind === "schema" ? [act("db.compareSchemas", n)] : []),
        ...importExport(dumpItems(n, true)),
        ...(n.kind === "schema" || ["tables", "foreignTables", "views", "materializedViews"].includes(n.folder)
          ? [diagrams(n)]
          : []),
        ...(n.kind === "schema" ? [sep, drop] : []),
      ];
    case "table":
    case "column": {
      const view = !!t?.view;
      const column = n.kind === "column";
      return [
        {
          label: "New",
          icon: "plus",
          submenu: [
            newConsole,
            sep,
            act("db.newColumn", n, { disabled: view || fixed || !canModifyTable(driver) }),
            act("db.newTable", n),
            newVirtualKey,
          ],
        },
        act("db.modifyTable", n, {
          label: column ? "Modify Column…" : "Modify Table…",
          disabled: view || fixed || !canModifyTable(driver),
        }),
        { label: "Copy/Paste", submenu: [copyRef] },
        act("db.editData", n),
        refresh,
        sep,
        rename,
        sep,
        quickDoc,
        navigation([act("db.goToDdl", n)]),
        sep,
        sqlScripts(n, true),
        ...(n.kind === "table" ? [diagrams(n)] : []),
        ...(n.kind === "table" && !view
          ? [
              {
                label: "Import/Export",
                submenu: [
                  act("db.importData", n, { disabled: driver === "clickhouse" }),
                  ...(dumpItems(n, false).length ? [sep, ...dumpItems(n, false)] : []),
                ],
              },
              { label: "Object Actions", submenu: [act("db.truncate", n)] },
            ]
          : []),
        sep,
        drop,
      ];
    }
    case "index":
      return [
        { label: "Copy/Paste", submenu: [copyRef] },
        refresh,
        sep,
        rename,
        sep,
        navigation([act("db.goToDdl", n)]),
        sep,
        drop,
      ];
    case "foreignKey":
      if (n.virtual) return [refresh, sep, ...virtualKeyItems(n)];
      return [refresh, sep, { label: "Navigation", submenu: [act("db.goToReferencedTable", n), act("db.goToDdl", n)] }];
    case "routine":
    case "package":
    case "sequence":
    case "trigger":
      return [
        { label: "Copy/Paste", submenu: [copyRef] },
        refresh,
        sep,
        quickDoc,
        navigation([act("db.goToDdl", n)]),
        { label: "SQL Scripts", submenu: [act("db.ddlToClipboard", n), act("db.ddlToConsole", n)] },
        sep,
        drop,
      ];
    case "group":
    case "key":
    case "check":
      return [
        ...(n.kind === "group" && n.group === "columns"
          ? [
              {
                label: "New",
                icon: "plus",
                submenu: [act("db.newColumn", n, { disabled: fixed || !canModifyTable(driver) })],
              },
            ]
          : []),
        refresh,
        sep,
        { label: "Navigation", submenu: [act("db.goToDdl", n)] },
      ];
    default:
      return [];
  }
}
