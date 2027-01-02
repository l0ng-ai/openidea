/**
 * Settings dialog state. Edits are staged per (scope, key) and only written on
 * Apply / OK as one `settingsSet(scope, key, json)` call per changed key, like
 * IDEA's Configurable `isModified` / `apply` / `reset` cycle.
 */
import { create } from "zustand";
import { executeAction, overrideActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { call, callDesktop, commands, isTauri, type DeploymentSettings, type Settings } from "@/platform/ipc";
import {
  validateDeployment,
  type DeploymentServerValid,
  type DeploymentSettingsValid,
} from "@/platform/remoteSettings";
import { tx } from "@/platform/i18n";
import { loadSettings, useProject } from "@/platform/project";
import { forgetSshConfigurations, isRemoteWindow, localGlobalSettings } from "@/platform/remote";
import { fixDefaultServer, projectServers } from "../pages/deploymentModel";
import { sshMachine } from "./sshMachine";
import { lastSettingsPage, rememberSettingsPage } from "./lastPage";
import { deepEqual, getAt, putAt, setAt, validateSettings, type ValidSettings } from "./schema";
import { createWebDescriptors } from "@/platform/projectFacets";
import { validateProjectStructure } from "@/platform/languageSettings";
import { isQuickListActionId, quickListActionId, validateQuickLists } from "../quickLists";

export type Scope = "global" | "project";
/** The settings an edit is made in. In a remote window the scopes are the host's and `desktop` is this computer's. */
export type SettingsLayer = Scope | "desktop";

export interface StagedChange {
  scope: SettingsLayer;
  key: string;
  /** Literal map segments; dots inside plugin IDs and keys are data. */
  path?: string[];
  value: unknown;
  /** Page that made the change (Reset discards per page). */
  page: string;
  /** A project's own value being added: written even when equal to the one in effect ({@link stageInProject}). */
  own?: {
    /** The unapplied global edit it started from, put back when the project's value is dropped. */
    global?: StagedChange;
  };
}

interface ExternalChange {
  page: string;
  value: unknown;
  apply(): Promise<unknown>;
}

export type ProjectStructureSection =
  | "project"
  | "modules"
  | "dependencies"
  | "libraries"
  | "facets"
  | "artifacts"
  | "sdks";

const PROJECT_STRUCTURE_SECTIONS: readonly ProjectStructureSection[] = [
  "project",
  "modules",
  "dependencies",
  "libraries",
  "facets",
  "artifacts",
  "sdks",
];

function parseProjectStructureSection(raw?: string): ProjectStructureSection {
  if (!raw) return "project";
  const clean = raw.replace(/^projectStructure\./, "").trim() as ProjectStructureSection;
  return PROJECT_STRUCTURE_SECTIONS.includes(clean) ? clean : "project";
}

export interface SettingsDialogState {
  open: boolean;
  projectStructureOpen: boolean;
  projectStructureSection: ProjectStructureSection;
  projectStructureQuery: string;
  /**
   * Project-relative path (`/`-separated, `""` for the project folder) Modules should select
   * the module of, set by Open Module Settings; null keeps the page's own selection.
   */
  projectStructureModule: string | null;
  pageId: string;
  /** What the page should select when opened as `page#focus` (an inspection id). */
  focus: string | null;
  query: string;
  /** Effective settings when the dialog opened / last applied. */
  base: ValidSettings & { deployment: DeploymentSettingsValid & { projectDefault?: string | null } };
  /** Defaults + global layer (no project values): what the Global scope edits. */
  globalBase: ValidSettings;
  /** This computer's own global settings, in a remote window. */
  desktopBase?: ValidSettings;
  /** A placeholder global layer cannot be used to move entries between files. */
  globalLoad?: "pending" | "failed";
  /** "Settings for New Projects": every page edits the global layer. */
  newProjects: boolean;
  staged: Record<string, StagedChange>;
  /** Keys the project's settings file is known to set (`false`: not to set, `null`: can't tell). */
  projectHas: Record<string, boolean | null>;
  /** SSH credentials stay outside settings JSON until Apply / OK. */
  stagedSecrets: Record<string, string>;
  stagedExternal: Record<string, ExternalChange>;
  /** Values written outside settings JSON since opening the dialog. */
  externalApplied: Record<string, unknown>;
  /** Scope chosen per page (Global / This project). */
  scopes: Record<string, Scope>;
  /**
   * Pages visited while this dialog is open (back / forward navigation, like
   * IDEA's ⇧⌥←). Kept in the store so every entry point — header buttons,
   * breadcrumb links, the keymap's navigate.back / navigate.forward — walks
   * the same history.
   */
  history: { stack: string[]; index: number };
  saving: boolean;
  error: string | null;
  pagesLoading: boolean;
}

export const DEFAULT_PAGE = "appearance";
export const SSH_SETTINGS_PAGE = "tools.sshConfigurations";

export const useSettingsDialog = create<SettingsDialogState>(() => ({
  open: false,
  projectStructureOpen: false,
  projectStructureSection: "project",
  projectStructureQuery: "",
  projectStructureModule: null,
  pageId: DEFAULT_PAGE,
  focus: null,
  query: "",
  base: validateSettings(undefined),
  globalBase: validateSettings(undefined),
  newProjects: false,
  staged: {},
  projectHas: {},
  stagedSecrets: {},
  stagedExternal: {},
  externalApplied: {},
  scopes: {},
  history: { stack: [], index: -1 },
  saving: false,
  error: null,
  pagesLoading: false,
}));

export const stageKey = (scope: SettingsLayer, key: string) => `${scope}|${key}`;

/** Legacy settings page ids redirected into their consolidated targets. */
const PAGE_ALIASES: Record<string, string> = {
  "agents.mcpServers": "agents.mcp.servers",
  "agents.mcpServer": "agents.mcp.server",
};

/** `page#focus` → the page and what to select on it. */
export function splitPageTarget(target: string): { pageId: string; focus: string | null } {
  const i = target.indexOf("#");
  const rawId = i < 0 ? target : target.slice(0, i);
  const rawFocus = i < 0 ? null : target.slice(i + 1) || null;
  const alias = PAGE_ALIASES[rawId];
  if (alias) {
    const ai = alias.indexOf("#");
    return {
      pageId: ai < 0 ? alias : alias.slice(0, ai),
      focus: rawFocus ?? (ai < 0 ? null : alias.slice(ai + 1) || null),
    };
  }
  return { pageId: rawId, focus: rawFocus };
}

/** Edit only this file's rows. Keep the stored id even when the effective default is hidden. */
function deploymentBase(raw: DeploymentSettings) {
  const deployment = validateDeployment(raw);
  if (!("project" in raw && raw.project)) return deployment;
  return {
    ...deployment,
    servers: deployment.servers.slice(0, raw.project.serverCount),
    groups: validateDeployment(raw.project).groups,
    projectDefault: raw.project.defaultServer ?? null,
  };
}

function dialogBase() {
  const settings = useProject.getState().settings;
  const base = validateSettings(settings);
  if (settings?.deployment) base.deployment = deploymentBase(settings.deployment);
  return base;
}

export function openSettings(pageId?: string, opts: { newProjects?: boolean; globalBase?: ValidSettings } = {}) {
  const s = useSettingsDialog.getState();
  const base = dialogBase();
  const newProjects = opts.newProjects ?? false;
  // IDEA reopens Settings on the page it was left on; Settings for New Projects has its own pages.
  const target = splitPageTarget(pageId ?? (newProjects ? s.pageId : (lastSettingsPage() ?? s.pageId)));
  useSettingsDialog.setState({
    open: true,
    projectStructureOpen: false,
    pageId: target.pageId,
    focus: target.focus,
    query: "",
    base,
    globalBase: opts.globalBase ?? base,
    desktopBase: undefined,
    globalLoad: !opts.globalBase && isTauri() && useProject.getState().project ? "pending" : undefined,
    newProjects,
    staged: {},
    projectHas: {},
    stagedSecrets: {},
    stagedExternal: {},
    externalApplied: {},
    history: { stack: [target.pageId], index: 0 },
    saving: false,
    error: null,
  });
  setContext("settingsOpen", true);
  if (!newProjects) rememberSettingsPage(target.pageId);
  if (!opts.globalBase) void loadGlobalBase();
  if (isRemoteWindow()) void loadDesktopBase();
}

export function openProjectStructure(section?: string, module: string | null = null) {
  if (useSettingsDialog.getState().projectStructureOpen) {
    if (section) {
      useSettingsDialog.setState({
        projectStructureSection: parseProjectStructureSection(section),
        projectStructureQuery: "",
      });
    }
    if (module !== null) useSettingsDialog.setState({ projectStructureModule: module });
    return;
  }
  const base = dialogBase();
  useSettingsDialog.setState({
    open: false,
    projectStructureOpen: true,
    projectStructureSection: parseProjectStructureSection(section),
    projectStructureQuery: "",
    projectStructureModule: module,
    base,
    globalBase: base,
    newProjects: false,
    staged: {},
    stagedSecrets: {},
    stagedExternal: {},
    externalApplied: {},
    saving: false,
    error: null,
  });
  setContext("settingsOpen", false);
  void loadGlobalBase();
}

/**
 * IDEA's Open Module Settings: Project Structure › Modules showing the module that holds
 * `path` (absolute, inside the project); without one, the page's own selection.
 */
export function openModuleSettings(path?: string) {
  const root = useProject.getState().project?.root;
  let rel: string | null = null;
  if (path && root) {
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const [r, p] = [norm(root), norm(path)];
    if (p === r) rel = "";
    else if (p.startsWith(`${r}/`)) rel = p.slice(r.length + 1);
  }
  openProjectStructure("modules", rel);
}

export function closeProjectStructure() {
  useSettingsDialog.setState({
    projectStructureOpen: false,
    projectStructureQuery: "",
    projectStructureModule: null,
    staged: {},
    stagedSecrets: {},
    stagedExternal: {},
    externalApplied: {},
    error: null,
    saving: false,
  });
}

export function selectProjectStructureSection(section: ProjectStructureSection) {
  useSettingsDialog.setState({ projectStructureSection: section });
}

/** With a project open the effective settings include its values; the Global scope shows the global layer. */
async function loadGlobalBase() {
  if (!isTauri() || !useProject.getState().project) return;
  try {
    const globalBase = validateSettings(await commands.settingsGetGlobal());
    useSettingsDialog.setState((s) => (s.open || s.projectStructureOpen ? { globalBase, globalLoad: undefined } : {}));
  } catch (e) {
    useSettingsDialog.setState((s) => (s.globalLoad === "pending" ? { globalLoad: "failed" } : {}));
    console.warn("cannot load global settings", e);
  }
}

async function loadDesktopBase() {
  try {
    const desktopBase = validateSettings(await localGlobalSettings());
    useSettingsDialog.setState((s) => (s.open ? { desktopBase } : {}));
  } catch (e) {
    console.warn("cannot load this computer's settings", e);
  }
}

export function rebaseSettings(globalBase?: ValidSettings) {
  const base = dialogBase();
  useSettingsDialog.setState((s) => (s.open || s.projectStructureOpen ? { base, globalBase: globalBase ?? base } : {}));
  if (!globalBase) void loadGlobalBase();
}

/** IDEA's File › New Projects Setup › Settings for New Projects. */
export const settingsTitle = (newProjects: boolean) => (newProjects ? "Settings for New Projects" : "Settings");

export function setNewProjects(newProjects: boolean) {
  useSettingsDialog.setState({ newProjects });
}

type Bases = Pick<SettingsDialogState, "base" | "globalBase" | "desktopBase">;

export const baseFor = (s: Bases, scope: SettingsLayer) =>
  scope === "desktop" ? s.desktopBase : scope === "global" ? s.globalBase : s.base;

export function closeSettings() {
  useSettingsDialog.setState({
    open: false,
    staged: {},
    stagedSecrets: {},
    stagedExternal: {},
    externalApplied: {},
    error: null,
    saving: false,
    pagesLoading: false,
  });
  setContext("settingsOpen", false);
}

let disposePageHistoryActions: (() => void) | null = null;

/**
 * While Settings is open, its page history takes over the workbench keymap's
 * navigate.back / navigate.forward (⌘[, ⌘], mouse side buttons, swipes);
 * closing hands them back to the actions registered before. In the workbench
 * window those usually drive the editor's back / forward; the native Settings
 * window has no competing registration, so this simply installs the actions.
 */
export function trackPageHistoryActions(): () => void {
  const take = () => {
    disposePageHistoryActions ??= overrideActions([
      { id: "navigate.back", title: "Back", category: "Navigate", run: () => void selectPreviousPage() },
      { id: "navigate.forward", title: "Forward", category: "Navigate", run: () => void selectNextPage() },
    ]);
  };
  const give = () => {
    disposePageHistoryActions?.();
    disposePageHistoryActions = null;
  };
  if (useSettingsDialog.getState().open) take();
  const unsubscribe = useSettingsDialog.subscribe((s, prev) => {
    if (s.open !== prev.open) (s.open ? take : give)();
  });
  return () => {
    unsubscribe();
    give();
  };
}

/** Shows `pageId` (`page#focus` also selects `focus` on it). */
export function selectPage(pageId: string) {
  const target = splitPageTarget(pageId);
  useSettingsDialog.setState((s) => {
    // A navigation to the page right next in history walks it (back / forward);
    // anything else truncates the forward entries, like a browser location bar.
    const at = s.history.stack[s.history.index];
    if (at === target.pageId) return target;
    const back = s.history.stack[s.history.index - 1] === target.pageId;
    const forward = s.history.stack[s.history.index + 1] === target.pageId;
    const history = back
      ? { stack: s.history.stack, index: s.history.index - 1 }
      : forward
        ? { stack: s.history.stack, index: s.history.index + 1 }
        : { stack: [...s.history.stack.slice(0, s.history.index + 1), target.pageId], index: s.history.index + 1 };
    return { ...target, history };
  });
  if (!useSettingsDialog.getState().newProjects) rememberSettingsPage(target.pageId);
}

export function selectPreviousPage(): boolean {
  const { history } = useSettingsDialog.getState();
  if (history.index <= 0) return false;
  selectPage(history.stack[history.index - 1]!);
  return true;
}

export function selectNextPage(): boolean {
  const { history } = useSettingsDialog.getState();
  if (history.index >= history.stack.length - 1) return false;
  selectPage(history.stack[history.index + 1]!);
  return true;
}

export function setQuery(query: string) {
  useSettingsDialog.setState({ query });
}

export function setPageScope(pageId: string, scope: Scope) {
  useSettingsDialog.setState((s) => ({ scopes: { ...s.scopes, [pageId]: scope } }));
}

const isInside = (key: string, parent: string) => key.startsWith(`${parent}.`);

function mapEntry(value: unknown, path: readonly string[]): unknown {
  for (const key of path)
    value =
      value && typeof value === "object" && Object.hasOwn(value, key)
        ? (value as Record<string, unknown>)[key]
        : undefined;
  return value;
}

function putEntry(value: unknown, path: readonly string[], next: unknown): unknown {
  const [head, ...tail] = path;
  if (head === undefined) return next;
  const out = { ...(value as Record<string, unknown> | undefined) };
  const child = tail.length ? putEntry(out[head], tail, next) : next;
  if (child == null || (tail.length && typeof child === "object" && !Object.keys(child).length)) delete out[head];
  else Object.defineProperty(out, head, { value: child, enumerable: true, configurable: true, writable: true });
  return out;
}

/** Merge literal map entries only at the persistence boundary; their page ownership stays separate. */
function mergedChanges(s: Bases & Pick<SettingsDialogState, "staged">): StagedChange[] {
  const all = Object.values(s.staged);
  const roots = new Map(all.filter((c) => !c.path).map((c) => [stageKey(c.scope, c.key), { ...c }]));
  for (const c of all) {
    if (!c.path) continue;
    const id = stageKey(c.scope, c.key);
    const root = roots.get(id) ?? {
      scope: c.scope,
      key: c.key,
      page: c.page,
      value: getAt(baseFor(s, c.scope), c.key),
    };
    root.value = putEntry(root.value, c.path, c.value);
    roots.set(id, root);
  }
  return [...roots.values()];
}

/** Stage one literal map entry independently of every other page. */
export function stageMapEntry(page: string, scope: Scope, key: string, path: string[], value: unknown) {
  if (!path.length) return stage(page, scope, key, value);
  useSettingsDialog.setState((s) => {
    const staged = { ...s.staged };
    const id = `${stageKey(scope, key)}|${JSON.stringify(path)}`;
    const next = value ?? null;
    if (deepEqual(next ?? undefined, mapEntry(getAt(baseFor(s, scope), key), path))) delete staged[id];
    else staged[id] = { scope, key, path, value: next, page };
    return { staged, error: null };
  });
}

/**
 * Current value of `key` as the page shows it: staged edit, else the effective
 * value. Edits staged for a parent (a whole map entry) or inside `key` (one
 * field of it) show through too.
 */
export function stagedValue(
  s: Bases & Pick<SettingsDialogState, "staged">,
  scope: SettingsLayer,
  key: string,
): unknown {
  const changes = mergedChanges(s);
  const hit = changes.find((c) => c.scope === scope && c.key === key);
  if (hit) return hit.value;
  const related = changes.filter((c) => c.scope === scope && (isInside(key, c.key) || isInside(c.key, key)));
  let value = getAt(baseFor(s, scope), key);
  for (const c of related.sort((a, b) => a.key.length - b.key.length)) {
    value = isInside(key, c.key)
      ? (getAt(c.value, key.slice(c.key.length + 1)) ?? undefined)
      : putAt(value, c.key.slice(key.length + 1), c.value);
  }
  return value;
}

/**
 * The value staged for `key` in `scope` by this dialog, when an edit actually covers it;
 * `null` when the edit removes it, `undefined` when nothing is staged, so callers never see
 * the effective fallback `stagedValue` would give them.
 */
export function stagedOnly(s: Bases & Pick<SettingsDialogState, "staged">, scope: Scope, key: string): unknown {
  for (const c of mergedChanges(s)) {
    if (c.scope !== scope) continue;
    if (c.key === key) return c.value;
    if (isInside(c.key, key)) return getAt(c.value, key.slice(c.key.length + 1)) ?? undefined;
  }
  return undefined;
}

/**
 * Stages `value` for `key`; `null` removes the key on Apply. An edit inside an
 * entry staged as a whole (a map entry just added) goes into that entry; a new
 * value for `key` drops the edits staged inside it.
 */
export function stage(page: string, scope: SettingsLayer, key: string, value: unknown) {
  useSettingsDialog.setState((s) => {
    const staged = { ...s.staged };
    const parent = Object.values(staged).find((c) => c.scope === scope && isInside(key, c.key));
    if (parent) {
      const merged = putAt(parent.value, key.slice(parent.key.length + 1), value);
      staged[stageKey(scope, parent.key)] = { ...parent, value: merged };
      return { staged, error: null };
    }
    for (const [id, c] of Object.entries(staged))
      if (c.scope === scope && (isInside(c.key, key) || (c.key === key && c.path))) delete staged[id];
    const id = stageKey(scope, key);
    const next = value === undefined ? null : value;
    // Back to the scope's current value: nothing to write.
    const own = staged[id]?.own;
    if (!own && deepEqual(next ?? undefined, getAt(baseFor(s, scope), key))) delete staged[id];
    else staged[id] = { scope, key, value: next, page, ...(own && { own }) };
    return { staged, error: null };
  });
}

/**
 * Stages giving the project its own value of `key`, or dropping it. `saved`: whether its settings
 * file has one now. A new one starts as the global value shown, whose unapplied edit moves with it.
 */
export function stageInProject(page: string, key: string, on: boolean, saved: boolean) {
  useSettingsDialog.setState((s) => {
    const staged = { ...s.staged };
    const id = stageKey("project", key);
    const globalId = stageKey("global", key);
    const moved = staged[id]?.own?.global;
    delete staged[id];
    if (on && !saved) {
      const value = staged[globalId]?.value ?? getAt(s.globalBase, key);
      staged[id] = { scope: "project", key, value, page, own: { global: staged[globalId] } };
      delete staged[globalId];
    } else if (!on) {
      if (saved) staged[id] = { scope: "project", key, value: null, page };
      else if (moved) staged[globalId] = moved;
    }
    return { staged, error: null };
  });
}

/** An empty field leaves the stored credential unchanged. */
export function stageSshSecret(id: string, value: string, layer: SettingsLayer = "global") {
  useSettingsDialog.setState((s) => {
    const stagedSecrets = { ...s.stagedSecrets };
    const key = stageKey(layer, id);
    if (value) stagedSecrets[key] = value;
    else delete stagedSecrets[key];
    return { stagedSecrets, error: null };
  });
}

export const externalKey = (page: string, key: string) => `${page}|${key}`;

export function stageExternal<T>(page: string, key: string, value: T, base: T, apply: (value: T) => Promise<T>) {
  useSettingsDialog.setState((s) => {
    if (s.saving) return {};
    const stagedExternal = { ...s.stagedExternal };
    const id = externalKey(page, key);
    if (deepEqual(value, base)) delete stagedExternal[id];
    else stagedExternal[id] = { page, value, apply: () => apply(value) };
    return { stagedExternal, error: null };
  });
}

/** Discards staged edits of one page (the dialog's Reset button). */
export function resetPage(page: string) {
  useSettingsDialog.setState((s) => ({
    staged: Object.fromEntries(Object.entries(s.staged).filter(([, c]) => c.page !== page)),
    stagedSecrets: page === SSH_SETTINGS_PAGE ? {} : s.stagedSecrets,
    stagedExternal: Object.fromEntries(Object.entries(s.stagedExternal).filter(([, c]) => c.page !== page)),
    error: null,
  }));
}

/** Writes to perform, global layer first so a project value still wins afterwards. */
export function pendingChanges(s: Bases & Pick<SettingsDialogState, "staged">): StagedChange[] {
  return mergedChanges(s)
    .filter((c) => c.own || !deepEqual(c.value ?? undefined, getAt(baseFor(s, c.scope), c.key)))
    .sort((a, b) => (a.scope === b.scope ? a.key.localeCompare(b.key) : a.scope === "global" ? -1 : 1));
}

export interface PersistDeps {
  set(scope: SettingsLayer, key: string, json: string): Promise<Settings>;
  setSecret(id: string, secret: string, save: boolean, layer: SettingsLayer): Promise<void>;
  deploymentLayers?(): Promise<DeploymentSettingsValid[]>;
  /** Re-reads effective settings into `useProject`. */
  reload(): Promise<void>;
  /** Without a backend (plain browser) changes apply to the session only. */
  backend: boolean;
}

const defaultDeps = (): PersistDeps => ({
  set: (scope, key, json) =>
    scope === "desktop"
      ? callDesktop("settings_set", { scope: "global", key, value: json })
      : call(commands.settingsSet(scope, key, json)),
  setSecret: (id, secret, save, layer) => sshMachine(layer).setSecret(id, secret, save),
  deploymentLayers: async () => (await call(commands.settingsDeploymentLayers())).map(deploymentBase),
  reload: loadSettings,
  backend: isTauri(),
});

export interface PersistResult {
  /** Stage ids (`scope|key`) that were written. */
  written: string[];
  error: string | null;
}

/** An unmodified project follows the Global page, including a replacement made in this dialog. */
export function inheritedDeploymentDefault({ base, staged }: SettingsDialogState): string | undefined {
  const saved = base.deployment;
  if (saved.projectDefault !== null || saved.servers.length) return undefined;
  if (["servers", "defaultServer", "defaultScope"].some((k) => staged[stageKey("project", `deployment.${k}`)]))
    return undefined;
  const choice = staged[stageKey("global", "deployment.defaultServer")]?.value;
  return typeof choice === "string" ? choice : saved.defaultServer;
}

/** The id shown as default at Apply is the one to save, including no default. A scope
 * change pins the choice even if the id did not change. Drop an empty project list. */
function deploymentChanges(changes: StagedChange[], state: SettingsDialogState): StagedChange[] {
  if (inheritedDeploymentDefault(state) !== undefined) return changes;
  const local = (key: string) => changes.find((c) => c.scope === "project" && c.key === key);
  const rows = local("deployment.servers");
  const empty = Array.isArray(rows?.value) && !rows.value.length;
  const project = stagedValue(state, "project", "deployment") as DeploymentSettingsValid;
  const global = stagedValue(state, "global", "deployment") as DeploymentSettingsValid;
  const shown = fixDefaultServer(projectServers(project.servers, global.servers), project.defaultServer, [
    ...project.groups,
    ...global.groups,
  ]);
  const saved = state.base.deployment.projectDefault ?? state.globalBase.deployment.defaultServer;
  const choice = local("deployment.defaultServer");
  const out = changes.map((c) => (empty && c === rows ? { ...c, value: null } : c));
  if (choice || local("deployment.defaultScope")?.value || empty || shown !== saved) {
    return [
      { scope: "project", key: "deployment.defaultServer", value: shown, page: "build.deployment" },
      ...out.filter((c) => c !== choice),
    ];
  }
  return out;
}

/** What decides where files go. Options such as the automatic upload mode may change meanwhile. */
const uploadTargets = (d: DeploymentSettingsValid & { projectDefault?: string | null }) => [
  d.servers,
  d.groups,
  d.defaultServer,
  d.defaultScope,
  d.projectDefault,
];

/** Write a moved server to its destination first. For a swap, keep the outgoing rows until both copies exist. */
function orderServerMoves(changes: StagedChange[], { base, globalBase }: Bases) {
  const global = changes.find((c) => c.key === "deployment.servers" && c.scope === "global");
  const project = changes.find((c) => c.key === "deployment.servers" && c.scope === "project");
  if (!global?.value || !project?.value) return changes;
  const next = project.value as DeploymentServerValid[];
  const others = global.value as DeploymentServerValid[];
  const moved = (s: DeploymentServerValid, from: DeploymentServerValid[], to: DeploymentServerValid[]) =>
    from.some((g) => g.id === s.id) && !to.some((g) => g.id === s.id);
  if (!next.some((s) => moved(s, globalBase.deployment.servers, others))) return changes;
  const keep = base.deployment.servers.filter((s) => moved(s, others, next));
  const first = keep.length ? { ...project, value: [...next, ...keep] } : project;
  return [first, ...changes.filter((c) => c !== first)];
}

/** Persists `changes` in order, stopping at the first failure (earlier writes stay, as in IDEA). */
export async function persistChanges(
  changes: StagedChange[],
  deps: PersistDeps = defaultDeps(),
): Promise<PersistResult> {
  const written: string[] = [];
  if (!deps.backend) {
    let settings = (useProject.getState().settings ?? {}) as Settings;
    for (const c of changes) {
      settings = setAt(settings, c.key, c.value);
      written.push(stageKey(c.scope, c.key));
    }
    useProject.setState({ settings });
    return { written, error: null };
  }
  const ordered = orderServerMoves(changes, useSettingsDialog.getState());
  let error: string | null = null;
  for (const c of ordered) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- writes are ordered, stop at the first failure, and each response replaces the shared project settings
      const settings = await deps.set(c.scope, c.key, JSON.stringify(c.value));
      // This computer's settings are not the ones a remote window works with.
      if (c.scope !== "desktop") useProject.setState({ settings });
      if (c.key !== "deployment.servers" || changes.includes(c)) written.push(stageKey(c.scope, c.key));
    } catch (e) {
      error = `${c.key}: ${e instanceof Error ? e.message : String(e)}`;
      break;
    }
  }
  if (changes.some((c) => c.scope !== "desktop" && written.includes(stageKey(c.scope, c.key))))
    await deps.reload().catch(() => {});
  return { written, error };
}

/** Apply: writes pending changes; returns whether everything was saved. */
/**
 * When Quick Lists are removed on Apply, prune orphaned `quickList.<id>` entries from
 * `keymapOverrides`, `customKeymaps` and `actionAbbreviations` without mutating Keymap's
 * staged page ownership during editing (so per-page Reset on Quick Lists and Keymap stay
 * independent).
 */
function withPrunedQuickListSettings(changes: StagedChange[], state: SettingsDialogState): StagedChange[] {
  const qlChange = changes.find((c) => c.scope === "global" && c.key === "quickLists");
  if (!qlChange) return changes;
  const kept = new Set(validateQuickLists(qlChange.value).map((l) => quickListActionId(l.id)));
  const out = [...changes];
  const replaceOrPush = (key: string, value: unknown) => {
    const idx = out.findIndex((c) => c.scope === "global" && c.key === key);
    const next: StagedChange = { scope: "global", key, value, page: "keymap" };
    if (idx >= 0) out[idx] = next;
    else out.push(next);
  };

  const overrides = stagedValue(state, "global", "keymapOverrides") as Record<string, string[]> | undefined;
  if (overrides && Object.keys(overrides).some((id) => isQuickListActionId(id) && !kept.has(id))) {
    const pruned = Object.fromEntries(
      Object.entries(overrides).filter(([id]) => !isQuickListActionId(id) || kept.has(id)),
    );
    replaceOrPush("keymapOverrides", pruned);
  }

  const customs = stagedValue(state, "global", "customKeymaps") as
    | Record<string, { name: string; parent: string; overrides: Record<string, string[]> }>
    | undefined;
  if (customs) {
    let changed = false;
    const prunedCustoms: typeof customs = {};
    for (const [k, km] of Object.entries(customs)) {
      if (Object.keys(km.overrides).some((id) => isQuickListActionId(id) && !kept.has(id))) {
        changed = true;
        prunedCustoms[k] = {
          ...km,
          overrides: Object.fromEntries(
            Object.entries(km.overrides).filter(([id]) => !isQuickListActionId(id) || kept.has(id)),
          ),
        };
      } else {
        prunedCustoms[k] = km;
      }
    }
    if (changed) replaceOrPush("customKeymaps", prunedCustoms);
  }

  const abbreviations = stagedValue(state, "global", "actionAbbreviations") as Record<string, string[]> | undefined;
  if (abbreviations && Object.keys(abbreviations).some((id) => isQuickListActionId(id) && !kept.has(id))) {
    const pruned = Object.fromEntries(
      Object.entries(abbreviations).filter(([id]) => !isQuickListActionId(id) || kept.has(id)),
    );
    replaceOrPush("actionAbbreviations", pruned);
  }
  return out;
}

/** This computer's list and passwords first: a host that is slow, or refuses, can't hold them up. */
export async function applySettings(deps: PersistDeps = defaultDeps()): Promise<boolean> {
  // Both save what was staged when asked: an edit made meanwhile waits for the next Apply, and Cancel drops the rest.
  const asked = useSettingsDialog.getState();
  let cancelled = false;
  const stop = useSettingsDialog.subscribe((s, prev) => {
    if (prev.open && !s.open) cancelled = true;
  });
  const saved = await applyOn("desktop", deps, asked).finally(stop);
  return saved && !cancelled && applyOn("project", deps, asked);
}

/** Whether a {@link stageKey} is this computer's. The layer comes first, so no SSH configuration's id can pass for it. */
const onDesktop = (key: string) => key.startsWith(stageKey("desktop", ""));

/** Saves what is staged for this computer in a remote window, or for the machine the project is on. */
async function applyOn(
  machine: "desktop" | "project",
  deps: PersistDeps,
  initial: SettingsDialogState,
): Promise<boolean> {
  if (initial.saving) return false;
  const desktop = machine === "desktop";
  let changes = withPrunedQuickListSettings(pendingChanges(initial), initial).filter(
    (c) => (c.scope === "desktop") === desktop,
  );
  const secrets = Object.entries(initial.stagedSecrets).filter(([key]) => onDesktop(key) === desktop);
  const external = Object.entries(initial.stagedExternal).filter(
    ([id, c]) => (c.page === SSH_SETTINGS_PAGE && onDesktop(id.slice(externalKey(c.page, "").length))) === desktop,
  );
  if (!changes.length && !secrets.length && !external.length) return true;
  useSettingsDialog.setState({ saving: true, error: null });
  let error: string | null = null;
  try {
    if (
      deps.backend &&
      initial.base.deployment.projectDefault !== undefined &&
      changes.some((c) => c.key.startsWith("deployment."))
    ) {
      // Check before writing anything, even when only the default or group membership changed.
      const saved = await deps.deploymentLayers?.();
      const shown = [initial.globalBase.deployment, initial.base.deployment];
      if (saved && !deepEqual(saved.map(uploadTargets), shown.map(uploadTargets))) {
        // Refresh the next dialog without rebasing this one over pending edits.
        error = tx("Deployment changed. Reopen Settings.");
        await deps.reload();
        return false;
      }
      if (!initial.newProjects && changes.some((c) => c.page === "build.deployment"))
        changes = deploymentChanges(changes, initial);
    }
    const root = useProject.getState().project?.root;
    if (
      deps.backend &&
      root &&
      changes.some(
        (c) => c.scope === "project" && (c.key === "projectStructure" || c.key.startsWith("projectStructure.facets")),
      )
    ) {
      try {
        const ps = validateProjectStructure(stagedValue(initial, "project", "projectStructure"));
        await createWebDescriptors(root, ps.facets);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        return false;
      }
    }
    if (changes.length) {
      const result = await persistChanges(changes, deps);
      const { written } = result;
      error = result.error;
      const done = new Set(written);
      // 切换渠道后立即按新渠道检查更新，省去手动点「立即检查」
      if (done.has(stageKey("global", "general.updateChannel"))) void executeAction("app.checkForUpdates");
      // Runs in the project window: OK closes this one.
      if (done.has(stageKey("global", "docker"))) void executeAction("docker.offerRestart");
      const saved = (layer: SettingsLayer) =>
        changes.filter((c) => c.scope === layer && done.has(stageKey(c.scope, c.key)));
      const withSaved = <T>(settings: T, layer: SettingsLayer) =>
        saved(layer).reduce((s, c) => putAt(s, c.key, c.value), settings);
      const base = dialogBase();
      useSettingsDialog.setState((st) => ({
        ...(!desktop && {
          base,
          // Written global values right away; the backend's copy follows.
          globalBase: useProject.getState().project ? withSaved(st.globalBase, "global") : base,
        }),
        desktopBase: st.desktopBase && withSaved(st.desktopBase, "desktop"),
        projectHas: {
          ...st.projectHas,
          ...Object.fromEntries(saved("project").map((c) => [c.key, c.value !== null])),
        },
        staged: Object.fromEntries(
          Object.entries(st.staged).filter(
            ([id, c]) => !done.has(stageKey(c.scope, c.key)) || initial.staged[id] !== c,
          ),
        ),
      }));
      // The cached Project views are this computer's, like the configurations their projects were opened with.
      if (desktop || !isRemoteWindow()) {
        const ids = (state: SettingsDialogState) =>
          baseFor(state, desktop ? "desktop" : "global")?.ssh.configs.map((c) => c.id) ?? [];
        const left = new Set(ids(useSettingsDialog.getState()));
        forgetSshConfigurations(ids(initial).filter((id) => !left.has(id)));
      }
      const servers = (state: SettingsDialogState) =>
        [state.base, state.globalBase].flatMap((b) => b.deployment.servers.map((server) => server.id));
      const serversLeft = new Set(servers(useSettingsDialog.getState()));
      const deleted = [...new Set(servers(initial))].filter((id) => !serversLeft.has(id));
      if (deleted.length)
        void import("@/platform/remoteHostCache").then((m) => m.forgetDeploymentServers(deleted)).catch(() => {});
      if (written.length && !desktop) {
        if (secrets.length) await loadGlobalBase();
        else void loadGlobalBase();
      }
    }
    if (!error) {
      for (const [key, secret] of secrets) {
        const current = useSettingsDialog.getState();
        const layer = desktop ? "desktop" : "global";
        const config = baseFor(current, layer)?.ssh.configs.find((c) => stageKey(layer, c.id) === key);
        // A removed configuration or discarded credential must never be written.
        if (current.stagedSecrets[key] !== secret) continue;
        try {
          if (config && config.auth !== "openSsh" && deps.backend) {
            // oxlint-disable-next-line no-await-in-loop -- staged secrets are re-read from live state each iteration; the first failure stops the loop
            await deps.setSecret(config.id, secret, config.saveSecret, layer);
          }
          useSettingsDialog.setState((s) => {
            const stagedSecrets = { ...s.stagedSecrets };
            if (stagedSecrets[key] === secret) delete stagedSecrets[key];
            return { stagedSecrets };
          });
        } catch (e) {
          error = `SSH secret: ${e instanceof Error ? e.message : String(e)}`;
          break;
        }
      }
    }
    if (!error) {
      for (const [id, change] of external) {
        if (useSettingsDialog.getState().stagedExternal[id] !== change) continue;
        try {
          // oxlint-disable-next-line no-await-in-loop -- each change rechecks live staged state and publishes its applied value before the next
          const value = await change.apply();
          useSettingsDialog.setState((s) => {
            const stagedExternal = { ...s.stagedExternal };
            if (stagedExternal[id] === change) delete stagedExternal[id];
            return { stagedExternal, externalApplied: { ...s.externalApplied, [id]: value } };
          });
        } catch (e) {
          error = `${id}: ${e instanceof Error ? e.message : String(e)}`;
          break;
        }
      }
    }
    return error === null;
  } catch (e) {
    error ??= e instanceof Error ? e.message : String(e);
    return false;
  } finally {
    useSettingsDialog.setState({ saving: false, error });
  }
}
