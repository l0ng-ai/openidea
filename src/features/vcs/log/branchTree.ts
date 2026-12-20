import type { Branch } from "@/bindings";

/** `origin/feature/x` → `feature/x`. */
export function shortRemoteName(name: string): string {
  const i = name.indexOf("/");
  return i < 0 ? name : name.slice(i + 1);
}

const DEFAULT_FAVORITES = ["main", "master"];

/** Favorite branches (★): the user's list, or `main` / `master` (local and remote) until they edit it. */
export function isFavoriteBranch(b: Pick<Branch, "name" | "remote">, stored: readonly string[] | null): boolean {
  if (stored) return stored.includes(b.name);
  return DEFAULT_FAVORITES.includes(b.remote ? shortRemoteName(b.name) : b.name);
}

/** Names of `branches` that are a favorite in any of the repositories with the favorites `lists`, like IDEA's branches pane. */
export function favoritesInAny(branches: readonly Branch[], lists: readonly (readonly string[] | null)[]): string[] {
  return branches.filter((b) => lists.some((list) => isFavoriteBranch(b, list))).map((b) => b.name);
}

/** Tags, newest version first. */
const tagOrder = new Intl.Collator(undefined, { numeric: true });
export const sortTags = (tags: readonly string[]) => [...tags].sort((a, b) => tagOrder.compare(b, a));

export interface BranchTreeNode {
  key: string;
  label: string;
  repo?: string;
  kind: "repository" | "head" | "group" | "remote" | "folder" | "branch" | "tag";
  /** Branch name for `branch` / `head` (`HEAD`), tag name for `tag`. */
  ref: string | null;
  branch?: Branch;
  favorite?: boolean;
  /** Merged tree: the repositories that have this branch or tag. */
  repos?: string[];
  branchesByRoot?: ReadonlyMap<string, Branch>;
  children?: BranchTreeNode[];
}

/**
 * Git Log Branches pane: HEAD, Local, Remote › <remote> and Tags. Names with `/` are
 * grouped into folders (`feat/x` → feat › x); at each level the current branch and
 * favorites come first, then folders, then the other branches. Tags: newest version first.
 */
export function buildBranchTree(
  branches: readonly Branch[],
  favorites: readonly string[] | null,
  tags: readonly string[] = [],
  groupByDirectory = true,
  hasTags = false,
): BranchTreeNode[] {
  const local = branches.filter((b) => !b.remote);
  const localNames = new Set(local.map((b) => b.name));
  const level = (list: { b: Branch; rest: string }[], keyPrefix: string): BranchTreeNode[] => {
    const folders = new Map<string, { b: Branch; rest: string }[]>();
    const leaves: BranchTreeNode[] = [];
    for (const item of list) {
      const i = groupByDirectory ? item.rest.indexOf("/") : -1;
      if (i > 0 && i < item.rest.length - 1) {
        const seg = item.rest.slice(0, i);
        const child = { b: item.b, rest: item.rest.slice(i + 1) };
        const entries = folders.get(seg);
        if (entries) entries.push(child);
        else folders.set(seg, [child]);
      } else {
        // Short-name filters keep addressing the local row when the two refs share a name.
        const prefix = item.b.remote && localNames.has(item.b.name) ? "b-remote" : "b";
        leaves.push({
          key: `${prefix}:${item.b.name}`,
          label: item.rest,
          kind: "branch",
          ref: item.b.name,
          branch: item.b,
          favorite: isFavoriteBranch(item.b, favorites),
        });
      }
    }
    const byName = (a: BranchTreeNode, b: BranchTreeNode) => a.label.localeCompare(b.label);
    const folderNodes = [...folders]
      .map(([seg, items]): BranchTreeNode => {
        const key = `${keyPrefix}/${seg}`;
        return { key, label: seg, kind: "folder", ref: null, children: level(items, key) };
      })
      .sort(byName);
    // IDEA: current branch, favorites, folders, the rest.
    const rank = (n: BranchTreeNode) => (n.branch?.current ? 0 : n.favorite ? 1 : 2);
    const top = leaves.filter((n) => rank(n) < 2).sort((a, b) => rank(a) - rank(b) || byName(a, b));
    return [...top, ...folderNodes, ...leaves.filter((n) => rank(n) === 2).sort(byName)];
  };
  const byRemote = new Map<string, Branch[]>();
  for (const b of branches) {
    if (!b.remote || b.name.endsWith("/HEAD")) continue;
    const i = b.name.indexOf("/");
    const r = i > 0 ? b.name.slice(0, i) : b.name;
    const group = byRemote.get(r);
    if (group) group.push(b);
    else byRemote.set(r, [b]);
  }
  const out: BranchTreeNode[] = [{ key: "head", label: "HEAD (Current Branch)", kind: "head", ref: "HEAD" }];
  if (local.length)
    out.push({
      key: "g:local",
      label: "Local",
      kind: "group",
      ref: null,
      children: level(
        local.map((b) => ({ b, rest: b.name })),
        "f:local",
      ),
    });
  if (byRemote.size)
    out.push({
      key: "g:remote",
      label: "Remote",
      kind: "group",
      ref: null,
      children: groupByDirectory
        ? [...byRemote].map(([r, list]) => ({
            key: `r:${r}`,
            label: r,
            kind: "remote",
            ref: null,
            children: level(
              list.map((b) => ({ b, rest: b.name.slice(r.length + 1) })),
              `f:r:${r}`,
            ),
          }))
        : level(
            [...byRemote.values()].flat().map((b) => ({ b, rest: b.name })),
            "f:remote",
          ),
    });
  if (tags.length || hasTags)
    out.push({
      key: "g:tags",
      label: "Tags",
      kind: "group",
      ref: null,
      children: sortTags(tags).map((t): BranchTreeNode => ({ key: `t:${t}`, label: t, kind: "tag", ref: t })),
    });
  return out;
}

/** Local / remote / tag groups contain a subtree for each registered repository. */
export function buildRepositoryBranchTree(
  repositories: readonly { root: string; name: string; branches: Branch[]; tags: string[]; hasTags?: boolean }[],
  favoritesOf: (root: string) => readonly string[] | null,
  groupByDirectory = true,
): BranchTreeNode[] {
  const scope = (nodes: BranchTreeNode[], repo: string): BranchTreeNode[] =>
    nodes.map((n) => ({
      ...n,
      repo,
      key: `${repo}:${n.key}`,
      children: n.children && scope(n.children, repo),
    }));
  const trees = repositories.map((r) => ({
    ...r,
    nodes: buildBranchTree(r.branches, favoritesOf(r.root), r.tags, groupByDirectory, r.hasTags),
  }));
  const groups = [
    { key: "g:local", label: "Local" },
    { key: "g:remote", label: "Remote" },
    { key: "g:tags", label: "Tags" },
  ];
  return [
    { key: "head", label: "HEAD (Current Branch)", kind: "head", ref: "HEAD" },
    ...groups.map(({ key, label }): BranchTreeNode => ({
      key,
      label,
      kind: "group",
      ref: null,
      children: byDirectory(
        trees.map((r) => ({
          path: r.name.split("/"),
          node: {
            key: `${key}:${r.root}`,
            label: r.name,
            kind: "repository",
            ref: null,
            repo: r.root,
            children: scope(r.nodes.find((n) => n.key === key)?.children ?? [], r.root),
          },
        })),
        `${key}:dir:`,
      ),
    })),
  ];
}

/**
 * Repositories under the directories their names share. A directory holding one repository
 * or one directory joins its name to the child's, so repositories without shared directories
 * keep their full name on one row.
 */
function byDirectory(entries: readonly { path: string[]; node: BranchTreeNode }[], key: string): BranchTreeNode[] {
  const rows = new Map<string, { path: string[]; node: BranchTreeNode }[]>();
  entries.forEach((e, i) => {
    const row = e.path.length > 1 ? `d:${e.path[0]}` : `r:${i}`;
    rows.set(row, [...(rows.get(row) ?? []), e]);
  });
  return [...rows].map(([row, inside]): BranchTreeNode => {
    const dir = inside[0]!.path[0]!;
    if (row.startsWith("r:")) return { ...inside[0]!.node, label: dir };
    const dirKey = `${key}${dir}`;
    const children = byDirectory(
      inside.map((e) => ({ ...e, path: e.path.slice(1) })),
      `${dirKey}/`,
    );
    const only = children.length === 1 ? children[0]! : null;
    return only
      ? { ...only, label: `${dir}/${only.label}` }
      : { key: dirKey, label: dir, kind: "folder", ref: null, children };
  });
}

/**
 * One tree for several repositories: each branch and tag listed once, with the
 * repositories that have it (`repos`). Its `branch` is the `current` repository's when that
 * one has it, else the first's; it counts as current when it is current in any of them.
 */
export function buildMergedBranchTree(
  repositories: readonly { root: string; name: string; branches: Branch[]; tags: string[]; hasTags?: boolean }[],
  favorites: readonly string[] | null,
  current: string | null,
  groupByDirectory = true,
): BranchTreeNode[] {
  const merged = new Map<string, { branch: Branch; byRoot: Map<string, Branch>; current: boolean }>();
  const tagRoots = new Map<string, string[]>();
  const hasAnyTags = repositories.some((r) => r.hasTags);
  for (const r of repositories) {
    for (const b of r.branches) {
      const key = `${b.remote}:${b.name}`;
      const entry = merged.get(key);
      if (!entry) merged.set(key, { branch: b, byRoot: new Map([[r.root, b]]), current: b.current });
      else {
        entry.byRoot.set(r.root, b);
        entry.current ||= b.current;
        if (r.root === current) entry.branch = b;
      }
    }
    for (const t of r.tags) tagRoots.set(t, [...(tagRoots.get(t) ?? []), r.root]);
  }
  const branches = [...merged.values()].map((m) => ({ ...m.branch, current: m.current }));
  const withRepos = (nodes: BranchTreeNode[]): BranchTreeNode[] =>
    nodes.map((n) => {
      const byRoot = n.branch && merged.get(`${n.branch.remote}:${n.branch.name}`)?.byRoot;
      return {
        ...n,
        repos: byRoot ? [...byRoot.keys()] : n.kind === "tag" ? tagRoots.get(n.ref!) : undefined,
        branchesByRoot: byRoot,
        children: n.children && withRepos(n.children),
      };
    });
  return withRepos(buildBranchTree(branches, favorites, [...tagRoots.keys()], groupByDirectory, hasAnyTags));
}

export interface LogTreeInput {
  repositories: {
    root: string;
    name: string;
    branches: Branch[];
    tags: string[];
    hasTags?: boolean;
    favorites: readonly string[] | null;
  }[];
  grouped: boolean;
  groupByDirectory?: boolean;
  current: string | null;
}

export function buildLogTree({
  repositories,
  grouped,
  groupByDirectory = true,
  current,
}: LogTreeInput): BranchTreeNode[] {
  if (!repositories.length) return [];
  if (repositories.length === 1) {
    const r = repositories[0]!;
    return buildBranchTree(r.branches, r.favorites, r.tags, groupByDirectory, r.hasTags);
  }
  if (grouped) {
    const favorites = new Map(repositories.map((r) => [r.root, r.favorites]));
    return buildRepositoryBranchTree(repositories, (root) => favorites.get(root) ?? null, groupByDirectory);
  }
  const favorites = repositories.flatMap((r) => favoritesInAny(r.branches, [r.favorites]));
  return buildMergedBranchTree(repositories, favorites, current, groupByDirectory);
}
