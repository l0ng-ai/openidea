/**
 * Database tools state: data sources, connection status, the introspection
 * cache of the tree, query consoles (file → data source) and their results.
 */
import { readDesktopText } from "@/platform/desktopFiles";
import { executeActionQuietly } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { hasMachineRoute } from "@/platform/tauriCore";
import { commandSession, hostSupports } from "@/platform/hostCommands";
import { Channel } from "@tauri-apps/api/core";
import { Text } from "@codemirror/state";
import { create } from "zustand";
import {
  IpcError,
  call,
  commands,
  emitLocalIdeEvent,
  isCancelled,
  nextRequestId,
  type CsvFormat_Serialize as CsvFormat,
  type DataSource,
  type DatabaseSettings,
  type DbCatalogSchema,
  type DbColumnGeneration,
  type DbCompletion,
  type DbDatabases,
  type DbDriver,
  type DbIntrospection_Deserialize,
  type ExecutionEvent,
  type DbObjectKind,
  type DbPlanNode,
  type DbSchemaObjects,
  type DbServerObjects,
  type DbSkippedSource,
  type DbSourceFolder,
  type DbQueryResult,
  type DbStatementOutcome,
  type DbTableDetails,
  type DbTableElements,
  type DbTableInfo,
  type DbTableKind,
  type DbTableSize,
  type DbVisibilityChange,
  type DbTableGrant,
  type RequestId,
  type SqlStatement,
} from "@/platform/ipc";
import { activeEditor, editorsFor, offsetsToRange } from "@/editor/api";
import { currentRange, followEdits, resultAt, type ResultRange } from "@/editor/resultPositions";
import {
  editorService,
  maybeEditorService,
  notifications,
  toolWindowService,
  type FileDecoration,
} from "@/workbench/contributions";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  COLOR_MAPPINGS,
  COLOR_MAPPING_SCOPES,
  DEFAULT_COLOR_BOOLEAN_COLUMNS,
  DEFAULT_COLOR_MAPPING,
  DEFAULT_COLOR_MAPPING_SCOPE,
  type ColorMapping,
  type ColorMappingScope,
} from "@/platform/tableColorMapping";
import { ask, confirm } from "@/workbench/messages";
import {
  activeSchema,
  collapseTarget,
  colorVar,
  connectRemedy,
  databaseKey,
  schemaNodeKey,
  treeIdentifier,
  effectiveSsh,
  idleTargets,
  newSourceId,
  passesObjectFilter,
  sourceIcon,
  supportsExplain,
  splitTarget,
  targetOf,
} from "./model";
import {
  isTable,
  nodeTarget,
  objectOf,
  OBJECT_KINDS,
  TABLE_KIND_SQL,
  tableFolder,
  tableOf,
  type DbNode,
  type ObjectKind,
} from "./nodes";
import { partitionAncestors } from "./partitions";
import { MANAGED_CONSOLE_PATH, SQL_LANGUAGE } from "./sqlLanguage";
import { TABLE_KIND, type TableRef } from "./tableInput";
import type { DiagramData } from "./erDiagram";
import type { ExportData, ExportFormat } from "./export";
import { canDrop, runsSql, type DbObjectRef } from "./objects";
import type { SqlCatalog } from "./sql/complete";
import { nameMatcher, sqlDriverOf, type SqlDriver } from "./sql/dialect";
import { lex, type Token } from "./sql/lexer";
import { bindParams, findParams, unbindRange } from "./sql/params";
import { unsafeStatement, type UnsafeStatement } from "./sql/unsafe";
import { isReadOnlyQuery } from "./sql/readOnly";
import { ALL_ROWS, ALL_ROWS_CHUNK, pageFetch, supportsAllRows } from "./resultView";
import type { TableSnapshot } from "./schemaCompare";
import { resolutionScopeOf, resolutionScopesOf, type SqlResolutionScope } from "./resolutionScopes";
import { databaseRequest, invalidateDatabaseRequests, projectRequest } from "./requests";
import { tx } from "@/platform/i18n";
import { vendorOf } from "./vendors";
import { rememberRecentVendor } from "./recentVendors";
import { revealDatabaseResults } from "./outputDestination";
export { RESULTS_VIEW } from "./outputDestination";

export const DB_TOOL_WINDOW = "database";
const BINDINGS_KEY = "openidea.database.consoles";
const CONSOLE_SCHEMAS_KEY = "openidea.database.consoleSchemas";
const VIEW_OPTIONS_KEY = "openidea.database.viewOptions";
/** The Database tree's view options (IntelliJ's View Options) with their defaults. */
const VIEW_OPTIONS = {
  groupNamespaces: false,
  groupServerObjects: true,
  groupSchemaObjects: true,
  groupObjectElements: true,
  groupByPrefix: false,
  separateProceduresAndFunctions: false,
  elementsUnderSchema: false,
  naturalOrder: true,
  sortSources: true,
  showAllNamespaces: false,
  showEmptyGroups: false,
  showSingleLevels: true,
  showGenerated: true,
  showVirtualObjects: true,
  showQueryFiles: true,
  showTableComments: true,
  showTableSizes: false,
  commentsInsteadOfDetails: false,
  showRefreshTime: false,
  boldSources: false,
};
export type DbViewOption = keyof typeof VIEW_OPTIONS;
interface ViewOptions extends Record<DbViewOption, boolean> {
  /** *Filter*: the kinds of schema objects that are not listed. */
  hiddenKinds: readonly ObjectKind[];
}
const MAX_TABS = 12;
const RESULT_DELIVERY_TIMEOUT_MS = 15_000;
/**
 * The longest cell text (UTF-16 units) a page of a result carries. A cut cell shows a marker
 * and its whole value is read when it is expanded, copied, exported or edited.
 */
export const CELL_LIMIT = 8192;

export interface ResultTab {
  id: number;
  /** `Result N`, `Result N-2`… (N numbers a console execution, like IDEA). */
  title: string;
  /** Console file the statement came from. */
  path: string;
  /** The statement's first line in that file, followed through edits: the one item of a list, as `followEdits` takes it. */
  statementAt?: readonly ResultRange[];
  sourceId: string;
  /** Schema used for these rows; retained across edits, paging and refresh. */
  schema?: string;
  /** Names that can resolve differently on the connection used for edits. */
  sessionTables?: "unqualified" | "all";
  outcome: DbStatementOutcome;
  /** The Query Plan tab: the plan of `outcome.statement` (which was explained, not run). */
  plan?: DbPlanNode[];
  /** Being re-run. */
  busy?: boolean;
  /** Zero-based page of the result shown in `outcome` (IDEA's paging re-runs the query). */
  page?: number;
  pageSize?: number;
  /** Rows of the whole query, once counted. */
  total?: number | null;
  /** Kept when the console runs again (Pin Tab); results otherwise replace the console's last ones. */
  pinned?: boolean;
  /** Shown in the editor under its statement (In-Editor Results), not as a result tab. */
  inline?: boolean;
}

/** Database › In-Editor Results: result sets show under their statements instead of in result tabs. */
export function inEditorResults(settings: unknown = useProject.getState().settings): boolean {
  return (settings as { database?: { inEditorResults?: unknown } } | null)?.database?.inEditorResults === true;
}

export async function setInEditorResults(on: boolean): Promise<void> {
  const settings = await call(commands.settingsSet("global", "database.inEditorResults", JSON.stringify(on)));
  useProject.setState({ settings });
}

/** Database › Alternate row colors: data grids shade every second row. */
export function alternateRowColors(settings: unknown = useProject.getState().settings): boolean {
  return (settings as { database?: { alternateRowColors?: unknown } } | null)?.database?.alternateRowColors === true;
}

export async function setAlternateRowColors(on: boolean): Promise<void> {
  const settings = await call(commands.settingsSet("global", "database.alternateRowColors", JSON.stringify(on)));
  useProject.setState({ settings });
}

/**
 * Writes one data grid setting, the global `database.<key>`, and shows it at once. The key and its value
 * are checked against the `DatabaseSettings` the bindings generate from `ide-core`.
 */
async function writeDatabaseSetting<K extends keyof DatabaseSettings>(
  key: K,
  value: NonNullable<DatabaseSettings[K]>,
): Promise<void> {
  const settings = await call(commands.settingsSet("global", `database.${key}`, JSON.stringify(value)));
  useProject.setState({ settings });
}

/**
 * The modes of Table Color Mapping, in menu order (IDEA's Off / Sequential / Diverging). `label` is the
 * menu row under the Table Color Mapping header, `title` the action's name on its own (Find Action).
 */
export const TABLE_COLOR_MAPPINGS = [
  {
    mapping: "off",
    action: "db.tableColorMappingOff",
    label: "Off",
    title: "Table Color Mapping: Off",
    description: "Do not shade the cells of data grids by value",
  },
  {
    mapping: "sequential",
    action: "db.tableColorMappingSequential",
    label: "Sequential",
    title: "Table Color Mapping: Sequential",
    description: "Shade numeric cells of data grids in one color, strongest at the lowest value",
  },
  {
    mapping: "diverging",
    action: "db.tableColorMappingDiverging",
    label: "Diverging",
    title: "Table Color Mapping: Diverging",
    description: "Shade numeric cells of data grids in two colors, towards the lowest and the highest value",
  },
] as const satisfies readonly { mapping: ColorMapping; [text: string]: string }[];

/** The ranges of Table Color Mapping, in menu order (IDEA's Options). */
export const TABLE_COLOR_MAPPING_SCOPES = [
  {
    scope: "column",
    action: "db.tableColorMappingEachColumn",
    label: "Each Column Independently",
    title: "Table Color Mapping: Each Column Independently",
    description: "Place each value in the range of its own column",
  },
  {
    scope: "table",
    action: "db.tableColorMappingWholeTable",
    label: "Whole Table",
    title: "Table Color Mapping: Whole Table",
    description: "Place each value in the range of all numeric columns",
  },
] as const satisfies readonly { scope: ColorMappingScope; [text: string]: string }[];

type TableColoringRead = {
  database?: { tableColorMapping?: unknown; tableColorMappingScope?: unknown; colorBooleanColumns?: unknown };
} | null;

/** Table Coloring Options › Table Color Mapping: how data grids shade cells by value. Off until a mode is picked, as in IDEA. */
export function tableColorMapping(settings: unknown = useProject.getState().settings): ColorMapping {
  const stored = (settings as TableColoringRead)?.database?.tableColorMapping;
  return COLOR_MAPPINGS.find((mapping) => mapping === stored) ?? DEFAULT_COLOR_MAPPING;
}

export async function setTableColorMapping(mapping: ColorMapping): Promise<void> {
  await writeDatabaseSetting("tableColorMapping", mapping);
}

/** Table Coloring Options › Options: the range a value is placed in. The whole table unless set, as in IDEA. */
export function tableColorMappingScope(settings: unknown = useProject.getState().settings): ColorMappingScope {
  const stored = (settings as TableColoringRead)?.database?.tableColorMappingScope;
  return COLOR_MAPPING_SCOPES.find((scope) => scope === stored) ?? DEFAULT_COLOR_MAPPING_SCOPE;
}

export async function setTableColorMappingScope(scope: ColorMappingScope): Promise<void> {
  await writeDatabaseSetting("tableColorMappingScope", scope);
}

/** Table Coloring Options › Color Boolean Columns: a mapping also shades boolean cells. On unless switched off, as in IDEA. */
export function colorBooleanColumns(settings: unknown = useProject.getState().settings): boolean {
  const stored = (settings as TableColoringRead)?.database?.colorBooleanColumns;
  return typeof stored === "boolean" ? stored : DEFAULT_COLOR_BOOLEAN_COLUMNS;
}

export async function setColorBooleanColumns(on: boolean): Promise<void> {
  await writeDatabaseSetting("colorBooleanColumns", on);
}

/**
 * The two switches of IDEA's SQL extractors, in menu order: which columns an INSERT and the SET of an
 * UPDATE leave out. `initial` is IDEA's default, which `ide-core`'s `DatabaseSettings` holds too.
 */
export const COLUMN_SKIPS = [
  {
    generation: "computed",
    setting: "skipComputedColumns",
    action: "db.toggleSkipComputedColumns",
    label: "Skip Computed Columns",
    description: "SQL Inserts and SQL Updates leave out the columns the database computes",
    initial: true,
  },
  {
    generation: "generated",
    setting: "skipGeneratedColumns",
    action: "db.toggleSkipGeneratedColumns",
    label: "Skip Generated Columns",
    description: "SQL Inserts and SQL Updates leave out identity and auto-increment columns",
    initial: false,
  },
] as const satisfies ReadonlyArray<{
  generation: DbColumnGeneration;
  setting: keyof DatabaseSettings;
  action: string;
  label: string;
  description: string;
  initial: boolean;
}>;

/** The columns the switches leave out, by how the database fills them. */
export function skippedColumns(settings: unknown = useProject.getState().settings): DbColumnGeneration[] {
  const stored = (settings as { database?: Record<string, unknown> } | null)?.database;
  return COLUMN_SKIPS.flatMap(({ generation, setting, initial }) => {
    const on = stored?.[setting];
    return (typeof on === "boolean" ? on : initial) ? [generation] : [];
  });
}

export async function toggleSkippedColumns({ generation, setting }: (typeof COLUMN_SKIPS)[number]): Promise<void> {
  try {
    await writeDatabaseSetting(setting, !skippedColumns().includes(generation));
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot change the setting", body: message(e) });
  }
}

const NO_FORMATS: readonly CsvFormat[] = [];

/** The delimited formats of the user's own, in the order of the extractor lists. `exportFormats` has them all. */
export function csvFormats(settings: unknown = useProject.getState().settings): readonly CsvFormat[] {
  return (settings as { database?: { csvFormats?: CsvFormat[] } } | null)?.database?.csvFormats ?? NO_FORMATS;
}

export async function setCsvFormats(formats: CsvFormat[]): Promise<void> {
  await writeDatabaseSetting("csvFormats", formats);
}

/** One line of the consoles' Output log (IDEA's Database Console output). */
export interface OutputLine {
  id: number;
  time: number;
  kind: "info" | "statement" | "result" | "error";
  text: string;
  /** Prompt before a statement: the schema it ran in (`main>`). */
  prompt?: string;
  /** SQL console or file that emitted the line. */
  path?: string;
}

/** `activeResult` value of the Output tab. */
export const OUTPUT_TAB = 0;
const MAX_OUTPUT = 2000;

/** Load state of a tree level. */
export type Loaded<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; value: T };

/** A schema of a data source, as Compare Structure picks it: `schema` is empty until one is chosen. */
export interface SchemaSide {
  id: string;
  schema: string;
}

export type DialogState =
  /** Data source properties; `preset` seeds a new one (New › Data Source › PostgreSQL). */
  | { kind: "source"; source: DataSource | null; preset?: Partial<DataSource>; password?: string | null }
  /** Data Source from URL. */
  | { kind: "sourceUrl" }
  /** Rename a data source (`object` null) or a schema object of target `id`. */
  | { kind: "rename"; id: string; object: DbObjectRef | null }
  | { kind: "renameDatabase"; id: string; database: string }
  /** New or rename a user data source folder; `sources` joins them when creating. */
  | { kind: "sourceFolder"; folder: DbSourceFolder | null; sources?: string[] }
  /** Confirm Drop / Truncate, with a preview of the statement(s). */
  | { kind: "drop"; id: string; objects: DbObjectRef[] }
  | { kind: "truncate"; id: string; schema: string; table: string }
  /** New › Database of data source `id`; New › Schema in target `id`. */
  | { kind: "createDatabase"; id: string }
  | { kind: "createSchema"; id: string }
  /** Drop the selected databases of one data source. */
  | { kind: "dropDatabase"; id: string; databases: string[] }
  /** Modify Table (`table` null: New › Table); `focusColumn` selects a column, `addColumn` starts a new one. */
  | { kind: "modifyTable"; id: string; schema: string; table: string | null; focusColumn?: string; addColumn?: boolean }
  /** New › Virtual Foreign Key of a table; `column` is the one it was opened on. */
  | { kind: "virtualKey"; id: string; schema: string; table: string; column?: string }
  /** Quick Documentation of a tree node, shown at `anchor` (client coordinates). */
  | { kind: "quickDoc"; node: DbNode; anchor: { x: number; y: number } }
  | { kind: "password"; source: DataSource; resolve: (ok: boolean) => void }
  /** SSH password or key passphrase (`prompt` is the backend's reason). */
  | { kind: "sshSecret"; source: DataSource; prompt: string; resolve: (ok: boolean) => void }
  /** Values of query parameters (`null`: cancelled). */
  | { kind: "params"; names: string[]; resolve: (values: Record<string, string> | null) => void }
  /** Export Data of a result or table page; `source` names it (`main.customers`). */
  | { kind: "export"; data: ExportData; source: string; format?: ExportFormat }
  /** Configure CSV Formats: the delimited formats of the user's own. */
  | { kind: "csvFormats" }
  | { kind: "ddlPreview"; text: string }
  /** Preview Pending Changes: the statements Submit would run. */
  | { kind: "pendingChanges"; statements: string[] }
  /** Browse Query History of target `id`; Paste goes to console `path`. */
  | { kind: "history"; id: string; path: string | null }
  /** Import Data from File into a table. */
  | { kind: "import"; id: string; schema: string; table: string }
  /** Compare Structure: the schemas it starts with, from the rows the action was invoked on. */
  | { kind: "compareSchemas"; source: SchemaSide | null; target: SchemaSide | null }
  /** Export with 'pg_dump' of a database, schema or table. */
  | { kind: "dump"; target: string; database: string; schemas?: string; tables?: string; serverVersion: number | null }
  /** Restore with 'pg_restore' / 'psql' into a database. */
  | { kind: "restore"; target: string; database: string; serverVersion: number | null }
  /** Export with 'mysqldump' of a data source, database or table. */
  | { kind: "mysqlDump"; target: string; database: string; tables?: string }
  /** Restore with 'mysql' into a database. */
  | { kind: "mysqlRestore"; target: string; database: string }
  /** Diagrams › Show Diagram Popup. */
  | { kind: "diagram"; data: DiagramData };

/** The schemas and tables of a data source's databases, as far as introspection has read them. */
export interface SourceCatalog {
  status: "running" | "done" | "cancelled";
  done: number;
  total: number;
  /** When the oldest of the databases was read (ms since the epoch; absent: nothing read yet). */
  readAt?: number;
  /** Database → its schemas with their tables and views. */
  databases: Record<string, DbCatalogSchema[]>;
}

export interface ConsoleExecution {
  startedAt: number;
  statements: number;
  active: { index: number; startedAt: number } | null;
  /** The first line of each statement, followed through edits made while they run. */
  statementsAt?: readonly ResultRange[];
}

export type StatementProgress = Extract<ExecutionEvent, { type: "started" | "completed" }>;

interface DatabaseState extends ViewOptions {
  sources: DataSource[];
  folders: DbSourceFolder[];
  loaded: boolean;
  foldersLoaded: boolean;
  /** Connected targets (see `splitTarget`). */
  connected: Set<string>;
  /** Connected targets whose TLS handshake failed (SSL mode Prefer goes on without it). */
  unencrypted: ReadonlySet<string>;
  /** Targets or whole sources deactivated until the next deliberate database operation. */
  pausedConsoleMetadata: ReadonlySet<string>;
  /** Data source id → databases of its server (PostgreSQL). */
  databases: Record<string, Loaded<DbDatabases>>;
  /** Data source id → what its introspection has read (Snowflake; see `introspection.ts`). */
  catalogs: Record<string, SourceCatalog>;
  /** Target → schemas. */
  schemas: Record<string, Loaded<string[]>>;
  /** `${id}\u0000${schema}` → tables. */
  tables: Record<string, Loaded<DbTableInfo[]>>;
  tableSizes: Record<string, Loaded<ReadonlyMap<string, DbTableSize>>>;
  /** `${id}\u0000${schema}` → the keys, indexes and so on of all its tables. */
  elements: Record<string, Loaded<DbTableElements[]>>;
  /** Target → the objects that belong to no schema. */
  serverObjects: Record<string, Loaded<DbServerObjects>>;
  /** `${id}\u0000${schema}\u0000${table}` → columns / indexes. */
  details: Record<string, Loaded<DbTableDetails>>;
  /** `${id}\u0000${schema}\u0000${table}` (+catalog) → DDL text, prefetched so Go to DDL opens at once. */
  ddl: Record<string, string>;
  /** `${id}\u0000${schema}` → routines and sequences (loaded with the tables). */
  objects: Record<string, DbSchemaObjects>;
  /** Console / SQL file path → data source id. */
  consoles: Record<string, string>;
  /**
   * DDL file path → the table it was generated for, so the editor's Reload can regenerate it.
   * The path itself is lossy (`openDdl` replaces characters outside `[\w.-]`), so the table is
   * recorded rather than parsed back out of the name.
   */
  ddlFiles: Record<string, { id: string; schema: string; table: string; catalog?: string }>;
  /** Console path → its active schema (unqualified names resolve there; see `consoleSchema`). */
  consoleSchemas: Record<string, string>;
  completion: Record<string, DbCompletion>;
  results: ResultTab[];
  /** Results shown in the editor under their statements (In-Editor Results), oldest first. */
  inline: ResultTab[];
  /** Result tab id, or `OUTPUT_TAB`. */
  activeResult: number | null;
  activeClientResults: Record<string, number>;
  output: OutputLine[];
  /** Console path → running request. */
  running: Record<string, RequestId>;
  /** Console path → what its running request submitted, and since when (ms since the epoch). */
  executions: Record<string, ConsoleExecution>;
  maxRows: number;
  dialog: DialogState | null;
  /** Target of the tree's lead node. */
  selectedSource: string | null;
  /** The tree's lead node: what the tree actions act on. */
  selectedNode: DbNode | null;
  /** Every selected node of the tree, the lead's included (Show Diagram). */
  selectedNodes: DbNode[];
  /** The toolbar's New popup is open. */
  newMenuOpen: boolean;
  /** The toolbar's View Options popup is open. */
  viewMenuOpen: boolean;
  workspaceSettingsRequest: string | null;
  /** Expanded nodes of the Database tree. */
  treeExpanded: Set<string>;
  /** A tree node to select and scroll to (Go to Declaration from a console). */
  treeReveal: { path: string[]; seq: number } | null;
  /** Last value entered per query parameter name. */
  paramValues: Record<string, string>;
  /** Data sources in manual-commit mode. */
  manualCommit: Set<string>;
  /** Manual-commit data sources with statements not yet committed. */
  pendingTx: Set<string>;
  consoleModes: Map<string, boolean>;
  consolePendingTx: Set<string>;
}

function readBindings(): Record<string, string> {
  try {
    const raw = localStorage.getItem(BINDINGS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function readConsoleSchemas(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CONSOLE_SCHEMAS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function consoleTargetFromPath(path: string, sources: readonly DataSource[]): string | null {
  const folder = MANAGED_CONSOLE_PATH.exec(path)?.[1];
  if (!folder) return null;
  const source = sources.find((candidate) => {
    const id = candidate.id ?? "";
    return !!id && (folder === id || folder.startsWith(`${id}.`));
  });
  if (!source?.id) return null;
  const database = folder === source.id ? null : folder.slice(source.id.length + 1);
  return database ? `${source.id}:${database}` : source.id;
}

/** The view options in `value`; one it lacks, as in a value an older version stored, has its default. */
function viewOptionsFrom(value: Partial<Record<keyof ViewOptions, unknown>>): ViewOptions {
  const { hiddenKinds } = value;
  const options: ViewOptions = {
    ...VIEW_OPTIONS,
    hiddenKinds: Array.isArray(hiddenKinds) ? OBJECT_KINDS.filter((kind) => hiddenKinds.includes(kind)) : [],
  };
  for (const option of Object.keys(VIEW_OPTIONS) as DbViewOption[]) {
    const stored = value[option];
    if (typeof stored === "boolean") options[option] = stored;
  }
  return options;
}

function readViewOptions(): ViewOptions {
  try {
    const raw = localStorage.getItem(VIEW_OPTIONS_KEY);
    return viewOptionsFrom(raw ? (JSON.parse(raw) as Partial<Record<keyof ViewOptions, unknown>>) : {});
  } catch {
    return viewOptionsFrom({});
  }
}

const initialViewOptions = readViewOptions();

export const useDatabase = create<DatabaseState>(() => ({
  sources: [],
  folders: [],
  loaded: false,
  foldersLoaded: false,
  connected: new Set(),
  unencrypted: new Set(),
  pausedConsoleMetadata: new Set(),
  databases: {},
  catalogs: {},
  schemas: {},
  tables: {},
  tableSizes: {},
  elements: {},
  serverObjects: {},
  details: {},
  ddl: {},
  objects: {},
  consoles: readBindings(),
  ddlFiles: {},
  consoleSchemas: readConsoleSchemas(),
  ...initialViewOptions,
  completion: {},
  results: [],
  inline: [],
  activeResult: null,
  activeClientResults: {},
  output: [],
  running: {},
  executions: {},
  maxRows: 500,
  dialog: null,
  selectedSource: null,
  selectedNode: null,
  selectedNodes: [],
  newMenuOpen: false,
  viewMenuOpen: false,
  workspaceSettingsRequest: null,
  treeExpanded: new Set(),
  treeReveal: null,
  paramValues: {},
  manualCommit: new Set(),
  pendingTx: new Set(),
  consoleModes: new Map(),
  consolePendingTx: new Set(),
}));

/**
 * A result's later pages continue a cursor the backend keeps open on the server; it closes when
 * no result tab shows the statement any more (the backend also closes idle ones).
 */
const resultKey = (tab: ResultTab) =>
  JSON.stringify([
    tab.sourceId,
    tab.outcome.statement.text,
    tab.schema ?? consoleSchema(tab.path),
    sourceById(tab.sourceId)?.driver === "postgres" ? tab.path : null,
  ]);
useDatabase.subscribe((state, previous) => {
  if (state.results === previous.results && state.inline === previous.inline) return;
  const shown = [...state.results, ...state.inline];
  const keys = new Set(shown.map(resultKey));
  for (const tab of [...previous.results, ...previous.inline]) {
    if (tab.plan || keys.has(resultKey(tab))) continue;
    const schema = tab.schema ?? consoleSchema(tab.path);
    const console = sourceById(tab.sourceId)?.driver === "postgres" ? tab.path : null;
    void call(commands.dbReleaseResult(tab.sourceId, tab.outcome.statement.text, schema || null, console, null)).catch(
      () => {},
    );
  }
});

export function toggleViewOption(option: DbViewOption) {
  setViewOptions({ [option]: !useDatabase.getState()[option] });
}

export function setViewOptions(options: Partial<ViewOptions>) {
  useDatabase.setState(options);
  try {
    // Another window can have changed other options since this one read them.
    localStorage.setItem(VIEW_OPTIONS_KEY, JSON.stringify({ ...readViewOptions(), ...options }));
  } catch {
    // Per-viewer convenience only.
  }
}

const catalogKey = (key: string, catalog?: string) => (catalog === undefined ? key : `${key}\u0000${catalog}`);
export const schemasKey = catalogKey;
export const tablesKey = (id: string, schema: string, catalog?: string) => catalogKey(`${id}\u0000${schema}`, catalog);
export const detailsKey = (id: string, schema: string, table: string, catalog?: string) =>
  catalogKey(`${id}\u0000${schema}\u0000${table}`, catalog);

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The data source of a target (`<id>` or `<id>:<database>`). */
export function sourceById(id: string | null | undefined): DataSource | undefined {
  if (!id) return undefined;
  const sourceId = splitTarget(id).id;
  return useDatabase.getState().sources.find((s) => s.id === sourceId);
}

/** `name` or `name: database` for messages and pickers. */
export function targetLabel(target: string): string {
  const name = sourceById(target)?.name ?? target;
  const db = splitTarget(target).database;
  return db ? `${name}: ${db}` : name;
}

/** Targets of data source `id` that are connected. */
export function connectedTargets(id: string): string[] {
  return [...useDatabase.getState().connected].filter((t) => splitTarget(t).id === id);
}

export function allowsPassiveConsoleMetadata(
  id: string,
  paused = useDatabase.getState().pausedConsoleMetadata,
): boolean {
  return !paused.has(id) && !paused.has(splitTarget(id).id);
}

function pauseConsoleMetadata(id: string, pause: boolean) {
  useDatabase.setState((s) => {
    if (s.pausedConsoleMetadata.has(id) === pause) return s;
    const pausedConsoleMetadata = new Set(s.pausedConsoleMetadata);
    if (pause) pausedConsoleMetadata.add(id);
    else pausedConsoleMetadata.delete(id);
    return { pausedConsoleMetadata };
  });
}

let sourcesRequest = 0;
const connectionIntents = new Map<string, object>();
const sourceConnectionIntents = new Map<string, object>();
const sourceMutations = new Map<string, object>();

function sourceMutation(id: string): () => boolean {
  const project = projectRequest();
  const intent = {};
  sourceMutations.set(id, intent);
  return () => project() && sourceMutations.get(id) === intent;
}

/** The cached names come from the server: neither visibility rules nor virtual foreign keys change them. */
function sourceMetadataKey(source: DataSource | undefined): string | undefined {
  if (!source) return undefined;
  const { introspection, virtualForeignKeys: _, ...connection } = source;
  const metadata: DbIntrospection_Deserialize = {
    ...introspection,
    showSystem: !!introspection?.showSystem,
    showTemplates: !!introspection?.showTemplates,
  };
  delete metadata.allDatabases;
  delete metadata.databases;
  delete metadata.allSchemas;
  delete metadata.schemas;
  delete metadata.schemasByDatabase;
  delete metadata.objectFilter;
  return JSON.stringify([connection, metadata]);
}

function completionScopeKey(source: DataSource): string | undefined {
  if (source.driver !== "jdbc" && source.driver !== "mysql") return undefined;
  const rules = source.introspection;
  const patterns = (names?: string[]) => [...new Set(names?.map((name) => name.trim()).filter(Boolean))].sort();
  return JSON.stringify([
    rules?.allSchemas === false ? patterns(rules.schemas) : null,
    source.driver === "mysql" && rules?.allDatabases === false ? patterns(rules.databases) : null,
  ]);
}

let reportedSkipped = "";

/** Says which data sources a newer version wrote, once until they change. */
async function reportSkippedSources(current: () => boolean): Promise<void> {
  if (!hostSupports("db_skipped_sources")) return;
  let skipped: DbSkippedSource[];
  try {
    skipped = await call(commands.dbSkippedSources());
  } catch {
    return; // The sources this version can read are listed all the same.
  }
  if (!current()) return;
  const names = skipped.map((s) => `${s.name || s.id} (${s.driver})`).join(", ");
  const report = names && `${useProject.getState().project?.root}\n${names}`;
  if (report === reportedSkipped) return;
  reportedSkipped = report;
  if (!names) return;
  notifications().notify({
    level: "warning",
    title: "Some data sources were skipped",
    body: tx`This version of OpenIDEA has no driver for ${names}. The entries stay in the data source file: update OpenIDEA to use them.`,
    key: "db-sources-skipped",
  });
}

export async function loadSources(): Promise<void> {
  // Closing the project resets `loaded` while its SQL consoles are still mounted.
  if (!useProject.getState().project) return;
  const request = ++sourcesRequest;
  const current = projectRequest();
  const intents = new Map(connectionIntents);
  const sourceIntents = new Map(sourceConnectionIntents);
  try {
    const [sources, connected] = await Promise.all([call(commands.dbSources()), call(commands.dbConnected())]);
    if (request !== sourcesRequest || !current()) return;
    const staleCompletionSources = new Set<string>();
    for (const old of useDatabase.getState().sources) {
      const next = sources.find((s) => s.id === old.id);
      const id = old.id ?? "";
      if (sourceMetadataKey(old) !== sourceMetadataKey(next)) forget(id);
      else if (next && completionScopeKey(old) !== completionScopeKey(next)) {
        staleCompletionSources.add(id);
      }
    }
    if (staleCompletionSources.size) {
      // JDBC and MySQL completion use the source's schema rules. Raw names and live sessions do not.
      for (const target of completionLoads.keys()) {
        if (staleCompletionSources.has(splitTarget(target).id)) completionLoads.delete(target);
      }
    }
    useDatabase.setState((s) => {
      const server = new Set(connected);
      const targets = new Set([...server, ...s.connected]);
      const live = [...targets].filter((target) => {
        const sourceId = splitTarget(target).id;
        if (!sources.some((source) => source.id === sourceId)) return false;
        const changed =
          intents.get(target) !== connectionIntents.get(target) ||
          sourceIntents.get(sourceId) !== sourceConnectionIntents.get(sourceId);
        return changed ? s.connected.has(target) : server.has(target);
      });
      const completion = staleCompletionSources.size
        ? Object.fromEntries(
            Object.entries(s.completion).filter(([target]) => !staleCompletionSources.has(splitTarget(target).id)),
          )
        : s.completion;
      return { sources, connected: new Set(live), completion, loaded: true };
    });
    if (useDatabase.getState().connected.size) void loadUnencrypted();
    void reportSkippedSources(current);
  } catch (e) {
    if (request !== sourcesRequest || !current()) return;
    useDatabase.setState({ loaded: true });
    notifications().notify({ level: "error", title: "Cannot read data sources", body: message(e), key: "db-sources" });
  }
}

export async function loadSourceFolders(): Promise<void> {
  if (!useProject.getState().project) return;
  const current = projectRequest();
  try {
    const folders = hostSupports("db_source_folders") ? await call(commands.dbSourceFolders()) : [];
    if (current()) useDatabase.setState({ folders, foldersLoaded: true });
  } catch (e) {
    if (!current()) return;
    useDatabase.setState({ folders: [], foldersLoaded: true });
    if (!message(e).includes("is not available remotely")) {
      notifications().notify({
        level: "error",
        title: "Cannot read data source folders",
        body: message(e),
        key: "db-folders",
      });
    }
  }
}

async function saveSourceFolders(folders: DbSourceFolder[], failure: string): Promise<boolean> {
  const current = projectRequest();
  try {
    await call(commands.dbSaveSourceFolders(folders));
    if (!current()) return false;
    useDatabase.setState({ folders });
    return true;
  } catch (e) {
    if (current())
      notifications().notify({
        level: "error",
        title: failure,
        body: message(e),
        key: "db-folders",
      });
    return false;
  }
}

function withoutSources(folders: DbSourceFolder[], sourceIds: ReadonlySet<string>): DbSourceFolder[] {
  return folders.map((folder) => ({
    ...folder,
    sources: folder.sources.filter((source) => !sourceIds.has(source)),
  }));
}

export async function createSourceFolder(name: string, sourceIds: readonly string[] = []): Promise<string | null> {
  const clean = name.trim();
  if (!clean) return null;
  const folders = useDatabase.getState().folders;
  const names = new Set(folders.map((folder) => folder.name.toLocaleLowerCase()));
  let unique = clean;
  for (let n = 2; names.has(unique.toLocaleLowerCase()); n++) unique = `${clean} (${n})`;
  const id = `folder-${newSourceId()}`;
  const members = [...new Set(sourceIds)].filter((source) =>
    useDatabase.getState().sources.some((entry) => entry.id === source),
  );
  const next = withoutSources(folders, new Set(members));
  next.push({
    id,
    name: unique,
    order: folders.reduce((max, folder) => Math.max(max, folder.order), -1) + 1,
    sources: members,
  });
  if (!(await saveSourceFolders(next, "Cannot create the data source folder"))) return null;
  expandSourceFolder(id);
  return id;
}

export async function renameSourceFolder(id: string, name: string): Promise<boolean> {
  const clean = name.trim();
  if (!clean) return false;
  const folders = useDatabase.getState().folders;
  if (!folders.some((folder) => folder.id === id)) return false;
  const names = new Set(folders.filter((folder) => folder.id !== id).map((folder) => folder.name.toLocaleLowerCase()));
  let unique = clean;
  for (let n = 2; names.has(unique.toLocaleLowerCase()); n++) unique = `${clean} (${n})`;
  return saveSourceFolders(
    folders.map((folder) => (folder.id === id ? { ...folder, name: unique } : folder)),
    "Cannot rename the data source folder",
  );
}

export async function deleteSourceFolder(id: string): Promise<boolean> {
  const folders = useDatabase.getState().folders;
  if (!folders.some((folder) => folder.id === id)) return false;
  return saveSourceFolders(
    folders.filter((folder) => folder.id !== id),
    "Cannot delete the data source folder",
  );
}

export async function removeSourceFolder(folder: DbSourceFolder): Promise<void> {
  const ok = await confirm({
    title: "Delete Data Source Folder",
    message: tx`Delete folder '${folder.name}'? Its data sources move back to the root.`,
    ok: "Delete",
    icon: "warning",
  });
  if (!ok) return;
  await deleteSourceFolder(folder.id);
}

export async function moveSourcesToFolder(sourceIds: readonly string[], folderId: string | null): Promise<boolean> {
  const ids = new Set(sourceIds);
  const folders = withoutSources(useDatabase.getState().folders, ids);
  if (folderId) {
    const folder = folders.find((candidate) => candidate.id === folderId);
    if (!folder) return false;
    const valid = [...ids].filter((source) =>
      useDatabase.getState().sources.some((candidate) => candidate.id === source),
    );
    folder.sources = [...folder.sources, ...valid];
  }
  const saved = await saveSourceFolders(folders, "Cannot move the data sources");
  if (saved && folderId) expandSourceFolder(folderId);
  return saved;
}

function expandSourceFolder(id: string) {
  useDatabase.setState((state) => ({
    treeExpanded: new Set(state.treeExpanded).add(`source-folder:${id}`),
  }));
}

/** Drops cached metadata of target `id` (refresh, disconnect); a data source id drops all its databases. */
function forget(id: string) {
  invalidateDatabaseRequests(id);
  duckdbCatalogLoads.delete(id);
  const whole = !splitTarget(id).database;
  const ofTarget = (t: string) => t === id || (whole && splitTarget(t).id === id);
  const dropKeys = <T>(m: Record<string, T>) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => !ofTarget(k.split("\u0000")[0]!)));
  useDatabase.setState((s) => {
    const databases = { ...s.databases };
    const catalogs = { ...s.catalogs };
    if (whole) delete databases[id];
    if (whole) delete catalogs[id];
    return {
      databases,
      catalogs,
      schemas: dropKeys(s.schemas),
      completion: dropKeys(s.completion),
      tables: dropKeys(s.tables),
      tableSizes: dropKeys(s.tableSizes),
      elements: dropKeys(s.elements),
      serverObjects: dropKeys(s.serverObjects),
      details: dropKeys(s.details),
      ddl: dropKeys(s.ddl),
      objects: dropKeys(s.objects),
    };
  });
}

export async function saveSource(
  source: DataSource,
  password: string | null | undefined,
  sshSecret: string | null | undefined = undefined,
): Promise<void> {
  const id = source.id ?? "";
  const st = useDatabase.getState();
  const preserve =
    password === undefined &&
    sshSecret === undefined &&
    sourceMetadataKey(st.sources.find((s) => s.id === id)) === sourceMetadataKey(source);
  const loaded = id in st.databases || Object.keys(st.schemas).some((t) => splitTarget(t).id === id);
  // Taken before anything is forgotten: what the tree had expanded under this source.
  const levels = !preserve && loaded ? loadedLevels(id) : undefined;
  const connection = connectionIntents.get(id);
  if (!preserve) forget(id);
  const current = sourceMutation(id);
  const sources = useDatabase.getState().sources;
  const isNew = !sources.some((s) => s.id === source.id);
  const next = sources.some((s) => s.id === source.id)
    ? sources.map((s) => (s.id === source.id ? source : s))
    : [...sources, source];
  await call(commands.dbSaveSources(next));
  if (isNew) rememberRecentVendor(vendorOf(source).id);
  if (!current()) return;
  // `undefined`: keep; `null`: forget; string: store.
  if (password !== undefined) await call(commands.dbSetPassword(id, password, !!source.savePassword));
  if (!current()) return;
  if (sshSecret !== undefined) await call(commands.dbSetSshSecret(id, sshSecret, !!source.ssh?.saveSecret));
  if (!current()) return;
  // What the tree had loaded for this source is reloaded with the new settings, so its
  // expanded nodes don't stay on Loading.
  await loadSources();
  if (!current() || !sourceById(id)) return;
  if (levels && connectionIntents.get(id) === connection) await refresh(id, levels);
}

export async function saveSourceVisibility(id: string, available: string[], change: DbVisibilityChange): Promise<void> {
  if (!hostSupports("db_save_source_visibility"))
    throw new Error(tx("Update the remote OpenIDEA server to edit visibility from the tree."));
  const current = projectRequest();
  try {
    await call(commands.dbSaveSourceVisibility(id, available, change));
  } catch (e) {
    // This command is deliberately separate: older hosts reject it before writing or disconnecting.
    if (message(e).includes("command db_save_source_visibility is not available remotely")) {
      throw new Error(tx("Update the remote OpenIDEA server to edit visibility from the tree."), { cause: e });
    }
    throw e;
  }
  if (current()) await loadSources();
}

/** Copy/Paste › Duplicate: a copy of data source `id` named `<name> [2]` (its password is not copied). */
export async function duplicateSource(id: string): Promise<void> {
  const src = sourceById(id);
  if (!src) return;
  const names = new Set(useDatabase.getState().sources.map((s) => s.name));
  let n = 2;
  while (names.has(`${src.name} [${n}]`)) n++;
  try {
    await saveSource(
      { ...src, id: newSourceId(), name: `${src.name} [${n}]`, pluginOwner: null, pluginSourceId: null },
      undefined,
    );
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot duplicate the data source", body: message(e) });
  }
}

export async function renameSource(id: string, name: string): Promise<void> {
  const src = sourceById(id);
  if (!src || !name.trim() || name.trim() === src.name) return;
  // Saved like any edit, so what the tree had loaded under the source is loaded again.
  await saveSource({ ...src, name: name.trim() }, undefined);
}

/** Removes data sources after one confirmation (Database tree › Drop on a source). */
export async function removeSources(sources: readonly DataSource[]): Promise<void> {
  const unique = [...new Map(sources.flatMap((source) => (source.id ? [[source.id, source] as const] : []))).values()];
  if (!unique.length) return;
  const one = unique.length === 1;
  const count = unique.length;
  const names = unique
    .slice(0, 8)
    .map((source) => source.name)
    .join("\n");
  const n = count - 8;
  const more = n > 0 ? `\n${tx`and ${n} more`}` : "";
  const ok = await confirm({
    title: one ? "Remove Data Source" : "Remove Data Sources",
    message: one
      ? tx`Remove data source '${unique[0]!.name}'? Its query console file stays on disk.`
      : tx`Remove ${count} data sources? Their query console files stay on disk.\n\n${names}${more}`,
    ok: "Remove",
  });
  if (!ok) return;
  const ids = new Set(unique.map((source) => source.id!));
  const current = projectRequest();
  const mutations = unique.map((source) => sourceMutation(source.id!));
  try {
    await Promise.all([...ids].filter((id) => connectedTargets(id).length).map((id) => disconnect(id)));
    await call(commands.dbSaveSources(useDatabase.getState().sources.filter((source) => !ids.has(source.id ?? ""))));
    if (!current() || mutations.some((unchanged) => !unchanged())) return;
    for (const id of ids) forget(id);
    await loadSources();
    if (!current()) return;
    useDatabase.setState((s) => {
      const removed = (node: DbNode) => {
        const target = nodeTarget(node);
        return !!target && ids.has(splitTarget(target).id);
      };
      const selectedNodes = s.selectedNodes.filter((node) => !removed(node));
      const selectedNode = s.selectedNode && !removed(s.selectedNode) ? s.selectedNode : null;
      return {
        selectedNode,
        selectedSource: selectedNode ? nodeTarget(selectedNode) : null,
        selectedNodes,
      };
    });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: one ? "Cannot remove the data source" : "Cannot remove the data sources",
      body: message(e),
    });
  }
}

/** Removes one data source after asking. */
export async function removeSource(source: DataSource): Promise<void> {
  await removeSources([source]);
}

export async function deleteSource(id: string): Promise<void> {
  forget(id);
  const current = sourceMutation(id);
  await call(commands.dbSaveSources(useDatabase.getState().sources.filter((s) => s.id !== id)));
  if (!current()) return;
  await loadSources();
}

export function openSourceDialog(source: DataSource | null, preset?: Partial<DataSource>, password?: string | null) {
  useDatabase.setState({ dialog: { kind: "source", source, preset, password } });
}

export function openDialog(dialog: DialogState) {
  useDatabase.setState({ dialog });
}

export function closeDialog() {
  useDatabase.setState({ dialog: null });
}

/** Asks for the password of `source` (ask-on-connect); resolves false when cancelled. */
function askPassword(source: DataSource): Promise<boolean> {
  return new Promise((resolve) => useDatabase.setState({ dialog: { kind: "password", source, resolve } }));
}

function askSshSecret(source: DataSource, prompt: string): Promise<boolean> {
  return new Promise((resolve) => useDatabase.setState({ dialog: { kind: "sshSecret", source, prompt, resolve } }));
}

/** First connection to an SSH host: trust its key (added to ~/.ssh/known_hosts)? */
function askTrustHost(prompt: string): Promise<boolean> {
  return confirm({
    title: "Unknown SSH Host",
    icon: "warning",
    message: `${prompt}. The authenticity of the host cannot be established. Trust it and add the key to ~/.ssh/known_hosts?`,
    ok: "Trust and Connect",
  });
}

/** Asks the user what a failed connection needs (password, SSH secret, host key trust); false = give up. */
export async function resolveConnectError(e: unknown, source: DataSource): Promise<boolean> {
  if (!(e instanceof IpcError)) return false;
  // Prompts show the SSH configuration's host and authentication when the tunnel uses one.
  const resolved = { ...source, ssh: effectiveSsh(source.ssh, workflowSettings().ssh.configs) };
  switch (connectRemedy(e.kind, e.message, resolved)) {
    case "password":
      return askPassword(source);
    case "sshSecret":
      return askSshSecret(resolved, e.message);
    case "trustHostKey":
      if (!(await askTrustHost(e.message))) return false;
      await call(commands.dbTrustSshHost(source.id ?? ""));
      return true;
    default:
      return false;
  }
}

/** Target → time of its last use (Options › Auto-disconnect). */
const lastUsed = new Map<string, number>();

/** Options › Transaction control: a manual data source's consoles start in manual commit. */
function applyConnectDefaults(id: string) {
  if (
    sourceById(id)?.driver !== "clickhouse" &&
    sourceById(id)?.driver !== "jdbc" &&
    sourceById(id)?.options?.transaction === "manual" &&
    !useDatabase.getState().manualCommit.has(id)
  )
    void setManualCommit(id, true).catch(() => {});
}

/** An older server of a remote window doesn't tell. */
async function loadUnencrypted() {
  const current = projectRequest();
  const targets = await call(commands.dbUnencrypted()).catch(() => null);
  if (targets && current()) useDatabase.setState({ unencrypted: new Set(targets) });
}

/** Runs `op`, asking for passwords / host key trust and retrying when the connection needs them. */
export async function withConnection<T>(id: string, op: () => Promise<T>): Promise<T> {
  const current = databaseRequest(id);
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the retry loop must finish op before updating connection state or deciding to retry
      const r = await op();
      // A completed write keeps its result, but must not revive an old connection.
      if (!current()) return r;
      connectionIntents.set(id, {});
      lastUsed.set(id, Date.now());
      const state = useDatabase.getState();
      const fresh = !state.connected.has(id);
      if (fresh || !allowsPassiveConsoleMetadata(id, state.pausedConsoleMetadata)) {
        const pausedConsoleMetadata = new Set(state.pausedConsoleMetadata);
        pausedConsoleMetadata.delete(id);
        pausedConsoleMetadata.delete(splitTarget(id).id);
        useDatabase.setState({
          connected: fresh ? new Set(state.connected).add(id) : state.connected,
          pausedConsoleMetadata,
        });
        if (fresh) {
          applyConnectDefaults(id);
          void loadUnencrypted();
        }
      }
      return r;
    } catch (e) {
      if (!current()) throw new IpcError({ kind: "cancelled", message: "Cancelled", data: null });
      const source = sourceById(id);
      // oxlint-disable-next-line no-await-in-loop -- credential/host-key prompts must resolve before deciding whether to retry the connection
      if (!source || !(await resolveConnectError(e, source))) throw e;
      if (!current()) throw new IpcError({ kind: "cancelled", message: "Cancelled", data: null });
    }
  }
}

export async function connect(id: string): Promise<boolean> {
  const current = databaseRequest(id);
  try {
    await withConnection(id, () => call(commands.dbConnect(id)));
    return current();
  } catch (e) {
    if (!isCancelled(e))
      notifications().notify({ level: "error", title: `Cannot connect to ${targetLabel(id)}`, body: message(e) });
    return false;
  }
}

/** Disconnects target `id`; a data source id disconnects all its databases. */
export async function disconnect(id: string): Promise<void> {
  const targets = splitTarget(id).database ? [id] : connectedTargets(id);
  if (!targets.includes(id)) targets.push(id);
  const current = projectRequest();
  const intent = {};
  for (const target of targets) connectionIntents.set(target, intent);
  if (!splitTarget(id).database) sourceConnectionIntents.set(id, {});
  const alreadyPaused = useDatabase.getState().pausedConsoleMetadata.has(id);
  // Dropping the caches can wake up metadata effects in a still-mounted console.
  pauseConsoleMetadata(id, true);
  forget(id);
  useDatabase.setState((s) => ({ treeExpanded: collapseTarget(s.treeExpanded, id) }));
  try {
    if (!splitTarget(id).database && sourceById(id)?.externalTunnel) {
      await call(commands.dbDisconnect(id, true));
    } else {
      await Promise.all(targets.map((t) => call(commands.dbDisconnect(t, null))));
    }
  } catch (e) {
    if (current() && connectionIntents.get(id) === intent && !alreadyPaused) pauseConsoleMetadata(id, false);
    throw e;
  }
  if (!current()) return;
  if (!splitTarget(id).database) sourceConnectionIntents.set(id, {});
  useDatabase.setState((s) => {
    const connected = new Set(s.connected);
    for (const t of targets) {
      if (connectionIntents.get(t) !== intent) continue;
      connected.delete(t);
      connectionIntents.set(t, {});
    }
    const consoleModes = new Map(s.consoleModes);
    const consolePendingTx = new Set(s.consolePendingTx);
    for (const [key, scope] of consoleScopes) {
      if (connected.has(scope.id) || !targets.includes(scope.id)) continue;
      scope.retired = true;
      consoleScopes.delete(key);
      consoleModes.delete(key);
      consolePendingTx.delete(key);
    }
    return { connected, consoleModes, consolePendingTx };
  });
}

/** Disconnects targets idle past their data source's Auto-disconnect; returns the stopper. */
export function watchIdleConnections(everyMs = 5000): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    const s = useDatabase.getState();
    const running = new Set(Object.keys(s.running).map(consoleSource));
    const pending = new Set([...s.consolePendingTx].map((key) => consoleScopes.get(key)?.id));
    const busy = (t: string) => running.has(t) || pending.has(t) || s.pendingTx.has(t);
    for (const t of idleTargets(s.connected, s.sources, lastUsed, busy, Date.now())) {
      lastUsed.delete(t);
      void disconnect(t).then(() => log("info", `${targetLabel(t)}: disconnected after being idle`));
    }
  };
  // Only run the timer while a connection exists: most windows have none. It goes on in a hidden
  // window, where a connection is most likely to be idle.
  const sync = () => {
    const run = useDatabase.getState().connected.size > 0;
    if (run && timer === undefined) timer = setInterval(tick, everyMs);
    if (!run && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const unsubscribe = useDatabase.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    if (timer !== undefined) clearInterval(timer);
  };
}

/** Managed consoles show their source in the tab. Ordinary SQL files can also inherit a source tint. */
export function consoleDecorations(
  s: Pick<DatabaseState, "consoles" | "sources"> & Partial<Pick<DatabaseState, "databases">>,
  consolesDir?: string | null,
): Map<string, FileDecoration> {
  const out = new Map<string, FileDecoration>();
  const roots = new Set<string>();
  if (consolesDir) roots.add(consolesDir.replace(/[\\/]+$/, ""));
  for (const [path, target] of Object.entries(s.consoles)) {
    const { id, database } = splitTarget(target);
    const source = s.sources.find((x) => x.id === id);
    if (!source) continue;
    const tint = colorVar(source.color);
    // db_console_path and db_consoles own this directory, including already saved consoles.
    const match = MANAGED_CONSOLE_PATH.exec(path);
    if (match) {
      const folder = path.replace(/[\\/][^\\/]+\.sql$/i, "");
      const root = folder.replace(/[\\/][^\\/]+$/, "");
      const name = source.name || id;
      const label = database ? `${name}: ${database}` : name;
      const icon = sourceIcon(source);
      out.set(path, { tint, tabTitle: `${match[2]} [${label}]`, tabIcon: icon });
      out.set(folder, { label, icon });
      roots.add(root);
    } else if (tint) out.set(path, { tint });
  }
  for (const root of roots) {
    const separator = root.includes("\\") ? "\\" : "/";
    for (const source of s.sources) {
      if (!source.id) continue;
      const name = source.name || source.id;
      const icon = sourceIcon(source);
      out.set(`${root}${separator}${source.id}`, { label: name, icon });
      const dbs = s.databases?.[source.id];
      if (dbs?.status === "ok") {
        for (const db of dbs.value.names) {
          const safe = db.replace(/[^\p{L}\p{N}_-]/gu, "_");
          const folder = `${root}${separator}${source.id}.${safe}`;
          if (!out.has(folder)) out.set(folder, { label: `${name}: ${db}`, icon });
        }
      }
    }
  }
  return out;
}

/** PostgreSQL, SQL Server and Snowflake data sources show their server's databases (IDEA's data source › database › schema). */
export function listsDatabases(source: DataSource | undefined): boolean {
  return (
    (source?.driver === "postgres" || source?.driver === "sqlServer" || source?.driver === "snowflake") &&
    !source.options?.singleDatabase
  );
}

export function duckdbCatalogTree(source: DataSource | undefined): boolean {
  return source?.driver === "jdbc" && source.vendor === "duckdb";
}

export function listsTreeDatabases(source: DataSource | undefined): boolean {
  return listsDatabases(source) || duckdbCatalogTree(source);
}

/** New › Database and Drop on database nodes: PostgreSQL and SQL Server data sources that show their databases. */
export function createsDatabases(source: DataSource | undefined): boolean {
  return listsDatabases(source) && source?.driver !== "snowflake";
}

/** Drop never narrows a database selection to a subset or crosses data sources. */
export function databaseDropTarget(nodes: readonly DbNode[]) {
  const first = nodes[0];
  if (first?.kind !== "database") return null;
  const id = splitTarget(first.id).id;
  const source = sourceById(id);
  if (!createsDatabases(source) || source?.readOnly) return null;
  const names = new Set<string>();
  for (const node of nodes) {
    if (
      node.kind !== "database" ||
      !node.name ||
      node.current ||
      node.catalog !== undefined ||
      node.id !== `${id}:${node.name}`
    )
      return null;
    names.add(node.name);
  }
  return { kind: "dropDatabase" as const, id, databases: [...names] };
}

/**
 * Drop never narrows a table/view selection to a subset, crosses schemas or data sources, or writes to read-only
 * sources. Tables and views may be dropped together, views first; materialized views only among themselves.
 * Drop partitions first because dropping their parent removes them too, so a later DROP TABLE would fail.
 */
export function tableDropTarget(nodes: readonly DbNode[]) {
  const first = nodes[0];
  if (first?.kind !== "table" || first.catalog !== undefined) return null;
  const source = sourceById(first.id);
  if (!source || source.readOnly) return null;
  const driver = source.driver ?? "sqlite";
  const materialized = first.table.kind === "materializedView";
  const objects: DbObjectRef[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (
      node.kind !== "table" ||
      node.catalog !== undefined ||
      node.id !== first.id ||
      node.schema !== first.schema ||
      (node.table.kind === "materializedView") !== materialized ||
      node.table.generated ||
      !node.table.name
    )
      return null;
    const object: DbObjectRef = { kind: node.table.kind, schema: node.schema, name: node.table.name };
    if (!canDrop(driver, object)) return null;
    if (seen.has(node.table.name)) continue;
    seen.add(node.table.name);
    objects.push(object);
  }
  const { id, schema, catalog } = first;
  const loaded = useDatabase.getState().tables[tablesKey(id, schema, catalog)];
  const tables = loaded?.status === "ok" ? loaded.value : [];
  const depths = new Map(objects.map(({ name }) => [name, partitionAncestors(schema, name, tables).length]));
  // Views first. A table that a selected view reads cannot be dropped before the view.
  objects.sort(
    (a, b) =>
      Number(b.kind === "view") - Number(a.kind === "view") || (depths.get(b.name) ?? 0) - (depths.get(a.name) ?? 0),
  );
  return objects.length ? { kind: "drop" as const, id: first.id, objects } : null;
}

/** The target New › Schema creates a schema in: a database node, or a data source that shows schemas directly. */
export function newSchemaTarget(n: DbNode): string | null {
  if (n.kind === "database") return createsDatabases(sourceById(n.id)) ? n.id : null;
  if (n.kind !== "source" || !n.source.id) return null;
  const driver = n.source.driver;
  if (driver !== "postgres" && driver !== "sqlServer" && driver !== "mysql") return null;
  return listsDatabases(n.source) ? null : n.source.id;
}

interface LoadedLevels {
  schemas: [id: string, catalog?: string][];
  tables: [id: string, schema: string, catalog?: string][];
  details: [id: string, schema: string, table: string, catalog?: string][];
}

/** The metadata of target `id` (a data source id: all its databases) the tree has loaded. */
function loadedLevels(id: string): LoadedLevels {
  const whole = !splitTarget(id).database;
  const ofTarget = (k: string) => {
    const t = k.split("\u0000")[0]!;
    return t === id || (whole && splitTarget(t).id === id);
  };
  const st = useDatabase.getState();
  const loaded = (m: Record<string, Loaded<unknown>>) =>
    Object.keys(m).filter((k) => ofTarget(k) && m[k]!.status === "ok");
  return {
    schemas: loaded(st.schemas).map((k) => k.split("\u0000") as LoadedLevels["schemas"][number]),
    tables: loaded(st.tables).map((k) => k.split("\u0000") as LoadedLevels["tables"][number]),
    details: loaded(st.details).map((k) => k.split("\u0000") as LoadedLevels["details"][number]),
  };
}

/**
 * Re-reads the metadata of target `id` (a data source id: all its databases),
 * reloading the levels that were loaded (`levels`) so the tree keeps its expanded nodes.
 */
export async function refresh(id: string, levels = loadedLevels(id)): Promise<void> {
  const whole = !splitTarget(id).database;
  const { tables, details } = levels;
  const schemas = [...levels.schemas];
  forget(id);
  const current = databaseRequest(id);
  const targets = new Map(
    [...new Set([...schemas, ...tables, ...details].map(([target]) => target))].map((target) => [
      target,
      databaseRequest(target),
    ]),
  );
  const valid = (target: string) => targets.get(target)?.() ?? current();
  if (whole && listsTreeDatabases(sourceById(id))) await loadDatabases(id);
  else if (!schemas.some(([t, catalog]) => t === id && catalog === undefined)) schemas.push([id]);
  if (!current()) return;
  const listed = useDatabase.getState().databases[id];
  const present = (catalog?: string) =>
    catalog === undefined || (listed?.status === "ok" && listed.value.names.includes(catalog));
  // Loading a DuckDB catalog already loaded its tables along with its schemas.
  const reloadTables = (of: (target: string) => boolean) =>
    Promise.all(
      tables
        .filter(([t, , catalog]) => of(t) && valid(t) && catalog === undefined)
        .map(([t, schema]) => loadTables(t, schema)),
    );
  // The tables of a database do not wait for the schemas of the others: the tree reads an open
  // level that has none (*Single-Object Levels* off).
  await Promise.all(
    schemas
      .filter(([t, catalog]) => valid(t) && present(catalog))
      .map(async ([t, catalog]) => {
        await loadSchemas(t, catalog);
        if (current() && catalog === undefined) await reloadTables((target) => target === t);
      }),
  );
  if (!current()) return;
  await reloadTables((target) => !schemas.some(([t, catalog]) => t === target && catalog === undefined));
  if (!current()) return;
  const exists = (t: string, schema: string, table: string, catalog?: string) => {
    const l = useDatabase.getState().tables[tablesKey(t, schema, catalog)];
    return l?.status === "ok" && l.value.some((x) => x.name === table);
  };
  await Promise.all(details.filter((d) => valid(d[0]) && exists(...d)).map((d) => loadDetails(...d)));
}

type MetadataCache = "databases" | "schemas" | "tables" | "details" | "tableSizes" | "elements" | "serverObjects";

function metadataRequest(id: string, cache: MetadataCache, key = id) {
  const current = databaseRequest(id);
  const loading = { status: "loading" as const };
  useDatabase.setState((s) => ({ ...s, [cache]: { ...s[cache], [key]: loading } }));
  return () => current() && useDatabase.getState()[cache][key] === loading;
}

export async function loadDatabases(id: string): Promise<void> {
  const current = metadataRequest(id, "databases");
  try {
    const value = await withConnection(id, () => call(commands.dbDatabases(id)));
    if (!current()) return;
    useDatabase.setState((s) => ({ databases: { ...s.databases, [id]: { status: "ok", value } } }));
  } catch (e) {
    if (!current()) return;
    useDatabase.setState((s) => ({ databases: { ...s.databases, [id]: { status: "error", message: message(e) } } }));
  }
}

/** When each loaded list of tables was read. */
const tableReads = new WeakMap<readonly DbTableInfo[], Date>();
export const tablesReadAt = (tables: readonly DbTableInfo[]): Date | undefined => tableReads.get(tables);

export async function loadSchemas(id: string, catalog?: string): Promise<void> {
  const key = schemasKey(id, catalog);
  const current = metadataRequest(id, "schemas", key);
  try {
    if (catalog !== undefined) {
      const catalogSchemas = await withConnection(id, () => call(commands.dbDatabaseCatalog(id, catalog)));
      if (!current()) return;
      for (const schema of catalogSchemas) tableReads.set(schema.tables, new Date());
      useDatabase.setState((s) => {
        const tables = { ...s.tables };
        for (const schema of catalogSchemas)
          tables[tablesKey(id, schema.name, catalog)] = { status: "ok", value: schema.tables };
        return {
          schemas: { ...s.schemas, [key]: { status: "ok", value: catalogSchemas.map((schema) => schema.name) } },
          tables,
        };
      });
      return;
    }
    const value = await withConnection(id, () => call(commands.dbSchemas(id)));
    if (!current()) return;
    useDatabase.setState((s) => ({ schemas: { ...s.schemas, [id]: { status: "ok", value } } }));
  } catch (e) {
    if (!current()) return;
    useDatabase.setState((s) => ({ schemas: { ...s.schemas, [key]: { status: "error", message: message(e) } } }));
  }
}

export async function loadTables(id: string, schema: string, catalog?: string): Promise<void> {
  if (catalog !== undefined) return loadSchemas(id, catalog);
  const key = tablesKey(id, schema);
  const current = metadataRequest(id, "tables", key);
  forgetTableElements(id, schema);
  try {
    const value = await withConnection(id, () => call(commands.dbTables(id, schema)));
    if (!current()) return;
    tableReads.set(value, new Date());
    // Routines / sequences are extras: a server refusing their catalog still lists tables.
    const objects = await call(commands.dbSchemaObjects(id, schema)).catch(() => null);
    if (!current()) return;
    useDatabase.setState((s) => ({
      tables: { ...s.tables, [key]: { status: "ok", value } },
      objects: objects ? { ...s.objects, [key]: objects } : s.objects,
    }));
  } catch (e) {
    if (!current()) return;
    useDatabase.setState((s) => ({ tables: { ...s.tables, [key]: { status: "error", message: message(e) } } }));
  }
}

export async function loadTableSizes(id: string, schema: string): Promise<void> {
  const state = useDatabase.getState();
  const key = tablesKey(id, schema);
  const driver = sourceById(id)?.driver;
  if (state.tableSizes[key] || !state.connected.has(id) || (driver !== "postgres" && driver !== "mysql")) return;
  const current = metadataRequest(id, "tableSizes", key);
  try {
    const sizes = await call(commands.dbTableSizes(id, schema));
    if (!current()) return;
    const value = new Map(sizes.map((size) => [size.name, size]));
    useDatabase.setState((s) => ({ tableSizes: { ...s.tableSizes, [key]: { status: "ok", value } } }));
  } catch (error) {
    if (!current()) return;
    useDatabase.setState((s) => ({
      tableSizes: { ...s.tableSizes, [key]: { status: "error", message: message(error) } },
    }));
  }
}

async function loadExtras<T>(
  id: string,
  cache: "elements" | "serverObjects",
  key: string,
  read: () => Promise<T>,
): Promise<void> {
  const current = metadataRequest(id, cache, key);
  let loaded: Loaded<T>;
  try {
    loaded = { status: "ok", value: await withConnection(id, read) };
  } catch (e) {
    loaded = { status: "error", message: message(e) };
  }
  if (current()) useDatabase.setState((s) => ({ ...s, [cache]: { ...s[cache], [key]: loaded } }));
}

export const loadServerObjects = (id: string): Promise<void> =>
  loadExtras(id, "serverObjects", id, () => call(commands.dbServerObjects(id)));

export const loadTableElements = (id: string, schema: string): Promise<void> =>
  loadExtras(id, "elements", tablesKey(id, schema), () => call(commands.dbTableElements(id, schema)));

/** After a change to a table of `schema`. The tree reads the elements again while it lists them. */
export function forgetTableElements(id: string, schema: string): void {
  useDatabase.setState((s) => {
    const { [tablesKey(id, schema)]: _, ...elements } = s.elements;
    return { elements };
  });
}

/** Whether `n` is, or belongs to, a table that Oracle made itself: Oracle refuses to modify those. */
export function inGeneratedTable(n: DbNode): boolean {
  if (n.kind === "table") return !!n.table.generated;
  const t = tableOf(n);
  const tables = t && useDatabase.getState().tables[tablesKey(t.id, t.schema, t.catalog)];
  return tables?.status === "ok" && tables.value.some((table) => table.name === t!.table && !!table.generated);
}

/** Whether `n` is such a table or its columns, which cannot be renamed or dropped. An index added to it can. */
export const isGenerated = (n: DbNode): boolean =>
  (n.kind === "table" || n.kind === "column" || n.kind === "group") && inGeneratedTable(n);

/** The tables of `schema` on target `id` with their columns, indexes and foreign keys (Compare Structure). */
export async function schemaSnapshot(id: string, schema: string, signal?: AbortSignal): Promise<TableSnapshot[]> {
  const tables = (await withConnection(id, () => call(commands.dbTables(id, schema)))).filter((t) => isTable(t.kind));
  const out: TableSnapshot[] = [];
  let next = 0;
  const worker = async () => {
    while (next < tables.length) {
      if (signal?.aborted) return;
      const t = tables[next++]!;
      // oxlint-disable-next-line no-await-in-loop -- bounded worker pool: each of up to 4 workers claims the next table via the shared index and checks the abort signal
      const details = await call(commands.dbTableDetails(id, schema, t.name));
      out.push({ name: t.name, kind: t.kind, ...details });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, tables.length) }, worker));
  return out;
}

export async function loadDetails(id: string, schema: string, table: string, catalog?: string): Promise<void> {
  const key = detailsKey(id, schema, table, catalog);
  const current = metadataRequest(id, "details", key);
  try {
    const value = await withConnection(id, () =>
      call(
        catalog === undefined
          ? commands.dbTableDetails(id, schema, table)
          : commands.dbCatalogTableDetails(id, catalog, schema, table),
      ),
    );
    if (!current()) return;
    useDatabase.setState((s) => ({ details: { ...s.details, [key]: { status: "ok", value } } }));
  } catch (e) {
    if (!current()) return;
    useDatabase.setState((s) => ({ details: { ...s.details, [key]: { status: "error", message: message(e) } } }));
  }
}

/** The privileges granted on a table (PostgreSQL and MySQL; see `grantsSupported`). */
export function loadGrants(id: string, schema: string, table: string): Promise<DbTableGrant[]> {
  return withConnection(id, () => call(commands.dbTableGrants(id, schema, table)));
}

/**
 * Selects a table (or one of its columns) in the Database tool window,
 * loading and expanding the nodes that lead to it. Without `kind` the loaded
 * tables tell whether it is a table or a view.
 */
export async function revealInTree(
  id: string,
  schema: string,
  table: string,
  kind: DbTableKind | undefined,
  column?: string,
  catalog?: string,
): Promise<void> {
  const current = databaseRequest(id);
  const loaded = (l: Loaded<unknown> | undefined) => l?.status === "ok";
  const { id: sourceId, database } = splitTarget(id);
  const source = sourceById(id);
  const duck = duckdbCatalogTree(source) || catalog !== undefined;
  const eq = nameMatcher("duckdb");
  let databaseNode: string[] = [];
  if (listsTreeDatabases(source) || duck) {
    if (!loaded(useDatabase.getState().databases[sourceId])) {
      if (!(await connect(sourceId))) return;
      if (!current()) return;
      await loadDatabases(sourceId);
      if (!current()) return;
    }
    const dbs = useDatabase.getState().databases[sourceId];
    if (duck) {
      if (dbs?.status !== "ok") return selectInTree([], sourceId);
      catalog = catalog === undefined ? dbs.value.current : dbs.value.names.find((name) => eq(name, catalog));
      if (!catalog) return selectInTree([], sourceId);
    }
    const name = catalog ?? database ?? (dbs?.status === "ok" ? dbs.value.current : null);
    if (name) databaseNode = [databaseKey(sourceId, name, duck)];
  }
  const schemaKey = schemasKey(id, catalog);
  if (!loaded(useDatabase.getState().schemas[schemaKey])) {
    if (!(await connect(id))) return;
    if (!current()) return;
    await loadSchemas(id, catalog);
    if (!current()) return;
  }
  if (duck) {
    const schemas = useDatabase.getState().schemas[schemaKey];
    if (schemas?.status === "ok") schema = schemas.value.find((name) => eq(name, schema)) ?? schema;
  }
  const key = tablesKey(id, schema, catalog);
  if (!loaded(useDatabase.getState().tables[key])) await loadTables(id, schema, catalog);
  if (!current()) return;
  const tables = useDatabase.getState().tables[key];
  const match =
    tables?.status === "ok" ? tables.value.find((t) => (duck ? eq(t.name, table) : t.name === table)) : undefined;
  if (match) table = match.name;
  kind ??= match?.kind ?? "table";
  // A partition sits in the `partitions` group of its shown parent, which may be a partition itself.
  const objectFilter = source?.introspection?.objectFilter;
  const shownTables =
    tables?.status === "ok" ? tables.value.filter((entry) => passesObjectFilter(entry.name, objectFilter)) : [];
  const ancestors = isTable(kind) ? partitionAncestors(schema, table, shownTables, duck ? eq : undefined) : [];
  for (const ancestorName of ancestors) {
    if (!loaded(useDatabase.getState().details[detailsKey(id, schema, ancestorName, catalog)])) {
      // oxlint-disable-next-line no-await-in-loop -- each parent is loaded in order and checks staleness before proceeding
      await loadDetails(id, schema, ancestorName, catalog);
      if (!current()) return;
    }
  }
  if (column && !loaded(useDatabase.getState().details[detailsKey(id, schema, table, catalog)]))
    await loadDetails(id, schema, table, catalog);
  if (!current()) return;
  const schemaNode = schemaNodeKey(id, schema, catalog);
  const folder = `${schemaNode}/${tableFolder(ancestors.length ? "table" : kind)}`;
  const parents: string[] = [];
  let within = folder;
  for (const name of ancestors) {
    const parentKey = `${within}/${treeIdentifier(name, catalog)}`;
    within = `${parentKey}/partitions`;
    parents.push(parentKey, within);
  }
  const tableKey = `${within}/${treeIdentifier(table, catalog)}`;
  const sourceFolder = useDatabase.getState().folders.find((entry) => entry.sources.includes(sourceId));
  const rootParents = sourceFolder ? [`source-folder:${sourceFolder.id}`] : [];
  selectInTree(
    [
      ...rootParents,
      sourceId,
      ...databaseNode,
      schemaNode,
      folder,
      ...parents,
      ...(column ? [tableKey, `${tableKey}/columns`] : []),
    ],
    column ? `${tableKey}/columns/${treeIdentifier(column, catalog)}` : tableKey,
  );
}

/**
 * Expands `open` and selects node `key` in the Database tool window, showing it.
 * A node the tree doesn't show (filtered out, dropped) selects its nearest shown ancestor.
 */
export function selectInTree(open: string[], key: string) {
  useDatabase.setState((s) => ({
    treeExpanded: new Set([...s.treeExpanded, ...open]),
    treeReveal: { path: [...open, key], seq: (s.treeReveal?.seq ?? 0) + 1 },
  }));
  // Not `show(…, true)`: activation focuses the filter field after the view focuses the tree.
  toolWindowService().show(DB_TOOL_WINDOW);
}

/**
 * Select Opened File: the active table editor's table, else the schema (or
 * database / data source) a SQL console runs in. A console reveals only nodes
 * already loaded: it never connects.
 */
export async function revealOpened(): Promise<void> {
  const input = maybeEditorService()?.activeInput?.();
  if (input?.kind === TABLE_KIND) {
    const { id, schema, table, catalog } = input.data as TableRef;
    return revealInTree(id, schema, table, undefined, undefined, catalog);
  }
  const editor = activeEditor();
  if (editor?.ctx.language !== SQL_LANGUAGE || (input && input.path !== editor.ctx.path)) return;
  const target = consoleSource(editor.ctx.path);
  if (!target) return;
  const s = useDatabase.getState();
  const { id: sourceId, database } = splitTarget(target);
  const open: string[] = [];
  let key = sourceId;
  let nodeTarget = target;
  const source = sourceById(sourceId);
  let catalog: string | undefined;
  if (listsTreeDatabases(source)) {
    const dbs = s.databases[sourceId];
    const name = database ?? (dbs?.status === "ok" ? dbs.value.current : null);
    if (dbs?.status !== "ok" || !name) return selectInTree(open, key);
    open.push(key);
    if (duckdbCatalogTree(source)) catalog = name;
    key = databaseKey(sourceId, name, catalog !== undefined);
    nodeTarget = catalog === undefined ? targetOf(sourceId, name, dbs.value.current) : sourceId;
  }
  const schema = consoleSchema(editor.ctx.path);
  const schemas = s.schemas[schemasKey(nodeTarget, catalog)];
  if (schema && schemas?.status === "ok" && schemas.value.includes(schema)) {
    open.push(key);
    key = schemaNodeKey(nodeTarget, schema, catalog);
  }
  selectInTree(open, key);
}

const completionLoads = new Map<string, { current: () => boolean; promise: Promise<DbCompletion | null> }>();
const duckdbCatalogLoads = new Map<
  string,
  { names: Promise<DbDatabases>; catalog?: { name: string; schemas: Promise<DbCatalogSchema[]> } }
>();
const preparingConsoles = new Map<string, RequestId>();
interface ConsoleScope {
  id: string;
  path: string;
  retired: boolean;
  sessionTables?: ResultTab["sessionTables"];
  modeRequest: Promise<unknown>;
}

const consoleScopes = new Map<string, ConsoleScope>();
const closingConsoles = new Map<string, Promise<unknown>>();
const pendingExplains = new Map<string, RequestId>();
const stopResultDelivery = new Map<RequestId, () => void>();
const cancelWaiters = new Map<RequestId, Set<() => void>>();
const incompleteResultDelivery = Symbol("incomplete SQL result delivery");
const streamingResultTabs = new Set<number>();

/** One progressive All-rows load: its cancellation flag, active request and optional canceller. */
interface AllLoad {
  cancelled: boolean;
  request: RequestId | null;
  cancel?: () => void;
  loaded?: boolean;
  parent?: RequestId;
  loadId?: string;
  cursor?: { sourceId: string; statement: string; schema: string | null; path: string };
  before?: { page?: number; pageSize?: number; total?: number | null };
}
/** Progressive All loads by result tab id (query results and console result tabs). */
const allResultLoads = new Map<number, AllLoad>();

function quietProgress() {
  return {
    emit: () => {},
    current: () => true,
    onStatementCancelled: () => {},
    onIncompleteDelivery: () => {},
  };
}

function releaseLoadCursor(load: AllLoad) {
  if (!load.loadId || !load.cursor) return;
  const { sourceId, statement, schema, path } = load.cursor;
  const console = sourceById(sourceId)?.driver === "postgres" ? path : null;
  void call(commands.dbReleaseResult(sourceId, statement, schema, console, load.loadId)).catch(() => {});
}

/** Keeps the rows loaded so far after an All load stops: more rows may exist, so not a total. */
function stopPartialAllLoad(tabId: number) {
  const tab = findResult(tabId);
  const result = tab?.outcome.result;
  if (!tab || !result) {
    patchResult(tabId, { busy: false });
    return;
  }
  patchResult(tabId, {
    busy: false,
    page: 0,
    pageSize: ALL_ROWS,
    total: null,
    outcome: { ...tab.outcome, result: { ...result, hasMore: true } },
  });
}

function cancelAllLoad(tabId: number) {
  const load = allResultLoads.get(tabId);
  if (!load || load.cancelled) return;
  if (load.cancel) {
    // The console load's own cancel stops it synchronously and removes its ownership.
    load.cancel();
    return;
  }
  allResultLoads.delete(tabId);
  load.cancelled = true;
  // Before the first chunk, restore the page that was showing; after it, keep the partial rows
  // marked as stopped (still more rows, unknown total).
  if (findResult(tabId)) {
    if (load.loaded) stopPartialAllLoad(tabId);
    else patchResult(tabId, { busy: false, ...(load.before ?? {}) });
  }
  releaseLoadCursor(load);
  if (load.request !== null) void commands.cancelRequest(load.request);
}

// Closing or replacing a tab drops its All load; release its cursor before the tab is gone.
useDatabase.subscribe((state, previous) => {
  if (state.results === previous.results && state.inline === previous.inline) return;
  if (!allResultLoads.size) return;
  const live = new Set([...state.results, ...state.inline].map((tab) => tab.id));
  for (const tabId of [...allResultLoads.keys()]) if (!live.has(tabId)) cancelAllLoad(tabId);
});

/** Stops an All-rows load of result tab `tabId` (its partial rows stay shown). */
export function cancelResultLoad(tabId: number) {
  cancelAllLoad(tabId);
}

/** The schema model of `id` for completion (cached; one load at a time). */
export function loadCompletion(id: string): Promise<DbCompletion | null> {
  const cached = useDatabase.getState().completion[id];
  if (cached) return Promise.resolve(cached);
  let pending = completionLoads.get(id);
  if (!pending?.current()) {
    const current = databaseRequest(id);
    const promise = call(commands.dbCompletion(id))
      .then((model) => {
        if (!current() || completionLoads.get(id)?.promise !== promise) return null;
        useDatabase.setState((s) => ({ completion: { ...s.completion, [id]: model } }));
        return model;
      })
      .catch(() => null)
      .finally(() => {
        if (completionLoads.get(id)?.promise === promise) completionLoads.delete(id);
      });
    pending = { current, promise };
    completionLoads.set(id, pending);
  }
  return pending.promise;
}

/** DuckDB attachments belong to this JDBC session. The catalog name is never a connection target. */
export async function loadDuckdbCatalog(id: string, wanted?: string): Promise<SqlCatalog | undefined> {
  const sourceId = splitTarget(id).id;
  if (!allowsPassiveConsoleMetadata(sourceId)) return undefined;
  let live = duckdbCatalogLoads.get(sourceId);
  if (!live) {
    const names = call(commands.dbDatabases(sourceId)).catch((error) => {
      if (duckdbCatalogLoads.get(sourceId)?.names === names) duckdbCatalogLoads.delete(sourceId);
      throw error;
    });
    live = { names };
    duckdbCatalogLoads.set(sourceId, live);
  }
  const { names } = await live.names;
  if (duckdbCatalogLoads.get(sourceId) !== live) return undefined;
  const eq = nameMatcher("duckdb");
  const database = wanted === undefined ? undefined : names.find((name) => eq(name, wanted));
  let schemas: DbCatalogSchema[] = [];
  if (database !== undefined) {
    if (live.catalog?.name !== database) {
      const entry = live;
      const schemas = call(commands.dbDatabaseCatalog(sourceId, database)).catch((error) => {
        if (entry.catalog?.schemas === schemas) delete entry.catalog;
        throw error;
      });
      live.catalog = { name: database, schemas };
    }
    schemas = await live.catalog.schemas;
  }
  if (duckdbCatalogLoads.get(sourceId) !== live) return undefined;
  return {
    databases: names,
    schemas: (name) => (name === database ? schemas.map((schema) => schema.name) : null),
    tables: (name, schema) =>
      name === database
        ? (schemas
            .find((s) => eq(s.name, schema))
            ?.tables.map((table) => ({
              name: table.name,
              view: !isTable(table.kind),
            })) ?? null)
        : null,
  };
}

useProject.subscribe((state, previous) => {
  if (state.project?.root === previous.project?.root) return;
  sourcesRequest++;
  connectionIntents.clear();
  sourceConnectionIntents.clear();
  sourceMutations.clear();
  completionLoads.clear();
  duckdbCatalogLoads.clear();
  preparingConsoles.clear();
  for (const scope of consoleScopes.values()) scope.retired = true;
  consoleScopes.clear();
  closingConsoles.clear();
  pendingExplains.clear();
  for (const waiters of cancelWaiters.values()) {
    for (const abort of [...waiters]) abort();
  }
  cancelWaiters.clear();
  lastUsed.clear();
  if (useDatabase.getState().pausedConsoleMetadata.size) useDatabase.setState({ pausedConsoleMetadata: new Set() });
});

// ---- consoles ----------------------------------------------------------------

export function bindConsole(path: string, id: string | null) {
  useDatabase.setState((s) => {
    const consoles = { ...s.consoles };
    if (id) consoles[path] = id;
    else delete consoles[path];
    try {
      localStorage.setItem(BINDINGS_KEY, JSON.stringify(consoles));
    } catch {
      // Per-viewer convenience only.
    }
    // Re-bound to another data source: the console starts from its default schema again.
    const consoleSchemas = { ...s.consoleSchemas };
    if (consoles[path] !== s.consoles[path]) {
      delete consoleSchemas[path];
      try {
        localStorage.setItem(CONSOLE_SCHEMAS_KEY, JSON.stringify(consoleSchemas));
      } catch {
        // Per-viewer convenience only.
      }
    }
    return { consoles, consoleSchemas };
  });
}

/** Rebinding resolves the old editor's pending PostgreSQL transaction before changing targets. */
export async function rebindConsole(path: string, id: string | null): Promise<boolean> {
  const previous = consoleSource(path);
  if (previous === id) {
    bindConsole(path, id);
    return true;
  }
  if (useDatabase.getState().running[path]) return false;
  const current = projectRequest();
  const source = previous ? sourceById(previous) : undefined;
  if (previous && source?.driver === "postgres" && consoleHasPending(useDatabase.getState(), previous, path)) {
    const commit = await askEndTransaction(source, true);
    if (commit === null || !current() || consoleSource(path) !== previous) return false;
    if (!(await finishTransaction(previous, commit, path))) return false;
  }
  if (!current() || consoleSource(path) !== previous) return false;
  bindConsole(path, id);
  return true;
}

/** The schema a console's statements run in: its pick, else the connection's default. */
export function consoleSchema(path: string): string {
  const s = useDatabase.getState();
  const id = consoleSource(path);
  // A scope's schema applies while the console is on that scope's data source.
  const scope = s.consoles[path] ? null : scopeOf(path);
  const picked = s.consoleSchemas[path] ?? (scope && scope.dataSource === id ? scope.schema : undefined);
  return activeSchema(picked || undefined, id ? s.completion[id]?.defaultSchema : undefined);
}

/** Sets (or clears, for `null`) the console's active schema and remembers it per console file. */
export function setConsoleSchema(path: string, schema: string | null) {
  useDatabase.setState((s) => {
    const consoleSchemas = { ...s.consoleSchemas };
    if (schema) consoleSchemas[path] = schema;
    else delete consoleSchemas[path];
    try {
      localStorage.setItem(CONSOLE_SCHEMAS_KEY, JSON.stringify(consoleSchemas));
    } catch {
      // Per-viewer convenience only.
    }
    return { consoleSchemas };
  });
}

/** The SQL resolution scope of file `path` (Languages & Frameworks › SQL Resolution Scopes), if any. */
function scopeOf(path: string): SqlResolutionScope | null {
  const { project, settings } = useProject.getState();
  if (!project) return null;
  const sources = useDatabase.getState().sources;
  return resolutionScopeOf(path, project.root, resolutionScopesOf(settings), (id) =>
    sources.some((x) => x.id === splitTarget(id).id),
  );
}

/**
 * The data source a console / SQL file runs on and resolves against: the one picked in its
 * toolbar, else its SQL resolution scope's, else the only data source.
 */
export function consoleSource(path: string): string | null {
  const s = useDatabase.getState();
  const bound = s.consoles[path];
  if (bound && s.sources.some((x) => x.id === splitTarget(bound).id)) return bound;
  const inferred = consoleTargetFromPath(path, s.sources);
  if (inferred) return inferred;
  const scope = scopeOf(path);
  if (scope) return scope.dataSource;
  return s.sources.length === 1 ? (s.sources[0]!.id ?? null) : null;
}

function lacksConsole(id: string): boolean {
  if (runsSql(sourceById(id)?.driver)) return false;
  notifications().notify({ level: "info", title: "MongoDB data sources have no query console yet" });
  return true;
}

/** Opens (creating it on first use) the query console of data source `id`, switched to `schema` if given. */
export async function openConsole(id: string, schema?: string): Promise<void> {
  if (lacksConsole(id)) return;
  try {
    const path = await call(commands.dbConsolePath(id));
    if (!(await rebindConsole(path, id))) return;
    announceConsoleFile(path);
    if (schema) setConsoleSchema(path, schema);
    await editorService().openFile(path, { focus: true });
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot open the query console", body: message(e) });
  }
}

/** The query console files of data source `id`: `console.sql`, then `console_1.sql`, `console_2.sql`… */
export function consoleFiles(id: string): Promise<string[]> {
  return call(commands.dbConsoles(id, false));
}

/** Opens one of the query consoles of data source `id`, switched to `schema` if given. */
export async function openConsoleFile(id: string, path: string, schema?: string): Promise<void> {
  if (!(await rebindConsole(path, id))) return;
  if (schema) setConsoleSchema(path, schema);
  await editorService().openFile(path, { focus: true });
}

/** Creates and opens another query console of data source `id` (DataGrip's New › Query Console). */
export async function newConsole(id: string, schema?: string): Promise<void> {
  if (lacksConsole(id)) return;
  try {
    const before = new Set(await consoleFiles(id));
    const after = await call(commands.dbConsoles(id, true));
    const path = after.find((p) => !before.has(p)) ?? after[after.length - 1];
    if (path) {
      announceConsoleFile(path);
      await openConsoleFile(id, path, schema);
    }
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot open the query console", body: message(e) });
  }
}

function announceConsoleFile(path: string) {
  emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
}

let nextTab = 1;
let nextRun = 1;
let nextLine = 1;

function outputLine(kind: OutputLine["kind"], text: string, prompt?: string, path?: string): OutputLine {
  return { id: nextLine++, time: Date.now(), kind, text, prompt, path };
}

export function log(kind: OutputLine["kind"], text: string, prompt?: string, path?: string) {
  const line = outputLine(kind, text, prompt, path);
  useDatabase.setState((s) => ({ output: [...s.output, line].slice(-MAX_OUTPUT) }));
}

export function clearOutput(path?: string) {
  useDatabase.setState((s) => ({ output: path === undefined ? [] : s.output.filter((line) => line.path !== path) }));
}

function elapsed(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** IDEA's summary line of an executed statement. */
export function outcomeSummary(o: DbStatementOutcome): string {
  const r = o.result;
  if (!r) return o.error ?? "";
  const n = r.columns.length ? r.rows.length : (r.affected ?? 0);
  const rows = `${n} row${n === 1 ? "" : "s"}`;
  if (!r.columns.length) return `${rows} affected in ${elapsed(r.elapsedMs ?? 0)}`;
  const total = r.elapsedMs ?? 0;
  const execution = Math.min(total, r.executionMs ?? total);
  const split = ` (execution: ${elapsed(execution)}, fetching: ${elapsed(total - execution)})`;
  return `${rows} retrieved starting from 1 in ${elapsed(total)}${split}${r.hasMore ? " (limit reached)" : ""}`;
}

/** The schema shown as the Output prompt (`main>`). */
function promptOf(id: string): string {
  return useDatabase.getState().completion[id]?.defaultSchema || sourceById(id)?.name || id;
}

function changesSchema(id: string, outcome: DbStatementOutcome): boolean {
  if (outcome.error) return false;
  const { text } = outcome.statement;
  if (sqlDriverOf(sourceById(id)) === "duckdb") {
    const first = /^\s*([a-z_][\w$]*)/i.exec(text)?.[1]?.toUpperCase() ?? lex(text, "duckdb").tokens[0]?.upper;
    return /^(ATTACH|DETACH|USE|CREATE|DROP|ALTER|RENAME)$/.test(first ?? "");
  }
  return /^\s*(create|drop|alter|rename)\b/i.test(text);
}

function outcomeUpdates(
  state: DatabaseState,
  id: string,
  schema: string | undefined,
  outcomes: readonly DbStatementOutcome[],
  logConnected: boolean,
  path?: string,
): Pick<DatabaseState, "output" | "pendingTx" | "consolePendingTx"> {
  const prompt = `${schema || promptOf(id)}>`;
  const lines = logConnected ? [outputLine("info", "Connected", undefined, path)] : [];
  for (const outcome of outcomes) {
    lines.push(outputLine("statement", outcome.statement.text, prompt, path));
    lines.push(
      outcome.error
        ? outputLine("error", `[${targetLabel(id)}] ${outcome.error}`, undefined, path)
        : outputLine("result", outcomeSummary(outcome), undefined, path),
    );
  }
  const pending =
    consoleUsesManualCommit(state, id, path) &&
    !consoleHasPending(state, id, path) &&
    outcomes.some(({ error, statement }) => (error ? abortsTransaction(id, error) : !READS.test(statement.text)));
  const scope = postgresConsoleKey(state, id, path);
  return {
    output: [...state.output, ...lines].slice(-MAX_OUTPUT),
    pendingTx: pending && !scope ? new Set(state.pendingTx).add(id) : state.pendingTx,
    consolePendingTx: pending && scope ? new Set(state.consolePendingTx).add(scope) : state.consolePendingTx,
  };
}

/**
 * Runs `statements` on `id`, logging to Output; errors stop the batch (backend).
 * Results keep `maxRows` rows after the first `skip`, which the backend reads past.
 * `schema` is a console's active context: the backend puts the connection that runs
 * each statement in it, so unqualified names resolve there.
 */
/** Shows `id` disconnected when the backend closed its connection (it reconnects on next use). */
async function syncDropped(id: string, path?: string) {
  const current = databaseRequest(id);
  const server = await call(commands.dbConnected()).catch(() => null);
  if (!current() || !server || server.includes(id) || !useDatabase.getState().connected.has(id)) return;
  duckdbCatalogLoads.delete(id);
  useDatabase.setState((s) => {
    const connected = new Set(s.connected);
    connected.delete(id);
    return { connected };
  });
  log("info", `${targetLabel(id)}: the connection was lost; the next statement reconnects`, undefined, path);
}

function consoleScopeKey(id: string, path: string): string {
  return JSON.stringify([id, path]);
}

// Edits run outside the console session. In some dialects a temporary table can shadow
// even a qualified name, or a schema can be relative to the session's database.
function trackTableContext(scope: ConsoleScope, statements: SqlStatement[], driver: SqlDriver) {
  for (const { text } of statements) {
    if (scope.sessionTables === "all") return;
    if (!/\b(use|temp|temporary|current_schema|set_config|set|reset)\b/i.test(text)) continue;
    const { tokens } = lex(text, driver);
    const first = tokens[0]?.upper;
    const has = (word: string) => tokens.some((token) => token.upper === word);
    if (first === "USE") {
      scope.sessionTables = driver === "sqlServer" ? "all" : "unqualified";
    } else if ((first === "CREATE" || (first === "SELECT" && has("INTO"))) && (has("TEMP") || has("TEMPORARY"))) {
      scope.sessionTables = driver === "mysql" ? "all" : "unqualified";
    } else if (
      (first === "ALTER" && tokens[1]?.upper === "SESSION" && has("CURRENT_SCHEMA")) ||
      (driver === "postgres" &&
        (has("SET_CONFIG") ||
          ((first === "SET" || first === "RESET") &&
            (has("SEARCH_PATH") || has("SCHEMA") || has("ROLE") || has("ALL")))))
    ) {
      scope.sessionTables = "unqualified";
    }
  }
}

function sessionTables(id: string, path: string): ResultTab["sessionTables"] {
  return consoleScopes.get(consoleScopeKey(id, path))?.sessionTables;
}

function openConsoleScope(id: string, path: string): ConsoleScope {
  const key = consoleScopeKey(id, path);
  const existing = consoleScopes.get(key);
  if (existing) return existing;
  const scope = { id, path, retired: false, modeRequest: Promise.resolve() };
  consoleScopes.set(key, scope);
  return scope;
}

function updateConsoleMode(scope: ConsoleScope, manual: boolean): Promise<boolean> {
  const changed = scope.modeRequest.then(() => {
    if (scope.retired) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
    return call(commands.dbSetConsoleManualCommit(scope.id, scope.path, manual));
  });
  scope.modeRequest = changed.catch(() => {});
  return changed;
}

function postgresConsoleKey(state: DatabaseState, id: string, path?: string): string | null {
  const source = state.sources.find((source) => source.id === splitTarget(id).id);
  return source?.driver === "postgres" && path ? consoleScopeKey(id, path) : null;
}

/** Keep a console connection while the editor or one of its results can use it. */
export function watchConsoleSessions(): () => void {
  const editor = maybeEditorService();
  const release = () => {
    const paths = editor?.openPaths?.();
    if (!paths || !consoleScopes.size) return;
    const open = new Set(paths);
    const { results, inline } = useDatabase.getState();
    const retained = new Set([...results, ...inline].map((tab) => consoleScopeKey(tab.sourceId, tab.path)));
    for (const [key, scope] of consoleScopes) {
      const { id, path } = scope;
      if (retained.has(key) || (open.has(path) && consoleSource(path) === id)) continue;
      scope.retired = true;
      consoleScopes.delete(key);
      if (!open.has(path)) {
        preparingConsoles.delete(path);
        cancelConsole(path);
      }
      const current = databaseRequest(id);
      // A manual transaction of the whole data source outlives this console.
      const pending = useDatabase.getState().consolePendingTx.has(key);
      const closing = scope.modeRequest
        .then(() => {
          if (current()) return call(commands.dbReleaseConsole(path, id));
        })
        .then(() => {
          if (pending && current()) log("info", "Transaction rolled back");
        })
        .catch((error: unknown) => {
          if (pending && current()) log("error", `[${targetLabel(id)}] ${message(error)}`);
        });
      closingConsoles.set(key, closing);
      void closing.then(() => {
        if (closingConsoles.get(key) !== closing) return;
        closingConsoles.delete(key);
        if (!current()) return;
        useDatabase.setState((s) => {
          const consoleModes = new Map(s.consoleModes);
          const consolePendingTx = new Set(s.consolePendingTx);
          consoleModes.delete(key);
          consolePendingTx.delete(key);
          return { consoleModes, consolePendingTx };
        });
      });
    }
  };
  const offTabs = editor?.onOpenTabsChange?.(release);
  const offResults = useDatabase.subscribe((state, previous) => {
    if (state.results !== previous.results || state.inline !== previous.inline || state.consoles !== previous.consoles)
      release();
  });
  return () => {
    offTabs?.();
    offResults();
  };
}

async function ensureConsoleManual(scope: ConsoleScope, current: () => boolean) {
  const { id, path } = scope;
  const pending = consoleHasPending(useDatabase.getState(), id, path);
  const initialized = await updateConsoleMode(scope, true);
  if (!current() || scope.retired) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
  if (initialized && pending) {
    setPending(id, false, path);
    throw new IpcError({
      kind: "invalidInput",
      message: tx(
        "The previous transaction is no longer available. Check its outcome before running another statement.",
      ),
    });
  }
}

function withConsoleConnection<T>(
  id: string,
  path: string | undefined,
  op: (console: string | null, manual: boolean | null) => Promise<T>,
  request?: RequestId,
) {
  const current = databaseRequest(id);
  return withConnection(id, async () => {
    const driver = sourceById(id)?.driver;
    if (!path || !driver || driver === "snowflake") return op(null, null);
    const key = consoleScopeKey(id, path);
    // A reopened editor waits for the previous session's release before using the same path.
    const closing = closingConsoles.get(key);
    if (closing) await raceCancel(request, closing);
    if (!current()) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
    const scope = openConsoleScope(id, path);
    await raceCancel(request, scope.modeRequest);
    if (!current() || scope.retired) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
    const manual = driver === "postgres" ? consoleUsesManualCommit(useDatabase.getState(), id, path) : null;
    if (manual) await raceCancel(request, ensureConsoleManual(scope, current));
    if (scope.retired) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
    return op(path, manual);
  });
}

async function streamExecution<T>(opts: {
  request: RequestId;
  commandName: string;
  current: () => boolean;
  onEvent: (event: Exclude<ExecutionEvent, { type: "done" }>) => void;
  onStatementCancelled?: () => void;
  onIncompleteDelivery: () => T;
  invoke: (channel: Channel<ExecutionEvent>) => Promise<unknown>;
  onFallback: () => Promise<T>;
  finish: () => T;
}): Promise<T> {
  const {
    request,
    commandName,
    current,
    onEvent,
    onStatementCancelled,
    onIncompleteDelivery,
    invoke,
    onFallback,
    finish,
  } = opts;
  const session = commandSession();
  let received = false;
  let runningStatement = false;
  let acknowledged = false;
  let stopRequested = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: (result: Error | typeof incompleteResultDelivery | null) => void;
  const done = new Promise<Error | typeof incompleteResultDelivery | null>((resolve) => {
    resolveDone = resolve;
  });
  const waitForDelivery = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => resolveDone(incompleteResultDelivery), RESULT_DELIVERY_TIMEOUT_MS);
  };
  const channel = new Channel<ExecutionEvent>();
  channel.onmessage = (event) => {
    received = true;
    if (event.type === "done") {
      if (event.error?.kind === "cancelled" && runningStatement) onStatementCancelled?.();
      resolveDone(event.error ? new IpcError(event.error) : null);
      return;
    }
    runningStatement = event.type === "started";
    onEvent(event);
    if (acknowledged) waitForDelivery();
  };
  stopResultDelivery.set(request, () => {
    stopRequested = true;
    if (acknowledged) resolveDone(incompleteResultDelivery);
  });
  try {
    // Large channel frames can arrive after the reply. Bound only this delivery wait.
    await invoke(channel);
    acknowledged = true;
    waitForDelivery();
    const result = await done;
    if (result === incompleteResultDelivery) return onIncompleteDelivery();
    if (result) throw result;
    return finish();
  } catch (error) {
    // An older remote dispatcher rejects the missing command before it executes any SQL.
    if (
      !received &&
      current() &&
      session &&
      commandSession() === session &&
      error instanceof IpcError &&
      error.kind === "protocol" &&
      error.message === `command ${commandName} is not available remotely`
    ) {
      if (stopRequested) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
      return onFallback();
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    stopResultDelivery.delete(request);
    channel.onmessage = () => {};
  }
}

async function run(
  id: string,
  statements: SqlStatement[],
  request: RequestId,
  maxRows = useDatabase.getState().maxRows,
  skip = 0,
  schema?: string,
  path?: string,
  progress?: {
    emit: (event: StatementProgress) => void;
    current: () => boolean;
    onStatementCancelled: () => void;
    onIncompleteDelivery: () => void;
  },
  cursorLoad: string | null = null,
): Promise<DbStatementOutcome[]> {
  const cursor = cursorLoad !== null;
  const current = databaseRequest(id);
  const wasConnected = useDatabase.getState().connected.has(id);
  // Only a query that is safe to run again has its cells cut: the whole value is read by running it again.
  const driver = sqlDriverOf(sourceById(id));
  const cellLimit = statements.every((s) => isReadOnlyQuery(s.text, driver)) ? CELL_LIMIT : null;
  // All rows are fetched progressively in chunks, never as one unbounded request.
  const fetchRows = maxRows === ALL_ROWS ? ALL_ROWS_CHUNK : maxRows;
  const outcomes = await withConsoleConnection(
    id,
    path,
    async (console, manual) => {
      if (console) trackTableContext(openConsoleScope(id, console), statements, driver);
      const execute = async () => {
        progress?.emit({ type: "started", index: 0 });
        const outcomes = await call(
          cursorLoad !== null
            ? commands.dbExecuteCursor({
                request,
                id,
                statements,
                skip,
                maxRows: fetchRows,
                schema: schema || null,
                cellLimit,
                console,
                consoleManual: manual,
                cursor: cursorLoad,
              })
            : commands.dbExecute(request, id, statements, skip, fetchRows, schema || null, cellLimit, console, manual),
        ).catch((error: unknown) => {
          if (isCancelled(error)) progress?.onStatementCancelled();
          throw error;
        });
        outcomes.forEach((outcome, index) => progress?.emit({ type: "completed", index, outcome }));
        return outcomes;
      };
      if (!progress || statements.length === 1 || cursor || !hostSupports("db_execute_stream")) return execute();
      const outcomes: DbStatementOutcome[] = [];
      return streamExecution({
        request,
        commandName: "db_execute_stream",
        current: progress.current,
        onEvent: (event) => {
          if (event.type === "started" || event.type === "completed") {
            if (event.type === "completed") outcomes.push(event.outcome);
            progress.emit(event);
          }
        },
        onStatementCancelled: progress.onStatementCancelled,
        onIncompleteDelivery: () => {
          progress.onIncompleteDelivery();
          return outcomes;
        },
        invoke: (channel) =>
          call(
            commands.dbExecuteStream(
              request,
              id,
              statements,
              fetchRows,
              schema || null,
              cellLimit,
              channel,
              console,
              manual,
            ),
          ),
        onFallback: execute,
        finish: () => outcomes,
      });
    },
    request,
  );
  if (!current()) return outcomes;
  // A failed statement can have found the session dead; the backend then dropped it.
  if (outcomes.some((o) => o.error)) void syncDropped(id, path);
  // Consoles publish the same outcome updates alongside their progress and grids.
  if (progress) return outcomes;
  useDatabase.setState((s) => outcomeUpdates(s, id, schema, outcomes, !wasConnected, path));
  if (outcomes.some((outcome) => changesSchema(id, outcome))) void refresh(id);
  return outcomes;
}

/** Why statements stopped: `title` names the failed statement, or the target when none could run. */
export interface SqlFailure {
  title: string;
  error: string;
}

/** A cancelled run is not `ok` and has no failure. */
export interface SqlRun {
  ok: boolean;
  failure?: SqlFailure;
}

/**
 * Runs statements the tree's object actions generated (Drop, Rename, Modify
 * Table…) on `id`, logging them to Output; false (and a notification) on error.
 * With `schema` and `path`, they run as that console's statements do.
 */
export async function runSql(id: string, texts: string[], schema?: string, path?: string): Promise<boolean> {
  const { ok, failure } = await tryRunSql(id, texts, schema, path);
  if (failure) notifySqlFailure(failure);
  return ok;
}

export function notifySqlFailure({ title, error }: SqlFailure): void {
  notifications().notify({ level: "error", title, body: error });
}

/** {@link runSql} for a caller that shows the failure itself. */
export async function tryRunSql(id: string, texts: string[], schema?: string, path?: string): Promise<SqlRun> {
  const statements = texts.map((t) => {
    const text = t.trim().replace(/;$/, "");
    return { from: 0, to: text.length, text };
  });
  try {
    const outcomes = await run(id, statements, nextRequestId(), undefined, 0, schema, path);
    const failed = outcomes.find((o) => o.error);
    if (!failed) return { ok: true };
    return {
      ok: false,
      failure: { title: `[${targetLabel(id)}] ${failed.statement.text}`, error: failed.error ?? "" },
    };
  } catch (e) {
    if (isCancelled(e)) return { ok: false };
    return { ok: false, failure: { title: tx`Cannot execute on ${targetLabel(id)}`, error: message(e) } };
  }
}

export interface DropObjectsResult {
  dropped: string[];
  /** `title` is set when no notification was shown: the caller shows this failure. */
  failed?: { name: string; error: string; title?: string };
}

function sameObject(a: DbObjectRef, b: DbObjectRef): boolean {
  return (
    a.kind === b.kind &&
    a.schema === b.schema &&
    a.name === b.name &&
    (a.column ?? "") === (b.column ?? "") &&
    (a.table ?? "") === (b.table ?? "") &&
    (a.arguments ?? "") === (b.arguments ?? "")
  );
}

/** Removes dropped objects (and children of dropped tables/views) from the tree's selection snapshot. */
function pruneDroppedSelection(id: string, dropped: readonly DbObjectRef[]) {
  if (!dropped.length) return;
  useDatabase.setState((s) => {
    const isDropped = (node: DbNode) => {
      if (nodeTarget(node) !== id) return false;
      const ref = objectOf(node);
      if (ref && dropped.some((o) => sameObject(ref, o))) return true;
      if ("schema" in node && "table" in node && typeof node.table === "string") {
        const { schema, table } = node;
        if (dropped.some((o) => Object.hasOwn(TABLE_KIND_SQL, o.kind) && o.schema === schema && o.name === table))
          return true;
      }
      return false;
    };
    const selectedNodes = s.selectedNodes.filter((node) => !isDropped(node));
    const selectedNode = s.selectedNode && !isDropped(s.selectedNode) ? s.selectedNode : (selectedNodes[0] ?? null);
    if (selectedNodes.length === s.selectedNodes.length && selectedNode === s.selectedNode) return s;
    return {
      selectedNode,
      selectedSource: selectedNode ? nodeTarget(selectedNode) : null,
      selectedNodes,
    };
  });
}

/**
 * Drops `plan` in order on `id`, stopping at the first failure.
 * Reports which objects were dropped and which one failed so the dialog can offer the rest.
 * A failure notifies only when `plan` has several objects.
 */
export async function dropObjects(
  id: string,
  plan: readonly { name: string; sql: string; object?: DbObjectRef }[],
): Promise<DropObjectsResult> {
  if (!plan.length) return { dropped: [] };
  const statements = plan.map(({ sql }) => {
    const text = sql.trim().replace(/;$/, "");
    return { from: 0, to: text.length, text };
  });
  const manualPg = sourceById(id)?.driver === "postgres" && useDatabase.getState().manualCommit.has(id);
  const hadPendingTx = useDatabase.getState().pendingTx.has(id);
  try {
    const outcomes = await run(id, statements, nextRequestId(), undefined, 0);
    const dropped: string[] = [];
    const droppedRefs: DbObjectRef[] = [];
    let failed: { item: (typeof plan)[number]; statementText: string; error: string } | null = null;
    for (let i = 0; i < outcomes.length && i < plan.length; i++) {
      const outcome = outcomes[i]!;
      const item = plan[i]!;
      if (outcome.error) {
        failed = { item, statementText: outcome.statement.text, error: outcome.error };
        break;
      }
      dropped.push(item.name);
      if (item.object) droppedRefs.push(item.object);
    }
    if (failed) {
      const { item, statementText, error } = failed;
      const only = plan.length === 1;
      const failure = { name: item.name, error, ...(only && { title: `[${targetLabel(id)}] ${statementText}` }) };
      // On PostgreSQL in manual-commit mode, a failed statement aborts the entire transaction (25P02),
      // so earlier statements in this batch were not committed and cannot be reported as dropped.
      if (manualPg) {
        if (!hadPendingTx) await finishTransaction(id, false);
        const name = item.name;
        if (!only) notifications().notify({ level: "error", title: tx`Failed to drop ${name}`, body: error });
        return { dropped: [], failed: failure };
      }
      pruneDroppedSelection(id, droppedRefs);
      if (!only) {
        const count = dropped.length;
        const total = plan.length;
        const name = item.name;
        const names = dropped.join(", ");
        notifications().notify({
          level: "error",
          title: count ? tx`Dropped ${count} of ${total}; failed on ${name}` : tx`Failed to drop ${name}`,
          body: count ? `${tx`Dropped: ${names}`}\n${error}` : error,
        });
      }
      return { dropped, failed: failure };
    }
    pruneDroppedSelection(id, droppedRefs);
    return { dropped };
  } catch (e) {
    if (isCancelled(e)) return { dropped: [] };
    const failure = { title: tx`Cannot execute on ${targetLabel(id)}`, error: message(e) };
    if (plan.length === 1) return { dropped: [], failed: { name: plan[0]!.name, ...failure } };
    notifySqlFailure(failure);
    return { dropped: [], failed: { name: plan[0]!.name, error: failure.error } };
  }
}

/**
 * Runs SQL script `filePath` on `id` directly in the backend without loading its text into JS,
 * streaming progress and capped previews to Output. Falls back to the legacy path on older remote hosts.
 */
export async function runScriptFileOn(
  id: string,
  filePath: string,
  schema?: string,
  options?: { localDesktopFile?: boolean },
): Promise<{
  ran: number;
  failed: number;
  prepared: boolean;
  incomplete?: boolean;
  cancelled?: boolean;
  error?: string;
}> {
  const request = nextRequestId();
  const current = databaseRequest(id);
  const wasConnected = useDatabase.getState().connected.has(id);
  let logConnected = !wasConnected;
  let totalStatements = 0;
  let ran = 0;
  let failed = 0;
  let prepared = false;
  let schemaChanged = false;
  let hadError = false;
  let incomplete = false;
  let incompleteMessage: string | undefined;
  let runningStatement = false;
  let legacyCancelled = false;

  const ownsRun = () => current() && useDatabase.getState().running[filePath] === request;
  const execution: ConsoleExecution = { startedAt: Date.now(), statements: 1, active: null };
  const prev = useDatabase.getState().running[filePath];
  if (prev) cancelExecution(prev);
  useDatabase.setState((s) => ({
    running: { ...s.running, [filePath]: request },
    executions: { ...s.executions, [filePath]: execution },
  }));

  const ensureNotCancelled = () => {
    if (legacyCancelled || !ownsRun()) throw new IpcError({ kind: "cancelled", message: tx("Cancelled") });
  };

  const runLegacyScript = async () => {
    ensureNotCancelled();
    const text = options?.localDesktopFile
      ? await readDesktopText(filePath)
      : await call(commands.fsReadText(filePath));
    ensureNotCancelled();
    const parsed = await call(commands.dbStatements(id, text, 0, text.length, null));
    ensureNotCancelled();
    prepared = true;
    totalStatements = parsed.length;
    if (!parsed.length) return;
    const scriptRows = useDatabase.getState().maxRows;
    const outcomes = await call(
      commands.dbExecute(
        request,
        id,
        parsed,
        0,
        scriptRows === ALL_ROWS ? ALL_ROWS_CHUNK : scriptRows,
        schema || null,
        null,
        null,
        null,
      ),
    );
    const batchFailed = outcomes.filter((o) => o.error).length;
    ran += outcomes.length - batchFailed;
    failed += batchFailed;
    if (batchFailed) hadError = true;
    if (outcomes.some((o) => changesSchema(id, o))) schemaChanged = true;
    useDatabase.setState((s) => outcomeUpdates(s, id, schema, outcomes, logConnected, filePath));
    logConnected = false;
  };

  try {
    await withConnection(id, async () => {
      if ((options?.localDesktopFile && isRemoteWindow()) || !hostSupports("db_execute_file_stream")) {
        stopResultDelivery.set(request, () => {
          legacyCancelled = true;
        });
        try {
          await runLegacyScript();
        } finally {
          stopResultDelivery.delete(request);
        }
        return;
      }
      await streamExecution({
        request,
        commandName: "db_execute_file_stream",
        current,
        onEvent: (event) => {
          if (!ownsRun()) return;
          if (event.type === "prepared") {
            prepared = true;
            totalStatements = event.total;
            execution.statements = Math.max(event.total, 1);
            useDatabase.setState((s) =>
              s.running[filePath] === request ? { executions: { ...s.executions, [filePath]: { ...execution } } } : s,
            );
          } else if (event.type === "started") {
            runningStatement = true;
            execution.active = { index: event.index, startedAt: Date.now() };
            useDatabase.setState((s) =>
              s.running[filePath] === request ? { executions: { ...s.executions, [filePath]: { ...execution } } } : s,
            );
          } else {
            runningStatement = false;
            if (event.outcome.error) {
              failed++;
              hadError = true;
            } else {
              ran++;
              if (changesSchema(id, event.outcome)) schemaChanged = true;
            }
            const shouldLogConnected = logConnected;
            logConnected = false;
            useDatabase.setState((s) => outcomeUpdates(s, id, schema, [event.outcome], shouldLogConnected, filePath));
          }
        },
        onStatementCancelled: () => {
          runningStatement = true;
        },
        onIncompleteDelivery: () => {
          incomplete = true;
          incompleteMessage = tx("SQL result delivery was incomplete. The final execution status is unknown.");
          log("info", incompleteMessage, undefined, filePath);
          hadError = true;
        },
        invoke: (channel) =>
          call(
            commands.dbExecuteFileStream(
              request,
              id,
              filePath,
              useDatabase.getState().maxRows === ALL_ROWS ? ALL_ROWS_CHUNK : useDatabase.getState().maxRows,
              schema || null,
              null,
              channel,
            ),
          ),
        onFallback: runLegacyScript,
        finish: () => undefined,
      });
    });
    if (current()) {
      if (hadError) void syncDropped(id);
      if (schemaChanged) void refresh(id);
    }
    return { ran, failed, prepared, ...(incomplete ? { incomplete: true, error: incompleteMessage } : {}) };
  } catch (error) {
    if (isCancelled(error) || legacyCancelled) {
      if (current()) log("info", "Cancelled", undefined, filePath);
      if (runningStatement && current()) void syncDropped(id);
      return { ran, failed, prepared, cancelled: true };
    }
    const msg = message(error);
    if (current()) log("error", `[${targetLabel(id)}] ${msg}`, undefined, filePath);
    return {
      ran,
      failed: prepared ? failed + Math.max(0, totalStatements - ran - failed) : failed,
      prepared,
      error: msg,
    };
  } finally {
    useDatabase.setState((s) => {
      if (s.running[filePath] !== request) return s;
      const running = { ...s.running };
      delete running[filePath];
      const executions = { ...s.executions };
      delete executions[filePath];
      return { running, executions };
    });
  }
}

/**
 * Creates a database on data source `id` with `sql` after disconnecting `template`, then refreshes
 * the data source, reloading what the tree had shown of `template` too.
 */
export async function createDatabase(id: string, template: string, sql: string): Promise<SqlRun> {
  const levels = loadedLevels(id);
  await disconnect(`${id}:${template}`);
  try {
    // Asks for a password the data source does not save, like any statement it runs.
    await withConnection(id, () => call(commands.dbCreateDatabase(id, template, sql)));
  } catch (e) {
    void refresh(id, levels);
    return { ok: false, failure: { title: tx`Cannot create database`, error: message(e) } };
  }
  void refresh(id, levels);
  return { ok: true };
}

/** Stop at the first failure; the dialog may offer the remaining targets again. */
export async function dropDatabases(
  id: string,
  plan: readonly { database: string; sql: string }[],
): Promise<{ dropped: number; failure?: SqlFailure }> {
  const current = databaseRequest(id);
  let dropped = 0;
  let failure: SqlFailure | undefined;
  for (const { database, sql } of plan) {
    if (!current()) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- disconnect only the next confirmed target
      await disconnect(`${id}:${database}`);
      if (!current()) break;
      // oxlint-disable-next-line no-await-in-loop -- earlier drops must succeed before continuing
      await withConnection(id, () => call(commands.dbDropDatabase(id, database, sql)));
      dropped++;
    } catch (e) {
      failure = { title: tx`Cannot drop database ${database}`, error: message(e) };
      break;
    }
  }
  if (dropped && current()) void refresh(id);
  return { dropped, failure };
}

/** Renames `database` of data source `id` with `sql` after closing the sessions on it. */
export async function renameDatabase(id: string, database: string, sql: string): Promise<SqlRun> {
  await disconnect(`${id}:${database}`);
  const run = await tryRunSql(id, [sql]);
  if (run.ok) void refresh(id);
  return run;
}

/** Opens the query console of `id` with `text` appended and selected (SQL Scripts › …). */
export async function openConsoleWith(id: string, text: string, schema?: string): Promise<void> {
  let path: string;
  try {
    path = await call(commands.dbConsolePath(id));
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot open the query console", body: message(e) });
    return;
  }
  await openConsole(id, schema);
  // The editor mounts after `openFile` resolves.
  for (let i = 0; i < 40; i++) {
    const view = editorsFor(path)[0]?.view;
    if (view) {
      const doc = view.state.doc.toString();
      const sep = !doc || doc.endsWith("\n\n") ? "" : doc.endsWith("\n") ? "\n" : "\n\n";
      const from = doc.length + sep.length;
      view.dispatch({
        changes: { from: doc.length, insert: sep + text },
        selection: { anchor: from, head: from + text.trimEnd().length },
        scrollIntoView: true,
      });
      view.focus();
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling waits 50ms between attempts for the editor view to mount
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** DDL laid out like IDEA's: SQLite returns the statements as they were typed. */
export async function readableDdl(text: string, driver: DbDriver | undefined): Promise<string> {
  return driver === "sqlite" ? (await import("./sql/format")).formatted(text, driver) : text;
}

/** Writes a generated DDL file next to the console: on the project host in a remote window
 * (`db_export_file` stays in the desktop shell, where the console's path does not exist), on
 * this machine otherwise. */
async function writeDdlFile(path: string, text: string): Promise<void> {
  if (isRemoteWindow()) {
    // Create Patch's writer: it replaces a file in one step, so a failed write keeps the old one.
    await call(commands.vcsWritePatch(path, text, null));
    return;
  }
  await call(commands.dbExportFile(path, text));
}

/** Writes a generated DDL file; its file lives outside the project, so an open editor is reloaded here. */
async function writeDdl(path: string, text: string): Promise<void> {
  await writeDdlFile(path, text);
  await executeActionQuietly("file.reloadFromDisk", [path]);
}

/** Go to DDL: the definition of a table / view, in a SQL file next to the data source's console. */
/** Best-effort DDL prefetch so Go to DDL opens from cache; a plain call avoids connection prompts. */
export function prefetchDdl(id: string, schema: string, table: string, catalog?: string): void {
  const key = detailsKey(id, schema, table, catalog);
  if (useDatabase.getState().ddl[key] !== undefined) return;
  void call(commands.dbDdl(id, schema, table))
    .then((text) => useDatabase.setState((s) => ({ ddl: { ...s.ddl, [key]: text } })))
    .catch(() => undefined);
}

export async function openDdl(id: string, schema: string, name: string, catalog?: string): Promise<void> {
  try {
    const key = detailsKey(id, schema, name, catalog);
    const cached = useDatabase.getState().ddl[key];
    const [text, console] = await Promise.all([
      cached !== undefined ? cached : withConnection(id, () => call(commands.dbDdl(id, schema, name))),
      hasMachineRoute() ? null : call(commands.dbConsolePath(id)),
    ]);
    if (cached === undefined) useDatabase.setState((s) => ({ ddl: { ...s.ddl, [key]: text } }));
    const ddl = await readableDdl(text, sourceById(id)?.driver);
    if (console === null) return openDialog({ kind: "ddlPreview", text: ddl });
    const safe = (s: string) => s.replace(/[^\w.-]+/g, "_");
    const path = console.replace(/[^\\/]*$/, `${safe(schema)}.${safe(name)}.sql`);
    await writeDdl(path, ddl);
    bindConsole(path, id);
    // Reload on the generated file needs the table it came from; the path cannot be parsed back
    // into one (`safe` above is lossy).
    useDatabase.setState((s) => ({ ddlFiles: { ...s.ddlFiles, [path]: { id, schema, table: name, catalog } } }));
    await editorService().openFile(path, { focus: true });
  } catch (e) {
    notifications().notify({ level: "error", title: `Cannot get the DDL of ${name}`, body: message(e) });
  }
}

/** Shows the statements of pending changes, which `read` gets. */
export async function previewChanges(read: () => Promise<string[]>): Promise<void> {
  try {
    openDialog({ kind: "pendingChanges", statements: await read() });
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot preview the changes", body: message(e), key: "db-submit" });
  }
}

/**
 * Re-reads the table's DDL into the file `openDdl` generated, replacing what it holds. Used by
 * the Reload in the generated file's tab: the text there is a snapshot of the catalog at the
 * time it was generated, so it goes stale as soon as anything changes on the server.
 */
export async function reloadDdl(path: string): Promise<void> {
  const target = useDatabase.getState().ddlFiles[path];
  if (!target) return;
  try {
    const text = await withConnection(target.id, () => call(commands.dbDdl(target.id, target.schema, target.table)));
    await writeDdl(path, await readableDdl(text, sourceById(target.id)?.driver));
    const key = detailsKey(target.id, target.schema, target.table, target.catalog);
    useDatabase.setState((s) => ({ ddl: { ...s.ddl, [key]: text } }));
    notifications().notify({ level: "info", title: `Reloaded the DDL of ${target.table}`, key: "db-ddl-reload" });
  } catch (e) {
    notifications().notify({ level: "error", title: `Cannot get the DDL of ${target.table}`, body: message(e) });
  }
}

interface BoundStatements {
  /** The statements with their parameters' values in their text; `[]` when cancelled. */
  statements: SqlStatement[];
  /** A range of statement `i`'s bound text in its unbound text; `null` when it overlaps a value. */
  unbind: (i: number, from: number, to: number) => { from: number; to: number } | null;
}

/** Asks for the values of the statements' query parameters and binds them. */
async function withParams(statements: SqlStatement[], driver: DbDriver): Promise<BoundStatements> {
  let numbered = 0;
  const found = statements.map((st) => {
    const params = findParams(st.text, driver, numbered);
    numbered += params.filter((p) => p.positional).length;
    return params;
  });
  const names = [...new Set(found.flat().map((p) => p.name))];
  const same: BoundStatements["unbind"] = (_i, from, to) => ({ from, to });
  if (!names.length) return { statements, unbind: same };
  const values = await new Promise<Record<string, string> | null>((resolve) =>
    useDatabase.setState({ dialog: { kind: "params", names, resolve } }),
  );
  if (!values) return { statements: [], unbind: same };
  useDatabase.setState((s) => ({ paramValues: { ...s.paramValues, ...values } }));
  return {
    statements: statements.map((st, i) => ({ ...st, text: bindParams(st.text, found[i]!, values) })),
    unbind: (i, from, to) => unbindRange(found[i]!, values, from, to),
  };
}

/** Asks whether to run an unsafe statement (see `sql/unsafe`); false cancels the run. */
export type ConfirmUnsafe = (statement: SqlStatement, unsafe: UnsafeStatement) => Promise<boolean>;

/**
 * Runs the statement at `from` (or the selection `from..to`, UTF-16 offsets)
 * of console `path` on its data source. Result sets open as `Result N` tabs
 * of the Services view, replacing the console's unpinned ones; everything is
 * logged to its Output tab; returns the outcomes (errors included) for the
 * editor's marks.
 */
export async function executeConsole(
  path: string,
  text: string,
  from: number,
  to: number,
  /** Called once the statements are submitted, with what was submitted. */
  onStart?: (statements: readonly SqlStatement[]) => void,
  onProgress?: (events: readonly StatementProgress[]) => ReadonlyMap<number, DbStatementOutcome> | void,
  confirmUnsafe?: ConfirmUnsafe,
): Promise<DbStatementOutcome[]> {
  const id = consoleSource(path);
  if (!id) {
    notifications().notify({
      level: "info",
      title: useDatabase.getState().sources.length ? "Choose a data source for this console" : "No data sources",
      body: useDatabase.getState().sources.length
        ? "Pick one in the toolbar above the editor."
        : "Add one in the Database tool window.",
      key: "db-execute",
    });
    return [];
  }
  const current = databaseRequest(id);
  const editor = maybeEditorService();
  const wasOpen = sourceById(id)?.driver === "postgres" && editor?.openPaths?.()?.includes(path);
  const request = nextRequestId();
  const ownsRun = () => current() && useDatabase.getState().running[path] === request;
  preparingConsoles.set(path, request);
  const earlierExplain = pendingExplains.get(path);
  const resultIds = new Set<number>();
  let finished = false;
  let selectOutput = false;
  let schemaChanged = false;
  let statementCancelled = false;
  let deliveryIncomplete = false;
  const inline = inEditorResults();
  try {
    const statements = await consoleStatements(id, text, from, to, confirmUnsafe);
    if (!current() || preparingConsoles.get(path) !== request || !statements.length) return [];
    preparingConsoles.delete(path);
    if (pendingExplains.get(path) === earlierExplain) pendingExplains.delete(path);
    const prev = useDatabase.getState().running[path];
    if (prev) cancelExecution(prev);
    const sent = Text.of(text.split("\n"));
    const statementsAt = statements.map(({ from, to }) =>
      resultAt(offsetsToRange(sent, from, Math.min(to, sent.lineAt(from).to))),
    );
    const execution = { startedAt: Date.now(), statements: statements.length, active: null, statementsAt };
    useDatabase.setState((s) => ({
      running: { ...s.running, [path]: request },
      executions: { ...s.executions, [path]: execution },
    }));
    onStart?.(statements);
    if (!inline) revealDatabaseResults(path);
    const pageSize = useDatabase.getState().maxRows;
    const runDriver = sourceById(id)?.driver ?? "sqlite";
    const runDialect = sqlDriverOf(sourceById(id));
    const allRun =
      pageSize === ALL_ROWS &&
      statements.length === 1 &&
      supportsAllRows(runDriver) &&
      isReadOnlyQuery(statements[0]?.text ?? "", runDialect);
    const allLoad = allRun ? String(request) : null;
    const source = sourceById(id);
    const schema =
      consoleSchema(path) ||
      (source?.driver === "clickhouse"
        ? source.options?.defaultSchema?.trim() || source.database?.trim() || ""
        : ((await raceCancel(request, loadCompletion(id)))?.defaultSchema ?? ""));
    if (!ownsRun() || (wasOpen && !editor?.openPaths?.()?.includes(path))) return [];
    let logConnected = !useDatabase.getState().connected.has(id);
    let runNumber: number | undefined;
    const tabIds: Array<number | undefined> = [];
    let queued: StatementProgress[] = [];
    let frame: number | undefined;
    const publish = () => {
      frame = undefined;
      const events = queued;
      queued = [];
      if (!ownsRun() || !events.length) return;
      const last = events[events.length - 1]!;
      const active = last.type === "started" ? { index: last.index, startedAt: Date.now() } : null;
      const placed = onProgress?.(events);
      const completed: DbStatementOutcome[] = [];
      const tabs: ResultTab[] = [];
      for (const event of events) {
        if (event.type === "started") continue;
        completed.push(event.outcome);
        if (!event.outcome.result?.columns.length) continue;
        runNumber ??= nextRun++;
        const index = resultIds.size + 1;
        const title = index === 1 ? tx`Result ${runNumber}` : tx`Result ${runNumber}-${index}`;
        const outcome = (inline ? placed?.get(event.index) : undefined) ?? event.outcome;
        // All rows can be continued only for read-only statements; a mutating result keeps a
        // finite chunk page instead of pretending to be an All load.
        const tabPageSize =
          pageSize === ALL_ROWS && !isReadOnlyQuery(outcome.statement.text, runDialect)
            ? ALL_ROWS_CHUNK
            : pageSize === ALL_ROWS && !allRun
              ? ALL_ROWS_CHUNK
              : pageSize;
        const tab = {
          id: nextTab++,
          title,
          path,
          statementAt: [statementsAt[event.index]!],
          sourceId: id,
          schema,
          sessionTables: sessionTables(id, path),
          outcome,
          page: 0,
          pageSize: tabPageSize,
        };
        tabIds[event.index] = tab.id;
        resultIds.add(tab.id);
        if (!inline) streamingResultTabs.add(tab.id);
        tabs.push(tab);
      }
      schemaChanged ||= completed.some((outcome) => changesSchema(id, outcome));
      useDatabase.setState((s) => {
        const executions = { ...s.executions, [path]: { ...execution, active } };
        const state = completed.length
          ? { executions, ...outcomeUpdates(s, id, schema, completed, logConnected, path) }
          : { executions };
        const latest = tabs.at(-1);
        if (!latest) return state;
        if (inline) return { ...state, inline: [...s.inline, ...tabs.map((tab) => ({ ...tab, inline: true }))] };
        return {
          ...state,
          results: capResults([...s.results, ...tabs], resultIds),
          activeResult: latest.id,
          activeClientResults: { ...s.activeClientResults, [path]: latest.id },
        };
      });
      if (completed.length) logConnected = false;
    };
    const emit = (event: StatementProgress) => {
      if (!ownsRun()) return;
      queued.push(event);
      if (statements.length === 1) publish();
      else frame ??= requestAnimationFrame(publish);
    };
    let outcomes: DbStatementOutcome[];
    try {
      outcomes = await run(
        id,
        statements,
        request,
        pageSize,
        0,
        schema,
        path,
        {
          emit,
          current: ownsRun,
          onStatementCancelled: () => {
            statementCancelled = true;
          },
          onIncompleteDelivery: () => {
            deliveryIncomplete = true;
          },
        },
        allLoad,
      );
    } finally {
      if (frame !== undefined) cancelAnimationFrame(frame);
      publish();
    }
    if (!ownsRun()) return [];
    if (pageSize === ALL_ROWS) {
      for (const [index, outcome] of outcomes.entries()) {
        const tabId = tabIds[index];
        // oxlint-disable-next-line no-await-in-loop -- one cursor per target: results continue in order
        if (tabId !== undefined && outcome.result?.hasMore) await loadConsoleAllRows(id, path, tabId, request, ownsRun);
      }
    }
    if (deliveryIncomplete) {
      const summary = tx("SQL result delivery was incomplete. The final execution status is unknown.");
      log("info", summary, undefined, path);
      notifications().notify({ level: "warning", title: summary, key: "db-execute" });
      if (consoleUsesManualCommit(useDatabase.getState(), id, path)) setPending(id, true, path);
    }
    finished = !deliveryIncomplete;
    selectOutput = !inline && (!resultIds.size || outcomes.some((o) => o.error));
    return outcomes;
  } catch (e) {
    if (!current() || (!ownsRun() && preparingConsoles.get(path) !== request)) return [];
    if (!isCancelled(e)) {
      if (!inline) showOutputFor(path);
      log("error", message(e), undefined, path);
      notifications().notify({ level: "error", title: "Cannot execute", body: message(e), key: "db-execute" });
    } else {
      log("info", "Cancelled", undefined, path);
      // Interrupting a running statement discards its held transaction. Between statements it stays open.
      if (statementCancelled && consoleHasPending(useDatabase.getState(), id, path)) {
        log("info", "Transaction rolled back", undefined, path);
        setPending(id, false, path);
      }
    }
    return [];
  } finally {
    if (preparingConsoles.get(path) === request) preparingConsoles.delete(path);
    const refreshMetadata = schemaChanged && ownsRun();
    for (const id of resultIds) streamingResultTabs.delete(id);
    useDatabase.setState((s) => {
      if (s.running[path] !== request) return s;
      const running = { ...s.running };
      delete running[path];
      const executions = { ...s.executions };
      delete executions[path];
      const tabs = s.results.filter((tab) => resultIds.has(tab.id));
      let results = s.results;
      if (tabs.length) {
        results = finished
          ? replaceResults(
              s.results.filter((tab) => !resultIds.has(tab.id)),
              path,
              tabs,
              resultIds,
            )
          : capResults(s.results, resultIds);
      }
      return {
        running,
        executions,
        results,
        ...(selectOutput && {
          activeResult: OUTPUT_TAB,
          activeClientResults: { ...s.activeClientResults, [path]: OUTPUT_TAB },
        }),
      };
    });
    if (refreshMetadata) void refresh(id);
  }
}

/**
 * IDEA reuses result tabs: a console's new result sets take the place of its
 * unpinned ones (where the first of them was), others stay. Nothing is
 * replaced when the run returned no result set (an UPDATE keeps the SELECT).
 */
function replaceResults(
  results: ResultTab[],
  path: string,
  tabs: ResultTab[],
  fresh: ReadonlySet<number>,
): ResultTab[] {
  if (!tabs.length) return results;
  const replaced = (r: ResultTab) => r.path === path && !r.plan && !r.pinned;
  const at = results.findIndex(replaced);
  const kept = results.filter((r) => !replaced(r));
  const index = at < 0 ? kept.length : at;
  return capResults([...kept.slice(0, index), ...tabs, ...kept.slice(index)], fresh);
}

/** Drops older tabs beyond `MAX_TABS`, keeping pinned and newly arrived grids. */
function capResults(results: ResultTab[], fresh: ReadonlySet<number>): ResultTab[] {
  let extra = results.length - MAX_TABS;
  if (extra <= 0) return results;
  return results.filter((r) => r.pinned || fresh.has(r.id) || streamingResultTabs.has(r.id) || extra-- <= 0);
}

/** The statements of console `path` to run or explain: the selection's, else the one at `from`, parameters bound. */
async function consoleStatements(
  id: string,
  text: string,
  from: number,
  to: number,
  confirmUnsafe?: ConfirmUnsafe,
): Promise<SqlStatement[]> {
  const statements: SqlStatement[] = await call(commands.dbStatements(id, text, from, to, null));
  if (!statements.length) return [];
  const driver = sourceById(id)?.driver ?? "sqlite";
  const bound = await withParams(statements, driver);
  // The bound text is what runs: a parameter's value can make it unsafe (`where :cond`, `1=1`).
  if (confirmUnsafe)
    for (const [i, st] of bound.statements.entries()) {
      const unsafe = unsafeStatement(st.text, driver);
      if (!unsafe) continue;
      const original = statements[i]!;
      // A mark inside a parameter's value marks the whole statement.
      const at = bound.unbind(i, unsafe.from, unsafe.to) ?? { from: 0, to: original.text.length };
      // oxlint-disable-next-line no-await-in-loop -- each warning must be answered before asking the next
      if (!(await confirmUnsafe(original, { ...unsafe, ...at }))) return [];
    }
  return bound.statements;
}

const PLAN_TITLE = "Query Plan";

/** Publishes the plan, selecting its tab only if Explain still owns the selection. */
function showPlan(
  path: string,
  id: string,
  statement: SqlStatement,
  schema: string | undefined,
  plan: DbPlanNode[],
  select: boolean,
) {
  useDatabase.setState((s) => {
    const old = select ? s.results.find((r) => r.path === path && r.plan && !r.pinned) : undefined;
    const tab: ResultTab = {
      id: old?.id ?? nextTab++,
      title: old?.title ?? PLAN_TITLE,
      path,
      sourceId: id,
      schema,
      outcome: { statement, result: null, error: null },
      plan,
    };
    const active = select ? tab.id : activeResultFor(s, path);
    // Adding a late plan must not evict any of the selected tabs.
    const keep = select
      ? new Set([tab.id])
      : new Set([tab.id, active, s.activeResult ?? OUTPUT_TAB, ...Object.values(s.activeClientResults)]);
    const results = old ? s.results.map((r) => (r === old ? tab : r)) : capResults([...s.results, tab], keep);
    const activeClientResults = { ...s.activeClientResults, [path]: active };
    return select ? { results, activeResult: tab.id, activeClientResults } : { results, activeClientResults };
  });
}

async function explain(
  id: string,
  statement: SqlStatement,
  schema: string | undefined,
  path: string,
  request = nextRequestId(),
): Promise<DbPlanNode[]> {
  const current = databaseRequest(id);
  const plan = await withConsoleConnection(id, path, (console, manual) =>
    call(commands.dbExplain(request, id, statement.text, schema || null, console, manual)),
  );
  if (current()) {
    log("statement", `explain ${statement.text}`, `${schema || promptOf(id)}>`, path);
    log("result", `${plan.length} plan node${plan.length === 1 ? "" : "s"}`, undefined, path);
  }
  return plan;
}

/** Explain Plan: the plan of the statement at `from` (the first selected one) of console `path`. */
export async function explainConsole(path: string, text: string, from: number, to: number): Promise<void> {
  const id = consoleSource(path);
  if (!id || !supportsExplain(sourceById(id))) return;
  const current = databaseRequest(id);
  const request = nextRequestId();
  pendingExplains.set(path, request);
  const ownsSelection = () => pendingExplains.get(path) === request;
  try {
    const [statement] = await consoleStatements(id, text, from, to);
    if (!current() || !statement) return;
    if (ownsSelection()) revealDatabaseResults(path);
    const schema = consoleSchema(path);
    const plan = await explain(id, statement, schema, path, request);
    if (current()) showPlan(path, id, statement, schema, plan, ownsSelection());
  } catch (e) {
    if (!current() || isCancelled(e)) return;
    log("error", `[${targetLabel(id)}] ${message(e)}`, undefined, path);
    if (consoleUsesManualCommit(useDatabase.getState(), id, path) && abortsTransaction(id, message(e)))
      setPending(id, true, path);
    if (!ownsSelection()) return;
    showOutputFor(path);
    notifications().notify({
      level: "error",
      title: "Cannot explain the statement",
      body: message(e),
      key: "db-explain",
    });
  } finally {
    if (ownsSelection()) pendingExplains.delete(path);
  }
}

/** Browse Query History of the data source of console `path` (or of target `id`). */
export function openHistory(path: string | null, id: string | null = path ? consoleSource(path) : null) {
  if (!id) {
    notifications().notify({ level: "info", title: "Choose a data source for this console", key: "db-history" });
    return;
  }
  openDialog({ kind: "history", id, path });
}

/** Go to DDL of a routine, trigger or sequence: its definition in a SQL file next to the console. */
export async function openObjectDdl(id: string, schema: string, kind: DbObjectKind, name: string): Promise<void> {
  try {
    const [text, console] = await Promise.all([
      withConnection(id, () => call(commands.dbObjectDdl(id, schema, kind, name))),
      hasMachineRoute() ? null : call(commands.dbConsolePath(id)),
    ]);
    if (console === null) return openDialog({ kind: "ddlPreview", text });
    const safe = (s: string) => s.replace(/[^\w.-]+/g, "_");
    const path = console.replace(/[^\\/]*$/, `${safe(schema)}.${safe(name)}.sql`);
    await writeDdlFile(path, text);
    bindConsole(path, id);
    await editorService().openFile(path, { focus: true });
  } catch (e) {
    notifications().notify({ level: "error", title: `Cannot get the definition of ${name}`, body: message(e) });
  }
}

/** Re-runs the statement of result tab `tabId`, replacing its rows (a plan tab explains it again). */
export async function rerunResult(tabId: number): Promise<void> {
  const tab = findResult(tabId);
  if (!tab || tab.busy) return;
  if (tab.plan) {
    patchResult(tabId, { busy: true });
    try {
      patchResult(tabId, {
        plan: await explain(tab.sourceId, tab.outcome.statement, tab.schema ?? consoleSchema(tab.path), tab.path),
        busy: false,
      });
    } catch (e) {
      patchResult(tabId, { busy: false });
      if (!isCancelled(e)) log("error", `[${targetLabel(tab.sourceId)}] ${message(e)}`, undefined, tab.path);
    }
    return;
  }
  await loadResultPage(tabId, tab.page ?? 0, tab.pageSize ?? useDatabase.getState().maxRows, true);
}

followEdits((path) => {
  const { executions, results, inline } = useDatabase.getState();
  const running = executions[path]?.statementsAt;
  const shown = [...results, ...inline].flatMap((tab) =>
    tab.path === path && tab.statementAt ? [tab.statementAt] : [],
  );
  return running ? [running, ...shown] : shown;
});

/** Whether the statement of result tab `tab` was deleted from its file: nothing is left of its first line. */
export function statementDeleted(tab: ResultTab): boolean {
  const at = tab.statementAt && currentRange(tab.statementAt[0]!);
  return !!at && at.col === at.endCol;
}

/** Navigate to Source: opens the file of result tab `tab` with the caret at the start of its statement. */
export async function openResultStatement(tab: ResultTab): Promise<void> {
  const at = tab.statementAt && currentRange(tab.statementAt[0]!);
  await editorService().openFile(tab.path, { selection: at && { line: at.line, col: at.col }, focus: true });
}

/** Whether result tab `tab` can show other pages: running its query again only reads. */
export function pageable(tab: ResultTab): boolean {
  return !tab.plan && isReadOnlyQuery(tab.outcome.statement.text, sqlDriverOf(sourceById(tab.sourceId)));
}

/** Row `row` (from 0, over all pages) of result tab `tab`'s query, with its cells whole. */
export async function readResultRow(tab: ResultTab, row: number): Promise<DbQueryResult> {
  const schema = tab.schema ?? consoleSchema(tab.path);
  return withConsoleConnection(tab.sourceId, tab.path, (console, manual) =>
    call(
      commands.dbResultRow(nextRequestId(), tab.sourceId, tab.outcome.statement, row, schema || null, console, manual),
    ),
  );
}

/** The rows of the page result tab `tab` shows, with their cells whole. */
export async function readResultPage(tab: ResultTab): Promise<DbQueryResult> {
  const schema = tab.schema ?? consoleSchema(tab.path);
  const rows = Math.max(tab.outcome.result?.rows.length ?? 0, 1);
  const { skip } = pageFetch(tab.page ?? 0, tab.pageSize ?? rows);
  const [outcome] = await withConsoleConnection(tab.sourceId, tab.path, (console, manual) =>
    call(
      commands.dbExecute(
        nextRequestId(),
        tab.sourceId,
        [tab.outcome.statement],
        skip,
        rows,
        schema || null,
        null,
        console,
        manual,
      ),
    ),
  );
  if (!outcome?.result) throw new Error(outcome?.error ?? "The statement returned no result");
  return outcome.result;
}

/** Result tab `tabId`, in the Services view or in an editor. */
export function findResult(tabId: number): ResultTab | undefined {
  const st = useDatabase.getState();
  return st.results.find((r) => r.id === tabId) ?? st.inline.find((r) => r.id === tabId);
}

function patchResult(tabId: number, p: Partial<ResultTab>) {
  const patch = (list: ResultTab[]) =>
    list.some((r) => r.id === tabId) ? list.map((r) => (r.id === tabId ? { ...r, ...p } : r)) : list;
  useDatabase.setState((s) => ({ results: patch(s.results), inline: patch(s.inline) }));
}

/**
 * Shows page `page` of `pageSize` rows of result tab `tabId`: its query runs
 * again and the backend returns only that page (IDEA's result paging).
 * `rerun` also forgets the counted total.
 */
export async function loadResultPage(tabId: number, page: number, pageSize: number, rerun = false): Promise<void> {
  const tab = findResult(tabId);
  if (!tab || tab.busy || tab.plan) return;
  if (pageSize === ALL_ROWS) {
    // All rows are read by continuing a cursor snapshot of a read-only query; never replay a
    // mutating statement or fall back to OFFSET re-runs on drivers without cursors.
    if (!pageable(tab) || !supportsAllRows(sourceById(tab.sourceId)?.driver ?? "sqlite")) return;
    return loadAllResult(tab, rerun);
  }
  if (page > 0 && !pageable(tab)) return;
  patchResult(tabId, { busy: true });
  const { maxRows, skip } = pageFetch(page, pageSize);
  try {
    const [outcome] = await run(
      tab.sourceId,
      [tab.outcome.statement],
      nextRequestId(),
      maxRows,
      skip,
      tab.schema ?? consoleSchema(tab.path),
      tab.path,
    );
    const r = outcome?.result;
    if (r) {
      const sizeChanged = pageSize !== tab.pageSize;
      patchResult(tabId, {
        outcome,
        sessionTables: sessionTables(tab.sourceId, tab.path),
        page,
        pageSize,
        busy: false,
        ...(rerun || sizeChanged ? { total: null } : {}),
      });
    } else patchResult(tabId, { busy: false });
    // A run of its console may have replaced the tab meanwhile.
    if (outcome?.error && useDatabase.getState().results.some((r) => r.id === tabId)) showOutputFor(tab.path);
  } catch (e) {
    patchResult(tabId, { busy: false });
    if (!isCancelled(e)) log("error", message(e), undefined, tab.path);
  }
}

/**
 * Loads every row of result tab `tab` progressively in [`ALL_ROWS_CHUNK`] requests,
 * appending each chunk so the virtualized grid shows progress, and stops on cancel.
 * Only read-only result statements are continued; other tabs keep their original page.
 */
async function loadAllResult(tab: ResultTab, _rerun: boolean): Promise<void> {
  if (!pageable(tab) || !supportsAllRows(sourceById(tab.sourceId)?.driver ?? "sqlite")) return;
  const tabId = tab.id;
  const before = { page: tab.page, pageSize: tab.pageSize, total: tab.total };
  const schema = tab.schema ?? consoleSchema(tab.path);
  const load: AllLoad = {
    cancelled: false,
    request: null,
    loaded: false,
    before,
    cursor: { sourceId: tab.sourceId, statement: tab.outcome.statement.text, schema: schema || null, path: tab.path },
  };
  allResultLoads.set(tabId, load);
  const current = () => !load.cancelled && allResultLoads.get(tabId) === load && findResult(tabId) !== undefined;
  patchResult(tabId, { busy: true, page: 0, pageSize: ALL_ROWS, total: null });
  const progress = quietProgress();
  let completed = false;
  try {
    let base: DbQueryResult | undefined;
    let outcome: DbStatementOutcome = tab.outcome;
    const rows: DbQueryResult["rows"] = [];
    const truncated: DbQueryResult["truncated"] = [];
    let skip = 0;
    let loaded = false;
    while (current()) {
      const request = nextRequestId();
      load.request = request;
      load.loadId ??= String(request);
      // oxlint-disable-next-line no-await-in-loop -- chunks are appended in order from one cursor
      const [next] = await run(
        tab.sourceId,
        [tab.outcome.statement],
        request,
        ALL_ROWS_CHUNK,
        skip,
        schema,
        tab.path,
        progress,
        load.loadId,
      );
      load.request = null;
      if (!current()) return;
      const result = next?.result;
      if (!result) {
        if (load.loaded) stopPartialAllLoad(tabId);
        else patchResult(tabId, { busy: false, ...before });
        if (next?.error) {
          log("error", next.error, undefined, tab.path);
          showOutputFor(tab.path);
        }
        return;
      }
      if (!base) {
        base = { ...result, rows: [], truncated: [], hasMore: result.hasMore };
        outcome = next!;
      }
      const offset = rows.length;
      for (const cut of result.truncated ?? []) truncated.push({ ...cut, row: cut.row + offset });
      rows.push(...result.rows);
      loaded = true;
      load.loaded = true;
      // An empty page with hasMore must not spin forever; treat it as the end.
      const done = !result.hasMore || result.rows.length === 0;
      const merged: DbQueryResult = {
        ...base,
        rows,
        truncated,
        hasMore: !done,
        elapsedMs: Math.max(base.elapsedMs ?? 0, result.elapsedMs ?? 0),
      };
      patchResult(tabId, {
        outcome: { ...outcome, result: merged },
        sessionTables: sessionTables(tab.sourceId, tab.path),
        page: 0,
        pageSize: ALL_ROWS,
        busy: !done,
        total: done ? rows.length : null,
      });
      if (done) {
        completed = true;
        return;
      }
      skip += result.rows.length;
    }
    if (!loaded && current()) patchResult(tabId, { busy: false, ...before });
  } catch (e) {
    if (!load.cancelled && allResultLoads.get(tabId) === load) {
      if (!isCancelled(e)) log("error", message(e), undefined, tab.path);
      if (load.loaded) stopPartialAllLoad(tabId);
      else patchResult(tabId, { busy: false, ...before });
    }
  } finally {
    if (allResultLoads.get(tabId) === load) {
      allResultLoads.delete(tabId);
      if (!completed) {
        if (load.request !== null) void commands.cancelRequest(load.request);
        releaseLoadCursor(load);
        if (findResult(tabId)) {
          if (load.loaded) stopPartialAllLoad(tabId);
          else if (findResult(tabId)?.busy) patchResult(tabId, { busy: false });
        }
      }
    }
  }
}

/**
 * Continues an All-rows console result tab from the initial chunk, appending chunks
 * while its execution request stays current; Stop/cancel aborts its active request.
 */
async function loadConsoleAllRows(
  id: string,
  path: string,
  tabId: number,
  runRequest: RequestId,
  ownsRun: () => boolean,
): Promise<void> {
  const tab = findResult(tabId);
  const initial = tab?.outcome.result;
  if (!tab || tab.pageSize !== ALL_ROWS || !initial?.hasMore) return;
  const driver = sourceById(id)?.driver ?? "sqlite";
  // Re-running a mutating statement could execute it again: only read-only queries can be
  // read past the first chunk by running them again.
  if (!isReadOnlyQuery(tab.outcome.statement.text, sqlDriverOf(sourceById(id))) || !supportsAllRows(driver)) return;
  const schema = tab.schema ?? consoleSchema(path);
  const load: AllLoad = {
    cancelled: false,
    request: null,
    loaded: true,
    parent: runRequest,
    loadId: String(runRequest),
    cursor: { sourceId: tab.sourceId, statement: tab.outcome.statement.text, schema: schema || null, path },
    cancel: () => {
      if (load.cancelled) return;
      load.cancelled = true;
      if (allResultLoads.get(tabId) === load) allResultLoads.delete(tabId);
      if (findResult(tabId)) stopPartialAllLoad(tabId);
      releaseLoadCursor(load);
      if (load.request !== null) cancelExecution(load.request);
    },
  };
  allResultLoads.set(tabId, load);
  const current = () =>
    !load.cancelled && allResultLoads.get(tabId) === load && ownsRun() && findResult(tabId) !== undefined;
  const progress = quietProgress();
  const base: DbQueryResult = {
    ...initial,
    rows: initial.rows,
    truncated: (initial.truncated ?? []).slice(),
    hasMore: true,
  };
  let skip = base.rows.length;
  let completed = false;
  patchResult(tabId, { busy: true, total: null });
  try {
    while (current()) {
      const request = nextRequestId();
      load.request = request;
      // oxlint-disable-next-line no-await-in-loop -- console result chunks are appended in order
      const [next] = await run(
        id,
        [tab.outcome.statement],
        request,
        ALL_ROWS_CHUNK,
        skip,
        schema,
        path,
        progress,
        load.loadId,
      );
      if (load.request === request) load.request = null;
      if (!current()) return;
      const result = next?.result;
      if (!result) {
        if (next?.error) log("error", `[${targetLabel(id)}] ${next.error}`, undefined, path);
        return;
      }
      const offset = base.rows.length;
      for (const cut of result.truncated ?? []) base.truncated.push({ ...cut, row: cut.row + offset });
      base.rows.push(...result.rows);
      const done = !result.hasMore || result.rows.length === 0;
      const merged: DbQueryResult = {
        ...base,
        rows: base.rows,
        truncated: base.truncated,
        hasMore: !done,
      };
      patchResult(tabId, {
        outcome: { ...tab.outcome, result: merged },
        busy: !done,
        total: done ? base.rows.length : null,
      });
      if (done) {
        completed = true;
        return;
      }
      skip += result.rows.length;
    }
  } catch (e) {
    // Stop on this tab cancels its own continuation request; the initial console run still
    // completed normally, so its result tabs replace the previous ones with the partial rows.
    if (!load.cancelled && !isCancelled(e)) {
      log("error", `[${targetLabel(id)}] ${message(e)}`, undefined, path);
    }
  } finally {
    // Only close what is still this load's: a cancelled or superseded load must not touch a
    // newer page or a retried All load that replaced its map entry.
    if (allResultLoads.get(tabId) === load) {
      allResultLoads.delete(tabId);
      if (!completed) {
        if (findResult(tabId)) stopPartialAllLoad(tabId);
        releaseLoadCursor(load);
        if (load.request !== null) cancelExecution(load.request);
      }
    }
  }
}

/** `SELECT COUNT(*)` over a query, for queries that can be a subquery. */
function countQuery(text: string, driver: SqlDriver): string | null {
  const query = text.trim();
  const { tokens } = lex(query, driver);
  const first = tokens[0];
  const canWrap =
    first?.text === "(" || (first?.kind === "word" && ["SELECT", "WITH", "VALUES", "TABLE"].includes(first.upper));
  if (!canWrap) return null;
  const { lead, counted, tail } =
    driver === "sqlServer" ? sqlServerCount(query, tokens) : { lead: "", counted: query, tail: "" };
  // `)` on its own line: a trailing line comment (`… from t -- note`) would swallow it.
  return `${lead}select count(*) from (\n${counted}\n) q${tail}`;
}

/**
 * What of SQL Server `query` goes before and after the derived table that counts it, which can hold
 * neither a leading WITH (CTEs start a statement) nor an OPTION clause (it ends one), nor an ORDER BY
 * without TOP, OFFSET or FOR XML / JSON (error 1033); such an ORDER BY does not change the count.
 */
function sqlServerCount(query: string, tokens: readonly Token[]): { lead: string; counted: string; tail: string } {
  const outer: Token[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.text === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) outer.push(t);
    if (t.text === "(") depth++;
  }
  const is = (t: Token | undefined, word: string) => t?.kind === "word" && t.upper === word;
  const select = is(outer[0], "WITH") ? outer.findIndex((t) => is(t, "SELECT")) : -1;
  const main = select > 0 ? outer.slice(select) : outer;
  const from = select > 0 ? main[0]!.from : 0;
  const option = main.find((t) => is(t, "OPTION"));
  const order = main.findIndex((t, i) => is(t, "ORDER") && is(main[i + 1], "BY"));
  const sorted = order < 0 ? [] : main.slice(order);
  // Valid with TOP, OFFSET … FETCH or FOR XML / JSON, which take or lay out rows in that order.
  const keepOrder =
    main.some((t) => is(t, "TOP")) ||
    sorted.some((t, i) => is(t, "OFFSET") || (is(t, "FOR") && ["XML", "JSON"].some((w) => is(sorted[i + 1], w))));
  const end = order >= 0 && !keepOrder ? main[order]!.from : (option?.from ?? query.length);
  return {
    lead: query.slice(0, from),
    counted: query.slice(from, end).trimEnd(),
    tail: option ? ` ${query.slice(option.from)}` : "",
  };
}

function resultCountQuery(tab: ResultTab): string | null {
  return pageable(tab) ? countQuery(tab.outcome.statement.text, sqlDriverOf(sourceById(tab.sourceId))) : null;
}

/** Whether the rows of result tab `tab` can be counted. */
export function countable(tab: ResultTab): boolean {
  return resultCountQuery(tab) !== null;
}

/** Counts the rows of result tab `tabId`'s whole query (the pager's "of 501+"). */
export async function countResult(tabId: number): Promise<number | null> {
  const tab = findResult(tabId);
  if (!tab || tab.busy) return null;
  const text = resultCountQuery(tab);
  if (text === null) return null;
  patchResult(tabId, { busy: true });
  try {
    const [outcome] = await run(
      tab.sourceId,
      [{ from: 0, to: text.length, text }],
      nextRequestId(),
      1,
      0,
      tab.schema ?? consoleSchema(tab.path),
      tab.path,
    );
    const total = Number(outcome?.result?.rows[0]?.[0]);
    const known = outcome?.error || !Number.isFinite(total) ? null : total;
    patchResult(tabId, { busy: false, ...(known === null ? {} : { total: known }) });
    return known;
  } catch (e) {
    patchResult(tabId, { busy: false });
    if (!isCancelled(e)) log("error", message(e), undefined, tab.path);
    return null;
  }
}

/** Statements that only read (they leave a manual transaction clean). */
const READS = /^\s*(select|show|pragma|explain|describe|desc|values|table)\b/i;

/**
 * Whether a statement that failed with `error` left a manual transaction to roll back. PostgreSQL refuses
 * everything else in it (25P02). Its own errors start with their SQLSTATE; others never reached the server.
 */
function abortsTransaction(id: string, error: string): boolean {
  return sourceById(id)?.driver === "postgres" && /^\[[0-9A-Z]{5}\] /.test(error);
}

export function consoleUsesManualCommit(state: DatabaseState, id: string, path?: string): boolean {
  const key = postgresConsoleKey(state, id, path);
  if (!key) return state.manualCommit.has(id);
  const source = state.sources.find((source) => source.id === splitTarget(id).id);
  return state.consoleModes.get(key) ?? source?.options?.transaction === "manual";
}

export function consoleHasPending(state: DatabaseState, id: string, path?: string): boolean {
  const key = postgresConsoleKey(state, id, path);
  return key ? state.consolePendingTx.has(key) : state.pendingTx.has(id);
}

function setPending(id: string, pending: boolean, path?: string) {
  useDatabase.setState((s) => {
    const key = postgresConsoleKey(s, id, path);
    const scope = key ?? id;
    const updated = new Set(key ? s.consolePendingTx : s.pendingTx);
    if (pending) updated.add(scope);
    else updated.delete(scope);
    return key ? { consolePendingTx: updated } : { pendingTx: updated };
  });
}

/** Commits or rolls back the open transaction of the console or legacy data source scope. */
export async function finishTransaction(id: string, commit: boolean, path?: string): Promise<boolean> {
  const driver = sourceById(id)?.driver;
  if (driver === "clickhouse" || driver === "jdbc") return false;
  const current = databaseRequest(id);
  const reportError = (body: string) => {
    log("error", `[${targetLabel(id)}] ${body}`, undefined, path);
    notifications().notify({ level: "error", title: commit ? "Cannot commit" : "Cannot roll back", body });
  };
  try {
    if (driver === "postgres" && path && consoleHasPending(useDatabase.getState(), id, path)) {
      await ensureConsoleManual(openConsoleScope(id, path), current);
    }
    const outcome = await call(
      driver === "postgres" && path
        ? commands.dbFinishConsoleTransaction(id, path, commit)
        : commands.dbFinishTransaction(id, commit),
    );
    if (!current()) return false;
    // Older servers return null on success, so only explicit non-commit outcomes stop the caller.
    if (commit && (outcome === "rolledBack" || outcome === "noTransaction")) {
      reportError(
        outcome === "rolledBack"
          ? tx(
              "The transaction was aborted by an earlier error and has been rolled back. Changes made in it were not saved.",
            )
          : tx("There is no open transaction. Check whether your changes were saved."),
      );
      setPending(id, false, path);
      return false;
    }
    log("statement", commit ? "commit" : "rollback", `${promptOf(id)}>`, path);
    log("result", commit ? "Transaction committed" : "Transaction rolled back", undefined, path);
    setPending(id, false, path);
    return true;
  } catch (e) {
    reportError(message(e));
    return false;
  }
}

/** Leaving a console scope with changes pending, or null when cancelled. */
async function askEndTransaction(source: DataSource, rebind = false): Promise<boolean | null> {
  const { button } = await ask({
    title: rebind ? "Switch Data Source" : "Switch to Auto-Commit",
    body: rebind
      ? tx`${source.name} has uncommitted changes. Commit or roll them back before switching data sources?`
      : tx`${source.name} has uncommitted changes. Commit or roll them back before switching to auto-commit?`,
    buttons: [
      { id: "rollback", label: "Roll Back" },
      { id: "commit", label: "Commit", primary: true },
    ],
  });
  return button === "cancel" ? null : button === "commit";
}

/** IDEA's Tx: Auto / Manual. Leaving manual mode resolves pending changes first. */
export async function setManualCommit(id: string, manual: boolean, path?: string): Promise<void> {
  const source = sourceById(id);
  if (source?.driver === "jdbc" || (source?.driver === "clickhouse" && manual)) return;
  const st = useDatabase.getState();
  if (manual === consoleUsesManualCommit(st, id, path)) return;
  const current = databaseRequest(id);
  if (!manual && consoleHasPending(st, id, path)) {
    const commit = source ? await askEndTransaction(source) : false;
    if (commit === null || !(await finishTransaction(id, commit, path))) return;
  }
  const key = postgresConsoleKey(st, id, path);
  try {
    if (key && path) {
      const closing = closingConsoles.get(key);
      if (closing) await closing;
      if (!current()) return;
      const scope = openConsoleScope(id, path);
      if (manual) await withConnection(id, () => updateConsoleMode(scope, true));
      else await updateConsoleMode(scope, false);
      if (!current() || scope.retired) return;
      useDatabase.setState((s) => ({ consoleModes: new Map(s.consoleModes).set(key, manual) }));
    } else {
      await call(commands.dbSetManualCommit(id, manual));
      if (!current()) return;
      useDatabase.setState((s) => {
        const manualCommit = new Set(s.manualCommit);
        if (manual) manualCommit.add(id);
        else manualCommit.delete(id);
        return { manualCommit };
      });
    }
    setPending(id, false, path);
  } catch (e) {
    if (!current()) return;
    log("error", `[${targetLabel(id)}] ${message(e)}`);
    notifications().notify({ level: "error", title: "Cannot change transaction mode", body: message(e) });
  }
}

export function cancelConsole(path: string) {
  const r = useDatabase.getState().running[path];
  if (r) cancelExecution(r);
}

function raceCancel<T>(request: RequestId | undefined, promise: Promise<T>): Promise<T> {
  if (!request) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(new IpcError({ kind: "cancelled", message: tx("Cancelled") }));
    };
    const cleanup = () => {
      const set = cancelWaiters.get(request);
      set?.delete(abort);
      if (set?.size === 0) cancelWaiters.delete(request);
    };
    let set = cancelWaiters.get(request);
    if (!set) cancelWaiters.set(request, (set = new Set()));
    set.add(abort);
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function cancelExecution(request: RequestId) {
  stopResultDelivery.get(request)?.();
  for (const abort of [...(cancelWaiters.get(request) ?? [])]) abort();
  for (const load of [...allResultLoads.values()]) if (load.parent === request) load.cancel?.();
  void commands.cancelRequest(request);
}

export function resultsFor(s: Pick<DatabaseState, "results">, path?: string) {
  return path === undefined ? s.results : s.results.filter((tab) => tab.path === path);
}

export function activeResultFor(
  s: Pick<DatabaseState, "activeResult" | "activeClientResults" | "results">,
  path?: string,
) {
  const selected = path === undefined ? s.activeResult : s.activeClientResults[path];
  if (
    selected === OUTPUT_TAB ||
    s.results.some((tab) => tab.id === selected && (path === undefined || tab.path === path))
  )
    return selected ?? OUTPUT_TAB;
  return path === undefined ? OUTPUT_TAB : (resultsFor(s, path).at(-1)?.id ?? OUTPUT_TAB);
}

function showOutputFor(path: string) {
  useDatabase.setState((s) => ({
    activeResult: OUTPUT_TAB,
    activeClientResults: { ...s.activeClientResults, [path]: OUTPUT_TAB },
  }));
}

export function selectResult(id: number, path?: string) {
  useDatabase.setState((s) =>
    path === undefined ? { activeResult: id } : { activeClientResults: { ...s.activeClientResults, [path]: id } },
  );
}

export function closeResult(id: number) {
  cancelResultLoad(id);
  useDatabase.setState((s) => {
    const index = s.results.findIndex((r) => r.id === id);
    if (index < 0) return s;
    const path = s.results[index]!.path;
    const results = s.results.filter((r) => r.id !== id);
    const sameClient = resultsFor(s, path);
    const clientIndex = sameClient.findIndex((r) => r.id === id);
    return {
      results,
      activeResult: s.activeResult === id ? ((results[index - 1] ?? results[index])?.id ?? OUTPUT_TAB) : s.activeResult,
      ...(s.activeClientResults[path] === id && {
        activeClientResults: {
          ...s.activeClientResults,
          [path]: (sameClient[clientIndex - 1] ?? sameClient[clientIndex + 1])?.id ?? OUTPUT_TAB,
        },
      }),
    };
  });
}

/** Closes in-editor results `ids`. */
export function closeInlineResults(ids: readonly number[]) {
  if (!ids.length) return;
  for (const id of ids) cancelResultLoad(id);
  useDatabase.setState((s) => ({ inline: s.inline.filter((r) => !ids.includes(r.id)) }));
}

export function pinResult(id: number, pinned: boolean) {
  patchResult(id, { pinned });
}
