/**
 * Project view state: lazily loaded listings, expansion / selection (keyed by
 * node key: the path, namespaced below External Libraries), view options, inline editing and the internal clipboard.
 * Kept outside React so actions (keyboard, Find Action, context menu) share it.
 */
import { create } from "zustand";
import type { UnrealProjectInfo, UnityProjectInfo } from "@/bindings";
import { call } from "@/platform/ipc";
import { commands, type FileEntry, type OutlineItem } from "@/bindings";
import { isLibraryPath } from "@/editor/api";
import { withDocument } from "@/editor/lsp/files";
import { fromBase64 } from "@/platform/base64";
import { IpcError } from "@/platform/ipc";
import {
  cachedVirtualDescription,
  isDotnetLibraryDocument,
  isRoslynMetadataAsSourcePath,
  isVirtualUri,
  libraryEntryPaths,
  matchDotnetDependency,
  matchKotlinTempEntry,
  parseCSharpVirtualUri,
  parseJvmSourceHeader,
  parseKotlinTempLibraryPath,
  parseRoslynMetadataAsSource,
  ROSLYN_HEAD_SIZE,
  sourceOriginEntryPaths,
  type CSharpVirtualUri,
  type KotlinTempLibraryPath,
} from "@/platform/virtualDocs";
import { isIgnoredName } from "@/platform/ignoredNames";
import { tx, txPart } from "@/platform/i18n";
import { maybeEditorService, notifications, toolWindowService } from "@/workbench/contributions";
import {
  isPluginProjectViewPane,
  provideProjectViewPaneService,
  useProjectViewPanes,
  type ProjectViewPane,
  type ProjectViewPaneId,
} from "@/workbench/projectViewPanes";
import { editorPrefs } from "@/platform/editorSettings";
import { libraryClassEntry, validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { webResourceRoots } from "@/platform/projectFacets";
import { isConfiguredLibraryDirectory } from "./addLibrary";
import { ipcPath, isArchiveFilePath, isArchivePath } from "@/platform/paths";
import { projectLocation } from "@/platform/remote";
import {
  DEFAULT_TREE_OPTIONS,
  GROUP_PREFIX,
  buildModel,
  buildPathsModel,
  compareNames,
  extraFolders,
  isGroupKey,
  isLibKey,
  keyLike,
  libKey,
  pathOfKey,
  withExtraRoots,
  withReadOnlyFolders,
  dropListings,
  entryListsName,
  isDirEntry,
  mergeListing,
  nodeKeyFor,
  planRefresh,
  visibleEntries,
  visibleInfo,
  unityAssetsRoot,
  unityPackagesRoot,
  unityPathVisible,
  unityViewRootFor,
  unrealPathVisible,
  type ExtraRoot,
  type Placeholder,
  type ProjectNode,
  type TreeModel,
  type TreeOptions,
} from "./model";
import { projectFs } from "./fs";
import { isFlattened, packageRoots, withFlatPackages, type PackageRoots } from "./flattenPackages";
import { useFileNesting, withFileNesting, type FileNestingConfig } from "./fileNesting";
import {
  ancestorsInTree,
  inlinedFoldersOf,
  projectNativeTree,
  projectionInput,
  type DirectoryProjection,
} from "./projectViewProjection";
import { PROJECT_TYPES, type ProjectType } from "@/ui/projectType";
import {
  projectViewRoots,
  useProjectViewRoots,
  type ProjectViewLead,
  type ProjectViewRootContribution,
  type ProjectViewRootEntry,
} from "@/workbench/contributions";
import {
  ancestorsWithin,
  insideAnyOf,
  isInside,
  isSameOrInside,
  joinPath,
  nameOf,
  parentOf,
  type PackageKind,
} from "./paths";

export interface ViewOptions extends TreeOptions {
  showUnityMetaWarnings: boolean;
  /** Select the active editor's file in the tree (IDEA: Always Select Opened File). */
  autoscrollFromSource: boolean;
  /** Open the selected file on single click or keyboard navigation (IDEA: Open Files with Single Click). */
  singleClickOpen: boolean;
  /** Single click on a folder row expands / collapses it (IDEA: Open Directories with Single Click). */
  singleClickExpand: boolean;
  /** Show a file's declarations as expandable rows below it. */
  showMembers: boolean;
  /** Show the location of each project root beside its name. */
  showRootPaths: boolean;
  /** Show each file's size and modification date beside its name. */
  showFileDetails: boolean;
  /** List Scratches and Consoles below the project in the Project pane. */
  showScratches: boolean;
  /** Rows wider than the pane scroll sideways; off clips long names (VS Code's horizontal scrolling). */
  horizontalScroll: boolean;
  /** The Solution pane lists what its projects leave out (`bin`, `obj`), as Rider's Show All Files. */
  showAllFiles: boolean;
}

export const DEFAULT_VIEW_OPTIONS: ViewOptions = {
  ...DEFAULT_TREE_OPTIONS,
  showUnityMetaWarnings: true,
  autoscrollFromSource: false,
  singleClickOpen: false,
  singleClickExpand: false,
  showMembers: false,
  showRootPaths: true,
  showFileDetails: false,
  showScratches: true,
  horizontalScroll: true,
  showAllFiles: false,
};

function storedOptions(): ViewOptions {
  const saved = readJson<Partial<ViewOptions> & { previewTab?: unknown; autoscrollToSource?: unknown }>(OPTIONS_KEY);
  const options = { ...DEFAULT_VIEW_OPTIONS, ...saved };
  // Former view-only switch, now the editor's preview tab setting (`previewTabEnabled`).
  delete (options as { previewTab?: unknown }).previewTab;
  // Former duplicate of `singleClickOpen` (IDEA's old name for Open Files with Single Click).
  if (saved?.autoscrollToSource === true && saved.singleClickOpen === undefined) {
    options.singleClickOpen = true;
  }
  delete (options as { autoscrollToSource?: unknown }).autoscrollToSource;
  if (!["name", "type", "modified"].includes(options.sortBy)) options.sortBy = "name";
  return options;
}

/** IDEA's Project view panes ("Project ▾" in the tool window header). */
type BuiltinViewMode =
  | "unity"
  | "unreal"
  | "solution"
  | "project"
  | "projectFiles"
  | "openFiles"
  | "changedFiles"
  | "scratches"
  | "scope";

export type ViewMode = BuiltinViewMode | ProjectViewPaneId;
type CachedDirectoryProjection = DirectoryProjection & { options: ViewOptions };

export const VIEW_MODES: ReadonlyArray<[BuiltinViewMode, string]> = [
  ["unity", "Unity"],
  ["unreal", "Unreal"],
  ["solution", "Solution"],
  ["project", "Project"],
  ["projectFiles", "Project Files"],
  ["openFiles", "Open Files"],
  ["changedFiles", "All Changed Files"],
  ["scratches", "Scratches and Consoles"],
];

/** Modes listing just some files (expanded as they appear). */
export const isFilteredMode = (mode: ViewMode) => mode === "openFiles" || mode === "changedFiles" || mode === "scope";

export type Editing =
  | { kind: "new"; parent: string; nodeKind: "file" | "dir"; pkg?: PackageKind }
  | { kind: "rename"; key: string; path: string };

export interface Clipboard {
  paths: string[];
  cut: boolean;
  /** Server paths cannot be represented by the client's OS file list. */
  remote?: boolean;
  /** Pending OS hand-off, so a read cannot invalidate this copy before its write finishes. */
  osWrite?: Promise<boolean>;
}

interface ProjectTreeState {
  unity: UnityProjectInfo | null;
  unreal: UnrealProjectInfo | null;
  /** A project root holds a .NET solution or project file (the Solution pane); null until every root was read. */
  dotnet: boolean | null;
  root: string | null;
  name: string;
  members: readonly string[] | null;
  /** Workspace members renamed with File › Rename Project…, by root; others show their folder name. */
  memberNames: Readonly<Record<string, string>>;
  projectTypes: ReadonlyMap<string, ProjectType>;
  listings: ReadonlyMap<string, readonly FileEntry[]>;
  slowListings: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  individualFolders: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  selectedSegments: ReadonlyMap<string, string>;
  lead: string | null;
  options: ViewOptions;
  editing: Editing | null;
  clipboard: Clipboard | null;
  /** A path to select (and scroll to) once its row is visible. */
  /** `explain`: say which view option hides the path when only an ancestor can be selected. */
  revealRequest: {
    path: string;
    focus: boolean;
    seq: number;
    explain?: boolean;
    projectionPending?: "listings" | "providers";
  } | null;
  /** Folder key highlighted as drop target. */
  dropTarget: string | null;
  mode: ViewMode;
  projectViewProjections: ReadonlyMap<string, CachedDirectoryProjection>;
  /** Folders the active plugin pane shows as their contents. */
  inlinedFolders: ReadonlySet<string>;
  /** Files open in editor tabs (Open Files mode). */
  openFiles: readonly string[];
  /** Files with VCS changes (All Changed Files mode). */
  changedFiles: readonly string[];
  /** The user scope a "scope" pane shows (Settings › Scopes), by name. */
  scope: string | null;
  /** The files of `scope`. */
  scopeFiles: readonly string[];
  /** Loaded document outlines per file path, for the "Show Members" rows (empty for unsupported files). */
  outlines: ReadonlyMap<string, readonly OutlineItem[]>;
  /** Project/workspace roots whose directory cannot currently be read (unmounted volume, etc.). */
  unavailableRoots: ReadonlySet<string>;
  /**
   * The listings come from the remote tree cache and are being read again (#8677): when they
   * were saved (null when the cache does not say). File operations wait for the live tree.
   */
  cached: { savedAtMs: number | null } | null;
}

const EMPTY_UNAVAILABLE: ReadonlySet<string> = new Set();
const NO_PROJECTIONS: Pick<ProjectTreeState, "projectViewProjections" | "inlinedFolders"> = {
  projectViewProjections: new Map(),
  inlinedFolders: new Set(),
};

const OPTIONS_KEY = "openidea.projectTree.options";
const MODE_KEY = "openidea.projectTree.mode";
const SCOPE_KEY = "openidea.projectTree.scope";
const expandedKey = (root: string) => `openidea.projectTree.expanded:${root}`;
const solutionExpandedKey = (root: string) => `openidea.projectTree.expanded.solution:${root}`;
const MAX_PERSISTED = 3000;

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable or full: expansion just isn't remembered */
  }
}

export const useProjectTree = create<ProjectTreeState>(() => ({
  unity: null,
  unreal: null,
  dotnet: null,
  root: null,
  name: "",
  members: null,
  memberNames: {},
  projectTypes: new Map(),
  listings: new Map(),
  slowListings: new Set(),
  expanded: new Set(),
  individualFolders: new Set(),
  selected: new Set(),
  selectedSegments: new Map(),
  lead: null,
  options: storedOptions(),
  editing: null,
  clipboard: null,
  revealRequest: null,
  dropTarget: null,
  mode: readMode(),
  ...NO_PROJECTIONS,
  openFiles: [],
  changedFiles: [],
  scope: readJson<string>(SCOPE_KEY),
  scopeFiles: [],
  outlines: new Map(),
  unavailableRoots: EMPTY_UNAVAILABLE,
  cached: null,
}));

function readMode(): ViewMode {
  const m = readJson<string>(MODE_KEY);
  if (m === "scope" && readJson<string>(SCOPE_KEY)) return "scope";
  // A plugin pane's id is kept too: the pane may only register later in the
  // session, and `startProjectViewPanes` falls back to Project until then.
  if (m && isPluginProjectViewPane(m)) return m;
  return VIEW_MODES.find(([id]) => id === m)?.[0] ?? "project";
}

const get = () => useProjectTree.getState();
const set = (patch: Partial<ProjectTreeState>) => useProjectTree.setState(patch);

// ---------------------------------------------------------------------------
// Derived model (memoised on its inputs so React and actions share one instance)

let memo: {
  unity: UnityProjectInfo | null;
  unreal: UnrealProjectInfo | null;
  root: string | null;
  name: string;
  members: readonly string[] | null;
  memberNames: ProjectTreeState["memberNames"];
  projectTypes: ProjectTreeState["projectTypes"];
  listings: ProjectTreeState["listings"];
  inlinedFolders: ReadonlySet<string>;
  options: ViewOptions;
  individualFolders: ProjectTreeState["individualFolders"];
  editing: Editing | null;
  mode: ViewMode;
  files: readonly string[] | null;
  extras: ReadonlyMap<string, ProjectViewRootContribution>;
  facets: unknown;
  attached: unknown;
  nesting: FileNestingConfig;
  flat: PackageRoots | null;
  model: TreeModel;
} | null = null;

/** The source roots whose packages the pane flattens, if it does. */
const flatRootsOf = (s: ProjectTreeState) =>
  s.root && s.mode === "project" && s.options.flattenPackages ? packageRoots(s.root) : null;

let flatOptions: { base: TreeOptions; flat: PackageRoots; options: TreeOptions } | undefined;

const EMPTY_MODEL: TreeModel = { roots: [], children: new Map(), byKey: new Map(), keyOfPath: new Map() };

const filesOf = (s: ProjectTreeState) =>
  s.mode === "openFiles"
    ? s.openFiles
    : s.mode === "changedFiles"
      ? s.changedFiles
      : s.mode === "scope"
        ? s.scopeFiles
        : null;

function treeOptions(s: ProjectTreeState): TreeOptions {
  if (s.mode === "unity" && s.unity && s.root) return { ...s.options, compact: false, unityRoot: s.root };
  if (s.mode === "unreal" && s.unreal && s.root) return { ...s.options, compact: false, unrealRoot: s.root };
  return s.individualFolders.size ? { ...s.options, individualFolders: s.individualFolders } : s.options;
}

/** Whether any logical Solution roots are registered (only C# / Unity projects contribute them). */
export function hasSolutionRoots(
  roots: ReadonlyMap<string, ProjectViewRootContribution> = useProjectViewRoots.getState().roots,
): boolean {
  for (const root of roots.values()) if (root.view === "solution") return true;
  return false;
}

/** Whether the .NET project gets the default Solution pane: a .NET project that isn't an engine project. */
export const solutionAvailable = (s: Pick<ProjectTreeState, "dotnet" | "unity" | "unreal">) =>
  !!s.dotnet && !s.unity && !s.unreal;

/** Whether the logical Solution view exists for this project (C# / Unity projects contribute its roots). */
export function solutionViewAvailable(
  unity: UnityProjectInfo | null = get().unity,
  roots: ReadonlyMap<string, ProjectViewRootContribution> = useProjectViewRoots.getState().roots,
  dotnet: boolean | null = get().dotnet,
  unreal: UnrealProjectInfo | null = get().unreal,
): boolean {
  return (
    hasSolutionRoots(roots) ||
    (!!unity && (unity.solutions.length > 0 || unity.projects.length > 0)) ||
    (!!dotnet && !unity && !unreal)
  );
}

/** Whether a built-in or plugin pane can be selected for the current project. */
export function modeAvailable(
  s: Pick<ProjectTreeState, "unity" | "unreal" | "dotnet">,
  mode: ViewMode,
  roots: ReadonlyMap<string, ProjectViewRootContribution> = useProjectViewRoots.getState().roots,
): boolean {
  if (mode === "unity") return !!s.unity;
  if (mode === "unreal") return !!s.unreal;
  if (mode === "solution") return solutionViewAvailable(s.unity, roots, s.dotnet, s.unreal);
  return !isPluginProjectViewPane(mode) || useProjectViewPanes.getState().panes.has(mode);
}

/** An entry and its children without the names their folders leave out. */
const withAllFiles = <T extends ProjectViewRootEntry>(entry: T): T => {
  const all: T = { ...entry, ...(entry.children && { children: entry.children.map(withAllFiles) }) };
  delete all.excludeNames;
  delete all.includeNames;
  delete all.includePrefixes;
  return all;
};

/**
 * The roots the Solution pane lists: the solutions and standalone projects. Show All Files adds what
 * their projects leave out: `bin`, `obj` and the files that are no project item.
 */
const solutionRoots = (
  contributed: readonly ProjectViewRootContribution[],
  showAll = get().options.showAllFiles,
): ProjectViewRootContribution[] => {
  const roots = contributed.filter((r) => r.view === "solution");
  return showAll ? roots.map(withAllFiles) : roots;
};

/** Scratches and Database Consoles: the roots Show Scratches and Consoles shows and hides. */
const isScratchRoot = (r: { scope?: string }) => r.scope === "scratches";

/** Everything the Solution pane lists: its solutions and projects, then the Scratches and Database Consoles roots. */
const solutionPaneRoots = (
  all: readonly ProjectViewRootContribution[],
  options: ViewOptions,
): ProjectViewRootContribution[] => [
  ...solutionRoots(all, options.showAllFiles),
  ...(options.showScratches ? all.filter(isScratchRoot) : []),
];

/** The contributed roots the current pane lists. Unity generates a C# project per assembly: its pane hides them. */
function paneViewRoots(
  s: ProjectTreeState,
  all: readonly ProjectViewRootContribution[],
): ProjectViewRootContribution[] {
  const roots = all.filter((r) => (s.mode === "solution" ? r.view === "solution" : r.view !== "solution"));
  return s.mode === "unity" && s.unity && !s.options.showUnityGenerated ? roots.filter((r) => !r.generated) : roots;
}

function selectNativeModel(s: ProjectTreeState): TreeModel {
  const files = filesOf(s);
  const facets = useProject.getState().settings?.projectStructure?.facets;
  const attached = useProjectRoots.getState().attached;
  const nesting = useFileNesting.getState().config;
  const flat = flatRootsOf(s);
  if (
    memo &&
    memo.unity === s.unity &&
    memo.unreal === s.unreal &&
    memo.root === s.root &&
    memo.name === s.name &&
    memo.members === s.members &&
    memo.memberNames === s.memberNames &&
    memo.projectTypes === s.projectTypes &&
    memo.listings === s.listings &&
    memo.inlinedFolders === s.inlinedFolders &&
    memo.options === s.options &&
    memo.individualFolders === s.individualFolders &&
    memo.editing === s.editing &&
    memo.mode === s.mode &&
    memo.files === files &&
    memo.facets === facets &&
    memo.attached === attached &&
    memo.nesting === nesting &&
    memo.flat === flat &&
    memo.extras === useProjectViewRoots.getState().roots
  )
    return memo.model;
  const placeholder: Placeholder | null =
    s.editing?.kind === "new" ? { parent: s.editing.parent, kind: s.editing.nodeKind } : null;
  const extras = useProjectViewRoots.getState().roots;
  let options = treeOptions(s);
  const webRoots = [
    ...(s.root && facets ? webResourceRoots(s.root, facets) : []),
    ...attached.flatMap((p) => webResourceRoots(p.root, p.structure.facets)),
  ];
  if (webRoots.length) options = { ...options, resourceRoots: new Set(webRoots) };
  if (s.inlinedFolders.size) options = { ...options, inlinedFolders: s.inlinedFolders };
  if (flat) {
    // The same object while nothing changes: file rows are reused by their options.
    if (flatOptions?.base !== options || flatOptions.flat !== flat)
      flatOptions = { base: options, flat, options: { ...options, flatRoots: flat.packages } };
    options = flatOptions.options;
  }
  const all = projectViewRoots(extras);
  const contributed = paneViewRoots(s, all);
  const unityRoot = s.mode === "unity" && s.unity && s.root ? s.root : null;
  const memberRoots = s.members
    ?.map((path) => ({ path, label: s.memberNames[path] ?? nameOf(path), icon: "" }))
    .sort((a, b) => {
      if (s.options.sortBy === "type") {
        const aType = s.projectTypes.get(a.path);
        const bType = s.projectTypes.get(b.path);
        const typeOrder =
          aType && bType
            ? compareNames(PROJECT_TYPES[aType].name, PROJECT_TYPES[bType].name)
            : aType
              ? -1
              : bType
                ? 1
                : 0;
        if (typeOrder) return typeOrder;
        return compareNames(a.label, b.label);
      }
      return a.path === s.root ? -1 : b.path === s.root ? 1 : compareNames(a.label, b.label);
    });
  // Contributed roots inside the Unity project but outside Assets / Packages were hidden by
  // the old project root; keep them out of the rooted view too (before-project generated
  // roots and library groups keep their own handling).
  const unityContributed =
    unityRoot && !memberRoots
      ? contributed.filter(
          (r) =>
            r.beforeProject ||
            r.path === undefined ||
            !isSameOrInside(r.path, unityRoot) ||
            unityViewRootFor(unityRoot, r.path) !== null,
        )
      : contributed;
  const project = () =>
    memberRoots
      ? withExtraRoots(EMPTY_MODEL, memberRoots, s.listings, options, placeholder)
      : unityRoot && !s.members
        ? buildModel(
            { path: unityAssetsRoot(unityRoot), name: nameOf(unityAssetsRoot(unityRoot)) },
            s.listings,
            options,
            placeholder,
          )
        : buildModel({ path: s.root!, name: s.name }, s.listings, options, placeholder);
  let model = EMPTY_MODEL;
  if (s.root) {
    if (s.mode === "projectFiles") model = project();
    else if (s.mode === "scratches")
      model = withExtraRoots(EMPTY_MODEL, contributed.filter(isScratchRoot), s.listings, options, placeholder);
    else if (files)
      model = buildPathsModel(
        [
          ...(memberRoots ?? [{ path: s.root, label: s.name, icon: "" }]),
          ...extraFolders(contributed).filter((r) => !r.beforeProject),
        ],
        files,
        s.options.foldersFirst,
      );
    else if (s.mode === "solution")
      model = withExtraRoots(EMPTY_MODEL, solutionPaneRoots(all, s.options), s.listings, options, placeholder);
    else {
      const roots = s.options.showScratches ? unityContributed : unityContributed.filter((r) => !isScratchRoot(r));
      const modelRoots: ExtraRoot[] =
        unityRoot && !s.members
          ? [
              {
                id: "unity.packages",
                label: nameOf(unityPackagesRoot(unityRoot)),
                icon: "folder",
                path: unityPackagesRoot(unityRoot),
              },
              ...roots,
            ]
          : roots;
      model = withExtraRoots(project(), modelRoots, s.listings, options, placeholder);
    }
    if (s.unity && s.mode === "unity" && s.root) {
      const assets = model.byKey.get(unityAssetsRoot(s.root)) ?? model.roots[0];
      if (assets) assets.detail = s.unity.editorVersion ? `Unity ${s.unity.editorVersion}` : "Unity";
    }
    if (s.unreal && s.mode === "unreal" && model.roots[0])
      model.roots[0].detail = s.unreal.engine ? `Unreal ${s.unreal.engine.id}` : "Unreal · engine not found";
    const configured = validateProjectStructure(useProject.getState().settings?.projectStructure).libraries;
    const libraries = extraFolders(contributed).flatMap((r) =>
      r.readOnly &&
      r.path !== undefined &&
      isSameOrInside(r.path, s.root!) &&
      !isConfiguredLibraryDirectory(r.path, s.root!, configured)
        ? [r.path]
        : [],
    );
    model = withReadOnlyFolders(model, libraries);
    if (
      nesting.enabled &&
      !isFilteredMode(s.mode) &&
      s.mode !== "scratches" &&
      s.mode !== "solution" &&
      !isPluginProjectViewPane(s.mode)
    )
      model = withFileNesting(model, nesting.rules);
    if (flat) model = withFlatPackages(model, flat, options);
  }
  memo = {
    unity: s.unity,
    unreal: s.unreal,
    root: s.root,
    name: s.name,
    members: s.members,
    memberNames: s.memberNames,
    projectTypes: s.projectTypes,
    listings: s.listings,
    inlinedFolders: s.inlinedFolders,
    options: s.options,
    individualFolders: s.individualFolders,
    editing: s.editing,
    mode: s.mode,
    files,
    facets,
    attached,
    nesting,
    flat,
    extras,
    model,
  };
  return model;
}

let projectionMemo:
  | {
      native: TreeModel;
      mode: ProjectViewPaneId;
      projections: ProjectTreeState["projectViewProjections"];
      model: TreeModel;
    }
  | undefined;

export function selectModel(s: ProjectTreeState): TreeModel {
  const native = selectNativeModel(s);
  const { mode, projectViewProjections: projections } = s;
  if (!isPluginProjectViewPane(mode) || !projections.size) return native;
  if (projectionMemo?.native === native && projectionMemo.mode === mode && projectionMemo.projections === projections)
    return projectionMemo.model;
  const model = projectNativeTree(native, mode, projections, s.inlinedFolders);
  projectionMemo = { native, mode, projections, model };
  return model;
}

export const currentModel = () => selectModel(get());

/**
 * Expanded folders (absolute paths), group nodes and files showing members left out. With
 * `before`, only the folders expanded since then, plus the expanded folders inside them, which
 * show again.
 */
export function expandedFolderPaths(state: ProjectTreeState, before?: ReadonlySet<string>): string[] {
  const model = selectModel(state);
  const folder = (key: string) => {
    const node = model.byKey.get(key);
    return node?.dir && !node.group ? node.path : null;
  };
  const opened = [...state.expanded].filter((key) => !before?.has(key)).flatMap((key) => folder(key) ?? []);
  if (!before) return [...new Set(opened)];
  const inside = [...state.expanded]
    .flatMap((key) => folder(key) ?? [])
    .filter((path) => opened.some((top) => path.startsWith(`${top}/`)));
  return [...new Set([...opened, ...inside])];
}

// ---------------------------------------------------------------------------
// Lifecycle

let generation = 0;
interface Expansion {
  paths: Set<string>;
  opened: Map<string, string | null>;
  cancel: () => void;
}
let activeExpansion: Expansion | undefined;
type ListingBatch = "reload" | "visible";
interface InflightRead {
  promise: Promise<boolean>;
  batch?: ListingBatch;
  expansion?: Expansion;
  /** Set when `readDir` is called. A slot wait has not snapshotted the folder yet. */
  started: boolean;
  /** Forced reads that arrived after `readDir` started; they share one follow-up. */
  reread: boolean;
}
const inflight = new Map<string, InflightRead>();
/** Listings read by a batch and not applied yet; `reload` marks folders that were loaded when read. */
const pending = new Map<
  string,
  { entries: readonly FileEntry[]; reload: boolean; batch: ListingBatch; expansion?: Expansion; recovered?: boolean }
>();
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let visibleFlush: number | undefined;

function projectRootsOf(s: Pick<ProjectTreeState, "root" | "members">): readonly string[] {
  return s.members?.length ? s.members : s.root ? [s.root] : [];
}

function isProjectRoot(path: string, s: Pick<ProjectTreeState, "root" | "members">): boolean {
  return projectRootsOf(s).includes(path);
}

/** Whether `path` is an unavailable root or lies inside one. O(1) fast path when all roots are available. */
export function isPathUnavailable(path: string, unavailable: ReadonlySet<string>): boolean {
  if (unavailable.size === 0) return false;
  for (const root of unavailable) if (isSameOrInside(path, root)) return true;
  return false;
}

/** Whether `path` lies inside a currently unavailable project root. */
export function isUnavailablePath(path: string): boolean {
  return isPathUnavailable(path, get().unavailableRoots);
}

function markRootUnavailable(root: string) {
  const { unavailableRoots } = get();
  if (unavailableRoots.has(root)) return;
  const next = new Set(unavailableRoots);
  next.add(root);
  set({ unavailableRoots: next });
}

function clearRootUnavailable(root: string) {
  const { unavailableRoots } = get();
  if (!unavailableRoots.has(root)) return;
  if (unavailableRoots.size === 1) {
    set({ unavailableRoots: EMPTY_UNAVAILABLE });
    return;
  }
  const next = new Set(unavailableRoots);
  next.delete(root);
  set({ unavailableRoots: next });
}

/** Resets the view for a newly opened project, restoring its expansion state. */
export function initProjectTree(
  root: string | null,
  name = "",
  members: readonly string[] | null = null,
  unity: UnityProjectInfo | null = null,
  unreal: UnrealProjectInfo | null = null,
) {
  originSeq++;
  cancelExpansion();
  generation++;
  inflight.clear();
  pending.clear();
  if (visibleFlush !== undefined) cancelAnimationFrame(visibleFlush);
  visibleFlush = undefined;
  outlineInflight.clear();
  clearTimeout(persistTimer);
  modeExpanded.clear();
  autoExpanded.clear();
  solutionRootsPending = false;
  const previous = get();
  const previousMode = previous.mode;
  const engineMode: ViewMode | null = unreal ? "unreal" : unity ? "unity" : null;
  // "solution" stays while the new roots are read: `dotnet` then keeps it or falls back to "project".
  const mode =
    engineMode && (previousMode === "project" || previousMode === "solution")
      ? engineMode
      : !engineMode && (previousMode === "unity" || previousMode === "unreal")
        ? "project"
        : previousMode;
  // Keep the remaining members' types visible while the workspace is rescanned.
  const projectTypes = new Map<string, ProjectType>();
  if (root === previous.root && members) {
    for (const member of members) {
      const type = previous.projectTypes.get(member);
      if (type) projectTypes.set(member, type);
    }
  }
  set({
    unity,
    unreal,
    dotnet: null,
    mode,
    ...NO_PROJECTIONS,
    root,
    name,
    members,
    projectTypes,
    listings: new Map(),
    slowListings: new Set(),
    expanded: initialExpanded(root, mode, members, unity),
    individualFolders: new Set(),
    selected: new Set(),
    selectedSegments: new Map(),
    lead: null,
    editing: null,
    clipboard: null,
    revealRequest: null,
    dropTarget: null,
    outlines: new Map(),
    unavailableRoots: EMPTY_UNAVAILABLE,
    cached: null,
  });
}

/**
 * Shows the listings a remote window saved last time for `root` (the current root) and reads
 * them again in one batch; the live listings replace them in place, keeping expansion and
 * selection. Resolves once the live tree is shown; a folder that cannot be re-read keeps the
 * tree cached (read-only) instead of leaving it half live.
 */
export async function showCachedListings(
  root: string,
  listings: ReadonlyMap<string, readonly FileEntry[]>,
  expanded: ReadonlySet<string>,
  savedAtMs: number | null,
): Promise<void> {
  if (get().root !== root || listings.size === 0) return;
  const gen = generation;
  const merged = new Map(get().listings);
  for (const [path, entries] of listings) if (!merged.has(path)) merged.set(path, entries);
  set({ listings: merged, expanded: new Set([...get().expanded, ...expanded]), cached: { savedAtMs } });
  let refreshed = false;
  try {
    refreshed = await reloadLoadedDirs([...listings.keys()]);
  } catch {
    // A transport error mid-reload can leave the tree a mix of cached and live data.
  }
  // The read-only guard stays until every cached folder was re-read.
  if (!refreshed || gen !== generation) return;
  if (get().cached) set({ cached: null });
}

/** Expansion of the modes not shown (each pane keeps its own, like IDEA's). */
const modeExpanded = new Map<ViewMode, ReadonlySet<string>>();
/** Folders of a filtered mode already expanded once (collapsing them sticks). */
const autoExpanded = new Set<string>();

const persistsExpansion = (mode: ViewMode) =>
  mode === "project" || mode === "unity" || mode === "unreal" || mode === "solution";

/** "Project" restores the persisted expansion; other panes start with their roots open. */
function initialExpanded(
  root: string | null,
  mode: ViewMode,
  members = get().members,
  unity = get().unity,
): Set<string> {
  if (!root || isFilteredMode(mode)) return new Set();
  if (mode === "scratches")
    return new Set(
      projectViewRoots(useProjectViewRoots.getState().roots).flatMap((r) =>
        isScratchRoot(r) && r.path ? [r.path] : [],
      ),
    );
  // The tree as the user left it, like IDEA: a collapsed project root stays collapsed, and
  // nodes outside it (content roots, contributed roots) stay open.
  // Keys of nodes that no longer exist are inert. Only a first open expands the roots.
  const scope = projectLocation(root) ?? root;
  if (mode === "solution") {
    // Its roots come with the .NET scan: `expandSolutionRoots` opens them on a first open.
    const persisted = readJson<string[]>(solutionExpandedKey(scope));
    solutionRootsPending = !persisted;
    return new Set(persisted ?? []);
  }
  const persisted = persistsExpansion(mode)
    ? (readJson<string[]>(expandedKey(scope)) ?? (scope !== root ? readJson<string[]>(expandedKey(root)) : null))
    : null;
  if (persisted) return new Set(persisted);
  if (mode === "unity" && unity) return new Set([unityAssetsRoot(root)]);
  return new Set(members ?? [root]);
}

function persistExpanded() {
  if (!persistsExpansion(get().mode)) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const { root, expanded, mode } = get();
    if (!root || !persistsExpansion(mode)) return;
    const scope = projectLocation(root) ?? root;
    writeJson(
      mode === "solution" ? solutionExpandedKey(scope) : expandedKey(scope),
      [...expanded].slice(0, MAX_PERSISTED),
    );
  }, 300);
}

/** The Solution pane's roots still wait to be opened: a first open, before the .NET scan registered them. */
let solutionRootsPending = false;

/**
 * Opens the Solution pane's roots once they are registered, on a first open of the pane, as
 * Rider shows the solution expanded. The scan's placeholder root does not count.
 */
export function expandSolutionRoots() {
  const s = get();
  if (!solutionRootsPending || s.mode !== "solution") return;
  const contributed = projectViewRoots(useProjectViewRoots.getState().roots);
  const roots = solutionRoots(contributed);
  if (!roots.some((r) => r.children?.length || r.path !== undefined)) return;
  solutionRootsPending = false;
  // Only the solution opens: the scratch roots below it, keyed by their paths, stay closed.
  const scratchPaths = new Set(contributed.flatMap((r) => (isScratchRoot(r) && r.path ? [r.path] : [])));
  const keys = currentModel()
    .roots.filter((n) => !scratchPaths.has(n.path))
    .map((n) => n.key);
  set({ expanded: new Set([...s.expanded, ...keys]) });
}

const solutionShownKey = (root: string) => `openidea.projectTree.solutionShown:${root}`;

/**
 * Opens the Solution pane in place of "Project" on the first open of a .NET project, as Rider
 * shows the solution; once per project (whichever pane it opened in), so a later choice of "Project" stays.
 */
export function showSolutionOnFirstOpen() {
  const s = get();
  if (!s.root || !solutionAvailable(s)) return;
  const key = solutionShownKey(projectLocation(s.root) ?? s.root);
  if (readJson<boolean>(key)) return;
  writeJson(key, true);
  if (s.mode === "project") setViewMode("solution");
}

/**
 * Switches the pane ("Project ▾"), remembered across sessions. Plugin panes are remembered
 * too; with `persist: false` the store changes without touching what a restart restores.
 */
export function setViewMode(mode: ViewMode, persist = true) {
  const s = get();
  if (!modeAvailable(s, mode)) return;
  if (s.mode === mode) {
    // Choosing Project while it stands in for a plugin pane that isn't loaded drops that pane.
    if (persist) writeJson(MODE_KEY, mode);
    return;
  }
  cancelExpansion();
  if (!isPluginProjectViewPane(s.mode) || useProjectViewPanes.getState().panes.has(s.mode))
    modeExpanded.set(s.mode, s.expanded);
  autoExpanded.clear();
  // Plugin panes are persisted as well; the fallback in `startProjectViewPanes` passes
  // `persist: false` so a pane that loads later can still be restored.
  if (persist) writeJson(MODE_KEY, mode);
  set({
    mode,
    ...NO_PROJECTIONS,
    expanded: modeExpanded.get(mode) ?? initialExpanded(s.root, mode, s.members, s.unity),
    selected: new Set(),
    selectedSegments: new Map(),
    lead: null,
    editing: null,
    dropTarget: null,
    revealRequest: null,
  });
  expandSolutionRoots();
}

/** Providers are queried only for loaded, expanded directories in the active plugin pane. */
export function startProjectViewPanes(): () => void {
  type Pending = { abort: AbortController; signature: string; options: ViewOptions };
  const pending = new Map<string, Pending>();
  const invalidated = new Set<string>();
  const inlineReads = new Set<string>();
  let pane: ProjectViewPane | undefined;
  let projectGeneration = generation;
  let scheduled = false;
  let stopped = false;

  const abort = (key: string, request: Pending) => {
    pending.delete(key);
    request.abort.abort();
  };

  const schedule = () => {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!stopped) sync();
    });
  };

  function sync() {
    const s = get();
    const { mode, root, options, expanded, projectViewProjections, revealRequest } = s;
    const active = isPluginProjectViewPane(mode) ? useProjectViewPanes.getState().panes.get(mode) : undefined;
    if (active !== pane || generation !== projectGeneration) {
      for (const [key, request] of pending) abort(key, request);
      invalidated.clear();
      inlineReads.clear();
      pane = active;
      projectGeneration = generation;
      if (projectViewProjections.size) {
        set(NO_PROJECTIONS);
        return;
      }
    }
    if (!active && isPluginProjectViewPane(mode)) {
      // The plugin pane is not (yet) loaded: show Project until it registers, without
      // dropping the stored pane, and restore it as soon as the pane is available again.
      setViewMode("project", false);
    } else {
      const stored = readJson<string>(MODE_KEY);
      if (
        stored &&
        stored !== mode &&
        isPluginProjectViewPane(stored) &&
        useProjectViewPanes.getState().panes.has(stored)
      )
        setViewMode(stored, false);
    }
    if (!active || !root) return;
    const native = selectNativeModel(s);
    const inputFor = (key: string) => projectPaneInput(native, s, key);
    const upToDate = (key: string, signature: string) => {
      const cached = projectViewProjections.get(key);
      return cached?.signature === signature && cached.options === options && !invalidated.has(key);
    };
    for (const [key, request] of pending) {
      if (request.options !== options || inputFor(key)?.signature !== request.signature) abort(key, request);
    }

    let revealAncestors: string[] = [];
    if (revealRequest?.projectionPending === "providers") {
      const nativeKey = nodeKeyFor(native, revealRequest.path);
      if (nativeKey) revealAncestors = ancestorsInTree(native)(nativeKey);
      const ready = revealAncestors.every((key) => {
        const input = inputFor(key);
        return !input || upToDate(key, input.signature);
      });
      if (ready) {
        const projected = selectModel(s);
        const key = nodeKeyFor(projected, revealRequest.path);
        const next = new Set(expanded);
        if (key) for (const ancestor of ancestorsInTree(projected)(key)) next.add(ancestor);
        set({ expanded: next, revealRequest: { ...revealRequest, projectionPending: undefined } });
        return;
      }
    }

    const inlinedKeys: string[] = [];
    for (const path of s.inlinedFolders) {
      const key = native.keyOfPath.get(path);
      if (key === undefined) continue;
      inlinedKeys.push(key);
      // A folder that cannot be read keeps its row; expanding it reports the error.
      if (native.children.has(key) || inlineReads.has(path)) continue;
      inlineReads.add(path);
      void loadDir(path);
    }

    for (const key of new Set([...revealAncestors, ...invalidated, ...expanded, ...inlinedKeys])) {
      if (pending.size >= 4) break;
      const input = inputFor(key);
      if (!input) {
        invalidated.delete(key);
        continue;
      }
      if (pending.has(key) || upToDate(key, input.signature)) continue;
      const request = { abort: new AbortController(), signature: input.signature, options };
      const requestGeneration = projectGeneration;
      pending.set(key, request);
      // Providers may be reloaded or the project may close while their host call is queued.
      const finish = (nodes: DirectoryProjection["nodes"]) => {
        if (pending.get(key) !== request) return;
        pending.delete(key);
        const current = get();
        if (
          requestGeneration !== generation ||
          current.mode !== mode ||
          useProjectViewPanes.getState().panes.get(active.id) !== active ||
          current.options !== options ||
          projectPaneInput(selectNativeModel(current), current, key)?.signature !== input.signature
        ) {
          schedule();
          return;
        }
        invalidated.delete(key);
        applyDirectoryProjection(current, key, { nodes, options, signature: input.signature });
      };
      void Promise.resolve()
        .then(() => {
          request.abort.signal.throwIfAborted();
          return active.modifyChildren(input.parent, input.children, { ...options }, request.abort.signal);
        })
        .then(finish, () => finish(null));
    }
  }

  const unprovide = provideProjectViewPaneService({
    refresh(viewId, directory) {
      if (!isPluginProjectViewPane(viewId) || !useProjectViewPanes.getState().panes.has(viewId)) return false;
      const s = get();
      if (s.mode !== viewId) return true;
      const native = selectNativeModel(s);
      const target = directory == null ? null : native.keyOfPath.get(ipcPath(directory));
      if (directory != null && (target == null || !native.byKey.get(target)?.dir)) return false;
      for (const key of target == null ? new Set([...s.expanded, ...s.projectViewProjections.keys()]) : [target]) {
        invalidated.add(key);
        const request = pending.get(key);
        if (request) abort(key, request);
      }
      schedule();
      return true;
    },
    select(viewId, path, focus) {
      if (
        viewId !== "project" &&
        (!isPluginProjectViewPane(viewId) || !useProjectViewPanes.getState().panes.has(viewId))
      )
        return false;
      const target = ipcPath(path);
      if (!canRevealInProjectTree(target) || !modeShows(target, viewId)) return false;
      setViewMode(viewId);
      try {
        toolWindowService().show("project", focus);
      } catch {
        /* The tool window service is not installed in model tests. */
      }
      return revealPath(target, focus, { explain: true });
    },
  });
  const unsubscribeTree = useProjectTree.subscribe((s, previous) => {
    if (isPluginProjectViewPane(s.mode) || isPluginProjectViewPane(previous.mode)) schedule();
  });
  const unsubscribePanes = useProjectViewPanes.subscribe(({ panes }, previous) => {
    for (const id of previous.panes.keys()) if (!panes.has(id)) modeExpanded.delete(id);
    schedule();
  });
  const unsubscribeRoots = useProjectViewRoots.subscribe(schedule);
  schedule();
  return () => {
    stopped = true;
    unsubscribeTree();
    unsubscribePanes();
    unsubscribeRoots();
    unprovide();
    for (const [key, request] of pending) abort(key, request);
  };
}

function projectPaneInput(model: TreeModel, s: ProjectTreeState, key: string) {
  const folder = model.byKey.get(key);
  return folder && s.root && [s.root, ...(s.members ?? [])].some((root) => isSameOrInside(folder.path, root))
    ? projectionInput(model, key)
    : null;
}

function applyDirectoryProjection(s: ProjectTreeState, key: string, answer: CachedDirectoryProjection) {
  const projectViewProjections = new Map(s.projectViewProjections).set(key, answer);
  const inlined = inlinedFoldersOf(selectNativeModel(s), projectViewProjections);
  const sameInlined =
    inlined.size === s.inlinedFolders.size && [...inlined].every((path) => s.inlinedFolders.has(path));
  // The same set while nothing changes: the native tree is rebuilt for another one.
  const answers = { projectViewProjections, inlinedFolders: sameInlined ? s.inlinedFolders : inlined };
  if (!s.selected.size && ![...s.expanded].some(isGroupKey)) {
    set(answers);
    return;
  }
  const previous = selectModel(s);
  const model = selectModel({ ...s, ...answers });
  if (model === previous) {
    set(answers);
    return;
  }
  const visibleBefore = s.selected.size ? visibleInfo(previous, s.expanded).visible : null;
  let ancestors: ReturnType<typeof ancestorsInTree> | undefined;
  let expanded: Set<string> | undefined;
  let selected: Set<string> | undefined;
  for (const id of s.expanded)
    if (!model.byKey.has(id) && previous.byKey.get(id)?.virtualFolder) (expanded ??= new Set(s.expanded)).delete(id);
  for (const id of s.selected) {
    if (!model.byKey.has(id) && previous.byKey.get(id)?.virtualFolder) (selected ??= new Set(s.selected)).delete(id);
    else if (model.byKey.has(id) && visibleBefore?.has(id)) {
      ancestors ??= ancestorsInTree(model);
      for (const ancestor of ancestors(id))
        if (!s.expanded.has(ancestor)) (expanded ??= new Set(s.expanded)).add(ancestor);
    }
  }
  set({
    ...answers,
    expanded: expanded ?? s.expanded,
    selected: selected ?? s.selected,
    lead: selected && s.lead && !selected.has(s.lead) ? null : s.lead,
  });
}

/** Open Files / All Changed Files: expands folders the first time they appear. */
export function autoExpand(model: TreeModel) {
  const s = get();
  if (!isFilteredMode(s.mode)) return;
  let next: Set<string> | null = null;
  for (const [key, node] of model.byKey) {
    if (!node.dir || autoExpanded.has(key)) continue;
    autoExpanded.add(key);
    if (!s.expanded.has(key)) (next ??= new Set(s.expanded)).add(key);
  }
  if (next) set({ expanded: next });
}

export function setOpenFiles(paths: readonly string[]) {
  const prev = get().openFiles;
  if (prev.length !== paths.length || prev.some((p, i) => p !== paths[i])) set({ openFiles: [...paths] });
}

/** Shows the user scope `name` as a pane of the Project view (IDEA's scope views). */
export function setScopeView(name: string) {
  const s = get();
  if (s.mode === "scope" && s.scope === name) return;
  writeJson(SCOPE_KEY, name);
  if (s.mode === "scope") {
    autoExpanded.clear();
    set({ scope: name, scopeFiles: [], expanded: new Set(), selected: new Set(), lead: null, editing: null });
    return;
  }
  set({ scope: name, scopeFiles: [] });
  setViewMode("scope");
}

export function setScopeFiles(paths: readonly string[]) {
  const prev = get().scopeFiles;
  if (prev.length !== paths.length || prev.some((p, i) => p !== paths[i])) set({ scopeFiles: [...paths] });
}

export function setChangedFiles(paths: readonly string[]) {
  const prev = get().changedFiles;
  if (prev.length !== paths.length || prev.some((p, i) => p !== paths[i])) set({ changedFiles: [...paths] });
}

export function setExpanded(expanded: ReadonlySet<string>) {
  cancelExpansion();
  set({ expanded });
  persistExpanded();
}

export function showIndividualFolders(node: ProjectNode) {
  const { expanded, individualFolders } = get();
  const ancestorKeys = node.chain.slice(0, -1).map((path) => keyLike(node.key, path));
  cancelExpansion();
  set({
    expanded: new Set([...expanded, ...ancestorKeys]),
    individualFolders: new Set([...individualFolders, ...node.chain]),
  });
  persistExpanded();
}

/** Expands or collapses a folder node; expanding a compacted chain opens every folder in it. */
export function toggleExpanded(node: Pick<ProjectNode, "key" | "chain">) {
  const next = new Set(get().expanded);
  if (next.has(node.key)) next.delete(node.key);
  else {
    next.add(node.key);
    for (const p of node.chain) next.add(keyLike(node.key, p));
  }
  setExpanded(next);
}

/** True during a passive non-focused reveal (e.g. Autoscroll from Source) so the tree does not steal context lead. */
export let selectionIsPassive = false;

export function setSelection(
  selected: ReadonlySet<string>,
  lead: string | null,
  segment?: string,
  { passive = false }: { passive?: boolean } = {},
) {
  const selectedSegments = new Map(get().selectedSegments);
  for (const key of selectedSegments.keys()) {
    if (!selected.has(key) || key === lead) selectedSegments.delete(key);
  }
  if (lead && selected.has(lead) && segment) selectedSegments.set(lead, segment);
  selectionIsPassive = passive;
  try {
    set({ selected, lead, selectedSegments });
  } finally {
    selectionIsPassive = false;
  }
}

/** Resolve a compacted row to the directory picked within it, keeping its tree identity. */
export function segmentTarget(node: ProjectNode, path = get().selectedSegments.get(node.key)): ProjectNode {
  if (!path || path === node.path || !node.chain.includes(path)) return node;
  const entry =
    get()
      .listings.get(parentOf(path))
      ?.find((file) => file.path === path) ?? null;
  return { ...node, path, label: nameOf(path), entry, symlink: entry?.kind === "symlink" };
}

/** The active selected key in the Project view: `lead` while still selected, else the first selected key. */
export function activeSelectedKey(): string | null {
  const { lead, selected } = get();
  if (lead && selected.has(lead)) return lead;
  return selected.values().next().value ?? null;
}

/** The selection's lead node, in the shape the navigation bar shows (IDEA's bar follows the tree). */
export function leadSelection(): ProjectViewLead | null {
  const key = activeSelectedKey();
  if (!key) return null;
  const node = currentModel().byKey.get(key);
  if (!node || node.placeholder || node.virtualFolder || node.group) return null;
  return { path: segmentTarget(node).path, dir: node.dir };
}

export function setViewOption<K extends keyof ViewOptions>(key: K, value: ViewOptions[K]) {
  const options = { ...get().options, [key]: value };
  set({ options });
  writeJson(OPTIONS_KEY, options);
}

/** Single click shows files in the preview tab: IDEA's "Enable Preview Tab" is the editor's own setting. */
export const previewTabEnabled = () => editorPrefs().tabs.previewTab;

export async function setPreviewTabEnabled(on: boolean): Promise<void> {
  try {
    const settings = await call(commands.settingsSet("global", "editor.tabs.previewTab", JSON.stringify(on)));
    useProject.setState({ settings });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot change the setting",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Turns the sticky folders of the Project view on or off (Settings › Appearance).
 *
 * @param on - Whether trees pin the folders containing the top row.
 */
export async function setTreeStickyScrollEnabled(on: boolean): Promise<void> {
  try {
    const settings = await call(commands.settingsSet("global", "appearance.treeStickyScroll", JSON.stringify(on)));
    useProject.setState({ settings });
  } catch (error) {
    notifications().notify({
      level: "error",
      title: "Cannot change the setting",
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Loading

const LISTING_LOADING_DELAY = 250;

function putListing(path: string, entries: readonly FileEntry[]) {
  const { listings } = get();
  const merged = mergeListing(listings.get(path), entries);
  if (merged === listings.get(path)) return;
  set({ listings: new Map(listings).set(path, merged) });
}

/** Folder reads a batch runs at once; a checkout can change thousands of folders. */
const READ_SLOTS = 8;
let readsRunning = 0;
const readQueue: (() => void)[] = [];

async function withReadSlot<T>(read: () => Promise<T>): Promise<T> {
  if (readsRunning < READ_SLOTS) readsRunning++;
  else await new Promise<void>((resolve) => readQueue.push(resolve));
  try {
    return await read();
  } finally {
    const next = readQueue.shift();
    if (next) next();
    else readsRunning--;
  }
}

function flushPending(batch: ListingBatch) {
  const { listings, expanded } = get();
  let next: Map<string, readonly FileEntry[]> | undefined;
  let recovered: string[] | undefined;
  for (const [path, result] of pending) {
    if (result.batch !== batch) continue;
    pending.delete(path);
    if (result.expansion && result.expansion !== activeExpansion) continue;
    // A folder dropped while the batch was reading stays dropped.
    if (result.reload && !listings.has(path)) continue;
    const merged = mergeListing(listings.get(path), result.entries);
    if (merged !== listings.get(path)) (next ??= new Map(listings)).set(path, merged);
    if (result.recovered) (recovered ??= []).push(path);
  }
  let opened: Set<string> | undefined;
  if (batch === "visible" && activeExpansion) {
    for (const [key, path] of activeExpansion.opened) {
      if (!expanded.has(key) && (path === null || (next ?? listings).has(path)))
        (opened ??= new Set(expanded)).add(key);
    }
    activeExpansion.opened.clear();
  }
  if (next || opened) set({ listings: next ?? listings, expanded: opened ?? expanded });
  if (opened) persistExpanded();
  if (recovered) for (const root of recovered) void reloadLoadedUnder(root);
}

function scheduleVisibleListings() {
  visibleFlush ??= requestAnimationFrame(flushVisibleListings);
}

function flushVisibleListings() {
  if (visibleFlush === undefined) return;
  cancelAnimationFrame(visibleFlush);
  visibleFlush = undefined;
  flushPending("visible");
}

/** Loads (or reloads) one folder. Concurrent calls for the same folder share a request. Resolves false when the listing may still be stale: the read failed or was superseded. */
export function loadDir(path: string, force = false): Promise<boolean> {
  return load(path, force);
}

/** Loads the expanded folders currently waiting for their children. */
export function loadVisibleDirs(paths: readonly string[]) {
  const batch = paths.length > 1 ? "visible" : undefined;
  for (const path of paths) if (!activeExpansion?.paths.has(path)) void load(path, false, batch);
}

function load(path: string, force: boolean, batch?: ListingBatch, expansion?: Expansion): Promise<boolean> {
  const s = get();
  const { root, listings, unavailableRoots } = s;
  if (!root || isGroupKey(path)) return Promise.resolve(true);
  if (!force && unavailableRoots.size > 0 && !isProjectRoot(path, s) && isPathUnavailable(path, unavailableRoots))
    return Promise.resolve(true);
  if (!force && listings.has(path)) return Promise.resolve(true);
  const gen = generation;
  const running = inflight.get(path);
  if (running) {
    // A queued read has not called readDir, so it still lists the folder as it is now.
    if (force && running.started) running.reread = true;
    if (running.expansion) {
      running.expansion = expansion;
      running.batch = batch;
    }
    if (batch) return running.promise;
    return running.promise.then((ok) => {
      if (gen === generation && pending.get(path)?.batch === "visible") flushVisibleListings();
      return ok;
    });
  }
  const buffered = pending.get(path);
  if (!force && buffered && (!buffered.expansion || buffered.expansion === activeExpansion)) {
    if (batch) return Promise.resolve(true);
    if (buffered.batch === "visible") {
      buffered.expansion = undefined;
      flushVisibleListings();
      return Promise.resolve(true);
    }
  }
  const reload = listings.has(path);
  const request: InflightRead = { promise: Promise.resolve(false), batch, expansion, started: false, reread: false };
  const isCurrent = () => gen === generation && (!request.expansion || request.expansion === activeExpansion);
  const flat = flatRootsOf(s);
  // Expanding a source root reads every package below it, not only what the user opened.
  const packageRead = batch === "visible" && !!flat && isFlattened(path, flat);
  const timer = reload
    ? undefined
    : setTimeout(() => {
        if (isCurrent()) set({ slowListings: new Set(get().slowListings).add(path) });
      }, LISTING_LOADING_DELAY);
  request.promise = (async () => {
    try {
      const read = () => {
        if (!isCurrent()) return Promise.resolve(null);
        request.started = true;
        return projectFs(root).readDir(path);
      };
      const entries = await (batch === "reload" || expansion || packageRead ? withReadSlot(read) : read());
      if (!entries || !isCurrent()) return false;
      const recovered = get().unavailableRoots.has(path);
      if (recovered) clearRootUnavailable(path);
      if (request.batch) {
        pending.set(path, { entries, reload, batch: request.batch, expansion: request.expansion, recovered });
        // Restoring many expanded folders yields several replies in one frame
        if (request.batch === "visible") scheduleVisibleListings();
      } else {
        pending.delete(path);
        putListing(path, entries);
        if (recovered) void reloadLoadedUnder(path);
      }
      // Compact Middle Packages needs to look one level down a single-folder chain.
      const s = get();
      if (!request.expansion && treeOptions(s).compact) {
        const visible = visibleEntries(entries, treeOptions(s));
        const only = visible.length === 1 ? visible[0]! : null;
        if (only && isRecursiveFolder(only) && !s.listings.has(only.path) && !activeExpansion?.paths.has(only.path)) {
          const next = load(only.path, false, request.batch);
          if (request.batch === "reload") await next;
        }
      }
      return true;
    } catch (e) {
      if (!isCurrent()) return false;
      pending.delete(path);
      const s = get();
      if (e instanceof IpcError && (e.kind === "notFound" || e.kind === "invalidInput")) {
        if (isProjectRoot(path, s)) {
          markRootUnavailable(path);
          if (!s.listings.has(path)) set({ listings: new Map(s.listings).set(path, []) });
          return false;
        }
        if (isPathUnavailable(path, s.unavailableRoots)) return false;
        const listings = new Map(s.listings);
        dropListings(listings, [path]);
        // Flattened packages are read as soon as a listing names them: this one would be read again at once.
        const parent = flat && isFlattened(path, flat) ? listings.get(parentOf(path)) : undefined;
        if (parent)
          listings.set(
            parentOf(path),
            parent.filter((entry) => entry.path !== path),
          );
        const expanded = new Set([...s.expanded].filter((k) => !isSameOrInside(pathOfKey(k), path) || k === s.root));
        set({ listings, expanded });
        if (path === s.root) set({ listings: new Map(listings).set(path, []) });
        // The folder is gone on the server: dropping it reconciles the tree, not a failure.
        return true;
      }
      console.warn(`project view: cannot read ${path}`, e);
      // "Permission denied" is the server's answer too: nothing of the cached folder can be shown,
      // and the rest of the tree need not stay read-only for it.
      const denied = e instanceof IpcError && e.kind === "permissionDenied";
      putListing(path, denied && s.cached ? [] : (s.listings.get(path) ?? []));
      return denied;
    } finally {
      clearTimeout(timer);
      if (gen === generation) {
        inflight.delete(path);
        const { slowListings } = get();
        if (slowListings.has(path)) {
          const next = new Set(slowListings);
          next.delete(path);
          set({ slowListings: next });
        }
      }
      // Callers share this promise, so reloadDirs flushes only after the fresh listing is stored.
      if (request.reread && gen === generation) await load(path, true, request.batch, request.expansion);
    }
  })();
  inflight.set(path, request);
  return request.promise;
}

function isRecursiveFolder(entry: FileEntry): boolean {
  return entry.kind === "dir" && !entry.ignored && !entry.excluded;
}

/** Re-reads `paths` as one batch: project roots first so unavailable roots protect cached children, then readable subfolders. Resolves false when a listing may still be stale. */
async function reloadDirs(paths: readonly string[]): Promise<boolean> {
  if (!paths.length) return true;
  const gen = generation;
  const projectRoots = projectRootsOf(get());
  const roots: string[] = [];
  const children: string[] = [];
  for (const p of paths) {
    if (projectRoots.includes(p)) roots.push(p);
    else children.push(p);
  }
  let ok = true;
  if (roots.length) {
    const results = await Promise.all(roots.map((p) => load(p, true, "reload")));
    if (gen !== generation) return false;
    ok = results.every(Boolean);
  }
  const unavailable = get().unavailableRoots;
  const readable = unavailable.size > 0 ? children.filter((p) => !isPathUnavailable(p, unavailable)) : children;
  if (readable.length) {
    const results = await Promise.all(readable.map((p) => load(p, true, "reload")));
    ok = ok && results.every(Boolean);
  }
  if (gen === generation) flushPending("reload");
  return ok;
}

/** Applies a backend `fsChanged` event: reloads affected loaded folders only. */
export async function applyFsChange(event: {
  created: string[];
  modified: string[];
  removed: string[];
  ignoreRules?: string[];
}) {
  flushVisibleListings();
  const s = get();
  if (!s.root) return;
  const plan = planRefresh(event, new Set(s.listings.keys()));
  let drop = plan.drop;
  let reload = plan.reload;
  let removedEvents = event.removed;
  let savedDropped: Map<string, readonly FileEntry[]> | undefined;
  let prevSelected: ReadonlySet<string> | undefined;
  let prevLead: string | null | undefined;

  if (s.unavailableRoots.size > 0 || plan.drop.length > 0) {
    let recheck: Set<string> | undefined;
    if (s.unavailableRoots.size > 0) {
      for (const r of s.unavailableRoots) {
        if (event.created.some((p) => isSameOrInside(p, r)) || event.modified.some((p) => isSameOrInside(p, r))) {
          (recheck ??= new Set()).add(r);
          if (!reload.includes(r)) reload = reload === plan.reload ? [...reload, r] : (reload.push(r), reload);
        }
      }
    }
    if (plan.drop.length > 0) {
      const dropSet = new Set(plan.drop);
      let nextUnavailable: Set<string> | undefined;
      for (const r of projectRootsOf(s)) {
        if (dropSet.has(r) && !s.unavailableRoots.has(r)) {
          (nextUnavailable ??= new Set(s.unavailableRoots)).add(r);
        }
      }
      if (nextUnavailable) set({ unavailableRoots: nextUnavailable });
    }
    const unavailable = get().unavailableRoots;
    if (unavailable.size > 0) {
      drop = plan.drop.filter((p) => !isPathUnavailable(p, unavailable));
      reload = reload.filter((p) => recheck?.has(p) || !isPathUnavailable(p, unavailable));
      removedEvents = event.removed.filter((p) => !isPathUnavailable(p, unavailable));
    }
    const roots = projectRootsOf(s);
    if (drop.length > 0 && reload.some((p) => roots.includes(p) && !unavailable.has(p))) {
      savedDropped = new Map();
      for (const k of drop) {
        const entries = s.listings.get(k);
        if (entries) savedDropped.set(k, entries);
      }
      prevSelected = s.selected;
      prevLead = s.lead;
    }
  }

  if (drop.length) {
    const listings = new Map(s.listings);
    dropListings(listings, drop);
    const dropped = insideAnyOf(drop);
    const gone = (k: string) => dropped(pathOfKey(k));
    const selected = [...s.selected].filter((k) => !gone(k));
    set({
      listings,
      selected: selected.length === s.selected.size ? s.selected : new Set(selected),
      lead: s.lead && gone(s.lead) ? null : s.lead,
    });
  }
  // Removed files: drop them from the selection too.
  if (removedEvents.length) {
    const cur = get();
    const removed = new Set(removedEvents);
    const isRemoved = (k: string) => removed.has(pathOfKey(k));
    if ([...cur.selected].some(isRemoved)) {
      set({
        selected: new Set([...cur.selected].filter((k) => !isRemoved(k))),
        lead: cur.lead && isRemoved(cur.lead) ? null : cur.lead,
      });
    }
  }
  await reloadDirs(reload);
  const nowUnavailable = get().unavailableRoots;
  if (savedDropped && savedDropped.size > 0 && nowUnavailable.size > 0) {
    const cur = get();
    let restored: Map<string, readonly FileEntry[]> | undefined;
    for (const [k, entries] of savedDropped) {
      if (isPathUnavailable(k, nowUnavailable) && !cur.listings.has(k)) {
        (restored ??= new Map(cur.listings)).set(k, entries);
      }
    }
    let restoredSelected: Set<string> | undefined;
    if (prevSelected) {
      for (const k of prevSelected) {
        if (!cur.selected.has(k) && isPathUnavailable(pathOfKey(k), nowUnavailable)) {
          (restoredSelected ??= new Set(cur.selected)).add(k);
        }
      }
    }
    const restoredLead =
      !cur.lead && prevLead && isPathUnavailable(pathOfKey(prevLead), nowUnavailable) ? prevLead : cur.lead;
    if (restored || restoredSelected || restoredLead !== cur.lead) {
      set({
        ...(restored && { listings: restored }),
        ...(restoredSelected && { selected: restoredSelected }),
        ...(restoredLead !== cur.lead && { lead: restoredLead }),
      });
    }
  }
  // Member rows go stale when the file changes on disk: drop and refetch.
  if (event.modified.length) dropOutlines(event.modified);
  const outlineRemoved =
    nowUnavailable.size > 0 ? removedEvents.filter((p) => !isPathUnavailable(p, nowUnavailable)) : removedEvents;
  if (outlineRemoved.length) {
    const outlines = new Map(get().outlines);
    const inRemoved = insideAnyOf(outlineRemoved);
    let changed = false;
    for (const key of [...outlines.keys()])
      if (inRemoved(key)) {
        outlines.delete(key);
        changed = true;
      }
    if (changed) set({ outlines });
  }
}

async function reloadLoadedUnder(root: string) {
  flushVisibleListings();
  const { listings } = get();
  const children = [...listings.keys()].filter((p) => p !== root && isInside(p, root));
  if (children.length) await reloadDirs(children);
}

/** Re-reads any currently unavailable roots so a reconnected volume recovers cleanly. */
export async function reloadUnavailableRoots() {
  flushVisibleListings();
  const roots = [...get().unavailableRoots];
  if (roots.length) await reloadDirs(roots);
}

/** Re-reads the folders among `dirs` the tree has loaded; the rest stay unread. Resolves false when a listing may still be stale. */
export async function reloadLoadedDirs(dirs: readonly string[]): Promise<boolean> {
  flushVisibleListings();
  const { listings, unavailableRoots } = get();
  const targets = new Set<string>();
  for (const p of dirs) {
    if (listings.has(p) && (unavailableRoots.has(p) || !isPathUnavailable(p, unavailableRoots))) {
      targets.add(p);
    }
    if (unavailableRoots.size > 0) {
      for (const r of unavailableRoots) {
        if (isSameOrInside(p, r) && listings.has(r)) targets.add(r);
      }
    }
  }
  return reloadDirs([...targets]);
}

/**
 * Re-reads the loaded folders inside archives (`<archive>!…`): a build tool sync may have replaced
 * a library jar in place (a SNAPSHOT installed again), which no file watcher reports.
 */
export async function reloadArchiveDirs() {
  flushVisibleListings();
  const { listings } = get();
  const inArchive = (p: string) => p.endsWith("!") || p.includes("!/") || p.includes("!\\");
  await reloadDirs([...listings.keys()].filter(inArchive));
}

/** Re-reads every loaded folder (View › Reload from Disk). */
export async function reloadAll() {
  flushVisibleListings();
  const { listings, unavailableRoots } = get();
  const gen = generation;
  const dirs =
    unavailableRoots.size === 0
      ? [...listings.keys()]
      : [...listings.keys()].filter((p) => unavailableRoots.has(p) || !isPathUnavailable(p, unavailableRoots));
  const ok = await reloadDirs(dirs);
  // A fully successful manual reload also ends the cached read-only state: it is the retry
  // path for an attach refresh that failed and left the tree cached.
  if (ok && gen === generation && get().cached) set({ cached: null });
}

/**
 * Reload Project Tree from Disk (File › Reload All from Disk runs it too): every loaded folder, and
 * what changed below the project roots without the file watcher seeing it (events the OS dropped).
 */
export async function reloadProjectFromDisk() {
  const s = get();
  const roots = projectRootsOf(s).filter((r) => !s.unavailableRoots.has(r));
  await Promise.all([reloadAll(), roots.length ? projectFs(s.root ?? roots[0]!).refresh([...roots]) : null]);
}

// ---------------------------------------------------------------------------
// Members ("Show Members")

const outlineInflight = new Map<string, { promise: Promise<void> }>();

/**
 * Loads a file's outline for its member rows; unsupported files (no language
 * support, binary, …) cache an empty list so the chevron collapses away.
 */
export function loadOutline(path: string, force = false): Promise<void> {
  if (isUnavailablePath(path)) return Promise.resolve();
  const { outlines } = get();
  if (!force && outlines.has(path)) return Promise.resolve();
  const running = outlineInflight.get(path);
  if (running) return running.promise;
  const gen = generation;
  const request = { promise: Promise.resolve() };
  outlineInflight.set(path, request);
  request.promise = (async () => {
    try {
      const items = await withDocument(path, (doc) => call(commands.docOutline(doc)));
      if (gen !== generation || outlineInflight.get(path) !== request) return;
      set({ outlines: new Map(get().outlines).set(path, items) });
    } catch (e) {
      if (gen !== generation || outlineInflight.get(path) !== request) return;
      console.warn(`project view: cannot read members of ${path}`, e);
      set({ outlines: new Map(get().outlines).set(path, []) });
    } finally {
      if (outlineInflight.get(path) === request) outlineInflight.delete(path);
    }
  })();
  return request.promise;
}

/** Drops the cached outlines of `paths`; expanded files are re-read at once. */
export function dropOutlines(paths: readonly string[]) {
  const s = get();
  const touched = [...new Set(paths)].filter((p) => s.outlines.has(p) || outlineInflight.has(p));
  if (!touched.length) return;
  const outlines = new Map(s.outlines);
  for (const p of touched) {
    outlines.delete(p);
    outlineInflight.delete(p);
  }
  set({ outlines });
  for (const p of touched)
    if (s.options.showMembers && [...s.expanded].some((k) => pathOfKey(k) === p)) void loadOutline(p);
}

// ---------------------------------------------------------------------------
// Reveal / expand

let revealSeq = 0;
/** Bumped by every reveal and project change, so a late `sourceOrigin` answer for an earlier file is dropped. */
let originSeq = 0;

type SourceOrigin = { archive: string; entry: string; binaryArchive: string | null };

type RevealTarget =
  | { path: string; root: string; beforeProject?: boolean }
  | { path: string; root: string | null; rootKey: string; expandKeys: readonly string[]; leaf: boolean };

function excludedInFolder(
  path: string,
  folder: {
    path?: string;
    excludeNames?: readonly string[];
    includeNames?: readonly string[];
    includePrefixes?: readonly string[];
  },
): boolean {
  if (
    (!folder.excludeNames?.length && !folder.includeNames && !folder.includePrefixes) ||
    !folder.path ||
    path === folder.path
  )
    return false;
  const first = path.slice(folder.path.length + 1).split("/")[0];
  return !!first && !entryListsName(folder, first);
}

const DOTNET_PROJECT_EXT = /\.(?:cs|fs|vb)proj$/i;
const DOTNET_PROJECT_ID = "dotnetProject:";

/** A path as a key that matches its other spellings: a Windows drive path ignores case. */
function fsPathKey(path: string): string {
  const p = ipcPath(path);
  return /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p;
}

function sameFsPath(a: string, b: string): boolean {
  return fsPathKey(a) === fsPathKey(b);
}

/**
 * Resolves a `csharp:` decompiled or source-generated URI to the matching `.NET` project's
 * `Dependencies` subtree node (package, project reference, framework, analyzer, or `Dependencies`).
 */
function resolveCSharpRevealTarget(
  contributed: readonly ExtraRoot[],
  csharp: CSharpVirtualUri,
  uri: string,
  /** A project file the document was reached from: its project goes first when the document names none. */
  from?: string | null,
): RevealTarget | null {
  interface DotnetProjectNode {
    label: string;
    csprojPath: string | null;
    loadRoot: string | null;
    rootKey: string;
    deps: ExtraRoot;
  }
  const projects: DotnetProjectNode[] = [];
  const walk = (extras: readonly ExtraRoot[], parentKey: string | null, beforeProject: boolean) => {
    for (const extra of extras) {
      const before = beforeProject || !!extra.beforeProject;
      if (extra.leaf) continue;
      const key = `${parentKey ? `${parentKey}/` : GROUP_PREFIX}${extra.id ?? extra.label}`;
      if (extra.path === undefined) {
        const isDotnet =
          extra.id?.startsWith(DOTNET_PROJECT_ID) || (!!extra.menuPath && DOTNET_PROJECT_EXT.test(extra.menuPath));
        const deps = extra.children?.find((c) => c.id === "dependencies");
        if (isDotnet && deps) {
          const csprojPath =
            extra.menuPath ??
            (extra.id?.startsWith(DOTNET_PROJECT_ID) ? extra.id.slice(DOTNET_PROJECT_ID.length) : null);
          projects.push({
            label: extra.label,
            csprojPath,
            loadRoot: null,
            rootKey: key,
            deps,
          });
        }
        if (extra.children?.length) walk(extra.children, key, before);
        continue;
      }
      const isDotnet =
        extra.id?.startsWith(DOTNET_PROJECT_ID) ||
        (!!extra.menuPath && DOTNET_PROJECT_EXT.test(extra.menuPath)) ||
        (!!extra.file && DOTNET_PROJECT_EXT.test(extra.path));
      const deps = extra.children?.find((c) => c.id === "dependencies");
      if (before && isDotnet && deps) {
        const ns = extra.file
          ? parentKey
            ? parentKey.slice(GROUP_PREFIX.length)
            : (extra.id ?? extra.label)
          : parentKey
            ? `${parentKey.slice(GROUP_PREFIX.length)}/${extra.id ?? extra.label}`
            : (extra.id ?? extra.label);
        const csprojPath =
          extra.menuPath ??
          (extra.id?.startsWith(DOTNET_PROJECT_ID)
            ? extra.id.slice(DOTNET_PROJECT_ID.length)
            : extra.file
              ? extra.path
              : null);
        projects.push({
          label: extra.label,
          csprojPath,
          loadRoot: extra.file ? null : extra.path,
          rootKey: libKey(ns, extra.path),
          deps,
        });
      }
    }
  };
  walk(contributed, null, false);
  if (!projects.length) return null;

  const cachedAssembly = cachedVirtualDescription(uri);
  const match = (project: DotnetProjectNode) => matchDotnetDependency(project.deps, csharp, cachedAssembly);
  let best: { project: DotnetProjectNode; segs: string[] } | null = null;
  if (csharp.projectPath || csharp.projectName) {
    const wanted = csharp.projectName?.toLowerCase();
    const candidates = projects.filter((p) =>
      csharp.projectPath
        ? p.csprojPath && sameFsPath(p.csprojPath, csharp.projectPath)
        : p.label.toLowerCase() === wanted ||
          (!!p.csprojPath && nameOf(ipcPath(p.csprojPath)).replace(DOTNET_PROJECT_EXT, "").toLowerCase() === wanted),
    );
    for (const project of candidates) {
      const { segs } = match(project);
      if (!best || segs.length > best.segs.length) best = { project, segs };
    }
  } else {
    // The project folder that holds `from` (the innermost, for a project nested in another's folder).
    const home = from
      ? projects.reduce<DotnetProjectNode | undefined>(
          (found, p) =>
            p.loadRoot && isSameOrInside(from, p.loadRoot) && (!found || p.loadRoot.length > found.loadRoot!.length)
              ? p
              : found,
          undefined,
        )
      : undefined;
    if (home) {
      // As Rider: the navigation's own project, where it lists the assembly, else its reference that
      // brings it in (through the fewest projects), else its Dependencies.
      const own = match(home);
      best = {
        project: home,
        segs: own.score ? own.segs : (viaProjectReference(home, projects, match) ?? [own.segs[0]!]),
      };
    } else {
      // No project to start from: the surest match of all, the first project's on a tie.
      let bestScore = 0;
      for (const project of projects) {
        const { segs, score } = match(project);
        if (score > bestScore) [best, bestScore] = [{ project, segs }, score];
      }
    }
  }
  if (!best) return null;

  const { project, segs } = best;
  const allKeys = segs.map((_, i) => `${project.rootKey}/${segs.slice(0, i + 1).join("/")}`);
  return {
    path: allKeys.at(-1)!,
    root: project.loadRoot,
    rootKey: project.rootKey,
    expandKeys: allKeys.slice(0, -1),
    leaf: segs.length >= 3,
  };
}

/**
 * The key segments, in `home`'s Dependencies, of its project reference whose own Dependencies list
 * the assembly `match` looks for: the nearest such reference (breadth first), the surest at one depth.
 */
function viaProjectReference<P extends { csprojPath: string | null; deps: ExtraRoot }>(
  home: P,
  projects: readonly P[],
  match: (project: P) => { score: number },
): string[] | null {
  const byPath = new Map(projects.flatMap((p) => (p.csprojPath ? [[fsPathKey(p.csprojPath), p] as const] : [])));
  /** `project`'s project references, each with its leaf under Dependencies › Projects. */
  const references = (project: P) =>
    (project.deps.children?.find((g) => g.id === "projects")?.children ?? []).flatMap((leaf) => {
      const target = byPath.get(fsPathKey(decodeURIComponent(leaf.id ?? "")));
      return target ? [{ project: target, leaf }] : [];
    });
  const seen = new Set<P>([home]);
  /** The entries of `level` whose project no earlier level or entry reached, now marked as reached. */
  const unseen = <T extends { project: P }>(level: T[]) => {
    const fresh: T[] = [];
    for (const entry of level) {
      if (seen.has(entry.project)) continue;
      seen.add(entry.project);
      fresh.push(entry);
    }
    return fresh;
  };
  // Each project reached, with the leaf of `home`'s reference it came through.
  let level = unseen(references(home));
  while (level.length) {
    let found: { leaf: ExtraRoot; score: number } | null = null;
    for (const { project, leaf } of level) {
      const { score } = match(project);
      if (score && (!found || score > found.score)) found = { leaf, score };
    }
    if (found) return [home.deps.id ?? home.deps.label, "projects", found.leaf.id ?? found.leaf.label];
    level = unseen(
      level.flatMap(({ project, leaf }) => references(project).map((r) => ({ project: r.project, leaf }))),
    );
  }
  return null;
}

function resolveRevealTarget(requested: string, origin?: SourceOrigin): RevealTarget | null {
  const state = get();
  const project = state.root;
  if (!project) return null;
  const all = projectViewRoots(useProjectViewRoots.getState().roots);
  const contributed = paneViewRoots(state, all);
  if (state.mode === "solution") {
    const key = selectNativeModel(state).keyOfPath.get(requested);
    if (key) return { path: requested, root: null, rootKey: key, expandKeys: [], leaf: true };
    const csharp = !origin ? parseCSharpVirtualUri(requested) : null;
    const csharpTarget = csharp ? resolveCSharpRevealTarget(contributed, csharp, requested) : null;
    if (csharpTarget) return csharpTarget;
    const folders = extraFolders(solutionPaneRoots(all, state.options));
    let best: string | null = null;
    for (const r of folders)
      if (
        r.path !== undefined &&
        isSameOrInside(requested, r.path) &&
        !excludedInFolder(requested, r) &&
        (!best || r.path.length > best.length)
      )
        best = r.path;
    return best ? { path: requested, root: best, beforeProject: true } : null;
  }
  const folders = extraFolders(contributed);
  const usesBeforeProject = state.mode === "project" || state.mode === "unity" || state.mode === "unreal";
  const beforeFolders = usesBeforeProject ? folders.filter((r) => r.beforeProject && r.path !== undefined) : [];
  // Registered archive roots by their `/`-separated form, which candidate paths use.
  // JDK 9+ lists one root per module (`src.zip!/java.base`), not a single `src.zip!`.
  const archiveRoots = new Map(
    folders.flatMap((r) => {
      const path = r.path;
      if (!path) return [];
      const norm = ipcPath(path);
      return norm.endsWith("!") || norm.includes("!/") ? [[norm, path] as const] : [];
    }),
  );
  // `libraryEntryPaths` only needs plain `<jar>!` roots to pair sources jars with binaries.
  const archives = [...archiveRoots.keys()].filter((p) => p.endsWith("!"));
  const unityRoot = state.mode === "unity" && state.unity ? project : null;
  const rootOf = (p: string): { root: string; beforeProject?: boolean } | null => {
    const norm = ipcPath(p);
    if (norm.includes("!/")) {
      // Longest prefix wins: a JDK module root must beat a parent `src.zip!` when both exist.
      let best: string | null = null;
      for (const key of archiveRoots.keys()) {
        if ((norm === key || norm.startsWith(`${key}/`)) && (!best || key.length > best.length)) best = key;
      }
      if (best) return { root: archiveRoots.get(best)! };
      // An archive of the project's own files expands in place, below its folder.
      const file = p.slice(0, p.indexOf("!/"));
      const own = isArchiveFilePath(file) && (memberRootOf(file) ?? (isSameOrInside(file, project) ? project : null));
      return own ? { root: own } : null;
    }
    let best: string | null = null;
    for (const r of beforeFolders)
      if (isSameOrInside(p, r.path!) && !excludedInFolder(p, r) && (!best || r.path!.length > best.length))
        best = r.path!;
    if (best) return { root: best, beforeProject: true };
    const fallback =
      memberRootOf(p) ??
      (unityRoot ? unityViewRootFor(unityRoot, p) : null) ??
      (isSameOrInside(p, project) ? project : extraRootOf(p, folders));
    return fallback ? { root: fallback } : null;
  };
  // Library documents (`jdt://`, `jar:` URIs) are shown as entries of their archive under External Libraries.
  const candidates = origin ? sourceOriginEntryPaths(origin) : [requested, ...libraryEntryPaths(requested, archives)];
  for (const p of candidates) {
    const target = rootOf(p);
    if (target) return { path: p, ...target };
  }
  if (!origin && usesBeforeProject) {
    const csharp = parseCSharpVirtualUri(requested);
    if (csharp) return resolveCSharpRevealTarget(contributed, csharp, requested);
  }
  return null;
}

const JDK_PACKAGE = /^(?:java|javax|jdk|sun|com\.sun|org\.w3c|org\.xml|org\.ietf)(?:\.|$)/;
const KOTLIN_PACKAGE = /^kotlinx?(?:\.|$)/;
const GENERIC_PKG_TOKENS = new Set(["com", "org", "net", "io", "java", "main", "core", "util", "internal", "impl"]);

function rankLibraryRoot(rawRoot: string, pkg: string): number {
  const norm = ipcPath(rawRoot).replace(/\/+$/, "");
  const lower = norm.toLowerCase();
  const base = nameOf(lower);
  const isArchive = norm.endsWith("!");
  const isSources = base.endsWith("-sources.jar!");
  const isBinaryJar = base.endsWith(".jar!") && !isSources;
  // JDK roots are listed per module (`src.zip!/java.base`), not as one `src.zip!` root.
  const isJdkSource = /(?:^|\/)src\.zip!\//i.test(norm) || /(?:^|\/)src\.zip!$/i.test(norm) || base === "rt.jar!";
  if (JDK_PACKAGE.test(pkg) && isJdkSource) return 0;
  if (KOTLIN_PACKAGE.test(pkg) && isBinaryJar && base.includes("kotlin")) return 0;
  if (pkg && isBinaryJar) {
    const tokens = pkg
      .toLowerCase()
      .split(".")
      .filter((t) => t.length >= 3 && !GENERIC_PKG_TOKENS.has(t));
    if (tokens.some((t) => base.includes(t))) return 1;
  }
  if (isBinaryJar) return 2;
  if (isArchive) return 3;
  return 4;
}

/**
 * A type Roslyn decompiled into its temporary `MetadataAsSource` folder: the package, project or
 * framework its header names, under the Dependencies of a project that lists it.
 */
function resolveRoslynMetadataTarget(requested: string, text: string, from?: string | null): RevealTarget | null {
  const parsed = parseRoslynMetadataAsSource(requested, text);
  if (!parsed) return null;
  return resolveCSharpRevealTarget(
    paneViewRoots(get(), projectViewRoots(useProjectViewRoots.getState().roots)),
    parsed,
    requested,
    from,
  );
}

/** The start of `path`'s text in the last active editor, which holds the header and namespace of a decompiled type. */
function openEditorHead(path: string): string | null {
  const open = maybeEditorService()?.lastTextEditor?.();
  return open?.path === path ? open.state.doc.sliceString(0, ROSLYN_HEAD_SIZE) : null;
}

async function resolveKotlinTempTarget(
  requested: string,
  temp: KotlinTempLibraryPath,
  seq: number,
): Promise<{ path: string; root: string } | null> {
  let text: string;
  try {
    text = await call(commands.fsReadText(requested));
  } catch {
    return null;
  }
  const project = get().root;
  if (!project || seq !== originSeq) return null;

  const { pkg, types } = parseJvmSourceHeader(text);
  const pkgPath = pkg ? pkg.replace(/\./g, "/") : "";
  const folders = extraFolders(projectViewRoots(useProjectViewRoots.getState().roots));
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const r of folders) {
    if (!r.path || (!r.path.endsWith("!") && !r.readOnly)) continue;
    const norm = ipcPath(r.path);
    if (seen.has(norm)) continue;
    seen.add(norm);
    roots.push(r.path);
  }
  if (!roots.length) return null;

  const ordered = roots
    .map((root, index) => ({ root, rank: rankLibraryRoot(root, pkg), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((x) => x.root);

  const fs = projectFs(project);
  const readDirSafe = (dir: string): Promise<readonly FileEntry[] | null> => {
    const cached = get().listings.get(dir);
    return cached ? Promise.resolve(cached) : fs.readDir(dir).catch(() => null);
  };

  const probeRoot = async (rawRoot: string): Promise<{ path: string; root: string } | null> => {
    if (seq !== originSeq) return null;
    const normRoot = ipcPath(rawRoot).replace(/\/+$/, "");
    const directDir = pkgPath ? `${normRoot}/${pkgPath}` : normRoot;
    const direct = await readDirSafe(directDir);
    if (seq !== originSeq) return null;
    if (direct) {
      const matched = matchKotlinTempEntry(direct, temp, types);
      if (matched) return { path: `${directDir}/${matched}`, root: rawRoot };
    }
    // JDK 9+ `src.zip!` nests packages under a module directory (`java.base/java/time/...`).
    if (pkgPath && /(?:^|\/)src\.zip!$/i.test(normRoot)) {
      const top = await readDirSafe(normRoot);
      if (!top || seq !== originSeq) return null;
      const modules = top
        .filter(isDirEntry)
        .map((e) => e.name)
        .sort((a, b) => {
          const score = (mod: string) => {
            if (pkg === mod || pkg.startsWith(`${mod}.`)) return 2000 + mod.length;
            if (mod === "java.base" && JDK_PACKAGE.test(pkg)) return 1000;
            return 0;
          };
          return score(b) - score(a) || a.localeCompare(b);
        });
      for (let i = 0; i < modules.length; i += READ_SLOTS) {
        if (seq !== originSeq) return null;
        // oxlint-disable-next-line no-await-in-loop -- bounded batches stop as soon as a module matches
        const batch = await Promise.all(
          modules.slice(i, i + READ_SLOTS).map(async (mod) => {
            const modDir = `${normRoot}/${mod}/${pkgPath}`;
            const entries = await readDirSafe(modDir);
            if (!entries) return null;
            const matched = matchKotlinTempEntry(entries, temp, types);
            return matched ? { path: `${modDir}/${matched}`, root: rawRoot } : null;
          }),
        );
        const found = batch.find(Boolean);
        if (found) return found;
      }
    }
    return null;
  };

  for (let i = 0; i < ordered.length; i += READ_SLOTS) {
    if (seq !== originSeq) return null;
    // oxlint-disable-next-line no-await-in-loop -- bounded batches stop as soon as the highest-priority library matches
    const batch = await Promise.all(ordered.slice(i, i + READ_SLOTS).map(probeRoot));
    const found = batch.find(Boolean);
    if (found) return found;
  }
  return null;
}

/** Whether `requested` lies inside any root the Project tree can show. */
export function canRevealInProjectTree(requested: string): boolean {
  // A type Roslyn decompiled is found from its header when revealed, in a .NET project's Solution pane.
  return (
    (isRoslynMetadataAsSourcePath(requested) && solutionAvailable(get())) || resolveRevealTarget(requested) !== null
  );
}

const utf8 = new TextDecoder();

/** The start of a file: the header and namespace of a type Roslyn decompiled, without reading it all. */
async function readHead(path: string): Promise<string> {
  const { data } = await call(commands.fsReadRange(path, 0, ROSLYN_HEAD_SIZE));
  // A character cut at the end decodes as U+FFFD, past everything the header needs.
  return utf8.decode(fromBase64(data));
}

/**
 * Expands the ancestors of `path` (and `path` itself when `expand` is true) and selects it once visible.
 * `from`: the project file a navigation into the library file `path` started from; for a type Roslyn
 * decompiled, its project's Dependencies go first.
 */
export function revealPath(
  requested: string,
  focus = false,
  { explain = false, expand = false, from }: { explain?: boolean; expand?: boolean; from?: string | null } = {},
) {
  const seq = ++originSeq;
  const reveal = (target: RevealTarget | null) => !!target && revealTarget(target, focus, explain, expand);
  /** Selects the target found later, unless another reveal started meanwhile. */
  const later = (find: () => Promise<RevealTarget | null>) => {
    void find()
      .then((target) => seq === originSeq && reveal(target))
      .catch(() => {});
    return false;
  };
  const resolved = resolveRevealTarget(requested);
  if (resolved) return reveal(resolved);
  if (isVirtualUri(requested)) return false;
  const kotlinTemp = parseKotlinTempLibraryPath(requested);
  if (kotlinTemp) return later(() => resolveKotlinTempTarget(requested, kotlinTemp, seq));
  if (isRoslynMetadataAsSourcePath(requested)) {
    // Only the Solution pane lists a project's Dependencies: elsewhere there is nothing to read the header for.
    if (get().mode !== "solution") return false;
    const head = openEditorHead(requested);
    if (head !== null) return reveal(resolveRoslynMetadataTarget(requested, head, from));
    return later(async () => resolveRoslynMetadataTarget(requested, await readHead(requested), from));
  }
  // java-analyzer opens library classes as files in its cache; it tells which archive entry they came from.
  if (requested.endsWith(".java"))
    return later(async () => {
      const origin = await call(commands.lspLibrarySourceOrigin(requested));
      return origin ? resolveRevealTarget(requested, origin) : null;
    });
  return false;
}

function revealTarget(resolved: RevealTarget, focus: boolean, explain: boolean, expand: boolean) {
  const { expanded } = get();
  const model = currentModel();
  if ("expandKeys" in resolved) {
    const ancestors = [...groupAncestors(model, resolved.rootKey), resolved.rootKey, ...resolved.expandKeys];
    if (expand && !resolved.leaf && !ancestors.includes(resolved.path)) ancestors.push(resolved.path);
    const next = new Set(expanded);
    let changed = false;
    for (const a of ancestors)
      if (!next.has(a)) {
        next.add(a);
        changed = true;
      }
    if (changed) setExpanded(next);
    set({ revealRequest: { path: resolved.path, focus, seq: ++revealSeq, ...(explain ? { explain } : {}) } });
    if (resolved.root) void loadDir(resolved.root);
    return true;
  }
  const { path, root, beforeProject } = resolved;
  const project = get().root!;
  // Library folders and `beforeProject` project folders sit in their own key namespace.
  const rootKey = beforeProject || root !== project ? (model.keyOfPath.get(root) ?? root) : root;
  const baseFolders = ancestorsWithin(root, path);
  const folders = expand && !baseFolders.includes(path) ? [...baseFolders, path] : baseFolders;
  // An archive's root folder (`<archive>!`) below the root shows as the archive file's row.
  const rowOf = (folder: string) =>
    folder !== root && folder.endsWith("!") && isArchiveFilePath(folder.slice(0, -1)) ? folder.slice(0, -1) : folder;
  // A flattened package is no child of the packages around it: only the row holding `path` opens, once read.
  const flat = flatRootsOf(get());
  const flatRoot = flat ? folders.findIndex((a) => flat.packages.has(a)) : -1;
  const opened = flatRoot < 0 ? folders : folders.filter((a, i) => i <= flatRoot || (expand && a === path));
  const ancestors = [...groupAncestors(model, rootKey), ...opened.map((a) => keyLike(rootKey, rowOf(a)))];
  const next = new Set(expanded);
  let changed = false;
  for (const a of ancestors)
    if (!next.has(a)) {
      next.add(a);
      changed = true;
    }
  const nestedKey = model.keyOfPath.get(path);
  if (nestedKey)
    for (const a of ancestorsInTree(model)(nestedKey))
      if (!next.has(a)) {
        next.add(a);
        changed = true;
      }
  if (changed) setExpanded(next);
  const pluginPane = isPluginProjectViewPane(get().mode);
  const request = {
    path,
    focus,
    seq: ++revealSeq,
    ...(explain ? { explain } : {}),
    ...(pluginPane || flatRoot >= 0 ? { projectionPending: "listings" as const } : {}),
  };
  set({ revealRequest: request });
  if (request.projectionPending) {
    void Promise.all(folders.map((a) => loadDir(a))).then(() => {
      if (get().revealRequest?.seq === request.seq)
        set({ revealRequest: { ...request, projectionPending: pluginPane ? "providers" : undefined } });
    });
  } else for (const a of folders) void loadDir(a);
  return true;
}

/**
 * The linked workspace project containing `path`, if any (the innermost one). A
 * workspace's root is its own directory; its projects are separate top-level roots.
 */
function memberRootOf(path: string): string | null {
  let found: string | null = null;
  for (const m of get().members ?? []) if (isSameOrInside(path, m) && (!found || m.length > found.length)) found = m;
  return found;
}

/** The contributed folder (scratches, a library root…) containing `path`, if any. */
function extraRootOf(path: string, folders: readonly ExtraRoot[]): string | null {
  for (const r of folders)
    if (r.path !== undefined && isSameOrInside(path, r.path) && !excludedInFolder(path, r)) return r.path;
  return null;
}

const inScratches = (path: string) =>
  projectViewRoots(useProjectViewRoots.getState().roots).some(
    (r) => isScratchRoot(r) && r.path !== undefined && isSameOrInside(path, r.path) && !excludedInFolder(path, r),
  );

/** A scratch the Project pane leaves out (Show Scratches and Consoles off); ones inside the project stay. */
const hiddenScratch = (path: string, { options, root }: ProjectTreeState) =>
  !options.showScratches && inScratches(path) && memberRootOf(path) === null && !isSameOrInside(path, root!);

/** Whether a Solution root's subtree includes `path`, respecting its project item filters. */
function solutionExtraShows(path: string, extra: ExtraRoot): boolean {
  if (extra.menuPath === path) return true;
  if (extra.file) return extra.path === path;
  if (extra.path !== undefined) return isSameOrInside(path, extra.path) && !excludedInFolder(path, extra);
  return extra.children?.some((child) => solutionExtraShows(path, child)) ?? false;
}

/** Whether a pane can show `path`. */
export function modeShows(path: string, mode = get().mode): boolean {
  const state = get();
  if (!state.root) return false;
  if (isPluginProjectViewPane(mode)) return !hiddenScratch(path, state);
  switch (mode) {
    case "unity": {
      if (!state.unity || !unityPathVisible(path, treeOptions({ ...state, mode })) || hiddenScratch(path, state))
        return false;
      if (state.root && unityViewRootFor(state.root, path)) return true;
      const contributed = paneViewRoots(state, projectViewRoots(useProjectViewRoots.getState().roots));
      return extraFolders(contributed).some(
        (r) => r.path !== undefined && isSameOrInside(path, r.path) && !excludedInFolder(path, r),
      );
    }
    case "unreal":
      return !!state.unreal && unrealPathVisible(path, treeOptions({ ...state, mode })) && !hiddenScratch(path, state);
    case "project":
      // In a .NET project a project's Dependencies, which show decompiled types, are in the Solution pane only.
      if (solutionAvailable(state) && isDotnetLibraryDocument(path)) return false;
      return !hiddenScratch(path, state);
    case "projectFiles":
      return memberRootOf(path) !== null || (!state.members && isSameOrInside(path, state.root));
    case "scratches":
      return inScratches(path);
    case "solution": {
      if (!solutionViewAvailable(state.unity, undefined, state.dotnet, state.unreal)) return false;
      // A decompiled or source-generated type shows under a project's Dependencies; a Roslyn one's
      // header, which names its assembly, is read when it is revealed.
      if (isDotnetLibraryDocument(path)) return true;
      const all = projectViewRoots(useProjectViewRoots.getState().roots);
      const roots = solutionPaneRoots(all, state.options);
      return roots.some((root) => solutionExtraShows(path, root));
    }
    default: {
      if (mode === state.mode) return currentModel().keyOfPath.has(path);
      const pane = { ...state, mode };
      const files = filesOf(pane);
      if (files?.includes(path)) return true;
      // Only a folder that contains a listed file needs a tree lookup.
      return !!files?.some((file) => isInside(file, path)) && selectModel(pane).keyOfPath.has(path);
    }
  }
}

/** Whether `path` lies in read-only library sources, an archive or an unavailable root, or the tree is still cached. */
export function isReadOnlyPath(path: string): boolean {
  if (isGroupKey(path) || isArchivePath(path) || get().cached) return true;
  if (isLibKey(path)) {
    const node = currentModel().byKey.get(path);
    return node ? !!node.readOnly : true;
  }
  if (isPathUnavailable(path, get().unavailableRoots)) return true;
  const root = get().root;
  const configured = root ? validateProjectStructure(useProject.getState().settings?.projectStructure).libraries : [];
  if (
    extraFolders(projectViewRoots(useProjectViewRoots.getState().roots)).some(
      (r) =>
        r.readOnly &&
        r.path !== undefined &&
        isSameOrInside(path, r.path) &&
        !(root && isSameOrInside(r.path, root) && isConfiguredLibraryDirectory(r.path, root, configured)),
    )
  )
    return true;
  if (!isLibraryPath(path)) return false;
  if (!root || !configured.length || !isSameOrInside(path, root)) return true;
  return !configured.some((lib) =>
    lib.classes.some((raw) => {
      const entry = libraryClassEntry(raw, root);
      return !!entry && !!entry.path && isSameOrInside(path, joinPath(root, entry.path));
    }),
  );
}

/** Group node keys above the node `key`, outermost first. */
function groupAncestors(model: TreeModel, key: string): string[] {
  const out: string[] = [];
  for (let child = key; ;) {
    let parent: string | null = null;
    for (const [k, kids] of model.children)
      if (k.startsWith(GROUP_PREFIX) && kids.some((n) => n.key === child)) {
        parent = k;
        break;
      }
    if (!parent) return out;
    out.unshift(parent);
    child = parent;
  }
}

/**
 * The view option that hides `path` below its shown ancestor `shown`: a hidden name
 * (Show Hidden Files) or an excluded entry (Show Excluded Files). Null when no option does.
 */
export function hidingOption(path: string, shown: string): "showHidden" | "showExcluded" | null {
  const { listings, options } = get();
  if (!isSameOrInside(path, shown) || path === shown) return null;
  let dir = shown;
  for (const name of path.slice(shown.length + 1).split("/")) {
    if (isIgnoredName(name)) return options.showHidden ? null : "showHidden";
    if (listings.get(dir)?.find((e) => e.name === name)?.excluded) return options.showExcluded ? null : "showExcluded";
    dir = `${dir}/${name}`;
  }
  return null;
}

const OPTION_TITLES = { showHidden: "Show Hidden Files", showExcluded: "Show Excluded Files" } as const;

/** Select Opened File reached only `shown`: say which option hides `path`, offering to turn it on. */
export function explainHiddenPath(path: string, shown: string) {
  const option = hidingOption(path, shown);
  if (!option) return;
  const title = OPTION_TITLES[option];
  notifications().notify({
    level: "info",
    key: "project.hiddenPath",
    title: tx`${nameOf(path)} is hidden because ${txPart(title)} is off`,
    actions: [
      {
        label: tx(title),
        run: () => {
          setViewOption(option, true);
          revealPath(path, true);
        },
      },
    ],
  });
}

export function clearRevealRequest(seq: number) {
  if (get().revealRequest?.seq === seq) set({ revealRequest: null });
}

/** Expands every folder below the node keyed `from` (skipping excluded ones), loading as needed; capped. */
export async function expandAll(from?: string, limit = 400) {
  const { root, mode } = get();
  if (!root) return;
  const model = currentModel();
  // Filtered panes hold every folder already.
  if (isFilteredMode(mode))
    return setExpanded(new Set([...model.byKey.values()].filter((n) => n.dir).map((n) => n.key)));
  const queue = [from ?? model.roots[0]?.key ?? root];
  if (isPluginProjectViewPane(mode)) return expandProjectedFolders(queue, limit);
  const toExpand = new Set(get().expanded);
  const flat = flatRootsOf(get());
  // The packages inside a flattened one are rows beside it.
  const onePackage = !!flat && !!from && isFlattened(pathOfKey(from), flat);
  let count = 0;
  const gen = generation;
  while (queue.length && count < limit) {
    const dir = queue.shift()!;
    toExpand.add(dir);
    count++;
    if (isGroupKey(dir)) {
      for (const n of model.children.get(dir) ?? []) queue.push(n.key);
      continue;
    }
    const path = pathOfKey(dir);
    // oxlint-disable-next-line no-await-in-loop -- breadth-first walk loads one folder at a time; generation is checked before enqueuing children
    await loadDir(path);
    if (gen !== generation) return;
    const s = get();
    for (const e of visibleEntries(s.listings.get(path) ?? [], treeOptions(s)))
      if (isDirEntry(e) && !e.ignored && e.kind !== "symlink" && !(onePackage && isFlattened(e.path, flat)))
        queue.push(keyLike(dir, e.path));
  }
  setExpanded(toExpand);
}

export function hasVisibleSelection(state = get()): boolean {
  if (!state.selected.size) return false;
  const { visible } = visibleInfo(selectModel(state), state.expanded);
  for (const key of state.selected) if (visible.has(key)) return true;
  return false;
}

/** Opens the selected subtrees as their directory listings become available. */
export function expandSelected(): Promise<void> {
  const { expanded, mode, selected } = get();
  const model = currentModel();
  const { visible } = visibleInfo(model, expanded);
  const roots = [...selected].filter((key) => visible.has(key) && isExpandableFolder(model.byKey.get(key)));
  if (!roots.length) return Promise.resolve();
  if (isPluginProjectViewPane(mode)) return expandProjectedFolders(roots);
  cancelExpansion();

  if (isFilteredMode(mode)) {
    const keys = new Set(roots);
    for (const key of keys) for (const child of model.children.get(key) ?? []) if (child.dir) keys.add(child.key);
    setExpanded(new Set([...expanded, ...keys]));
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const expansion: Expansion = { paths: new Set(), opened: new Map(), cancel: resolve };
    activeExpansion = expansion;
    const flat = flatRootsOf(get());
    const queue: { key: string; onePackage: boolean }[] = [];
    // Selected on its own, a flattened package opens without the packages inside it: they are rows beside it.
    const visited = new Map<string, boolean>();
    let cursor = 0;
    let running = 0;

    const enqueue = (key: string, onePackage: boolean) => {
      if (visited.get(key) === false || visited.get(key) === onePackage) return;
      visited.set(key, onePackage);
      queue.push({ key, onePackage });
      if (!isGroupKey(key)) expansion.paths.add(pathOfKey(key));
    };

    const visit = async ({ key, onePackage }: { key: string; onePackage: boolean }) => {
      if (isGroupKey(key)) {
        for (const child of model.children.get(key) ?? []) if (isExpandableFolder(child)) enqueue(child.key, false);
        expansion.opened.set(key, null);
      } else {
        const path = pathOfKey(key);
        await load(path, false, "visible", expansion);
        if (activeExpansion !== expansion) return;
        const state = get();
        const entries = pending.get(path)?.entries ?? state.listings.get(path);
        if (!entries) return;
        for (const child of visibleEntries(entries, treeOptions(state)))
          if (isRecursiveFolder(child) && !(onePackage && flat && isFlattened(child.path, flat)))
            enqueue(keyLike(key, child.path), onePackage);
        expansion.opened.set(key, path);
      }
      scheduleVisibleListings();
    };

    const pump = () => {
      if (activeExpansion !== expansion) return;
      while (running < READ_SLOTS && cursor < queue.length) {
        running++;
        void visit(queue[cursor++]!).finally(() => {
          running--;
          pump();
        });
      }
      if (running) return;
      flushVisibleListings();
      if (activeExpansion === expansion) activeExpansion = undefined;
      resolve();
    };

    for (const key of roots) enqueue(key, !!flat && isFlattened(pathOfKey(key), flat));
    pump();
  });
}

/** Opens each directory before requesting its projected children, then follows the actual pane's tree. */
async function expandProjectedFolders(roots: string[], limit = Number.MAX_SAFE_INTEGER) {
  cancelExpansion();
  const controller = new AbortController();
  const { signal } = controller;
  const expansion: Expansion = { paths: new Set(), opened: new Map(), cancel: () => controller.abort() };
  activeExpansion = expansion;
  const queue = [...roots];
  const seen = new Set(queue);
  try {
    for (let cursor = 0; cursor < queue.length && cursor < limit && !signal.aborted; cursor++) {
      const key = queue[cursor]!;
      const node = currentModel().byKey.get(key);
      if (!isExpandableFolder(node)) continue;
      const expanded = new Set(get().expanded).add(key);
      for (const path of node.chain) expanded.add(keyLike(key, path));
      if (!node.group) expansion.paths.add(node.path);
      set({ expanded });
      if (!node.group) {
        // oxlint-disable-next-line no-await-in-loop -- a compacted chain can lengthen as its listing loads
        await loadProjectedFolder(key, node.path, expansion.paths, signal);
        // oxlint-disable-next-line no-await-in-loop -- expanded children must come from the settled projection
        await waitForDirectoryProjection(key, signal);
      }
      if (signal.aborted) break;
      for (const child of currentModel().children.get(key) ?? []) {
        if (isExpandableFolder(child) && !seen.has(child.key)) {
          seen.add(child.key);
          queue.push(child.key);
        }
      }
    }
  } finally {
    if (activeExpansion === expansion) activeExpansion = undefined;
  }
}

async function loadProjectedFolder(key: string, path: string, paths: Set<string>, signal: AbortSignal) {
  while (!signal.aborted) {
    paths.add(path);
    // oxlint-disable-next-line no-await-in-loop -- the next effective path depends on this folder's listing
    await loadDir(path);
    const next = currentModel().byKey.get(key)?.path;
    if (!next || next === path) return;
    path = next;
  }
}

function waitForDirectoryProjection(key: string, signal: AbortSignal): Promise<void> {
  const ready = (s: ProjectTreeState) => {
    const input = projectPaneInput(selectNativeModel(s), s, key);
    const answer = s.projectViewProjections.get(key);
    return !input || (answer?.signature === input.signature && answer.options === s.options);
  };
  if (signal.aborted || ready(get())) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = useProjectTree.subscribe((s) => {
      if (ready(s)) finish();
    });
    signal.addEventListener("abort", finish, { once: true });
  });
}

function isExpandableFolder(node: ProjectNode | undefined): node is ProjectNode {
  return !!node?.dir && !node.placeholder && !node.ignored && !node.excluded && !node.symlink;
}

function cancelExpansion() {
  const expansion = activeExpansion;
  if (!expansion) return;
  activeExpansion = undefined;
  expansion.cancel();
}

export function collapseAll() {
  if (get().root) setExpanded(new Set());
}

// ---------------------------------------------------------------------------
// Editing / clipboard / drag state

export function startEditing(editing: Editing | null) {
  set({ editing });
}

export function setClipboard(clipboard: Clipboard | null) {
  set({ clipboard });
}

export function setDropTarget(key: string | null) {
  if (get().dropTarget !== key) set({ dropTarget: key });
}
