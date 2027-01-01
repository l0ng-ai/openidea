/**
 * Running git operations: error reporting, console output, network ops with
 * progress / cancellation, and writing text back into working files.
 */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { BranchUpdate, FetchRemoteResult, GitOperation, RemoteOp, RequestId, RewrittenCommit } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { t, tx, txPart, txTemplate } from "@/platform/i18n";
import { AnsiStream, stripAnsi, type Span } from "@/ui/ansi";
import { call, commands, IpcError, isCancelled, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { attachDocument, editorsFor, type TextEditorHandle } from "@/editor/api";
import {
  maybeEditorService,
  notifications,
  toolWindowService,
  type NotificationService,
} from "@/workbench/contributions";
import { cancelTask, upsertTaskSoon, useTasks } from "@/workbench/tasks";
import { progressFraction } from "./model";
import { saveDiffWindows } from "./diffWindowSave";
import { flushChangelists } from "./changelists";
import { pushHistoryRepo, rememberPushTarget } from "./pushHistory";
import { describePush, formatPushOutcomes, partialPushReport, pushedCommits, type RepoPushOutcome } from "./pushReport";
import { cancelIncomingCheck } from "./incomingRequest";
import { trackMergeCompletion } from "./mergeCompletion";
import { githubHttpsFailureHelp } from "./githubHttpsFailure";
import {
  beginGitWork,
  conflictedFiles,
  currentRepo,
  freezeLocalChanges,
  refreshNow,
  repoName,
  repoOf,
  useVcs,
  vcsKindOf,
} from "./store";
import { errorMessage } from "./errorMessage";

export { errorMessage };

// ---------------------------------------------------------------------------
// Console (Git tool window → Console tab)

export type ConsoleKind = "cmd" | "out" | "err" | "info";
export interface ConsoleLine {
  id: number;
  time: number;
  kind: ConsoleKind;
  /** The line without escape sequences (copying, searching). */
  text: string;
  /** Its coloured runs, when the output had SGR colours (hook output). */
  spans?: Span[];
}

interface ConsoleState {
  lines: ConsoleLine[];
}

const MAX_LINES = 5000;
let lineSeq = 0;
export const useVcsConsole = create<ConsoleState>(() => ({ lines: [] }));

export function logConsole(kind: ConsoleKind, text: string) {
  const time = Date.now();
  // One stream per output, so a colour set on one line carries to the next.
  const ansi = new AnsiStream();
  const add = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((l, i, all) => l.length > 0 || (i > 0 && i < all.length - 1))
    .map((l): ConsoleLine => {
      if (!l.includes("\x1b")) return { id: ++lineSeq, time, kind, text: l };
      const spans = ansi.parse(l);
      return { id: ++lineSeq, time, kind, text: spans.map((s) => s.text).join(""), spans };
    });
  if (!add.length) return;
  useVcsConsole.setState((s) => {
    const lines = s.lines.concat(add);
    return { lines: lines.length > MAX_LINES ? lines.slice(lines.length - MAX_LINES) : lines };
  });
}

export function clearConsole() {
  useVcsConsole.setState({ lines: [] });
}

/** Feedback for an explicit Git command stays visible when background VCS notifications are muted. */
export function notify(n: Omit<Parameters<NotificationService["notify"]>[0], "group" | "userInitiated">) {
  // Hook output (linters, test runners) is often coloured; a balloon shows it as plain text.
  notifications().notify({
    ...n,
    body: typeof n.body === "string" ? stripAnsi(n.body) : n.body,
    group: "vcs",
    userInitiated: true,
  });
}

/** Outcome of an operation that runs one repository after another. */
export function completedText(completed: readonly string[]): string {
  const repositories = completed.join(", ");
  return completed.length ? tx`Completed in ${repositories}.` : "";
}

export function stoppedText(name: string, completed: readonly string[]): string {
  return [tx`Stopped in ${name}.`, completedText(completed)].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Local operations

export interface OpOptions<T> {
  /** Success balloon text. */
  success?: string | ((value: T) => string);
  /** Refresh status afterwards (default true). */
  refresh?: boolean;
  /** Extra actions on the error balloon. */
  errorActions?: (message: string) => Array<{ label: string; run: () => void }>;
  /** Don't show an error balloon (the caller handles it). */
  quiet?: boolean;
  /** Called with the failure message; returning true suppresses the error balloon. */
  onError?: (message: string, error: unknown) => boolean | Promise<boolean>;
}

let stageQueue: Promise<void> = Promise.resolve();

/** Serial only the index-writing `vcsStage` calls; the rest of each Git operation stays independent. */
export function stageInOrder<T>(task: () => Promise<T>): Promise<T> {
  const run = stageQueue.then(task, task);
  stageQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Runs `fn`, logging to the console and reporting failures. `undefined` on error. */
export async function runOp<T>(title: string, fn: () => Promise<T>, opts: OpOptions<T> = {}): Promise<T | undefined> {
  logConsole("cmd", title);
  const endWork = beginGitWork();
  try {
    const value = await fn();
    const msg = typeof opts.success === "function" ? opts.success(value) : opts.success;
    if (msg) {
      logConsole("info", msg);
      notify({ level: "info", title: msg });
    }
    return value;
  } catch (e) {
    const message = errorMessage(e);
    logConsole("err", message);
    const handled = opts.onError ? await opts.onError(message, e) : false;
    if (!opts.quiet && !handled)
      notify({
        level: "error",
        title: tx`${txPart(title)} failed`,
        body: message,
        actions: opts.errorActions?.(message),
      });
    return undefined;
  } finally {
    endWork();
    if (opts.refresh !== false) void refreshNow();
  }
}

/** Saves all documents so git sees the editor contents, and adds the paths it wrote to `written`. */
export async function saveAll(written?: Set<string>): Promise<void> {
  try {
    await saveDiffWindows(written);
  } catch (error) {
    notify({
      level: "error",
      title: tx("Could not save diff"),
      body: errorMessage(error),
    });
    throw error;
  }
  try {
    await maybeEditorService()?.saveAll({ written });
  } catch {
    // Saving is best effort; git then works on what is on disk.
  }
  await flushChangelists();
}

/** Refresh in Local Changes: unsaved edits are saved first, so the files they are in get listed. */
export async function refreshChanges(): Promise<void> {
  try {
    await saveAll();
  } catch {
    // Reported by `saveAll`; what is on disk is still read again.
  }
  await refreshNow();
}

export function startShelfBatch(targets: readonly (string | null)[], enabled = true) {
  // Shelving around an update is Git's: a Subversion working copy's update keeps its changes.
  const roots = targets.filter((root) => root === null || vcsKindOf(root) === "git");
  const id = enabled && roots.length > 1 ? crypto.randomUUID() : null;
  const project = useProject.getState().project;
  let finished: Promise<string | null> | undefined;
  async function restore(batch: string) {
    let error: string | null = null;
    await runOp("Restore shelved changes", () => call(commands.vcsFinishShelfBatch(batch, [...roots])), {
      refresh: false,
      errorActions: (message) => savedChangesActions([message]),
      onError: async (message) => {
        error = message;
        if (!(await stoppedOnConflicts())) return false;
        void executeAction("vcs.resolveConflicts");
        return true;
      },
    });
    return error;
  }
  return {
    id,
    finish: () => (finished ??= id && useProject.getState().project === project ? restore(id) : Promise.resolve(null)),
  };
}

// ---------------------------------------------------------------------------
// Network operations

const REMOTE_TITLE: Record<RemoteOp["op"], [string, string]> = {
  fetch: ["Fetching", "Fetch"],
  fetchRemote: ["Fetching", "Fetch"],
  fetchPushTarget: ["Fetching remote commits", "Fetch"],
  unshallow: ["Fetching full Git history", "Fetch Full History"],
  pull: ["Updating project", "Update"],
  updateProjectBranch: ["Updating project", "Update"],
  updateFiles: ["Updating files", "Update"],
  updateSubmodule: ["Updating project", "Update"],
  pullLfs: ["Pulling LFS objects", "Pull LFS Objects"],
  initSubmodules: ["Initializing submodules", "Initialize Submodules"],
  syncSubmodules: ["Syncing submodule URLs", "Sync Submodule URLs"],
  resetToUpstream: ["Updating project", "Update"],
  pullFrom: ["Pulling", "Pull"],
  push: ["Pushing", "Push"],
  pushSelected: ["Pushing", "Push"],
  forcePushRejected: ["Pushing", "Push"],
  deleteBranch: ["Deleting remote branch", "Delete remote branch"],
  pushBranch: ["Pushing", "Push"],
  pushTag: ["Pushing", "Push"],
  deleteRemoteTag: ["Deleting remote tag", "Delete remote tag"],
  deleteTagOnRemotes: ["Deleting remote tag", "Delete remote tag"],
};

let activeRemote: { taskId: string; cancel: () => void } | null = null;
/** Error message of the last failed remote operation (null after a success / cancel). */
let lastRemoteError: string | null = null;

export function lastRemoteFailure(): string | null {
  return lastRemoteError;
}

export function cancelRemote() {
  if (!activeRemote) return;
  const { taskId, cancel } = activeRemote;
  if (useTasks.getState().tasks.some((t) => t.id === taskId)) cancelTask(taskId);
  else cancel();
}

/** Every repository of the project (Fetch and Update Project act on all of them, as in IDEA). */
export function allRepos(): Array<string | null> {
  const roots = useVcs.getState().roots;
  return roots.length ? roots : [null];
}

/** [`allRepos`] that are Git repositories: fetch, push and stash are Git's (a working copy has none). */
export function gitRepos(): Array<string | null> {
  return allRepos().filter((repo) => vcsKindOf(repo) === "git");
}

/**
 * Runs fetch / pull / push with progress in the status bar and output in the console,
 * in each of `repos` (default: the selected repository) in turn.
 */
export async function runRemote(
  op: RemoteOp,
  detail?: string,
  repos: ReadonlyArray<string | null> = [currentRepo()],
  /** Failures the caller reports itself (e.g. a rejected push it goes on to update). */
  handled?: (error: unknown) => boolean,
): Promise<boolean> {
  const failures = await runRemoteRound(
    repos.map((repo) => ({ repo, op })),
    detail,
    { handled: handled && ((failures) => failures.length === 1 && handled(failures[0]!.error)) },
  );
  return failures?.length === 0;
}

export interface RemoteTarget<Op extends RemoteOp> {
  repo: string | null;
  op: Op;
  detail?: string;
  /** A submodule depends on its parent repository's update when both are selected. */
  parent?: string | null;
  /** A branch-menu pull updates a checked-out local branch only. */
  requireCurrentBranch?: boolean;
}

export interface RemoteFailure<Op extends RemoteOp> {
  target: RemoteTarget<Op>;
  error: unknown;
}

interface RemoteRoundOptions<Op extends RemoteOp> {
  handled?: (failures: RemoteFailure<Op>[]) => boolean;
  onPushResult?: (result: RepoPushOutcome) => void;
}

function isPush(op: RemoteOp) {
  return ["push", "pushSelected", "pushBranch", "forcePushRejected", "pushTag"].includes(op.op);
}

export function notifyPushResults(outcomes: readonly RepoPushOutcome[], showRepo: boolean) {
  const lines = formatPushOutcomes(outcomes, showRepo);
  const title = showRepo ? tx("Push successful") : (lines.shift() ?? tx("Push successful"));
  notify({ level: "info", key: "vcs.remote", title, body: lines.join("\n") || undefined });
}

/**
 * Changes put aside around an operation that could not be brought back (the backend names where
 * they wait): an action that shows them, as IDEA's "Local changes were not restored" does.
 */
export function savedChangesActions(messages: readonly string[]): Array<{ label: string; run: () => void }> {
  const project = useProject.getState().project;
  const show = (label: string, action: string) => ({
    label,
    run: () => {
      if (useProject.getState().project === project) void executeAction(action);
    },
  });
  if (messages.some((m) => m.includes("uncommitted changes were saved to the shelf")))
    return [show("Show Shelf", "vcs.showShelf")];
  if (messages.some((m) => m.includes("uncommitted changes were saved to the Git stash")))
    return [show("Show Stash", "vcs.showStashes")];
  return [];
}

export function gitConsoleNotificationAction() {
  const project = useProject.getState().project;
  return {
    label: "Show Git Console",
    run: () => {
      if (useProject.getState().project === project) void executeAction("vcs.showConsole");
    },
  };
}

function pushedBranch(op: RemoteOp) {
  if (op.op === "forcePushRejected") {
    const { source, remote, target } = op.divergence;
    return { source, remote, target };
  }
  if (op.op === "pushSelected" && op.selection.branch && !op.selection.specialRef) {
    const { branch: source, remote, target } = op.selection;
    return { source, remote, target };
  }
  return null;
}

/**
 * A new channel for each command, all passing their lines to `onLine`: a channel ends with
 * the command it was given to, so the next repository's output would never arrive on it.
 */
function channelFor(onLine: (line: string) => void): () => Channel<string> {
  return () => new Channel<string>(onLine);
}

/** Runs one group under the same progress and cancellation, retaining each failed repository's error. */
export async function runRemoteRound<Op extends RemoteOp>(
  targets: readonly RemoteTarget<Op>[],
  detail?: string,
  options: RemoteRoundOptions<Op> = {},
): Promise<RemoteFailure<Op>[] | null> {
  const first = targets[0]?.op;
  if (!first) return [];
  if (useVcs.getState().remoteBusy) {
    notify({ level: "warning", title: "Another remote operation is in progress" });
    return null;
  }
  const [progressText, doneTitle] = REMOTE_TITLE[first.op];
  // As plain text, "Delete … failed" could be matched by the catalog's "Delete {name}".
  const failedTitle = doneTitle.startsWith("Delete ") ? tx`${txPart(doneTitle)} failed` : `${doneTitle} failed`;
  const isFetch = first.op === "fetch" || first.op === "fetchRemote";
  const project = useProject.getState().project;
  const state = useVcs.getState();
  const primary = state.roots[0] ?? state.root;
  const progressTitle = tx(progressText);
  const request = nextRequestId();
  const taskId = `vcs:${request}`;
  let cancelRequested = false;
  const cancel = () => {
    cancelRequested = true;
    void commands.cancelRequest(request);
  };
  activeRemote = { taskId, cancel };
  useVcs.setState({ remoteBusy: progressTitle });
  const thaw = isUpdate(first) ? freezeLocalChanges() : null;
  const task = (message: string | null, fraction: number | null, done: boolean) =>
    upsertTaskSoon({ id: taskId, title: progressTitle, message, fraction, done, cancel });
  task(detail ?? null, null, false);
  notify({
    level: "info",
    key: "vcs.remote",
    title: `${progressTitle}…`,
    body: detail,
    sticky: true,
    actions: [{ label: "Cancel", run: cancelRemote }],
  });
  let lastLine = "";
  const output = channelFor((line) => {
    logConsole("out", line);
    const text = line.trim();
    if (text && text !== "Done") lastLine = text;
    task(text || null, progressFraction(text), false);
  });
  const shelfBatch = startShelfBatch(
    targets.map((target) => target.repo),
    isUpdate(first),
  );
  try {
    const incoming = cancelIncomingCheck();
    if (incoming) await incoming;
    // Every repository is tried; the failures are reported together. A pull skips the
    // repositories that have nothing to pull from (detached HEAD, e.g. submodules; no upstream).
    const failures: RemoteFailure<Op>[] = [];
    const updated: UpdatedRange[] = [];
    // Files an update of a non-Git working copy (`svn update`) changed; it has no commit range.
    let workingCopyFiles = 0;
    // Their files and revisions: the update's Update Info tab (IntelliJ's UpdateInfoTree).
    const workingCopyUpdates: WorkingCopyUpdate[] = [];
    const pushed: RepoPushOutcome[] = [];
    const fetched: Array<FetchRemoteResult & { destination: string }> = [];
    let hasFetchReport = false;
    const recordPush = (repo: string | null, lines: string[]) => {
      const outcome = { repo, lines };
      pushed.push(outcome);
      options.onPushResult?.(outcome);
    };
    let detached = 0;
    const blocked = new Set<string>();
    for (const target of targets) {
      if (cancelRequested || useProject.getState().project !== project) break;
      const { repo, op } = target;
      const root = repo ?? primary;
      if (target.parent && blocked.has(target.parent)) {
        if (root) blocked.add(root);
        logConsole("info", tx`Skipped ${repoName(root ?? target.parent)} because its parent repository did not update`);
        continue;
      }
      const pushedTarget = root ? pushedBranch(op) : null;
      const historyRepo = pushedTarget && root ? pushHistoryRepo(root) : null;
      const rememberTarget = async () => {
        if (!pushedTarget || !historyRepo || !root || useProject.getState().project !== project) return;
        // Setting the upstream can make this destination the default during the push.
        await call(commands.vcsDefaultPushTarget(root, pushedTarget.source))
          .then((destination) => {
            const selection = destination?.selection;
            if (
              useProject.getState().project === project &&
              pushHistoryRepo(root) === historyRepo &&
              (selection?.remote !== pushedTarget.remote || selection.target !== pushedTarget.target)
            ) {
              rememberPushTarget(historyRepo, pushedTarget);
            }
          })
          .catch(() => undefined);
      };
      const name = targets.length > 1 && repo ? repoName(repo) : null;
      const command =
        op.op === "unshallow"
          ? "fetch --unshallow"
          : op.op === "forcePushRejected"
            ? "push --force-with-lease"
            : op.op === "pushBranch" || op.op === "pushSelected"
              ? "push"
              : op.op === "fetchPushTarget" || op.op === "fetchRemote"
                ? "fetch"
                : op.op === "pullFrom" || op.op === "updateProjectBranch"
                  ? "pull"
                  : op.op === "updateSubmodule"
                    ? "submodule update"
                    : op.op === "initSubmodules"
                      ? "submodule update --init --recursive"
                      : op.op === "syncSubmodules"
                        ? "submodule sync --recursive"
                        : op.op === "pullLfs"
                          ? "lfs pull"
                          : op.op;
      const description = target.detail ?? name ?? detail;
      // Update Project on a working copy of another system is its own update (`svn update`).
      const kind = vcsKindOf(root);
      const ownUpdate =
        kind !== "git" && (op.op === "updateProjectBranch" || op.op === "pull" || op.op === "updateFiles");
      const line = !ownUpdate ? `git ${command}` : kind === "subversion" ? "svn update" : "p4 sync";
      logConsole("cmd", `${line}${description ? ` (${description})` : ""}`);
      // A working copy has no branch or upstream to check.
      if (
        !ownUpdate &&
        (op.op === "updateProjectBranch" || (op.op === "pull" && !op.expectedBranch)) &&
        targets.length > 1
      ) {
        // oxlint-disable-next-line no-await-in-loop -- this check decides whether this target is skipped before the next command
        const info = await call(commands.vcsBranchInfo(repo)).catch(() => null);
        if (info && (!info.head || !info.upstream)) {
          logConsole("info", info.head ? "No upstream branch, skipped" : "Detached HEAD, skipped");
          continue;
        }
      }
      try {
        if (target.requireCurrentBranch) {
          // oxlint-disable-next-line no-await-in-loop -- the detached-HEAD check must settle before this pull is attempted
          const info = await call(commands.vcsBranchInfo(repo));
          if (!info.head) {
            detached++;
            logConsole("info", "Detached HEAD, skipped");
            continue;
          }
        }
        // oxlint-disable-next-line no-await-in-loop -- the "before" tip must be read before the remote command changes it
        const before = isUpdate(op) ? await publishedTip(repo, op) : null;
        // Older remote hosts return no push report. Only compare with a known upstream.
        let legacyPush: string | null = null;
        if (
          op.op === "push" ||
          op.op === "pushSelected" ||
          op.op === "forcePushRejected" ||
          (op.op === "pushBranch" && !op.target && !op.remote)
        ) {
          // oxlint-disable-next-line no-await-in-loop -- the upstream info is read before pushing so the fallback report is known
          const info = await call(commands.vcsBranchInfo(repo)).catch(() => null);
          const selection = op.op === "pushSelected" ? op.selection : null;
          const same =
            !selection ||
            (selection.revision === null &&
              selection.branch === info?.head &&
              `${selection.remote}/${selection.target}` === info.upstream);
          if (same && info?.upstream && info.ahead > 0) legacyPush = pushedCommits(info.ahead, info.upstream);
        }
        if (cancelRequested || useProject.getState().project !== project) break;
        const remoteOp =
          op.op === "fetchRemote" || (op.op === "fetch" && !op.background) ? { ...op, report: true } : op;
        // oxlint-disable-next-line no-await-in-loop -- remote commands share one request and run in repository order
        const report = await call(commands.vcsRemote(repo, request, remoteOp, output(), shelfBatch.id));
        if (report && "remotes" in report) {
          hasFetchReport = true;
          const errors = report.remotes.flatMap((result) => {
            const { remote, error } = result;
            fetched.push({ ...result, destination: name ? `${name} / ${remote}` : remote });
            return error ? [{ ...error, message: `${remote}: ${error.message}` }] : [];
          });
          const firstError = errors[0];
          if (firstError)
            throw new IpcError({ ...firstError, message: errors.map(({ message }) => message).join("\n") });
        } else if (report && "updatedFiles" in report) {
          workingCopyFiles += report.updatedFiles;
          if (root) {
            workingCopyUpdates.push({
              root,
              files: report.items ?? [],
              from: report.fromRevision ?? null,
              to: report.toRevision ?? null,
            });
            // An external's files, at its own revision (the one it was at is not known).
            for (const external of report.externals ?? [])
              workingCopyUpdates.push({
                root: external.root,
                files: external.items,
                from: null,
                to: external.toRevision,
              });
          }
        } else if (report) recordPush(root, describePush(report));
        else if (isPush(op)) {
          const fallback = op.op === "pushTag" ? tx`Pushed tag ${op.tag} to ${op.remote}` : tx("Push successful");
          recordPush(root, [legacyPush ?? fallback]);
        }
        if (pushedTarget) {
          // oxlint-disable-next-line no-await-in-loop -- upstream bookkeeping must finish before the post-push tip is read
          await rememberTarget();
        }
        // oxlint-disable-next-line no-await-in-loop -- the "after" tip is read only after this repository's remote operation completes
        const after = before ? await publishedTip(repo, op) : null;
        if (before && after && before !== after) updated.push({ repo, from: before, to: after });
      } catch (e) {
        if (isCancelled(e)) throw e;
        const partial = partialPushReport(e);
        const message = errorMessage(e);
        if (partial) {
          recordPush(root, describePush(partial));
          // A conflicting tag can fail the command even when Git accepted the branch.
          const refused = message.split(/\r?\n/).filter((line) => line.startsWith("!\t"));
          if (
            pushedTarget &&
            refused.length > 0 &&
            refused.every((line) => /^!\t[^\t]*:refs\/tags\//.test(line)) &&
            partial.refs.some(
              (ref) => ref.reference === `refs/heads/${pushedTarget.target}` && ref.status !== "deleted",
            )
          ) {
            // oxlint-disable-next-line no-await-in-loop -- the push retry's upstream bookkeeping must finish in this iteration
            await rememberTarget();
          }
        }
        logConsole("err", message);
        if (root) blocked.add(root);
        failures.push({ target, error: e });
      }
    }
    const restoreError = await shelfBatch.finish();
    if (cancelRequested || useProject.getState().project !== project)
      throw new IpcError({ kind: "cancelled", message: "cancelled" });
    const pruned = fetched.flatMap(({ destination, pruned }) => {
      const refs = pruned.join(", ");
      return refs ? [tx`Pruned from ${destination}: ${refs}`] : [];
    });
    if (failures.length) {
      const describeFailures = (items: readonly RemoteFailure<Op>[]) =>
        items
          .map(({ target: { repo, op }, error }) => {
            const message =
              (op.op === "pull" && op.expectedBranch) || op.op === "updateSubmodule"
                ? txTemplate(errorMessage(error))
                : errorMessage(error);
            return targets.length > 1 && repo ? `${repoName(repo)}: ${message}` : message;
          })
          .join("\n");
      lastRemoteError = describeFailures(failures);
      const reported = options.handled?.(failures);
      if (!reported && isUpdate(first)) await refreshNow();
      if (useProject.getState().project !== project) throw new IpcError({ kind: "cancelled", message: "cancelled" });
      const conflictedRoots = new Set(!reported && isUpdate(first) ? conflictedFiles().map((f) => repoOf(f.path)) : []);
      const conflictRepos = new Set<string>();
      const remaining = failures.filter(({ target }) => {
        const root = target.repo ?? primary;
        if (!root || !conflictedRoots.has(root)) return true;
        conflictRepos.add(root);
        return false;
      });
      let mergeSessionRoot: string | null = null;
      if (conflictRepos.size) {
        // Only a normal merge the IDE started commits itself once its last conflict is resolved.
        const mergeRoots = new Set<string>();
        for (const { target } of failures) {
          const root = target.repo ?? primary;
          if (!root || !conflictRepos.has(root) || useVcs.getState().operations[root] !== "merge") continue;
          const op = target.op;
          const merge =
            op.op === "updateProjectBranch" || op.op === "pull"
              ? !op.rebase
              : op.op === "pullFrom"
                ? op.rebase !== true && !op.options.noCommit && !op.options.squash
                : false;
          if (merge) mergeRoots.add(root);
        }
        if (mergeRoots.size && project) {
          const session = await trackMergeCompletion([...mergeRoots], project, () => {});
          if (session && mergeRoots.size === conflictRepos.size) mergeSessionRoot = [...mergeRoots][0]!;
        }
      }
      if (conflictRepos.size)
        void executeAction(
          "vcs.resolveConflicts",
          mergeSessionRoot ? { mergeRepo: mergeSessionRoot } : { repositories: [...conflictRepos] },
        );
      if (reported || !remaining.length) {
        notifications().expire?.("vcs.remote");
      } else {
        const partial = remaining.some(({ error }) => !!partialPushReport(error));
        const message =
          partial && targets.length === 1
            ? tx("Git reported an error after publishing these changes.")
            : describeFailures(remaining);
        const successes = isFetch
          ? fetched.filter(({ error }) => !error).map(({ destination }) => tx`Fetched from ${destination}`)
          : formatPushOutcomes(pushed, targets.length > 1);
        const title = isFetch
          ? tx(successes.length ? "Fetch partially failed" : "Fetch failed")
          : successes.length
            ? tx("Push partially failed")
            : first.op === "unshallow"
              ? tx("Could not fetch full Git history")
              : failedTitle;
        const help = await githubHttpsFailureHelp(remaining.map(({ error }) => errorMessage(error)));
        if (cancelRequested || useProject.getState().project !== project)
          throw new IpcError({ kind: "cancelled", message: "cancelled" });
        const actions = [
          ...savedChangesActions(remaining.map(({ error }) => errorMessage(error))),
          ...(partial || isFetch ? [gitConsoleNotificationAction()] : []),
          ...(help ? [help.action] : []),
        ];
        notify({
          level: "error",
          key: "vcs.remote",
          title,
          body: successes
            .concat(
              first.op === "unshallow" || first.op === "forcePushRejected" || first.op === "fetchPushTarget"
                ? tx(message)
                : message,
            )
            .concat(pruned, help ? [help.message] : [])
            .join("\n"),
          actions: actions.length ? actions : undefined,
        });
      }
      if (!reported && isUpdate(first) && (updated.length || workingCopyFiles))
        await notifyUpdated(updated, "vcs.remote.updated", workingCopyFiles, workingCopyUpdates);
      return failures;
    }
    if (restoreError !== null) {
      lastRemoteError = restoreError;
      notifications().expire?.("vcs.remote");
      return null;
    }
    lastRemoteError = null;
    if (detached === targets.length) notify({ level: "info", key: "vcs.remote", title: "Nothing to update" });
    else if (isUpdate(first)) {
      await notifyUpdated(updated, "vcs.remote", workingCopyFiles, workingCopyUpdates);
      // An update that leaves conflicts and still succeeds (`svn update --accept postpone`; a
      // conflicted Git pull fails instead, above) opens the conflicts as a pull does.
      if (targets.some(({ repo }) => vcsKindOf(repo ?? primary) !== "git")) await refreshNow();
      const roots = new Set(targets.map(({ repo }) => repo ?? primary));
      const conflicted = new Set(
        conflictedFiles()
          .map((f) => repoOf(f.path))
          .filter((root): root is string => !!root && roots.has(root) && vcsKindOf(root) !== "git"),
      );
      if (conflicted.size) void executeAction("vcs.resolveConflicts", { repositories: [...conflicted] });
    } else if (pushed.length) {
      if (options.onPushResult) notifications().expire?.("vcs.remote");
      else notifyPushResults(pushed, targets.length > 1);
    } else {
      notify({
        level: "info",
        key: "vcs.remote",
        title: isFetch
          ? tx("Fetch successful")
          : first.op === "unshallow"
            ? tx("Full Git history fetched")
            : `${doneTitle} successful`,
        body: hasFetchReport ? pruned.join("\n") || undefined : lastLine && !/%/.test(lastLine) ? lastLine : undefined,
      });
    }
    return [];
  } catch (e) {
    const cancelled = isCancelled(e);
    const message = errorMessage(e);
    lastRemoteError = cancelled ? null : message;
    logConsole(cancelled ? "info" : "err", cancelled ? `${doneTitle} cancelled` : message);
    // The user asked for it: the progress balloon just goes away.
    if (cancelled) notifications().expire?.("vcs.remote");
    else {
      const actions = savedChangesActions([message]);
      notify({
        level: "error",
        key: "vcs.remote",
        title: failedTitle,
        body: message,
        actions: actions.length ? actions : undefined,
      });
    }
    return null;
  } finally {
    await shelfBatch.finish();
    thaw?.();
    task(null, 1, true);
    if (activeRemote?.taskId === taskId) {
      activeRemote = null;
      useVcs.setState({ remoteBusy: null });
      void refreshNow();
    }
  }
}

export type RepoBranchUpdate = BranchUpdate & {
  repo: string | null;
};

/**
 * Branches › Update Selected: fast-forwards `branches` of each repository (one fetch per
 * remote), with progress like `runRemote`. Null when it failed or was cancelled (a failure
 * is reported here); otherwise what happened to each branch, for the caller to report.
 */
export async function runBranchUpdates(
  branches: ReadonlyMap<string | null, readonly string[]>,
): Promise<RepoBranchUpdate[] | null> {
  if (useVcs.getState().remoteBusy) {
    notify({ level: "warning", title: "Another remote operation is in progress" });
    return null;
  }
  const progressTitle = tx("Updating branches");
  const project = useProject.getState().project;
  const key = "vcs.branch-update";
  const request = nextRequestId();
  const taskId = `vcs:${request}`;
  useVcs.setState({ remoteBusy: progressTitle });
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void commands.cancelRequest(request);
  };
  activeRemote = { taskId, cancel };
  const task = (message: string | null, done: boolean) =>
    upsertTaskSoon({ id: taskId, title: progressTitle, message, fraction: done ? 1 : null, done, cancel });
  task(null, false);
  notify({
    level: "info",
    key,
    title: `${progressTitle}…`,
    sticky: true,
    actions: [{ label: "Cancel", run: cancelRemote }],
  });
  const output = channelFor((line) => {
    logConsole("out", line);
    task(line.trim() || null, false);
  });
  const results: RepoBranchUpdate[] = [];
  try {
    const incoming = cancelIncomingCheck();
    if (incoming) await incoming;
    for (const [repo, names] of branches) {
      if (cancelled || useProject.getState().project !== project) break;
      logConsole("cmd", `git update ${names.join(" ")}${repo && branches.size > 1 ? ` (${repoName(repo)})` : ""}`);
      try {
        // oxlint-disable-next-line no-await-in-loop -- branch updates share one request and cancellation, so repositories run in turn
        const updates = await call(commands.vcsUpdateBranches(repo, request, [...names], output(), null));
        results.push(...updates.map((u) => ({ ...u, repo })));
      } catch (error) {
        if (isCancelled(error)) throw error;
        const message = errorMessage(error);
        logConsole("err", message);
        results.push(...names.map((branch) => ({ repo, branch, status: "failed" as const, message })));
      }
    }
    if (cancelled || useProject.getState().project !== project)
      throw new IpcError({ kind: "cancelled", message: "cancelled" });
    lastRemoteError = null;
    return results;
  } catch (e) {
    const cancelled = isCancelled(e);
    lastRemoteError = cancelled ? null : errorMessage(e);
    logConsole(cancelled ? "info" : "err", cancelled ? "Update cancelled" : errorMessage(e));
    if (cancelled) notifications().expire?.(key);
    else notify({ level: "error", key, title: "Update failed", body: errorMessage(e) });
    return null;
  } finally {
    task(null, true);
    if (activeRemote?.taskId === taskId) {
      activeRemote = null;
      useVcs.setState({ remoteBusy: null });
      void refreshNow();
    }
  }
}

interface UpdatedRange {
  repo: string | null;
  from: string;
  to: string;
}

/** Update Project and the operations that bring the branch up to date like it. */
const isUpdate = (op: RemoteOp) =>
  op.op === "pull" ||
  op.op === "pullFrom" ||
  op.op === "resetToUpstream" ||
  op.op === "updateProjectBranch" ||
  op.op === "updateFiles" ||
  op.op === "updateSubmodule";

async function stoppedOnConflicts(): Promise<boolean> {
  await refreshNow();
  return conflictedFiles().length > 0;
}

const headCommit = (repo: string | null) =>
  call(commands.vcsBranchInfo(repo)).then(
    (i) => i.headCommit,
    () => null,
  );

/**
 * Where the branch meets the branch it updates from (their merge base), the start and
 * end of what an update brought in: the incoming commits only, not the local ones a
 * rebase rewrites or the merge commit. HEAD when that branch can't be resolved.
 */
async function publishedTip(repo: string | null, op: RemoteOp): Promise<string | null> {
  const tracked =
    op.op === "pull" ||
    op.op === "updateProjectBranch" ||
    op.op === "resetToUpstream" ||
    (op.op === "pullFrom" && !op.branches.length)
      ? "@{u}"
      : op.op === "pullFrom" && op.branches.length === 1
        ? `refs/remotes/${op.remote}/${op.branches[0]}`
        : null;
  const base = tracked ? await call(commands.vcsMergeBase(repo, "HEAD", tracked)).catch(() => null) : null;
  return base ?? headCommit(repo);
}

/** Counts for a translated sentence: each variant is its own source text, as "{count} files". */
const filesText = (n: number) => (n === 1 ? tx`${n} file` : tx`${n} files`);
const commitsText = (n: number) => (n === 1 ? tx`${n} commit` : tx`${n} commits`);

/**
 * View Commits: an Update Info tab in the Git tool window, the Log of each updated repository
 * limited to the commits the update brought in. Each update opens a tab of its own.
 */
async function openUpdateInfo(updated: readonly UpdatedRange[]) {
  const project = useProject.getState().project;
  const { roots, root } = useVcs.getState();
  const repoRanges = Object.fromEntries(
    updated.flatMap(({ repo, from, to }) => {
      const r = repo ?? roots[0] ?? root;
      return r ? [[r, `${from}..${to}`]] : [];
    }),
  );
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const { openLogTab } = await import("./logStore");
  if (useProject.getState().project !== project) return;
  openLogTab("update", time, "toolWindow", Object.keys(repoRanges), { repoRanges });
  toolWindowService().show("git", true);
}

/** What an update of a working copy of another system (`svn update`) changed. */
export interface WorkingCopyUpdate {
  root: string;
  files: { path: string; action: string; repoPath?: string | null; fromRevision?: string | null }[];
  from: string | null;
  to: string | null;
}

/**
 * IntelliJ's balloon of an update of working copies: "N Files Updated" with View, its Update Info
 * tab. N is what the updates report: what the tab lists (a replaced file once, `E` not at all).
 */
async function notifyWorkingCopiesUpdated(
  key: string,
  files: number,
  updates: readonly WorkingCopyUpdate[],
  project: unknown,
) {
  const { addSvnUpdate } = await import("./svnUpdateInfo");
  if (useProject.getState().project !== project) return;
  const tab = addSvnUpdate(updates);
  notify({
    level: "info",
    key,
    title: files === 1 ? tx("1 File Updated") : tx`${files} Files Updated`,
    actions: tab
      ? [
          {
            // IntelliJ's "View" (to see the files), not the View menu.
            label: t("vcs.svn.updateInfo.view"),
            run: () => {
              if (useProject.getState().project !== project) return;
              selectGitTabLazily(tab);
              toolWindowService().show("git", true);
            },
          },
        ]
      : undefined,
  });
}

function selectGitTabLazily(id: string) {
  void import("./logStore").then(({ selectGitTab }) => selectGitTab(id));
}

/**
 * Update Project's result: "N files updated in M commits" with View Commits, or IntelliJ's
 * "N Files Updated" with View for working copies of other systems (`workingCopyFiles`), which
 * have no commit range: their files open in an Update Info tab.
 */
export async function notifyUpdated(
  updated: readonly UpdatedRange[],
  key = "vcs.remote",
  workingCopyFiles = 0,
  workingCopyUpdates: readonly WorkingCopyUpdate[] = [],
) {
  const project = useProject.getState().project;
  if (!updated.length && !workingCopyFiles) {
    notify({ level: "info", key, title: "All files are up-to-date" });
    return;
  }
  let files = workingCopyFiles;
  let commits = 0;
  await Promise.all(
    updated.map(async ({ repo, from, to }) => {
      const [changed, log] = await Promise.all([
        call(commands.vcsDiffRevisions(repo, from, to)).catch(() => []),
        call(
          commands.vcsLog(repo, {
            branch: null,
            path: null,
            author: null,
            text: null,
            range: `${from}..${to}`,
            skip: 0,
            limit: 0,
          }),
        ).catch(() => []),
      ]);
      files += changed.length;
      commits += log.length;
    }),
  );
  if (useProject.getState().project !== project) return;
  if (!updated.length) {
    await notifyWorkingCopiesUpdated(key, files, workingCopyUpdates, project);
    return;
  }
  // Working copies of another system updated as well: their files get an Update Info tab, which
  // the balloon's View opens (IntelliJ's View of a multi-VCS update); View Commits stays Git's.
  const tab = workingCopyUpdates.length
    ? await import("./svnUpdateInfo").then((m) =>
        useProject.getState().project === project ? m.addSvnUpdate(workingCopyUpdates) : null,
      )
    : null;
  if (useProject.getState().project !== project) return;
  notify({
    level: "info",
    key,
    title: `${filesText(files)} updated in ${commitsText(commits)}`,
    actions: [
      {
        label: "View Commits",
        run: () => {
          if (useProject.getState().project === project) void openUpdateInfo(updated);
        },
      },
      ...(tab
        ? [
            {
              label: t("vcs.svn.updateInfo.view"),
              run: () => {
                if (useProject.getState().project !== project) return;
                selectGitTabLazily(tab);
                toolWindowService().show("git", true);
              },
            },
          ]
        : []),
    ],
  });
}

// ---------------------------------------------------------------------------
// Local history operations (continue / abort / cherry-pick / revert / reset)

export interface GitOperationOptions {
  /** Status bar / balloon text while running, e.g. "Cherry-picking". */
  progress: string;
  /** Past-tense balloon on success, or null when the caller reports completion. */
  success: string | (() => string) | null;
  successBody?: () => string | undefined;
  /** Title of the error balloon, e.g. "Cherry-pick failed". */
  failure: string;
  /** Called with the failure message; returning true suppresses the error balloon. */
  onError?: (message: string) => boolean | Promise<boolean>;
  /** Links of the success balloon (e.g. Undo), worked out after the status refreshed. */
  successActions?: (rewrite: RewrittenCommit | null) => Promise<{ label: string; run: () => void }[]>;
  /** Links of the error balloon, worked out after the status refreshed. */
  errorActions?: (message: string) => Array<{ label: string; run: () => void }>;
  /** After refresh, report a pause in place of success, or when cancellation leaves work in progress. */
  reportPause?: (cancelled: boolean) => boolean;
}

/**
 * Runs a long local git operation like `runRemote`: progress in the status bar,
 * output in the Git console, a sticky balloon with Cancel.
 */
export async function runGitOperation(
  op: GitOperation,
  opts: GitOperationOptions,
  repo = currentRepo(),
): Promise<boolean> {
  let feedback: string | undefined;
  return runGitOperationWith(
    describeOperation(op, repo),
    { ...opts, successBody: () => feedback ?? opts.successBody?.() },
    async ({ request, output }) => {
      const result = await call(commands.vcsOperation(repo, request, op, output()));
      if (result && "emptyCherryPicks" in result && result.emptyCherryPicks !== undefined) {
        const count = result.emptyCherryPicks;
        feedback = result.action === "skip" ? emptyCherryPickFeedback(count, 0) : emptyCherryPickFeedback(0, count);
        return null;
      }
      return result && "head" in result ? result : null;
    },
  );
}

export function emptyCherryPickFeedback(skipped: number, created: number): string | undefined {
  const empty = [];
  if (skipped === 1) empty.push(tx("Skipped one empty commit"));
  else if (skipped > 1) empty.push(tx`Skipped ${skipped} empty commits`);
  if (created === 1) empty.push(tx("Created one empty commit"));
  else if (created > 1) empty.push(tx`Created ${created} empty commits`);
  return empty.join("\n") || undefined;
}

interface GitOperationContext {
  request: RequestId;
  output: () => Channel<string>;
  cancelled: () => boolean;
}

export async function runGitOperationWith(
  description: string | null,
  opts: GitOperationOptions,
  invoke: (context: GitOperationContext) => Promise<RewrittenCommit | null>,
): Promise<boolean> {
  if (!useVcs.getState().remoteBusy) await saveAll();
  if (useVcs.getState().remoteBusy) {
    notify({ level: "warning", title: "Another Git operation is in progress" });
    return false;
  }
  const request = nextRequestId();
  const taskId = `vcs:${request}`;
  const progress = tx(opts.progress);
  const project = useProject.getState().project;
  useVcs.setState({ remoteBusy: progress });
  let cancelRequested = false;
  const cancel = () => {
    cancelRequested = true;
    void commands.cancelRequest(request);
  };
  activeRemote = { taskId, cancel };
  const task = (message: string | null, done: boolean) =>
    upsertTaskSoon({ id: taskId, title: progress, message, fraction: done ? 1 : null, done, cancel });
  task(null, false);
  notify({
    level: "info",
    key: "vcs.operation",
    title: `${progress}…`,
    sticky: true,
    actions: [
      {
        label: "Cancel",
        run: () => {
          if (activeRemote?.taskId === taskId) cancelRemote();
        },
      },
    ],
  });
  if (description) logConsole("cmd", `git ${description}`);
  const output = () =>
    new Channel<string>((line) => {
      logConsole("out", line);
      task(line.trim() || null, false);
    });
  try {
    const incoming = cancelIncomingCheck();
    if (incoming) await incoming;
    if (cancelRequested || useProject.getState().project !== project)
      throw new IpcError({ kind: "cancelled", message: "cancelled" });
    const rewrite = await invoke({ request, output, cancelled: () => cancelRequested });
    let success = opts.success;
    if (opts.reportPause || typeof success === "function") await refreshNow();
    if (opts.reportPause?.(false) || success === null) {
      notifications().expire?.("vcs.operation");
      return true;
    }
    if (typeof success === "function") success = success();
    logConsole("info", success);
    const actions = opts.successActions ? await opts.successActions(rewrite) : undefined;
    notify({ level: "info", key: "vcs.operation", title: success, body: opts.successBody?.(), actions });
    return true;
  } catch (e) {
    const cancelled = isCancelled(e);
    const message = errorMessage(e);
    logConsole(cancelled ? "info" : "err", cancelled ? `${opts.failure}: cancelled` : message);
    notifications().expire?.("vcs.operation");
    await refreshNow();
    if (cancelled) opts.reportPause?.(true);
    const handled = cancelled || (opts.onError ? await opts.onError(message) : false);
    if (!handled)
      notify({
        level: "error",
        key: "vcs.operation",
        title: opts.failure,
        body: tx(message),
        actions: opts.errorActions?.(message),
      });
    return false;
  } finally {
    task(null, true);
    activeRemote = null;
    useVcs.setState({ remoteBusy: null });
    void refreshNow();
  }
}

export function describeOperation(op: GitOperation, repo = currentRepo()): string {
  const operation = repo ? useVcs.getState().operations[repo] : useVcs.getState().branch?.operation;
  switch (op.op) {
    case "finishMerge":
      return "merge --continue";
    case "continue":
    case "abort":
    case "skip":
      return `${operation ?? ""} --${op.op}`.trim();
    case "continueReviewedApply":
      return `${operation ?? ""} --continue`.trim();
    case "stageAndContinue":
      return `add -u && ${operation ?? ""} --continue`.trim();
    case "cherryPick":
      return `cherry-pick ${op.commits.map((c) => c.slice(0, 8)).join(" ")}`;
    case "revert":
      return `revert ${op.commits.map((c) => c.slice(0, 8)).join(" ")}`;
    case "reset":
      return `reset --${op.mode} ${op.commit.slice(0, 8)}`;
    case "interactiveRebase":
      return `rebase --interactive ${op.base ? op.base.slice(0, 8) : "--root"}`;
    case "checkoutRebase":
      return `rebase ${op.plan.base.commit.slice(0, 8)} ${op.plan.branch}`;
    case "rebaseBranch":
      return `rebase ${op.plan.target}`;
    case "dropCommitChanges":
      return `rebase --interactive (drop selected changes from ${op.commit.slice(0, 8)})`;
  }
}

// ---------------------------------------------------------------------------
// Working file text

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** Current text of a working file: the open editor's buffer, else the file (read-only). */
export async function readWorkingText(path: string): Promise<string | null> {
  const editor = editorsFor(path)[0];
  if (editor) return editor.view.state.doc.toString();
  try {
    return await call(commands.fsReadText(path));
  } catch {
    return null;
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Applies edits (in the coordinates of `readWorkingText(path)`) to a working
 * file through its open editor, as one undoable transaction.
 */
async function applyEditorEdits(
  editor: TextEditorHandle,
  edits: TextEdit[],
  opts: { save?: boolean; exact?: boolean },
) {
  const path = editor.ctx.path;
  editor.view.dispatch({ changes: edits, userEvent: "input.vcs", scrollIntoView: true });
  if (opts.save) {
    if (opts.exact) await saveExactText(path);
    else {
      // Let editor/core sync the change to the backend before saving.
      await tick(60);
      await maybeEditorService()?.saveAll();
    }
  }
}

/**
 * Replaces the whole content of a working file: through its open editor or, when no editor view
 * shows it, through its document, saved as is.
 */
export async function writeFileText(path: string, text: string, opts: { save?: boolean; exact?: boolean } = {}) {
  const editor = editorsFor(path)[0];
  if (!editor) return writeDocumentText(path, text);
  const current = (await readWorkingText(path)) ?? "";
  if (current === text) {
    if (opts.save) {
      if (opts.exact) await saveExactText(path);
      else await saveAll();
    }
    return;
  }
  await applyEditorEdits(editor, [{ from: 0, to: current.length, insert: text }], opts);
}

/**
 * A tab in the background of its pane has no editor view but keeps the document: edit through
 * the document so that tab shows the text too (a `doc_edit` through another reference to the
 * backend document reaches no open view).
 */
async function writeDocumentText(path: string, text: string) {
  const document = await attachDocument(path);
  try {
    if (document.readOnly) throw new Error(tx("File is read-only"));
    const current = document.text();
    if (current !== text) document.edit({ from: 0, to: current.length, insert: text }, "input.vcs");
    await document.save({ exact: true });
  } finally {
    document.release();
  }
}

/** Merge results keep their text even when the file is also shown in an editor tab. */
async function saveExactText(path: string) {
  const document = await attachDocument(path);
  try {
    await document.save({ exact: true });
  } finally {
    document.release();
  }
}
