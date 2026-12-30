/**
 * Pure project tree model: turns lazily loaded directory listings into tree
 * nodes (filtering, sorting, IDEA's "Compact Middle Packages") and plans the
 * incremental refresh for `fsChanged` events. No React, no IPC.
 */
import type { ClassKind, CocosProjectInfo, FileEntry, OutlineItem } from "@/bindings";
import cocosConfig from "../../../crates/ide-workspace/src/cocos.json";
import { isIgnoredName } from "@/platform/ignoredNames";
import { ipcPath, isArchiveEntryPath, isArchiveFilePath, isArchivePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui/Menu";
import {
  ancestorsWithin,
  insideAnyOf,
  isInside,
  isSameOrInside,
  joinPath,
  nameOf,
  parentOf,
  relativeTo,
} from "./paths";

export interface TreeOptions {
  /** Applied only by the Unity pane, never persisted as a user preference. */
  unityRoot?: string;
  /** Applied only by the Unreal pane, never persisted as a user preference. */
  unrealRoot?: string;
  /** The Cocos Creator pane filters metadata without changing the other panes or the index. */
  cocosMetaSuffix?: string;
  showCocosMeta: boolean;
  showUnityMeta: boolean;
  /** Generated build output, shared by the engine panes (Unity's Library, Unreal's Binaries/Intermediate). */
  showUnityGenerated: boolean;
  /** Show ignored names (`files.ignoredNames`: `.git`, `.DS_Store`, …). Dotfiles are always shown. */
  showHidden: boolean;
  /** Show entries matched by .gitignore / exclude settings (dimmed). */
  showExcluded: boolean;
  /** Merge single-child folder chains (`com/acme/orders` → `com.acme.orders`). */
  compact: boolean;
  /** List every package of a source root as one row with its qualified name (IDEA: Flatten Packages). */
  flattenPackages: boolean;
  /** Source roots whose packages are flattened: folders below them are not compacted. */
  flatRoots?: ReadonlySet<string>;
  /** Folders explicitly shown as separate rows for the current project session. */
  individualFolders?: ReadonlySet<string>;
  /** Configured resource roots remain separate rows when compacting folders. */
  resourceRoots?: ReadonlySet<string>;
  /** Folders a plugin pane shows as their contents: they and their children start their own rows. */
  inlinedFolders?: ReadonlySet<string>;
  foldersFirst: boolean;
  /** Order within a folder: name, file type (extension), or newest modification first. */
  sortBy: SortKey;
}

export type SortKey = "name" | "type" | "modified";

export const DEFAULT_TREE_OPTIONS: TreeOptions = {
  showCocosMeta: false,
  showUnityMeta: false,
  showUnityGenerated: false,
  showHidden: false,
  showExcluded: true,
  compact: true,
  flattenPackages: false,
  foldersFirst: true,
  sortBy: "name",
};

export interface ProjectNode {
  /** Tree key: the path of the first folder of a compacted chain, else `path`. */
  key: string;
  /** Effective path: the last folder of a chain (operations target it), or the file. */
  path: string;
  /** Folder paths merged into this node (just `[path]` when not compacted). */
  chain: string[];
  label: string;
  dir: boolean;
  root: boolean;
  entry: FileEntry | null;
  ignored: boolean;
  /** Excluded by the exclude settings / Project Structure (not just git-ignored). */
  excluded: boolean;
  symlink: boolean;
  /** Placeholder row for the inline "new file / folder" editor. */
  placeholder?: "file" | "dir";
  /** Root of a contributed folder outside the project ("Scratches"): its icon. */
  icon?: string;
  /** Grey text after the label ("library root"). */
  detail?: string;
  /** Untranslated text after `detail`. */
  note?: string;
  /** A node grouping other nodes, without a folder of its own ("External Libraries"). */
  group?: boolean;
  /** A plugin-created grouping folder and its ID within its native parent. */
  virtualFolder?: true;
  virtualFolderId?: string;
  /** A group node: the file whose context-menu groups its menu shows (a solution's `.sln`). */
  menuPath?: string;
  /** A group node: its own context menu (a project's Dependencies). */
  menuItems?: MenuItem[];
  /** A leaf node: the file it stands for, whose row opening it selects (a project reference's `.csproj`). */
  target?: string;
  /** Library sources: no new / rename / move / delete. */
  readOnly?: boolean;
  /** A declaration of the file itself ("Show Members"); navigating lands on its `selection_range`. */
  member?: OutlineItem;
  /** A nested class row under a read-only library class file. */
  classChild?: boolean;
  /** Declared type of a library class row, from access flags or the outline. */
  classKind?: ClassKind | null;
  /** Real `.class` file path of a nested row (`path` points at the navigation target instead). */
  classFilePath?: string;
  /** A flattened package whose subpackages have rows of their own beside it. */
  subpackages?: true;
  /** Outer `.class` file of a nested row; resolve it to source before navigating. */
  classOuterPath?: string;
  /** Nested type chain, outer type first (matches outline symbol names). */
  classChain?: readonly string[];
}

export interface TreeModel {
  roots: ProjectNode[];
  /** Loaded children per node key. */
  children: Map<string, ProjectNode[]>;
  byKey: Map<string, ProjectNode>;
  /** Any folder / file path present in the model → key of the node showing it. */
  keyOfPath: Map<string, string>;
  /** Flattened packages not read yet, by the key of their source root. */
  unreadPackages?: ReadonlyMap<string, readonly string[]>;
  /** Parent keys whose order is supplied by a project pane provider. */
  projectedDirectories?: ReadonlySet<string>;
  /** Folders without a row: a project pane shows their children in their place. */
  inlined?: ReadonlySet<string>;
}

export type Listings = ReadonlyMap<string, readonly FileEntry[]>;

/** The project's assets folder: the root of the Unity view. */
export const unityAssetsRoot = (root: string) => joinPath(root, "Assets");
/** The package folder shown alongside the assets root in the Unity view. */
export const unityPackagesRoot = (root: string) => joinPath(root, "Packages");

/** Top-level roots of the Unity view, in display order: Assets, then Packages. */
export function unityViewRoots(root: string): [assets: string, packages: string] {
  return [unityAssetsRoot(root), unityPackagesRoot(root)];
}

/** The Unity view root containing `path` (Assets or Packages), if any. */
export function unityViewRootFor(root: string, path: string): string | null {
  for (const viewRoot of unityViewRoots(root)) if (isSameOrInside(path, viewRoot)) return viewRoot;
  return null;
}

export function unityPathVisible(path: string, opts: TreeOptions): boolean {
  if (opts.unityRoot && path.startsWith(opts.unityRoot + "/")) {
    const relative = path.slice(opts.unityRoot.length + 1);
    // The full Project / Project Files panes retain access to generated files.
    if (!opts.showUnityGenerated) {
      if (/^(Library|Temp|Obj|obj|Logs|Build|Builds|UserSettings|\.vs|\.idea|\.vscode)(\/|$)/.test(relative))
        return false;
      if (!relative.includes("/") && /\.(csproj|sln|slnx|suo|user|pidb|booproj|unityproj)$/i.test(relative))
        return false;
    }
    if (!opts.showUnityMeta && /\.meta$/i.test(relative)) return false;
  }
  return true;
}

/** The Unreal pane hides what UBT writes: build output, and the project files it generates. */
export function unrealPathVisible(path: string, opts: TreeOptions): boolean {
  if (opts.unrealRoot && path.startsWith(opts.unrealRoot + "/")) {
    const relative = path.slice(opts.unrealRoot.length + 1);
    if (!opts.showUnityGenerated) {
      if (/^(Binaries|Intermediate|Saved|DerivedDataCache|\.vs)(\/|$)/.test(relative)) return false;
      if (!relative.includes("/") && /\.(sln|slnx|suo|user|vcxproj|pidb)$/i.test(relative)) return false;
    }
  }
  return true;
}

/** Navigation can target either folder before the listing arrives. Rows require an actual directory. */
export function cocosViewRoots(root: string, project: CocosProjectInfo, entries?: readonly FileEntry[]): string[] {
  const paths = [joinPath(root, project.assetRoot), joinPath(root, cocosConfig.extensionsRoot)];
  return entries ? paths.filter((path) => entries.some((e) => e.kind === "dir" && e.path === path)) : paths;
}

export function isVisible(entry: FileEntry, opts: TreeOptions): boolean {
  if (opts.cocosMetaSuffix && !opts.showCocosMeta && entry.path.endsWith(opts.cocosMetaSuffix)) return false;
  if (!unityPathVisible(entry.path, opts)) return false;
  if (!unrealPathVisible(entry.path, opts)) return false;
  // Ignored names are also excluded on the backend; only "Show Hidden" brings them back.
  if (isIgnoredName(entry.name)) return opts.showHidden;
  // Git-ignored files stay visible (dimmed); the option hides only excluded ones.
  if (!opts.showExcluded && entry.excluded) return false;
  return true;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** Symlinks report the target's metadata; without a target kind, one of size 0 counts as a folder. */
export const isDirEntry = (e: FileEntry) =>
  e.kind === "dir" || (e.kind === "symlink" && (e.targetKind ? e.targetKind === "dir" : e.size === 0));

/** The folder listing an archive's entries: `<archive>!`. */
export const archiveRoot = (path: string) => `${path}!`;

/** A file row that expands into its archive's entries, as IDEA shows jars and zips in the Project view. */
export const isArchiveNode = (n: ProjectNode) =>
  !n.dir && !!n.entry && !n.member && !n.group && !n.placeholder && isArchiveFilePath(n.path);

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
};

export function sortEntries(
  entries: readonly FileEntry[],
  foldersFirst: boolean,
  sortBy: SortKey = "name",
): FileEntry[] {
  return [...entries].sort((a, b) => {
    if (foldersFirst) {
      const d = Number(isDirEntry(b)) - Number(isDirEntry(a));
      if (d) return d;
    }
    if (sortBy === "type") {
      const t = collator.compare(extensionOf(a.name), extensionOf(b.name));
      if (t) return t;
    } else if (sortBy === "modified") {
      const m = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
      if (m) return m;
    }
    return compareNames(a.name, b.name);
  });
}

/** Orders rows by their labels, as `sortEntries` orders a listing by its names. */
export const compareNodes = (opts: TreeOptions) => (a: ProjectNode, b: ProjectNode) => {
  if (opts.foldersFirst && a.dir !== b.dir) return a.dir ? -1 : 1;
  if (opts.sortBy === "type") {
    // The dots of a package name start no extension.
    const type = (n: ProjectNode) => (n.dir ? "" : extensionOf(n.label));
    const t = collator.compare(type(a), type(b));
    if (t) return t;
  } else if (opts.sortBy === "modified") {
    const m = (b.entry?.mtimeMs ?? 0) - (a.entry?.mtimeMs ?? 0);
    if (m) return m;
  }
  return compareNames(a.label, b.label);
};

/**
 * `files` placed among a listed folder's `nodes` by name, after its folders when they come first.
 * Another sort keeps them after the listing, which has no name order to join.
 */
function sortedAmong(nodes: readonly ProjectNode[], files: readonly ProjectNode[], opts: TreeOptions): ProjectNode[] {
  if (opts.sortBy !== "name") return [...nodes, ...files];
  const out = [...nodes];
  for (const file of files) {
    const at = out.findIndex((n) => (!opts.foldersFirst || !n.dir) && compareNames(n.label, file.label) > 0);
    out.splice(at >= 0 ? at : out.length, 0, file);
  }
  return out;
}

/** Visible, sorted entries of a loaded folder. */
export function visibleEntries(listing: readonly FileEntry[], opts: TreeOptions): FileEntry[] {
  const filtered = listing.filter((e) => isVisible(e, opts));
  // The backend already sorts folders first (natural order); only re-sort when needed.
  return opts.foldersFirst && opts.sortBy === "name" ? filtered : sortEntries(filtered, opts.foldersFirst, opts.sortBy);
}

/** JVM-style source folders join compacted package chains with `.` instead of `/`. */
const PACKAGE_ROOT = /(^|\/)(java|kotlin|scala|groovy)(\/|$)/;

/** `src/main/kotlin`-style source roots end a chain: packages below them compact separately. */
const SOURCE_ROOT = /(^|\/)(main|test)\/(java|kotlin|scala|groovy)$/;

function chainSeparator(root: string, head: string): string {
  return PACKAGE_ROOT.test(relativeTo(root, parentOf(head))) ? "." : "/";
}

export interface Placeholder {
  /** Folder (effective path) receiving the new item. */
  parent: string;
  kind: "file" | "dir";
}

export const PLACEHOLDER_SUFFIX = "\u0000new";

export function buildModel(
  root: { path: string; name: string },
  listings: Listings,
  opts: TreeOptions,
  placeholder?: Placeholder | null,
  listsRootName?: (name: string) => boolean,
): TreeModel {
  const children = new Map<string, ProjectNode[]>();
  const byKey = new Map<string, ProjectNode>();
  const keyOfPath = new Map<string, string>();

  const rootNode: ProjectNode = {
    key: root.path,
    path: root.path,
    chain: [root.path],
    label: root.name,
    dir: true,
    root: true,
    entry: null,
    ignored: false,
    excluded: false,
    symlink: false,
  };
  byKey.set(rootNode.key, rootNode);
  keyOfPath.set(root.path, rootNode.key);

  const makeNode = (entry: FileEntry, compact: boolean): ProjectNode => {
    const dir = isDirEntry(entry);
    if (!dir) return fileNode(entry);
    const chain = [entry.path];
    const names = [entry.name];
    let end = entry;
    if (compact && !(placeholder && placeholder.parent === entry.path)) {
      for (;;) {
        if (
          opts.individualFolders?.has(end.path) ||
          opts.inlinedFolders?.has(end.path) ||
          opts.resourceRoots?.has(end.path) ||
          opts.flatRoots?.has(end.path) ||
          SOURCE_ROOT.test(relativeTo(root.path, end.path))
        )
          break;
        const listing = listings.get(end.path);
        if (!listing) break;
        const visible = visibleEntries(listing, opts);
        if (visible.length !== 1) break;
        const only = visible[0]!;
        if (only.kind !== "dir" || only.ignored !== entry.ignored || only.excluded !== entry.excluded) break;
        if (
          opts.individualFolders?.has(only.path) ||
          opts.resourceRoots?.has(only.path) ||
          opts.inlinedFolders?.has(only.path)
        )
          break;
        if (placeholder && placeholder.parent === only.path) break;
        end = only;
        chain.push(only.path);
        names.push(only.name);
      }
    }
    const label = names.length > 1 ? names.join(chainSeparator(root.path, entry.path)) : entry.name;
    return {
      key: entry.path,
      path: end.path,
      chain,
      label,
      dir: true,
      root: false,
      entry: end,
      ignored: entry.ignored,
      excluded: entry.excluded,
      symlink: entry.kind === "symlink",
      ...(isArchiveEntryPath(entry.path) && { readOnly: true }),
    };
  };

  const fill = (node: ProjectNode, compactAbove = opts.compact) => {
    const compact = compactAbove && !opts.flatRoots?.has(node.path);
    const listing = listings.get(node.path);
    if (!listing) return;
    const entries = listsRootName && node === rootNode ? listing.filter((e) => listsRootName(e.name)) : listing;
    const creating = placeholder?.parent === node.path ? placeholder : null;
    const files = entries === listing && !creating ? fileChildren(listing, opts) : undefined;
    if (files) {
      children.set(node.key, files);
      for (const file of files) {
        byKey.set(file.key, file);
        keyOfPath.set(file.path, file.key);
        if (isArchiveNode(file)) fillArchive(file);
      }
      return;
    }
    const kids = visibleEntries(entries, opts).map((e) => makeNode(e, compact && !opts.inlinedFolders?.has(node.path)));
    if (creating) {
      const ph: ProjectNode = {
        key: node.path + PLACEHOLDER_SUFFIX,
        path: node.path,
        chain: [],
        label: "",
        dir: creating.kind === "dir",
        root: false,
        entry: null,
        ignored: false,
        excluded: false,
        symlink: false,
        placeholder: creating.kind,
      };
      kids.unshift(ph);
    }
    children.set(node.key, kids);
    for (const kid of kids) {
      byKey.set(kid.key, kid);
      if (kid.placeholder) continue;
      for (const p of kid.chain) keyOfPath.set(p, kid.key);
      if (kid.dir) fill(kid, compact);
      else if (isArchiveNode(kid)) fillArchive(kid);
    }
  };
  // An archive's entries list below `<archive>!`, as the children of the archive file's row.
  const fillArchive = (file: ProjectNode) => {
    const at = archiveRoot(file.path);
    keyOfPath.set(at, file.key);
    fill({ ...file, path: at });
  };
  fill(rootNode);

  return { roots: [rootNode], children, byKey, keyOfPath };
}

interface FileChildren {
  options: TreeOptions;
  ignoredNames: readonly string[] | undefined;
  nodes: ProjectNode[] | undefined;
}

const filesByListing = new WeakMap<readonly FileEntry[], FileChildren>();

function fileChildren(listing: readonly FileEntry[], options: TreeOptions): ProjectNode[] | undefined {
  const ignoredNames = useProject.getState().settings?.files?.ignoredNames;
  const cached = filesByListing.get(listing);
  if (cached?.options === options && cached.ignoredNames === ignoredNames) return cached.nodes;
  // Folder rows can depend on another listing through compacted chains. File rows depend only here.
  const nodes = listing.some(isDirEntry) ? undefined : visibleEntries(listing, options).map(fileNode);
  filesByListing.set(listing, { options, ignoredNames, nodes });
  return nodes;
}

function fileNode(entry: FileEntry): ProjectNode {
  return {
    key: entry.path,
    path: entry.path,
    chain: [entry.path],
    label: entry.name,
    dir: false,
    root: false,
    entry,
    ignored: entry.ignored,
    excluded: entry.excluded,
    symlink: entry.kind === "symlink",
    ...(isArchiveEntryPath(entry.path) && { readOnly: true }),
  };
}

/** A contributed root (scratches, External Libraries) or one of its child entries. */
export interface ExtraRoot {
  id?: string;
  label: string;
  icon: string;
  /** Folder listed by the node; omitted for a group node of `children`. */
  path?: string;
  /** `path` is a file: shown as a leaf (a solution item under a solution folder), not a folder listing. */
  file?: boolean;
  children?: readonly ExtraRoot[];
  /** Direct child names omitted from this folder's listing (case-insensitive, e.g. `bin`, `obj`). */
  excludeNames?: readonly string[];
  /** When set, the only direct child names this folder lists (case-insensitive): a .NET project's items. */
  includeNames?: readonly string[];
  /** When set, direct child names starting with any of these prefixes are also listed (case-insensitive). */
  includePrefixes?: readonly string[];
  detail?: string;
  note?: string;
  /** A virtual row with no file or folder behind it (a package of a project's Dependencies): a childless group node. */
  leaf?: boolean;
  /** A `leaf` that stands for a file the tree shows elsewhere: opening it selects that row. */
  target?: string;
  /** A group node: the file whose context-menu groups the node shows. */
  menuPath?: string;
  /** A group node: its own context menu. */
  menuItems?: MenuItem[];
  readOnly?: boolean;
  /** Listed above the project folder (IDEA's module group of the build). */
  beforeProject?: boolean;
}

/** Whether a folder entry lists its direct child `name`: not excluded, and included when it names what it includes. */
export function entryListsName(
  entry: { excludeNames?: readonly string[]; includeNames?: readonly string[]; includePrefixes?: readonly string[] },
  name: string,
): boolean {
  const lower = name.toLowerCase();
  if (entry.excludeNames?.some((n) => n.toLowerCase() === lower)) return false;
  if (!entry.includeNames && !entry.includePrefixes) return true;
  return (
    !!entry.includeNames?.some((n) => n.toLowerCase() === lower) ||
    !!entry.includePrefixes?.some((p) => lower.startsWith(p.toLowerCase()))
  );
}

/** Key prefix of group nodes that show no folder ("External Libraries", an SDK). */
export const GROUP_PREFIX = "\u0000group:";

export const isGroupKey = (key: string) => key.startsWith(GROUP_PREFIX);

/**
 * Key prefix of nodes in a library folder below a group (`\0lib:<group>\0<path>`):
 * their own namespace, so a folder inside the project (a `.venv`'s
 * site-packages, `node_modules/<dep>`) shows both there and under External Libraries.
 */
export const LIB_PREFIX = "\u0000lib:";
const LIB_SEP = "\u0000";

export const isLibKey = (key: string) => key.startsWith(LIB_PREFIX);

/** Namespace suffix of a library root that lies inside a sibling root of its group, once per such sibling. */
const NESTED_NS = "/nested";

export const libKey = (group: string, path: string) => `${LIB_PREFIX}${group}${LIB_SEP}${path}`;

/** The folder / file a node key stands for (keys outside library subtrees are paths). */
export function pathOfKey(key: string): string {
  return isLibKey(key) ? key.slice(key.indexOf(LIB_SEP, LIB_PREFIX.length) + 1) : key;
}

/** The key of `path` in the same subtree as the node keyed `like`. */
export function keyLike(like: string, path: string): string {
  return isLibKey(like) ? like.slice(0, like.indexOf(LIB_SEP, LIB_PREFIX.length) + 1) + path : path;
}

// ---------------------------------------------------------------------------
// "Show Members": a file's declarations as rows below the file

/**
 * Key prefix of member rows (`\0sym:<file>\0<kind>:<name>#<n>`): never a path,
 * so file operations resolving keys through `byKey` skip them naturally.
 */
export const MEMBER_PREFIX = "\0sym:";

/** The key of a member row; `n` disambiguates same-named siblings. */
export function memberKey(file: string, item: OutlineItem, n = 0): string {
  return `${MEMBER_PREFIX}${file}\u0000${item.kind}:${item.name}${n ? `#${n}` : ""}`;
}

/** The member rows of a file's outline, nested symbols as their parent row's children. */
export function memberNodes(file: string, items: readonly OutlineItem[]): ProjectNode[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = seen.get(item.name) ?? 0;
    seen.set(item.name, n + 1);
    return {
      key: memberKey(file, item, n),
      path: file,
      chain: [],
      label: item.name,
      dir: false,
      root: false,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      member: item,
    };
  });
}

const JVM_SOURCE = /\.(java|kt)$/;
const TYPE_KINDS: ReadonlySet<OutlineItem["kind"]> = new Set(["class", "interface", "enum", "struct"]);

/**
 * The member rows under a file with Show Members. A Java or Kotlin file whose only top-level
 * declaration is a type named after the file is shown as that type, so its rows are the
 * type's members, as in IntelliJ IDEA, not the type again.
 */
export function fileMemberNodes(file: string, items: readonly OutlineItem[]): ProjectNode[] {
  if (JVM_SOURCE.test(file)) {
    const stem = file.slice(file.lastIndexOf("/") + 1).replace(JVM_SOURCE, "");
    const declared = items.filter((i) => i.kind !== "package" && i.kind !== "module");
    const sole = declared.length === 1 ? declared[0]! : null;
    if (sole && sole.name === stem && TYPE_KINDS.has(sole.kind)) return memberNodes(file, sole.children);
  }
  return memberNodes(file, items);
}

/**
 * Adds contributed roots (folders outside the project, e.g. scratches, and
 * groups of them like External Libraries) after the project root. Each folder
 * lists its contents like the project root does.
 */
export function withExtraRoots(
  model: TreeModel,
  extras: readonly ExtraRoot[],
  listings: Listings,
  opts: TreeOptions,
  placeholder?: Placeholder | null,
): TreeModel {
  if (!extras.length) return model;
  const out: TreeModel = {
    roots: [...model.roots],
    children: new Map(model.children),
    byKey: new Map(model.byKey),
    keyOfPath: new Map(model.keyOfPath),
  };
  // `beforeProject` folder roots sit above the project folder and win `keyOfPath` over it,
  // with deeper (innermost) project folders winning over shallower ones.
  const preferredDepth = new Map<string, number>();
  const add = (
    extra: ExtraRoot,
    parentKey: string | null,
    readOnly: boolean,
    beforeProject: boolean,
    nesting = 0,
  ): ProjectNode | null => {
    const ro = readOnly || !!extra.readOnly;
    const before = beforeProject || !!extra.beforeProject;
    if (extra.file && extra.path !== undefined) {
      // A file leaf is keyed in its group's namespace (like a library folder): the
      // same file also shows in its own folder below the project, and `pathOfKey`
      // still resolves the leaf to the real path for selection and context menus.
      const ns = parentKey ? parentKey.slice(GROUP_PREFIX.length) : (extra.id ?? extra.label);
      const key = libKey(ns, extra.path);
      if (out.byKey.has(key)) return null;
      const node: ProjectNode = {
        key,
        path: extra.path,
        chain: [],
        label: extra.label,
        dir: false,
        root: !parentKey,
        entry: null,
        ignored: false,
        excluded: false,
        symlink: false,
        icon: extra.icon,
        detail: extra.detail,
        note: extra.note,
      };
      if (ro) node.readOnly = true;
      out.byKey.set(key, node);
      if (!out.keyOfPath.has(extra.path)) out.keyOfPath.set(extra.path, key);
      if (extra.children) {
        const built = extra.children
          .map((child) => add(child, key, ro, before))
          .filter((node): node is ProjectNode => !!node);
        out.children.set(key, built);
      }
      return node;
    }
    if (extra.path !== undefined) {
      const path = extra.path;
      // Library folders of a group and `beforeProject` project folders are keyed in their own
      // namespace; other folders (scratches) by path, so ones inside the project stay under it.
      // A library root inside a sibling root (a venv's `Lib` and its `Lib/site-packages`) lists in a
      // namespace of its own: the sibling's listing holds the same folder, and one key on two
      // rows overlaps them in the virtual list (#7444).
      const ns = before
        ? parentKey
          ? `${parentKey.slice(GROUP_PREFIX.length)}/${extra.id ?? extra.label}`
          : (extra.id ?? extra.label)
        : ro && parentKey
          ? parentKey.slice(GROUP_PREFIX.length) + NESTED_NS.repeat(nesting)
          : null;
      const rekey = (k: string) => (ns === null ? k : libKey(ns, k));
      if (out.byKey.has(rekey(path))) return null;
      if (ns === null && model.roots.some((r) => !r.group && isSameOrInside(path, r.path))) return null;
      const listsRootName =
        extra.excludeNames?.length || extra.includeNames || extra.includePrefixes
          ? (name: string) => entryListsName(extra, name)
          : undefined;
      const sub = buildModel({ path, name: extra.label }, listings, opts, ro ? null : placeholder, listsRootName);
      const subRoot = sub.roots[0]!;
      const rootNode: ProjectNode = {
        ...subRoot,
        key: rekey(subRoot.key),
        root: !parentKey,
        icon: extra.icon,
        detail: extra.detail,
        note: extra.note,
        ...(extra.menuPath ? { menuPath: extra.menuPath } : {}),
      };
      if (ro) rootNode.readOnly = true;
      const nodes = new Map<string, ProjectNode>();
      for (const [k, v] of sub.byKey)
        nodes.set(
          k,
          k === subRoot.key ? rootNode : ns !== null || ro ? { ...v, key: rekey(k), readOnly: ro || v.readOnly } : v,
        );
      for (const n of nodes.values()) out.byKey.set(n.key, n);
      for (const [k, v] of sub.children)
        out.children.set(
          rekey(k),
          v.map((n) => nodes.get(n.key) ?? n),
        );
      // Add virtual children (e.g. a .NET project's Dependencies) only once the folder listing is
      // loaded, so an unloaded folder still triggers `loadDir` on expand and in `visibleInfo`.
      if (extra.children?.length && out.children.has(rootNode.key)) {
        const added = extra.children
          .map((child) => [child, add(child, rootNode.key, ro, before)] as const)
          .filter((pair): pair is readonly [ExtraRoot, ProjectNode] => !!pair[1]);
        const leading = added.filter(([child]) => !child.file).map(([, node]) => node);
        // File leaves (a linked stylecop.json) sort among the listed files, as Rider shows them.
        const listed = sortedAmong(
          out.children.get(rootNode.key)!,
          added.filter(([child]) => child.file).map(([, node]) => node),
          opts,
        );
        if (added.length) out.children.set(rootNode.key, [...leading, ...listed]);
      }
      const rootDepth = path.split("/").length;
      for (const [p, k] of sub.keyOfPath) {
        if (before) {
          const prev = preferredDepth.get(p);
          if (prev === undefined || rootDepth > prev) {
            preferredDepth.set(p, rootDepth);
            out.keyOfPath.set(p, rekey(k));
          }
        } else if (!out.keyOfPath.has(p)) {
          out.keyOfPath.set(p, rekey(k));
        }
      }
      if (extra.menuPath && !out.keyOfPath.has(extra.menuPath)) out.keyOfPath.set(extra.menuPath, rootNode.key);
      return rootNode;
    }
    const key = `${parentKey ? `${parentKey}/` : GROUP_PREFIX}${extra.id ?? extra.label}`;
    if (out.byKey.has(key)) return null;
    if (extra.leaf) {
      const node: ProjectNode = {
        key,
        path: key,
        chain: [],
        label: extra.label,
        dir: false,
        root: false,
        entry: null,
        ignored: false,
        excluded: false,
        symlink: false,
        icon: extra.icon,
        detail: extra.detail,
        group: true,
        readOnly: true,
        ...(extra.target && { target: extra.target }),
      };
      out.byKey.set(key, node);
      return node;
    }
    const node: ProjectNode = {
      key,
      path: key,
      chain: [],
      label: extra.label,
      dir: true,
      root: !parentKey,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      icon: extra.icon,
      detail: extra.detail,
      note: extra.note,
      group: true,
      menuPath: extra.menuPath,
      menuItems: extra.menuItems,
      readOnly: true,
    };
    out.byKey.set(key, node);
    if (extra.menuPath && !out.keyOfPath.has(extra.menuPath)) out.keyOfPath.set(extra.menuPath, key);
    // Deepest folders first: a module folder nested in a sibling's (`billing/modules/core`
    // in `billing`) would otherwise already be keyed by the sibling's listing and dropped.
    const children = extra.children ?? [];
    const depth = (c: ExtraRoot) => c.path?.split("/").length ?? 0;
    const built: (ProjectNode | null)[] = [];
    const depths = nestingDepths(children);
    for (const i of children.map((_, i) => i).sort((a, b) => depth(children[b]!) - depth(children[a]!)))
      built[i] = add(children[i]!, key, ro, before, depths[i]);
    out.children.set(
      key,
      built.filter((n): n is ProjectNode => !!n),
    );
    return node;
  };
  let before = 0;
  for (const extra of extras) {
    const node = add(extra, null, false, false);
    if (node && extra.beforeProject) out.roots.splice(before++, 0, node);
    else if (node) out.roots.push(node);
  }
  return out;
}

// SDK groups can have thousands of roots; check path prefixes instead of scanning their siblings.
function nestingDepths(siblings: readonly ExtraRoot[]): number[] {
  const rawCounts = new Map<string, number>();
  const pathCounts = new Map<string, number>();
  const paths = siblings.map((s) => (s.children ? undefined : s.path));
  for (const raw of paths) {
    if (raw === undefined) continue;
    const path = ipcPath(raw);
    rawCounts.set(raw, (rawCounts.get(raw) ?? 0) + 1);
    pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
  }
  return paths.map((raw) => {
    if (raw === undefined) return 0;
    const path = ipcPath(raw);
    let depth = (pathCounts.get(path) ?? 0) - rawCounts.get(raw)!;
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      depth += pathCounts.get(path.slice(0, slash)) ?? 0;
      if (slash + 1 < path.length) depth += pathCounts.get(path.slice(0, slash + 1)) ?? 0;
    }
    return depth;
  });
}

/**
 * Marks project nodes inside read-only library `folders` (a `.venv`'s
 * site-packages listed under External Libraries) read-only too.
 */
export function withReadOnlyFolders(model: TreeModel, folders: readonly string[]): TreeModel {
  if (!folders.length) return model;
  const byKey = new Map(model.byKey);
  let changed = false;
  for (const [k, n] of model.byKey)
    if (!n.readOnly && !n.group && !isLibKey(k) && !n.root && folders.some((f) => isSameOrInside(n.path, f))) {
      byKey.set(k, { ...n, readOnly: true });
      changed = true;
    }
  if (!changed) return model;
  const children = new Map<string, ProjectNode[]>();
  for (const [k, kids] of model.children)
    children.set(
      k,
      kids.map((n) => byKey.get(n.key) ?? n),
    );
  return { roots: model.roots.map((n) => byKey.get(n.key) ?? n), children, byKey, keyOfPath: model.keyOfPath };
}

/** Folder roots of contributed entries (groups flattened, file leaves left out), in display order. */
export function extraFolders(extras: readonly ExtraRoot[], readOnly = false, beforeProject = false): ExtraRoot[] {
  return extras.flatMap((e) => {
    const ro = readOnly || !!e.readOnly;
    const before = beforeProject || !!e.beforeProject;
    return e.path !== undefined && !e.file
      ? [{ ...e, readOnly: ro, beforeProject: before }]
      : extraFolders(e.children ?? [], ro, before);
  });
}

/**
 * A tree of just `paths` (IDEA's "Open Files" / "All Changed Files" views):
 * each file below the innermost of `roots` containing it, through its folders.
 * Files outside every root are grouped under their folder. Roots without
 * files are left out.
 */
export function buildPathsModel(roots: readonly ExtraRoot[], paths: readonly string[], foldersFirst = true): TreeModel {
  const children = new Map<string, ProjectNode[]>();
  const byKey = new Map<string, ProjectNode>();
  const keyOfPath = new Map<string, string>();
  const rootNodes: Array<[number, ProjectNode]> = [];
  const node = (path: string, label: string, dir: boolean, extra: Partial<ProjectNode> = {}): ProjectNode => {
    const n: ProjectNode = {
      key: path,
      path,
      chain: [path],
      label,
      dir,
      root: false,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      ...extra,
    };
    byKey.set(path, n);
    keyOfPath.set(path, path);
    if (dir) children.set(path, []);
    return n;
  };
  const ensureRoot = (r: ExtraRoot & { path: string }, rank: number) => {
    const existing = byKey.get(r.path);
    if (existing) return existing;
    const n = node(r.path, r.label, true, {
      root: true,
      icon: r.icon || undefined,
      detail: r.detail,
      readOnly: r.readOnly,
    });
    rootNodes.push([rank, n]);
    return n;
  };
  const folders = roots.filter((r): r is ExtraRoot & { path: string } => r.path !== undefined);
  for (const path of new Set(paths)) {
    if (byKey.has(path)) continue;
    let rank = -1;
    for (let i = 0; i < folders.length; i++)
      if (isInside(path, folders[i]!.path) && (rank < 0 || folders[i]!.path.length > folders[rank]!.path.length))
        rank = i;
    const root =
      rank >= 0
        ? ensureRoot(folders[rank]!, rank)
        : ensureRoot({ path: parentOf(path), label: parentOf(path), icon: "folder" }, folders.length);
    let parent = root;
    for (const dir of ancestorsWithin(root.path, path).slice(1)) {
      let d = byKey.get(dir);
      if (!d) {
        d = node(dir, nameOf(dir), true, { readOnly: root.readOnly || isArchivePath(dir) || undefined });
        children.get(parent.key)!.push(d);
      }
      parent = d;
    }
    children
      .get(parent.key)!
      .push(node(path, nameOf(path), false, { readOnly: root.readOnly || isArchivePath(path) || undefined }));
  }
  const order = (a: ProjectNode, b: ProjectNode) =>
    (foldersFirst ? Number(b.dir) - Number(a.dir) : 0) || collator.compare(a.label, b.label);
  for (const kids of children.values()) kids.sort(order);
  rootNodes.sort((a, b) => a[0] - b[0] || collator.compare(a[1].label, b[1].label));
  return { roots: rootNodes.map(([, n]) => n), children, byKey, keyOfPath };
}

export interface VisibleInfo {
  /** Node keys currently rendered (ancestors expanded). */
  visible: Set<string>;
  /** Effective folder paths that are expanded but not loaded yet. */
  pending: string[];
}

/** Walks expanded nodes: which rows are visible and which folders still need loading. */
export function visibleInfo(model: TreeModel, expanded: ReadonlySet<string>): VisibleInfo {
  const visible = new Set<string>();
  const pending: string[] = [];
  const walk = (nodes: readonly ProjectNode[]) => {
    for (const n of nodes) {
      visible.add(n.key);
      if (!expanded.has(n.key)) continue;
      const kids = model.children.get(n.key);
      if (kids) walk(kids);
      else if (n.dir) pending.push(n.path);
      else if (isArchiveNode(n)) pending.push(archiveRoot(n.path));
      const packages = model.unreadPackages?.get(n.key);
      if (packages) for (const path of packages) pending.push(path);
    }
  };
  walk(model.roots);
  return { visible, pending };
}

/** Resolves the key of the node showing `path`, falling back to its closest shown ancestor. */
export function nodeKeyFor(model: TreeModel, path: string): string | null {
  for (let p = path; ; p = parentOf(p)) {
    const k = model.keyOfPath.get(p);
    if (k) return k;
    if (p === "/" || !p) return null;
  }
}

// ---------------------------------------------------------------------------
// Refresh on fsChanged

export interface RefreshPlan {
  /** Loaded folders whose listing must be re-read. */
  reload: string[];
  /** Loaded folders that no longer exist (drop with their loaded descendants). */
  drop: string[];
}

export function planRefresh(
  event: {
    created: readonly string[];
    modified: readonly string[];
    removed: readonly string[];
    ignoreRules?: readonly string[];
  },
  loaded: ReadonlySet<string>,
): RefreshPlan {
  const reload = new Set<string>();
  const drop = new Set<string>();
  const loadedList = [...loaded];

  // An archive's loaded folders (`<archive>!…`) go with it, and are re-read when it changes.
  const archiveDirs = (p: string) =>
    loaded.has(archiveRoot(p)) ? loadedList.filter((d) => d.startsWith(archiveRoot(p))) : [];

  const inRemoved = insideAnyOf(event.removed);
  for (const dir of loadedList) if (inRemoved(dir)) drop.add(dir);
  for (const p of event.removed) {
    const parent = parentOf(p);
    if (loaded.has(parent)) reload.add(parent);
    for (const d of archiveDirs(p)) drop.add(d);
  }
  for (const p of [...event.created, ...event.modified]) {
    const parent = parentOf(p);
    if (loaded.has(parent)) reload.add(parent);
    for (const d of archiveDirs(p)) {
      reload.add(d);
      drop.delete(d);
    }
    // A folder recreated / renamed into place, or a watcher reporting the folder itself.
    if (loaded.has(p)) {
      reload.add(p);
      drop.delete(p);
    }
  }
  const inIgnoreRoot = insideAnyOf(event.ignoreRules ?? []);
  for (const dir of loadedList) if (inIgnoreRoot(dir)) reload.add(dir);
  for (const d of drop) reload.delete(d);
  // A reloaded parent may report the folder as present again; keep its descendants then.
  return { reload: [...reload], drop: [...drop] };
}

const sameEntry = (a: FileEntry, b: FileEntry) =>
  a.name === b.name &&
  a.path === b.path &&
  a.kind === b.kind &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ignored === b.ignored &&
  a.excluded === b.excluded &&
  a.hidden === b.hidden;

/**
 * Merges a re-read listing into the previous one, keeping unchanged entry
 * objects (stable identity → no re-render). Returns `prev` itself if nothing changed.
 */
export function mergeListing(prev: readonly FileEntry[] | undefined, next: readonly FileEntry[]): readonly FileEntry[] {
  if (!prev) return next;
  const old = new Map(prev.map((e) => [e.path, e]));
  let changed = prev.length !== next.length;
  const merged = next.map((e, i) => {
    const o = old.get(e.path);
    if (o && sameEntry(o, e)) {
      if (prev[i] !== o) changed = true;
      return o;
    }
    changed = true;
    return e;
  });
  return changed ? merged : prev;
}

/** Removes `dirs` and every loaded folder inside them. */
export function dropListings(listings: Map<string, readonly FileEntry[]>, dirs: readonly string[]) {
  if (!dirs.length) return;
  const dropped = insideAnyOf(dirs);
  for (const key of [...listings.keys()]) if (dropped(key)) listings.delete(key);
}
