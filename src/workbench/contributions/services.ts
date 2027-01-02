import type { ComponentType } from "react";
import type { DataSource } from "@/bindings";
import { notifyEach } from "@/platform/listeners";
import type { MenuItem } from "@/ui/Menu";
import type { TreeReorder } from "@/ui/Tree";
import { create } from "zustand";
import { toolWindowService } from "./shellServices";

/**
 * A view in the Services tool window (IDEA's Services: Docker, HTTP requests,
 * database consoles…), one header tab each.
 */
export interface ServiceViewContribution {
  id: string;
  title: string;
  icon: string;
  /** Tab order; lower first. */
  order?: number;
  component: ComponentType;
  /** Extra Services header controls while this view is selected. */
  headerActions?: ComponentType;
  /** Listed only once shown with `showServiceView` (a request ran…), like `stripe: "onUse"`. */
  onUse?: boolean;
}

/** A node of the Services tree; `key` is unique across providers (prefix it with the provider id). */
export interface ServiceTreeItem {
  key: string;
  label: string;
  icon: string;
  /** Shows a loading spinner instead of `icon` (e.g. while a service is starting). */
  loading?: boolean;
  /** Grey text after the label (status, counts…). */
  detail?: string;
  /** Greyed label (stopped, not running). */
  dim?: boolean;
  /** Expanded the first time the node appears. */
  expanded?: boolean;
  /** Shows an expander before its children are known (the provider's `expand` loads them). */
  expandable?: boolean;
  /** Undefined for leaves. */
  children?: ServiceTreeItem[];
}

/** A toolbar button the Services tree shows for the selected node. */
export interface ServiceItemAction {
  id: string;
  title: string;
  icon: string;
  shortcut?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  run(): void;
}

/**
 * Top-level nodes of the Services tree (IDEA's ServiceViewContributor): Docker
 * connections, run configurations… Each provider owns its nodes' toolbar,
 * context menu and detail pane, and adds entries to the "Add Service" menu.
 */
export interface ServiceProviderContribution {
  id: string;
  /** Root order; lower first. */
  order?: number;
  /** React hook: this provider's root nodes (none: nothing shown). */
  useRoots(): ServiceTreeItem[];
  /** Keeps the provider's data live while the tree is shown; returns a disposer. */
  watch?(): () => void;
  /** Toolbar buttons for a selected node of this provider. */
  actions?(item: ServiceTreeItem): ServiceItemAction[];
  /** Inline quick-action buttons shown directly on a tree row. */
  rowActions?(item: ServiceTreeItem): ServiceItemAction[];
  menu?(item: ServiceTreeItem): MenuItem[];
  /**
   * Several selected nodes, all of this provider: toolbar buttons and menu entries that
   * replace the same-keyed ones merged from each node's own, so that one dialog covers
   * them all (a merged entry would open one per node, and a merged `…` entry is disabled).
   */
  batchActions?(items: ServiceTreeItem[]): ServiceItemAction[];
  batchMenu?(items: ServiceTreeItem[]): MenuItem[];
  /** The service a node stands for, as other contributors see it (plugins' Services menus); null for groups. */
  context?(item: ServiceTreeItem): ServiceContext | null;
  /** Double click / Enter. */
  activate?(item: ServiceTreeItem): void;
  /** Jump to Source (F4 / ⌘↓); a provider without it activates the node instead. */
  jumpToSource?(item: ServiceTreeItem): void;
  /** A node of this provider became the lead selection. */
  select?(item: ServiceTreeItem): void;
  /** A node of this provider was expanded or collapsed. */
  expand?(item: ServiceTreeItem, expanded: boolean): void;
  /** Right pane for a selected node. */
  detail?: ComponentType<{ item: ServiceTreeItem }>;
  /** Status line above the tree (a long operation in progress…); renders null when idle. */
  banner?: ComponentType;
  /** Entries of the "Add Service" (+, ⌘N) menu. */
  addMenu?(): MenuItem[];
  /** Optional sibling display ordering; does not move services between groups. */
  reorder?: TreeReorder<ServiceTreeItem>;
}

/** A selected Services node as contributors outside its provider see it. */
export interface ServiceContext {
  /** The provider's id: `run`, `docker`. */
  provider: string;
  /** Stable within the provider: a run configuration's id, a container's id. */
  id: string;
  /** `spring-boot`, `application`, … (a run configuration's kind), `docker-container`. */
  kind: string;
  name: string;
  running: boolean;
  /** When a run configuration backs the service. */
  runConfigurationId?: string;
}

/**
 * Entries other features add to the Services tree's context menu and toolbar for the
 * selected services (all of which have a {@link ServiceContext}).
 */
export interface ServiceSelectionContribution {
  id: string;
  menu?(services: ServiceContext[]): MenuItem[];
  actions?(services: ServiceContext[]): ServiceItemAction[];
}

const serviceSelectionItems = new Map<string, ServiceSelectionContribution>();

export function registerServiceSelectionItems(c: ServiceSelectionContribution): () => void {
  serviceSelectionItems.set(c.id, c);
  return () => {
    if (serviceSelectionItems.get(c.id) === c) serviceSelectionItems.delete(c.id);
  };
}

export function serviceSelectionContributions(): ServiceSelectionContribution[] {
  return [...serviceSelectionItems.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const useServiceProviders = create<{ providers: Map<string, ServiceProviderContribution> }>(() => ({
  providers: new Map(),
}));

export function registerServiceProvider(p: ServiceProviderContribution): () => void {
  useServiceProviders.setState((s) => ({ providers: new Map(s.providers).set(p.id, p) }));
  return () =>
    useServiceProviders.setState((s) => {
      if (s.providers.get(p.id) !== p) return s;
      const providers = new Map(s.providers);
      providers.delete(p.id);
      return { providers };
    });
}

export function serviceProviders(map = useServiceProviders.getState().providers): ServiceProviderContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

/** The Services tool window, which hosts the service views. */
export const SERVICES_WINDOW = "services";
export const useActiveServiceView = create<{ active: string | null; used: ReadonlySet<string> }>(() => ({
  active: null,
  used: new Set(),
}));

/** Selects a service view and opens the Services tool window. */
export function showServiceView(id: string, focus = false) {
  useActiveServiceView.setState((s) => ({ active: id, used: s.used.has(id) ? s.used : new Set(s.used).add(id) }));
  toolWindowService().show(SERVICES_WINDOW, focus);
}

export interface DatabaseSearchObject {
  key: string;
  name: string;
  container: string;
  icon: string;
  open(): void;
}

export interface DatabaseSearchIndex {
  /** Reads the tables of connected sources first; never connects one. */
  objects(): Promise<DatabaseSearchObject[]>;
  consoleFolderLabel(folder: string): string | undefined;
}

export interface DatabaseService {
  searchIndex(): Promise<DatabaseSearchIndex | undefined>;
  parseJetBrainsDataSources(
    xml: string | undefined,
    localXml?: string,
    home?: string,
  ): { sources: DataSource[]; skipped: number };
  openConsole(sourceId: string, schema?: string): Promise<void>;
  /** The console with `sql` filled in, not run. */
  openConsoleWith(sourceId: string, sql: string, schema?: string): Promise<void>;
  openTableData(sourceId: string, schema: string, table: string, catalog?: string): void;
}

let databaseServiceImpl: DatabaseService | undefined;
export const provideDatabaseService = (s: DatabaseService | undefined) => void (databaseServiceImpl = s);
export const maybeDatabaseService = (): DatabaseService | undefined => databaseServiceImpl;

/** Opening an agent task, provided by the Agents feature (plugins' `agents.start-task`). */
export interface AgentsService {
  confirmDiscardAutomationPrompt?(): Promise<boolean>;
  /** The existing task's session with `prompt` in its message field, focused, not sent. */
  openTaskWithPrompt(taskId: string, prompt: string): void;
}

let agentsServiceImpl: AgentsService | undefined;
export const provideAgentsService = (s: AgentsService | undefined) => void (agentsServiceImpl = s);
export const maybeAgentsService = (): AgentsService | undefined => agentsServiceImpl;

/** Active HTTP Client environment per file, provided by the HTTP Client feature. */
export interface HttpClientEnvironmentService {
  environmentsByFile(): Record<string, string>;
  setEnvironment(path: string, environment: string | null): void;
}

let httpClientEnvironmentServiceImpl: HttpClientEnvironmentService | undefined;
export const provideHttpClientEnvironmentService = (s: HttpClientEnvironmentService | undefined) =>
  void (httpClientEnvironmentServiceImpl = s);
export const maybeHttpClientEnvironmentService = (): HttpClientEnvironmentService | undefined =>
  httpClientEnvironmentServiceImpl;

const httpEnvironmentListeners = new Set<(path: string, environment: string | null) => void>();
export function onHttpEnvironmentChanged(listener: (path: string, environment: string | null) => void): () => void {
  httpEnvironmentListeners.add(listener);
  return () => void httpEnvironmentListeners.delete(listener);
}
export function notifyHttpEnvironmentChanged(path: string, environment: string | null): void {
  for (const listener of httpEnvironmentListeners) listener(path, environment);
}

/** Reading Remote Host files directly into memory, provided by the deployment feature. */
export interface RemoteHostService {
  /** Reads `remotePath` on `serverId` up to `maxBytes` without touching the edit cache, or null when skipped. */
  readRemoteFile(serverId: string, remotePath: string, maxBytes: number): Promise<Uint8Array | null>;
}

let remoteHostServiceImpl: RemoteHostService | undefined;
export const provideRemoteHostService = (s: RemoteHostService | undefined) => void (remoteHostServiceImpl = s);
export const maybeRemoteHostService = (): RemoteHostService | undefined => remoteHostServiceImpl;

export interface ServicesActionOptions {
  /** When true, returns false if no matching action is enabled (allowing global fallbacks). */
  onlyEnabled?: boolean;
}

/** Runs toolbar/context actions on the current Services tree selection, provided by the services feature. */
export interface ServicesActionService {
  trigger(ids: readonly string[], options?: ServicesActionOptions): boolean;
}

let servicesActionServiceImpl: ServicesActionService | undefined;
export const provideServicesActionService = (s: ServicesActionService | undefined) =>
  void (servicesActionServiceImpl = s);
export const maybeServicesActionService = (): ServicesActionService | undefined => servicesActionServiceImpl;

/**
 * Context a feature offers the agent composer's `@` menu (`@problems`, `@terminal`): what
 * choosing it inserts, a ``` block (`info` names its kind: `problems`, `terminal <title>`)
 * or references to files.
 */
export type AgentContext = { kind: "block"; info: string; text: string } | { kind: "files"; paths: string[] };

export interface AgentContextSource {
  /** Typed after `@`. */
  id: string;
  /** English: shown through the text catalog. */
  title: string;
  description: string;
  icon: string;
  /** What to insert now; null when there is nothing (no problems, no terminal). */
  resolve(): Promise<AgentContext | null>;
}

const agentContextSources = new Map<string, AgentContextSource>();

export function registerAgentContextSource(source: AgentContextSource): () => void {
  agentContextSources.set(source.id, source);
  return () => {
    if (agentContextSources.get(source.id) === source) agentContextSources.delete(source.id);
  };
}

export const getAgentContextSources = (): AgentContextSource[] => [...agentContextSources.values()];

/** The non-secret identity of a table or view selected in the Database tool window. */
export interface DatabaseTableContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  table: string;
  kind: string;
  driver: string;
}

/** Contributed entries of a table's context menu in the Database tool window (plugins'). */
export type DatabaseTableMenuProvider = (tables: readonly DatabaseTableContext[]) => MenuItem[];

const databaseTableMenuProviders = new Set<DatabaseTableMenuProvider>();

export function registerDatabaseTableMenuProvider(provider: DatabaseTableMenuProvider): () => void {
  databaseTableMenuProviders.add(provider);
  return () => void databaseTableMenuProviders.delete(provider);
}

/** The contributed entries for the selected `tables`, in registration order. */
export function databaseTableMenuItems(tables: readonly DatabaseTableContext[]): MenuItem[] {
  return [...databaseTableMenuProviders].flatMap((provider) => provider(tables));
}

/** The non-secret identity of a data source selected in the Database tool window (API 1.21). */
export interface DatabaseSourceContext {
  sourceId: string;
  name: string;
  driver: string;
  readOnly: boolean;
}

export type DatabaseSourceMenuProvider = (sources: readonly DatabaseSourceContext[]) => MenuItem[];
const databaseSourceMenuProviders = new Set<DatabaseSourceMenuProvider>();

export function registerDatabaseSourceMenuProvider(provider: DatabaseSourceMenuProvider): () => void {
  databaseSourceMenuProviders.add(provider);
  return () => void databaseSourceMenuProviders.delete(provider);
}

export function databaseSourceMenuItems(sources: readonly DatabaseSourceContext[]): MenuItem[] {
  return [...databaseSourceMenuProviders].flatMap((provider) => provider(sources));
}

/** The non-secret identity of a database or schema node selected in the Database tool window (API 1.21). */
export interface DatabaseSchemaContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  kind: "database" | "schema";
  driver: string;
}

export type DatabaseSchemaMenuProvider = (schemas: readonly DatabaseSchemaContext[]) => MenuItem[];
const databaseSchemaMenuProviders = new Set<DatabaseSchemaMenuProvider>();

export function registerDatabaseSchemaMenuProvider(provider: DatabaseSchemaMenuProvider): () => void {
  databaseSchemaMenuProviders.add(provider);
  return () => void databaseSchemaMenuProviders.delete(provider);
}

export function databaseSchemaMenuItems(schemas: readonly DatabaseSchemaContext[]): MenuItem[] {
  return [...databaseSchemaMenuProviders].flatMap((provider) => provider(schemas));
}

/** The non-secret identity of a column node selected in the Database tool window (API 1.21). */
export interface DatabaseColumnContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  table: string;
  column: string;
  typeName: string;
  nullable: boolean;
  primaryKey: boolean;
  foreignKey: boolean;
  driver: string;
}

export type DatabaseColumnMenuProvider = (columns: readonly DatabaseColumnContext[]) => MenuItem[];
const databaseColumnMenuProviders = new Set<DatabaseColumnMenuProvider>();

export function registerDatabaseColumnMenuProvider(provider: DatabaseColumnMenuProvider): () => void {
  databaseColumnMenuProviders.add(provider);
  return () => void databaseColumnMenuProviders.delete(provider);
}

export function databaseColumnMenuItems(columns: readonly DatabaseColumnContext[]): MenuItem[] {
  return [...databaseColumnMenuProviders].flatMap((provider) => provider(columns));
}

/** The selected nodes of the Database tool window by kind, as contributors see them. */
export interface DatabaseSelection {
  sources: DatabaseSourceContext[];
  schemas: DatabaseSchemaContext[];
  tables: DatabaseTableContext[];
  columns: DatabaseColumnContext[];
}

/** The `when` keys of one selected data source, schema, table or column, `count` nodes being selected. */
export const databaseSourceWhen = (source: DatabaseSourceContext, count: number) => ({
  databaseDriver: source.driver,
  databaseObjectKind: "source",
  databaseSourceId: source.sourceId,
  databaseReadOnly: source.readOnly,
  databaseSelectionCount: count,
});
export const databaseSchemaWhen = (entry: DatabaseSchemaContext, count: number) => ({
  databaseDriver: entry.driver,
  databaseObjectKind: entry.kind,
  databaseSchema: entry.schema,
  databaseSelectionCount: count,
});
export const databaseTableWhen = (table: DatabaseTableContext, count: number) => ({
  databaseDriver: table.driver,
  databaseObjectKind: table.kind,
  databaseSchema: table.schema,
  databaseTable: table.table,
  databaseSelectionCount: count,
});
export const databaseColumnWhen = (column: DatabaseColumnContext, count: number) => ({
  databaseDriver: column.driver,
  databaseObjectKind: "column",
  databaseSchema: column.schema,
  databaseTable: column.table,
  databaseColumn: column.column,
  databaseColumnType: column.typeName,
  databaseSelectionCount: count,
});

/** The `when` keys of every node of `selection`; of the empty selection without one. */
export function databaseSelectionWhen({ sources, schemas, tables, columns }: DatabaseSelection) {
  const count = sources.length + schemas.length + tables.length + columns.length;
  if (!count) return [{ databaseDriver: "", databaseObjectKind: "", databaseSelectionCount: 0 }];
  return [
    ...sources.map((source) => databaseSourceWhen(source, count)),
    ...schemas.map((entry) => databaseSchemaWhen(entry, count)),
    ...tables.map((table) => databaseTableWhen(table, count)),
    ...columns.map((column) => databaseColumnWhen(column, count)),
  ];
}

/** A node of the Maven or Gradle tool window that belongs to a project, as contributors see it. */
export interface BuildNodeContext {
  tool: "maven" | "gradle";
  /** `project`, `phase`, `goal`, `task`, `dependency`, or a folder of the tree (`lifecycle`, `plugins`, …). */
  kind: string;
  name: string;
  /** Absolute path of the folder of the node's project. */
  projectDir: string;
  /** Absolute path of the project's `pom.xml` or build script, if any. */
  projectFile: string | null;
  /** Gradle path of the project (`:app`); null for Maven. */
  projectPath: string | null;
}

export type BuildNodeMenuProvider = (tool: BuildNodeContext["tool"], nodes: readonly BuildNodeContext[]) => MenuItem[];
const buildNodeMenuProviders = new Set<BuildNodeMenuProvider>();

export function registerBuildNodeMenuProvider(provider: BuildNodeMenuProvider): () => void {
  buildNodeMenuProviders.add(provider);
  return () => void buildNodeMenuProviders.delete(provider);
}

/** The contributed context menu entries for the selected `nodes` of the Maven or Gradle tool window. */
export function buildNodeMenuItems(tool: BuildNodeContext["tool"], nodes: readonly BuildNodeContext[]): MenuItem[] {
  return [...buildNodeMenuProviders].flatMap((provider) => provider(tool, nodes));
}

/** The `when` keys of `node`, one of `count` selected; of the empty selection without it. */
export const buildNodeWhenContext = (node: BuildNodeContext | undefined, count: number) => ({
  buildNodeKind: node?.kind ?? "",
  buildNodeName: node?.name ?? "",
  buildProjectPath: node?.projectPath ?? "",
  buildSelectionCount: count,
});

/** The argument (JSON text) of a command run on `nodes`. */
export const buildNodesArg = (nodes: readonly BuildNodeContext[]) =>
  JSON.stringify({
    nodes: nodes.map(({ tool, kind, name, projectDir, projectFile, projectPath }) => ({
      tool,
      kind,
      name,
      projectDir,
      projectFile,
      projectPath,
    })),
  });

/** 0-based lines and UTF-16 columns, named as in the plugin API's `range`. */
export interface MarkdownCodeBlockRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

/** A fenced code block rendered in Markdown Live Preview or Preview Only, as contributors see it. */
export interface MarkdownCodeBlockContext {
  /** Absolute path (or virtual URI) of the Markdown document. */
  path: string;
  /** Lowercased primary info-string token (for example `"mermaid"`, `"sql"`, or `""`). */
  language: string;
  /** Full opening-fence info string as written. */
  info: string;
  /** Body text of the code block without opening/closing fence delimiters. */
  text: string;
  /** 0-based opening fence line in the document, or null when unresolved. */
  startLine: number | null;
  /** 0-based closing fence line (inclusive) in the document, or null when unresolved. */
  endLine: number | null;
  /** Exact body range from column 0 of the first body line to column 0 of the closing fence line, or null. */
  contentRange: MarkdownCodeBlockRange | null;
  /** What every line written to `contentRange` must start with (`""` outside lists and quotes), or null when unresolved. */
  linePrefix: string | null;
  /** Whether the Markdown document is currently read-only. */
  readOnly: boolean;
  /** Surface hosting the button: `"live"` (Live Preview) or `"preview"` (Preview Only / Split preview). */
  viewMode: "live" | "preview";
}

export const MARKDOWN_CODE_BLOCK_SLOT = "markdown.codeBlock";

/** The `when` keys evaluated for each fenced code block in Markdown Live Preview and Preview Only. */
export const markdownCodeBlockWhenContext = (
  block: Pick<MarkdownCodeBlockContext, "language" | "readOnly" | "viewMode">,
) => ({
  markdownCodeBlockLang: block.language,
  markdownCodeBlockReadOnly: block.readOnly,
  markdownViewMode: block.viewMode,
});

/** The argument (JSON text) of a `markdown.codeBlock` command. */
export const markdownCodeBlockArg = (block: MarkdownCodeBlockContext) =>
  JSON.stringify({
    path: block.path,
    language: block.language,
    info: block.info,
    text: block.text,
    startLine: block.startLine,
    endLine: block.endLine,
    contentRange: block.contentRange,
    linePrefix: block.linePrefix,
    readOnly: block.readOnly,
    viewMode: block.viewMode,
  });

// ---------------------------------------------------------------------------
// Project endpoints supplied by framework features for request-path search.

export interface EndpointEntry {
  /** `GET`, `POST`, … */
  method: string;
  framework?: string;
  handler?: string;
  pluginId?: string;
  /** A matching pattern when the displayed URL loses routing information such as a catch-all. */
  matchUrl?: string;
  /** UTF-16 length of the declaration at line/col when it isn't the handler name. */
  declarationLength?: number;
  /** Class-level and method-level mapping joined; `{var}` kept. */
  url: string;
  controller: string;
  methodName: string;
  path: string;
  rel: string;
  line: number;
  col: number;
}

export interface EndpointProvider {
  id: string;
  /** Stands in until the provider of the same id loads; taking its place changes no endpoints. */
  placeholder?: boolean;
  endpoints(root: string): Promise<EndpointEntry[]>;
  /** Drops rebuildable indexes without changing the endpoints already shown. */
  releaseCaches?(): void;
}

const endpointProviders = new Map<string, EndpointProvider>();
const endpointListeners = new Set<(providersChanged: boolean) => void>();
export function onEndpointsChanged(listener: (providersChanged: boolean) => void): () => void {
  endpointListeners.add(listener);
  return () => {
    endpointListeners.delete(listener);
  };
}
/** Endpoints a provider reports, or the providers themselves, may have changed: `onEndpointsChanged` listeners ask again. */
export function endpointsChanged(providersChanged = false) {
  notifyEach(endpointListeners, (listener) => listener(providersChanged), "endpoints changed");
}

const runConfigurationsListeners = new Set<() => void>();
export function onRunConfigurationsChanged(listener: () => void): () => void {
  runConfigurationsListeners.add(listener);
  return () => {
    runConfigurationsListeners.delete(listener);
  };
}
/** A plugin's dynamic run configurations changed: `onRunConfigurationsChanged` listeners reload. */
export function runConfigurationsChanged() {
  notifyEach(runConfigurationsListeners, (listener) => listener(), "run configurations changed");
}

export function registerEndpointProvider(p: EndpointProvider): () => void {
  const replaced = endpointProviders.get(p.id);
  endpointProviders.set(p.id, p);
  if (!replaced?.placeholder) endpointsChanged(true);
  return () => {
    if (endpointProviders.get(p.id) === p) {
      endpointProviders.delete(p.id);
      endpointsChanged(true);
    }
  };
}

export function releaseEndpointCaches() {
  notifyEach(endpointProviders.values(), (provider) => provider.releaseCaches?.(), "release endpoint caches");
}

/** Endpoints of every provider, or of those `provider` accepts (by provider id). */
export async function searchEndpoints(
  root: string | null,
  provider: (id: string) => boolean = () => true,
): Promise<EndpointEntry[]> {
  if (!root) return [];
  const results = await Promise.allSettled(
    [...endpointProviders.values()].filter((p) => provider(p.id)).map(async (p) => p.endpoints(root)),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}

/**
 * The Services tool window's badge: how many of its listed services are running.
 * The run provider (another feature) keeps it current; `null` hides the badge.
 */
export const useServicesRunningCount = create<{ count: number | null }>(() => ({ count: null }));
