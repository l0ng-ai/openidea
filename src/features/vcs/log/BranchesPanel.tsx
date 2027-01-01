import clsx from "clsx";
import type { Branch } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { hasPrimaryModifier } from "@/platform/keymap";
import { IconButton, SearchField, T, Tree, copyText, showContextMenu, type MenuItem } from "@/ui";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  branchFolderKeys,
  branchGroupKeys,
  buildLineTree,
  filterBranchTree,
  favoritesInAny,
  isFavoriteBranch,
  isTagLine,
  branchRefTooltip,
  resolveRefName,
  shortRefName,
  type BranchTreeNode,
} from "../branches";
import { branchMenu, inRepo, mergedBranchMenu, showTagContextMenu } from "../branchMenu";
import { canDeleteBranch, useFavoriteBranchesOf } from "../branchOps";
import { BranchSync } from "../BranchSync";
import { summarizeBranchSync, type BranchSyncSummary } from "../branchSyncState";
import { FetchButton } from "../FetchButton";
import styles from "../GitLog.module.css";
import { useLogTree } from "./useLogTree";
import { invalidateLogRefs } from "../logRefresh";
import { LogIdContext } from "../logContext";
import { useLogOptions } from "../logOptions";
import { canUpdateBranch, useBranchesPane, type BranchTarget } from "../logPaneActions";
import { reloadLog, scopedLogRepositories, setLogBranches, setLogFilters, useGitLog } from "../logStore";
import { branchesByRepo } from "../multiRoot";
import { branchRepositoryRoots, commonBranches, repoColorOf } from "../repoBranches";
import { currentRepo, loadBranches, repoName, sameBranches, tagLines, useVcs, useVcsKind, vcsKindOf } from "../store";
import { useBranchWorktrees } from "../worktrees";
import { RepoSwatch } from "../RepoColor";
import { useLogRepositories, useReadOnlyLog } from "./logHooks";

// --- branches ---------------------------------------------------------------

/**
 * `total`: the repositories shown; a ref missing from some of them names those that have it,
 * last, so a narrow pane cuts that list off before the branch name or its markers.
 */
function branchDetail(n: BranchTreeNode, total: number, sync: BranchSyncSummary | undefined): ReactNode {
  const repos =
    n.repos && n.repos.length < total ? (
      <span className={styles.branchRepos}>({n.repos.map(repoName).join(", ")})</span>
    ) : null;
  const markers =
    n.branch?.current || (sync && (sync.ahead > 0 || sync.behind > 0 || sync.unfetched)) ? (
      <span className={styles.branchDetail}>
        {n.branch?.current && <span>{tx("current")}</span>}
        {sync && <BranchSync {...sync} />}
      </span>
    ) : null;
  if (!repos && !markers) return undefined;
  return (
    <>
      {markers}
      {repos}
    </>
  );
}

const EMPTY_BRANCHES: Branch[] = [];
const EMPTY_TAGS: string[] = [];

const GROUP_KEY = "openidea.vcs.branchesPane.groupByRepository";
const DIR_GROUP_KEY = "openidea.vcs.branchesPane.groupByDirectory";
const COLLAPSED_KEY_PREFIX = "openidea.vcs.branchesPane.collapsed:";

/** A merged ref acts in each repository that has it, with that repository's own branch. */
function expand(n: BranchTreeNode, scopedRepo?: string): BranchTarget[] {
  if (!n.repos) return [{ ref: n.ref!, branch: n.branch, repo: n.repo ?? scopedRepo }];
  return n.repos.map((repo) => ({ ref: n.ref!, repo, branch: n.branchesByRoot?.get(repo) }));
}

function loadGrouped(): boolean {
  try {
    return localStorage.getItem(GROUP_KEY) === "true";
  } catch {
    return false;
  }
}

function loadGroupByDirectory(): boolean {
  try {
    return localStorage.getItem(DIR_GROUP_KEY) !== "false";
  } catch {
    return true;
  }
}

function collapsedStorageKey(root: string | null): string {
  return `${COLLAPSED_KEY_PREFIX}${root ?? ""}`;
}

function loadCollapsedKeys(root: string | null): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(collapsedStorageKey(root)) ?? "null");
    return Array.isArray(raw) ? new Set(raw.filter((k): k is string => typeof k === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveCollapsedKeys(root: string | null, keys: ReadonlySet<string>) {
  try {
    if (keys.size) localStorage.setItem(collapsedStorageKey(root), JSON.stringify([...keys]));
    else localStorage.removeItem(collapsedStorageKey(root));
  } catch {
    // Collapse state is a view preference.
  }
}

/** The branch the repositories `roots` are all on, else null. */
function sharedHead(roots: readonly string[]): string | null {
  const heads = useVcs.getState().heads;
  const first = heads[roots[0]!]?.head ?? null;
  return first && roots.every((r) => heads[r]?.head === first) ? first : null;
}

function mergeBranchLists(old: Record<string, Branch[]>, incoming: Record<string, Branch[]>): Record<string, Branch[]> {
  let next = old;
  for (const [repo, branches] of Object.entries(incoming)) {
    if (sameBranches(old[repo], branches)) continue;
    if (next === old) next = { ...old };
    next[repo] = branches;
  }
  return next;
}

export function BranchesPanel() {
  const scope = useContext(LogIdContext);
  const branchClickFilters = useLogOptions((s) => s.branchClickFilters);
  const shown = useGitLog((s) => s.shownLog);
  const active = !scope || scope === shown;
  const logGeneration = useGitLog((s) => s.generation);
  const selectedBranches = useVcs((s) => s.branches);
  const observations = useVcs((s) => s.unfetched);
  const logRepositories = useLogRepositories();
  const branchRoots = useVcs((s) => s.branchRoots);
  const projectRoots = useVcs((s) => s.roots);
  const availableRepositories = useMemo(
    () => branchRepositoryRoots(logRepositories, branchRoots),
    [logRepositories, branchRoots],
  );
  const filters = useGitLog((s) => s.filters);
  const { path, paths, repositories: repositoryFilter } = filters;
  const repositories = useMemo(
    () =>
      branchRepositoryRoots(
        scopedLogRepositories(logRepositories, { path, paths, repositories: repositoryFilter }, logRepositories),
        branchRoots,
      ),
    [logRepositories, path, paths, repositoryFilter, branchRoots],
  );
  const readOnly = useReadOnlyLog();
  const worktreeFor = useBranchWorktrees(active && !readOnly);
  const refsVersion = useVcs((s) => s.refsVersion);
  const statusLoaded = useVcs((s) => s.statusLoaded);
  const storeLoading = useVcs((s) => s.loading);
  const serverRefsKeys = useVcs((s) => s.serverRefsKeys);
  const repoRefsVersion = useVcs((s) => s.repoRefsVersion);
  const repoHasTags = useVcs((s) => s.repoHasTags);
  const [allBranches, setAllBranches] = useState<Record<string, Branch[]>>({});
  const [allTags, setAllTags] = useState<Record<string, string[]>>({});
  const [grouped, setGrouped] = useState(loadGrouped);
  const toggleGrouped = () => {
    setGrouped(!grouped);
    try {
      localStorage.setItem(GROUP_KEY, String(!grouped));
    } catch {
      // The grouping is a view preference.
    }
  };
  const [groupByDirectory, setGroupByDirectory] = useState(loadGroupByDirectory);
  const toggleGroupByDirectory = () => {
    const next = !groupByDirectory;
    setGroupByDirectory(next);
    try {
      localStorage.setItem(DIR_GROUP_KEY, String(next));
    } catch {
      // The grouping is a view preference.
    }
  };
  const currentRepository = currentRepo();
  const scopedRepo =
    repositories.length === 1 && (logRepositories.length > 1 || repositories[0] !== currentRepository)
      ? repositories[0]
      : undefined;
  const listedRepo = repositories.length === 1 && repositories[0] !== currentRepository ? repositories[0] : undefined;
  const branches = useMemo(
    () => (listedRepo ? (allBranches[listedRepo] ?? []) : selectedBranches),
    [listedRepo, allBranches, selectedBranches],
  );
  const root = useVcs((s) => s.root);
  const unavailableRoots = useVcs((s) => s.unavailableRoots);
  const allUnavailable = !availableRepositories.length && unavailableRoots.length > 0;
  const branchesLoaded = useVcs((s) => s.branchesLoaded);
  const remoteBusy = useVcs((s) => s.remoteBusy);
  const current = useVcs((s) => s.branch?.head ?? null);
  const favoritesOf = useFavoriteBranchesOf();
  const { branches: filterBranches, branchTargets } = filters;
  const [query, setQuery] = useState("");

  const kinds = useVcs((s) => s.kinds);
  // Tags are Git's (a working copy's tags/ folder is one of its lines); its lines are read from the
  // server (`svn list`), not on every refresh that moves Git's refs.
  const isGit = useCallback((repo: string | null) => (repo ? (kinds[repo] ?? "git") : "git") === "git", [kinds]);
  const queriedRepositories = useMemo(() => {
    if (!availableRepositories.length && !repositories.length && !allUnavailable && currentRepository)
      return [currentRepository];
    return [...new Set([...availableRepositories, ...repositories])];
  }, [availableRepositories, repositories, allUnavailable, currentRepository]);
  const queriedGit = useMemo(() => queriedRepositories.filter(isGit), [queriedRepositories, isGit]);
  const queriedOther = useMemo(() => queriedRepositories.filter((repo) => !isGit(repo)), [queriedRepositories, isGit]);
  // External read-only logs poll for moved refs instead of receiving the project's watcher events.
  const externalGeneration = readOnly ? logGeneration : 0;
  // Re-query only when a listed Git repository's server refs token advances (or on fallback refsVersion).
  const gitRefsToken = useMemo(
    () =>
      queriedGit
        .map((r) => {
          const serverKey = serverRefsKeys[r];
          return serverKey !== undefined ? `${r}:${serverKey}#${repoRefsVersion[r] ?? 0}` : `${r}:v${refsVersion}`;
        })
        .join("\n"),
    [queriedGit, serverRefsKeys, repoRefsVersion, refsVersion],
  );
  useEffect(() => {
    let live = true;
    void branchesByRepo(queriedGit)
      .then((value) => {
        if (live) setAllBranches((old) => mergeBranchLists(old, value));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [root, queriedGit, gitRefsToken, externalGeneration]);
  useEffect(() => {
    let live = true;
    if (!queriedOther.length) return;
    void branchesByRepo(queriedOther)
      .then((value) => live && setAllBranches((all) => mergeBranchLists(all, value)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [queriedOther, logGeneration]);
  const merged = repositories.length > 1 && !grouped;
  // A Subversion root lists its lines of development (trunk, branches, tags), not Git's groups.
  const lines = useVcsKind(listedRepo ?? scopedRepo ?? currentRepository) === "subversion" && repositories.length < 2;
  const singleBranches = repositories.length <= 1 ? branches : EMPTY_BRANCHES;
  const treeInput = useMemo(() => {
    const repo = repositories[0] ?? currentRepository ?? root ?? "";
    const list =
      repositories.length <= 1
        ? [
            {
              root: repo,
              name: repoName(repo),
              branches: singleBranches,
              favorites: favoritesOf(listedRepo),
              tags:
                (listedRepo ? allBranches[listedRepo] : branchesLoaded) && repoHasTags[repo] !== false
                  ? (allTags[repo] ?? EMPTY_TAGS)
                  : EMPTY_TAGS,
              hasTags: (listedRepo ? !!allBranches[listedRepo] : branchesLoaded) && repoHasTags[repo] === true,
            },
          ]
        : repositories.map((repo) => ({
            root: repo,
            name: repoName(branchRoots[repo] ?? repo),
            branches: allBranches[repo] ?? EMPTY_BRANCHES,
            favorites: favoritesOf(repo),
            tags: allBranches[repo] && repoHasTags[repo] !== false ? (allTags[repo] ?? EMPTY_TAGS) : EMPTY_TAGS,
            hasTags: !!allBranches[repo] && repoHasTags[repo] === true,
          }));
    return {
      repositories: lines || allUnavailable || (!repositories.length && availableRepositories.length) ? [] : list,
      grouped,
      groupByDirectory,
      current: currentRepository,
    };
  }, [
    root,
    currentRepository,
    lines,
    allUnavailable,
    availableRepositories,
    repositories,
    branchRoots,
    allBranches,
    allTags,
    repoHasTags,
    singleBranches,
    favoritesOf,
    listedRepo,
    branchesLoaded,
    grouped,
    groupByDirectory,
  ]);
  const gitTree = useLogTree(treeInput);
  const allRoots = useMemo(
    () => (lines && !allUnavailable ? buildLineTree(branches, favoritesOf(listedRepo)) : gitTree),
    [lines, allUnavailable, branches, favoritesOf, listedRepo, gitTree],
  );
  const roots = useMemo(() => filterBranchTree(allRoots, query), [allRoots, query]);
  // A new search shows every match expanded; within that search the user can still collapse and
  // expand (IDEA), and clearing it brings back the expansion from before the search.
  const allMatches = useMemo(() => (query.trim() ? new Set(branchGroupKeys(roots)) : undefined), [roots, query]);
  const [searchKeys, setSearchKeys] = useState<ReadonlySet<string>>();
  const searchExpanded = allMatches && (searchKeys ?? allMatches);
  const search = (next: string) => {
    setQuery(next);
    setSearchKeys(undefined);
  };
  const defaultExpanded = useMemo(
    () => [
      ...branchGroupKeys(allRoots).filter((k) => k !== "g:tags" && !k.startsWith("g:tags:")),
      "g:local",
      "g:remote",
      "f:branches",
      "f:tags",
      ...roots.flatMap((r) => r.children?.filter((c) => c.kind === "remote").map((c) => c.key) ?? []),
      ...(current ? branchFolderKeys(roots, current) : []),
    ],
    [allRoots, roots, current],
  );
  const expandable = useMemo(() => {
    const keys: string[] = [];
    const parents = new Map<string, string>();
    const walk = (nodes: readonly BranchTreeNode[], parent?: string) => {
      for (const n of nodes) {
        if (parent) parents.set(n.key, parent);
        if (n.children) {
          keys.push(n.key);
          walk(n.children, n.key);
        }
      }
    };
    walk(roots);
    return { keys, parents };
  }, [roots]);
  // Expand All / Collapse All and row toggles persist which groups the user collapsed, so
  // reopening the Git tool window or refreshing refs keeps those groups collapsed (#10138).
  const initialExpanded = () => {
    const collapsed = loadCollapsedKeys(root);
    return new Set(defaultExpanded.filter((k) => !collapsed.has(k)));
  };
  const treeId = JSON.stringify([root, branchesLoaded, grouped, groupByDirectory, repositories]);
  const [shownTree, setShownTree] = useState(treeId);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(initialExpanded);
  if (shownTree !== treeId) {
    setShownTree(treeId);
    setExpandedKeys(initialExpanded());
  }
  const setExpanded = (keys: ReadonlySet<string>) => {
    if (allMatches) {
      setSearchKeys(keys);
      return;
    }
    setExpandedKeys(keys);
    const collapsed = loadCollapsedKeys(root);
    for (const k of expandable.keys) {
      if (keys.has(k)) collapsed.delete(k);
      else collapsed.add(k);
    }
    saveCollapsedKeys(root, collapsed);
  };
  const tagsExpanded = expandedKeys.has("g:tags") || queriedGit.some((r) => expandedKeys.has(`g:tags:${r}`));
  const branchesReady =
    repositories.length <= 1
      ? listedRepo
        ? listedRepo in allBranches
        : branchesLoaded
      : queriedGit.every((r) => r in allBranches);
  const filterNeedsTags = useMemo(() => {
    if (!filterBranches.length) return false;
    const known = new Set(
      queriedGit.flatMap((r) =>
        (r === currentRepository && !listedRepo ? selectedBranches : (allBranches[r] ?? [])).map((b) => b.name),
      ),
    );
    return filterBranches.some(
      (ref) =>
        ref !== "HEAD" &&
        (ref.startsWith("tags/") || ref.startsWith("refs/tags/") || (branchesReady && !known.has(ref))),
    );
  }, [filterBranches, queriedGit, currentRepository, listedRepo, selectedBranches, allBranches, branchesReady]);
  const wantTags = tagsExpanded || query.trim().length > 0 || filterNeedsTags;
  const tagTokenFor = useCallback(
    (r: string) => {
      const serverKey = serverRefsKeys[r];
      const base = serverKey !== undefined ? `${serverKey}#${repoRefsVersion[r] ?? 0}` : `v${refsVersion}`;
      return `${root ?? ""}\0${base}\0${externalGeneration}`;
    },
    [root, serverRefsKeys, repoRefsVersion, refsVersion, externalGeneration],
  );
  const loadedTagsTokens = useRef(new Map<string, string>());
  useEffect(() => {
    // Wait for the initial vcsRoots scan so we know `repoHasTags` before eagerly fetching tags.
    if (!readOnly && !statusLoaded && storeLoading) return;
    let live = true;
    for (const r of queriedGit) {
      if (repoHasTags[r] === false || (repoHasTags[r] === true && !wantTags)) {
        loadedTagsTokens.current.delete(r);
      }
    }
    const toFetch = queriedGit.filter((r) => {
      const has = repoHasTags[r];
      if (has === false) return false;
      if (has === true && !wantTags) return false;
      return loadedTagsTokens.current.get(r) !== tagTokenFor(r);
    });
    if (!toFetch.length) return;
    const tokens = new Map(toFetch.map((r) => [r, tagTokenFor(r)]));
    void Promise.all(toFetch.map(async (r) => [r, await tagLines(r).catch(() => [] as string[])] as const)).then(
      (entries) => {
        if (!live) return;
        for (const [repo] of entries) {
          const tok = tokens.get(repo);
          if (tok !== undefined) loadedTagsTokens.current.set(repo, tok);
        }
        setAllTags((old) => {
          let changed = false;
          const next = { ...old };
          for (const [repo, tags] of entries) {
            const prev = old[repo];
            const same = prev && prev.length === tags.length && prev.every((name, i) => name === tags[i]);
            if (!same) {
              next[repo] = tags;
              changed = true;
            }
          }
          return changed ? next : old;
        });
      },
    );
    return () => {
      live = false;
    };
  }, [queriedGit, gitRefsToken, tagTokenFor, repoHasTags, wantTags, readOnly, statusLoaded, storeLoading]);
  // Refs in tree order, for Copy: full refs, so the folder path comes along
  // (`feat/x`, `origin/main`).
  const refs = useMemo(() => {
    const out: { key: string; kind: BranchTreeNode["kind"]; ref: string; branch?: Branch; repo?: string }[] = [];
    const walk = (nodes: readonly BranchTreeNode[]) => {
      for (const n of nodes) {
        if (n.ref) for (const t of expand(n, scopedRepo)) out.push({ key: n.key, kind: n.kind, ...t });
        walk(n.children ?? []);
      }
    };
    walk(allRoots);
    return out;
  }, [allRoots, scopedRepo]);
  // Each Git repository's refs by full name (`refs/tags/x`), with the row that lists each one.
  const fullRef = (r: (typeof refs)[number]) =>
    r.kind === "tag" ? `refs/tags/${r.ref}` : r.branch?.remote ? `refs/remotes/${r.ref}` : `refs/heads/${r.ref}`;
  const refRows = useMemo(() => {
    const byRepo = new Map<string, Map<string, string>>();
    for (const r of refs) {
      if (r.kind === "head" || !isGit(r.repo ?? currentRepository)) continue;
      const rows = byRepo.get(r.repo ?? "") ?? new Map<string, string>();
      byRepo.set(r.repo ?? "", rows.set(fullRef(r), r.key));
    }
    return byRepo;
  }, [refs, isGit, currentRepository]);
  // git's own unambiguous name in the row's repository: `tags/release` beside a branch `release`.
  const filterRef = (r: (typeof refs)[number]) => {
    const rows = refRows.get(r.repo ?? "");
    return rows?.has(fullRef(r)) ? shortRefName(fullRef(r), rows) : r.ref;
  };
  const filterTo = (picked: readonly (typeof refs)[number][]) => {
    const branchTargets = picked.map((r) => {
      const targetRepo = r.repo ?? repositories[0] ?? currentRepository;
      // When Tags has not been loaded for the current refs token on a tagged repo, send the
      // unambiguous full ref to Git so a same-named tag cannot shadow the branch while keeping
      // the short branch name in the filter bar.
      const unloadedTags =
        r.kind === "branch" &&
        targetRepo !== null &&
        repoHasTags[targetRepo] === true &&
        loadedTagsTokens.current.get(targetRepo) !== tagTokenFor(targetRepo);
      return {
        ref: filterRef(r),
        repo: r.repo,
        ...(unloadedTags ? { fullRef: fullRef(r) } : {}),
      };
    });
    if (!branchTargets.length) return;
    setLogFilters({
      branches: [...new Set(branchTargets.map(({ ref }) => ref))],
      branchTargets: branchTargets.some(({ repo, fullRef }) => repo || fullRef) ? branchTargets : undefined,
    });
  };
  // Highlighted rows: a click only selects (IDEA), and only a double click or
  // Enter switches the log, so the selection is the pane's own state. It still
  // follows the filter when something else changes it (Show Log, the filter bar).
  const filterKeys = useMemo(() => {
    // The row of the ref git resolves `b` to in `repo`; a plain name that is both a tag and a
    // branch selects the branch.
    const keyIn = (repo: string, b: string) => {
      const rows = refRows.get(repo);
      if (!rows) return undefined;
      const full = resolveRefName(b, rows);
      return rows.get(full === `refs/tags/${b}` && rows.has(`refs/heads/${b}`) ? `refs/heads/${b}` : (full ?? ""));
    };
    // Without targets the log queries `b` only in the repositories with a branch of that name,
    // when there is one (logStore's own rule).
    const withBranch = (b: string) => [
      ...new Set(refs.filter((r) => r.kind === "branch" && r.ref === b).map((r) => r.repo ?? "")),
    ];
    const queried = (b: string) => {
      const targets = branchTargets?.filter((target) => target.ref === b);
      if (targets?.length && targets.every((target) => target.repo)) return targets.map((target) => target.repo!);
      const named = withBranch(b);
      return named.length ? named : [...refRows.keys()];
    };
    return filterBranches.flatMap((b) => {
      if (b === "HEAD") return ["head"];
      if (repositories.length < 2 || merged) {
        const keys = [...new Set(queried(b).flatMap((repo) => keyIn(repo, b) ?? []))];
        return keys.length ? keys : [`b:${b}`];
      }
      const named = withBranch(b);
      return repositories
        .filter((repo) =>
          branchTargets
            ? branchTargets.some((target) => target.ref === b && (!target.repo || target.repo === repo))
            : !named.length || named.includes(repo),
        )
        .map((repo) => keyIn(repo, b) ?? `${repo}:b:${b}`);
    });
  }, [filterBranches, branchTargets, repositories, merged, refRows, refs]);
  const filterKey = filterKeys.join("\n");
  // A new Branch filter can resolve to exactly the same rows (dev and refs/heads/dev).
  // Keep a manual selection only until either the filter or its highlighted rows change.
  const [manual, setManual] = useState<{
    branches: readonly string[];
    key: string;
    rows: ReadonlySet<string>;
  } | null>(null);
  if (manual && (manual.branches !== filterBranches || manual.key !== filterKey)) setManual(null);
  const selected = useMemo(() => manual?.rows ?? new Set(filterKeys), [manual, filterKeys]);
  // filterTo records per-repository targets for selections made in the pane, even across remounts.
  const pickedInPane = manual !== null || branchTargets?.some((target) => target.repo);
  const targets = useMemo(
    (): BranchTarget[] =>
      refs.filter((r) => selected.has(r.key)).map(({ ref, branch, repo }) => ({ ref, branch, repo })),
    [refs, selected],
  );
  useEffect(() => {
    if (!active) return;
    useBranchesPane.setState({ selected: targets });
    return () => useBranchesPane.setState({ selected: [] });
  }, [targets, active]);
  const target = targets[0] ?? undefined;
  // The selected branch in each repository it was picked in (a merged branch: all of them).
  const favoriteTargets = targets.filter((t) => t.branch && t.ref === target?.ref);
  const favorite = favoriteTargets.some((t) => isFavoriteBranch(t.branch!, favoritesOf(t.repo)));
  const expandAll = () => setExpanded(new Set(expandable.keys));
  // Collapse All keeps the selected rows reachable: their ancestors stay open, so the selection
  // does not end up inside a collapsed group.
  const collapseAll = () => {
    const keep = new Set<string>();
    for (const key of selected) {
      for (let parent = expandable.parents.get(key); parent; parent = expandable.parents.get(parent)) keep.add(parent);
    }
    setExpanded(keep);
  };
  // The pane can go away while its tree has focus.
  useEffect(() => () => setContext("vcsLogBranchesFocus", false), []);
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    // Expand All / Collapse All while the branch tree has focus: ⌘+ / ⌘-, and on Windows and
    // Linux also Ctrl+= and the numeric keypad, as IDEA binds them. Not while typing a filter.
    if (
      hasPrimaryModifier(e) &&
      !e.altKey &&
      !e.shiftKey &&
      !(e.target as HTMLElement).closest("input, textarea") &&
      (e.key === "+" || e.key === "=" || e.key === "-")
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "-") collapseAll();
      else expandAll();
      return;
    }
    if ((e.key !== "c" && e.key !== "C") || !hasPrimaryModifier(e) || e.altKey || e.shiftKey) return;
    // The branch search keeps the browser's own copy.
    if ((e.target as HTMLElement).closest("input, textarea")) return;
    const names = [...new Set(targets.map((r) => r.ref))];
    if (!names.length) return;
    e.preventDefault();
    e.stopPropagation();
    void copyText(names.join("\n"));
  };
  return (
    <div className={styles.branches} onKeyDownCapture={onKeyDownCapture}>
      <div className={styles.branchesTools} role="toolbar" aria-orientation="vertical" aria-label={tx("Branches")}>
        <IconButton icon="chevron-left" title="Hide Branches" size="small" action="vcs.log.showBranches" />
        {!readOnly && (
          <>
            <IconButton
              icon="plus"
              title="New Branch…"
              size="small"
              action="vcs.log.branches.new"
              actionArg={targets}
            />
            <IconButton
              icon="git-pull"
              size="small"
              title="Update Selected"
              action="vcs.log.branches.update"
              actionArg={targets}
              disabled={!!remoteBusy || !targets.some((t) => canUpdateBranch(t))}
            />
            <IconButton
              icon="trash"
              size="small"
              title="Delete Branch"
              action="vcs.log.branches.delete"
              actionArg={targets}
              disabled={!targets.some((t) => canDeleteBranch(t))}
            />
            <IconButton
              icon="locate"
              size="small"
              title="Navigate Log to Selected Branch"
              action="vcs.log.branches.navigate"
              actionArg={target}
              disabled={!target}
            />
            <IconButton
              icon={favorite ? "star" : "star-outline"}
              title={favorite ? "Remove from Favorites" : "Add to Favorites"}
              size="small"
              action="vcs.log.branches.toggleFavorite"
              actionArg={favoriteTargets}
              pressed={favorite}
              disabled={!target?.branch}
            />
            <FetchButton />
          </>
        )}
        {availableRepositories.length > 1 && (
          <IconButton
            icon="module"
            title="Group by Repository"
            size="small"
            pressed={grouped}
            onClick={toggleGrouped}
          />
        )}
        {!lines && (
          <IconButton
            icon="folder"
            title="Group by Directory"
            size="small"
            pressed={groupByDirectory}
            onClick={toggleGroupByDirectory}
          />
        )}
        <IconButton
          icon="refresh"
          title="Refresh"
          size="small"
          onClick={() => {
            if (readOnly) void reloadLog({ preserve: true });
            else {
              invalidateLogRefs();
              void loadBranches();
            }
          }}
        />
        <IconButton icon="expand-all" title="Expand All" size="small" onClick={expandAll} />
        <IconButton icon="collapse-all" title="Collapse All" size="small" onClick={collapseAll} />
      </div>
      <div
        className={styles.branchesMain}
        onFocusCapture={(event) => setContext("vcsLogBranchesFocus", event.target.matches('[role="tree"]'))}
        onBlurCapture={() => setContext("vcsLogBranchesFocus", false)}
      >
        <div className={styles.branchesBar}>
          <SearchField
            className={styles.branchSearch}
            value={query}
            onChange={search}
            placeholder="Branch or tag"
            aria-label="Filter branches and tags"
          />
        </div>
        <Tree<BranchTreeNode>
          key={treeId}
          horizontalScroll
          roots={roots}
          getKey={(n) => n.key}
          getLabel={(n) => (n.kind === "head" || n.kind === "group" ? tx(n.label) : n.label)}
          getChildren={(n) => n.children}
          isExpandable={(n) => !!n.children}
          defaultExpanded={defaultExpanded}
          expanded={searchExpanded ?? expandedKeys}
          onExpandedChange={setExpanded}
          getIcon={(n) =>
            n.kind === "head"
              ? "commit"
              : n.kind === "tag" || (lines && isTagLine(n.ref))
                ? "tag"
                : n.branch?.current && !lines
                  ? "current-branch"
                  : n.kind === "branch"
                    ? n.favorite
                      ? "star"
                      : "branch"
                    : "folder"
          }
          renderIcon={(n) => {
            const slot = n.kind === "repository" && n.repo ? repoColorOf(n.repo, projectRoots, branchRoots) : null;
            return slot === null ? undefined : <RepoSwatch slot={slot} className={styles.repositoryColor} />;
          }}
          getDetail={(n) => {
            const sync =
              n.branch && !n.branch.remote
                ? summarizeBranchSync(
                    n.branchesByRoot ?? [[n.repo ?? repositories[0] ?? currentRepository, n.branch]],
                    readOnly ? undefined : observations,
                  )
                : undefined;
            return branchDetail(n, availableRepositories.length, sync);
          }}
          getTooltip={(n) => {
            const repo = n.repo ?? n.repos?.[0] ?? scopedRepo ?? currentRepository;
            if ((!n.repos || n.repos.length < 2) && vcsKindOf(repo) !== "git") return undefined;
            return branchRefTooltip(n, (r) => repoName(branchRoots[r] ?? r));
          }}
          selected={selected}
          onSelectionChange={(sel, _lead, reason) => {
            setManual({ branches: filterBranches, key: filterKey, rows: sel });
            if (!branchClickFilters || reason === "contextMenu") return;
            filterTo(refs.filter((r) => sel.has(r.key)));
          }}
          onActivate={(n) => {
            if (!n.ref) return;
            const activated = selected.has(n.key) ? selected : new Set([n.key]);
            filterTo(refs.filter((r) => activated.has(r.key)));
          }}
          onContextMenu={(n, _sel, e) => {
            if (readOnly) {
              if (!n?.ref) return;
              e.preventDefault();
              showContextMenu(e, [
                {
                  label: "Show in Git Log",
                  run: () => {
                    const picked = refs.filter((r) => r.key === n.key);
                    if (picked.every((r) => filterRef(r) === r.ref)) setLogBranches([n.ref!]);
                    else filterTo(picked);
                  },
                },
                { label: "Copy", run: () => void copyText(n.ref!) },
              ]);
              return;
            }
            const repo = n?.repo ?? (n?.repos?.length === 1 ? n.repos[0] : scopedRepo);
            if (n?.kind === "tag" && n.ref) {
              e.preventDefault();
              showTagContextMenu(e, n.ref, repo ?? currentRepository);
              return;
            }
            // The menu acts on the whole selection when the right-clicked branch is part of it. A filter
            // set elsewhere highlights its branch in each repository's group: only this row's repository acts.
            const picked: BranchTarget[] =
              n && selected.has(n.key)
                ? targets
                    .filter((target) => pickedInPane || merged || target.repo === repo)
                    .map((target) => ({ ...target, repo: target.repo ?? repo }))
                : n?.ref
                  ? expand(n, scopedRepo).map((target) => ({ ...target, repo: target.repo ?? repo }))
                  : [];
            // A merged branch in several repositories acts in all of them, like a common branch.
            if (n?.branch && n.repos && n.repos.length > 1) {
              const lists = n.repos.map((r) => allBranches[r] ?? []);
              const favorites = favoritesInAny(
                lists.flat(),
                n.repos.map((r) => favoritesOf(r)),
              );
              const group = commonBranches(lists, favorites)[n.branch.remote ? "remote" : "local"];
              const common = group.find((c) => c.name === n.ref);
              if (!common) return;
              const checkedOutInWorktree = !common.remote && n.repos.some((root) => worktreeFor(root, common.name));
              e.preventDefault();
              showContextMenu(
                e,
                mergedBranchMenu(
                  n.branch,
                  common,
                  n.repos,
                  sharedHead(n.repos),
                  picked,
                  undefined,
                  checkedOutInWorktree,
                ),
              );
              return;
            }
            const menu = n?.branch
              ? branchMenu(
                  n.branch,
                  repo && repo !== currentRepository ? (useVcs.getState().heads[repo]?.head ?? null) : current,
                  () => {},
                  {
                    selected: picked,
                    headCommit: repo ? (useVcs.getState().heads[repo]?.headCommit ?? null) : undefined,
                    existingWorktree: worktreeFor(repo ?? currentRepository, n.branch.name),
                    branches: (repo ? allBranches[repo] : undefined) ?? branches,
                    repo,
                  },
                )
              : n?.kind === "remote" || (n?.kind === "group" && n.key.endsWith("g:remote"))
                ? REMOTES_MENU
                : [];
            // Update Selected, Delete and Compare Branches scope each selected target themselves and must preserve the original focus.
            const items =
              repo && repo !== currentRepository
                ? menu.flatMap((item) =>
                    n?.branch &&
                    "label" in item &&
                    (item.label === "Delete" ||
                      item.label === "Update Selected" ||
                      item.label === "Compare Branches" ||
                      item.label === "Show File Differences")
                      ? [item]
                      : inRepo(repo, [item]),
                  )
                : menu;
            if (!items.length) return;
            e.preventDefault();
            showContextMenu(e, items);
          }}
          empty={
            query.trim() ? (
              <span className={styles.muted}>
                <T>No matching branches</T>
              </span>
            ) : undefined
          }
          aria-label="Branches"
          className={clsx(styles.branchTree, merged && styles.mergedBranchTree)}
        />
      </div>
    </div>
  );
}

/** IDEA: the Remote node and each remote of the Branches pane offer Manage Remotes…. */
const REMOTES_MENU: MenuItem[] = [{ label: "Manage Remotes…", run: () => void executeAction("vcs.manageRemotes") }];
