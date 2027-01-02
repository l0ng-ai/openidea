import type { ComponentType } from "react";
import type { CommitSelection } from "@/bindings";
import { create } from "zustand";

type GitLogChecksCell = ComponentType<{ root: string; revision: string }>;
export const useGitLogChecks = create<{ cell: GitLogChecksCell | null }>(() => ({ cell: null }));

export function registerGitLogChecks(cell: GitLogChecksCell): () => void {
  useGitLogChecks.setState({ cell });
  return () => {
    if (useGitLogChecks.getState().cell === cell) useGitLogChecks.setState({ cell: null });
  };
}

export interface WorktreeReview {
  title: string;
  open: () => Promise<void>;
}

export interface WorktreeReviewQuery {
  root: string;
  paths: string[];
  branches: string[];
}

type WorktreeReviewProvider = (query: WorktreeReviewQuery) => Promise<ReadonlyMap<string, WorktreeReview>>;
export const useWorktreeReviewProvider = create<{ lookup: WorktreeReviewProvider | null }>(() => ({ lookup: null }));

export function registerWorktreeReviewProvider(lookup: WorktreeReviewProvider): () => void {
  useWorktreeReviewProvider.setState({ lookup });
  return () => {
    if (useWorktreeReviewProvider.getState().lookup === lookup) useWorktreeReviewProvider.setState({ lookup: null });
  };
}

/** A before-commit check contributed by an extension (a plugin's `commitChecks`). */
export interface ContributedCommitCheck {
  /** Stable key (`<plugin id>/<check id>`), stored when the check is turned off. */
  key: string;
  title: string;
}

/** A problem a contributed check reported (or why the check could not run). */
export interface ContributedCommitProblem {
  title: string;
  message: string;
  path?: string;
  /** 0-based. */
  line?: number;
}

export interface CommitCheckProvider {
  checks(): ContributedCommitCheck[];
  /** Runs the checks `keys` on what `selection` commits. */
  run(selection: CommitSelection, keys: string[]): Promise<ContributedCommitProblem[]>;
}

export const useCommitCheckProviders = create<{ providers: CommitCheckProvider[] }>(() => ({ providers: [] }));

export function registerCommitCheckProvider(p: CommitCheckProvider): () => void {
  useCommitCheckProviders.setState((s) => ({ providers: [...s.providers, p] }));
  return () => useCommitCheckProviders.setState((s) => ({ providers: s.providers.filter((x) => x !== p) }));
}

// ---------------------------------------------------------------------------
// Local changes: the VCS provider publishes its change lists (IDEA's
// ChangeListManager) for features that filter by changed files (TODO › Changes,
// the project view's "All Changed Files"). Unversioned and ignored files belong
// to no list.

export interface LocalChangedFile {
  path: string;
  /** Deleted in the working tree (no longer on disk). */
  deleted?: boolean;
}

export interface LocalChangelist {
  id: string;
  name: string;
  /** New changes go to the active list. */
  active: boolean;
  files: LocalChangedFile[];
}

export const useLocalChanges = create<{ provider: string | null; lists: LocalChangelist[] }>(() => ({
  provider: null,
  lists: [],
}));

/** Replaces the change lists (one VCS provider at a time); the returned function clears them. */
export function setLocalChanges(provider: string, lists: LocalChangelist[]): () => void {
  useLocalChanges.setState({ provider, lists });
  return () => {
    if (useLocalChanges.getState().provider === provider) useLocalChanges.setState({ provider: null, lists: [] });
  };
}

/** Paths of the changed files, of one list (`listId`) or all; `existing` leaves out deleted files. */
export function localChangedPaths(
  lists: readonly LocalChangelist[],
  listId?: string | null,
  existing = false,
): string[] {
  const out: string[] = [];
  for (const l of lists) {
    if (listId && l.id !== listId) continue;
    for (const f of l.files) if (!existing || !f.deleted) out.push(f.path);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// "Get from Version Control" sources besides a plain URL (IDEA: GitHub, GitLab…),
// listed in the Clone Repository dialog's sidebar.

export interface CloneSourceProps {
  /** The repository URL the dialog clones. */
  url: string;
  /** The account displayed by this source, cleared while reloading or unmounted. */
  onAccountChange?(login: string | null): void;
  /** Picks a repository: the dialog clones `url` (and derives its directory from it). */
  onUrl(url: string): void;
  /** Picks a repository and clones it right away (double-click, Enter). */
  onClone(url: string): void;
  disabled: boolean;
}

export interface CloneSourceContribution {
  id: string;
  label: string;
  icon: string;
  /** Lower first; "Repository URL" always comes first. */
  order?: number;
  component: ComponentType<CloneSourceProps>;
}

export const useCloneSources = create<{ sources: ReadonlyMap<string, CloneSourceContribution> }>(() => ({
  sources: new Map(),
}));

export function registerCloneSource(source: CloneSourceContribution): () => void {
  useCloneSources.setState((s) => ({ sources: new Map(s.sources).set(source.id, source) }));
  return () =>
    useCloneSources.setState((s) => {
      if (s.sources.get(source.id) !== source) return s;
      const sources = new Map(s.sources);
      sources.delete(source.id);
      return { sources };
    });
}

/** Registered clone sources in order. */
export function cloneSourceList(sources = useCloneSources.getState().sources): CloneSourceContribution[] {
  return [...sources.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Merge editors besides the built-in one (a plugin's `mergeEditor`), offered in
// Settings › Version Control › Confirmation (`vcs.mergeEditor`).

export interface MergeEditorContribution {
  /** Stable id stored in `vcs.mergeEditor` (the plugin id). */
  id: string;
  label: string;
  /** Whether it handles the conflicted file at `path`; when not, the built-in editor opens it. */
  accepts(path: string): boolean;
  /** Opens the conflicted file at absolute `path`. */
  open(path: string): void | Promise<void>;
}

export const useMergeEditors = create<{ editors: ReadonlyMap<string, MergeEditorContribution> }>(() => ({
  editors: new Map(),
}));

export function registerMergeEditor(editor: MergeEditorContribution): () => void {
  useMergeEditors.setState((s) => ({ editors: new Map(s.editors).set(editor.id, editor) }));
  return () =>
    useMergeEditors.setState((s) => {
      if (s.editors.get(editor.id) !== editor) return s;
      const editors = new Map(s.editors);
      editors.delete(editor.id);
      return { editors };
    });
}

const mergeResolvedListeners = new Set<(path: string) => void>();

/** Runs `listener` when a contributed merge editor marked a conflicted file resolved. */
export function onMergeResolved(listener: (path: string) => void): () => void {
  mergeResolvedListeners.add(listener);
  return () => {
    mergeResolvedListeners.delete(listener);
  };
}

/** A contributed merge editor marked the conflicted file at `path` resolved. */
export function notifyMergeResolved(path: string): void {
  for (const listener of [...mergeResolvedListeners]) listener(path);
}
