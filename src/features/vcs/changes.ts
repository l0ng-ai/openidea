/** Commit tool window model: change groups, directory tree, inclusion (pure). */
import type { ChangelistState, FileStatus, StagingPatchEntry } from "@/bindings";
import {
  baseName,
  dirName,
  effectiveKind,
  relTo,
  renameFrom,
  repoLabel,
  rootOf,
  stripSlash,
  type EffectiveKind,
} from "./model";
import type { ChangeModule } from "./changeModules";
import type { DiffData } from "./diffInput";
import type { RepoHead } from "./store";

export type GroupId = "conflicts" | "changes" | "unversioned" | "staged" | "unstaged" | "ignored" | "amend";

export const GROUP_LABEL: Record<GroupId, string> = {
  conflicts: "Merge Conflicts",
  changes: "Changes",
  unversioned: "Unversioned Files",
  staged: "Staged Changes",
  unstaged: "Unstaged Changes",
  ignored: "Ignored Files",
  amend: "Loading amended commit…",
};

/** The index side a file under a "by staging state" group is compared on (partially staged files only). */
export function stagingSide(group: GroupId, fs: FileStatus): "staged" | "unstaged" | null {
  return (group === "staged" || group === "unstaged") && isPartiallyStaged(fs) ? group : null;
}

/**
 * Inclusion of a file in the next commit:
 * `all` – stage everything before committing; `none` – keep out (unstage);
 * `staged` – commit only what is already staged (partially staged files);
 * `hunks` – commit only the changed blocks not excluded in the diff (IDEA's partial
 * commit; see `excludedHunks`), through a temporary index.
 */
export type CheckState = "all" | "none" | "staged" | "hunks";

export interface ChangeNode {
  key: string;
  type: "group" | "dir" | "file";
  label: string;
  group: GroupId;
  children?: ChangeNode[];
  /** Files below this node (the file itself for file nodes). */
  files: FileStatus[];
  kind?: EffectiveKind;
  /** The immutable comparison of a file already in the commit being amended. */
  historicalDiff?: DiffData;
  historicalFileCount?: number;
  warning?: string;
  /** Absolute path (files and directories). */
  path?: string;
  /** Folder summary for a project nested in a repository. Actions still target only the grouped files. */
  repoFolder?: boolean;
  /** 父仓库视图补出的顶层目录，只有直接选中时才能按目录忽略。 */
  repoTopLevel?: boolean;
  /** Repository root of a repository grouping node. */
  repository?: string;
  /** Module root path of a module grouping node. */
  module?: string;
  /** A renamed file's origin, after its name: `- moved from ../old/`. */
  origin?: string;
  /** Detail text: the relative directory (flat mode) or a repository's branch. */
  detail?: string;
  /** A file's path relative to its root, shown when its row is cut off. */
  relPath?: string;
  /** Icon before the detail: a repository's branch, or its HEAD commit when detached. */
  detailIcon?: "branch" | "commit";
  /** Change list id (change list groups and their descendants). */
  changelist?: string;
  /** The active change list's group. */
  active?: boolean;
}

export function groupOf(fs: FileStatus): GroupId | null {
  const kind = effectiveKind(fs);
  if (!kind || kind === "ignored") return null;
  if (kind === "conflicted") return "conflicts";
  if (kind === "untracked") return "unversioned";
  return "changes";
}

/**
 * Added to the index, then deleted from disk: no change against HEAD, so the change list leaves
 * it out, but the staging area shows the staged addition (and the deletion, unstaged).
 */
export function addedThenDeleted(fs: Pick<FileStatus, "staged" | "unstaged">): boolean {
  return fs.staged === "added" && fs.unstaged === "deleted";
}

export function isPartiallyStaged(fs: FileStatus): boolean {
  return (
    !!fs.staged &&
    !!fs.unstaged &&
    fs.unstaged !== "untracked" &&
    fs.unstaged !== "conflicted" &&
    fs.staged !== "conflicted"
  );
}

/** Whether the staged copy still is the one Undo Commit left; set by the commit store. */
let stagedByUndo: (fs: FileStatus) => boolean = () => false;

export function setStagedByUndo(test: (fs: FileStatus) => boolean): void {
  stagedByUndo = test;
}

/** An added file is committed whole anyway; a path deleted since may be a folder with other files now. */
export const editedAfterUndo = (fs: FileStatus) =>
  !!fs.staged && fs.staged !== "added" && fs.unstaged === "modified" && stagedByUndo(fs);

/**
 * A partially staged file the commit takes only the staged part of by default. A new file
 * edited after Add to Git (which staged it as it was on creation) is committed whole: its
 * staged side is just that first snapshot, not a selection of changes. So is a file edited after
 * Undo Commit brought it back.
 */
export function commitsStagedPart(fs: FileStatus): boolean {
  return isPartiallyStaged(fs) && fs.staged !== "added" && !editedAfterUndo(fs);
}

export function initialCheck(fs: FileStatus, includeByDefault = true): CheckState {
  if (!includeByDefault) return "none";
  const g = groupOf(fs);
  // Unversioned files and unresolved conflicts are opt-in, as in IDEA.
  if (g !== "changes") return "none";
  return commitsStagedPart(fs) ? "staged" : "all";
}

/**
 * The inclusion of a file as the commit applies it. A stored `staged` outlives the sides it was
 * chosen for: with nothing staged it takes nothing, with nothing unstaged the whole change.
 */
export function checkOf(fs: FileStatus, checks: ReadonlyMap<string, CheckState>, includeByDefault = true): CheckState {
  const check = checks.get(fs.path) ?? initialCheck(fs, includeByDefault);
  if (check !== "staged") return check;
  if (!fs.staged) return "none";
  return fs.unstaged ? "staged" : "all";
}

/** Aggregate checkbox state for a set of files. */
export function aggregateCheck(
  files: readonly FileStatus[],
  checks: ReadonlyMap<string, CheckState>,
  includeByDefault = true,
) {
  let on = 0;
  let partial = false;
  for (const f of files) {
    const c = checkOf(f, checks, includeByDefault);
    if (c !== "none") on++;
    if (c === "staged" || c === "hunks") partial = true;
  }
  return {
    checked: on > 0 && on === files.length && !partial,
    indeterminate: (on > 0 && on < files.length) || partial,
    on,
  };
}

const KIND_ORDER: GroupId[] = ["conflicts", "changes", "unversioned"];

function fileNode(fs: FileStatus, root: string, group: GroupId, flat: boolean, scope: string = group): ChangeNode {
  const path = stripSlash(fs.path);
  const rel = relTo(root, path);
  // Under Staged / Unstaged, a file without an overall kind (added, then deleted) shows its side's.
  const side = group === "staged" ? fs.staged : group === "unstaged" ? fs.unstaged : null;
  const kind = effectiveKind(fs) ?? (side === "added" || side === "deleted" ? side : "modified");
  const dir = dirName(rel);
  return {
    key: `${scope}:${path}`,
    type: "file",
    label: baseName(path),
    group,
    files: [fs],
    kind,
    path,
    relPath: rel,
    origin: fs.renamedFrom ? renameFrom(fs.relPath, fs.renamedFrom) : undefined,
    detail: flat ? dir : undefined,
  };
}

interface Trie {
  dirs: Map<string, Trie>;
  files: FileStatus[];
  /** Absolute path of the directory. */
  path?: string;
}

function dirNodes(
  trie: Trie,
  keyRoot: string,
  root: string,
  group: GroupId,
  scope: string = group,
  keepLevel = false,
): ChangeNode[] {
  const out: ChangeNode[] = [];
  const dirs = [...trie.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [name, sub] of dirs) {
    // Compact chains of directories that only contain one directory ("src/main/kotlin").
    let label = name;
    let node = sub;
    while (!keepLevel && node.files.length === 0 && node.dirs.size === 1) {
      const [n, s] = [...node.dirs.entries()][0]!;
      label += `/${n}`;
      node = s;
    }
    const children = dirNodes(node, keyRoot, root, group, scope);
    const files = collect(node);
    out.push({
      // 切换分组时保持目录标识稳定，项目外的同名目录使用绝对路径。
      key: `${scope}:dir:${relTo(keyRoot, node.path!)}`,
      type: "dir",
      label,
      group,
      children,
      files,
      path: node.path!,
      ...(keepLevel ? { repoTopLevel: true } : {}),
    });
  }
  const files = [...trie.files].sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)));
  for (const f of files) out.push(fileNode(f, root, group, false, scope));
  return out;
}

function collect(t: Trie): FileStatus[] {
  const out: FileStatus[] = [];
  // A stack and one push per file: a folder can nest deeper, or hold more changed files, than the call stack allows.
  const stack = [t];
  for (let node = stack.pop(); node; node = stack.pop()) {
    for (const f of node.files) out.push(f);
    const dirs = [...node.dirs.values()];
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]!);
  }
  return out;
}

function childNodes(
  files: readonly FileStatus[],
  root: string,
  group: GroupId,
  groupByDir: boolean,
  scope: string,
  parentRepo?: string,
) {
  if (groupByDir) {
    const treeRoot = parentRepo ?? root;
    const trie: Trie = { dirs: new Map(), files: [] };
    for (const f of files) {
      const path = stripSlash(f.path);
      const rel = relTo(treeRoot, path);
      const parts = rel.split("/");
      parts.pop();
      // Outside the root (a repository elsewhere, not grouped by repository): from its absolute path.
      if (rel === path && parts[0] === "" && parts.length > 1) parts.splice(0, 2, `/${parts[1]}`);
      let t = trie;
      let at = rel === path ? "" : `${treeRoot}/`;
      for (const p of parts) {
        at += t === trie ? p : `/${p}`;
        let next = t.dirs.get(p);
        if (!next) t.dirs.set(p, (next = { dirs: new Map(), files: [], path: at }));
        t = next;
      }
      t.files.push(f);
    }
    return dirNodes(trie, root, treeRoot, group, scope, !!parentRepo);
  }
  return [...files]
    .sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)) || a.path.localeCompare(b.path))
    .map((f) => fileNode(f, root, group, true, scope));
}

/** The branch a repository is on, or its HEAD commit when detached (IDEA's repository node hint). */
function headHint(head: RepoHead | undefined): Pick<ChangeNode, "detail" | "detailIcon"> {
  if (head?.head) return { detail: head.head, detailIcon: "branch" };
  if (head?.headCommit) return { detail: head.headCommit.slice(0, 8), detailIcon: "commit" };
  return {};
}

/** Innermost module holding `path`, or null when outside every known module. */
export function moduleOf(path: string, modules: readonly ChangeModule[]): ChangeModule | null {
  const p = stripSlash(path);
  let best: ChangeModule | null = null;
  for (const mod of modules) {
    if ((p === mod.path || p.startsWith(`${mod.path}/`)) && (!best || mod.path.length > best.path.length)) best = mod;
  }
  return best;
}

/** With `Group By › Module`, a node per module holding its changes above the directory/file level. */
function moduleNodes(
  files: readonly FileStatus[],
  baseRoot: string,
  projectRoot: string,
  group: GroupId,
  groupByDir: boolean,
  scope: string,
  modules: readonly ChangeModule[],
): ChangeNode[] {
  if (!modules.length) return childNodes(files, baseRoot, group, groupByDir, scope);
  const byMod = new Map<ChangeModule, FileStatus[]>();
  const loose: FileStatus[] = [];
  for (const f of files) {
    const mod = moduleOf(f.path, modules);
    if (!mod) {
      loose.push(f);
      continue;
    }
    let list = byMod.get(mod);
    if (!list) byMod.set(mod, (list = []));
    list.push(f);
  }
  const cleanProject = stripSlash(projectRoot);
  const grouped = [...byMod]
    .sort(([a], [b]) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
    .map(([mod, own]): ChangeNode => {
      const isRootModule = !!cleanProject && mod.path === cleanProject;
      const rel = isRootModule ? "" : cleanProject ? relTo(cleanProject, mod.path) : mod.path;
      const detail = isRootModule
        ? mod.name !== baseName(mod.path)
          ? baseName(mod.path)
          : undefined
        : rel && rel !== mod.name
          ? rel === mod.path
            ? dirName(mod.path) || undefined
            : rel
          : undefined;
      return {
        key: `${scope}:mod:${mod.path}`,
        type: "dir",
        label: mod.name,
        group,
        children: childNodes(own, mod.path, group, groupByDir, `${scope}@mod:${mod.path}`),
        files: own,
        path: mod.path,
        module: mod.path,
        ...(detail ? { detail } : {}),
      };
    });
  return [...grouped, ...(loose.length ? childNodes(loose, baseRoot, group, groupByDir, scope) : [])];
}

/** With several repositories, a node per repository (IDEA's "Group by Repository") above the files. */
function repoNodes(
  files: readonly FileStatus[],
  root: string,
  group: GroupId,
  groupByDir: boolean,
  scope: string,
  repos: readonly string[],
  heads: Readonly<Record<string, RepoHead>>,
  modules: readonly ChangeModule[],
): ChangeNode[] {
  if (repos.length < 2) return moduleNodes(files, root, root, group, groupByDir, scope, modules);
  const byRepo = new Map<string, FileStatus[]>();
  for (const f of files) {
    const repo = rootOf(f.path, repos) ?? root;
    let list = byRepo.get(repo);
    if (!list) byRepo.set(repo, (list = []));
    list.push(f);
  }
  const order = (r: string) => (repos.includes(r) ? repos.indexOf(r) : repos.length);
  return [...byRepo]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([repo, own]) => ({
      key: `${scope}:repo:${repo}`,
      type: "dir" as const,
      label: repoLabel(repo, root),
      group,
      children: moduleNodes(own, repo, root, group, groupByDir, `${scope}@${repo}`, modules),
      files: own,
      path: repo,
      repository: repo,
      ...headHint(heads[repo]),
    }));
}

function tagList(nodes: ChangeNode[], id: string): ChangeNode[] {
  for (const n of nodes) {
    n.changelist = id;
    if (n.children) tagList(n.children, id);
  }
  return nodes;
}

/** The group a file is listed under; null for one the change tree leaves out. */
export const listedGroup = (fs: FileStatus, byStaging: boolean): GroupId | null =>
  groupOf(fs) ?? (byStaging && addedThenDeleted(fs) ? "changes" : null);

/**
 * Group roots (Merge Conflicts / Changes / Unversioned Files) with flat or directory
 * children. With change lists, "Changes" is split into one group per list
 * (`ChangelistState.files` keys are project-relative paths). With several
 * repositories (`repos`), each group's files are grouped by repository first, with
 * each repository's branch (`heads`) beside its name, unless `byRepo` is off. With
 * `byStaging`, "Changes" becomes "Staged Changes" and "Unstaged Changes" instead, for the files
 * `indexed` says have an index (Git's); the others stay under "Changes", with their checkboxes.
 * Without `showUnversionedSeparately`, untracked files join Changes (the active list)
 * or Unstaged Changes; their Git status and default commit inclusion stay unchanged.
 */
export function buildChangeTree(
  status: readonly FileStatus[],
  root: string,
  groupByDir: boolean,
  lists?: ChangelistState,
  repos: readonly string[] = [],
  byStaging = false,
  heads: Readonly<Record<string, RepoHead>> = {},
  byRepo = true,
  showUnversionedSeparately = true,
  ignored: FileStatus[] = [],
  modules: readonly ChangeModule[] = [],
  byModule = false,
  indexed: (path: string) => boolean = () => true,
): ChangeNode[] {
  const repoRoots = byRepo ? repos : [];
  const moduleList = byModule ? modules : [];
  // Anchor the tree at the enclosing repository but keep changelist keys relative to the open project.
  const repo = repos.length === 1 ? repos[0] : undefined;
  const parentRepo = groupByDir && !moduleList.length && repo && root.startsWith(`${repo}/`) ? repo : null;
  // Keep top-level folders distinct and compact single-child paths below them.
  const treeNodes = (files: FileStatus[], group: GroupId, scope: string = group) =>
    parentRepo
      ? childNodes(files, root, group, true, scope, parentRepo)
      : repoNodes(files, root, group, groupByDir, scope, repoRoots, heads, moduleList);
  const byGroup = new Map<GroupId, FileStatus[]>();
  for (const fs of status) {
    const kind = listedGroup(fs, byStaging);
    const g = kind === "unversioned" && !showUnversionedSeparately ? "changes" : kind;
    if (!g) continue;
    let list = byGroup.get(g);
    if (!list) byGroup.set(g, (list = []));
    list.push(fs);
  }
  const roots: ChangeNode[] = [];
  for (const g of KIND_ORDER) {
    const files = byGroup.get(g) ?? [];
    if (g === "changes" && byStaging) {
      // A partially staged file is listed under both, each opening its own side of the index.
      const index = files.filter((f) => indexed(f.path));
      const sides: Array<["staged" | "unstaged", FileStatus[]]> = [
        ["staged", index.filter((f) => !!f.staged)],
        ["unstaged", index.filter((f) => !!f.unstaged)],
      ];
      for (const [side, own] of sides) {
        if (!own.length) continue;
        const children = treeNodes(own, side);
        roots.push({
          key: `group:${side}`,
          type: "group",
          label: GROUP_LABEL[side],
          group: side,
          children,
          files: own,
        });
      }
      const others = files.filter((f) => !indexed(f.path));
      if (others.length) {
        roots.push({
          key: "group:changes",
          type: "group",
          label: GROUP_LABEL.changes,
          group: g,
          children: treeNodes(others, g),
          files: others,
        });
      }
      continue;
    }
    if (g === "changes" && lists) {
      const byList = new Map<string, FileStatus[]>(lists.lists.map((l) => [l.id, []]));
      for (const f of files) {
        const id = groupOf(f) === "unversioned" ? lists.active : lists.files?.[relTo(root, stripSlash(f.path))];
        byList.get(id && byList.has(id) ? id : lists.active)?.push(f);
      }
      // The active list first, the others by name, as IDEA sorts them (ChangesBrowserChangeListNode).
      const ordered = [...lists.lists].sort(
        (a, b) =>
          Number(b.id === lists.active) - Number(a.id === lists.active) ||
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
      );
      for (const l of ordered) {
        const own = byList.get(l.id) ?? [];
        // Empty lists are shown once the user has more than the default one.
        if (!own.length && lists.lists.length < 2) continue;
        const scope = `changes@${l.id}`;
        let children = treeNodes(own, g, scope);
        if (parentRepo && own.length) {
          // Limit actions to this changelist instead of targeting the entire repository.
          children = [
            {
              key: `${scope}:root`,
              type: "dir",
              label: baseName(parentRepo),
              group: g,
              repoFolder: true,
              children,
              files: own,
            },
          ];
        }
        roots.push({
          key: `group:cl:${l.id}`,
          type: "group",
          label: l.name,
          group: g,
          children: tagList(children, l.id),
          files: own,
          changelist: l.id,
          active: l.id === lists.active,
          detail: l.comment ? l.comment.split("\n")[0] : undefined,
        });
      }
      continue;
    }
    if (!files.length) continue;
    const children = treeNodes(files, g);
    roots.push({ key: `group:${g}`, type: "group", label: GROUP_LABEL[g], group: g, children, files });
  }
  if (ignored.length) {
    roots.push({
      key: "group:ignored",
      type: "group",
      label: GROUP_LABEL.ignored,
      group: "ignored",
      children: treeNodes(ignored, "ignored"),
      files: ignored,
    });
  }
  return roots;
}

/** The change-tree group a diff chain's file was listed under (IntelliJ's `ChangesBrowserNode.Tag`). */
export interface ChainTag {
  group: GroupId;
  /** The change list's name, for a file of a change list group. */
  list?: string;
}

/** One file of a diff chain for {@link chainChangeTree}. */
export interface ChainFile {
  status: FileStatus;
  tag?: ChainTag;
}

/**
 * A diff chain's files as the change tree groups them, for the diff window's files popup:
 * one node per tag in the order the chain first meets it, then repositories, modules and
 * directories as {@link buildChangeTree} builds them. Each file node keeps its entry's
 * `status` object, so `files[0]` finds the chain entry.
 */
export function chainChangeTree(
  files: readonly ChainFile[],
  root: string,
  groupByDir: boolean,
  repos: readonly string[] = [],
  heads: Readonly<Record<string, RepoHead>> = {},
  byRepo = true,
  modules: readonly ChangeModule[] = [],
  byModule = false,
): ChangeNode[] {
  const repoRoots = byRepo ? repos : [];
  const moduleList = byModule ? modules : [];
  const tags = new Map<string, { tag: ChainTag | undefined; files: FileStatus[] }>();
  for (const { status, tag } of files) {
    const id = tag ? `${tag.group}:${tag.list ?? ""}` : "";
    let entry = tags.get(id);
    if (!entry) tags.set(id, (entry = { tag, files: [] }));
    entry.files.push(status);
  }
  const untagged = tags.get("");
  if (tags.size === 1 && untagged) {
    return repoNodes(untagged.files, root, "changes", groupByDir, "chain", repoRoots, heads, moduleList);
  }
  return [...tags].map(([id, { tag, files: own }]) => {
    const group = tag?.group ?? "changes";
    const scope = `chain:${id}`;
    return {
      key: `group:${scope}`,
      type: "group" as const,
      label: tag?.list ?? GROUP_LABEL[group],
      group,
      children: repoNodes(own, root, group, groupByDir, scope, repoRoots, heads, moduleList),
      files: own,
      ...(tag?.list !== undefined && { changelist: tag.list }),
    };
  });
}

export function changeGroupPaths(roots: readonly ChangeNode[], path: string): string[] {
  const group = roots.find((node) => node.files.some((file) => stripSlash(file.path) === path));
  if (!group) return [path];
  const paths: string[] = [];
  const walk = (nodes: readonly ChangeNode[]) => {
    for (const node of nodes) {
      if (node.type === "file" && node.path) paths.push(node.path);
      else walk(node.children ?? []);
    }
  };
  walk([group]);
  return paths;
}

/** Every file in the diff chain, in tree order. A partially staged file appears on both staging sides. */
export function changeFileNodes(roots: readonly ChangeNode[]): ChangeNode[] {
  const out: ChangeNode[] = [];
  const walk = (nodes: readonly ChangeNode[]) => {
    for (const node of nodes) {
      if (node.group === "ignored") continue;
      if (node.type === "file" && node.path) out.push(node);
      else walk(node.children ?? []);
    }
  };
  walk(roots);
  return out;
}

/** The selected rows, including directory and group selections. */
export function selectedChangeNodes(roots: readonly ChangeNode[], keys: ReadonlySet<string>): ChangeNode[] {
  return roots.flatMap((node) => (keys.has(node.key) ? [node] : selectedChangeNodes(node.children ?? [], keys)));
}

export function stagingPatchEntries(nodes: readonly ChangeNode[]): StagingPatchEntry[] {
  const entries = new Map<string, StagingPatchEntry>();
  for (const node of nodes) {
    if (node.group !== "staged" && node.group !== "unstaged" && node.group !== "unversioned") continue;
    const side = node.group === "staged" ? "staged" : "unstaged";
    for (const file of node.files) {
      const path = stripSlash(file.path);
      const prior = entries.get(path);
      const renamed = (side === "staged" ? file.staged : file.unstaged) === "renamed";
      entries.set(path, {
        path,
        renamedFrom: prior?.renamedFrom ?? (renamed ? renamedFromPath(file) : null),
        side: prior && prior.side !== side ? "both" : side,
      });
    }
  }
  return [...entries.values()];
}

/** File nodes, in tree order, of the group a file node belongs to. */
export function groupFileNodes(roots: readonly ChangeNode[], node: ChangeNode): ChangeNode[] {
  if (node.group === "amend") {
    const group = roots.find((root) => root.group === "amend");
    return group ? changeFileNodes([group]) : [node];
  }
  const group = roots.find((r) => r.group === node.group && r.files.some((f) => stripSlash(f.path) === node.path));
  if (!group) return [node];
  const out: ChangeNode[] = [];
  const walk = (nodes: readonly ChangeNode[]) => {
    for (const n of nodes) {
      if (n.type === "file" && n.path) out.push(n);
      else walk(n.children ?? []);
    }
  };
  walk([group]);
  return out;
}

export interface CommitPlan {
  /** Included files committed with their working-tree content. */
  stage: string[];
  /** Staged files left out of the commit; they stay staged. */
  exclude: string[];
  /** Files that end up in the commit. */
  included: FileStatus[];
  /** Absolute paths of included files committed with only some of their hunks. */
  partial: string[];
}

/**
 * Repositories to commit: those holding `included` files (the selected one last, so its
 * commit id is returned), else just the selected one (amend, concluding a merge).
 */
export function commitRepos(
  included: readonly FileStatus[],
  roots: readonly string[],
  selected: string | null,
): Array<string | null> {
  const repos = [...new Set(included.map((f) => rootOf(f.path, roots)).filter((r): r is string => !!r))];
  if (!repos.length) return [selected];
  return selected && repos.includes(selected) ? [...repos.filter((r) => r !== selected), selected] : repos;
}

/** Absolute path of the source of a staged rename (`renamedFrom` is repository-relative). */
export function renamedFromPath(fs: FileStatus): string | null {
  if (!fs.renamedFrom) return null;
  // `path` spells names like the disk, which can differ from Git's `relPath` in letter case or
  // Unicode composition, so the root is found by segment count.
  const segments = stripSlash(fs.path).split("/");
  const depth = stripSlash(fs.relPath).split("/").length;
  return segments.length > depth ? `${segments.slice(0, -depth).join("/")}/${fs.renamedFrom}` : null;
}

/** The path HEAD has the file at `path` under: the source of its staged rename, else `path`. */
export function committedPath(fs: FileStatus | undefined, path: string): string {
  return (fs?.staged === "renamed" && renamedFromPath(fs)) || path;
}

/** What the commit takes beyond the index, and what staged changes it leaves out. */
export function planCommit(
  status: readonly FileStatus[],
  checks: ReadonlyMap<string, CheckState>,
  includeByDefault = true,
): CommitPlan {
  const plan: CommitPlan = { stage: [], exclude: [], included: [], partial: [] };
  for (const fs of status) {
    if (!groupOf(fs)) {
      // Added to the index, then deleted from disk: no change against HEAD, so the commit
      // leaves the staged addition out, unless the staging area commits it (checked "staged").
      if (addedThenDeleted(fs) && (checks.get(fs.path) ?? checks.get(stripSlash(fs.path))) === "staged") {
        plan.included.push(fs);
        continue;
      }
      if (fs.staged && fs.staged !== "conflicted" && fs.unstaged !== "ignored") plan.exclude.push(stripSlash(fs.path));
      continue;
    }
    const c = checkOf(fs, checks, includeByDefault);
    const path = stripSlash(fs.path);
    if (c === "none") {
      if (fs.staged && fs.staged !== "conflicted") {
        plan.exclude.push(path);
        // A staged rename is a deletion + addition: leaving the deletion in would commit it.
        const from = renamedFromPath(fs);
        if (from) plan.exclude.push(from);
      }
      continue;
    }
    if (c === "all" && fs.unstaged) plan.stage.push(path);
    if (c === "staged" && !fs.staged) continue;
    if (c === "hunks") plan.partial.push(path);
    plan.included.push(fs);
  }
  return plan;
}

/**
 * Inclusion overrides kept after a commit (same shape for `checks` and `excludedHunks`):
 * the committed changes start over, since they either left the tree or only some of
 * their blocks went in. The changes the user left out keep their override, so they stay
 * excluded instead of falling back to "included" in the next commit.
 */
export function remainingOverrides<T>(
  overrides: ReadonlyMap<string, T>,
  committed: readonly FileStatus[],
): Map<string, T> {
  const done = new Set(committed.map((f) => stripSlash(f.path)));
  return new Map([...overrides].filter(([path]) => !done.has(stripSlash(path))));
}

/**
 * Toggling the checkbox of one changed block (`key`, one of `all`) in the diff: the file's
 * new inclusion and excluded blocks. All blocks back in → `all`; none left → `none`.
 */
export function toggledHunk(
  current: CheckState,
  excluded: ReadonlySet<string> | undefined,
  all: readonly string[],
  key: string,
): { check: CheckState; excluded: Set<string> } {
  const out = new Set(
    current === "none" ? all : current === "hunks" ? [...(excluded ?? [])].filter((k) => all.includes(k)) : [],
  );
  if (out.has(key)) out.delete(key);
  else out.add(key);
  if (!out.size) return { check: "all", excluded: out };
  if (all.every((k) => out.has(k))) return { check: "none", excluded: new Set() };
  return { check: "hunks", excluded: out };
}

/** Whether a changed block is included, given its file's inclusion. */
export function hunkIncluded(check: CheckState, excluded: ReadonlySet<string> | undefined, key: string): boolean {
  if (check === "none") return false;
  if (check === "hunks") return !excluded?.has(key);
  return true;
}

/** Toggling a checkbox: anything included → none; none → all. */
export function toggledCheck(current: CheckState): CheckState {
  return current === "none" ? "all" : "none";
}

/**
 * Paths of the selection to add to an ignore file: unversioned files, and a directory
 * whose files are all unversioned (one rule for it instead of a rule per file).
 */
export function ignoreTargets(nodes: readonly ChangeNode[], repos: readonly string[]): string[] {
  const roots = new Set(repos.map(stripSlash));
  const out = new Set<string>();
  const add = (n: ChangeNode, selected: boolean) => {
    const untracked = n.files.filter((f) => f.unstaged === "untracked");
    if (!untracked.length) return;
    // A repository or module node's path is the root itself, which cannot be ignored.
    if (
      n.type === "dir" &&
      (!n.repoTopLevel || selected) &&
      !n.repository &&
      !n.module &&
      n.path &&
      n.files.length === untracked.length &&
      !roots.has(stripSlash(n.path))
    ) {
      out.add(stripSlash(n.path));
      return;
    }
    // 父仓库分组只按文件收集，不能从下级展示目录推导整目录忽略规则。
    if (n.children?.length && !n.repoTopLevel) {
      n.children.forEach((child) => add(child, false));
      return;
    }
    for (const f of untracked) {
      // Git 在未跟踪文件过多时用 dir/ 代表整棵子树，需用户直接选中该行。
      if ((f.dir || f.relPath.endsWith("/")) && !(selected && n.type === "file")) continue;
      out.add(stripSlash(f.path));
    }
  };
  nodes.forEach((node) => add(node, true));
  return [...out];
}

/** File paths (absolute) under the given tree nodes. */
export function filesOf(nodes: readonly ChangeNode[]): FileStatus[] {
  const seen = new Set<string>();
  const out: FileStatus[] = [];
  for (const n of nodes)
    for (const f of n.files) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      out.push(f);
    }
  return out;
}

/** First selected path containing a file, including the file itself. Look up only its ancestors. */
export function selectionIndex(paths: readonly string[]) {
  const order = new Map<string, number>();
  let shortest = Infinity;
  for (let i = paths.length - 1; i >= 0; i--) {
    const path = stripSlash(paths[i]!);
    order.set(path, i);
    shortest = Math.min(shortest, path.length);
  }
  return (path: string) => {
    let first = order.get(path) ?? paths.length;
    for (let i = path.indexOf("/", shortest); i >= 0 && first > 0; i = path.indexOf("/", i + 1)) {
      first = Math.min(first, order.get(path.slice(0, i)) ?? paths.length);
    }
    return first === paths.length ? undefined : first;
  };
}

/**
 * Changed files at or below `paths` (absolute, a directory expands to its files):
 * the files a drop assigns to a change list. Unversioned and conflicted paths are
 * left out — an unversioned file only joins a list once it has been added to Git.
 */
export function changedPathsUnder(paths: readonly string[], status: readonly FileStatus[]): string[] {
  const selected = selectionIndex(paths);
  return status
    .filter((f) => groupOf(f) === "changes")
    .map((f) => stripSlash(f.path))
    .filter((p) => selected(p) !== undefined);
}
