/** Branches popup model for a project with several repositories (pure). */
import type { Branch } from "@/bindings";
import { tx } from "@/platform/i18n";
import { fuzzyMatch, wordMatch } from "@/ui/match";
import { rootOf } from "./model";
import {
  actionRows,
  defaultFolderOpen,
  favoritesInAny,
  isFavoriteBranch,
  popupActionLabel,
  preferredMatch,
  prefixTreeRows,
  recentLocal,
  sortLocal,
  sortRemote,
  sortTags,
  type BranchTreeOptions,
  type PopupAction,
  type PrefixItem,
} from "./branches";

export interface RepoEntry {
  root: string;
  name: string;
  /** Current branch; `null` when HEAD is detached. */
  head: string | null;
  headCommit: string | null;
  /** `false` for another system's root (a Subversion working copy): it has no Git branches to share. */
  git?: boolean;
}

/**
 * Number of `--repo-color-N` tokens repositories are coloured with: IDEA's repository palette
 * (`RepositoryColors.NEW_UI_REPOSITORY_COLORS`), whose order keeps neighbouring repositories apart.
 */
export const REPO_COLORS = 14;

/** Colour slot (1-based) of the repository at `index`: distinct for up to `REPO_COLORS` repositories. */
export function repoColorIndex(index: number): number {
  return (index % REPO_COLORS) + 1;
}

/**
 * Colour slot of `root` among the project's repositories: the one its row in the branches popup has
 * (linked worktrees share it); null with a single repository or for a root outside them.
 */
export function repoColorOf(
  root: string,
  roots: readonly string[],
  branchRoots: Readonly<Record<string, string>>,
): number | null {
  const repos = branchRepositoryRoots(roots, branchRoots).map((r) => branchRoots[r] ?? r);
  if (repos.length < 2) return null;
  const i = repos.indexOf(branchRoots[root] ?? root);
  return i < 0 ? null : repoColorIndex(i);
}

/** Display name of a repository's HEAD: its branch, else the short commit. */
export function repoHeadLabel(r: Pick<RepoEntry, "head" | "headCommit">): string {
  if (r.head) return r.head;
  return r.headCommit ? r.headCommit.slice(0, 8) : tx("No commits");
}

/**
 * The current repository, shown by the branch widget and the lower part of the Branches
 * popup: the one holding the active editor's file, else the selected one, else the first.
 */
export function currentRepoFor(
  activePath: string | null,
  roots: readonly string[],
  selected: string | null,
): string | null {
  const ofFile = activePath ? rootOf(activePath, roots) : null;
  return ofFile ?? (selected && roots.includes(selected) ? selected : null) ?? roots[0] ?? null;
}

/**
 * Whether the branch widget names the repository besides the branch: only with several
 * repositories that are not all on the same branch.
 */
export function widgetShowsRepo(repos: readonly Pick<RepoEntry, "head">[]): boolean {
  if (repos.length < 2) return false;
  const first = repos[0]!.head;
  return !first || repos.some((r) => r.head !== first);
}

export function branchRepositoryRoots(
  roots: readonly string[],
  branchRoots: Readonly<Record<string, string>>,
  current?: string | null,
): string[] {
  const repositories = new Map<string, string>();
  for (const root of roots) {
    const group = branchRoots[root] ?? root;
    const previous = repositories.get(group);
    if (!previous || root === current || (root === group && previous !== current)) repositories.set(group, root);
  }
  return [...repositories.values()];
}

export interface CommonBranch {
  name: string;
  remote: boolean;
  /** Checked out in every repository. */
  current: boolean;
  favorite: boolean;
  /** Tracks a remote branch in some repository. */
  upstream: boolean;
}

interface CommonBranchMatch extends CommonBranch {
  /** Each repository's branch, in the input order. */
  members: readonly Branch[];
}

/** Branches present in every repository (by name), local and remote, sorted like the single-repository lists. */
export function commonBranches(
  branchesByRepo: readonly (readonly Branch[])[],
  favorites: readonly string[] | null = null,
): { local: CommonBranchMatch[]; remote: CommonBranchMatch[] } {
  if (!branchesByRepo.length) return { local: [], remote: [] };
  const pick = (sorted: (list: readonly Branch[]) => Branch[]): CommonBranchMatch[] => {
    const [first, ...rest] = branchesByRepo;
    const others = rest.map((list) => new Map(list.map((b) => [`${b.remote}:${b.name}`, b])));
    return sorted(first!).flatMap((b) => {
      const members = [b, ...others.map((m) => m.get(`${b.remote}:${b.name}`)).filter((x) => x !== undefined)];
      if (members.length !== branchesByRepo.length) return [];
      return [
        {
          name: b.name,
          remote: b.remote,
          current: members.every((x) => x.current),
          favorite: isFavoriteBranch(b, favorites),
          upstream: members.some((x) => !!x.upstream),
          members,
        },
      ];
    });
  };
  const byRank = (a: CommonBranch, b: CommonBranch) =>
    Number(b.current) - Number(a.current) || Number(b.favorite) - Number(a.favorite);
  return {
    local: pick((l) => sortLocal(l, favorites)).sort(byRank),
    remote: pick((l) => sortRemote(l, favorites)).sort(byRank),
  };
}

export type BranchGroupKind = "recent" | "local" | "remote";

export type RepoRow =
  /** Section header; an empty label draws a separator. */
  | { type: "section"; key: string; label: string }
  /** A warning above the branches (not selectable): the repositories are on different branches. */
  | { type: "notice"; key: string; label: string; detail: string }
  | { type: "action"; key: string; action: PopupAction; matches: number[] | null }
  | { type: "repo"; key: string; repo: RepoEntry; color: number; matches: number[] | null }
  /** Collapsible group (common branches, or one of the current repository's lists) or prefix / remote folder. */
  | { type: "group"; key: string; label: string; expanded: boolean; depth: number }
  | {
      type: "common";
      key: string;
      branch: CommonBranchMatch;
      /** Shown name: the last segment inside a folder. */
      label: string;
      depth: number;
      matches: number[] | null;
    }
  /** A branch of one repository. */
  | {
      type: "branch";
      key: string;
      repo: RepoEntry;
      branch: Branch;
      group: BranchGroupKind;
      label: string;
      depth: number;
      matches: number[] | null;
      favorite: boolean;
    }
  | { type: "tag"; key: string; repo: RepoEntry; tag: string; depth: number; matches: number[] | null };

export interface MultiRepoInput extends Omit<BranchTreeOptions, "expanded"> {
  repos: readonly RepoEntry[];
  /** Root → its branches (missing while loading). */
  branches: Readonly<Record<string, readonly Branch[]>>;
  query: string;
  actions: readonly PopupAction[];
  /** Groups / folders the user expanded or collapsed (`common:local`, `repo:remote`, `repo:folder:local:feat`…). */
  expanded: ReadonlyMap<string, boolean>;
  /** Root → its favorite branches. */
  favorites?: (root: string) => readonly string[] | null;
  /** The current repository (of the active file), whose lists are shown when the repositories' branches differ. */
  current?: string | null;
  /** Recently checked-out branches (newest first). */
  recent?: readonly string[];
  /** Tags of the current repository. */
  tags?: readonly string[];
  /** Branch operations act on all repositories (the setting): the common branches are listed. */
  sync: boolean;
}

/**
 * Rows of the Branches popup with several repositories: actions; the repositories,
 * each with its current branch and opening its own branches; then, with `sync`, the
 * branches common to all of them (acting on all of them; a notice when the repositories
 * are on different branches), otherwise the current repository's recent, local and remote branches and tags, in
 * collapsible groups (Recent open, Local open only without Recent). A query filters
 * actions, repositories (by name) and branches, expands every group, and adds the
 * other repositories' matching branches.
 */
export function buildMultiRepoRows({
  repos,
  branches,
  query,
  actions,
  expanded,
  favorites = () => null,
  current = null,
  recent = [],
  tags = [],
  groupByPrefix = true,
  showRecent = true,
  showTags = true,
  sync,
}: MultiRepoInput): RepoRow[] {
  const q = query.trim();
  const match = (text: string): number[] | null | false => (q ? (wordMatch(text, q) ?? false) : null);
  const open = (key: string, byDefault: boolean) => !!q || (expanded.get(key) ?? byDefault);
  const blocks: RepoRow[][] = [];

  blocks.push(actionRows(actions, match, !q));

  const repoRows: RepoRow[] = [];
  repos.forEach((repo, i) => {
    // Repository names keep the loose match: the list is short and abbreviations like `deps` help.
    const m = q ? (fuzzyMatch(repo.name, q) ?? false) : null;
    if (m !== false)
      repoRows.push({ type: "repo", key: `repo:${repo.root}`, repo, color: repoColorIndex(i), matches: m });
  });
  // The repository this window works on comes first; the others keep their order (and colours).
  const currentRow = repoRows.findIndex((r) => r.type === "repo" && r.repo.root === current);
  if (currentRow > 0) repoRows.unshift(...repoRows.splice(currentRow, 1));
  blocks.push(repoRows);

  /** A group row followed (when expanded) by its children; nothing when it has none. */
  const group = (out: RepoRow[], key: string, label: string, children: RepoRow[], byDefault: boolean) => {
    if (!children.length) return;
    const expandedNow = open(key, byDefault);
    out.push({ type: "group", key, label, expanded: expandedNow, depth: 0 });
    if (expandedNow) out.push(...children);
  };
  const folder = (r: { key: string; label: string; depth: number; expanded: boolean }): RepoRow => ({
    type: "group",
    key: r.key,
    label: r.label,
    expanded: r.expanded,
    depth: r.depth,
  });
  const branchRows = (
    repo: RepoEntry,
    list: readonly Branch[],
    kind: BranchGroupKind,
    depth: number,
    grouped = groupByPrefix,
  ): RepoRow[] => {
    const repoFavorites = favorites(repo.root);
    const items = list.flatMap((b): PrefixItem<Branch>[] => {
      const m = match(b.name);
      return m === false
        ? []
        : [{ item: b, name: b.name, matches: m, pinned: b.current || isFavoriteBranch(b, repoFavorites) }];
    });
    return prefixTreeRows(items, {
      keyPrefix: `repo:folder:${kind}:`,
      depth,
      grouped,
      isOpen: (k, path, inner) =>
        open(
          k,
          defaultFolderOpen(
            kind,
            path,
            inner.some((i) => i.item.current),
          ),
        ),
    }).map((r): RepoRow =>
      r.type === "folder"
        ? folder(r)
        : {
            type: "branch",
            key: `branch:${repo.root}:${kind}:${r.item.name}`,
            repo,
            branch: r.item,
            group: kind,
            label: r.label,
            depth: r.depth,
            matches: r.matches,
            favorite: isFavoriteBranch(r.item, repoFavorites),
          },
    );
  };
  const commonRows = (list: readonly CommonBranchMatch[], kind: "local" | "remote"): RepoRow[] => {
    const items = list.flatMap((b): PrefixItem<CommonBranchMatch>[] => {
      const m = match(b.name);
      return m === false ? [] : [{ item: b, name: b.name, matches: m, pinned: b.current || b.favorite }];
    });
    return prefixTreeRows(items, {
      keyPrefix: `common:folder:${kind}:`,
      depth: 1,
      grouped: groupByPrefix,
      isOpen: (k, path, inner) =>
        open(
          k,
          defaultFolderOpen(
            kind,
            path,
            inner.some((i) => i.item.current),
          ),
        ),
    }).map((r): RepoRow =>
      r.type === "folder"
        ? folder(r)
        : {
            type: "common",
            key: `common:${r.item.name}`,
            branch: r.item,
            label: r.label,
            depth: r.depth,
            matches: r.matches,
          },
    );
  };

  const groups: RepoRow[] = [];
  // Branches common to all repositories are Git's: a working copy's lines take no part.
  const gitRepos = repos.filter((r) => r.git !== false);
  if (sync && widgetShowsRepo(gitRepos))
    groups.push({
      type: "notice",
      key: "notice:diverged",
      label: tx("Branches have diverged"),
      detail: tx("Check out the same branch in all repositories to operate on them together."),
    });
  let shown = new Set<string>();
  const currentRepo = repos.find((r) => r.root === current) ?? repos[0];
  if (sync) {
    const loaded = gitRepos.every((r) => branches[r.root]);
    const lists = gitRepos.map((r) => branches[r.root] ?? []);
    const common = loaded
      ? commonBranches(
          lists,
          favoritesInAny(
            lists.flat(),
            gitRepos.map((r) => favorites(r.root)),
          ),
        )
      : { local: [], remote: [] };
    shown = new Set([...common.local, ...common.remote].map((b) => `${b.remote}:${b.name}`));
    group(groups, "common:local", tx("Common Local Branches"), commonRows(common.local, "local"), true);
    group(groups, "common:remote", tx("Common Remote Branches"), commonRows(common.remote, "remote"), false);
  } else if (currentRepo) {
    const list = branches[currentRepo.root] ?? [];
    const currentFavorites = favorites(currentRepo.root);
    const local = sortLocal(list, currentFavorites);
    const recentList = q || !showRecent ? [] : recentLocal(local, recent);
    const name = currentRepo.name;
    const recentRows = branchRows(currentRepo, recentList, "recent", 1, false);
    group(groups, "repo:recent", tx`Recent Branches in ${name}`, recentRows, true);
    group(
      groups,
      "repo:local",
      tx`Local Branches in ${name}`,
      branchRows(currentRepo, local, "local", 1),
      !recentRows.length,
    );
    group(
      groups,
      "repo:remote",
      tx`Remote Branches in ${name}`,
      branchRows(currentRepo, sortRemote(list, currentFavorites), "remote", 1),
      false,
    );
    if (showTags) {
      const tagRows = sortTags(tags).flatMap((t): RepoRow[] => {
        const m = match(t);
        return m === false
          ? []
          : [{ type: "tag", key: `tag:${currentRepo.root}:${t}`, repo: currentRepo, tag: t, depth: 1, matches: m }];
      });
      group(groups, "repo:tags", tx`Tags in ${name}`, tagRows, false);
    }
  }
  blocks.push(groups);

  if (q) {
    for (const repo of repos) {
      if (!sync && repo === currentRepo) continue;
      const list = branches[repo.root] ?? [];
      const own = (l: Branch[]) => l.filter((b) => !shown.has(`${b.remote}:${b.name}`));
      const rows = [
        ...branchRows(repo, own(sortLocal(list, favorites(repo.root))), "local", 0, false),
        ...branchRows(repo, own(sortRemote(list, favorites(repo.root))), "remote", 0, false),
      ];
      if (rows.length) blocks.push([{ type: "section", key: `section:${repo.root}`, label: repo.name }, ...rows]);
    }
  }

  const rows: RepoRow[] = [];
  for (const block of blocks) {
    if (!block.length) continue;
    if (rows.length && block[0]!.type !== "section")
      rows.push({ type: "section", key: `separator:${rows.length}`, label: "" });
    rows.push(...block);
  }
  return rows;
}

/** `preferredMatch` for the branches popup of several repositories: actions, repositories, common branches, then one repository's. */
export function preferredRepoRow(rows: readonly RepoRow[], query: string): number {
  return preferredMatch(rows, query, (r) => {
    switch (r.type) {
      case "action":
        return { rank: 0, name: popupActionLabel(r.action) };
      case "repo":
        return { rank: 1, name: r.repo.name };
      case "common":
        return { rank: r.branch.remote ? 3 : 2, name: r.branch.name };
      case "branch":
        return { rank: r.group === "remote" ? 5 : 4, name: r.branch.name };
      case "tag":
        return { rank: 6, name: r.tag };
      default:
        return null;
    }
  });
}
