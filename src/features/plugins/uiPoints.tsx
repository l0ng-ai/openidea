/**
 * Client side of the plugin UI points: declarations the
 * backend validated, projected onto the workbench's own registries.
 *
 * - `menus`: editor / project view / editor tab context menus, Tools in the main menu, the
 *   toolbar above the commit message, and the Services tree's context menu and toolbar;
 * - `keymaps`: default shortcuts below the IDE's (a taken keystroke is dropped);
 * - `statusBar`: items shown before the code runs (its `set-status-item` with the same id updates them);
 * - `settings`: a page under Settings › Plugins generated from the schema;
 * - `views`: tool windows the plugin renders, or a web page of its package;
 * - `customEditors`: files opening in a plugin editor sharing the text document, in its own tab or
 *   beside the text editor;
 * - `editorPanels`: a web page at the right edge of every editor group, following its text editor;
 * - `overlays`: a web page floating over the workbench that never takes the focus;
 * - `dialogs`: a web page in a modal, resizable dialog that `views.reveal(id)` opens;
 * - `cloneSources`: an entry of the Clone Repository dialog's source list, whose page picks a repository;
 * - `fileIcons`: icons for the files a plugin knows, whatever icon theme is in use;
 * - `fileTemplates`: entries of the New menu;
 * - `commitChecks`: before-commit checks listed in Commit Options, run by the plugin's code.
 */
import { useProject } from "@/platform/project";
import type { PluginInfo } from "@/bindings";
import { registerEditorContribution } from "@/editor/api";
import { executeAction, getAction } from "@/platform/actions";
import { evaluateWhen, getContext, useContextKeys } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { isMacHost, registerExtensionBindings } from "@/platform/keymap";
import { addFileIconProvider, bumpFileIconRevision, lazyComponent, registerExternalIcons, type MenuItem } from "@/ui";
import {
  buildNodesArg,
  MARKDOWN_CODE_BLOCK_SLOT,
  buildNodeWhenContext,
  registerBuildNodeMenuProvider,
  registerDatabaseColumnMenuProvider,
  type BuildNodeContext,
  registerDatabaseSchemaMenuProvider,
  registerDatabaseSourceMenuProvider,
  registerDatabaseTableMenuProvider,
  type DatabaseColumnContext,
  type DatabaseSchemaContext,
  type DatabaseSourceContext,
  type DatabaseTableContext,
  defaultTextEditorWrapperFor,
  firstMatchedFileEditorCandidate,
  maybeEditorService,
  registerEditorKind,
  registerExternalOpenSuppression,
  firstFileEditorCandidate,
  registerFileEditorProvider,
  documentLabel,
  useDocumentLabels,
  registerDocumentLabel,
  registerCommitCheckProvider,
  registerMenuGroup,
  registerMenuSlotItem,
  registerServiceProvider,
  registerServiceSelectionItems,
  registerTextEditorWrapper,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useTextEditorWrappers,
  type ContextMenuId,
  type ContributedCommitProblem,
  type ProjectViewMenuContext,
  type RenderedDocMenuContext,
  type ServiceContext,
  type ServiceItemAction,
  type ToolWindowAnchor,
} from "@/workbench/contributions";
import { projectViewPaneId, registerProjectViewPane } from "@/workbench/projectViewPanes";
import { registerGitBranchAction } from "@/workbench/gitActions";
import { pluginsBackend } from "./backend";
import { matchesPattern } from "./fileMatch";
import { pluginIconName } from "./pluginIcon";
import { resourceWhenContext } from "./resourceContext";
import { projectMarkerIcon, type MarkerIconDecl } from "./markerIcons";
import { isGranted, usePlugins } from "./store";
import { pluginActionId } from "./points";
import { defineUiPoint } from "./projection";
import { declareStatusItem } from "./runtimeUi";
import { addEscapeBinding, escapeBindings } from "./escapeBindings";
import { defineTemplateUiPoints } from "./templatePoints";
import { registerWindowView } from "./views/viewWindows";
import {
  CUSTOM_EDITOR_KIND,
  CustomEditor,
  basename,
  customEditorDocument,
  customEditorInput,
  type CustomEditorDecl,
} from "./views/customEditor";
import {
  TABS_WRAPPER_ID,
  customEditorToolbarSlot,
  layoutActions,
  layoutWrapper,
  openTabStateForPath,
  registerTabsCustomEditor,
  revealCustomEditorTab,
} from "./views/editorLayout";
import { editorPanelUpdates, projectEditorPanel, type EditorPanelDecl } from "./views/editorPanel";
import { projectOverlay, type OverlayDecl } from "./views/overlay";
import { defineCaretEffectUiPoint } from "./views/caretEffect";
import { defineProgressBarUiPoint } from "./views/progressBar";
import { projectDialog, type DialogDecl } from "./views/dialog";
import { projectRunConfigType, type RunConfigTypeDecl } from "./views/runConfigForm";
import { projectRunAnything, type RunAnythingDecl } from "./runAnything";
import { projectUrlHandler, type UrlHandlerDecl } from "./urlHandlers";
import { registerContentActions } from "./views/contentActions";
import { pluginContentEditorDocument, pluginContentEditorIcon, pluginContentEditorTitle } from "./views/contentSession";
import { type DocumentSessionDecl, PLUGIN_CONTENT_EDITOR_KIND } from "./views/contentTab";
import { PLUGIN_LOG_EDITOR_KIND, pluginLogEditorTitle } from "./views/logEditorKind";
import {
  PLUGIN_WEB_TAB_EDITOR_KIND,
  clearWebTabs,
  registerWebTabDecl,
  resolveBuiltinTabIcon,
  type WebTabDecl,
} from "./views/webTab";
import {
  PluginWebTabEditor,
  PluginWebTabTrailing,
  canNavigatePluginWebTab,
  onClosePluginWebTab,
  pluginWebTabIcon,
  pluginWebTabTitle,
} from "./views/webTabEditor";
import { ChangeReview } from "./views/ChangeReview";
import { PluginView } from "./views/PluginView";
import { pluginServiceProvider } from "./views/serviceProvider";
import { WebView } from "./views/WebView";
import { registerLogActions } from "./views/logActions";
import { projectSettings, type SettingsDecl } from "./settings";
import { defineCloneSourceUiPoint } from "./cloneSource";

// --- menus ------------------------------------------------------------------------

interface MenuDecl {
  menu:
    | "editor.title"
    | "mainToolbar"
    | "problems.context"
    | "searchResults.context"
    | "editor.context"
    | "projectView.context"
    | "editorTab.context"
    | "viewItem.context"
    | "tools"
    | "commit.message"
    | "changes.context"
    | "git.log.changes.context"
    | "services.context"
    | "services.toolbar"
    | "database.table.context"
    | "git.branches.popup"
    | "git.branch.context"
    | "git.log.context"
    | "database.source.context"
    | "database.schema.context"
    | "database.column.context"
    | "openIn"
    | "runConsole.toolbar"
    | "customEditor.toolbar"
    | "renderedDoc.context"
    | "maven.context"
    | "maven.toolbar"
    | "gradle.context"
    | "gradle.toolbar"
    | "markdown.codeBlock";
  view?: string | null;
  command: string;
  projectViewContext?: boolean;
  primary?: boolean;
  when?: string | null;
  /** Groups the plugin's entries of one context menu under this label. */
  submenu?: string | null;
  /** The command's title in the plugin's language, when it ships one. */
  commandTitle?: string;
}

const CONTEXT_MENUS: Record<string, ContextMenuId> = {
  "editor.context": "editor",
  "problems.context": "problems",
  "searchResults.context": "searchResults",
  "projectView.context": "projectView",
  "editorTab.context": "editorTab",
  "changes.context": "changes",
  "git.log.changes.context": "gitLogChanges",
  openIn: "openIn",
  "renderedDoc.context": "renderedDoc",
};

/** Menus whose entry is tied to a file, so their `when` can test the resource keys. */
const RESOURCE_MENUS: ReadonlySet<ContextMenuId> = new Set([
  "projectView",
  "editorTab",
  "openIn",
  "editor",
  "changes",
  "gitLogChanges",
]);

const contextItems = new Map<string, { pluginId: string; decl: MenuDecl }>();
let menuSeq = 0;

/**
 * Adds `item` to `out`; the entries of one plugin that name the same
 * `submenu` are collected under it.
 */
function addGrouped(
  out: MenuItem[],
  groups: Map<string, MenuItem[]>,
  pluginId: string,
  submenu: string | null | undefined,
  item: MenuItem,
): void {
  if (!submenu) {
    out.push(item);
    return;
  }
  const key = `${pluginId}\u0000${submenu}`;
  let group = groups.get(key);
  if (!group) {
    group = [];
    groups.set(key, group);
    out.push({ kind: "item", label: submenu, verbatim: true, submenu: group });
  }
  group.push(item);
}

/** A submenu holding one visible entry gains nothing from nesting. */
function flattenSingleGroups(items: MenuItem[]): MenuItem[] {
  return items.map((item) =>
    item.kind !== "action" && "submenu" in item && item.submenu?.length === 1 ? item.submenu[0]! : item,
  );
}

/** Plugin items of a context menu: their command's action with the menu's file as argument. */
export function pluginMenuItems(
  menu: ContextMenuId,
  paths: readonly string[],
  position?: { line: number; column: number },
  dirs?: readonly boolean[],
  projectView?: ProjectViewMenuContext,
  renderedDoc?: RenderedDocMenuContext,
): MenuItem[] {
  if ((menu === "changes" || menu === "gitLogChanges") && !paths.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const resource = RESOURCE_MENUS.has(menu) ? resourceWhenContext(paths, dirs) : undefined;
  const evalCtx =
    resource || projectView || renderedDoc
      ? {
          ...getContext(),
          ...resource,
          ...(renderedDoc && {
            editorRenderedDoc: true,
            editorRenderedDocTranslated: renderedDoc.translated,
          }),
          ...(projectView && {
            projectViewId: projectView.viewId,
            projectViewNodeKind: projectView.nodes[0]?.kind,
          }),
        }
      : undefined;
  for (const { pluginId, decl } of contextItems.values()) {
    if (CONTEXT_MENUS[decl.menu] !== menu || !evaluateWhen(decl.when ?? undefined, evalCtx)) continue;
    if (projectView && !paths.length && !decl.projectViewContext) continue;
    const action = pluginActionId(pluginId, decl.command);
    if (!getAction(action)) continue;
    // The editor menu runs with the focused editor; rendered documentation and the
    // others get the menu's context as their command argument.
    const arg =
      menu === "renderedDoc" && renderedDoc
        ? JSON.stringify(renderedDoc)
        : decl.projectViewContext && projectView
          ? { projectView, paths: [...paths] }
          : { path: paths[0], paths: [...paths], ...(position ?? {}) };
    addGrouped(out, groups, pluginId, decl.submenu, {
      kind: "action",
      action,
      arg: menu === "editor" ? undefined : arg,
    });
  }
  return flattenSingleGroups(out);
}

/** Plugin entries of a view item's context menu, with the item key as argument. */
export function pluginViewItemMenuItems(pluginId: string, view: string, key: string): MenuItem[] {
  const ctx = { ...getContext(), viewItem: key, viewItemKind: key.split(":")[0] };
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  for (const { pluginId: owner, decl } of contextItems.values()) {
    if (owner !== pluginId || decl.menu !== "viewItem.context" || decl.view !== view) continue;
    if (!evaluateWhen(decl.when ?? undefined, ctx)) continue;
    const action = pluginActionId(pluginId, decl.command);
    if (!getAction(action)) continue;
    addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg: key });
  }
  return flattenSingleGroups(out);
}

/** Database table menu commands (API 1.20); the right-clicked table is included in selection by the Database tree. */
export function pluginDatabaseTableMenuItems(tables: readonly DatabaseTableContext[]): MenuItem[] {
  if (!tables.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  // Explicitly pick non-secret fields; never forward a DataSource or DbNode.
  const arg = JSON.stringify({
    tables: tables.map(({ sourceId, catalog, schema, table, kind, driver }) => ({
      sourceId,
      catalog,
      schema,
      table,
      kind,
      driver,
    })),
  });
  for (const { pluginId, decl } of contextItems.values()) {
    if (decl.menu !== "database.table.context") continue;
    if (
      !tables.every((table) =>
        evaluateWhen(decl.when ?? undefined, {
          ...getContext(),
          databaseDriver: table.driver,
          databaseObjectKind: table.kind,
          databaseSchema: table.schema,
          databaseTable: table.table,
          databaseSelectionCount: tables.length,
        }),
      )
    )
      continue;
    const action = pluginActionId(pluginId, decl.command);
    if (getAction(action)) addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  }
  return flattenSingleGroups(out);
}

registerDatabaseTableMenuProvider(pluginDatabaseTableMenuItems);

/** Database source menu commands (API 1.21). */
export function pluginDatabaseSourceMenuItems(sources: readonly DatabaseSourceContext[]): MenuItem[] {
  if (!sources.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const arg = JSON.stringify({
    sources: sources.map(({ sourceId, name, driver, readOnly }) => ({ sourceId, name, driver, readOnly })),
  });
  for (const { pluginId, decl } of contextItems.values()) {
    if (decl.menu !== "database.source.context") continue;
    if (
      !sources.every((source) =>
        evaluateWhen(decl.when ?? undefined, {
          ...getContext(),
          databaseDriver: source.driver,
          databaseObjectKind: "source",
          databaseSourceId: source.sourceId,
          databaseReadOnly: source.readOnly,
          databaseSelectionCount: sources.length,
        }),
      )
    )
      continue;
    const action = pluginActionId(pluginId, decl.command);
    if (getAction(action)) addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  }
  return flattenSingleGroups(out);
}

registerDatabaseSourceMenuProvider(pluginDatabaseSourceMenuItems);

/** Database/schema menu commands (API 1.21). */
export function pluginDatabaseSchemaMenuItems(schemas: readonly DatabaseSchemaContext[]): MenuItem[] {
  if (!schemas.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const arg = JSON.stringify({
    schemas: schemas.map(({ sourceId, catalog, schema, kind, driver }) => ({
      sourceId,
      catalog,
      schema,
      kind,
      driver,
    })),
  });
  for (const { pluginId, decl } of contextItems.values()) {
    if (decl.menu !== "database.schema.context") continue;
    if (
      !schemas.every((entry) =>
        evaluateWhen(decl.when ?? undefined, {
          ...getContext(),
          databaseDriver: entry.driver,
          databaseObjectKind: entry.kind,
          databaseSchema: entry.schema,
          databaseSelectionCount: schemas.length,
        }),
      )
    )
      continue;
    const action = pluginActionId(pluginId, decl.command);
    if (getAction(action)) addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  }
  return flattenSingleGroups(out);
}

registerDatabaseSchemaMenuProvider(pluginDatabaseSchemaMenuItems);

/** Database column menu commands (API 1.21). */
export function pluginDatabaseColumnMenuItems(columns: readonly DatabaseColumnContext[]): MenuItem[] {
  if (!columns.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const arg = JSON.stringify({
    columns: columns.map(
      ({ sourceId, catalog, schema, table, column, typeName, nullable, primaryKey, foreignKey, driver }) => ({
        sourceId,
        catalog,
        schema,
        table,
        column,
        typeName,
        nullable,
        primaryKey,
        foreignKey,
        driver,
      }),
    ),
  });
  for (const { pluginId, decl } of contextItems.values()) {
    if (decl.menu !== "database.column.context") continue;
    if (
      !columns.every((col) =>
        evaluateWhen(decl.when ?? undefined, {
          ...getContext(),
          databaseDriver: col.driver,
          databaseObjectKind: "column",
          databaseSchema: col.schema,
          databaseTable: col.table,
          databaseColumn: col.column,
          databaseColumnType: col.typeName,
          databaseSelectionCount: columns.length,
        }),
      )
    )
      continue;
    const action = pluginActionId(pluginId, decl.command);
    if (getAction(action)) addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  }
  return flattenSingleGroups(out);
}

registerDatabaseColumnMenuProvider(pluginDatabaseColumnMenuItems);

/** Maven / Gradle tool window context menu commands (API 1.26). */
export function pluginBuildNodeMenuItems(
  tool: BuildNodeContext["tool"],
  nodes: readonly BuildNodeContext[],
): MenuItem[] {
  if (!nodes.length) return [];
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const arg = buildNodesArg(nodes);
  for (const { pluginId, decl } of contextItems.values()) {
    if (decl.menu !== `${tool}.context`) continue;
    const holds = (node: BuildNodeContext) =>
      evaluateWhen(decl.when ?? undefined, { ...getContext(), ...buildNodeWhenContext(node, nodes.length) });
    if (!nodes.every(holds)) continue;
    const action = pluginActionId(pluginId, decl.command);
    if (getAction(action)) addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  }
  return flattenSingleGroups(out);
}

registerBuildNodeMenuProvider(pluginBuildNodeMenuItems);

/** The when keys of one selected service. */
export function serviceWhenContext(service: ServiceContext, count: number) {
  return {
    ...getContext(),
    serviceProvider: service.provider,
    serviceKind: service.kind,
    serviceId: service.id,
    serviceName: service.name,
    serviceRunning: service.running,
    runConfigurationId: service.runConfigurationId ?? "",
    serviceSelectionCount: count,
  };
}

/** The command's argument (JSON text, as a plugin command's argument is a string): the selected services. */
export const servicesArg = (services: readonly ServiceContext[]) =>
  JSON.stringify({
    services: services.map((s) => ({
      provider: s.provider,
      id: s.id,
      kind: s.kind,
      name: s.name,
      running: s.running,
      runConfigurationId: s.runConfigurationId ?? null,
    })),
  });

/** Plugin entries of `services.context` / `services.toolbar` whose `when` holds for every selected service. */
function serviceEntries(menu: "services.context" | "services.toolbar", services: readonly ServiceContext[]) {
  return [...contextItems.values()].flatMap(({ pluginId, decl }) => {
    if (decl.menu !== menu) return [];
    if (!services.every((s) => evaluateWhen(decl.when ?? undefined, serviceWhenContext(s, services.length)))) return [];
    const action = pluginActionId(pluginId, decl.command);
    return getAction(action) ? [{ pluginId, decl, action }] : [];
  });
}

export function pluginServiceMenuItems(services: readonly ServiceContext[]): MenuItem[] {
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  const arg = servicesArg(services);
  for (const { pluginId, decl, action } of serviceEntries("services.context", services))
    addGrouped(out, groups, pluginId, decl.submenu, { kind: "action", action, arg });
  return flattenSingleGroups(out);
}

export function pluginServiceActions(services: readonly ServiceContext[]): ServiceItemAction[] {
  const arg = servicesArg(services);
  return serviceEntries("services.toolbar", services).map(({ pluginId, action }) => {
    const a = getAction(action)!;
    const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
    return {
      id: action,
      title: a.title,
      icon: a.icon ?? pluginIconName(pluginId, plugin?.icon ?? null),
      run: () => void executeAction(action, arg),
    };
  });
}

function projectMenu(pluginId: string, decl: MenuDecl, plugin: PluginInfo): () => void {
  if (decl.menu === "git.branches.popup" || decl.menu === "git.branch.context" || decl.menu === "git.log.context") {
    const id = pluginActionId(pluginId, decl.command);
    return registerGitBranchAction(decl.menu, {
      id,
      pluginId,
      // For `git.log.context`, leave `title` unset unless localized via `commandTitle` so
      // `gitLogContextActions` reads the live `action.title` if the command is retitled or reloaded.
      title: decl.menu === "git.log.context" ? decl.commandTitle : (decl.commandTitle ?? getAction(id)?.title),
      when: decl.when ?? undefined,
      submenu: decl.submenu ?? undefined,
    });
  }
  if (decl.menu === "tools") {
    const action = pluginActionId(pluginId, decl.command);
    const title = decl.commandTitle ?? getAction(action)?.title ?? `${plugin.name}: ${decl.command}`;
    return registerMenuSlotItem("pluginTools", { action, label: title, verbatim: true });
  }
  if (decl.menu === "customEditor.toolbar" && decl.view) {
    const action = pluginActionId(pluginId, decl.command);
    const label = decl.commandTitle ?? getAction(action)?.title ?? `${plugin.name}: ${decl.command}`;
    return registerMenuSlotItem(customEditorToolbarSlot(pluginId, decl.view), {
      action,
      label,
      verbatim: true,
      icon: getAction(action)?.icon ?? pluginIconName(pluginId, plugin.icon),
      when: decl.when ?? null,
    });
  }
  if (
    decl.menu === "commit.message" ||
    decl.menu === "editor.title" ||
    decl.menu === "mainToolbar" ||
    decl.menu === "runConsole.toolbar" ||
    decl.menu === "maven.toolbar" ||
    decl.menu === "gradle.toolbar"
  ) {
    const action = pluginActionId(pluginId, decl.command);
    const label = decl.commandTitle ?? getAction(action)?.title ?? `${plugin.name}: ${decl.command}`;
    return registerMenuSlotItem(decl.menu === "commit.message" ? "commitMessage" : decl.menu, {
      action,
      label,
      verbatim: true,
      icon: getAction(action)?.icon ?? pluginIconName(pluginId, plugin.icon),
      when: decl.when ?? null,
    });
  }
  if (decl.menu === "markdown.codeBlock") return projectCodeBlockMenu(pluginId, decl, plugin);
  const key = `${++menuSeq}`;
  contextItems.set(key, { pluginId, decl });
  return () => void contextItems.delete(key);
}

/** A button on Markdown code blocks, while `editor.read` is granted: its command gets the block's text. */
function projectCodeBlockMenu(pluginId: string, decl: MenuDecl, plugin: PluginInfo): () => void {
  const action = pluginActionId(pluginId, decl.command);
  let remove: (() => void) | null = null;
  const refresh = () => {
    const show = isGranted(pluginId, "editor.read");
    if (show === !!remove) return;
    if (!show) {
      remove?.();
      remove = null;
      return;
    }
    remove = registerMenuSlotItem(MARKDOWN_CODE_BLOCK_SLOT, {
      action,
      label: decl.commandTitle ?? getAction(action)?.title ?? `${plugin.name}: ${decl.command}`,
      verbatim: true,
      icon: getAction(action)?.icon ?? pluginIconName(pluginId, plugin.icon),
      when: decl.when ?? null,
      primary: decl.primary,
    });
  };
  const offPlugins = usePlugins.subscribe(refresh);
  refresh();
  return () => {
    offPlugins();
    remove?.();
  };
}

// --- commit checks ----------------------------------------------------------------

interface CommitCheckDecl {
  id: string;
  title: string;
}

/** Declared before-commit checks by `<plugin id>/<check id>`. */
const commitChecks = new Map<string, { pluginId: string; check: string; title: string }>();
let unregisterCommitChecks: (() => void) | null = null;

/** (Re)publishes the checks, so Commit Options sees the change. */
function publishCommitChecks() {
  unregisterCommitChecks?.();
  unregisterCommitChecks = null;
  if (!commitChecks.size) return;
  const snapshot = [...commitChecks.entries()];
  unregisterCommitChecks = registerCommitCheckProvider({
    checks: () => snapshot.map(([key, c]) => ({ key, title: c.title })),
    run: async (selection, keys) => {
      const refs = keys.flatMap((k) => {
        const c = commitChecks.get(k);
        return c ? [{ pluginId: c.pluginId, check: c.check }] : [];
      });
      const results = await pluginsBackend()
        .commitChecks(selection, refs)
        .catch((e: unknown) =>
          refs.map((r) => ({
            ...r,
            title: commitChecks.get(`${r.pluginId}/${r.check}`)?.title ?? r.check,
            problems: [],
            error: e instanceof Error ? e.message : String(e),
          })),
        );
      return results.flatMap((r): ContributedCommitProblem[] =>
        r.error !== null
          ? [{ title: r.title, message: couldNotRun(r.error) }]
          : r.problems.map((p) => ({
              title: r.title,
              message: p.message,
              path: p.path ?? undefined,
              line: p.range?.start.line,
            })),
      );
    },
  });
}

const couldNotRun = (reason: string) => tx`The check could not run: ${reason}`;

function projectCommitCheck(pluginId: string, decl: CommitCheckDecl): () => void {
  const key = `${pluginId}/${decl.id}`;
  commitChecks.set(key, { pluginId, check: decl.id, title: decl.title });
  publishCommitChecks();
  return () => {
    commitChecks.delete(key);
    publishCommitChecks();
  };
}

// --- keymaps ----------------------------------------------------------------------

interface KeymapDecl {
  command: string;
  key: string;
  mac?: string | null;
  /** With an Escape binding (API 1.10). */
  when?: string | null;
}

// --- status bar -------------------------------------------------------------------

interface StatusDecl {
  id: string;
  text?: string;
  icon?: string | null;
  iconDark?: string | null;
  tooltip?: string | null;
  command?: string | null;
  align: "left" | "right";
  priority: number;
  /** API 1.26: while false the item is not shown. */
  when?: string | null;
}

function projectStatusBar(pluginId: string, decl: StatusDecl, plugin: PluginInfo | undefined): () => void {
  if (!decl.when) return declareDeclaredStatusBar(pluginId, decl, plugin);
  let dispose = () => {};
  let visible = false;
  const refresh = () => {
    const next = evaluateWhen(decl.when ?? undefined);
    if (next === visible) return;
    dispose();
    visible = next;
    dispose = next ? declareDeclaredStatusBar(pluginId, decl, plugin) : () => {};
  };
  const unsubscribe = useContextKeys.subscribe(refresh);
  refresh();
  return () => {
    unsubscribe();
    dispose();
  };
}

function declareDeclaredStatusBar(pluginId: string, decl: StatusDecl, plugin: PluginInfo | undefined): () => void {
  let disposed = false;
  const initialIcon = decl.icon
    ? decl.icon.endsWith(".svg")
      ? pluginIconName(pluginId, plugin?.icon ?? null)
      : decl.icon
    : undefined;
  const reg = declareStatusItem(pluginId, decl.id, {
    item: { text: decl.text ?? "", tooltip: decl.tooltip ?? null, command: decl.command ?? null },
    icon: initialIcon,
    align: decl.align,
    priority: decl.priority,
  });
  if (decl.icon?.endsWith(".svg")) {
    const prefix = `statusBarIcon/${decl.id}/`;
    void pluginsBackend()
      .assets(pluginId, prefix)
      .then((assets) => {
        if (disposed) return;
        const light = assets.find(([id]) => id === `${prefix}light`)?.[1];
        if (!light) return;
        const dark = assets.find(([id]) => id === `${prefix}dark`)?.[1];
        reg.setIcon(pluginIconName(pluginId, { light, dark: dark ?? null }));
      })
      .catch((e: unknown) => console.warn(`plugin ${pluginId}: statusBar icon ${decl.id}`, e));
  }
  return () => {
    disposed = true;
    reg.dispose();
  };
}

// --- settings ---------------------------------------------------------------------

export { withPluginSetting } from "./settings";

// --- views and custom editors -----------------------------------------------------

interface ViewDecl {
  id: string;
  title: string;
  icon?: string | null;
  location: ToolWindowAnchor | "services";
  detail?: boolean;
  review?: boolean;
  reviewInEditor?: boolean;
  reviewGeneration?: string;
  header?: "default" | "none" | null;
  web?: string;
  group?: string | null;
  when?: string | null;
}

interface FileIconDecl {
  id: string;
  patterns: string[];
  /** A dark-theme variant was given. */
  dark: boolean;
  revision?: string;
}

/** Registers a plugin's file icon (fetched first) and resolves matching files to it. */
function projectFileIcon(pluginId: string, decl: FileIconDecl): () => void {
  let disposed = false;
  let undo = () => {};
  const name = `ext:fileIcon/${pluginId}/${decl.id}`;
  void pluginsBackend()
    .assets(pluginId, `fileIcon/${decl.id}/`)
    .then((assets) => {
      if (disposed) return;
      const svg = (variant: string) => assets.find(([id]) => id === `fileIcon/${decl.id}/${variant}`)?.[1];
      const light = svg("light");
      if (!light) return;
      const dark = svg("dark");
      const unregister = registerExternalIcons(
        dark
          ? [
              [name, light],
              [`${name}_dark`, dark],
            ]
          : [[name, light]],
      );
      const remove =
        decl.patterns.length > 0
          ? addFileIconProvider((file) => (decl.patterns.some((p) => matchesPattern(p, file)) ? name : null))
          : (bumpFileIconRevision(), () => bumpFileIconRevision());
      undo = () => {
        remove();
        unregister();
      };
    })
    .catch((e: unknown) => console.warn(`plugin ${pluginId}: file icon ${decl.id}`, e));
  return () => {
    disposed = true;
    undo();
  };
}

function projectView(pluginId: string, decl: ViewDecl, index: number): () => void {
  const initialIcon = decl.icon?.endsWith(".svg") ? "plugin" : (decl.icon ?? "plugin");
  let disposed = false;
  let unregisterIcon = () => {};
  const itemMenu = (key: string) => pluginViewItemMenuItems(pluginId, decl.id, key);
  let setIcon: (icon: string) => void;
  let undo: () => void;
  if (decl.location === "services") {
    let icon = initialIcon;
    let remove = () => {};
    let visible = false;
    const refresh = () => {
      const next = evaluateWhen(decl.when ?? undefined);
      if (next === visible) return;
      remove();
      visible = next;
      remove = next ? registerServiceProvider(pluginServiceProvider(pluginId, decl, icon, itemMenu)) : () => {};
    };
    const unsubscribe = useContextKeys.subscribe(refresh);
    refresh();
    setIcon = (next) => {
      icon = next;
      if (visible) {
        remove();
        visible = false;
        refresh();
      }
    };
    undo = () => {
      unsubscribe();
      remove();
    };
  } else {
    const registration = registerWindowView(
      pluginId,
      { ...decl, location: decl.location },
      initialIcon,
      () =>
        decl.web ? (
          <WebView
            pluginId={pluginId}
            view={decl.id}
            label={decl.title}
            header={decl.header === "none" ? "none" : "default"}
          />
        ) : decl.review ? (
          <ChangeReview
            key={decl.reviewGeneration}
            reviewInEditor={decl.reviewInEditor}
            pluginId={pluginId}
            view={decl.id}
            label={decl.title}
            itemMenu={itemMenu}
          />
        ) : (
          <PluginView pluginId={pluginId} view={decl.id} detail={decl.detail} label={decl.title} itemMenu={itemMenu} />
        ),
      index,
    );
    setIcon = registration.setIcon;
    undo = registration.dispose;
  }
  if (decl.icon?.endsWith(".svg")) {
    void pluginsBackend()
      .assets(pluginId, `viewIcon/${decl.id}`)
      .then((assets) => {
        if (disposed) return;
        const svg = assets.find(([id]) => id === `viewIcon/${decl.id}`)?.[1];
        if (!svg) return;
        const name = `ext:${pluginId}/view-${decl.id}`;
        unregisterIcon = registerExternalIcons([[name, svg]]);
        setIcon(name);
      })
      .catch((e: unknown) => console.warn(`plugin ${pluginId}: view icon ${decl.id}`, e));
  }
  return () => {
    disposed = true;
    undo();
    unregisterIcon();
  };
}

/** Registers the client side of the P7 points; returns their disposer. */
export function defineViewUiPoints(): () => void {
  const disposers = [
    defineUiPoint<MenuDecl>("menus", {
      title: "Menus",
      project: ({ pluginId, decl }, { plugin }) => projectMenu(pluginId, decl, plugin),
    }),
    defineUiPoint<{ command: string; commands: string[] }>("toolsSubmenus", {
      project: ({ pluginId, decl }) => {
        const slot = `pluginTools/${pluginActionId(pluginId, decl.command)}`;
        const dispose = decl.commands.map((id) =>
          registerMenuSlotItem(slot, { action: pluginActionId(pluginId, id), label: id, verbatim: true }),
        );
        return () => dispose.forEach((off) => off());
      },
    }),
    defineUiPoint<KeymapDecl>("keymaps", {
      title: "Shortcuts",
      project: ({ pluginId, decl }) =>
        // Escape (only ever with `when`) is the editor's last Escape handler, not a shortcut.
        decl.key === "Escape" && decl.when
          ? addEscapeBinding(pluginActionId(pluginId, decl.command), decl.when)
          : registerExtensionBindings(pluginActionId(pluginId, decl.command), [
              isMacHost() ? (decl.mac ?? decl.key) : decl.key,
            ]),
    }),
    defineUiPoint<StatusDecl>("statusBar", {
      title: "Status Bar Items",
      project: ({ pluginId, decl }, { plugin }) => projectStatusBar(pluginId, decl, plugin),
    }),
    defineUiPoint<SettingsDecl>("settings", {
      title: "Settings",
      project: ({ pluginId, decl }) => projectSettings(pluginId, decl),
    }),
    defineUiPoint<ViewDecl>("views", {
      orderSensitive: true,
      title: "Tool Windows",
      project: ({ pluginId, decl }, { index }) => projectView(pluginId, decl, index),
    }),
    defineCloneSourceUiPoint(),
    defineUiPoint<DocumentSessionDecl>("documentSessions", {
      project: ({ pluginId, decl }) => {
        if (!decl.label) return () => {};
        const { editor, setting, suffix } = decl.label;
        return registerDocumentLabel("plugin." + pluginId + "." + editor, { pluginId, setting, suffix });
      },
    }),
    defineUiPoint<CustomEditorDecl>("customEditors", {
      title: "Editors",
      project: ({ pluginId, decl }) => {
        const matches = (path: string) => decl.patterns.some((p) => matchesPattern(p, basename(path)));
        const beside = decl.layout === "split" || decl.layout === "preview";
        const tabs = decl.layout === "tabs";
        const editorId = `plugin.${pluginId}.${decl.id}`;
        // `split`/`preview`/`tabs` wrap the text editor the file opens in; `tab` opens its own tab.
        // Default-priority editors beat Settings › Files opened in associated applications.
        const suppressExternal =
          decl.priority === "default" ? registerExternalOpenSuppression(editorId, matches) : () => {};
        const provider = beside
          ? registerTextEditorWrapper({
              id: editorId,
              title: decl.title,
              verbatimTitle: true,
              optionOnly: decl.priority !== "default",
              matches,
              component: layoutWrapper(pluginId, decl),
              tabActions: layoutActions(pluginId, decl),
            })
          : decl.priority !== "default"
            ? () => {}
            : tabs
              ? registerTabsCustomEditor(pluginId, decl, matches)
              : registerFileEditorProvider({
                  id: editorId,
                  order: 40,
                  matches,
                  resolve: (path) => customEditorInput(pluginId, decl, path),
                });
        openWith.set(`${pluginId}/${decl.id}`, { pluginId, decl, matches });
        return () => {
          suppressExternal();
          provider();
          openWith.delete(`${pluginId}/${decl.id}`);
        };
      },
    }),
    registerEditorContribution({ id: "plugins.editorPanels", extensions: () => editorPanelUpdates }),
    registerEditorContribution({ id: "plugins.escapeBindings", extensions: () => escapeBindings }),
    defineUiPoint<EditorPanelDecl>("editorPanels", {
      title: "Editor Panels",
      project: ({ pluginId, decl }) => projectEditorPanel(pluginId, decl),
    }),
    defineUiPoint<OverlayDecl>("overlays", {
      title: "Overlays",
      project: ({ pluginId, decl }) => projectOverlay(pluginId, decl),
    }),
    defineProgressBarUiPoint(),
    defineCaretEffectUiPoint(),
    defineUiPoint<DialogDecl>("dialogs", {
      title: "Dialogs",
      project: ({ pluginId, decl }) => projectDialog(pluginId, decl),
    }),
    defineUiPoint<WebTabDecl>("webTabs", {
      title: "Web Tabs",
      project: ({ pluginId, decl }) => projectWebTab(pluginId, decl),
    }),
    defineUiPoint<RunConfigTypeDecl>("runConfigTypes", {
      title: "Run Configuration Types",
      project: ({ pluginId, decl }) => projectRunConfigType(pluginId, decl),
    }),
    defineUiPoint<RunAnythingDecl>("runAnything", {
      title: "Run Anything",
      project: ({ pluginId, decl }) => projectRunAnything(pluginId, decl),
    }),
    defineUiPoint<{ id: string; title: string; weight?: number }>("projectViewPanes", {
      title: "Project Views",
      project: ({ pluginId, decl }) =>
        registerProjectViewPane({
          id: projectViewPaneId(pluginId, decl.id),
          title: decl.title,
          weight: decl.weight ?? 0,
          modifyChildren: (parent, children, settings, signal) =>
            pluginsBackend().projectViewModify(pluginId, decl.id, parent, children, JSON.stringify(settings), signal),
        }),
    }),
    defineUiPoint<MarkerIconDecl>("markerIcons", {
      title: "Marker Icons",
      project: ({ pluginId, decl }) => projectMarkerIcon(pluginId, decl),
    }),
    defineUiPoint<FileIconDecl>("fileIcons", {
      title: "File Icons",
      project: ({ pluginId, decl }) => projectFileIcon(pluginId, decl),
    }),
    defineUiPoint<CommitCheckDecl>("commitChecks", {
      title: "Commit Checks",
      project: ({ pluginId, decl }) => projectCommitCheck(pluginId, decl),
    }),
    defineUiPoint<UrlHandlerDecl>("urlHandlers", {
      title: "URL Handlers",
      project: (item) => projectUrlHandler(item),
    }),
    defineTemplateUiPoints(),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

/** Custom editors by `plugin/id`, for Open With. */
const openWith = new Map<string, { pluginId: string; decl: CustomEditorDecl; matches: (path: string) => boolean }>();

function projectWebTab(pluginId: string, decl: WebTabDecl): () => void {
  let disposed = false;
  let unregisterIcon = () => {};
  const initialIcon = decl.icon?.endsWith(".svg") ? "plugin" : (resolveBuiltinTabIcon(decl.icon) ?? "plugin");
  const reg = registerWebTabDecl(pluginId, decl, initialIcon);
  if (decl.icon?.endsWith(".svg")) {
    const prefix = `webTabIcon/${decl.id}/`;
    void pluginsBackend()
      .assets(pluginId, prefix)
      .then((assets) => {
        if (disposed) return;
        const light = assets.find(([id]) => id === `${prefix}light`)?.[1];
        if (!light) return;
        const dark = assets.find(([id]) => id === `${prefix}dark`)?.[1];
        const name = `ext:${pluginId}/webTab-${decl.id}`;
        unregisterIcon = registerExternalIcons(
          dark
            ? [
                [name, light],
                [`${name}_dark`, dark],
              ]
            : [[name, light]],
        );
        reg.setIcon(name);
      })
      .catch((e: unknown) => console.warn(`plugin ${pluginId}: webTab icon ${decl.id}`, e));
  }
  return () => {
    disposed = true;
    unregisterIcon();
    reg.dispose();
    clearWebTabs(pluginId, decl.id);
  };
}

/** One-time registrations behind the points: the editor kind and the context menu group. */
export function startViewUi(
  openInput: (input: ReturnType<typeof customEditorInput>) => void,
  openTextFile: (path: string) => void | Promise<void> = (path) =>
    maybeEditorService()?.openFile(path, { asText: true, focus: true }),
): () => void {
  const disposers = [
    registerLogActions(),
    registerContentActions(),
    registerEditorKind({
      kind: CUSTOM_EDITOR_KIND,
      component: CustomEditor,
      title: (input) =>
        documentLabel(
          input.path ?? input.key,
          basename(input.path ?? input.key),
          useDocumentLabels.getState().providers,
          useProject.getState().settings?.plugins,
        ),
      icon: () => "db-table",
      restorable: true,
      document: customEditorDocument,
    }),
    registerEditorKind({
      kind: PLUGIN_LOG_EDITOR_KIND,
      component: lazyComponent(() => import("./views/logEditor").then((m) => m.PluginLogEditor)),
      keepAlive: true,
      title: pluginLogEditorTitle,
      icon: () => "file-log",
    }),
    registerEditorKind({
      kind: PLUGIN_CONTENT_EDITOR_KIND,
      component: lazyComponent(() => import("./views/contentEditor").then((m) => m.PluginContentEditor)),
      keepAlive: true,
      restorable: true,
      title: pluginContentEditorTitle,
      icon: pluginContentEditorIcon,
      document: pluginContentEditorDocument,
    }),
    registerEditorKind({
      kind: PLUGIN_WEB_TAB_EDITOR_KIND,
      component: PluginWebTabEditor,
      keepAlive: true,
      restorable: true,
      title: pluginWebTabTitle,
      icon: pluginWebTabIcon,
      trailing: (input) => <PluginWebTabTrailing input={input} />,
      canNavigate: canNavigatePluginWebTab,
      onClose: onClosePluginWebTab,
    }),
    registerServiceSelectionItems({ id: "plugins", menu: pluginServiceMenuItems, actions: pluginServiceActions }),
    registerMenuGroup({
      id: "plugins",
      menus: [
        "editor",
        "projectView",
        "editorTab",
        "changes",
        "gitLogChanges",
        "problems",
        "searchResults",
        "openIn",
        "renderedDoc",
      ],
      order: 90,
      virtualProjectFolders: true,
      items: (menu, ctx) => {
        const items = pluginMenuItems(
          menu,
          ctx.paths,
          ctx.line === undefined ? undefined : { line: ctx.line, column: ctx.column ?? 0 },
          ctx.dirs,
          menu === "projectView" ? ctx.projectView : undefined,
          menu === "renderedDoc" ? ctx.renderedDoc : undefined,
        );
        const path = ctx.paths[0];
        if ((menu === "projectView" || menu === "editorTab") && path && !ctx.dirs?.[0]) {
          const editors = [...openWith.values()].filter((e) => e.matches(path));
          if (editors.length) {
            const { wrappers, overrides } = useTextEditorWrappers.getState();
            const builtinWrappers = [...wrappers.values()].filter(
              (w) => w.fallback && w.title && (w.matchesOpenWith ? w.matchesOpenWith(path) : w.matches(path)),
            );
            const [only] = editors;
            const onlyId = only ? `plugin.${only.pluginId}.${only.decl.id}` : null;
            const defaultIsFileProvider = !!firstMatchedFileEditorCandidate(path);
            const opensDirectly =
              editors.length === 1 &&
              builtinWrappers.length === 0 &&
              !!only &&
              (only.decl.layout === "split" || only.decl.layout === "preview"
                ? !defaultIsFileProvider && defaultTextEditorWrapperFor(wrappers, path)?.id === onlyId
                : only.decl.layout === "tabs"
                  ? !defaultIsFileProvider &&
                    only.decl.priority === "default" &&
                    defaultTextEditorWrapperFor(wrappers, path)?.id === TABS_WRAPPER_ID
                  : firstFileEditorCandidate(path) === onlyId);
            if (!opensDirectly) {
              const { activeIsCustomTab, textTabOpen } = openTabStateForPath(path);
              const activeWrapper =
                !activeIsCustomTab && (textTabOpen || !defaultIsFileProvider)
                  ? textEditorWrapperFor(wrappers, path, false, overrides)
                  : undefined;
              const activeWrapperId = activeWrapper?.id;
              const submenu: MenuItem[] = editors.map((e) => {
                const editorId = `plugin.${e.pluginId}.${e.decl.id}`;
                const beside = e.decl.layout === "split" || e.decl.layout === "preview";
                const tabs = e.decl.layout === "tabs" && e.decl.priority === "default";
                if (beside) {
                  return {
                    label: e.decl.title,
                    verbatim: true,
                    ...(activeWrapperId ? { checked: activeWrapperId === editorId } : {}),
                    run: () => {
                      setTextEditorWrapperOverride(path, editorId);
                      void Promise.resolve(openTextFile(path)).catch(() => {});
                    },
                  };
                }
                if (tabs) {
                  return {
                    label: e.decl.title,
                    verbatim: true,
                    ...(activeWrapperId ? { checked: activeWrapperId === TABS_WRAPPER_ID } : {}),
                    run: () => {
                      setTextEditorWrapperOverride(path, TABS_WRAPPER_ID);
                      void Promise.resolve(openTextFile(path))
                        .then(() => revealCustomEditorTab(e.pluginId, e.decl.id, path))
                        .catch(() => {});
                    },
                  };
                }
                return {
                  label: e.decl.title,
                  verbatim: true,
                  run: () => openInput(customEditorInput(e.pluginId, e.decl, path)),
                };
              });
              const defaultWrapper = defaultTextEditorWrapperFor(wrappers, path);
              if (builtinWrappers.length) {
                submenu.push({ kind: "separator" });
                for (const w of builtinWrappers) {
                  submenu.push({
                    label: w.verbatimTitle ? w.title! : tx(w.title!),
                    verbatim: true,
                    ...(activeWrapperId ? { checked: activeWrapperId === w.id } : {}),
                    run: () => {
                      setTextEditorWrapperOverride(path, w.id);
                      void Promise.resolve(openTextFile(path))
                        .then(() => w.onSelected?.(path))
                        .catch(() => {});
                    },
                  });
                }
              } else if (activeWrapper?.optionOnly && (!defaultWrapper || defaultWrapper.fallback)) {
                submenu.push(
                  { kind: "separator" },
                  {
                    label: tx("Open as Text"),
                    verbatim: true,
                    run: () => {
                      setTextEditorWrapperOverride(path, null);
                      void Promise.resolve(openTextFile(path)).catch(() => {});
                    },
                  },
                );
              }
              items.push({ label: tx("Open With"), submenu });
            }
          }
        }
        return items;
      },
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
