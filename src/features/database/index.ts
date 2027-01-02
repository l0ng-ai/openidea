/**
 * Database tools (IDEA's Database tool window, scoped): data sources for
 * SQLite / PostgreSQL / MySQL-MariaDB, a schema tree, query consoles with
 * results grids, and a table data editor. Connections, introspection and
 * statements run in Rust (`ide-db`).
 */
import { fileIconName, lazyComponent, lazyWhen, type MenuItem } from "@/ui";
import { activeEditor, lazyEditorExtension, registerEditorContribution } from "@/editor/api";
import { useTabs } from "@/editor/core/controller";
import { onFileOperation } from "@/platform/fileOps";
import { tx } from "@/platform/i18n";
import { call, commands, emitLocalIdeEvent, isErrorKind, onIdeEvent, type DataSource } from "@/platform/ipc";
import { registerActions, type ActionContext } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { databaseSearchIndex } from "./search";
import { activeCellGrid } from "./cellActions";
import {
  activeTableEditor,
  focusedTableEditor,
  installTableEditorFocus,
  type TableCommand,
  type TableCommandTarget,
} from "./tableEditorFocus";
import { basename, useProject } from "@/platform/project";
import { projectLocation, useRemote } from "@/platform/remote";
import {
  editorService,
  maybeEditorService,
  registerEditorDropHandler,
  registerEditorKind,
  registerFileEditorProvider,
  registerMenuGroup,
  registerOverlay,
  registerProjectViewRoot,
  registerServiceView,
  registerStatusItem,
  registerTextEditorWrapper,
  registerToolWindow,
  SERVICES_WINDOW,
  useActiveServiceView,
  setFileDecorations,
  toolWindowService,
  notifyTabTintsChanged,
  provideDatabaseService,
} from "@/workbench/contributions";
import { DB_COLUMNS_DRAG, dropColumnNames, hideDropCursor, showDropCursor } from "./columnDrop";
import { installCellActions } from "./cellActions";
import { GridAggregateStatus, GridPositionStatus } from "./GridStatus";
import { installValueEditorActions } from "./valueEditorActions";
import { registerResultTabActions } from "./resultTabActions";
import { colorVar, supportsExplain } from "./model";
import { parseJetbrainsDataSources } from "./jetbrainsDataSources";
import { offerProjectDataSources } from "./projectDataSources";
import { watchQueryFiles } from "./queryFiles";
import { DB_CONSOLES_ROOT, SQL_LANGUAGE } from "./sqlLanguage";
import { TABLE_KIND, tableLoadCancel, tableTitle, type TableRef } from "./tableInput";
import { installTableNavigation } from "./tableNavigation";
import { DIAGRAM_KIND, diagramTitle } from "./erDiagram";
import { setAutoRefresh } from "./autoRefresh";
import { isCsvPath } from "./csv";
import { CSV_PREVIEW_KIND, csvPreviewInput } from "./csvPreview";
import { registerCsvLiveSource, useCsvSourceHidden } from "./csvModes";
import { databaseRequest, projectRequest } from "./requests";
import { nodeSchema, nodeTarget, type DbNode } from "./nodes";
import { openTableData, registerDatabaseTreeActions } from "./treeActions";
import {
  DB_TOOL_WINDOW,
  cancelConsole,
  consoleSource,
  consoleDecorations,
  alternateRowColors,
  setAlternateRowColors,
  TABLE_COLOR_MAPPINGS,
  tableColorMapping,
  setTableColorMapping,
  TABLE_COLOR_MAPPING_SCOPES,
  tableColorMappingScope,
  setTableColorMappingScope,
  colorBooleanColumns,
  setColorBooleanColumns,
  COLUMN_SKIPS,
  skippedColumns,
  toggleSkippedColumns,
  inEditorResults,
  setInEditorResults,
  loadSources,
  loadSourceFolders,
  connect,
  loadSchemas,
  loadDatabases,
  listsTreeDatabases,
  sourceById,
  newConsole,
  openConsole,
  openConsoleWith,
  openHistory,
  openSourceDialog,
  useDatabase,
  watchConsoleSessions,
  watchIdleConnections,
} from "./store";

import { DB_OUTPUT_WINDOW, outputDestination, RESULTS_VIEW, revealDatabaseResults } from "./outputDestination";

function registerResultsDestination() {
  const registerOutput = () =>
    registerToolWindow({
      id: DB_OUTPUT_WINDOW,
      title: "Database Output",
      icon: "db-table-outline",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 9,
      component: lazyComponent(() => import("./DatabaseOutput").then((m) => m.DatabaseOutput)),
    });
  const disposeServices = registerServiceView({
    id: RESULTS_VIEW,
    title: "Database",
    icon: "toolwindow-database",
    order: 20,
    onUse: true,
    component: lazyComponent(() => import("./ResultsView").then((m) => m.ResultsView)),
  });
  let destination = outputDestination();
  let disposeOutput = destination === "databaseOutput" ? registerOutput() : undefined;
  const off = useProject.subscribe((s) => {
    const next = outputDestination(s.settings);
    if (destination === next) return;
    const windows = toolWindowService();
    const previous = destination === "databaseOutput" ? DB_OUTPUT_WINDOW : SERVICES_WINDOW;
    const reopen =
      windows.isVisible(previous) &&
      (destination === "databaseOutput" || useActiveServiceView.getState().active === RESULTS_VIEW);
    if (reopen) windows.hide(previous);
    disposeOutput?.();
    destination = next;
    disposeOutput = destination === "databaseOutput" ? registerOutput() : undefined;
    if (reopen) revealDatabaseResults();
  });
  return () => {
    off();
    disposeOutput?.();
    disposeServices();
  };
}

/**
 * The schema a console opened for `id` starts in: the invoking node's, else the selected tree
 * node's while it is on the same connection target (#6329).
 */
function consoleStartSchema(arg: unknown, id: string): string | undefined {
  const of = (n: unknown) => {
    if (!n || typeof n !== "object" || !("kind" in n)) return null;
    const node = n as DbNode;
    return nodeTarget(node) === id ? nodeSchema(node) : null;
  };
  return of(arg) ?? of(useDatabase.getState().selectedNode) ?? undefined;
}

function useDatabaseHeaderMenu(): MenuItem[] {
  const separate = useDatabase((s) => s.separateProceduresAndFunctions);
  const comments = useDatabase((s) => s.showTableComments);
  const sizes = useDatabase((s) => s.showTableSizes);
  return [
    { kind: "action", action: "db.separateProceduresAndFunctions", checked: separate },
    { kind: "action", action: "db.showTableComments", checked: comments },
    { kind: "action", action: "db.showTableSizes", checked: sizes },
  ];
}

const useDialogOpen = () => useDatabase((s) => !!s.dialog);

/** Table editor / result grid commands as actions (IDEA's data editor actions). */
const TABLE_COMMANDS: Array<[TableCommand, string, string, string[]]> = [
  ["reload", "db.reloadPage", "Reload Page", ["refresh", "rerun"]],
  ["autoRefresh", "db.autoRefresh", "Auto-Refresh", ["reload page", "update interval", "timer"]],
  ["firstPage", "db.firstPage", "First Page", ["pagination"]],
  ["previousPage", "db.previousPage", "Previous Page", ["pagination"]],
  ["nextPage", "db.nextPage", "Next Page", ["pagination"]],
  ["lastPage", "db.lastPage", "Last Page", ["pagination"]],
  ["addRow", "db.addRow", "Add Row", ["insert row", "new row"]],
  ["duplicateRows", "db.duplicateRows", "Duplicate Row", ["clone row", "copy row", "insert row"]],
  ["exportData", "db.exportData", "Export Data", ["export", "save as"]],
  ["deleteRows", "db.deleteRows", "Delete Rows", ["remove rows"]],
  ["restoreRows", "db.restoreRows", "Restore Rows", ["undelete rows"]],
  ["revertRows", "db.revertSelected", "Revert Selected", ["revert rows", "discard row changes", "undo"]],
  ["relatedRows", "db.goToRelatedRows", "Go to Related Rows", ["foreign key", "referenced", "referencing"]],
];

/** The editor and rows a menu passed (focus has moved to the menu), else those of the grid focused in `ctx`. */
function tableTarget({ arg, ctx }: ActionContext): TableCommandTarget {
  if (arg && typeof arg === "object" && "rows" in arg) return arg as TableCommandTarget;
  return { rows: activeCellGrid(ctx)?.selectedRows() ?? [], editor: null };
}

/** Cancels what the console `arg` (its toolbar passes the path) or the active editor tab runs; null when nothing does. */
function runningStatements(arg: unknown): (() => void) | null {
  const path = typeof arg === "string" ? arg : maybeEditorService()?.activeInput?.()?.path;
  if (path !== undefined && path in useDatabase.getState().running) return () => cancelConsole(path);
  const { panes, activePane } = useTabs.getState();
  return tableLoadCancel(panes[activePane]?.active ?? "");
}

/** The Database window, on the stripe by default only while the project has data sources. */
function registerDatabaseWindow(onProbedSources: (sources: DataSource[]) => void): () => void {
  let withSources: boolean | null = null;
  let dispose = () => {};
  const sync = (next: boolean) => {
    if (next === withSources) return;
    withSources = next;
    // Registering the same id again replaces the contribution in place.
    dispose = registerToolWindow({
      id: DB_TOOL_WINDOW,
      title: "Database",
      icon: "toolwindow-database",
      anchor: "right",
      order: 20,
      ...(next ? {} : { stripe: "onUse" as const }),
      component: lazyComponent(() => import("./DatabaseView").then((m) => m.DatabaseView)),
      headerMenu: useDatabaseHeaderMenu,
      headerActions: lazyComponent(() => import("./DatabaseView").then((m) => m.DatabaseHeaderActions)),
    });
  };
  // Until the window loads the sources, a quiet probe decides; a failed one leaves it under "…".
  let probe = 0;
  const check = () => {
    const seq = ++probe;
    sync(false);
    onProbedSources([]);
    if (!useProject.getState().project) return;
    Promise.resolve()
      .then(() => call(commands.dbSources()))
      .then(
        (sources) => {
          if (seq !== probe || useDatabase.getState().loaded) return;
          onProbedSources(sources);
          sync(sources.length > 0);
        },
        () => {},
      );
  };
  check();
  const offSources = useDatabase.subscribe((s) => {
    if (s.loaded) sync(s.sources.length > 0 || (s.foldersLoaded && s.folders.length > 0));
  });
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) check();
  });
  return () => {
    probe++;
    offSources();
    offProject();
    dispose();
  };
}

export function activate(): () => void {
  let disposed = false;
  let unregisterConsolesRoot = () => {};
  let consolesDir: string | null = null;
  let consolesRootGeneration = 0;
  let consolesRootKey: string | null = null;
  let probedSources: DataSource[] = [];
  const activeSources = () => {
    const db = useDatabase.getState();
    return db.loaded || db.sources.length > 0 ? db.sources : probedSources;
  };
  const syncConsolesDecorations = () => {
    const db = useDatabase.getState();
    setFileDecorations("database", consoleDecorations({ ...db, sources: activeSources() }, consolesDir));
  };
  const syncConsolesRoot = () => {
    if (disposed || !consolesDir) return;
    const ids = activeSources()
      .map((s) => s.id)
      .filter((id): id is string => !!id);
    const key = `${consolesDir}\0${ids.join("\0")}`;
    if (key === consolesRootKey) return;
    consolesRootKey = key;
    unregisterConsolesRoot = registerProjectViewRoot({
      id: DB_CONSOLES_ROOT,
      label: tx("Database Consoles"),
      icon: "db-consoles",
      path: consolesDir,
      order: 20,
      scope: "scratches",
      includeNames: ids,
      includePrefixes: ids.map((id) => `${id}.`),
    });
  };
  const registerConsolesRoot = () => {
    const current = ++consolesRootGeneration;
    unregisterConsolesRoot();
    unregisterConsolesRoot = () => {};
    consolesDir = null;
    consolesRootKey = null;
    void call(commands.dbConsolesDir())
      .then((path) => {
        if (disposed || current !== consolesRootGeneration) return;
        consolesDir = path;
        syncConsolesRoot();
        syncConsolesDecorations();
      })
      .catch((e: unknown) => console.warn("database consoles: no consoles folder", e));
  };
  registerConsolesRoot();
  const disposers = [
    useRemote.subscribe((state, previous) => {
      if (state.session !== previous.session) registerConsolesRoot();
    }),
    onFileOperation((op) => {
      const removed =
        consolesDir && op.kind === "deleted"
          ? op.paths.filter((path) => path === consolesDir || path.startsWith(`${consolesDir}/`))
          : [];
      if (removed.length) emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed });
    }),
    onIdeEvent("dbSourcesChanged", () => {
      void loadSources();
      void loadSourceFolders();
    }),
    registerDatabaseWindow((sources) => {
      probedSources = sources;
      syncConsolesRoot();
      syncConsolesDecorations();
    }),
    registerResultsDestination(),
    offerProjectDataSources(),
    // Dropping column rows on an editor inserts their names at the drop position, one per caret.
    registerEditorDropHandler({
      accepts: (type) => type === DB_COLUMNS_DRAG,
      over: (_data, target) => showDropCursor(target),
      leave: () => hideDropCursor(),
      drop: (data, target) => dropColumnNames(data.payload, target),
    }),
    registerEditorKind({
      kind: "db-workspace",
      singleton: true,
      component: lazyComponent(() => import("./WorkspaceEditor").then((m) => m.WorkspaceEditor)),
      title: () => tx("Query Workspace"),
      icon: () => "db-consoles",
      keepAlive: true,
    }),
    registerEditorKind({
      kind: TABLE_KIND,
      component: lazyComponent(() => import("./TableEditor").then((m) => m.TableEditor)),
      title: tableTitle,
      icon: () => "database",
      // A table's tab carries its data source's colour, the way its console tab does.
      tabTint: (input) => colorVar(sourceById((input.data as TableRef).id)?.color),
      // Switching tabs keeps the rows, filters, page and unsubmitted edits without querying again.
      keepAlive: true,
      onTabClose: (tabId) => setAutoRefresh(tabId, 0),
    }),
    registerTextEditorWrapper({
      id: "database.csv",
      title: "CSV editor view",
      fallback: true,
      matches: isCsvPath,
      component: lazyComponent(() => import("./CsvEditor").then((m) => m.CsvEditor)),
      useSourceHidden: useCsvSourceHidden,
    }),
    registerEditorKind({
      kind: CSV_PREVIEW_KIND,
      component: lazyComponent(() => import("./CsvPreviewEditor").then((m) => m.CsvPreviewEditor)),
      title: (input) => basename(input.path ?? input.key),
      icon: (input) => fileIconName(basename(input.path ?? input.key)),
      keepAlive: true,
    }),
    // Oversized non-binary CSV/TSV files open as a partial read-only table preview instead of Hex View.
    registerFileEditorProvider({
      id: "database.csvPreview",
      order: 45,
      resolve: async (path, ctx) => {
        if (!isCsvPath(path)) return null;
        const found = await ctx.probe().catch((e: unknown) => {
          if (isErrorKind(e, "notFound")) return null;
          throw e;
        });
        return found && !found.binary && found.tooLarge ? csvPreviewInput(path, found.size) : null;
      },
    }),
    registerCsvLiveSource(),
    registerEditorKind({
      kind: DIAGRAM_KIND,
      component: lazyComponent(() => import("./DiagramView").then((m) => m.DiagramEditor)),
      title: diagramTitle,
      icon: () => "db-table",
    }),
    registerOverlay({
      id: "database.dialogs",
      component: lazyWhen(useDialogOpen, () => import("./Dialogs").then((m) => m.DatabaseDialogs)),
    }),
    registerEditorContribution({
      id: "database.console",
      order: 57,
      extensions: lazyEditorExtension(
        (ctx) => ctx.language === SQL_LANGUAGE && !ctx.virtual,
        () => import("./console").then((m) => m.consoleExtension),
      ),
    }),
    registerEditorContribution({
      id: "database.mybatis",
      order: 58,
      extensions: lazyEditorExtension(
        (ctx) => /\.xml$/i.test(ctx.path) && !ctx.virtual,
        () => import("./mybatis").then((m) => m.mapperExtension),
      ),
    }),
    registerEditorContribution({
      id: "database.javaSql",
      order: 58,
      extensions: lazyEditorExtension(
        (ctx) => ctx.language === "java" && !ctx.virtual,
        () => import("./javaSql").then((m) => m.javaSqlExtension),
      ),
    }),
    registerEditorContribution({
      id: "database.csharp",
      order: 59,
      extensions: lazyEditorExtension(
        (ctx) => ctx.language === "csharp" && !ctx.virtual,
        () => import("./csharpSql").then((m) => m.csharpSqlExtension),
      ),
    }),
    registerEditorContribution({
      id: "database.go",
      order: 59,
      extensions: lazyEditorExtension(
        (ctx) => ctx.language === "go" && !ctx.virtual,
        () => import("./goSql").then((m) => m.goSqlExtension),
      ),
    }),
    // A reopened project starts with a fresh backend: forget the old one's state.
    useProject.subscribe((s, prev) => {
      if (s.project?.root === prev.project?.root) return;
      useDatabase.setState({
        sources: [],
        folders: [],
        loaded: false,
        foldersLoaded: false,
        connected: new Set(),
        unencrypted: new Set(),
        databases: {},
        catalogs: {},
        schemas: {},
        tables: {},
        ddlFiles: {},
        tableSizes: {},
        elements: {},
        serverObjects: {},
        details: {},
        objects: {},
        completion: {},
        results: [],
        inline: [],
        output: [],
        activeResult: null,
        activeClientResults: {},
        selectedSource: null,
        selectedNode: null,
        selectedNodes: [],
        treeExpanded: new Set(),
        treeReveal: null,
        manualCommit: new Set(),
        pendingTx: new Set(),
        consoleModes: new Map(),
        consolePendingTx: new Set(),
        running: {},
        executions: {},
        dialog: null,
        newMenuOpen: false,
        viewMenuOpen: false,
        workspaceSettingsRequest: null,
      });
    }),
    useDatabase.subscribe((s, prev) => {
      if (
        s.consoles !== prev.consoles ||
        s.sources !== prev.sources ||
        s.databases !== prev.databases ||
        s.loaded !== prev.loaded
      ) {
        if (s.sources !== prev.sources || s.loaded !== prev.loaded) syncConsolesRoot();
        syncConsolesDecorations();
        // A table's tab tint is read from its data source, so editing that colour has to
        // reach the tab row even though no tab state changed.
        if (s.sources !== prev.sources) notifyTabTintsChanged();
      }
    }),
    () => setFileDecorations("database", new Map()),
    // An unfinished session (a manual commit, a pending transaction, a running query) keeps the tab awake.
    useDatabase.subscribe((s) =>
      setContext(
        "databaseSessionState",
        s.manualCommit.size > 0 ||
          s.pendingTx.size > 0 ||
          s.consoleModes.size > 0 ||
          s.consolePendingTx.size > 0 ||
          Object.keys(s.running).length > 0,
      ),
    ),
    watchConsoleSessions(),
    watchIdleConnections(),
    watchQueryFiles(),
    installTableEditorFocus(),
    installTableNavigation(),
    installValueEditorActions(),
    installCellActions(),
    // Beside the editor's Line:Column Number, which a query console shows too.
    registerStatusItem({
      id: "database.gridAggregate",
      align: "right",
      priority: 18,
      component: GridAggregateStatus,
      title: "Aggregator",
    }),
    registerStatusItem({
      id: "database.gridPosition",
      align: "right",
      priority: 19,
      component: GridPositionStatus,
      title: "Grid Position",
    }),
    registerResultTabActions(),
    registerDatabaseTreeActions(),
    registerMenuGroup({
      id: "database.runSqlScript",
      menus: ["projectView"],
      order: 45,
      items: (_menu, ctx) => {
        if (ctx.paths.length !== 1 || ctx.dirs?.[0]) return [];
        const path = ctx.paths[0]!;
        if (!/\.(sql|ddl)$/i.test(path)) return [];
        return [{ kind: "action", action: "db.runSqlScriptFile", arg: path, label: "Run SQL Script" }];
      },
    }),
    registerActions([
      {
        id: "db.pluginConnect",
        title: "Connect Plugin Data Source",
        category: "Tools",
        when: "projectOpen",
        run: async (e) => {
          if (!useProject.getState().project?.trusted)
            throw new Error(tx("Trust this project to connect plugin data sources"));
          const id = e.arg;
          if (typeof id !== "string") throw new Error(tx("Invalid data source id"));
          const project = projectRequest();
          await loadSources();
          if (!project()) return;
          const current = databaseRequest(id);
          toolWindowService().show(DB_TOOL_WINDOW, true);
          const connected = await connect(id);
          if (!current()) return;
          if (!connected) throw new Error(tx("Database connection failed"));
          if (listsTreeDatabases(sourceById(id))) await loadDatabases(id);
          else await loadSchemas(id);
        },
      },
      {
        id: "db.showToolWindow",
        title: "Database",
        category: "Tools",
        icon: "toolwindow-database",
        keywords: ["data sources", "sql", "tables"],
        when: "projectOpen",
        run: () => toolWindowService().show(DB_TOOL_WINDOW, true),
      },
      {
        id: "db.queryWorkspace",
        title: "Query Workspace",
        category: "Tools",
        icon: "db-consoles",
        keywords: ["cross-database", "join", "workspace"],
        when: "projectOpen",
        run: async ({ arg }) => {
          const location = projectLocation(useProject.getState().project?.root);
          if (!location) return;
          const key = "db-workspace:" + location;
          const current = projectRequest();
          await editorService().openInput({ kind: "db-workspace", key }, { focus: true });
          if (arg === "configure" && current()) useDatabase.setState({ workspaceSettingsRequest: key });
        },
      },
      {
        id: "db.newDataSource",
        title: "New Data Source…",
        category: "Tools",
        icon: "plus",
        keywords: ["database", "connection", "postgres", "mysql", "sqlite"],
        when: "projectOpen",
        run: async () => {
          const current = projectRequest();
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          openSourceDialog(null);
        },
      },
      {
        id: "db.openConsole",
        title: "Query Console",
        category: "Tools",
        icon: "file-sql",
        keywords: ["database", "sql console"],
        when: "projectOpen",
        run: async ({ arg }) => {
          const current = projectRequest();
          const s = useDatabase.getState();
          if (!s.loaded) await loadSources();
          if (!current()) return;
          const { sources, selectedSource } = useDatabase.getState();
          // A tree node (New ▸ Query Console) opens its data source's console.
          const node = arg && typeof arg === "object" && "kind" in arg ? nodeTarget(arg as DbNode) : null;
          const id = node ?? selectedSource ?? (sources.length === 1 ? sources[0]!.id : null);
          if (id) await openConsole(id, consoleStartSchema(arg, id));
          else toolWindowService().show(DB_TOOL_WINDOW, true);
        },
      },
      {
        id: "db.newConsole",
        title: "New Query Console",
        category: "Tools",
        icon: "db-console",
        keywords: ["database", "sql console"],
        when: "projectOpen",
        run: async ({ arg }) => {
          const current = projectRequest();
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          const { sources, selectedSource } = useDatabase.getState();
          const node = arg && typeof arg === "object" && "kind" in arg ? nodeTarget(arg as DbNode) : null;
          const id = node ?? selectedSource ?? (sources.length === 1 ? sources[0]!.id : null);
          if (id) await newConsole(id, consoleStartSchema(arg, id));
          else toolWindowService().show(DB_TOOL_WINDOW, true);
        },
      },
      {
        id: "db.execute",
        title: "Execute SQL Statement",
        category: "Tools",
        icon: "run",
        when: `editorTextFocus && editorLangId == ${SQL_LANGUAGE}`,
        run: async () => {
          const current = projectRequest();
          const e = activeEditor();
          if (!e || e.ctx.language !== SQL_LANGUAGE) return;
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          if (!consoleSource(e.ctx.path) && !useDatabase.getState().sources.length) {
            openSourceDialog(null);
            return;
          }
          await (await import("./console")).executeInView(e.view, e.ctx.path);
        },
      },
      {
        id: "db.toggleInEditorResults",
        title: "In-Editor Results",
        description: "Show query results in the editor, under the statements that produced them",
        category: "Tools",
        icon: "db-in-editor-results",
        keywords: ["inline", "results", "console", "grid"],
        toggled: () => inEditorResults(),
        run: () => setInEditorResults(!inEditorResults()),
      },
      {
        id: "db.toggleAlternateRowColors",
        title: "Alternate Row Colors",
        description: "Shade every second row of data grids",
        category: "Tools",
        keywords: ["striped", "zebra", "rows", "grid"],
        toggled: () => alternateRowColors(),
        run: () => setAlternateRowColors(!alternateRowColors()),
      },
      ...TABLE_COLOR_MAPPINGS.map(({ mapping, action, title, description }) => ({
        id: action,
        title,
        description,
        category: "Tools",
        keywords: ["heatmap", "color", "numbers", "grid"],
        toggled: () => tableColorMapping() === mapping,
        run: () => setTableColorMapping(mapping),
      })),
      // The range and the boolean switch apply to a mapping: while it is Off they are disabled and
      // unchecked, as IDEA's are before a mode is picked.
      ...TABLE_COLOR_MAPPING_SCOPES.map(({ scope, action, title, description }) => ({
        id: action,
        title,
        description,
        category: "Tools",
        keywords: ["heatmap", "color", "range", "grid"],
        enabled: () => tableColorMapping() !== "off",
        toggled: () => tableColorMapping() !== "off" && tableColorMappingScope() === scope,
        run: () => setTableColorMappingScope(scope),
      })),
      {
        id: "db.toggleColorBooleanColumns",
        title: "Color Boolean Columns",
        description: "Table Color Mapping also shades the true and false cells of boolean columns",
        category: "Tools",
        keywords: ["heatmap", "color", "boolean", "true", "false", "grid"],
        enabled: () => tableColorMapping() !== "off",
        toggled: () => tableColorMapping() !== "off" && colorBooleanColumns(),
        run: () => setColorBooleanColumns(!colorBooleanColumns()),
      },
      ...COLUMN_SKIPS.map((skip) => ({
        id: skip.action,
        title: skip.label,
        description: skip.description,
        category: "Tools",
        keywords: ["extractor", "insert", "update", "copy", "export", "grid"],
        toggled: () => skippedColumns().includes(skip.generation),
        run: () => toggleSkippedColumns(skip),
      })),
      {
        id: "db.executeScript",
        title: "Execute SQL Script",
        category: "Tools",
        icon: "gutter-run-all",
        keywords: ["run all", "whole file", "statements"],
        when: `editorTextFocus && editorLangId == ${SQL_LANGUAGE}`,
        run: async () => {
          const current = projectRequest();
          const e = activeEditor();
          if (!e || e.ctx.language !== SQL_LANGUAGE) return;
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          if (!consoleSource(e.ctx.path) && !useDatabase.getState().sources.length) {
            openSourceDialog(null);
            return;
          }
          await (await import("./console")).executeScriptInView(e.view, e.ctx.path);
        },
      },
      {
        id: "db.goToColumn",
        title: "Go to Column",
        category: "Tools",
        keywords: ["table editor", "file structure", "columns"],
        when: "dbTableEditorFocus",
        keyWhen: "dbTableEditorFocus",
        run: () => activeTableEditor()?.showColumns(),
      },
      {
        id: "db.editFilterCriteria",
        title: "Edit Filter Criteria",
        category: "Tools",
        keywords: ["table editor", "where", "filter", "data editor"],
        when: "dbTableEditorFocus",
        enabled: ({ ctx }) => !!focusedTableEditor(ctx)?.editFilter,
        run: () => activeTableEditor()?.editFilter?.("where"),
      },
      {
        id: "db.editOrdering",
        title: "Edit Ordering",
        category: "Tools",
        keywords: ["table editor", "order by", "sort", "data editor"],
        when: "dbTableEditorFocus",
        enabled: ({ ctx }) => !!focusedTableEditor(ctx)?.editFilter,
        run: () => activeTableEditor()?.editFilter?.("order"),
      },
      {
        id: "db.submitChanges",
        title: "Submit",
        category: "Tools",
        keywords: ["table editor", "apply changes", "commit"],
        when: "dbTableEditorFocus && dbTableEditorChanges",
        run: () => activeTableEditor()?.submit(),
      },
      {
        id: "db.revertChanges",
        title: "Revert",
        category: "Tools",
        keywords: ["table editor", "discard changes", "undo"],
        when: "dbTableEditorFocus && dbTableEditorChanges",
        run: () => activeTableEditor()?.revert(),
      },
      {
        id: "db.previewChanges",
        title: "Preview Pending Changes",
        category: "Tools",
        icon: "db-preview-changes",
        keywords: ["table editor", "sql", "dml", "statements", "submit"],
        when: "dbTableEditorFocus && dbTableEditorChanges",
        run: () => activeTableEditor()?.preview(),
      },
      ...TABLE_COMMANDS.map(([command, id, title, keywords]) => ({
        id,
        title,
        category: "Tools",
        keywords: ["table editor", "data editor", ...keywords],
        keyWhen: "dbTableEditorFocus",
        enabled: (c: ActionContext) => {
          const { rows, editor } = tableTarget(c);
          const handler = (editor ?? focusedTableEditor(c.ctx))?.commands?.[command];
          return !!handler && handler.enabled(rows);
        },
        run: (c: ActionContext) => {
          const { rows, editor } = tableTarget(c);
          const handler = (editor ?? activeTableEditor())?.commands?.[command];
          if (handler?.enabled(rows)) handler.run(rows);
        },
      })),
      {
        id: "db.cancelRunningStatements",
        title: "Cancel Running Statements",
        category: "Tools",
        icon: "stop",
        keywords: ["query console", "table editor", "stop", "abort", "query"],
        // Shares its shortcut with Stop, which keeps it everywhere else and while nothing runs here.
        keyWhen: "editorAreaFocus",
        enabled: ({ arg }) => !!runningStatements(arg),
        run: ({ arg }) => runningStatements(arg)?.(),
      },
      {
        id: "db.explainPlan",
        title: "Explain Plan",
        category: "Tools",
        icon: "db-plan",
        keywords: ["query plan", "explain", "sql"],
        when: `editorTextFocus && editorLangId == ${SQL_LANGUAGE}`,
        enabled: () => supportsExplain(sourceById(consoleSource(activeEditor()?.ctx.path ?? ""))),
        run: async () => {
          const current = projectRequest();
          const e = activeEditor();
          if (!e || e.ctx.language !== SQL_LANGUAGE) return;
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          await (await import("./console")).explainInView(e.view, e.ctx.path);
        },
      },
      {
        id: "db.queryHistory",
        title: "Browse Query History",
        category: "Tools",
        icon: "history",
        keywords: ["database", "sql", "history"],
        when: "projectOpen",
        run: async () => {
          const current = projectRequest();
          if (!useDatabase.getState().loaded) await loadSources();
          if (!current()) return;
          const e = activeEditor();
          const path = e?.ctx.language === SQL_LANGUAGE ? e.ctx.path : null;
          const s = useDatabase.getState();
          const id =
            (path && consoleSource(path)) ?? s.selectedSource ?? (s.sources.length === 1 ? s.sources[0]!.id : null);
          openHistory(path, id ?? null);
        },
      },
    ]),
  ];
  provideDatabaseService({
    searchIndex: databaseSearchIndex,
    openConsole,
    openConsoleWith,
    openTableData,
    parseJetBrainsDataSources: parseJetbrainsDataSources,
  });
  return () => {
    disposed = true;
    provideDatabaseService(undefined);
    consolesRootGeneration++;
    unregisterConsolesRoot();
    disposers.reverse().forEach((d) => d());
  };
}
