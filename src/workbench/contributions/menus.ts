import type { EditorView } from "@codemirror/view";
import type { BuildTool } from "@/bindings";
import { getContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { argKeys, contextFor, getAction, isActionVisible } from "@/platform/actions";
import type { MenuItem } from "@/ui/Menu";
import type { ProjectType } from "@/ui/projectType";
import { create } from "zustand";
import type { EditorInput } from "./editor";

// ---------------------------------------------------------------------------
// Project view roots shown below the project ("External Libraries", "Scratches").

export interface ProjectViewRootEntry {
  /** Key of a child entry whose label is not unique among its siblings. */
  id?: string;
  label: string;
  /** Icon name from `ui/icons`. */
  icon: string;
  /** Folder whose contents the node lists (outside the project, or a `beforeProject` project folder); omitted for a group of `children`. */
  path?: string;
  /** `path` is a file: shown as a leaf (a solution item under a solution folder), not a folder listing. */
  file?: boolean;
  /** Child nodes of a group node (one per SDK, then its library folders), or leading virtual nodes of a folder entry (a project's Dependencies). */
  children?: readonly ProjectViewRootEntry[];
  /** Direct child names omitted from this folder's listing (case-insensitive, e.g. `bin` and `obj`). */
  excludeNames?: readonly string[];
  /** When set, the only direct child names this folder lists (case-insensitive): a .NET project's items. */
  includeNames?: readonly string[];
  /** When set, direct child names starting with any of these prefixes are also listed (case-insensitive). */
  includePrefixes?: readonly string[];
  /** Grey text after the label ("library root"). */
  detail?: string;
  /** Untranslated text after `detail` (the parent folder of a same-named library root). */
  note?: string;
  /** A virtual row with no file or folder behind it (a package of a project's Dependencies). */
  leaf?: boolean;
  /** A `leaf` that stands for a file the tree shows elsewhere (a project reference's `.csproj`): opening it selects that row. */
  target?: string;
  /** File whose Project view context-menu groups the node shows (a solution's `.sln`, or a project folder's `.csproj`). */
  menuPath?: string;
  /** The context menu of a group node with no file behind it (a project's Dependencies). */
  menuItems?: MenuItem[];
  /** Library sources: shown read-only (no new / rename / move / delete). */
  readOnly?: boolean;
}

export interface ProjectViewRootContribution extends ProjectViewRootEntry {
  id: string;
  /** Lower first. */
  order?: number;
  /** Which project view mode lists it besides "Project" ("Scratches and Consoles"). */
  scope?: "scratches";
  /** Listed only in the logical Solution view of C# / Unity projects, not in the file views. */
  view?: "solution";
  /** Listed above the project folder (IDEA's module group of the build). */
  beforeProject?: boolean;
  /** Read from generated project files: the Unity pane lists it only with Show Generated Files. */
  generated?: boolean;
}

export const useProjectViewRoots = create<{ roots: Map<string, ProjectViewRootContribution> }>(() => ({
  roots: new Map(),
}));

export function registerProjectViewRoot(root: ProjectViewRootContribution): () => void {
  useProjectViewRoots.setState((s) => ({ roots: new Map(s.roots).set(root.id, root) }));
  return () =>
    useProjectViewRoots.setState((s) => {
      if (s.roots.get(root.id) !== root) return s;
      const roots = new Map(s.roots);
      roots.delete(root.id);
      return { roots };
    });
}

/** Registered project view roots in display order. */
export function projectViewRoots(map: ReadonlyMap<string, ProjectViewRootContribution>): ProjectViewRootContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Context menu groups: features add items to the editor, project view and
// editor tab context menus (IDEA's EditorPopupMenu / ProjectViewPopupMenu /
// EditorTabPopupMenu / EditorGutterPopupMenu groups), e.g. "Run 'hi.ts'" from features/run.
// `openIn` is the Open In › submenu those three menus share (Browser › from features/web).
// `stopProcess` is the Stop chooser (as IDEA): one item per running process
// a feature can stop (features/run: run sessions, features/debugger: debug sessions).
// `selectIn` is the Select In chooser (⌥F1): targets for a file besides the project view.
// `new` is the New popup / New › submenu (IDEA's NewGroup): file kinds a feature creates
// in `paths[0]`, the target directory (features/templates: file templates, http-client: HTTP Request).
// `copyPath` is the Copy Path/Reference… chooser: more things to copy for a file (features/vcs: its
// link on the Git remote), each item's `preview` the copied text.
// `copyPasteSpecial` is the editor's Copy / Paste Special › submenu (http-client: Convert to cURL and Copy).

export type ContextMenuId =
  | "editor"
  | "projectView"
  | "editorTab"
  | "changes"
  | "gitLogChanges"
  | "problems"
  | "searchResults"
  | "editorGutter"
  | "openIn"
  | "stopProcess"
  | "selectIn"
  | "new"
  | "copyPath"
  | "copyPasteSpecial"
  | "renderedDoc";

/**
 * Entries of open menu slots: the native main menu's (src-tauri/src/menu.rs
 * `Entry::Dynamic`, e.g. `pluginTools` at the end of Tools) and in-app toolbars
 * (`commitMessage`, above the commit message). Each runs `action`.
 */
export interface MenuSlotItem {
  action: string;
  arg?: string | null;
  label: string;
  /** The label comes from outside the IDE (a plugin) and is shown as written. */
  verbatim?: boolean;
  /** Icon name, for toolbar slots. */
  icon?: string;
  /** Shown only while this `when` clause holds (toolbar slots). */
  when?: string | null;
  /** `markdown.codeBlock`: double-clicking the rendered block runs this item. */
  primary?: boolean;
}

export const useMenuSlotItems = create<{ slots: Record<string, MenuSlotItem[]> }>(() => ({ slots: {} }));

export function registerMenuSlotItem(slot: string, item: MenuSlotItem): () => void {
  useMenuSlotItems.setState((s) => ({ slots: { ...s.slots, [slot]: [...(s.slots[slot] ?? []), item] } }));
  return () =>
    useMenuSlotItems.setState((s) => ({
      slots: { ...s.slots, [slot]: (s.slots[slot] ?? []).filter((i) => i !== item) },
    }));
}

export interface ProjectViewMenuContext {
  viewId: string;
  nodes: { id: string; kind: "file" | "directory" | "virtualFolder"; path?: string }[];
}

/** A file (absolute path) as it was in a commit; `null`: deleted there. */
export interface RevisionFile {
  path: string;
  revision: string | null;
}

export interface MenuGroupContext {
  /** Files / directories the menu is for (absolute paths; a virtual URI for virtual documents). */
  paths: string[];
  /** Git Log changed files: every file the menu is for, also those the commit deleted (`revision: null`). */
  revisions?: readonly RevisionFile[];
  /** Per path: whether it is a directory (project view). */
  dirs?: boolean[];
  projectView?: ProjectViewMenuContext;
  /** New menu: the types of the nearest directory with project markers at or above the target. */
  projectTypes?: readonly ProjectType[];
  /** The document text, when the menu is for an open document. */
  text?: string;
  /** The editor whose gutter was clicked. A preview and a tab can show the same path. */
  gutterView?: EditorView;
  /** Editor menu: 0-based caret line; gutter menu: the clicked line. */
  line?: number;
  /** Copy Path/Reference… in the editor: the selection's last line, when it spans several. */
  endLine?: number;
  /** Copy Path/Reference… in the editor: whether the main selection is non-empty (false for a caret only). */
  editorSelection?: boolean;
  /** Zero-based UTF-16 column for problem/search result commands. */
  column?: number;
  /** The tab's input, when the menu is for an editor tab without a path. */
  input?: EditorInput;
  /** Rendered documentation menu: the right-clicked doc comment. */
  renderedDoc?: RenderedDocMenuContext;
}

/** A doc comment rendered in the editor, as the rendered documentation menu names it. */
export interface RenderedDocMenuContext {
  path: string;
  language: string;
  /** `block` or `line`. */
  style: string;
  /** Comment offsets: `start` inclusive, `end` exclusive. */
  start: number;
  end: number;
  /** The comment verbatim, markers included. */
  text: string;
  /** The HTML the IDE rendered from `text`. */
  html: string;
  /** Whether the view currently shows a plugin's alternate HTML. */
  translated: boolean;
}

export interface MenuGroupContribution {
  id: string;
  menus: ContextMenuId[];
  /** Lower first. */
  order?: number;
  /** Near the top of the `editor` and `projectView` menus instead of among the contributed groups. */
  top?: boolean;
  /** Accepts project-view selections containing virtual folders without a filesystem target. */
  virtualProjectFolders?: boolean;
  /** Items for this menu (empty for none); called synchronously while the menu is built. */
  items(menu: ContextMenuId, ctx: MenuGroupContext): MenuItem[];
  /** Optional async preparation before the menu opens (e.g. reading the file), bounded by the caller. */
  prepare?(menu: ContextMenuId, ctx: MenuGroupContext): Promise<void>;
}

const menuGroups = new Map<string, MenuGroupContribution>();

export function registerMenuGroup(group: MenuGroupContribution): () => void {
  menuGroups.set(group.id, group);
  return () => {
    if (menuGroups.get(group.id) === group) menuGroups.delete(group.id);
  };
}

function groupsFor(menu: ContextMenuId, ctx: MenuGroupContext): MenuGroupContribution[] {
  const virtualOnly = menu === "projectView" && !ctx.paths.length && !!ctx.projectView?.nodes.length;
  return [...menuGroups.values()]
    .filter((g) => g.menus.includes(menu) && (!virtualOnly || g.virtualProjectFolders))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

/**
 * Contributed items for `menu`, each non-empty group followed by a separator. A menu with a place
 * for the `top` groups asks for them and the `rest` separately.
 */
export function menuGroupItems(menu: ContextMenuId, ctx: MenuGroupContext, part?: "top" | "rest"): MenuItem[] {
  const out: MenuItem[] = [];
  for (const g of groupsFor(menu, ctx)) {
    if (part && !!g.top !== (part === "top")) continue;
    let items: MenuItem[] = [];
    try {
      items = g.items(menu, ctx);
    } catch (e) {
      console.error(`menu group ${g.id} failed`, e);
    }
    if (items.length) out.push(...items, { kind: "separator" });
  }
  return out;
}

export interface GitMenuContext {
  /** The file or directory the menu targets (one path, or the selection). */
  paths: string[];
  /** Whether any target is a directory (Git menus of folders scope some actions). */
  dirs?: boolean[];
  /** Show file-revision actions (Compare with Revision…, Show Current Revision): one file only. */
  file?: boolean;
  /** Show Add to .gitignore: the selection excludes the project root (which cannot be ignored). */
  ignore?: boolean;
  editorSelection?: boolean;
  /** 0-based caret line when the menu opens in the editor: the file's diffs start there. */
  caretLine?: number;
}

/**
 * Git › shared by the editor, editor tab and project view menus (IDEA keeps the
 * per-menu groups in sync). Items are plain action rows, so unregistered actions
 * disappear and `vcsAvailable` gates enablement on its own.
 */
/** The label of the shared version control submenu: the system of `paths`' root, else the selected root's. */
export function vcsMenuLabel(paths?: readonly string[]): string {
  return contextFor(paths?.length ? [...paths] : undefined).vcsKind === "subversion" ? "Subversion" : "Git";
}

export function gitMenuItems({ paths, dirs, file, ignore, editorSelection, caretLine }: GitMenuContext): MenuItem[] {
  const arg = paths.length === 1 ? paths[0]! : paths;
  const some = paths.length > 0;
  const single = paths.length === 1 ? paths[0]! : null;
  // Unregistered actions drop out (the project view's submenu() never shows an empty menu).
  // So do actions the root's version control system does not have (`visibleWhen`).
  // The system of the files the menu is for, not of the selected root (a mixed project).
  const ctx = contextFor(some ? [...paths] : undefined);
  const listed = (id: string): boolean => {
    const a = getAction(id);
    return !!a && isActionVisible(a, ctx);
  };
  const act = (action: string, label?: string): MenuItem | null =>
    listed(action) ? { kind: "action", action, arg, ...(label ? { label } : {}) } : null;
  // Rows without an argument act on a repository: the one of the files, selected first.
  const scope = some ? { context: argKeys([...paths]), before: vcsScope?.(paths) } : {};
  const action = (id: string, label?: string): MenuItem | null =>
    listed(id) ? { kind: "action", action: id, ...(label ? { label } : {}), ...scope } : null;
  const svn = ctx.vcsKind === "subversion";
  const nonNull = (items: (MenuItem | null)[]): MenuItem[] => items.filter((i): i is MenuItem => i !== null);
  const leadPath = paths[0] ?? "";
  const leadName = leadPath.split(/[\\/]/).filter(Boolean).pop() ?? leadPath;
  const leadDot = leadName.lastIndexOf(".");
  const leadExt = leadDot > 0 && leadDot < leadName.length - 1 ? `*${leadName.slice(leadDot)}` : null;
  const ignoreSubmenu = ignore
    ? svn
      ? leadPath
        ? nonNull([
            act("svn.ignoreName", tx`Ignore ${leadName}`),
            ...(leadExt ? [act("svn.ignoreExtension", tx`Ignore ${leadExt}`)] : []),
          ])
        : []
      : nonNull([act("vcs.ignoreShared", ".gitignore"), act("vcs.ignoreLocal", ".git/info/exclude")])
    : [];
  const github = nonNull([
    action("github.pullRequests"),
    action("github.createPullRequest"),
    action("github.checkoutPullRequest"),
    action("github.openInBrowser"),
    // The editor menu shares its selection (no argument); the others, their files.
    editorSelection ? action("github.createGist") : act("github.createGist"),
    action("github.shareProject"),
    action("github.actions.show"),
  ]);
  const actAtCaret = (id: string, label?: string): MenuItem | null =>
    single && caretLine !== undefined && listed(id)
      ? { kind: "action", action: id, arg: { path: single, line: caretLine }, ...(label ? { label } : {}) }
      : act(id, label);
  const items: (MenuItem | null)[] = [
    single && !dirs?.[0] ? act("vcs.commit", "Commit File…") : act("vcs.commit", "Commit…"),
    act("vcs.addToVcs", "Add"),
    // Subversion's Update File / Update Directory, named for the selection as in IDEA.
    act(
      "svn.updateFiles",
      single ? (dirs?.[0] ? "Update Directory" : "Update File") : dirs?.[0] ? "Update Directories" : "Update Files",
    ),
    ...(ignoreSubmenu.length
      ? [{ label: svn ? "Ignore in Subversion (svn:ignore)" : "Add to .gitignore", submenu: ignoreSubmenu } as MenuItem]
      : []),
    { kind: "separator" },
    ...(file ? ([act("vcs.annotate", svn ? "Annotate" : "Annotate with Git Blame")] as (MenuItem | null)[]) : []),
    actAtCaret("vcs.showDiff", "Show Diff"),
    ...(some ? ([act("vcs.compareWithBranch", "Compare with Branch…")] as (MenuItem | null)[]) : []),
    ...(file ? ([actAtCaret("vcs.compareWithRevision", "Compare with Revision…")] as (MenuItem | null)[]) : []),
    ...(file ? ([actAtCaret("vcs.compareWithLatest")] as (MenuItem | null)[]) : []),
    ...(some ? ([act("vcs.showHistory", "Show History")] as (MenuItem | null)[]) : []),
    ...(file ? ([act("vcs.showCurrentRevision", "Show Current Revision")] as (MenuItem | null)[]) : []),
    ...(editorSelection ? [action("vcs.showHistoryForSelection", "Show History for Selection")] : []),
    act("vcs.rollback", "Rollback…"),
    { kind: "separator" },
    action("vcs.push", "Push…"),
    act("vcs.pull", "Pull…"),
    action("vcs.fetch", "Fetch"),
    { kind: "separator" },
    act("vcs.merge", "Merge…"),
    act("vcs.rebase", "Rebase…"),
    { kind: "separator" },
    action("vcs.branches", "Branches…"),
    action("vcs.newBranch", "New Branch…"),
    action("vcs.newTag", "New Tag…"),
    action("vcs.resetHead", "Reset HEAD…"),
    { kind: "separator" },
    action("vcs.stash", "Stash Changes…"),
    action("vcs.unstash", "Unstash Changes…"),
    { kind: "separator" },
    // What only Subversion has.
    ...(svn
      ? [
          action("svn.merge", "Merge From…"),
          action("svn.updateOptions", "Update Directory…"),
          act("svn.browseRepository", "Browse Repository…"),
          act("svn.export", "Export…"),
          action("svn.switchUrl", "Switch to URL…"),
          action("svn.compareWithBranch", "Compare with Branch…"),
          action("svn.configureBranches", "Configure Branches…"),
          { kind: "separator" } as MenuItem,
          act("svn.lock", "Lock…"),
          act("svn.unlock", "Unlock"),
          act("svn.properties", "Properties…"),
          act("svn.cleanup", "Cleanup"),
          act("svn.relocate", "Relocate…"),
          act("svn.copyUrl", "Copy URL"),
          { kind: "separator" } as MenuItem,
        ]
      : []),
    ...(github.length && !svn ? [{ label: "GitHub", icon: "github", submenu: github } as MenuItem] : []),
    action("vcs.manageRemotes", "Manage Remotes…"),
    action("vcs.clone", "Get from Version Control…"),
  ];
  return items.filter((i): i is MenuItem => i !== null);
}

// Selects the repository of the given files before a repository-wide action runs from their
// menu (a project with several repositories). Provided by features/vcs.
let vcsScope: ((paths: readonly string[]) => (() => Promise<void>) | undefined) | undefined;

export function provideVcsScope(fn: typeof vcsScope): () => void {
  vcsScope = fn;
  return () => {
    if (vcsScope === fn) vcsScope = undefined;
  };
}

// Project view selection, for actions run outside the project view (Find Action,
// main menu) right after it had focus. Provided by features/project-tree.
let projectSelection: (() => string[]) | undefined;
let projectFolders: (() => string[]) | undefined;

export function provideProjectViewSelection(get: () => string[], folders?: () => string[]): () => void {
  projectSelection = get;
  projectFolders = folders;
  return () => {
    if (projectSelection === get) projectSelection = projectFolders = undefined;
  };
}

/** Selected project view paths (absolute); empty without a project view. */
export const projectViewSelection = (): string[] => projectSelection?.() ?? [];

/** The folders among them. */
export const projectViewFolders = (): string[] => projectFolders?.() ?? [];

// Project view folders whose contents are shown, for plugins that decorate the tree as it
// opens (the `project-tree-expanded` event). Provided by features/project-tree.
let projectExpanded: (() => string[]) | undefined;
const projectExpandedListeners = new Set<(paths: readonly string[]) => void>();

export function provideProjectViewExpanded(get: () => string[]): () => void {
  projectExpanded = get;
  return () => {
    if (projectExpanded === get) projectExpanded = undefined;
  };
}

/** Expanded project view folders (absolute paths); empty without a project view. */
export const projectViewExpanded = (): string[] => projectExpanded?.() ?? [];

/** Called by the project view with the folders it newly expanded. */
export function notifyProjectViewExpanded(paths: readonly string[]): void {
  for (const listener of projectExpandedListeners) listener(paths);
}

export function onProjectViewExpanded(listener: (paths: readonly string[]) => void): () => void {
  projectExpandedListeners.add(listener);
  return () => projectExpandedListeners.delete(listener);
}

const buildSyncedListeners = new Set<(tool: BuildTool, ok: boolean) => void>();

/** Called by build tools when a Maven or Gradle sync finishes. */
export function notifyBuildSynced(tool: BuildTool, ok: boolean): void {
  for (const listener of buildSyncedListeners) listener(tool, ok);
}

export function onBuildSynced(listener: (tool: BuildTool, ok: boolean) => void): () => void {
  buildSyncedListeners.add(listener);
  return () => buildSyncedListeners.delete(listener);
}

/** One Java debug session's HotSwap reload: what it redefined, and how it went. */
export interface JavaClassesRedefinedEvent {
  /** The debug session's id. */
  session: string;
  /** Its run configuration's id; null for a session started without one (an attach). */
  config: string | null;
  classes: string[];
  error: string | null;
}

const javaClassesRedefinedListeners = new Set<(event: JavaClassesRedefinedEvent) => void>();

/** Called by the debugger after a session's HotSwap reload (the plugin runtime posts `java-classes-redefined`). */
export function notifyJavaClassesRedefined(event: JavaClassesRedefinedEvent): void {
  for (const listener of javaClassesRedefinedListeners) listener(event);
}

export function onJavaClassesRedefined(listener: (event: JavaClassesRedefinedEvent) => void): () => void {
  javaClassesRedefinedListeners.add(listener);
  return () => javaClassesRedefinedListeners.delete(listener);
}

// Commit / Local Changes selection while that tool window has focus. Provided by
// features/vcs so Deployment (and similar) shortcuts see multi-file picks there.
let changesSelection: (() => string[]) | undefined;

export function provideChangesViewSelection(get: () => string[]): () => void {
  changesSelection = get;
  return () => {
    if (changesSelection === get) changesSelection = undefined;
  };
}

/** Selected change-tree paths (absolute) while Commit/Local Changes is focused. */
export const changesViewSelection = (): string[] => changesSelection?.() ?? [];

/** The project view node the user last selected; `dir` decides the icon and popup of the last crumb. */
export interface ProjectViewLead {
  path: string;
  dir: boolean;
}

/**
 * The project view's current node, for the navigation bar: IDEA's bar shows the
 * tree while that is the user's context and returns to the editor's file once the
 * editor takes over (focus, tab switch). `null` = the editor is the context.
 */
export const useProjectViewLead = create<{ lead: ProjectViewLead | null }>(() => ({ lead: null }));

/** The Project view lead while the editor does not have focus. */
export function projectViewContextLead(): ProjectViewLead | null {
  return getContext().editorFocus ? null : useProjectViewLead.getState().lead;
}

export function setProjectViewLead(lead: ProjectViewLead | null) {
  const prev = useProjectViewLead.getState().lead;
  if (prev?.path === lead?.path && prev?.dir === lead?.dir) return;
  useProjectViewLead.setState({ lead });
}

/** Hands the context back to the editor. */
export function clearProjectViewLead() {
  if (useProjectViewLead.getState().lead) useProjectViewLead.setState({ lead: null });
}

/** Runs the groups' `prepare` hooks, giving up after `timeoutMs` so the menu never waits long. */
export async function prepareMenuGroups(menu: ContextMenuId, ctx: MenuGroupContext, timeoutMs = 200): Promise<void> {
  const pending = groupsFor(menu, ctx)
    .map((g) => g.prepare?.(menu, ctx).catch(() => undefined))
    .filter((p): p is Promise<void> => !!p);
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(pending), new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
  clearTimeout(timer);
}
