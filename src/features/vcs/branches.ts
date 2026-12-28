/** Branch protection and the Branches popup model. */
import type { Branch } from "@/bindings";
import { getAction, isActionVisible } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { workflowSettings } from "@/platform/workflowSettings";
import { wordMatch } from "@/ui/match";
import { isFavoriteBranch, sortTags, type BranchTreeNode } from "./log/branchTree";
export {
  favoritesInAny,
  isFavoriteBranch,
  shortRemoteName,
  sortTags,
  buildBranchTree,
  buildRepositoryBranchTree,
  buildMergedBranchTree,
  type BranchTreeNode,
} from "./log/branchTree";

export function isProtectedBranch(branch: string, patterns = workflowSettings().vcs.git.protectedBranches): boolean {
  return patterns
    .split(/[;,\s]+/)
    .filter(Boolean)
    .some((p) =>
      new RegExp(
        `^${p
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".")}$`,
      ).test(branch),
    );
}

export function isProtectedRemoteBranch(branch: Pick<Branch, "name" | "remote">): boolean {
  return branch.remote && isProtectedBranch(branch.name.slice(branch.name.indexOf("/") + 1));
}

export interface PopupAction {
  id: string;
  label: string;
  icon?: string;
  verbatim?: boolean;
  disabled?: boolean;
  /** Action argument passed to `executeAction`. */
  arg?: unknown;
  /** A separator goes between actions of different groups (Update / Commit / Push | New Branch / Checkout…). */
  group?: string;
  /** A toggle: shown with a check mark when on. */
  checked?: boolean;
}

export const popupActionLabel = (action: PopupAction): string => (action.verbatim ? action.label : tx(action.label));

export type BranchGroup = "recent" | "local" | "remote";

export type BranchRow =
  /** Section header; an empty label draws a separator. */
  | { type: "section"; key: string; label: string }
  | { type: "action"; key: string; action: PopupAction; matches: number[] | null }
  /** Collapsible node: Recent / Local / Remote / Tags (depth 0) or a prefix folder (`feat`). */
  | { type: "group"; key: string; label: string; expanded: boolean; depth: number }
  | {
      type: "branch";
      key: string;
      branch: Branch;
      group: BranchGroup;
      /** Shown name: the last segment inside a prefix folder. */
      label: string;
      depth: number;
      matches: number[] | null;
      favorite: boolean;
    }
  | { type: "tag"; key: string; tag: string; depth: number; matches: number[] | null };

/** Branches popup options (the popup's gear menu). */
export interface BranchTreeOptions {
  /** Groups and folders the user expanded (true) or collapsed (false); the others use their defaults. */
  expanded?: ReadonlyMap<string, boolean>;
  /** `feat/x` under a `feat` folder; remote branches under their remote. */
  groupByPrefix?: boolean;
  showRecent?: boolean;
  showTags?: boolean;
}

/** The entries of `all` under `prefix` (without it); unprefixed entries when `prefix` is empty. */
export function scopedExpansion(all: ReadonlyMap<string, boolean>, prefix: string): ReadonlyMap<string, boolean> {
  const out = new Map<string, boolean>();
  for (const [key, open] of all) {
    const scoped = key.indexOf("\u0000");
    if (prefix ? key.startsWith(prefix) : scoped < 0) out.set(key.slice(prefix.length), open);
  }
  return out;
}

/** Copy of `expanded` with `key` set to `open`. */
export function withExpanded(expanded: ReadonlyMap<string, boolean>, key: string, open: boolean): Map<string, boolean> {
  return new Map(expanded).set(key, open);
}

export interface PrefixItem<T> {
  item: T;
  /** Full name, split into folders at `/`. */
  name: string;
  /** Highlighted characters of `name`. */
  matches: number[] | null;
  /** Listed before the folders of its level (current branch, favorites). */
  pinned: boolean;
}

/** A row of a prefix tree: a folder, or an item shown by the rest of its name. */
export type PrefixRow<T> =
  | { type: "folder"; key: string; label: string; depth: number; expanded: boolean }
  | { type: "leaf"; item: T; label: string; depth: number; matches: number[] | null };

/**
 * Rows of `items` grouped by name prefix (`feat/x` → feat › x), as in IDEA's Branches popup:
 * at each level pinned items, then folders by name, then the other items in their order.
 * `isOpen(key, path, items)` decides whether the folder `key` (prefix `path`) shows its items.
 * Ungrouped: the items as they are, by full name.
 */
export function prefixTreeRows<T>(
  items: readonly PrefixItem<T>[],
  opts: {
    keyPrefix: string;
    depth: number;
    grouped: boolean;
    isOpen: (key: string, path: string, items: readonly PrefixItem<T>[]) => boolean;
  },
): PrefixRow<T>[] {
  if (!opts.grouped)
    return items.map((i) => ({ type: "leaf", item: i.item, label: i.name, depth: opts.depth, matches: i.matches }));
  interface Entry {
    it: PrefixItem<T>;
    rest: string;
    offset: number;
  }
  const level = (list: readonly Entry[], path: string, depth: number): PrefixRow<T>[] => {
    const folders = new Map<string, Entry[]>();
    const leaves: Entry[] = [];
    for (const e of list) {
      const i = e.rest.indexOf("/");
      if (i > 0 && i < e.rest.length - 1) {
        const seg = e.rest.slice(0, i);
        const inner = folders.get(seg) ?? [];
        folders.set(seg, inner);
        inner.push({ it: e.it, rest: e.rest.slice(i + 1), offset: e.offset + i + 1 });
      } else leaves.push(e);
    }
    const leaf = (e: Entry): PrefixRow<T> => ({
      type: "leaf",
      item: e.it.item,
      label: e.rest,
      depth,
      // Highlights are of the full name: shift them onto the shown part.
      matches: e.it.matches && e.it.matches.map((m) => m - e.offset).filter((m) => m >= 0),
    });
    const out = leaves.filter((e) => e.it.pinned).map(leaf);
    for (const [seg, inner] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
      const folderPath = `${path}${seg}`;
      const key = `${opts.keyPrefix}${folderPath}`;
      const expanded = opts.isOpen(
        key,
        folderPath,
        inner.map((e) => e.it),
      );
      out.push({ type: "folder", key, label: seg, depth, expanded });
      if (expanded) out.push(...level(inner, `${folderPath}/`, depth + 1));
    }
    out.push(...leaves.filter((e) => !e.it.pinned).map(leaf));
    return out;
  };
  return level(
    items.map((it) => ({ it, rest: it.name, offset: 0 })),
    "",
    opts.depth,
  );
}

/** Default expansion of a prefix folder: in Recent, a remote (`origin`), or holding the current branch. */
export function defaultFolderOpen(group: BranchGroup, path: string, hasCurrent: boolean): boolean {
  return group === "recent" || (group === "remote" && !path.includes("/")) || hasCurrent;
}

type ActionRow = Extract<BranchRow, { type: "section" | "action" }>;

/** Action rows; with `separators`, a separator between actions of different groups. */
export function actionRows(
  actions: readonly PopupAction[],
  match: (text: string) => number[] | null | false,
  separators: boolean,
): ActionRow[] {
  const rows: ActionRow[] = [];
  let last: string | undefined;
  for (const a of actions) {
    // An action the root's version control system does not have (Push for Subversion).
    const registered = getAction(a.id);
    if (registered && !isActionVisible(registered, undefined, a.arg)) continue;
    const m = match(popupActionLabel(a));
    if (m === false) continue;
    if (separators && rows.length && a.group !== last)
      rows.push({ type: "section", key: `separator:action:${a.id}`, label: "" });
    last = a.group;
    rows.push({ type: "action", key: `action:${a.id}`, action: a, matches: m });
  }
  return rows;
}

/** Current branch first, then favorites, then the rest; by name within each. */
function byRank(favorites: readonly string[] | null) {
  const rank = (b: Branch) => (b.current ? 0 : isFavoriteBranch(b, favorites) ? 1 : 2);
  return (a: Branch, b: Branch) => rank(a) - rank(b) || a.name.localeCompare(b.name);
}

export function sortLocal(branches: readonly Branch[], favorites: readonly string[] | null = null): Branch[] {
  return branches.filter((b) => !b.remote).sort(byRank(favorites));
}

export function sortRemote(branches: readonly Branch[], favorites: readonly string[] | null = null): Branch[] {
  return branches.filter((b) => b.remote && !b.name.endsWith("/HEAD")).sort(byRank(favorites));
}

/**
 * The folders of local branch names, shallowest first (`feat/ui/login` contributes `feat/` and
 * `feat/ui/`): what the New Branch dialog suggests while typing. Remote branches are left out.
 */
export function branchNamePrefixes(branches: readonly Branch[]): string[] {
  const prefixes = new Map<string, number>();
  for (const branch of branches) {
    if (branch.remote) continue;
    const name = branch.name;
    let depth = 1;
    for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", slash + 1)) {
      prefixes.set(name.slice(0, slash + 1), depth++);
    }
  }
  return [...prefixes.keys()].sort((a, b) => prefixes.get(a)! - prefixes.get(b)! || a.localeCompare(b));
}

export const MAX_RECENT = 5;

/**
 * Recently checked-out local branches, newest first, led by the current branch (the last one
 * checked out), as IntelliJ IDEA's Recent group is; none while no other branch was checked out.
 */
export function recentLocal(local: readonly Branch[], recent: readonly string[]): Branch[] {
  const byName = new Map(local.map((b) => [b.name, b]));
  const others = recent.map((n) => byName.get(n)).filter((b): b is Branch => !!b && !b.current);
  if (!others.length) return [];
  const current = local.find((b) => b.current);
  return [...(current ? [current] : []), ...others].slice(0, MAX_RECENT);
}

/**
 * How well `name` matches `query`: at the start of its last segment, at a word start, matching the
 * segment to its end, then nearer the segment's start.
 */
function matchDegree(name: string, query: string): number {
  const match = wordMatch(name, query);
  const at = match?.[0];
  if (at === undefined) return -Infinity;
  const segment = name.lastIndexOf("/") + 1;
  const wordStart = at === 0 || /[\s_\-./\\:]/.test(name[at - 1]!);
  const toEnd = match!.at(-1) === name.length - 1;
  return (at === segment ? 4 : 0) + (wordStart ? 2 : 0) + (toEnd ? 1 : 0) - Math.abs(at - segment) / (name.length + 1);
}

/**
 * The row to select while filtering, as IDEA's branches popup does: the best match of the
 * lowest-ranked kind that has one (matching actions, then local branches, remote ones, tags).
 * -1 without a query or a candidate.
 */
export function preferredMatch<R>(
  rows: readonly R[],
  query: string,
  candidate: (row: R) => { rank: number; name: string } | null,
): number {
  const q = query.trim();
  if (!q) return -1;
  let best = -1;
  let bestRank = Infinity;
  let bestDegree = -Infinity;
  rows.forEach((row, i) => {
    const c = candidate(row);
    if (!c || c.rank > bestRank) return;
    const degree = matchDegree(c.name, q);
    if (c.rank < bestRank || degree > bestDegree) {
      best = i;
      bestRank = c.rank;
      bestDegree = degree;
    }
  });
  return best;
}

const GROUP_RANK: Record<BranchGroup, number> = { recent: 1, local: 2, remote: 3 };

/** `preferredMatch` for the branches popup of one repository. */
export function preferredBranchRow(rows: readonly BranchRow[], query: string): number {
  return preferredMatch(rows, query, (r) =>
    r.type === "action"
      ? { rank: 0, name: popupActionLabel(r.action) }
      : r.type === "branch"
        ? { rank: GROUP_RANK[r.group], name: r.branch.name }
        : r.type === "tag"
          ? { rank: 4, name: r.tag }
          : null,
  );
}

/**
 * Rows for the Branches popup: actions (separated by group), then the collapsible
 * Recent (recently checked-out local branches, the current one first), Local,
 * Remote and Tags groups. Recent is open by default, Local only without Recent,
 * Remote and Tags closed; `options.expanded` holds the user's choices. Names are
 * grouped by prefix into folders unless `groupByPrefix` is off. With a query:
 * matching actions, branches and tags with every group open; the Recent group is
 * dropped so each branch appears once. Favorites (★) come right after the current branch.
 */
export function buildBranchRows(
  branches: readonly Branch[],
  recent: readonly string[],
  query: string,
  actions: readonly PopupAction[],
  favorites: readonly string[] | null = null,
  tags: readonly string[] = [],
  options: BranchTreeOptions = {},
): BranchRow[] {
  const { expanded = new Map<string, boolean>(), groupByPrefix = true, showRecent = true, showTags = true } = options;
  const q = query.trim();
  const match = (text: string): number[] | null | false => {
    if (!q) return null;
    return wordMatch(text, q) ?? false;
  };
  const open = (key: string, byDefault: boolean) => !!q || (expanded.get(key) ?? byDefault);
  const rows: BranchRow[] = actionRows(actions, match, !q);

  const tree: BranchRow[] = [];
  const pushGroup = (group: BranchGroup, label: string, list: readonly Branch[], byDefault: boolean) => {
    const items = list.flatMap((b): PrefixItem<Branch>[] => {
      const m = match(b.name);
      return m === false
        ? []
        : [{ item: b, name: b.name, matches: m, pinned: b.current || isFavoriteBranch(b, favorites) }];
    });
    if (!items.length) return;
    const key = `group:${group}`;
    const expandedNow = open(key, byDefault);
    tree.push({ type: "group", key, label, expanded: expandedNow, depth: 0 });
    if (!expandedNow) return;
    const children = prefixTreeRows(items, {
      keyPrefix: `folder:${group}:`,
      depth: 1,
      // Recent is a few full names; folders would hide the current branch that leads it.
      grouped: groupByPrefix && group !== "recent",
      isOpen: (k, path, inner) =>
        open(
          k,
          defaultFolderOpen(
            group,
            path,
            inner.some((i) => i.item.current),
          ),
        ),
    });
    for (const r of children)
      tree.push(
        r.type === "folder"
          ? { type: "group", key: r.key, label: r.label, expanded: r.expanded, depth: r.depth }
          : {
              type: "branch",
              key: `${group}:${r.item.name}`,
              branch: r.item,
              group,
              label: r.label,
              depth: r.depth,
              matches: r.matches,
              favorite: isFavoriteBranch(r.item, favorites),
            },
      );
  };

  const local = sortLocal(branches, favorites);
  const rec = q || !showRecent ? [] : recentLocal(local, recent);
  pushGroup("recent", "Recent", rec, true);
  pushGroup("local", "Local", local, !rec.length);
  pushGroup("remote", "Remote", sortRemote(branches, favorites), false);
  if (showTags) {
    const tagRows = sortTags(tags).flatMap((t): BranchRow[] => {
      const m = match(t);
      return m === false ? [] : [{ type: "tag", key: `tag:${t}`, tag: t, depth: 1, matches: m }];
    });
    if (tagRows.length) {
      const expandedNow = open("group:tags", false);
      tree.push({ type: "group", key: "group:tags", label: "Tags", expanded: expandedNow, depth: 0 });
      if (expandedNow) tree.push(...tagRows);
    }
  }
  if (tree.length && rows.length) rows.push({ type: "section", key: "separator:tree", label: "" });
  rows.push(...tree);
  return rows;
}

/** Moves `name` to the front of a recent-branches list. */
export function pushRecent(list: readonly string[], name: string, max = 20): string[] {
  return [name, ...list.filter((n) => n !== name)].slice(0, max);
}

/**
 * The Log's Branches pane for a Subversion root: its lines of development as they are in the
 * repository, `trunk` first, then the `branches` and `tags` folders. There is no HEAD, no
 * Local or Remote group: a working copy is on one line, which the pane marks current.
 */
export function buildLineTree(lines: readonly Branch[], favorites: readonly string[] | null): BranchTreeNode[] {
  const leaf = (b: Branch, label: string): BranchTreeNode => ({
    key: `b:${b.name}`,
    label,
    kind: "branch",
    ref: b.name,
    branch: b,
    favorite: isFavoriteBranch(b, favorites),
  });
  const folder = (name: string): BranchTreeNode[] => {
    const inside = lines
      .filter((b) => b.name.startsWith(`${name}/`))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (!inside.length) return [];
    const children = inside.map((b) => leaf(b, b.name.slice(name.length + 1)));
    return [{ key: `f:${name}`, label: name, kind: "folder", ref: null, children }];
  };
  const top = lines.filter((b) => !b.name.startsWith("branches/") && !b.name.startsWith("tags/"));
  return [...top.map((b) => leaf(b, b.name)), ...folder("branches"), ...folder("tags")];
}

// git's rules for a short ref name, in the order `git rev-parse` tries them after a full ref name
// (its `%s` rule, which also reads files such as HEAD).
const REF_RULES: readonly [string, string][] = [
  ["refs/", ""],
  ["refs/tags/", ""],
  ["refs/heads/", ""],
  ["refs/remotes/", ""],
  ["refs/remotes/", "/HEAD"],
];

/** The full ref the short name `name` resolves to among `refs` (full names), as `git rev-parse` does. */
export function resolveRefName(name: string, refs: { has(name: string): boolean }): string | undefined {
  if (name.startsWith("refs/") && refs.has(name)) return name;
  for (const [prefix, suffix] of REF_RULES) if (refs.has(prefix + name + suffix)) return prefix + name + suffix;
  return undefined;
}

/**
 * git's shortest name for the full ref `full` that no other ref of `refs` takes
 * (`git rev-parse --abbrev-ref=strict`): `main`, or `tags/release` beside a branch `release`.
 */
export function shortRefName(full: string, refs: { has(name: string): boolean }): string {
  for (let i = REF_RULES.length - 1; i >= 0; i--) {
    const [prefix, suffix] = REF_RULES[i]!;
    if (!full.startsWith(prefix) || !full.endsWith(suffix) || full.length <= prefix.length + suffix.length) continue;
    const short = full.slice(prefix.length, full.length - suffix.length);
    // A short name that is itself a full ref (a tag `refs/heads/x`) resolves to that ref first.
    if (!refs.has(short) && REF_RULES.every(([p, s], j) => j === i || !refs.has(p + short + s))) return short;
  }
  return full;
}

/** A Subversion line that is a tag (`tags/…`): shown with the tag icon. */
export function isTagLine(name: string | null | undefined): boolean {
  return !!name?.startsWith("tags/");
}

/** Local Git branches show their upstream. Shared refs list one line per repository. */
export function branchRefTooltip(n: BranchTreeNode, nameOf: (root: string) => string): string | undefined {
  const local = n.branch?.remote ? undefined : n.branch;
  if (!n.repos || n.repos.length < 2) {
    return local ? (local.upstream ?? tx("No tracking branch")) : undefined;
  }
  return n.repos
    .map((root) => {
      const name = nameOf(root);
      if (!local) return name;
      const upstream = n.branchesByRoot?.get(root)?.upstream;
      return `${name}: ${n.ref} ${upstream ? `→ ${upstream}` : tx("(no tracking branch)")}`;
    })
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
}

/** Keys of the nodes on the way to branch `name` (to reveal it). */
export function branchFolderKeys(nodes: readonly BranchTreeNode[], name: string): string[] {
  const walk = (list: readonly BranchTreeNode[]): string[] | null => {
    for (const n of list) {
      if (n.kind === "branch" && n.ref === name) return [];
      const inner = n.children ? walk(n.children) : null;
      if (inner) return [n.key, ...inner];
    }
    return null;
  };
  return walk(nodes) ?? [];
}

/** Branches pane search: keeps branches and tags whose full name contains `query` (case-insensitive) and their folders. */
export function filterBranchTree(nodes: readonly BranchTreeNode[], query: string): BranchTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...nodes];
  return nodes.flatMap((n): BranchTreeNode[] => {
    if (n.kind === "head") return [];
    if (n.kind === "branch" || n.kind === "tag") return n.ref?.toLowerCase().includes(q) ? [n] : [];
    const children = filterBranchTree(n.children ?? [], q);
    return children.length ? [{ ...n, children }] : [];
  });
}

/** Keys of every expandable node. */
export function branchGroupKeys(nodes: readonly BranchTreeNode[]): string[] {
  return nodes.flatMap((n) => (n.children ? [n.key, ...branchGroupKeys(n.children)] : []));
}
