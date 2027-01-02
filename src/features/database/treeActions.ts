/**
 * Actions of the Database tool window (IDEA's Database view actions): they
 * act on the node passed as the argument (context menus) or on the tree's
 * lead node (toolbar, shortcuts while the tree has focus).
 */
import { introspectSource } from "./introspection";
import { writeClipboardText } from "@/platform/clipboard";
import { call, commands, type DataSource, type DbDriver, type DbTableInfo } from "@/platform/ipc";
import { hasMachineRoute } from "@/platform/tauriCore";
import { registerActions, type Action, type ActionContext } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import { editorService, notifications, toolWindowService } from "@/workbench/contributions";
import { revealDatabaseResults } from "./outputDestination";
import { splitTarget } from "./model";
import {
  isTable,
  nodeSchema,
  nodeTarget,
  objectOf,
  OBJECT_KINDS,
  schemaObjectOf,
  tableFolder,
  tableOf,
  type DbNode,
  type ObjectKind,
} from "./nodes";
import {
  canDrop,
  canModifyTable,
  canRename,
  hasComparableSchemas,
  quoteIdent,
  reference,
  runsSql,
  scriptSql,
  type ScriptKind,
} from "./objects";
import {
  DB_TOOL_WINDOW,
  OUTPUT_TAB,
  connect,
  connectedTargets,
  createsDatabases,
  databaseDropTarget,
  detailsKey,
  disconnect,
  duplicateSource,
  inGeneratedTable,
  isGenerated,
  loadDetails,
  loadSchemas,
  loadServerObjects,
  loadSources,
  loadTableElements,
  loadTables,
  consoleFiles,
  consoleSource,
  log,
  newSchemaTarget,
  newConsole,
  openConsole,
  openConsoleFile,
  openConsoleWith,
  openDdl,
  openObjectDdl,
  openDialog,
  openSourceDialog,
  readableDdl,
  refresh,
  removeSourceFolder,
  revealInTree,
  revealOpened,
  runScriptFileOn,
  setViewOptions,
  sourceById,
  tableDropTarget,
  tablesKey,
  targetLabel,
  toggleViewOption,
  useDatabase,
  withConnection,
  removeSources,
  type DbViewOption,
  type SchemaSide,
} from "./store";
import { revealColumnWhenOpen, tableInput, type TableRef } from "./tableInput";
import { DIAGRAM_TABLE_LIMIT, diagramInput, type DiagramData, type DiagramTable } from "./erDiagram";
import { removeVirtualKey } from "./virtualKeys";
import { dumpScope, mysqlDumpScope } from "./dumpTools";
import type { ContextKeys } from "@/platform/context";
import { tx, txTemplate } from "@/platform/i18n";
import { chooseItem, pickItems } from "@/workbench/inputDialogs";
import { loadQueryFiles } from "./queryFiles";
import { canListKind } from "./viewOptions";
import { databaseRequest, projectRequest } from "./requests";
import { activeCellGrid, type CopyReferenceTarget } from "./cellActions";

/** Context key: the Database tree has focus. */
export const DB_VIEW_FOCUS = "databaseViewFocus";

/** Set while the Database view is mounted: only its tree knows the rows. */
export const databaseTree: {
  /** Expand All: opens the loaded nodes. */
  expandAll: (() => void) | null;
  shows: ((nodes: readonly DbNode[]) => boolean) | null;
} = { expandAll: null, shows: null };

const OPEN = "projectOpen";

const isNode = (v: unknown): v is DbNode => !!v && typeof v === "object" && "kind" in v && "key" in v;

/** The node an action runs on: its argument, else the tree's lead node. */
function nodeFrom(arg: unknown): DbNode | null {
  return isNode(arg) ? arg : useDatabase.getState().selectedNode;
}

/** The cell grid a Copy Reference runs on: the menu's target or the grid focused in `ctx`, not a tree node. */
function cellGridOf({ arg, ctx }: ActionContext): CopyReferenceTarget | null {
  if (arg && typeof arg === "object" && "canCopyReference" in arg) return arg as CopyReferenceTarget;
  return activeCellGrid(ctx);
}

function driverOf(id: string): DbDriver {
  return sourceById(id)?.driver ?? "sqlite";
}

function sourceOf(n: DbNode | null): DataSource | undefined {
  return n ? sourceById(nodeTarget(n)) : undefined;
}

/** Copies `text`; `failure` is the notification title when the clipboard refuses it. */
async function copy(text: string, failure: string) {
  try {
    await writeClipboardText(text);
  } catch {
    notifications().notify({ level: "error", title: failure });
  }
}

/** Where Quick Documentation opens: below the tree's selected row. */
function rowAnchor(): { x: number; y: number } {
  const row = document.querySelector(
    '[role="tree"][aria-label="Data sources"] [role="treeitem"][aria-selected="true"]',
  );
  const r = row?.getBoundingClientRect();
  return r ? { x: r.left + 24, y: r.bottom + 2 } : { x: window.innerWidth / 2, y: window.innerHeight / 3 };
}

/** Opens a table's data, scrolled to `column` when one is given. */
export function openTableData(id: string, schema: string, table: string, catalog?: string, column?: string) {
  const input = tableInput(id, schema, table, catalog);
  if (column !== undefined) revealColumnWhenOpen(input, column);
  void editorService().openInput(input, { focus: true });
}

/** The table a generated table DDL editor belongs to while text has focus, not the tree's selection. */
function ddlTableAt(ctx: ContextKeys): TableRef | null {
  if (
    ctx.databaseViewFocus ||
    ctx.popupOpen ||
    ctx.diffEditorFocus ||
    ctx.embeddedEditorFocus ||
    !ctx.editorTextFocus ||
    typeof ctx.editorPath !== "string"
  )
    return null;
  return useDatabase.getState().ddlFiles[ctx.editorPath] ?? null;
}

/** Tables of a schema, loading them if needed. */
async function tablesIn(id: string, schema: string): Promise<DbTableInfo[]> {
  if (useDatabase.getState().tables[tablesKey(id, schema)]?.status !== "ok") await loadTables(id, schema);
  const l = useDatabase.getState().tables[tablesKey(id, schema)];
  return l?.status === "ok" ? l.value : [];
}

/** The nodes an action on `arg` runs on: the tree's selection when `arg` is part of it. */
function nodesFrom(arg: unknown): DbNode[] {
  const { selectedNodes } = useDatabase.getState();
  if (!isNode(arg)) return selectedNodes;
  return selectedNodes.some((n) => n.key === arg.key) ? selectedNodes : [arg];
}

function sourceIdsFrom(arg: unknown): string[] {
  return nodesFrom(arg).flatMap((node) => {
    const id = node.kind === "source" ? node.source.id : null;
    return id ? [id] : [];
  });
}

/** Selected data source roots; nested schema/table rows in a range selection are ignored. */
function sourcesFrom(arg: unknown): Extract<DbNode, { kind: "source" }>[] {
  const seen = new Set<string>();
  return nodesFrom(arg).flatMap((node) => {
    if (node.kind !== "source") return [];
    const id = node.source.id ?? "";
    if (!id || seen.has(id)) return [];
    seen.add(id);
    return [node];
  });
}

/** Where a comparison starts for `n`: the schema stays empty on a data source, which can have several. */
function schemaSide(n: DbNode): SchemaSide | null {
  const id = nodeTarget(n);
  return id ? { id, schema: nodeSchema(n) ?? (driverOf(id) === "sqlite" ? "main" : "") } : null;
}

/** The schemas Compare Structure starts with: of two selected rows, the one selected last is the target. */
function comparedSides(arg: unknown): { source: SchemaSide | null; target: SchemaSide | null } {
  const nodes = nodesFrom(arg);
  const { selectedNode } = useDatabase.getState();
  // A row that was just deselected is still the tree's lead node, but not one of `nodes`.
  const lead =
    nodes.length > 2 && isNode(arg) ? arg : (nodes.find((n) => n.key === selectedNode?.key) ?? nodes.at(-1) ?? null);
  const last = lead && schemaSide(lead);
  const other = nodes.length === 2 ? nodes.find((n) => n.key !== lead?.key) : undefined;
  const first = other ? schemaSide(other) : null;
  if (!first || !last || (first.id === last.id && first.schema === last.schema)) return { source: last, target: null };
  return { source: first, target: last };
}

/** Whether Compare Structure can read the data sources it would start with. */
export function canCompareStructure(arg?: unknown): boolean {
  const { source, target } = comparedSides(arg);
  return [source, target].every((side) => !side || hasComparableSchemas(driverOf(side.id)));
}

/** A node a SQL script may run on: a data source, database, schema or table folder. */
const isScriptTarget = (n: DbNode): boolean =>
  n.kind === "source" || n.kind === "database" || n.kind === "schema" || n.kind === "folder";

function failureText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Refreshes every selected data source in parallel and reports failures once. */
async function refreshSources(sources: Extract<DbNode, { kind: "source" }>[]): Promise<void> {
  const failures: string[] = [];
  await Promise.all(
    sources.map(async (source) => {
      try {
        await refresh(source.source.id ?? "");
      } catch (e) {
        failures.push(`${source.source.name}: ${failureText(e)}`);
      }
    }),
  );
  if (failures.length) {
    const failed = failures.length;
    const total = sources.length;
    notifications().notify({
      level: "error",
      title: tx`Failed to refresh ${failed} of ${total} data sources`,
      body: failures.slice(0, 6).join("\n"),
    });
  }
}

/** Disconnects the connected data sources among `sources`, keeping successful deactivations. */
async function deactivateSources(sources: Extract<DbNode, { kind: "source" }>[]): Promise<void> {
  const connected = sources.filter((source) => connectedTargets(source.source.id ?? "").length > 0);
  if (!connected.length) return;
  const results = await Promise.allSettled(connected.map((source) => disconnect(source.source.id ?? "")));
  const failures = results.flatMap((result, i) =>
    result.status === "rejected" ? [`${connected[i]!.source.name}: ${failureText(result.reason)}`] : [],
  );
  if (failures.length) {
    const failed = failures.length;
    const total = connected.length;
    notifications().notify({
      level: "error",
      title: tx`Failed to deactivate ${failed} of ${total} data sources`,
      body: failures.slice(0, 6).join("\n"),
    });
  }
}

/**
 * Diagrams › Show Diagram (in a tab) and Show Diagram Popup: the selected
 * tables and views, and the tables of selected schemas and table folders.
 */
async function showDiagram(nodes: DbNode[], popup: boolean): Promise<void> {
  const refs = new Map<string, { id: string; schema: string; name: string }>();
  const add = (id: string, schema: string, name: string) =>
    refs.set(detailsKey(id, schema, name), { id, schema, name });
  for (const n of nodes) {
    if ("catalog" in n && n.catalog !== undefined) continue;
    if (n.kind === "table") add(n.id, n.schema, n.table.name);
    else if (
      n.kind === "schema" ||
      (n.kind === "folder" && ["tables", "foreignTables", "views", "materializedViews"].includes(n.folder))
    )
      // oxlint-disable-next-line no-await-in-loop -- one schema at a time: its tables load over the same connection
      for (const t of await tablesIn(n.id, n.schema))
        if (n.kind === "schema" ? isTable(t.kind) : tableFolder(t.kind) === n.folder) add(n.id, n.schema, t.name);
  }
  const all = [...refs.values()];
  if (!all.length) return;
  const shown = all.slice(0, DIAGRAM_TABLE_LIMIT);
  const missing = shown.filter(
    (t) => useDatabase.getState().details[detailsKey(t.id, t.schema, t.name)]?.status !== "ok",
  );
  await Promise.all(missing.map((t) => loadDetails(t.id, t.schema, t.name)));
  const { details } = useDatabase.getState();
  const tables = shown.flatMap((t): DiagramTable[] => {
    const d = details[detailsKey(t.id, t.schema, t.name)];
    if (d?.status !== "ok") return [];
    return [{ ...t, details: d.value }];
  });
  if (!tables.length) return;
  const [limit, total] = [tables.length, all.length];
  if (total > limit)
    notifications().notify({
      level: "info",
      title: tx`Showing the first ${limit} of ${total} tables in the diagram`,
      key: "db-diagram-limit",
    });
  const one = nodes.length === 1 ? nodes[0]! : null;
  const title = one?.kind === "table" ? one.table.name : one && "schema" in one ? one.schema : tx("Diagram");
  const data: DiagramData = { title, tables };
  if (popup) openDialog({ kind: "diagram", data });
  else void editorService().openInput(diagramInput(data), { focus: true });
}

/**
 * Connects to `target` before a dump / restore dialog opens (a password prompt would replace
 * the dialog) and reads the server's version; `undefined` when the user cancelled.
 */
async function serverVersionOf(target: string): Promise<number | null | undefined> {
  if (!(await connect(target))) return undefined;
  try {
    return await withConnection(target, () => call(commands.dbServerVersion(target)));
  } catch {
    return null;
  }
}

/** DDL of a table / view, or of every table and view of a schema or data source. */
async function ddlOf(n: DbNode): Promise<{ id: string; text: string } | null> {
  const id = nodeTarget(n);
  if (!id) return null;
  const current = databaseRequest(id);
  const one = async (schema: string, table: string) =>
    readableDdl(await withConnection(id, () => call(commands.dbDdl(id, schema, table))), driverOf(id));
  try {
    const o = schemaObjectOf(n);
    if (o) {
      const text = await withConnection(id, () => call(commands.dbObjectDdl(id, o.schema, o.kind, o.name)));
      return current() ? { id, text } : null;
    }
    const t = tableOf(n);
    if (t) {
      const text = await one(t.schema, t.table);
      return current() ? { id, text } : null;
    }
    let schemas: string[] = [];
    if (n.kind === "schema" || n.kind === "folder") schemas = [n.schema];
    else if (n.kind === "source" || n.kind === "database") {
      if (useDatabase.getState().schemas[id]?.status !== "ok") await loadSchemas(id);
      if (!current()) return null;
      const l = useDatabase.getState().schemas[id];
      schemas = l?.status === "ok" ? l.value : [];
    } else return null;
    const parts: string[] = [];
    for (const schema of schemas) {
      // oxlint-disable-next-line no-await-in-loop -- schemas load in turn so cancellation is checked after each schema and DDL stays grouped by schema
      const tables = (await tablesIn(id, schema)).filter(
        (t) => n.kind !== "folder" || tableFolder(t.kind) === n.folder,
      );
      if (!current()) return null;
      // Tables, then foreign tables (one may be a partition of a table), then the views that select from them.
      const rank = (t: DbTableInfo) => (t.kind === "table" ? 0 : isTable(t.kind) ? 1 : 2);
      tables.sort((a, b) => rank(a) - rank(b));
      for (const t of tables) {
        // oxlint-disable-next-line no-await-in-loop -- DDL text is appended in table order (tables before views) and stops when the request is superseded
        parts.push(await one(schema, t.name));
        if (!current()) return null;
      }
    }
    return { id, text: parts.join("\n") };
  } catch (e) {
    if (!current()) return null;
    notifications().notify({
      level: "error",
      title: "Cannot generate the DDL",
      body: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** SQL Scripts › Select / Insert / Update / Delete templates into the console. */
export async function insertScript(n: DbNode, kind: ScriptKind) {
  const t = tableOf(n);
  if (!t) return;
  const current = databaseRequest(t.id);
  const key = detailsKey(t.id, t.schema, t.table);
  if (useDatabase.getState().details[key]?.status !== "ok") await loadDetails(t.id, t.schema, t.table);
  if (!current()) return;
  const d = useDatabase.getState().details[key];
  const columns = d?.status === "ok" ? d.value.columns : [];
  try {
    await openConsoleWith(t.id, scriptSql(driverOf(t.id), kind, t.schema, t.table, columns));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot generate the SQL script",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** What one database made of a script run. */
interface ScriptOutcome {
  ran: number;
  failed: number;
  /** True when anything went wrong on this database, so it counts as failed in the summary. */
  databaseFailed: boolean;
  cancelled?: boolean;
  incomplete?: boolean;
  /** Why the database failed before running anything (or had incomplete delivery): shown as the balloon's body. */
  error?: string;
}

type ScriptTarget = { id: string; schema?: string };

/**
 * Runs SQL script `filePath` on one database without loading the file into JS; closes its connection if opened here.
 * Never throws — a broken database reports its failure instead of stopping the batch.
 */
async function runScriptOn(target: ScriptTarget, filePath: string, localDesktopFile = false): Promise<ScriptOutcome> {
  const { id, schema } = target;
  const fail = (e: unknown) => log("error", `[${targetLabel(id)}] ${failureText(e)}`, undefined, filePath);
  // A database the user already had open keeps its console and its schema; only what
  // this run opened is closed, and "Disconnected" reports that closure.
  const hadConnection = useDatabase.getState().connected.has(id);
  const result = await runScriptFileOn(id, filePath, schema, { localDesktopFile });
  const connectedNow = !hadConnection && (result.ran > 0 || useDatabase.getState().connected.has(id));
  if (connectedNow) {
    try {
      await disconnect(id);
      log("info", "Disconnected", undefined, filePath);
    } catch (e) {
      fail(e);
    }
  }
  return {
    ran: result.ran,
    failed: result.failed,
    cancelled: result.cancelled,
    incomplete: result.incomplete,
    databaseFailed: result.failed > 0 || !!result.error || !!result.incomplete,
    ...((!result.prepared || result.incomplete) && result.error ? { error: result.error } : {}),
  };
}

/** Executes SQL script `filePath` sequentially across `targets`, logging progress and summary to Output. */
export async function runSqlScriptPaths(
  filePath: string,
  targets: readonly (string | ScriptTarget)[],
  localDesktopFile = false,
) {
  if (!targets.length) return;
  useDatabase.setState((s) => ({
    activeResult: OUTPUT_TAB,
    activeClientResults: { ...s.activeClientResults, [filePath]: OUTPUT_TAB },
  }));
  revealDatabaseResults(filePath);
  const outcomes: ScriptOutcome[] = [];
  for (const target of targets) {
    // oxlint-disable-next-line no-await-in-loop -- one database at a time: its script runs before the next one connects
    const outcome = await runScriptOn(typeof target === "string" ? { id: target } : target, filePath, localDesktopFile);
    outcomes.push(outcome);
    if (outcome.cancelled) break;
  }
  const ran = outcomes.reduce((sum, o) => sum + o.ran, 0);
  const failedQueries = outcomes.reduce((sum, o) => sum + o.failed, 0);
  const failedDatabases = outcomes.filter((o) => o.databaseFailed).length;
  const databases = (n: number) => `${n} ${n === 1 ? "database" : "databases"}`;
  const statements = (n: number) => `${n} ${n === 1 ? "statement" : "statements"}`;
  if (ran || !outcomes.some((o) => o.cancelled)) {
    log("info", `${statements(ran)} ran on ${databases(targets.length)}.`, undefined, filePath);
  }
  if (failedQueries) log("error", `${statements(failedQueries)} failed.`, undefined, filePath);
  if (outcomes.some((o) => o.cancelled)) return;
  if (targets.length === 1 && outcomes[0]!.error && !outcomes[0]!.incomplete) {
    notifications().notify({ level: "error", title: "Cannot run the script", body: outcomes[0]!.error });
    return;
  }
  // The catalog holds one entry per singular/plural variant; the built strings
  // below select them, and txTemplate translates each sentence separately.
  // The failed count (or the parse error) is the balloon's body.
  const success = `Script finished: ${ran} ${ran === 1 ? "statement" : "statements"} on ${targets.length} ${targets.length === 1 ? "database" : "databases"}.`;
  const failedText = `${failedQueries} ${failedQueries === 1 ? "statement" : "statements"} failed.`;
  notifications().notify({
    level: failedDatabases ? "warning" : "info",
    title: txTemplate(success),
    body: failedQueries ? txTemplate(failedText) : outcomes.find((o) => o.error)?.error,
  });
}

/** Runs SQL file `filePath` from the Project tree without opening it in the editor. */
export async function runSqlScriptFromProject(filePath: string) {
  const current = projectRequest();
  if (!useDatabase.getState().loaded) await loadSources();
  if (!current()) return;
  const { sources, selectedSource } = useDatabase.getState();
  const bound = consoleSource(filePath);
  let targetId = bound && sourceById(bound) ? bound : null;
  if (!targetId) {
    if (sources.length > 1) {
      const ordered = selectedSource
        ? [...sources.filter((s) => s.id === selectedSource), ...sources.filter((s) => s.id !== selectedSource)]
        : sources;
      const items = ordered.flatMap((s) => (s.id ? [{ key: s.id, label: s.name ?? s.id, description: s.driver }] : []));
      if (!items.length) return;
      const picked = await pickItems({
        title: tx("Run SQL Script"),
        items,
        multiple: false,
      });
      if (!current()) return;
      targetId = picked?.[0] ?? null;
    } else {
      notifications().notify({
        level: "warning",
        title: tx("No data sources"),
        body: tx("Add a data source in the Database tool window first."),
      });
      return;
    }
  }
  if (!targetId) return;
  await runSqlScriptPaths(filePath, [targetId]);
}

/**
 * SQL Scripts › Run SQL Script…: picks a `.sql` file and runs all its statements on every
 * target in turn — connect to one, run the script, close its connection, next.
 */
async function runScriptFile(targets: ScriptTarget[]) {
  const { open } = await import("@/platform/dialog");
  const file = await open({
    multiple: false,
    directory: false,
    title: "Run SQL Script",
    filters: [{ name: "SQL", extensions: ["sql", "ddl"] }],
  });
  if (typeof file !== "string") return;
  await runSqlScriptPaths(file, targets, true);
}

function refreshNode(n: DbNode | null) {
  if (!n) {
    void loadSources();
    for (const c of useDatabase.getState().connected) void refresh(c);
    return;
  }
  if (n.kind === "sourceFolder") {
    for (const id of n.folder.sources) void refresh(id);
    return;
  }
  const id = nodeTarget(n);
  if (!id) return;
  if (n.kind === "queryFiles" || n.kind === "queryFile") return void loadQueryFiles(splitTarget(id).id);
  if (n.kind === "serverObjects" || n.kind === "serverFolder" || n.kind === "serverObject")
    return void loadServerObjects(id);
  if (n.kind === "elementFolder" || ("underSchema" in n && n.underSchema)) return void loadTableElements(id, n.schema);
  if (n.kind === "schema" || n.kind === "folder" || n.kind === "prefixGroup") void loadTables(id, n.schema, n.catalog);
  else if (tableOf(n)) {
    const t = tableOf(n)!;
    void loadDetails(t.id, t.schema, t.table, t.catalog);
  } else void refresh(id);
}

/** Actions that need SQL: off while the node they act on belongs to a MongoDB data source. */
const SQL_ACTIONS = new Set([
  "db.goToDdl",
  "db.quickDoc",
  "db.truncate",
  "db.newTable",
  "db.importData",
  "db.ddlToClipboard",
  "db.ddlToConsole",
  "db.runSqlScript",
  "db.sqlScript",
  "db.showDiagram",
  "db.showDiagramPopup",
  "db.newVirtualForeignKey",
]);

const onSqlSource = (n: DbNode | null) => runsSql(n ? sourceById(nodeTarget(n))?.driver : undefined);

const KIND_LABELS: Record<ObjectKind, string> = {
  tables: "Tables",
  foreignTables: "Foreign Tables",
  views: "Views",
  materializedViews: "Materialized Views",
  routines: "Routines",
  packages: "Packages",
  sequences: "Sequences",
  stages: "Stages",
  streams: "Streams",
  tasks: "Tasks",
  pipes: "Pipes",
  fileFormats: "File Formats",
  server: "Server Objects",
  database: "Database Objects",
};

/**
 * The kinds of objects the tree lists: those the data sources can have, and the hidden ones, so
 * that each can be shown again. The menu stays open while they are picked.
 */
function filterMenu(sources: readonly DataSource[], hidden: readonly ObjectKind[]): MenuItem[] {
  const listed = (kind: ObjectKind) =>
    !sources.length || hidden.includes(kind) || sources.some((s) => canListKind(s.driver ?? "sqlite", kind));
  return [
    ...OBJECT_KINDS.filter(listed).map((kind): MenuItem => {
      const checked = !hidden.includes(kind);
      return {
        label: KIND_LABELS[kind],
        checked,
        keepOpen: true,
        run: () => setViewOptions({ hiddenKinds: checked ? [...hidden, kind] : hidden.filter((k) => k !== kind) }),
      };
    }),
    { kind: "separator" },
    { label: "Show All", disabled: !hidden.length, run: () => setViewOptions({ hiddenKinds: [] }) },
  ];
}

/** IDEA's View Options of the Database view: the menu of the toolbar's eye button. */
export function useViewOptionsMenu(): MenuItem[] {
  const hidden = useDatabase((s) => s.hiddenKinds);
  const sources = useDatabase((s) => s.sources);
  // Only Oracle says which tables it made itself.
  const oracle = sources.some((source) => source.driver === "oracle");
  const option = (id: DbViewOption, label?: string): MenuItem => ({ kind: "action", action: `db.${id}`, label });
  return [
    // The check mark says that something is filtered out.
    { label: "Filter", icon: "filter", checked: hidden.length > 0 || undefined, submenu: filterMenu(sources, hidden) },
    { kind: "separator" },
    { kind: "header", label: "View in Groups" },
    option("groupNamespaces", "Databases and Schemas"),
    option("groupServerObjects", "Server and Database Objects"),
    option("groupSchemaObjects", "Schema Objects"),
    option("groupObjectElements", "Object Elements"),
    option("groupByPrefix", "Schema Objects by Prefix"),
    { kind: "separator" },
    option("separateProceduresAndFunctions"),
    option("elementsUnderSchema"),
    option("naturalOrder", "Use Natural Order When Sorting"),
    option("sortSources", "Sort Folders and Data Sources"),
    { kind: "separator" },
    { kind: "header", label: "Show Elements" },
    option("showAllNamespaces", "All Namespaces"),
    option("showEmptyGroups", "Empty Groups"),
    option("showSingleLevels", "Single-Object Levels"),
    ...(oracle ? [option("showGenerated", "Generated Objects")] : []),
    option("showVirtualObjects", "Virtual Objects"),
    option("showQueryFiles", "Query Files"),
    { kind: "separator" },
    { kind: "header", label: "Node Details" },
    option("showTableComments", "Table Comments"),
    option("showTableSizes", "Table Sizes"),
    option("commentsInsteadOfDetails", "Comments Instead of Details"),
    option("showRefreshTime", "Schema Refresh Time"),
    option("boldSources", "Bold Folders and Data Sources"),
  ];
}

export function registerDatabaseTreeActions(): () => void {
  const tree = (a: Omit<Action, "category">): Action => ({
    category: "Database",
    when: OPEN,
    keyWhen: DB_VIEW_FOCUS,
    ...(SQL_ACTIONS.has(a.id) ? { enabled: ({ arg }) => onSqlSource(nodeFrom(arg)) } : {}),
    ...a,
  });
  const viewOption = (option: DbViewOption, title: string): Action =>
    tree({
      id: `db.${option}`,
      title,
      keywords: ["view options"],
      toggled: () => useDatabase.getState()[option],
      run: () => toggleViewOption(option),
    });
  return registerActions([
    tree({
      id: "db.properties",
      title: "Data Source Properties…",
      icon: "db-properties",
      keywords: ["data sources", "connection settings"],
      run: ({ arg }) => {
        const node = nodeFrom(arg);
        if (node?.kind === "sourceFolder") return;
        const src = sourceOf(node);
        const { sources } = useDatabase.getState();
        openSourceDialog(src ?? (sources.length === 1 ? sources[0]! : null));
      },
    }),
    tree({
      id: "db.refresh",
      title: "Refresh",
      icon: "refresh",
      keywords: ["synchronize", "introspect"],
      run: ({ arg }) => {
        const sources = sourcesFrom(arg);
        if (sources.length > 1) return void refreshSources(sources);
        refreshNode(nodeFrom(arg));
      },
    }),
    tree({
      id: "db.introspect",
      title: "Introspect All Databases",
      icon: "refresh",
      keywords: ["snowflake", "completion", "catalog", "schemas"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const id = n ? nodeTarget(n) : null;
        if (id) void introspectSource(id);
      },
    }),
    tree({
      id: "db.disconnect",
      title: "Deactivate",
      icon: "db-disconnect",
      keywords: ["disconnect", "close connection"],
      run: ({ arg }) => {
        const sources = sourcesFrom(arg);
        if (sources.length > 1) return void deactivateSources(sources);
        const n = nodeFrom(arg);
        const id = n ? nodeTarget(n) : null;
        if (!id) {
          for (const c of useDatabase.getState().connected) void disconnect(c);
          return;
        }
        // A database node closes its own connection; anything else the data source's.
        void disconnect(n?.kind === "database" ? id : splitTarget(id).id);
      },
    }),
    tree({
      id: "db.jumpToConsole",
      title: "Jump to Query Console…",
      icon: "db-console",
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const id = n ? nodeTarget(n) : null;
        const { sources } = useDatabase.getState();
        const target = id ?? (sources.length === 1 ? (sources[0]!.id ?? null) : null);
        if (target) void jumpToConsole(target);
        else toolWindowService().show(DB_TOOL_WINDOW, true);
      },
    }),
    tree({
      id: "db.editData",
      title: "Edit Data",
      icon: "db-table-outline",
      keywords: ["open table", "table editor"],
      keyWhen: `${DB_VIEW_FOCUS} || editorTextFocus`,
      enabled: ({ ctx, arg }) => {
        // An input or popup owns its keys even when the editor context behind it is stale.
        if (isNode(arg)) return onSqlSource(arg);
        if (ctx.suspendEditorKeys || ctx.popupOpen) return false;
        if (ddlTableAt(ctx)) return true;
        return (!!ctx.databaseViewFocus || !ctx.editorTextFocus) && onSqlSource(nodeFrom(null));
      },
      run: ({ ctx, arg }) => {
        if (!isNode(arg)) {
          const ddl = ddlTableAt(ctx);
          if (ddl) {
            openTableData(ddl.id, ddl.schema, ddl.table, ddl.catalog);
            return;
          }
        }
        const n = nodeFrom(arg);
        const t = n && tableOf(n);
        if (t) openTableData(t.id, t.schema, t.table, t.catalog, n.kind === "column" ? n.column.name : undefined);
      },
    }),
    tree({
      id: "db.goToDdl",
      title: "Go to DDL",
      icon: "file-sql",
      keywords: ["edit source", "definition", "create table"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const o = n && schemaObjectOf(n);
        if (o) return void openObjectDdl(o.id, o.schema, o.kind, o.name);
        const t = n && tableOf(n);
        if (t && t.catalog === undefined) void openDdl(t.id, t.schema, t.table);
      },
    }),
    tree({
      id: "db.quickDoc",
      title: "Quick Documentation",
      icon: "info",
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        if (n && n.kind !== "message" && n.kind !== "sourceFolder")
          openDialog({ kind: "quickDoc", node: n, anchor: rowAnchor() });
      },
    }),
    tree({
      id: "db.rename",
      title: "Rename…",
      icon: "edit",
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        if (!n) return;
        if (n.kind === "sourceFolder") return openDialog({ kind: "sourceFolder", folder: n.folder });
        const id = nodeTarget(n);
        if (n.kind === "source" && id) return openDialog({ kind: "rename", id, object: null });
        const source = sourceById(id);
        if (n.kind === "database" && !n.current && !source?.readOnly && createsDatabases(source))
          return openDialog({ kind: "renameDatabase", id: splitTarget(n.id).id, database: n.name });
        const o = objectOf(n);
        if (id && o && !isGenerated(n) && canRename(driverOf(id), o, source?.user))
          openDialog({ kind: "rename", id, object: o });
      },
    }),
    tree({
      id: "db.drop",
      title: "Drop…",
      icon: "trash",
      keywords: ["delete", "remove data source"],
      run: ({ arg }) => {
        // The menu snapshots visible rows; the keyboard acts on the current selection.
        if (Array.isArray(arg) && !arg.every(isNode)) return;
        const nodes: DbNode[] = Array.isArray(arg) ? arg : nodesFrom(arg);
        const n = nodeFrom(arg);
        // What the keyboard drops can be in a closed folder, or in a group that a new table made.
        if (arg === undefined && databaseTree.shows?.(n ? [...nodes, n] : nodes) === false) return;
        if (nodes.some((node) => node.kind === "database")) {
          const target = databaseDropTarget(nodes);
          if (target) openDialog(target);
          return;
        }
        if (nodes.some((node) => node.kind === "table")) {
          const target = tableDropTarget(nodes);
          if (target) openDialog(target);
          return;
        }
        if (Array.isArray(arg)) return;
        const sources = sourcesFrom(arg);
        if (sources.length > 1) return void removeSources(sources.map((source) => source.source));
        if (!n) return;
        if (n.kind === "sourceFolder") return void removeSourceFolder(n.folder);
        const id = nodeTarget(n);
        if (n.kind === "source") return void removeSources([n.source]);
        if (n.kind === "foreignKey" && n.virtual) return void removeVirtualKey(n.id, n.virtual.key);
        if (n.kind === "database" || n.kind === "table") return; // A deselected lead is not a drop target.
        if (isGenerated(n)) return;
        const o = objectOf(n);
        if (id && o && canDrop(driverOf(id), o) && !sourceById(id)?.readOnly)
          openDialog({ kind: "drop", id, objects: [o] });
      },
    }),
    tree({
      id: "db.truncate",
      title: "Truncate…",
      keywords: ["delete all rows", "empty table"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        if (n?.kind === "table" && isTable(n.table.kind) && driverOf(n.id) !== "jdbc")
          openDialog({ kind: "truncate", id: n.id, schema: n.schema, table: n.table.name });
      },
    }),
    tree({
      id: "db.modifyTable",
      title: "Modify Table…",
      icon: "edit",
      keywords: ["alter table", "add column", "modify column"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const t = n && tableOf(n);
        if (!t || t.view || !canModifyTable(driverOf(t.id)) || inGeneratedTable(n)) return;
        openDialog({
          kind: "modifyTable",
          id: t.id,
          schema: t.schema,
          table: t.table,
          focusColumn: n.kind === "column" ? n.column.name : undefined,
        });
      },
    }),
    tree({
      id: "db.newDatabase",
      title: "Database…",
      icon: "db-database",
      keywords: ["create database", "new database"],
      run: ({ arg }) => {
        const source = sourceOf(nodeFrom(arg));
        if (source?.id && !source.readOnly && createsDatabases(source))
          openDialog({ kind: "createDatabase", id: source.id });
      },
    }),
    tree({
      id: "db.newSchema",
      title: "Schema…",
      icon: "db-schema",
      keywords: ["create schema", "new schema"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const id = n && newSchemaTarget(n);
        if (id && !sourceById(id)?.readOnly) openDialog({ kind: "createSchema", id });
      },
    }),
    tree({
      id: "db.newTable",
      title: "Table",
      icon: "db-table",
      keywords: ["create table", "new table"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const id = n && nodeTarget(n);
        if (!n || !id || driverOf(id) === "jdbc") return;
        const schema =
          "schema" in n && typeof n.schema === "string" ? n.schema : driverOf(id) === "sqlite" ? "main" : null;
        if (schema !== null) openDialog({ kind: "modifyTable", id, schema, table: null });
      },
    }),
    tree({
      id: "db.compareSchemas",
      title: "Compare Structure…",
      description: "Compare the tables of two schemas and write the migration SQL from one to the other",
      icon: "diff-side-by-side",
      keywords: ["schema compare", "diff", "migration", "compare schemas", "structure"],
      enabled: ({ arg }) => canCompareStructure(arg),
      run: ({ arg }) => openDialog({ kind: "compareSchemas", ...comparedSides(arg) }),
    }),
    tree({
      id: "db.newColumn",
      title: "Column",
      icon: "db-column",
      keywords: ["add column"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const t = n && tableOf(n);
        if (t && !t.view && canModifyTable(driverOf(t.id)) && !inGeneratedTable(n))
          openDialog({ kind: "modifyTable", id: t.id, schema: t.schema, table: t.table, addColumn: true });
      },
    }),
    tree({
      id: "db.newVirtualForeignKey",
      title: "Add Virtual Foreign Key…",
      icon: "db-foreign-key",
      keywords: ["relation", "reference", "related rows"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        const t = n && tableOf(n);
        if (!t || t.catalog !== undefined) return;
        const column = n.kind === "column" ? n.column.name : undefined;
        openDialog({ kind: "virtualKey", id: t.id, schema: t.schema, table: t.table, column });
      },
    }),
    tree({
      id: "db.importData",
      title: "Import Data from File…",
      icon: "general-import",
      keywords: ["csv", "tsv", "load data"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        if (
          n?.kind === "table" &&
          isTable(n.table.kind) &&
          driverOf(n.id) !== "clickhouse" &&
          driverOf(n.id) !== "jdbc"
        )
          openDialog({ kind: "import", id: n.id, schema: n.schema, table: n.table.name });
      },
    }),
    tree({
      id: "db.dumpWithPgDump",
      enabled: () => !hasMachineRoute(),
      title: "Export with 'pg_dump'…",
      icon: "export",
      keywords: ["backup", "dump", "postgresql"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const scope = n && dumpScope(n, sourceOf(n));
        const serverVersion = scope && (await serverVersionOf(scope.target));
        if (scope && serverVersion !== undefined) openDialog({ kind: "dump", ...scope, serverVersion });
      },
    }),
    tree({
      id: "db.restoreWithPgRestore",
      enabled: () => !hasMachineRoute(),
      title: "Restore with 'pg_restore'/'psql'…",
      icon: "download",
      keywords: ["backup", "restore", "load dump", "postgresql"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const scope = n && dumpScope(n, sourceOf(n));
        const serverVersion = scope && (await serverVersionOf(scope.target));
        if (scope && serverVersion !== undefined)
          openDialog({ kind: "restore", target: scope.target, database: scope.database, serverVersion });
      },
    }),
    tree({
      id: "db.dumpWithMysqldump",
      enabled: () => !hasMachineRoute(),
      title: "Export with 'mysqldump'…",
      icon: "export",
      keywords: ["backup", "dump", "mysql", "mariadb"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const scope = n && mysqlDumpScope(n, sourceOf(n));
        if (scope && (await connect(scope.target))) openDialog({ kind: "mysqlDump", ...scope });
      },
    }),
    tree({
      id: "db.restoreWithMysql",
      enabled: () => !hasMachineRoute(),
      title: "Restore with 'mysql'…",
      icon: "download",
      keywords: ["backup", "restore", "load dump", "mysql", "mariadb"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const scope = n && mysqlDumpScope(n, sourceOf(n));
        if (scope && (await connect(scope.target)))
          openDialog({ kind: "mysqlRestore", target: scope.target, database: scope.database });
      },
    }),
    tree({
      id: "db.copyReference",
      title: "Copy Reference",
      icon: "copy",
      keywords: ["qualified name"],
      keyWhen: `${DB_VIEW_FOCUS} || dbCellGridFocus`,
      enabled: ({ arg, ctx }) => {
        if (isNode(arg)) return true;
        const grid = cellGridOf({ arg, ctx });
        return !grid || grid.canCopyReference();
      },
      run: ({ arg, ctx }) => {
        if (!isNode(arg)) {
          const grid = cellGridOf({ arg, ctx });
          if (grid) {
            grid.copyReference();
            return;
          }
        }
        const n = nodeFrom(arg);
        if (!n) return;
        const id = nodeTarget(n);
        if (n.kind === "source") return void copy(n.source.name ?? "", tx("Cannot copy the name"));
        if (n.kind === "database") return void copy(n.name, tx("Cannot copy the name"));
        if (n.kind === "serverObject") return void copy(n.object.name, tx("Cannot copy the name"));
        const o = objectOf(n);
        if (!id || !o) return;
        if ("catalog" in n && n.catalog !== undefined) {
          const parts = n.kind === "schema" ? [n.catalog, n.schema] : [n.catalog, o.schema, o.name];
          if (n.kind === "column") parts.push(n.column.name);
          return void copy(parts.map((name) => quoteIdent("jdbc", name)).join("."), tx("Cannot copy the reference"));
        }
        void copy(reference(driverOf(id), o), tx("Cannot copy the reference"));
      },
    }),
    tree({
      id: "db.duplicateSource",
      title: "Duplicate",
      icon: "copy",
      keywords: ["copy data source"],
      // Its shortcut is also Compare Structure's, which has it unless one data source is selected.
      enabled: ({ arg }) =>
        isNode(arg) || !canCompareStructure() || (nodesFrom(arg).length === 1 && nodeFrom(arg)?.kind === "source"),
      run: ({ arg }) => {
        const src = sourceOf(nodeFrom(arg));
        if (src?.id) void duplicateSource(src.id);
      },
    }),
    tree({
      id: "db.ddlToClipboard",
      title: "Generate DDL to Clipboard",
      icon: "copy",
      keywords: ["create table", "sql script"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const ddl = n && (await ddlOf(n));
        if (ddl) await copy(ddl.text, tx("Cannot copy the DDL"));
      },
    }),
    tree({
      id: "db.ddlToConsole",
      title: "Generate DDL to Query Console",
      icon: "db-console",
      keywords: ["create table", "sql script"],
      run: async ({ arg }) => {
        const n = nodeFrom(arg);
        const ddl = n && (await ddlOf(n));
        if (ddl) await openConsoleWith(ddl.id, ddl.text);
      },
    }),
    tree({
      id: "db.runSqlScript",
      title: "Run SQL Script…",
      icon: "run",
      keywords: ["execute file", "import sql"],
      run: ({ arg }) => {
        // The whole selection when its lead is the target: several databases each run the script.
        // Deduplicate by target id, keeping the first node's schema so it isn't dropped.
        const seen = new Set<string>();
        const targets: ScriptTarget[] = [];
        for (const node of nodesFrom(arg)) {
          const id = isScriptTarget(node) ? nodeTarget(node) : null;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const schema = nodeSchema(node) ?? undefined;
          targets.push(schema ? { id, schema } : { id });
        }
        if (!targets.length) {
          const n = nodeFrom(arg);
          const { sources } = useDatabase.getState();
          const id = (n && nodeTarget(n)) ?? (sources.length === 1 ? sources[0]!.id : null);
          const schema = n && id && nodeTarget(n) === id ? (nodeSchema(n) ?? undefined) : undefined;
          if (id) targets.push(schema ? { id, schema } : { id });
        }
        if (targets.length) void runScriptFile(targets);
      },
    }),
    {
      id: "db.runSqlScriptFile",
      title: "Run SQL Script",
      category: "Database",
      icon: "run",
      keywords: ["execute file", "run sql"],
      when: OPEN,
      run: ({ arg }) => {
        if (typeof arg === "string" && arg) void runSqlScriptFromProject(arg);
      },
    },
    tree({
      id: "db.sqlScript",
      title: "SQL Script Template",
      hidden: true,
      run: ({ arg }) => {
        const a = (arg ?? {}) as { node?: DbNode; kind?: ScriptKind };
        const n = a.node ?? useDatabase.getState().selectedNode;
        if (n && a.kind) void insertScript(n, a.kind);
      },
    }),
    tree({
      id: "db.goToReferencedTable",
      title: "Go to Referenced Table",
      keywords: ["foreign key"],
      run: ({ arg }) => {
        const n = nodeFrom(arg);
        if (n?.kind === "foreignKey") void revealInTree(n.id, n.fk.refSchema, n.fk.refTable, "table");
      },
    }),
    tree({
      id: "db.showDiagram",
      title: "Show Diagram",
      description: "Show the selected tables, or the tables of a schema, as an ER diagram linked by foreign keys",
      icon: "db-table",
      keywords: ["er diagram", "uml", "visualization", "foreign keys", "relationships"],
      run: ({ arg }) => showDiagram(nodesFrom(arg), false),
    }),
    tree({
      id: "db.showDiagramPopup",
      title: "Show Diagram Popup",
      description: "Show the ER diagram of the selected tables in a popup",
      icon: "db-table",
      keywords: ["er diagram", "uml", "visualization", "foreign keys", "relationships"],
      run: ({ arg }) => showDiagram(nodesFrom(arg), true),
    }),
    tree({
      id: "db.new",
      title: "New…",
      icon: "plus",
      keywords: ["query console", "data source"],
      run: () => {
        toolWindowService().show(DB_TOOL_WINDOW, false);
        useDatabase.setState({ newMenuOpen: true });
      },
    }),
    tree({
      id: "db.newSourceFolder",
      title: "New Data Source Folder…",
      icon: "folder",
      run: ({ arg }) =>
        openDialog({
          kind: "sourceFolder",
          folder: null,
          sources: sourceIdsFrom(arg),
        }),
    }),
    tree({
      id: "db.renameSourceFolder",
      title: "Rename Data Source Folder…",
      icon: "edit",
      run: ({ arg }) => {
        const node = nodeFrom(arg);
        if (node?.kind === "sourceFolder") openDialog({ kind: "sourceFolder", folder: node.folder });
      },
    }),
    tree({
      id: "db.deleteSourceFolder",
      title: "Delete Data Source Folder…",
      icon: "trash",
      run: ({ arg }) => {
        const node = nodeFrom(arg);
        if (node?.kind === "sourceFolder") void removeSourceFolder(node.folder);
      },
    }),
    tree({
      id: "db.filterObjects",
      title: "Filter Database Objects…",
      icon: "filter",
      keywords: ["view options", "hide tables", "object kinds"],
      run: () => {
        toolWindowService().show(DB_TOOL_WINDOW, false);
        useDatabase.setState({ viewMenuOpen: true });
      },
    }),
    viewOption("groupNamespaces", "Group Databases and Schemas"),
    viewOption("groupServerObjects", "Group Server and Database Objects"),
    viewOption("groupSchemaObjects", "Group Schema Objects"),
    viewOption("groupObjectElements", "Group Object Elements"),
    viewOption("groupByPrefix", "Group Schema Objects by Prefix"),
    viewOption("separateProceduresAndFunctions", "Separate Procedures and Functions"),
    viewOption("elementsUnderSchema", "Place Table Elements Under Schema"),
    viewOption("naturalOrder", "Sort Database Objects in Natural Order"),
    viewOption("sortSources", "Sort Data Source Folders and Data Sources"),
    viewOption("showAllNamespaces", "Show All Databases and Schemas"),
    viewOption("showEmptyGroups", "Show Empty Database Groups"),
    viewOption("showSingleLevels", "Show Single-Object Database Levels"),
    viewOption("showGenerated", "Show Generated Oracle Tables"),
    viewOption("showVirtualObjects", "Show Virtual Foreign Keys"),
    viewOption("showQueryFiles", "Show Query Files"),
    viewOption("showTableComments", "Show Table Comments"),
    viewOption("showTableSizes", "Show Table Sizes"),
    viewOption("commentsInsteadOfDetails", "Show Database Comments Instead of Details"),
    viewOption("showRefreshTime", "Show Schema Refresh Time"),
    viewOption("boldSources", "Show Data Source Folders and Data Sources in Bold"),
    tree({
      id: "db.selectOpened",
      title: "Select Opened File",
      icon: "locate",
      keywords: ["locate", "scroll from editor", "scroll from source", "select in database view"],
      // From the editor: a user-assigned shortcut works outside the Database view too.
      keyWhen: undefined,
      run: () => void revealOpened(),
    }),
    tree({
      id: "db.expandAll",
      title: "Expand All",
      icon: "expand-all",
      run: () => databaseTree.expandAll?.(),
    }),
    tree({
      id: "db.collapseAll",
      title: "Collapse All",
      icon: "collapse-all",
      run: () => useDatabase.setState({ treeExpanded: new Set() }),
    }),
  ]);
}

/** One console opens directly; with several, DataGrip's list of them plus New Query Console. */
async function jumpToConsole(id: string): Promise<void> {
  const ddl = useDatabase.getState().ddlFiles;
  const files = (await consoleFiles(id).catch(() => [])).filter((f) => !(f in ddl));
  if (files.length === 0) return openConsole(id);
  if (files.length === 1) return openConsoleFile(id, files[0]!);
  const names = files.map((f) => (f.split(/[\\/]/).pop() ?? f).replace(/\.sql$/i, ""));
  const create = tx("New Query Console");
  const picked = await chooseItem({ title: "Query Consoles", items: [...names, create] });
  if (picked === create) await newConsole(id);
  else if (picked) await openConsoleFile(id, files[names.indexOf(picked)]!);
}
