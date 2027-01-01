/**
 * What Commit would commit, as one value per repository (`CommitSelection`): what
 * `commitChanges` commits, what plugins read through `commit.pending-commit` and what
 * contributed before-commit checks run on. Its `revision` changes with the message,
 * Amend and the inclusion, so a plugin's message never replaces newer typing.
 */
import type { CommitOptions, CommitSelection, FileStatus, PartialCommitFile, PartialCommitHunk } from "@/bindings";
import { EditorView } from "@codemirror/view";
import { useMemo } from "react";
import { registerEditorContribution } from "@/editor/api";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { isSameOrInside } from "@/platform/paths";
import { onWorkflowSettingsChange, useWorkflowSettings, workflowSettings } from "@/platform/workflowSettings";
import {
  maybeEditorService,
  provideCommitService,
  useCommitCheckProviders,
  type CommitChanges,
} from "@/workbench/contributions";
import { commitRepos, editedAfterUndo, planCommit, type CommitPlan } from "./changes";
import type { CommitProblem } from "./commitChecks";
import { dialogListChecks, useChangelists } from "./changelists";
import { protectedAmendBranches } from "./amendTargets";
import { inclusionChecks, stagedRepositories, stagedRepositoryScope, stagingAreaOn, statusForCommit } from "./staging";
import { sameCommitDraft, setAmend, useCommit } from "./commitStore";
import { currentHunkText, hunkKeys, lineStarts } from "./hunks";
import { baseName, rootOf, stripSlash } from "./model";
import { saveAll } from "./ops";
import { currentRepo, refreshNow, useVcs, vcsKindOf, type VcsState } from "./store";
import { staleDiff } from "./stagingDiffEdits";
import type { UndoneFiles } from "./undoneFiles";

let revision = 1;

/** The draft's revision: bumped whenever the message, Amend or the inclusion changes. */
export const draftRevision = () => revision;

function sameStatus(a: readonly FileStatus[], b: readonly FileStatus[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((entry, i) => {
        const other = b[i]!;
        return (
          entry.path === other.path &&
          entry.staged === other.staged &&
          entry.unstaged === other.unstaged &&
          entry.renamedFrom === other.renamedFrom
        );
      }))
  );
}

function commitTargetsChanged(current: VcsState, previous: VcsState): boolean {
  if (current.heads === previous.heads && current.operations === previous.operations) return false;
  const changed = current.roots.filter((root) => {
    const head = current.heads[root];
    const before = previous.heads[root];
    return (
      head?.head !== before?.head ||
      head?.headCommit !== before?.headCommit ||
      head?.interactiveRebase !== before?.interactiveRebase ||
      current.operations[root] !== previous.operations[root]
    );
  });
  if (!changed.length) return false;
  return currentPlan().repositories.some((repo) => {
    const root = repo ?? current.roots[0] ?? current.root;
    return !!root && changed.includes(root);
  });
}

export function installDraftRevision(): () => void {
  const invalidateReview = () => {
    const review = useCommit.getState().checkResult;
    if (review && !review.stale)
      useCommit.setState({ checkResult: review.problems.length ? { ...review, stale: true } : null });
  };
  const offCommit = useCommit.subscribe((s, p) => {
    // Amend is Git's: once only another system's files are checked, it goes, with the message
    // it loaded (the checkbox is hidden then; the commit would be a plain Subversion one).
    if (!s.committingHunk && s.amend && s.checks !== p.checks && !commitTargetsGit()) void setAmend(false);
    if (!sameCommitDraft(s, p) || s.undone !== p.undone) {
      revision++;
      invalidateReview();
    }
  });
  const offLists = useChangelists.subscribe(() => {
    revision++;
    invalidateReview();
  });
  const offDefault = onWorkflowSettingsChange(
    (s) => s.vcs.commit.includeChangesByDefault,
    () => void revision++,
  );
  const offRepo = useVcs.subscribe((s, p) => {
    // With the staging area the index is the inclusion: a status change may change the commit.
    if (s.root !== p.root || (s.status !== p.status && stagingAreaOn())) revision++;
    if (s.status !== p.status || s.roots !== p.roots) {
      const { excludedStagedRepos } = useCommit.getState();
      if (excludedStagedRepos.size) {
        const staged = stagedRepositories(s.status, s.roots);
        const present = [...excludedStagedRepos].filter((repo) => staged.has(repo));
        if (present.length !== excludedStagedRepos.size) useCommit.setState({ excludedStagedRepos: new Set(present) });
      }
    }
    if (!useCommit.getState().checkResult) return;
    if (s.root !== p.root) useCommit.setState({ checkResult: null });
    else if (
      s.repo !== p.repo ||
      s.roots !== p.roots ||
      s.branch?.headCommit !== p.branch?.headCommit ||
      !sameStatus(s.status, p.status) ||
      commitTargetsChanged(s, p)
    )
      invalidateReview();
  });
  const offFiles = onIdeEvent("fsChanged", (event) => {
    if (!useCommit.getState().checkResult) return;
    const changed = new Set([...event.created, ...event.modified, ...event.removed].map(stripSlash));
    if (currentPlan().included.some((file) => changed.has(stripSlash(file.path)))) invalidateReview();
  });
  const offEditor = registerEditorContribution({
    id: "vcs.commitChecks",
    extensions: ({ path }) =>
      EditorView.updateListener.of((update) => {
        if (
          update.docChanged &&
          useCommit.getState().checkResult &&
          currentPlan().included.some((file) => stripSlash(file.path) === path)
        )
          invalidateReview();
      }),
  });
  const offSettings = onWorkflowSettingsChange((s) => s.vcs, invalidateReview);
  return () => {
    offCommit();
    offLists();
    offDefault();
    offRepo();
    offFiles();
    offEditor();
    offSettings();
  };
}

export interface PlannedCommit extends CommitPlan {
  repositories: Array<string | null>;
  stagedRepositorySelection: boolean;
  /** Nothing is checked and a merge is in progress: the commit takes the merge as the index holds it. */
  concludesMerge: boolean;
  /** Files taken whole only because Undo Commit brought them back. */
  undone: UndoneFiles;
}

/** `options` as of now: once something else is staged in a file of `plan.undone`, that is committed instead. */
export function followStaging(options: CommitOptions, plan: PlannedCommit): CommitOptions {
  const { undone } = useCommit.getState();
  const same = (path: string) => plan.undone.get(stripSlash(path)) === undone.get(stripSlash(path));
  return { ...options, stage: options.stage?.filter((path) => !plan.undone.has(stripSlash(path)) || same(path)) };
}

export function mergeInProgress(repo: string | null): boolean {
  return repo !== null && useVcs.getState().operations[repo] === "merge";
}

/**
 * Whether the commit goes to a Git repository: some checked file is in one (or, with none
 * checked, the selected root is one). Git's options (Amend, Commit and Push, author, sign-off,
 * hooks) follow it, not the selected root, in a project with Git and Subversion roots.
 */
export function useCommitTargetsGit(): boolean {
  const checks = useCommit((s) => s.checks);
  const dialogList = useCommit((s) => s.dialogList);
  const groupByRepo = useCommit((s) => s.groupByRepo);
  const excludedStagedRepos = useCommit((s) => s.excludedStagedRepos);
  const lists = useChangelists((s) => s.state);
  const status = useVcs((s) => s.status);
  const kinds = useVcs((s) => s.kinds);
  const root = useVcs((s) => s.root);
  const roots = useVcs((s) => s.roots);
  const repo = useVcs((s) => s.repo);
  // The staging area and what is included by default decide the commit's files too.
  const settings = useWorkflowSettings((s) => s.vcs);
  // Read when something the plan's repositories depend on changes, not on every render (typing the message).
  return useMemo(
    () => commitTargetsGit(),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- commitTargetsGit reads these from the stores
    [checks, dialogList, groupByRepo, excludedStagedRepos, lists, status, kinds, root, roots, repo, settings],
  );
}

/** [`useCommitTargetsGit`] now. Only a project with Git and other roots needs the plan. */
export function commitTargetsGit(): boolean {
  const { roots, kinds } = useVcs.getState();
  const git = roots.filter((root) => (kinds[root] ?? "git") === "git").length;
  if (!roots.length || git === roots.length) return true;
  if (!git) return false;
  const repositories = currentPlan().repositories;
  return repositories.length ? repositories.some((r) => vcsKindOf(r) === "git") : vcsKindOf() === "git";
}

/** What was known when Commit was pressed, and what the IDE has saved since. */
export interface CommitPress {
  /** Paths that had changes. */
  listed: ReadonlySet<string>;
  /** Repositories whose changes were listed. */
  roots: readonly string[];
  /** Files the IDE has written since the press, by Commit's own save or an autosave under way. */
  written: ReadonlySet<string>;
}

/**
 * Whether another program changed `file` after the press: it stays in the list for the next commit.
 * Only a plain edit of a tracked file is told apart from the user's own changes. The rest keeps its
 * inclusion, because leaving it out would drop a part of what the user saw: a file the IDE saved,
 * the parts of a rename Git reports separately, a submodule holding a saved file, and a repository
 * that was discovered since.
 */
function changedSincePress(file: FileStatus, { listed, roots, written }: CommitPress): boolean {
  const path = stripSlash(file.path);
  if (listed.has(path) || file.staged || file.unstaged !== "modified") return false;
  const root = rootOf(path, useVcs.getState().roots);
  if (root && !roots.includes(root)) return false;
  return ![...written].some((saved) => isSameOrInside(saved, path));
}

/** The included changes and their target repositories from a single status snapshot. */
export function currentPlan(press?: CommitPress): PlannedCommit {
  const { status, root, roots, unavailableRoots, externalRoots } = useVcs.getState();
  const { amend, checks: overrides, groupByRepo, excludedStagedRepos, dialogList } = useCommit.getState();
  const staging = stagingAreaOn();
  // An external repository (an agent task's worktree) is read-only: its files are not
  // committable from here, so they never reach the plan, not even alongside internal
  // ones (the commit would fail on the external repository after succeeding inside).
  // The scope also comes from the internal files alone, so a staged external repository
  // cannot turn the staged scope on and hide unstaged internal repositories from the dialog.
  const internal = status.filter((f) => rootOf(f.path, [...externalRoots]) === null);
  const scope = stagedRepositoryScope(internal, roots, staging && groupByRepo);
  const files = statusForCommit(internal, roots, scope, excludedStagedRepos);
  const lists = useChangelists.getState().state;
  const checks = dialogList
    ? dialogListChecks(files, root ?? "", lists, overrides, dialogList)
    : inclusionChecks(files, root ?? "", lists, overrides, staging);
  if (press) for (const file of files) if (changedSincePress(file, press)) checks.set(file.path, "none");
  const plan = planCommit(files, checks, workflowSettings().vcs.commit.includeChangesByDefault);
  const repositories =
    (scope && !plan.included.length) || (roots.length === 0 && unavailableRoots.length > 0)
      ? []
      : commitRepos(plan.included, roots, currentRepo());
  const concludesMerge = !plan.included.length && !amend && repositories.some(mergeInProgress);
  return {
    ...plan,
    // Excluded files are committed as HEAD has them: the merge would be recorded without its changes.
    exclude: concludesMerge ? [] : plan.exclude,
    // A root of another system commits only the files checked in it: with none, it is no target
    // (Subversion has no staging area or Amend to commit without files).
    repositories: repositories.filter(
      (repo) => vcsKindOf(repo) === "git" || plan.included.some((f) => rootOf(f.path, roots) === repo),
    ),
    stagedRepositorySelection: scope !== null,
    concludesMerge,
    undone: new Map(
      plan.included
        .filter((f) => editedAfterUndo(f) && !overrides.has(f.path))
        .map((f) => [stripSlash(f.path), f.stagedVersion!]),
    ),
  };
}

/**
 * The included blocks of files committed partially, as hunk ranges against HEAD of the
 * text on disk (saved just before). A file whose blocks are all included again (e.g. it
 * was edited since) is committed whole.
 */
export async function partialCommitFiles(
  paths: readonly string[],
): Promise<{ files: PartialCommitFile[]; whole: string[] }> {
  const files: PartialCommitFile[] = [];
  const whole: string[] = [];
  const { excludedHunks, excludedHunkLines } = useCommit.getState();
  for (const path of paths) {
    // oxlint-disable-next-line no-await-in-loop -- head and disk are read together, but paths are processed in order so a stale exclusion aborts before reading later files
    const [head, disk] = await Promise.all([call(commands.vcsFileAt(path, "HEAD")), call(commands.fsReadText(path))]);
    const text = disk.replace(/\r\n?/g, "\n");
    // oxlint-disable-next-line no-await-in-loop -- hunks are diffed per path before the stale-diff check and before pushing to the ordered result arrays
    const hunks = await commands.vcsDiffHunks(head ?? "", text);
    const keys = hunkKeys(text, hunks);
    const starts = lineStarts(text);
    const excluded = excludedHunks.get(path) ?? excludedHunks.get(`${path}/`);
    const linesByHunk = excludedHunkLines.get(path) ?? excludedHunkLines.get(`${path}/`);
    if (linesByHunk && [...linesByHunk.keys()].some((key) => !keys.includes(key))) throw staleDiff();
    const lineHunks: PartialCommitHunk[] = [];
    const chosen = hunks.flatMap((h, i) => {
      const key = keys[i]!;
      if (excluded?.has(key)) return [];
      const { start, lines, oldStart, oldLines } = h;
      const range = { start, lines, oldStart, oldLines };
      const selection = linesByHunk?.get(key);
      if (!selection) return [range];
      lineHunks.push({
        range,
        oldText: h.oldText,
        newText: currentHunkText(text, h, starts),
        deletions: includedOffsets(oldLines, selection.old),
        additions: includedOffsets(lines, selection.current),
      });
      return [];
    });
    if (chosen.length === hunks.length) whole.push(path);
    else files.push({ path, hunks: chosen, ...(lineHunks.length ? { lineHunks } : {}) });
  }
  return { files, whole };
}

function includedOffsets(count: number, excluded: ReadonlySet<number>): number[] {
  return Array.from({ length: count }, (_, line) => line).filter((offset) => !excluded.has(offset));
}

/**
 * `plan` per repository with the Commit Options, as `vcs_commit` gets it. Read from disk:
 * the caller saved the editors and refreshed the status.
 */
export async function selectionOf(plan: PlannedCommit): Promise<CommitSelection> {
  const rev = revision;
  const { message, amend, amendTarget, signOff, author, authorDate, runHooks } = useCommit.getState();
  const roots = useVcs.getState().roots;
  const fallback = useVcs.getState().root ?? "";
  const partial = await partialCommitFiles(plan.partial);
  const repos = plan.repositories;
  if (amend && amendTarget && (repos.length !== 1 || (repos[0] ?? fallback) !== amendTarget.root)) {
    throw new Error(tx("The repository for the amend target has changed."));
  }
  const target =
    amend && amendTarget
      ? {
          commit: amendTarget.commit.id,
          head: amendTarget.head,
          protectedBranches: await protectedAmendBranches(amendTarget.root),
        }
      : null;
  // The commit is made from a copy of the index, so changes left out keep their
  // staged state and the other repositories' indexes stay as they are.
  const stage = [...plan.stage, ...partial.whole];
  const repositories = repos.map((repo) => {
    // A path in another known repository never goes to this one, even when it is the only one committed.
    const inRepo = (path: string) => {
      const root = rootOf(path, roots);
      return root === null ? repos.length === 1 : root === repo;
    };
    // Amend, sign-off and another author are Git's: a Subversion commit is the user's own, now.
    const git = vcsKindOf(repo ?? fallback) === "git";
    const options: CommitOptions = {
      amend: git && amend,
      ...(git && target && { amendTarget: target }),
      signOff: git && signOff,
      author: git ? author.trim() || null : null,
      ...(git && authorDate && { authorDate }),
      runHooks,
      partial: partial.files.filter((f) => inRepo(f.path)),
      stage: stage.filter(inRepo),
      exclude: plan.exclude.filter(inRepo),
    };
    return { root: repo ?? fallback, options };
  });
  return { revision: rev, message: message.trim(), amend, repositories };
}

/** For plugins: what Commit would commit now (saving the editors as Commit does). */
async function pendingSelection(): Promise<CommitSelection | null> {
  if (!useVcs.getState().root) return null;
  await saveAll();
  await refreshNow();
  if (!useVcs.getState().root) return null;
  const rev = revision;
  const selection = await selectionOf(currentPlan());
  // Typing while the blocks were read: report the revision the snapshot started from.
  return { ...selection, revision: rev };
}

/** What Commit would commit now, one patch per repository: the staged or chosen blocks only. */
async function pendingChanges(): Promise<CommitChanges | null> {
  if (!useVcs.getState().root) return null;
  await saveAll();
  await refreshNow();
  if (!useVcs.getState().root) return null;
  const rev = revision;
  const plan = currentPlan();
  if (!plan.included.length && !plan.concludesMerge) return { revision: rev, roots: [], patch: "" };
  const selection = await selectionOf(plan);
  const patches = (
    await Promise.all(selection.repositories.map(({ root, options }) => call(commands.vcsPendingPatch(root, options))))
  ).filter((patch) => patch.trim());
  return { revision: rev, roots: selection.repositories.map((r) => r.root), patch: patches.join("\n") };
}

export function provideCommit(): () => void {
  provideCommitService({
    selection: pendingSelection,
    changes: pendingChanges,
    revision: draftRevision,
    setMessage: (rev, message) => {
      if (rev !== revision || !useVcs.getState().root) return false;
      useCommit.setState({ message });
      return true;
    },
  });
  return () => provideCommitService(undefined);
}

/** Problems of the contributed before-commit checks that are turned on. */
export async function contributedCheckProblems(selection: CommitSelection): Promise<CommitProblem[]> {
  const off = new Set(workflowSettings().vcs.commit.disabledPluginChecks);
  const problems: CommitProblem[] = [];
  for (const provider of useCommitCheckProviders.getState().providers) {
    const keys = provider
      .checks()
      .map((c) => c.key)
      .filter((k) => !off.has(k));
    if (!keys.length) continue;
    // oxlint-disable-next-line no-await-in-loop -- contributed checks are plugin code; providers run in registration order and their problems are collected in that order
    for (const p of await provider.run(selection, keys)) {
      const at = p.path ? `${baseName(p.path)}${p.line === undefined ? "" : `:${p.line + 1}`}` : null;
      const path = p.path;
      problems.push({
        title: p.title,
        text: p.message,
        details: path
          ? {
              label: at ?? "Show",
              run: () =>
                void maybeEditorService()?.openFile(path, {
                  selection: p.line === undefined ? undefined : { line: p.line, col: 0 },
                  focus: true,
                }),
            }
          : undefined,
      });
    }
  }
  return problems;
}
