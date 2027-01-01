/** Local change operations: commit, rollback, add, stash. */
import { Channel } from "@tauri-apps/api/core";
import { Fragment, useEffect, useId, useState } from "react";
import type { CommitOptions, CommitSelection, FileStatus, Stash } from "@/bindings";
import { attachDocument, onEditorEvent } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { call, commands, IpcError, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import { commandSession } from "@/platform/hostCommands";
import { Button, Checkbox, Dialog, Input, Radio, T } from "@/ui";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import { upsertTaskSoon } from "@/workbench/tasks";
import { deleteNotice, deleteToTrash } from "@/workbench/trashDelete";
import { remainingOverrides, renamedFromPath } from "./changes";
import { runCommitChecks, runCommitModifications, syncCommitEdits } from "./commitChecks";
import {
  commitTargetsGit,
  contributedCheckProblems,
  currentPlan,
  followStaging,
  selectionOf,
  type CommitPress,
} from "./commitSelection";
import {
  captureCommitDraft,
  holdCommitDraft,
  keepAmendFor,
  keepMessageAfterCommit,
  otherAmendTargets,
  rememberMessage,
  sameCommitDraft,
  setAmend,
  useCommit,
} from "./commitStore";
import type { UnstashConflictContext } from "./conflictsUi";
import { workflowSettings } from "@/platform/workflowSettings";
import { useTodoSettings } from "@/platform/todo";
import { todoFilterSelection } from "@/platform/todoFilterSelection";
import { notifyFileOperation } from "@/platform/fileOps";
import { hostTrash } from "@/platform/trash";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { confirmDialog, openDialog } from "./dialogs";
import { validateBranchName } from "./branchOps";
import { useBranches, useBranchInfo } from "./branchQueries";
import { RepoPicker } from "./RepoPicker";
import {
  addFilesTitle,
  baseName,
  committedRevisions,
  effectiveKind,
  relTo,
  rootOf,
  stripSlash,
  vcsNameOf,
} from "./model";
import { completedText, errorMessage, logConsole, notify, runOp, saveAll, stoppedText } from "./ops";
import { ensureCommitIdentity } from "./commitIdentity";
import { startPostCommitChecks, startPostCommitTests } from "./postCommitChecks";
import { commitTestSelection } from "./commitTests";
import { commitTodoRules } from "./commitTodo";
import { confirmLeftOutOfMerge, leftOutOfMerge } from "./mergeCommitLeftOut";
import { controlLabel, controlOperation } from "./operations";
import { FileChecklist } from "./shelf";
import { reloadLog } from "./logStore";
import { closeCommittedDiffs } from "./committedDiffs";
import {
  currentRepo,
  freezeLocalChanges,
  loadStashes,
  refreshNow,
  repoName,
  repoOf,
  rootOfKind,
  scheduleRefresh,
  useVcs,
  vcsKindOf,
} from "./store";
import styles from "./common.module.css";
import rollbackStyles from "./RollbackDialog.module.css";
import unstashStyles from "./UnstashDialog.module.css";
import { tx, txPart, txTemplate } from "@/platform/i18n";
import type { EarlierAmend } from "./amendTargets";
import { inspectSubmoduleRollback } from "./submoduleRollback";
import { bulkStagePaths, hasIndex, isIntentToAdd, stashableRoots, stagingAreaOn } from "./staging";
import {
  firstLine,
  KEEP_AMEND_COMMIT,
  selectedApplyOperations,
  hasSelectedApplyOperation,
  addToVcsTargets,
  ignoredAddTargets,
  unlistedSelections,
} from "./changeTargets";

export interface CommittedRepository {
  repo: string | null;
  id: string;
  continuedApply?: true;
}

const AMEND_CONFLICT_NOTICE = "vcs.amendConflict";
const KEEP_AMEND_LABEL = "Create Amend Commit Anyway";

interface AmendRecovery {
  commit: string;
  root: string;
  projectIsOpen: () => boolean;
  finish: () => void;
  unsubscribe: () => void;
}

let amendRecovery: AmendRecovery | null = null;

function expireAmendRecovery() {
  if (!amendRecovery) return;
  amendRecovery.unsubscribe();
  amendRecovery = null;
  notifications().expire?.(AMEND_CONFLICT_NOTICE);
}

function offerAmendRecovery(commit: string, target: EarlierAmend, projectIsOpen: () => boolean, finish: () => void) {
  expireAmendRecovery();
  const { root } = target;
  const unsubscribe = useVcs.subscribe((state) => {
    const head = state.heads[root];
    if (
      !projectIsOpen() ||
      !state.roots.includes(root) ||
      (head && (head.headCommit !== target.head.commit || head.head !== target.head.branch))
    )
      expireAmendRecovery();
  });
  amendRecovery = { root, commit, finish, unsubscribe, projectIsOpen };
  notifications().notify({
    key: AMEND_CONFLICT_NOTICE,
    group: "vcs",
    level: "error",
    title: "Amend commit failed",
    body: (
      <T>Amending this commit would cause a conflict. You can keep the prepared changes as a separate amend commit.</T>
    ),
    actions: [{ label: KEEP_AMEND_LABEL, run: () => void executeAction(KEEP_AMEND_COMMIT, commit) }],
    userInitiated: true,
  });
}

export async function keepPreparedAmend(commit: unknown): Promise<void> {
  const recovery = amendRecovery;
  if (!recovery || recovery.commit !== commit || !recovery.projectIsOpen() || useCommit.getState().operation) return;
  useCommit.setState({ operation: "commit" });
  try {
    const kept = await runOp(
      KEEP_AMEND_LABEL,
      () => call(commands.vcsKeepAmendCommit(recovery.root, recovery.commit)),
      {
        success: "Amend commit created",
        onError: (message) => {
          notifications().notify({
            group: "vcs",
            level: "error",
            title: "Could not keep the prepared amend commit",
            body: txTemplate(message),
            userInitiated: true,
          });
          return true;
        },
      },
    );
    if (kept !== undefined) {
      if (amendRecovery === recovery) expireAmendRecovery();
      recovery.finish();
    }
  } finally {
    useCommit.setState({ operation: null });
  }
}

/** Stages the included changes and returns the commit made in each repository. */
export function commitChanges(
  onEmpty?: () => void,
  { requireSyncChecks = false } = {},
): Promise<CommittedRepository[] | undefined> {
  return runCommitOperation("commit", onEmpty, requireSyncChecks);
}

export async function checkCommitChanges(): Promise<void> {
  await runCommitOperation("check");
}

let commitTaskSeq = 0;
/** The in-flight Commit, so its progress Cancel can stop `vcs_commit` through `cancel_request`. */
let activeCommit: { cancelled: boolean; request: number | null } | null = null;

function cancelActiveCommit() {
  if (!activeCommit) return;
  activeCommit.cancelled = true;
  if (activeCommit.request != null) void commands.cancelRequest(activeCommit.request).catch(() => {});
}

export async function commitWithRequest(root: string | null, message: string, options: CommitOptions) {
  if (activeCommit?.cancelled) throw new IpcError({ kind: "cancelled", message: "Cancelled" });
  const request = nextRequestId();
  if (activeCommit) activeCommit.request = request;
  // What the hooks printed, unless the commit fails: the error has it then.
  const output = new Channel<string>((text) => logConsole("out", text));
  try {
    return await call(commands.vcsCommit(root, message.trim(), options, request, output));
  } finally {
    if (activeCommit?.request === request) activeCommit.request = null;
  }
}

async function runCommitOperation(
  operation: "commit" | "check",
  onEmpty?: () => void,
  requireSyncChecks = false,
): Promise<CommittedRepository[] | undefined> {
  return withCommitOperation(operation, () => prepareAndCommit(operation === "check", onEmpty, requireSyncChecks));
}

export async function withCommitOperation<T>(
  kind: "commit" | "check" | "hunk",
  run: () => Promise<T>,
): Promise<T | undefined> {
  const operation = kind === "check" ? "check" : "commit";
  const { amend, amendLoading, amendPreview, operation: active } = useCommit.getState();
  if (
    active ||
    (kind !== "hunk" &&
      amend &&
      ((amendLoading && operation === "commit") || amendPreview?.status === "loading" || !commitTargetsGit()))
  )
    return;
  useCommit.setState({ operation, committingHunk: kind === "hunk" });
  // The checks, hooks and commit show as one background task in the status bar, as in IDEA.
  const task = operation === "commit" ? { id: `vcs.commit:${++commitTaskSeq}`, title: tx("Committing…") } : null;
  if (task) {
    activeCommit = { cancelled: false, request: null };
    upsertTaskSoon({ ...task, message: null, fraction: null, done: false, cancel: cancelActiveCommit });
  }
  try {
    return await run();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (isCancelled(error)) return;
    const message = errorMessage(error);
    logConsole("err", message);
    notifications().notify({ group: "vcs", level: "error", title: message });
    return undefined;
  } finally {
    if (task) upsertTaskSoon({ ...task, message: null, fraction: 1, done: true });
    activeCommit = null;
    useCommit.setState({ operation: null, committingHunk: false });
  }
}

function warnAmendTargetChanged() {
  notifications().notify({
    group: "vcs",
    level: "warning",
    title: "The repository for the amend target has changed.",
  });
}

/** Asks before the message loaded from `sources` amends the last commits of `targets`. */
async function confirmAmendTargets({
  sources,
  targets,
}: NonNullable<ReturnType<typeof otherAmendTargets>>): Promise<boolean> {
  const { project } = useProject.getState();
  const { message } = useCommit.getState();
  const names = (repos: readonly (string | null)[]) => repos.map((repo) => repoName(repo ?? "")).join(", ");
  const { button } = await ask({
    title: "Commit Message from Another Repository",
    body: `${tx`This commit message was loaded from ${names(sources)}. Amending with it replaces the last commit message in ${names(targets)}.`}\n\n${tx`To load the message of ${names(targets)} instead, cancel, then clear and select Amend again.`}`,
    icon: "warning",
    width: 480,
    buttons: [
      { id: "amend", label: "Amend Anyway" },
      { id: "cancel", label: "Cancel", primary: true },
    ],
  });
  if (button !== "amend" || useProject.getState().project !== project) return false;
  // A refresh meanwhile may have ended Amend or shown another changelist's message.
  const now = useCommit.getState();
  if (now.amend && now.message === message) return true;
  warnAmendTargetChanged();
  return false;
}

/** Reports that the changes could not be read, so nothing is committed from the list shown. */
function warnStatusUnread(): boolean {
  const { statusError } = useVcs.getState();
  if (statusError === null) return false;
  notifications().notify({ group: "vcs", level: "error", title: "Could not load local changes", body: statusError });
  return true;
}

async function prepareAndCommit(
  onlyChecks: boolean,
  onEmpty: (() => void) | undefined,
  requireSyncChecks: boolean,
): Promise<CommittedRepository[] | undefined> {
  if (useVcs.getState().statusError !== null) {
    // The changes read now may differ from the old list shown at the press: they are for review first.
    const session = projectSession();
    await refreshNow();
    if (session === projectSession() && !warnStatusUnread())
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: "Local changes were reloaded. Review the commit selection and try again.",
      });
    return undefined;
  }
  // Before anything is read: what is committed is what is there after the answer.
  const other = onlyChecks || hasSelectedApplyOperation() ? null : otherAmendTargets();
  if (other && !(await confirmAmendTargets(other))) return undefined;
  const draft = useCommit.getState();
  const messageDraft = captureCommitDraft();
  const commitSettings = workflowSettings().vcs.commit;
  const todoSettings = useTodoSettings.getState();
  const todoFilter = todoFilterSelection("commit");
  const todoRules = commitSettings.checkTodo ? commitTodoRules(todoSettings, todoFilter) : null;
  const clearMessage = commitSettings.clearInitialMessage;
  const { message, amend } = draft;
  const { project, settings } = useProject.getState();
  const projectIsOpen = () => useProject.getState().project === project;
  const current = () => {
    const active = useProject.getState();
    return (
      project === active.project &&
      settings === active.settings &&
      (!todoRules || (todoSettings === useTodoSettings.getState() && todoFilter === todoFilterSelection("commit"))) &&
      sameCommitDraft(draft, useCommit.getState())
    );
  };
  // The staging area's selection is the index. Without it, a change another program makes after the
  // press must not get into the commit unseen, and the user's own must not be left out: see `CommitPress`.
  const staging = stagingAreaOn();
  const requested = staging ? currentPlan() : null;
  let press: CommitPress | undefined;
  if (staging) {
    await saveAll();
    await refreshNow();
  } else {
    const written = new Set<string>();
    // Commit's save doesn't write, or report, a file an autosave is writing already.
    const stopListening = onEditorEvent((e) => {
      if (e.type === "docSaved") written.add(stripSlash(e.path));
    });
    try {
      // An edit autosaved just before the press may not be listed yet.
      await refreshNow();
      if (!current()) return;
      const { status, roots } = useVcs.getState();
      press = { listed: new Set(status.map((f) => stripSlash(f.path))), roots, written };
      await saveAll(written);
      await refreshNow();
    } finally {
      stopListening();
    }
  }
  if (!current() || warnStatusUnread()) return;
  const plan = currentPlan(press);
  if (
    requested?.stagedRepositorySelection &&
    (requested.repositories.length !== plan.repositories.length ||
      plan.repositories.some((repo) => !requested.repositories.includes(repo)))
  ) {
    notifications().notify({
      group: "vcs",
      level: "warning",
      title: "Staged repositories changed. Review the commit selection and try again.",
    });
    return undefined;
  }
  if (amend && plan.repositories.length && !plan.repositories.some((repo) => vcsKindOf(repo) === "git")) {
    warnAmendTargetChanged();
    return undefined;
  }
  const apply = onlyChecks ? [] : selectedApplyOperations(plan.repositories);
  if (apply.length) {
    if (plan.repositories.length > 1) {
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: "Review paused Git operations separately",
        userInitiated: true,
        actions: apply.map(({ repo, op }) => ({
          label: `${controlLabel(op, "continue")} · ${repoName(repo)}`,
          run: () => void controlOperation("continue", op, repo),
        })),
      });
      return undefined;
    }
    const { repo, op } = apply[0]!;
    const before = useVcs.getState().heads[repo]?.headCommit;
    const useDraft = !amend && !plan.partial.length;
    const finished = await controlOperation("continue", op, repo, {
      message: useDraft ? message : "",
      paths: new Set(plan.included.map((file) => stripSlash(file.path))),
      options: {
        author: useDraft ? draft.author : null,
        authorDate: useDraft ? draft.authorDate : null,
        signOff: draft.signOff,
        runHooks: draft.runHooks,
      },
    });
    if (!finished || !projectIsOpen()) return undefined;
    const { heads, operations } = useVcs.getState();
    const head = heads[repo]?.headCommit;
    if (!head || head === before || operations[repo]) return undefined;
    if (finished.draftMessage !== undefined)
      finishCommitDraft(messageDraft, plan.included, clearMessage, new Set(), finished.draftMessage);
    return [{ repo, id: head, continuedApply: true }];
  }
  if (!message.trim() && !amend) {
    useCommit.setState((s) => ({ focusTick: s.focusTick + 1 }));
    if (onEmpty) onEmpty();
    else notifications().notify({ group: "vcs", level: "warning", title: "Commit message is empty" });
    return undefined;
  }
  const preview = draft.amendPreview;
  const amended =
    draft.amendTarget ??
    (preview?.status === "ready" ? { root: preview.root, head: { commit: preview.expectedHead } } : null);
  if (amend && amended) {
    const { heads, roots } = useVcs.getState();
    const head = heads[amended.root]?.headCommit;
    if (roots.length !== 1 || roots[0] !== amended.root || (head !== undefined && head !== amended.head.commit)) {
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: "HEAD changed. Reopen Amend to review the new commit.",
      });
      return undefined;
    }
  }
  // Concluding a merge needs no further changes (e.g. every conflict resolved as "yours").
  if (!plan.repositories.length || (!plan.included.length && !amend && !plan.concludesMerge)) {
    notifications().notify({ group: "vcs", level: "warning", title: "No changes selected for commit" });
    return undefined;
  }
  if (!onlyChecks && otherAmendTargets(other?.targets)) {
    warnAmendTargetChanged();
    return undefined;
  }
  // Git refuses to commit with any unresolved conflict in the repository, checked or not.
  const gitRepos = onlyChecks ? [] : plan.repositories.filter((repo) => vcsKindOf(repo) === "git");
  const unresolved = useVcs
    .getState()
    .status.filter(
      (f) => effectiveKind(f) === "conflicted" && (plan.included.includes(f) || gitRepos.includes(repoOf(f.path))),
    );
  if (unresolved.length) {
    notifications().notify({
      group: "vcs",
      level: "warning",
      title: "Resolve merge conflicts before committing",
      body: unresolved.map((f) => baseName(f.path)).join(", "),
    });
    return undefined;
  }
  // Before the checks, which may already modify files.
  if (!onlyChecks) {
    const leftOut = await leftOutOfMerge(plan);
    if (leftOut.length && !(await confirmLeftOutOfMerge(leftOut))) return undefined;
    if (!current()) return;
  }
  // IDEA: failed checks show in the commit panel; the next Commit ("Commit Anyway") skips them.
  const previous = useCommit.getState().checkResult;
  const checked = onlyChecks || !previous?.blocked || previous.stale;
  const staticChecks = commitSettings.analyzeCode || commitSettings.checkTodo;
  const testSelection = commitSettings.nonModal ? commitTestSelection() : null;
  const postpone =
    !!project &&
    isTauri() &&
    !onlyChecks &&
    !requireSyncChecks &&
    !draft.amendTarget &&
    commitSettings.nonModal &&
    (staticChecks || testSelection?.enabled) &&
    commitSettings.postponeSlowChecks &&
    (checked || previous?.deferredAdvancedChecks === true);
  let partialModifications = checked ? [] : (previous.partialModifications ?? []);
  let pending: Promise<CommitSelection> | undefined;
  const prepareSelection = () =>
    (pending ??= selectionOf(plan).then((selection) => {
      if (!partialModifications.length) return selection;
      const modified = new Map(partialModifications.map(({ path, prepared }) => [path, prepared]));
      for (const { options } of selection.repositories) {
        options.partial = options.partial?.map((file) => {
          const prepared = modified.get(stripSlash(file.path));
          return prepared ? { ...file, prepared } : file;
        });
      }
      return selection;
    }));
  let review = null;
  if (checked) {
    useCommit.setState({ checkResult: null });
    partialModifications = await runCommitModifications(plan.included, () => selectionOf(plan));
    if (!current()) return;
    const result = await runCommitChecks(
      plan.included,
      amend,
      prepareSelection,
      postpone ? { advancedChecks: "omit" } : undefined,
    );
    review = {
      ...result,
      ...(partialModifications.length ? { partialModifications } : {}),
      ...(postpone ? { deferredAdvancedChecks: true as const } : {}),
    };
    if (!current()) return;
    if (review.blocked) {
      useCommit.setState({ checkResult: review });
      return;
    }
  } else if (previous.deferredAdvancedChecks && !postpone) {
    const result = await runCommitChecks(plan.included, amend, prepareSelection, { advancedChecks: "only" });
    if (!current()) return;
    if (result.blocked) {
      useCommit.setState({ checkResult: { ...result, partialModifications } });
      return;
    }
  }
  // After the checks: their modifications (reformat…) are part of the commit.
  const selection = await prepareSelection();
  if (review) {
    const problems = await contributedCheckProblems(selection);
    if (!current()) return;
    if (problems.length) {
      useCommit.setState({ checkResult: { ...review, problems: [...review.problems, ...problems], blocked: true } });
      return;
    }
    if (onlyChecks || review.problems.length) useCommit.setState({ checkResult: review });
  }
  if (onlyChecks || !current()) return;
  // The commit identity is Git's (user.name / user.email); other systems have their own login.
  const gitRoots = selection.repositories.map((r) => r.root || null).filter((root) => vcsKindOf(root) === "git");
  if (gitRoots.length && !(await ensureCommitIdentity(gitRoots, amend))) return undefined;
  // A read may have failed since the plan was made. Once a repository is committed, the rest follow.
  if (!current() || warnStatusUnread()) return;
  if (activeCommit?.cancelled) return undefined;
  const testTargets: { repo: string; id: string; replaced: string | null }[] = [];
  const title = amend ? "Amend commit" : "Commit";
  const commits: CommittedRepository[] = [];
  let committing = false;
  const partial = new Set(selection.repositories.flatMap((r) => (r.options.partial ?? []).map((file) => file.path)));
  const session = projectSession();
  // Repositories still to commit, and the files that go to them.
  const remaining = selection.repositories.map((repo) => repo.root);
  const { roots } = useVcs.getState();
  const filesOf = (repos: readonly string[]) =>
    plan.included.filter((file) => repos.includes(rootOf(stripSlash(file.path), roots) ?? ""));
  const hold = () => holdCommitDraft(new Set(filesOf(remaining).map((file) => file.path)));
  const held = remaining.length > 1 ? hold() : null;
  const committed = await runOp(
    title,
    async () => {
      for (const repo of selection.repositories) {
        if (activeCommit?.cancelled) throw new IpcError({ kind: "cancelled", message: "Cancelled" });
        const root = repo.root || null;
        const checkRoot = root ?? useVcs.getState().root;
        const replaced = amend && checkRoot ? (useVcs.getState().heads[checkRoot]?.headCommit ?? null) : null;
        committing = true;
        // oxlint-disable-next-line no-await-in-loop -- commits are ordered per repository: each reads its head just before committing, and results are collected in order
        const id = await commitWithRequest(
          root,
          message,
          projectIsOpen() ? followStaging(repo.options, plan) : repo.options,
        );
        committing = false;
        commits.push({ repo: root, id });
        remaining.shift();
        if (remaining.length) hold();
        if (postpone && checkRoot && projectIsOpen()) {
          if (staticChecks)
            void startPostCommitChecks(
              checkRoot,
              id,
              { analyzeCode: commitSettings.analyzeCode, todo: todoRules },
              replaced,
            );
          if (testSelection?.enabled) testTargets.push({ repo: checkRoot, id, replaced });
        }
        for (const file of repo.options.partial ?? []) {
          if (!file.prepared || !projectIsOpen()) continue;
          const modification = partialModifications.find((item) => item.prepared === file.prepared);
          if (!modification) continue;
          const { path, workingBefore, workingEdits } = modification;
          try {
            // oxlint-disable-next-line no-await-in-loop -- the committed text must be read from this repository's new commit before its edits can be synced; a mismatch skips the file
            const committedText = await call(commands.vcsFileAt(path, id));
            if (committedText?.replace(/\r\n?/g, "\n") !== file.prepared.text) continue;
            // oxlint-disable-next-line no-await-in-loop -- workspace edits are applied one file at a time with a project-change check
            await syncCommitEdits(path, workingBefore, workingEdits, projectIsOpen);
          } catch (error) {
            logConsole("info", `Before-commit edits skipped for ${baseName(path)}: ${errorMessage(error)}`);
          }
        }
      }
      return commits;
    },
    {
      onError: (message, error) => {
        const cancelled = isCancelled(error);
        if (cancelled && !commits.length) return true;
        const data = error instanceof IpcError ? error.data : null;
        if (draft.amendTarget && data?.type === "amendConflict" && projectIsOpen()) {
          offerAmendRecovery(data.commit, draft.amendTarget, projectIsOpen, () => {
            if (current()) finishCommitDraft(messageDraft, plan.included, clearMessage, partial);
            else if (projectIsOpen() && useCommit.getState().amendTarget === draft.amendTarget) void setAmend(false);
          });
          return true;
        }
        if (selection.repositories.length === 1 || session !== projectSession()) return cancelled;
        // Repositories are committed one after another: the ones before the failure keep their commit.
        const names = selection.repositories.map((repo) => repoName(repo.root));
        const done = names.slice(0, commits.length);
        const remaining = names.slice(done.length + (committing ? 1 : 0)).join(", ");
        const outcome = [
          committing ? stoppedText(names[done.length]!, done) : completedText(done),
          remaining && tx`Not started in ${remaining}.`,
        ].filter(Boolean);
        if (cancelled) notify({ level: "info", title: tx`${txPart(title)} cancelled`, body: outcome.join("\n") });
        else
          notify({
            level: "error",
            title: done.length ? tx`${txPart(title)} partially failed` : tx`${txPart(title)} failed`,
            body: `${outcome.join("\n")}\n\n${tx(message)}`,
          });
        return true;
      },
      success: () => {
        const n = plan.included.length;
        const summary = firstLine(message);
        const several = selection.repositories.length;
        // Amended only where Git amended (a working copy's files are committed anew).
        const done = selection.repositories.some((r) => r.options.amend)
          ? several > 1
            ? n === 1
              ? tx`1 file amended in ${several} repositories`
              : tx`${n} files amended in ${several} repositories`
            : n === 1
              ? tx("1 file amended")
              : tx`${n} files amended`
          : several > 1
            ? n === 1
              ? tx`1 file committed in ${several} repositories`
              : tx`${n} files committed in ${several} repositories`
            : n === 1
              ? tx("1 file committed")
              : tx`${n} files committed`;
        const fallback = useVcs.getState().root;
        const revisions = committedRevisions(
          commits.flatMap(({ repo, id }) => {
            const root = repo ?? fallback;
            return root && vcsKindOf(root) === "subversion" ? [{ root, id }] : [];
          }),
          project?.root ?? null,
        );
        const result = revisions ? `${done} — ${revisions}` : done;
        return summary ? `${result}: ${summary}` : result;
      },
    },
  );
  if (testSelection?.enabled && testTargets.length && projectIsOpen()) startPostCommitTests(testTargets, testSelection);
  if (committed !== undefined) {
    holdCommitDraft(null);
    finishCommitDraft(messageDraft, plan.included, clearMessage, partial);
    void closeCommittedDiffs(plan.included.map((file) => file.path));
  } else if (selection.repositories.length > 1) {
    if (!commits.length) holdCommitDraft(held);
    else if (projectIsOpen() && useVcs.getState().root === messageDraft.root) {
      // The next Commit takes only what the remaining repositories still have to commit.
      const done = selection.repositories.slice(0, commits.length).map((repo) => repo.root);
      keepAmendFor(remaining);
      leaveOutOfNextCommit(messageDraft, filesOf(done), partial);
    }
  }
  // A Git commit moves HEAD, which reloads the Log; another system's working copy has no HEAD to watch.
  if (committed?.some(({ repo }) => vcsKindOf(repo ?? useVcs.getState().root) !== "git"))
    void reloadLog({ preserve: true });
  return committed;
}

function finishCommitDraft(
  draft: ReturnType<typeof captureCommitDraft>,
  included: readonly FileStatus[],
  clear: boolean,
  /** The included files committed without some of their blocks or lines. */
  partial: ReadonlySet<string>,
  message = draft.message,
) {
  rememberMessage(message, draft.root);
  keepMessageAfterCommit(message, clear, draft);
  if (useVcs.getState().root !== draft.root) return;
  leaveOutOfNextCommit(draft, included, partial);
  useCommit.setState({ checkResult: null });
}

/** What the user left out of a commit stays left out; only the committed changes start over. */
function leaveOutOfNextCommit(
  draft: ReturnType<typeof captureCommitDraft>,
  included: readonly FileStatus[],
  partial: ReadonlySet<string>,
) {
  const { dialogList, checks: userChecks, excludedHunks, excludedHunkLines } = useCommit.getState();
  const checks = remainingOverrides(userChecks, included);
  for (const { path } of included) {
    const committedInPart = partial.has(stripSlash(path));
    if (!committedInPart && !dialogList) continue;
    const check = userChecks.get(path);
    const newBlocks =
      excludedHunks.get(path) !== draft.excludedHunks.get(path) ||
      excludedHunkLines.get(path) !== draft.excludedHunkLines.get(path);
    // Left out of this commit, or since it started by a dialog reopened meanwhile. Blocks left out of
    // a file may not match its new HEAD, so all of the file stays out.
    if (check === "none" || (check === "hunks" && (committedInPart || newBlocks))) checks.set(path, "none");
  }
  useCommit.setState({
    checks,
    excludedHunks: remainingOverrides(excludedHunks, included),
    excludedHunkLines: remainingOverrides(excludedHunkLines, included),
  });
}

async function deleteMany(paths: string[], permanently: boolean) {
  const session = commandSession();
  if (session && !session.commands.includes("fs_delete_many")) return null;
  const request = nextRequestId();
  let cancelled = false;
  const task = {
    id: `vcs-delete-${request}`,
    title: tx("Delete"),
    message: null,
    fraction: null,
    cancel: () => {
      cancelled = true;
      void commands.cancelRequest(request);
    },
  };
  upsertTaskSoon({ ...task, done: false });
  try {
    const errors = await call(commands.fsDeleteMany(paths, permanently, request));
    return errors.map((error) => (error ? { error: new IpcError(error) } : { value: null }));
  } catch (error) {
    // The desktop advertises its own command list. Only a missing method guarantees nothing ran.
    if (
      session &&
      commandSession() === session &&
      error instanceof IpcError &&
      (error.kind === "protocol" || error.kind === "unavailable") &&
      error.message.includes("command fs_delete_many is not available remotely")
    )
      return cancelled ? [] : null;
    throw error;
  } finally {
    upsertTaskSoon({ ...task, done: true });
  }
}

/** Delete… in the Changes view: moves the files to the Trash (a tracked file then shows as deleted). */
export async function deleteFiles(paths: readonly string[]) {
  if (!paths.length) return;
  const session = commandSession();
  const question = paths.length === 1 ? tx`Delete '${baseName(paths[0]!)}'?` : tx`Delete ${paths.length} items?`;
  const trash = await hostTrash();
  if (commandSession() !== session) return;
  const permanently = trash === "none";
  const ok = await confirmDialog({
    title: "Delete",
    okLabel: "Delete",
    danger: true,
    message: (
      <>
        {question}
        {deleteNotice(trash).map((line) => (
          <Fragment key={line}>
            <br />
            {line}
          </Fragment>
        ))}
      </>
    ),
  });
  if (!ok || commandSession() !== session) return;
  await runOp(
    "Delete",
    async () => {
      const thaw = freezeLocalChanges();
      const { deleted, failed } = await deleteToTrash(
        paths,
        (path, permanent) => call(commands.fsDelete(path, permanent)),
        permanently,
        deleteMany,
      ).finally(() => {
        thaw();
        scheduleRefresh(0);
      });
      if (deleted.length) notifyFileOperation({ kind: "deleted", paths: deleted.map((item) => item.path) });
      if (failed.length)
        throw new Error(failed.map(({ path, error }) => `${baseName(path)}: ${errorMessage(error)}`).join("\n"));
    },
    { refresh: false },
  );
}

// Git stores an empty placeholder for intent-to-add. Restoring it would overwrite the working file.
function rollbackKind(file: FileStatus) {
  return isIntentToAdd(file) && hasIndex(file.path) ? "added" : effectiveKind(file);
}

/**
 * Paths to unstage and to discard for Rollback. A staged rename rolls back both
 * sides (the old file is restored); added files become unversioned after
 * unstaging and are only deleted when asked to.
 */
export function rollbackPlan(
  files: readonly FileStatus[],
  deleteAdded: boolean,
): { unstage: string[]; discard: string[] } {
  const unstage: string[] = [];
  const discard: string[] = [];
  for (const f of files) {
    const path = stripSlash(f.path);
    const from = f.staged === "renamed" ? renamedFromPath(f) : null;
    const added = rollbackKind(f) === "added";
    // Git removes the index entry first. An indexless working copy only needs unstage to keep the file.
    if (f.staged || (added && (hasIndex(path) || !deleteAdded))) unstage.push(path, ...(from ? [from] : []));
    if (from) discard.push(path, from);
    else if (!added || deleteAdded) discard.push(path);
  }
  return { unstage, discard };
}

export function showRollbackDialog(files: FileStatus[], onDone?: () => void, scope: "all" | "unstaged" = "all") {
  if (!files.length) {
    notifications().notify({ group: "vcs", level: "info", title: "No changes to roll back" });
    onDone?.();
    return;
  }
  openDialog((close) => <RollbackDialog files={files} onClose={close} onDone={onDone} scope={scope} />);
}

function RollbackDialog({
  files,
  onClose,
  onDone,
  scope,
}: {
  files: FileStatus[];
  onClose: () => void;
  onDone?: () => void;
  scope: "all" | "unstaged";
}) {
  const [selected, setSelected] = useState(() => new Set(files.map((f) => f.path)));
  const [deleteAdded, setDeleteAdded] = useState(false);
  const [restoreCheckouts, setRestoreCheckouts] = useState(true);
  const [submodules, setSubmodules] = useState<Awaited<ReturnType<typeof inspectSubmoduleRollback>> | null>(null);
  useEffect(() => {
    let live = true;
    void inspectSubmoduleRollback(files, useVcs.getState().roots, scope).then((plans) => {
      if (live) setSubmodules(plans);
    });
    return () => {
      live = false;
    };
  }, [files, scope]);
  const visible = files.filter((file) => {
    const plan = submodules?.get(file.path);
    return !plan || plan.indexPaths.length || plan.worktree.length;
  });
  const selectedFiles = visible.filter((file) => selected.has(file.path));
  const checkout = restoreCheckouts || scope === "unstaged";
  const selectedWorktrees = selectedFiles.flatMap((file) => submodules?.get(file.path)?.worktree ?? []);
  const selectedCheckouts = selectedWorktrees.filter((worktree) => !worktree.missing).map((worktree) => worktree.path);
  const chosen = selectedFiles.filter((file) => {
    const plan = submodules?.get(file.path);
    return !plan || plan.indexPaths.length || (checkout && plan.worktree.length);
  });
  const normal = chosen.filter((file) => !submodules?.has(file.path));
  const addedFiles = normal.some((file) => rollbackKind(file) === "added");
  const counts = { added: 0, modified: 0, deleted: 0 };
  for (const file of chosen) {
    const kind = scope === "unstaged" ? file.unstaged : rollbackKind(file);
    counts[kind === "added" || kind === "deleted" ? kind : "modified"]++;
  }
  const { added, modified, deleted } = counts;
  const cancel = () => {
    onClose();
    onDone?.();
  };
  const run = async () => {
    if (!submodules || !chosen.length) return;
    onClose();
    try {
      await runOp(
        tx("Rollback"),
        async () => {
          const gitlinks = new Set<string>();
          for (const file of chosen) {
            const plan = submodules.get(file.path);
            if (!plan) continue;
            for (const path of plan.indexPaths) gitlinks.add(path);
            if (checkout) for (const { path } of plan.worktree) gitlinks.add(path);
          }
          const savePaths = new Set(
            scope === "unstaged" ? normal.filter((file) => file.unstaged !== "deleted").map((file) => file.path) : [],
          );
          if (checkout && selectedCheckouts.length) {
            const open = maybeEditorService()?.openPaths?.() ?? [];
            for (const path of open) {
              if (selectedCheckouts.some((root) => path.startsWith(root + "/"))) savePaths.add(path);
            }
          }
          for (const path of savePaths) {
            // oxlint-disable-next-line no-await-in-loop -- each document is attached, saved and released in sequence to keep editor state consistent before rollback
            const document = await attachDocument(path).catch(() => null);
            try {
              // oxlint-disable-next-line no-await-in-loop -- dirty documents are saved one at a time before the rollback reads them
              if (document?.dirty()) await document.save({ exact: true });
            } finally {
              document?.release();
            }
          }
          if (scope === "unstaged") {
            if (normal.length) await call(commands.vcsRestoreUnstaged(normal.map((file) => stripSlash(file.path))));
          } else if (normal.length) {
            const { unstage, discard } = rollbackPlan(normal, deleteAdded);
            await saveAll();
            if (unstage.length) await call(commands.vcsUnstage(unstage));
            if (discard.length) await call(commands.vcsDiscard(discard));
          }
          if (gitlinks.size) {
            await call(commands.vcsRollbackSubmodules([...gitlinks], scope === "all" ? "head" : "index", checkout));
          }
        },
        {
          refresh: false,
          success: chosen.length === 1 ? tx("Rolled back 1 file") : tx`Rolled back ${chosen.length} files`,
        },
      );
      await refreshNow();
    } finally {
      onDone?.();
    }
  };
  return (
    <Dialog
      open
      title={scope === "unstaged" ? "Rollback Unstaged Changes" : "Rollback Changes"}
      onClose={cancel}
      className={rollbackStyles.dialog}
      width={540}
      minWidth={320}
      minHeight={240}
      resizable="both"
      buttons={[
        { label: "Rollback", role: "default", disabled: !submodules || !chosen.length, onClick: () => void run() },
        { label: "Close", role: "cancel" },
      ]}
    >
      <div className={rollbackStyles.content}>
        <FileChecklist
          files={visible}
          selected={selected}
          onChange={setSelected}
          label="Files to roll back"
          className={rollbackStyles.tree}
          diffSide={scope === "unstaged" ? "unstaged" : undefined}
        />
        <div className={rollbackStyles.summary} role="status">
          {!chosen.length && <T>No files selected</T>}
          {added > 0 && <span className={rollbackStyles.added}>{tx`${added} added`}</span>}
          {modified > 0 && <span className={rollbackStyles.modified}>{tx`${modified} modified`}</span>}
          {deleted > 0 && <span className={rollbackStyles.deleted}>{tx`${deleted} deleted`}</span>}
        </div>
        {scope === "all" && (
          <Checkbox
            checked={addedFiles && deleteAdded}
            disabled={!addedFiles}
            onChange={setDeleteAdded}
            label="Delete local copies of added files"
          />
        )}
        {scope === "all" && selectedWorktrees.length > 0 && (
          <Checkbox
            checked={restoreCheckouts}
            onChange={setRestoreCheckouts}
            label="Restore selected submodule checkouts"
          />
        )}
        {visible.length < files.length && (
          <p className={rollbackStyles.warning}>
            <T>Select changed files inside a submodule to roll back its local edits.</T>
          </p>
        )}
        {normal.length > 0 && (
          <p className={rollbackStyles.warning}>
            {scope === "unstaged" ? (
              <T>Rollback replaces the selected files with their staged versions.</T>
            ) : (
              <T>Rollback discards uncommitted changes in the selected files.</T>
            )}
          </p>
        )}
        {checkout && selectedCheckouts.length > 0 && (
          <p className={rollbackStyles.warning}>
            <T>Restoring a submodule checkout may detach its HEAD. Git preserves conflicting local edits.</T>
          </p>
        )}
        {checkout && selectedWorktrees.some((worktree) => worktree.missing) && (
          <p className={rollbackStyles.warning}>
            <T>
              Rollback recreates missing submodule directories. Initialize those submodules to populate their files.
            </T>
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** Puts unversioned files under version control (`git add`, `svn add`). */
export async function addToVcs(paths: readonly string[]) {
  const status = useVcs.getState().status;
  const targets = addToVcsTargets(paths, status);
  // Git hides an ignored file from the status list, so Add finds nothing to do and says the file is
  // already tracked. IDEA names the ignored ones, asks, and force-adds them; do the same.
  const hidden = unlistedSelections(paths, status);
  const ignored = hidden.length ? ignoredAddTargets(hidden, await ignoredFilesQuietly()) : [];
  if (!targets.length && !ignored.length) {
    notifications().notify({
      group: "vcs",
      level: "info",
      title: "Nothing to add: the files are already under version control",
    });
    return;
  }
  const forced = ignored.length && (await confirmIgnoredAdd(ignored)) ? ignored : [];
  const project = useProject.getState().project;
  const byRepo = new Map<string | null, string[]>();
  for (const path of targets) {
    const repo = repoOf(path);
    const group = byRepo.get(repo);
    if (group) group.push(path);
    else byRepo.set(repo, [path]);
  }
  // A locked index in one repository must not skip the remaining repositories.
  for (const [repo, files] of byRepo) {
    if (useProject.getState().project !== project) return;
    const { roots, kinds } = useVcs.getState();
    const action = addFilesTitle(files.length, vcsNameOf(files, roots, kinds));
    const title = repo && byRepo.size > 1 ? `${repoName(repo)}: ${action}` : action;
    // oxlint-disable-next-line no-await-in-loop -- staging runs per repository with a project-change check so a locked index in one does not skip the others
    await runOp(title, () => call(commands.vcsStage(files)), { refresh: false });
  }
  if (forced.length) {
    if (useProject.getState().project !== project) return;
    const { roots, kinds } = useVcs.getState();
    const title = addFilesTitle(forced.length, vcsNameOf(forced, roots, kinds));
    await runOp(title, () => call(commands.vcsStageForced(forced)), { refresh: false });
  }
  void refreshNow();
}

/** The ignored list only ever adds a choice to Add: a host that cannot answer it gets the plain Add. */
async function ignoredFilesQuietly(): Promise<FileStatus[]> {
  try {
    return await call(commands.vcsIgnoredFiles());
  } catch {
    return [];
  }
}

/** Names the ignored paths and asks before git's `-f`: adding them is the user's explicit call. */
async function confirmIgnoredAdd(paths: readonly string[]): Promise<boolean> {
  const { root, roots, kinds } = useVcs.getState();
  const system = vcsNameOf(paths, roots, kinds);
  const shown = paths.slice(0, 10).map((p) => relTo(rootOf(p, roots) ?? root ?? "", p));
  if (paths.length > shown.length) shown.push("…");
  return confirmDialog({
    title: tx`Add Ignored Files to ${system}`,
    message: `${tx`These files are ignored by .gitignore. Add them anyway?`}\n${shown.join("\n")}`,
    okLabel: "Add",
  });
}

export async function stageWithoutContent(paths: readonly string[]) {
  const targets = addToVcsTargets(paths, useVcs.getState().status);
  if (targets.length) await runOp(tx("Stage Without Content"), () => call(commands.vcsStageWithoutContent(targets)));
}

export async function stageAllChanges(includeUntracked: boolean) {
  const project = useProject.getState().project;
  await runOp(includeUntracked ? tx("Stage All") : tx("Stage All Tracked"), async () => {
    await saveAll();
    if (useProject.getState().project !== project) return;
    const status = await call(commands.vcsStatus());
    if (useProject.getState().project !== project) return;
    const paths = bulkStagePaths(status, includeUntracked);
    if (paths.length) await call(commands.vcsStage(paths));
  });
}

export async function stashSilently() {
  const project = useProject.getState().project;
  await runOp(tx("Stash Silently"), async () => {
    await saveAll();
    if (useProject.getState().project !== project) return;
    const status = await call(commands.vcsStatus());
    const stashed: string[] = [];
    for (const root of stashableRoots(status, useVcs.getState().roots)) {
      if (useProject.getState().project !== project) return;
      const name = repoName(root);
      // oxlint-disable-next-line no-await-in-loop -- stashes are pushed one repository at a time with a project-change check; the stashed list is accumulated in order
      const result = await runOp(
        tx`Stash changes in ${name}`,
        () => call(commands.vcsStashPush(root, null, false, false, null)),
        { refresh: false },
      );
      if (result !== undefined) stashed.push(name);
    }
    if (!stashed.length || useProject.getState().project !== project) return;
    void loadStashes().catch(() => undefined);
    notifications().notify({
      group: "vcs",
      userInitiated: true,
      level: "info",
      title: tx("Changes stashed"),
      body: stashed.join(", "),
      actions: [{ label: tx("Show Stashes"), run: () => void executeAction("vcs.showStashes") }],
    });
  });
}

/**
 * Stash Changes dialog: message, Keep index (staged changes stay), include untracked files.
 * `repo`: the repository it starts on; selected `paths` stash in the repositories holding them.
 */
/** The repository a stash starts in: the selected one when it is Git's, else the first Git one. */
function stashRepo(): string | null {
  return rootOfKind(currentRepo());
}

export function stashChanges(paths: readonly string[] = [], repo = stashRepo()): Promise<void> {
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <StashDialog
        initialRepo={repo}
        pickRepo={!paths.length}
        onDone={async (r) => {
          close();
          if (r) {
            await saveAll();
            await runOp(
              tx("Stash changes"),
              () =>
                call(
                  commands.vcsStashPush(
                    r.repo,
                    r.message || null,
                    r.includeUntracked,
                    r.keepIndex,
                    paths.length ? [...paths] : null,
                  ),
                ),
              { success: tx("Changes stashed") },
            );
            void loadStashes().catch(() => undefined);
          }
          resolve();
        }}
      />
    ));
  });
}

function StashDialog({
  initialRepo,
  pickRepo,
  onDone,
}: {
  initialRepo: string | null;
  pickRepo: boolean;
  onDone: (r: { repo: string | null; message: string; keepIndex: boolean; includeUntracked: boolean } | null) => void;
}) {
  const [repo, setRepo] = useState(initialRepo);
  const [message, setMessage] = useState("");
  const [keepIndex, setKeepIndex] = useState(false);
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const showRepo = useVcs((s) => pickRepo && s.roots.length > 1);
  const branch = useBranchInfo(repo)?.head ?? null;
  const messageId = useId();
  const submit = () => onDone({ repo, message: message.trim(), keepIndex, includeUntracked });
  return (
    <Dialog
      open
      title="Stash"
      onClose={() => onDone(null)}
      width={440}
      buttons={[
        { label: "Create Stash", role: "default", onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={`${styles.form} ${styles.stashForm}`}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {showRepo && (
          <div className={styles.stashRepo}>
            <T>Repository:</T>
            <RepoPicker repo={repo} onChange={setRepo} />
          </div>
        )}
        {branch && <div className={styles.stashBranch}>{tx`Current branch: ${branch}`}</div>}
        <div className={styles.stashMessage}>
          <label htmlFor={messageId}>
            <T>Message:</T>
          </label>
          <textarea
            id={messageId}
            className={styles.textarea}
            data-autofocus
            aria-label={tx("Message")}
            placeholder={tx("WIP")}
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>
        <div className={styles.stashOptions}>
          <Checkbox checked={keepIndex} onChange={setKeepIndex} label="Keep index" />
          <Checkbox checked={includeUntracked} onChange={setIncludeUntracked} label="Include untracked files" />
        </div>
      </form>
    </Dialog>
  );
}

export interface UnstashOptions {
  index: number;
  /** Drop the stash after applying it. */
  pop: boolean;
  /** Also restore what was staged. */
  reinstateIndex: boolean;
  /** Apply on a new branch created at the stash's base commit (implies pop and reinstate index). */
  branch: string | null;
}

/** What an unstash does, for its progress title and success message. */
export function unstashTitles(o: UnstashOptions): { title: string; success: string } {
  const ref = `stash@{${o.index}}`;
  if (o.branch)
    return { title: tx`Unstash ${ref} as branch ${o.branch}`, success: tx`Unstashed ${ref} on branch ${o.branch}` };
  return o.pop
    ? { title: tx`Pop ${ref}`, success: tx`Unstashed ${ref}` }
    : { title: tx`Apply ${ref}`, success: tx`Applied ${ref}` };
}

async function unstash(stash: Stash, options: Omit<UnstashOptions, "index">, repo: string | null) {
  const project = useProject.getState().project?.root;
  await saveAll();
  if (project !== useProject.getState().project?.root) return;
  const completed = await runOp(
    unstashTitles({ ...options, index: stash.index }).title,
    () => call(commands.vcsStashApply(repo, stash, options.pop, options.reinstateIndex, options.branch)),
    {
      success: ({ outcome, index }) => (outcome.kind === "done" ? unstashTitles({ ...options, index }).success : ""),
    },
  );
  if (completed?.outcome.kind === "conflicts") {
    await refreshNow();
    if (project !== useProject.getState().project?.root) return;
    void executeAction("vcs.resolveConflicts", {
      repo: completed.outcome.repository,
      index: completed.index,
      message: stash.message,
    } satisfies UnstashConflictContext);
  }
  void loadStashes().catch((e) => logConsole("err", String(e)));
}

export function applyStash(stash: Stash, pop: boolean, repo = currentRepo()) {
  return unstash(stash, { pop, reinstateIndex: false, branch: null }, repo);
}

/** Unstash Changes dialog: pick a stash; Pop, Reinstate index, or As new branch; view or drop it. */
export function showUnstashDialog(index = 0, repo = rootOfKind(currentRepo())) {
  openDialog((close) => <UnstashDialog initial={index} repo={repo} onClose={close} />);
}

export function showUnstashAsDialog(stash: Stash, repo: string | null) {
  openDialog((close) => <UnstashDialog initial={stash.index} repo={repo} fixed={stash} onClose={close} />);
}

function UnstashDialog({
  initial,
  repo: initialRepo,
  fixed,
  onClose,
}: {
  initial: number;
  repo: string | null;
  fixed?: Stash;
  onClose: () => void;
}) {
  const id = useId();
  const [{ repo, index }, setSelection] = useState({ repo: initialRepo, index: initial });
  const roots = useVcs((s) => s.roots);
  const projectRoot = useVcs((s) => s.root);
  const root = repo ?? roots[0] ?? projectRoot;
  const head = useBranchInfo(repo);
  const branches = useBranches(repo);
  const currentBranch = head?.head ?? (head?.headCommit ? tx("Detached HEAD") : "—");
  const [loaded, setLoaded] = useState<{ repo: string | null; tick: number; stashes: Stash[] } | null>(null);
  const [tick, setTick] = useState(0);
  const [dropping, setDropping] = useState(false);
  const stashes = loaded?.repo === repo ? loaded.stashes : null;
  const loading = !fixed && (stashes === null || loaded?.tick !== tick);
  useEffect(() => {
    if (fixed) return;
    let live = true;
    void call(commands.vcsStashes(repo))
      .then((stashes) => live && setLoaded({ repo, tick, stashes }))
      .catch((e) => {
        if (live) setLoaded({ repo, tick, stashes: [] });
        logConsole("err", String(e));
      });
    return () => {
      live = false;
    };
  }, [repo, tick, fixed]);
  const [pop, setPop] = useState(false);
  const [reinstateIndex, setReinstateIndex] = useState(false);
  const [branch, setBranch] = useState("");
  const asBranch = branch.trim();
  const branchError = asBranch ? validateBranchName(asBranch, false, branches) : null;
  const chosen = fixed ?? stashes?.find((s) => s.index === index) ?? stashes?.[0];
  const ready = !!chosen && !loading && !dropping;
  const chooseRepo = (next: string) => {
    if (root === next || dropping) return;
    setSelection({ repo: next, index: 0 });
    setLoaded(null);
    setBranch("");
  };
  const view = () => {
    if (!ready || !chosen) return;
    void executeAction("vcs.stash.showChanges", { ...chosen, repo });
  };
  const drop = async () => {
    if (!ready || !chosen || !stashes) return;
    setDropping(true);
    try {
      const next = await dropStash(chosen, repo);
      if (next === undefined) return;
      if (next !== null) {
        setSelection((selection) => (selection.repo === repo ? { repo, index: next } : selection));
      }
      setTick((n) => n + 1);
    } finally {
      setDropping(false);
    }
  };
  const clear = async () => {
    if (loading || dropping || !stashes?.length) return;
    setDropping(true);
    try {
      if (!(await clearStashes(repo))) return;
      setSelection((selection) => (selection.repo === repo ? { repo, index: 0 } : selection));
      setTick((n) => n + 1);
    } finally {
      setDropping(false);
    }
  };
  const submit = () => {
    if (!ready || !chosen || branchError) return;
    onClose();
    void unstash(chosen, { pop, reinstateIndex, branch: asBranch || null }, repo);
  };
  return (
    <Dialog
      open
      title={fixed && repo ? tx`Unstash Changes in ${repoName(repo)}` : "Unstash Changes"}
      onClose={onClose}
      width={600}
      buttons={[
        {
          label: asBranch ? "Create Branch" : pop ? "Pop Stash" : "Apply Stash",
          role: "default",
          disabled: !ready || !!branchError,
          onClick: submit,
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={unstashStyles.form}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {roots.length > 1 && !fixed ? (
          <>
            <label className={unstashStyles.label} htmlFor={`${id}-repo`}>
              <T>Repository:</T>
            </label>
            <RepoPicker id={`${id}-repo`} repo={repo} onChange={chooseRepo} />
          </>
        ) : (
          <>
            <span className={unstashStyles.label}>
              <T>Repository:</T>
            </span>
            <span className={unstashStyles.fact}>{root ? repoName(root) : "—"}</span>
          </>
        )}
        <span className={unstashStyles.label}>
          <T>Current branch:</T>
        </span>
        <span className={unstashStyles.fact} title={currentBranch}>
          {currentBranch}
        </span>
        {fixed ? (
          <div className={unstashStyles.options}>{fixed.message}</div>
        ) : (
          <>
            <span className={unstashStyles.listLabel} id={`${id}-stashes`}>
              <T>Stashes:</T>
            </span>
            <div className={unstashStyles.stashPanel}>
              <div
                className={unstashStyles.stashes}
                role="radiogroup"
                aria-labelledby={`${id}-stashes`}
                aria-busy={loading || dropping}
              >
                {stashes?.length ? (
                  stashes.map((stash) => {
                    const name = `stash@{${stash.index}}: ${stash.message}`;
                    return (
                      <Radio
                        key={stash.index}
                        className={unstashStyles.stash}
                        name={`${id}-stash`}
                        checked={chosen?.index === stash.index}
                        disabled={loading || dropping}
                        onChange={() => setSelection({ repo, index: stash.index })}
                        label={
                          <span className={unstashStyles.stashText} title={name}>
                            {name}
                          </span>
                        }
                      />
                    );
                  })
                ) : (
                  <div className={unstashStyles.status}>
                    <T>{stashes === null ? "Loading…" : "No stashes"}</T>
                  </div>
                )}
              </div>
              <div className={unstashStyles.actions}>
                <Button disabled={!ready} onClick={view}>
                  Show Changes
                </Button>
                <Button disabled={!ready} onClick={() => void drop()}>
                  Drop Stash
                </Button>
                <Button disabled={!ready} onClick={() => void clear()}>
                  Clear Stashes…
                </Button>
              </div>
            </div>
          </>
        )}
        <div className={unstashStyles.options}>
          <Checkbox checked={pop || !!asBranch} disabled={!!asBranch} onChange={setPop} label="Pop stash" />
          <Checkbox
            checked={reinstateIndex || !!asBranch}
            disabled={!!asBranch}
            onChange={setReinstateIndex}
            label="Reinstate index"
          />
        </div>
        <label className={unstashStyles.label} htmlFor={`${id}-branch`}>
          <T>As new branch:</T>
        </label>
        <Input
          id={`${id}-branch`}
          mono
          aria-invalid={!!branchError}
          aria-describedby={branchError ? `${id}-branch-error` : undefined}
          aria-label={tx("As new branch")}
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
        />
        {branchError && (
          <div id={`${id}-branch-error`} className={`${unstashStyles.options} ${styles.error}`} role="alert">
            {tx(branchError)}
          </div>
        )}
      </form>
    </Dialog>
  );
}

/** Returns the removed index, null after a failed drop, or undefined on cancellation. */
export async function dropStash(stash: Stash, repo = currentRepo()): Promise<number | null | undefined> {
  const project = useProject.getState().project?.root;
  const ref = `stash@{${stash.index}}`;
  const { message } = stash;
  const ok = await confirmDialog({
    title: "Drop Stash",
    message: message ? tx`Drop ${ref} “${message}”? This cannot be undone.` : tx`Drop ${ref}? This cannot be undone.`,
    okLabel: "Drop",
    danger: true,
  });
  if (!ok || project !== useProject.getState().project?.root) return;
  const removed = await runOp(tx`Drop ${ref}`, () => call(commands.vcsStashDrop(repo, stash)), {
    success: (index) => tx`Dropped ${`stash@{${index}}`}`,
  });
  void loadStashes().catch((e) => logConsole("err", String(e)));
  return removed ?? null;
}

export async function clearStashes(repo: string | null): Promise<boolean> {
  const project = useProject.getState().project?.root;
  const repository = repo ? repoName(repo) : null;
  const confirmed = await confirmDialog({
    title: "Clear Stashes",
    message: repository
      ? tx`Clear all stashes in ${repository}? This cannot be undone.`
      : tx("Clear all stashes in this repository? This cannot be undone."),
    okLabel: "Clear",
    danger: true,
  });
  if (!confirmed || project !== useProject.getState().project?.root) return false;
  const result = await runOp(tx("Clear Stashes"), () => call(commands.vcsStashClear(repo)), {
    success: tx("Stashes cleared"),
  });
  if (result === undefined) return false;
  void loadStashes().catch((e) => logConsole("err", String(e)));
  return true;
}
