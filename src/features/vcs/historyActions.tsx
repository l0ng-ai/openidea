import { writeClipboardText } from "@/platform/clipboard";
import { gateByVcsKind } from "./vcsKind";
import { useBookmarkPopups } from "@/features/search/bookmarks/store";
import { commitBookmarkPath, parseCommitBookmark } from "./logBookmarks";
import { canApplyCommits, commitKey, commitRepo } from "./multiRoot";
/**
 * Actions for operations in progress, Git Log commits, change lists, the shelf
 * and patches (ids are bound in keymaps/intellij-macos.ts where IDEA binds them).
 */
import type { Branch, Commit } from "@/bindings";
import { getContext, setContext } from "@/platform/context";
import { call, commands } from "@/platform/ipc";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { executeAction, registerActions, type Action } from "@/platform/actions";
import { checkoutBranch, checkoutDetached, newBranch, rebaseOnto } from "./branchOps";
import { openUrl } from "./issueLinks";
import { commitWebUrl } from "./model";
import { remoteWebSource } from "./remoteUrl";
import { useChangelists } from "./changelists";
import { commitWindowFocused, currentChangeTree } from "./actions";
import { selectedChangeNodes, stagingPatchEntries } from "./changes";
import { stagingAreaOn } from "./staging";
import { useCommit } from "./commitStore";
import {
  goToChild,
  goToParent,
  goToRef,
  goToRefRepositories,
  openLogTab,
  openNewLogTab,
  selectedCommits,
  toggleCommitBookmark,
  useGitLog,
} from "./logStore";
import { chooseRepositoryRevision } from "./RevisionChooser";
import {
  cherryPick,
  controlOperation,
  inProgress,
  newTagOn,
  revertCommits,
  showCompareVersions,
  showCompareWithLocal,
  showFileAtRevision,
  showResetDialog,
  showTagDialog,
} from "./operations";
import type { PatchSelection } from "./patches";
import { shelfTarget } from "./shelfState";
import { currentRepo, currentRepoRoot, focusRepo, useVcs } from "./store";
import { refreshLogView } from "./logRefresh";
import type { PatchDiffRequest } from "./patchDiff";
import { loadShelves } from "./shelfLoading";
import { lazyFunction } from "@/platform/lazyFunction";

const openCommitMessages = lazyFunction(() => import("./log/CommitMessage"), "openCommitMessages");
const changelistsUiModule = () => import("./changelistsUi");
const commitChangelist = lazyFunction(changelistsUiModule, "commitChangelist");
const deleteChangelist = lazyFunction(changelistsUiModule, "deleteChangelist");
const editChangelist = lazyFunction(changelistsUiModule, "editChangelist");
const newChangelist = lazyFunction(changelistsUiModule, "newChangelist");
const setActiveChangelist = lazyFunction(changelistsUiModule, "setActiveChangelist");
const showMoveToChangelist = lazyFunction(changelistsUiModule, "showMoveToChangelist");

const rebaseModule = () => import("./rebase");
const dropCommits = lazyFunction(rebaseModule, "dropCommits");
const editCommitMessage = lazyFunction(rebaseModule, "editCommitMessage");
const interactivelyRebaseFrom = lazyFunction(rebaseModule, "interactivelyRebaseFrom");
const prepareFixup = lazyFunction(rebaseModule, "prepareFixup");
const squashCommits = lazyFunction(rebaseModule, "squashCommits");
const undoCommit = lazyFunction(rebaseModule, "undoCommit");

const patchesModule = () => import("./patches");
const copyChangesAsPatch = lazyFunction(patchesModule, "copyChangesAsPatch");
const showApplyPatch = lazyFunction(patchesModule, "showApplyPatch");
const showCreatePatchForChanges = lazyFunction(patchesModule, "showCreatePatchForChanges");
const showCreatePatchForCommits = lazyFunction(patchesModule, "showCreatePatchForCommits");

const shelfModule = () => import("./shelf");
const copyShelfPatch = lazyFunction(shelfModule, "copyShelfPatch");
const createShelfPatch = lazyFunction(shelfModule, "createShelfPatch");
const deleteShelf = lazyFunction(shelfModule, "deleteShelf");
const importShelfPatches = lazyFunction(shelfModule, "importShelfPatches");
const renameShelf = lazyFunction(shelfModule, "renameShelf");
const shelveChanges = lazyFunction(shelfModule, "shelveChanges");
const shelveSilently = lazyFunction(shelfModule, "shelveSilently");
const showShelf = lazyFunction(shelfModule, "showShelf");
const showShelfDiff = lazyFunction(shelfModule, "showShelfDiff");
const unshelve = lazyFunction(shelfModule, "unshelve");
const unshelveSilently = lazyFunction(shelfModule, "unshelveSilently");

const VCS = "vcsAvailable";
const IN_GIT_LOG = "(vcsAvailable || projectOpen) && (activeToolWindow == git || vcsLogFocus)";
const IN_COMMIT = "vcsAvailable && activeToolWindow == commit";
/** Shortcuts that act on the selected commit: only while the commit list has focus. */
const IN_COMMITS = "vcsLogCommitsFocus";

function focusLogTextFilter() {
  const filters = document.querySelector<HTMLElement>("[data-vcs-log-filters][data-active]");
  const commits = document.querySelector<HTMLElement>("[data-vcs-log-commits][data-active]");
  const target = filters?.contains(document.activeElement)
    ? commits
    : filters?.querySelector<HTMLElement>("[aria-label='Filter by message']");
  target?.focus({ preventScroll: true });
}

/** The commit an action refers to: its argument (commit or id), else the Git Log selection. */
export function commitArg(arg: unknown): Commit | null {
  const { commits, selected } = useGitLog.getState();
  if (arg && typeof arg === "object" && "id" in arg && "summary" in arg) return arg as Commit;
  const id = typeof arg === "string" ? arg : selected;
  if (!id) return null;
  return commits.find((c) => commitKey(c) === id) ?? null;
}

export interface FileHistoryCommitArg {
  kind: "file-history-commit";
  commit: Commit;
  target: string;
}

export interface FileHistoryCommitsArg {
  kind: "file-history-commits";
  commits: Commit[];
  target: string;
}

function isCommit(value: unknown): value is Commit {
  return !!value && typeof value === "object" && "id" in value && "summary" in value;
}

function isFileHistoryCommitArg(arg: unknown): arg is FileHistoryCommitArg {
  return (
    !!arg &&
    typeof arg === "object" &&
    "kind" in arg &&
    arg.kind === "file-history-commit" &&
    "commit" in arg &&
    isCommit(arg.commit) &&
    "target" in arg &&
    typeof arg.target === "string"
  );
}

function isFileHistoryCommitsArg(arg: unknown): arg is FileHistoryCommitsArg {
  return (
    !!arg &&
    typeof arg === "object" &&
    "kind" in arg &&
    arg.kind === "file-history-commits" &&
    "commits" in arg &&
    Array.isArray(arg.commits) &&
    arg.commits.every(isCommit) &&
    "target" in arg &&
    typeof arg.target === "string"
  );
}

function activeFileHistoryTarget(): string | null {
  const state = useGitLog.getState();
  const tab = state.logTabs.find((t) => t.id === state.shownLog);
  return tab?.kind === "history" ? tab.target : null;
}

/** Commits an action refers to: its argument (commit list or commit), else the Git Log selection. */
export function commitsArg(arg: unknown): Commit[] {
  if (Array.isArray(arg)) return arg.filter((x): x is Commit => !!x && typeof x === "object" && "id" in x);
  if (arg) {
    const c = commitArg(arg);
    return c ? [c] : [];
  }
  const selection = selectedCommits();
  return selection.length ? selection : [commitArg(undefined)].filter((c): c is Commit => !!c);
}

function withCommits(fn: (cs: Commit[]) => unknown, { allowReadOnly = false, multipleRepositories = false } = {}) {
  return async ({ arg }: { arg?: unknown }) => {
    const cs = commitsArg(arg);
    if (!cs.length) {
      notifications().notify({ group: "vcs", level: "info", title: "Select a commit in the Git log" });
      return;
    }
    const current = currentRepo();
    const repos = new Set(cs.map((commit) => commitRepo(commit) ?? current));
    if (!allowReadOnly && !multipleRepositories && repos.size > 1) return;
    const readOnly = cs.some((c) => "readOnly" in c && c.readOnly === true);
    if (readOnly && !allowReadOnly) return;
    const repo = commitRepo(cs[0]!);
    if (repo && !readOnly && (!multipleRepositories || repos.size === 1)) await focusRepo(repo);
    void fn(cs);
  };
}

/** View in Browser: the commit page on the web UI of the current branch's remote (or `origin`). */
async function openCommitInBrowser(c: Commit) {
  const upstream = useVcs.getState().branch?.upstream;
  const remote = upstream ? upstream.slice(0, upstream.indexOf("/")) : "origin";
  const url = await remoteWebSource(currentRepo(), remote);
  const page = url ? commitWebUrl(url, c.id) : null;
  if (page) await openUrl(page);
  else notifications().notify({ group: "vcs", level: "warning", title: `No web URL for remote '${remote}'` });
}

function withCommit(fn: (c: Commit) => unknown, allowReadOnly = false) {
  return async ({ arg }: { arg?: unknown }) => {
    const c = commitArg(arg);
    if (!c) {
      notifications().notify({ group: "vcs", level: "info", title: "Select a commit in the Git log" });
      return;
    }
    const repo = commitRepo(c);
    const readOnly = "readOnly" in c && c.readOnly === true;
    if (readOnly && !allowReadOnly) return;
    if (repo && !readOnly) await focusRepo(repo);
    void fn(c);
  };
}

/** Compare with Local alone uses the active File History's file instead of the repository tree. */
function withHistoryAwareCompare(fn: (c: Commit, historyTarget?: string | null) => unknown) {
  return async ({ arg }: { arg?: unknown }) => {
    const scoped = isFileHistoryCommitArg(arg) ? arg : null;
    const historyTarget = scoped?.target ?? (arg == null ? activeFileHistoryTarget() : null);
    const c = scoped?.commit ?? commitArg(arg);
    if (!c) {
      notifications().notify({ group: "vcs", level: "info", title: "Select a commit in the Git log" });
      return;
    }
    if ("readOnly" in c && c.readOnly === true) return;
    const repo = commitRepo(c);
    if (repo) await focusRepo(repo);
    void fn(c, historyTarget);
  };
}

/** Compare Versions uses the active File History file only for scoped or no-argument invocations. */
function withHistoryAwareCompareVersions(fn: (cs: Commit[], historyTarget?: string | null) => unknown) {
  return async ({ arg }: { arg?: unknown }) => {
    const scoped = isFileHistoryCommitsArg(arg) ? arg : null;
    const historyTarget = scoped?.target ?? (arg == null ? activeFileHistoryTarget() : null);
    const cs = scoped?.commits ?? commitsArg(arg);
    if (cs.length !== 2) {
      notifications().notify({ group: "vcs", level: "info", title: "Select two commits to compare" });
      return;
    }
    if (new Set(cs.map(commitRepo)).size > 1) return;
    const readOnly = cs.some((c) => "readOnly" in c && c.readOnly === true);
    if (readOnly) return;
    const repo = commitRepo(cs[0]!);
    if (repo) await focusRepo(repo);
    void fn(cs, historyTarget);
  };
}

/** Paths an action on changes refers to: argument, else the change tree's selection (Commit window or Git › Local Changes). */
function changePaths(arg: unknown): string[] | undefined {
  if (Array.isArray(arg)) return arg.filter((x): x is string => typeof x === "string");
  if (typeof arg === "string") return [arg];
  const sel = useCommit.getState().selection;
  return commitWindowFocused() && sel.length ? sel : undefined;
}

function patchSelection(arg: unknown): PatchSelection | undefined {
  if (arg && typeof arg === "object" && "staging" in arg && Array.isArray(arg.staging)) return { staging: arg.staging };
  if (arg === undefined && commitWindowFocused() && stagingAreaOn()) {
    const keys = new Set(useCommit.getState().selectionKeys);
    const nodes = selectedChangeNodes(currentChangeTree(), keys);
    return { staging: stagingPatchEntries(nodes) };
  }
  return changePaths(arg);
}

/** A change list id: argument, else the list of the Commit tool window selection. */
function listArg(arg: unknown): string | null {
  if (typeof arg === "string") return arg;
  return useCommit.getState().selectedList ?? null;
}

async function checkoutCommit(c: Commit) {
  await checkoutDetached(c.id, c.shortId, commitRepo(c) ?? currentRepo());
}

/** Keeps `vcsOperation` (rebase / merge / cherry-pick / revert / am / "") in sync for `when` clauses. */
export function trackOperationContext(): () => void {
  const sync = () => setContext("vcsOperation", inProgress() ?? "");
  sync();
  const off = useVcs.subscribe((s, p) => {
    if (s.branch?.operation !== p.branch?.operation) sync();
  });
  return () => {
    off();
    setContext("vcsOperation", "");
  };
}

export function registerHistoryActions(): () => void {
  const actions: Action[] = [
    {
      id: "vcs.log.revealBookmark",
      title: "Show Commit Bookmark",
      category: "Git Log",
      run: async ({ arg }) => {
        const target = typeof arg === "string" ? parseCommitBookmark(arg) : null;
        if (target) {
          if (target.repo && !useVcs.getState().roots.includes(target.repo)) {
            const root = await call(commands.vcsOpenExternalLog(target.repo));
            openLogTab("external", root, "editor", [root]);
          }
          await goToRef(target.id, target.repo || null);
        }
      },
    },
    // --- operation in progress (Git › Continue Rebase…) ---
    {
      id: "vcs.rebase.continue",
      title: "Continue Rebase",
      category: "Git",
      when: "vcsAvailable && vcsOperation == rebase",
      run: () => void controlOperation("continue", "rebase"),
    },
    {
      id: "vcs.rebase.abort",
      title: "Abort Rebase",
      category: "Git",
      when: "vcsAvailable && vcsOperation == rebase",
      run: () => void controlOperation("abort", "rebase"),
    },
    {
      id: "vcs.rebase.skip",
      title: "Skip Commit",
      category: "Git",
      when: "vcsAvailable && vcsOperation == rebase",
      keywords: ["rebase"],
      run: () => void controlOperation("skip", "rebase"),
    },
    {
      id: "vcs.merge.abort",
      title: "Abort Merge",
      category: "Git",
      when: "vcsAvailable && vcsOperation == merge",
      run: () => void controlOperation("abort", "merge"),
    },
    {
      id: "vcs.cherryPick.continue",
      title: "Continue Cherry-Pick",
      category: "Git",
      when: "vcsAvailable && vcsOperation == cherry-pick",
      run: () => void controlOperation("continue", "cherry-pick"),
    },
    {
      id: "vcs.cherryPick.abort",
      title: "Abort Cherry-Pick",
      category: "Git",
      when: "vcsAvailable && vcsOperation == cherry-pick",
      run: () => void controlOperation("abort", "cherry-pick"),
    },
    {
      id: "vcs.revert.continue",
      title: "Continue Revert",
      category: "Git",
      when: "vcsAvailable && vcsOperation == revert",
      run: () => void controlOperation("continue", "revert"),
    },
    {
      id: "vcs.revert.abort",
      title: "Abort Revert",
      category: "Git",
      when: "vcsAvailable && vcsOperation == revert",
      run: () => void controlOperation("abort", "revert"),
    },

    // --- Git menu ---
    { id: "vcs.newTag", title: "New Tag…", category: "Git", when: VCS, run: showTagDialog },
    {
      id: "vcs.resetHead",
      title: "Reset HEAD…",
      category: "Git",
      when: VCS,
      keywords: ["git reset"],
      run: () => showResetDialog(),
    },

    // --- Git Log toolbar ---
    {
      id: "vcs.log.newTab",
      title: "Open New Git Log Tab",
      category: "Git Log",
      icon: "plus",
      when: "(vcsAvailable && vcsAnyGit != false) || vcsLogFocus",
      run: ({ arg }) => {
        openNewLogTab("toolWindow", typeof arg === "string" ? arg : undefined);
        toolWindowService().show("git", true);
      },
    },
    {
      id: "vcs.log.openExternal",
      title: "Open External Git Log…",
      category: "Git Log",
      run: async () => (await import("./RevisionBrowser")).openExternalLog(),
    },
    {
      id: "vcs.log.goToRef",
      title: "Go to Hash/Branch/Tag",
      category: "Git Log",
      icon: "search",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      keywords: ["find commit", "jump"],
      run: async () => {
        const log = useGitLog.getState();
        const tab = log.logTabs.find((t) => t.id === log.shownLog);
        if (tab?.location !== "editor") toolWindowService().show("git", true);
        const choice = await chooseRepositoryRevision("Go to Hash/Branch/Tag", {
          tags: true,
          placeholder: "Enter hash or branch/tag name",
          repositories: goToRefRepositories(log),
        });
        if (choice) {
          const repository = choice.repositories?.length === 1 ? choice.repositories[0] : undefined;
          if (!(await goToRef(choice.rev, repository)))
            notifications().notify({
              group: "vcs",
              level: "warning",
              title: `'${choice.rev}' was not found in the log`,
            });
        }
      },
    },

    {
      id: "vcs.log.refresh",
      title: "Refresh",
      category: "Git Log",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      run: () => refreshLogView(),
    },
    {
      id: "vcs.log.focusTextFilter",
      title: "Focus Text Filter",
      category: "Git Log",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: `${IN_GIT_LOG} && !popupOpen`,
      run: focusLogTextFilter,
    },

    // --- Git Log commit context menu ---
    {
      id: "vcs.log.copyRevision",
      title: "Copy Revision Number",
      category: "Git Log",
      icon: "copy",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      run: withCommits((cs) => writeClipboardText(cs.map((c) => c.id).join(" ")), { allowReadOnly: true }),
    },
    {
      id: "vcs.log.maximizeCommitMessage",
      title: "Maximize Commit Message",
      category: "Git Log",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      enabled: ({ arg }) => commitsArg(arg).length > 0,
      run: withCommits((cs) => openCommitMessages(cs), { allowReadOnly: true, multipleRepositories: true }),
    },
    {
      id: "vcs.log.copyCommitSubject",
      title: "Copy Commit Subject",
      category: "Git Log",
      icon: "copy",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      run: withCommits((cs) => writeClipboardText(cs.map((c) => c.summary).join("\n")), { allowReadOnly: true }),
    },
    {
      id: "vcs.log.copyCommitMessage",
      title: "Copy Commit Message",
      category: "Git Log",
      icon: "copy",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_GIT_LOG,
      run: withCommits((cs) => writeClipboardText(cs.map((c) => c.message).join("\n\n")), { allowReadOnly: true }),
    },
    {
      id: "vcs.log.createPatch",
      title: "Create Patch…",
      category: "Git Log",
      when: VCS,
      run: withCommits((cs) => showCreatePatchForCommits(cs)),
    },
    {
      id: "vcs.log.cherryPick",
      title: "Cherry-Pick",
      category: "Git Log",
      icon: "cherry-pick",
      when: VCS,
      enabled: ({ arg }) => canApplyCommits(commitsArg(arg)),
      run: withCommits(cherryPick, { multipleRepositories: true }),
    },
    {
      id: "vcs.log.checkoutRevision",
      title: "Checkout Revision",
      category: "Git Log",
      when: VCS,
      run: withCommit(checkoutCommit),
    },
    {
      id: "vcs.log.checkoutBranch",
      title: "Checkout Branch",
      category: "Git Log",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const target = arg as { branch?: Branch; repo?: string | null } | undefined;
        if (typeof target?.branch?.name === "string" && !target.branch.remote) {
          return checkoutBranch(target.branch, target.repo);
        }
      },
    },
    {
      id: "vcs.log.compareWithLocal",
      title: "Compare with Local",
      category: "Git Log",
      icon: "diff",
      when: VCS,
      run: withHistoryAwareCompare(showCompareWithLocal),
    },
    {
      id: "vcs.log.showFileAtRevision",
      title: "Show File at Revision",
      category: "Git Log",
      icon: "file",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      hidden: true,
      run: ({ arg }) => {
        const scoped = isFileHistoryCommitArg(arg) ? arg : null;
        const commit = scoped?.commit ?? commitArg(arg);
        const target = scoped?.target ?? (arg == null ? activeFileHistoryTarget() : null);
        const readOnly = !!commit && "readOnly" in commit && commit.readOnly === true;
        if (commit && target) showFileAtRevision(commit, target, readOnly);
      },
    },
    {
      id: "vcs.log.compareVersions",
      title: "Compare Versions",
      category: "Git Log",
      icon: "diff",
      when: VCS,
      run: withHistoryAwareCompareVersions((cs, historyTarget) => {
        // Newest first, as the log shows them.
        showCompareVersions(cs[1]!, cs[0]!, historyTarget);
      }),
    },
    {
      id: "vcs.log.resetToHere",
      title: "Reset Current Branch to Here…",
      category: "Git Log",
      when: VCS,
      run: withCommit((c) => showResetDialog(c)),
    },
    {
      id: "vcs.log.revert",
      title: "Revert Commit",
      category: "Git Log",
      icon: "revert",
      when: VCS,
      run: withCommits(revertCommits, { multipleRepositories: true }),
    },
    {
      id: "vcs.log.undoCommit",
      title: "Undo Commit…",
      category: "Git Log",
      icon: "undo",
      when: VCS,
      run: withCommit(undoCommit),
    },
    {
      id: "vcs.log.editMessage",
      title: "Edit Commit Message…",
      category: "Git Log",
      when: VCS,
      keywords: ["reword"],
      keyWhen: IN_COMMITS,
      run: withCommit(editCommitMessage),
    },
    {
      id: "vcs.log.dropCommit",
      title: "Drop Commit",
      category: "Git Log",
      when: VCS,
      run: withCommits(dropCommits),
    },
    {
      id: "vcs.log.squashCommits",
      title: "Squash Commits…",
      category: "Git Log",
      when: VCS,
      run: withCommits(squashCommits),
    },
    {
      id: "vcs.log.fixup",
      title: "Fixup…",
      description: "Prepares a fixup! commit of the local changes for the selected commit.",
      category: "Git Log",
      when: VCS,
      run: withCommit((c) => prepareFixup(c, "fixup")),
    },
    {
      id: "vcs.log.squashInto",
      title: "Squash Into…",
      description: "Prepares a squash! commit of the local changes for the selected commit.",
      category: "Git Log",
      when: VCS,
      run: withCommit((c) => prepareFixup(c, "squash")),
    },
    {
      id: "vcs.log.pushUpToHere",
      title: "Push All up to Here…",
      category: "Git Log",
      icon: "git-push",
      when: VCS,
      run: withCommit((c) => executeAction("vcs.push", { repo: commitRepo(c) ?? currentRepoRoot(), revision: c })),
    },
    {
      id: "vcs.log.rebaseOntoCommit",
      title: "Rebase Current Branch onto Selected Commit",
      category: "Git Log",
      when: VCS,
      run: withCommit((c) => rebaseOnto(c.id)),
    },
    {
      id: "vcs.log.goToChild",
      title: "Go to Child Commit",
      category: "Git Log",
      icon: "arrow-left",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_COMMITS,
      run: withCommit(goToChild, true),
    },
    {
      id: "vcs.log.goToParent",
      title: "Go to Parent Commit",
      category: "Git Log",
      icon: "arrow-right",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_COMMITS,
      run: withCommit(goToParent, true),
    },
    {
      id: "vcs.log.openInBrowser",
      title: "View in Browser",
      category: "Git Log",
      icon: "external-link",
      when: VCS,
      run: withCommit(openCommitInBrowser),
    },
    {
      id: "vcs.log.interactiveRebase",
      title: "Interactively Rebase from Here…",
      category: "Git Log",
      when: VCS,
      keywords: ["squash", "fixup", "reword", "reorder"],
      run: withCommit(interactivelyRebaseFrom),
    },
    {
      id: "vcs.log.newBranch",
      title: "New Branch…",
      category: "Git Log",
      icon: "branch",
      when: VCS,
      keyWhen: IN_COMMITS,
      run: withCommit((c) => newBranch(c.id, commitRepo(c) ?? currentRepo())),
    },
    {
      id: "vcs.log.toggleBookmark",
      title: "Toggle Commit Bookmark",
      category: "Git Log",
      icon: "bookmark",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_COMMITS,
      hidden: true,
      keymap: true,
      run: withCommit(toggleCommitBookmark, true),
    },
    {
      id: "vcs.log.toggleBookmarkWithMnemonic",
      title: "Toggle Commit Bookmark with Mnemonic",
      category: "Git Log",
      when: "vcsAvailable || projectOpen || vcsLogFocus",
      keyWhen: IN_COMMITS,
      hidden: true,
      keymap: true,
      run: withCommit(
        (c) => useBookmarkPopups.setState({ chooser: { path: commitBookmarkPath(c), line: 0, text: c.summary } }),
        true,
      ),
    },
    {
      id: "vcs.log.newTag",
      title: "New Tag…",
      category: "Git Log",
      when: VCS,
      run: withCommit(newTagOn),
    },

    // --- change lists ---
    {
      id: "vcs.changelist.new",
      title: "New Changelist…",
      category: "Git",
      icon: "changelist",
      when: VCS,
      run: () => newChangelist(),
    },
    {
      id: "vcs.changelist.edit",
      title: "Edit Changelist…",
      category: "Git",
      when: VCS,
      keyWhen: `${IN_COMMIT} && !shelfFocus`,
      run: ({ arg }) => {
        const id = listArg(arg) ?? useChangelists.getState().state.active;
        editChangelist(id);
      },
    },
    {
      id: "vcs.changelist.delete",
      title: "Delete Changelist",
      category: "Git",
      when: VCS,
      run: ({ arg }) => {
        const id = listArg(arg);
        if (id) void deleteChangelist(id);
      },
    },
    {
      id: "vcs.changelist.setActive",
      title: "Set Active Changelist",
      category: "Git",
      when: VCS,
      run: ({ arg }) => {
        const id = listArg(arg);
        if (id) setActiveChangelist(id);
      },
    },
    {
      id: "vcs.changelist.move",
      title: "Move to Another Changelist…",
      category: "Git",
      when: VCS,
      keyWhen: IN_COMMIT,
      run: ({ arg }) => showMoveToChangelist(changePaths(arg) ?? []),
    },
    {
      id: "vcs.changelist.commit",
      title: "Commit Changelist…",
      category: "Git",
      icon: "commit",
      when: VCS,
      run: ({ arg }) => commitChangelist(listArg(arg) ?? useChangelists.getState().state.active),
    },

    // --- shelf ---
    {
      id: "vcs.shelve",
      title: "Shelve Changes…",
      category: "Git",
      icon: "shelve",
      when: VCS,
      run: ({ arg }) => shelveChanges(changePaths(arg)),
    },
    {
      id: "vcs.shelveSilently",
      title: "Shelve Silently",
      category: "Git",
      icon: "shelve",
      when: VCS,
      keyWhen: "vcsAvailable && (activeToolWindow == commit || activeToolWindow == git) && !shelfFocus",
      run: ({ arg }) => {
        // The Changes tab's selection is stale while the Shelf or Stash tab is shown.
        if (arg === undefined && getContext().activeToolWindow === "commit" && useCommit.getState().tab !== "changes")
          return;
        return shelveSilently(changePaths(arg));
      },
    },
    { id: "vcs.showShelf", title: "Show Shelf", category: "Git", icon: "shelve", when: VCS, run: showShelf },
    {
      id: "vcs.unshelve",
      title: "Unshelve…",
      category: "Git",
      icon: "unshelve",
      when: VCS,
      run: ({ arg }) => {
        const target = shelfTarget(arg);
        if (target) unshelve(target.entry, target.path);
        else showShelf();
      },
    },
    {
      id: "vcs.unshelveSilently",
      title: "Unshelve Silently",
      category: "Git",
      icon: "unshelve",
      when: VCS,
      keyWhen: "vcsAvailable && shelfFocus",
      run: ({ arg }) => {
        const target = shelfTarget(arg);
        if (target) return unshelveSilently(target.entry, target.path);
        showShelf();
      },
    },
    {
      id: "vcs.shelf.delete",
      title: "Delete Shelved Changes",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const target = shelfTarget(arg);
        if (target) void deleteShelf(target.entry, target.path);
      },
    },
    {
      id: "vcs.shelf.rename",
      title: "Rename Shelved Changes…",
      category: "Git",
      when: VCS,
      keyWhen: "vcsAvailable && shelfFocus && shelfListSelected",
      hidden: true,
      keymap: true,
      run: ({ arg }) => {
        const target = shelfTarget(arg);
        if (target && !target.path) void renameShelf(target.entry);
      },
    },

    {
      id: "vcs.shelf.refresh",
      title: "Refresh Shelf",
      category: "Git",
      when: VCS,
      run: async () => {
        await loadShelves();
      },
    },
    {
      id: "vcs.shelf.showDiff",
      title: "Show Shelved Diff",
      category: "Git",
      when: VCS,
      run: ({ arg }) => showShelfDiff(arg),
    },
    {
      id: "vcs.shelf.showDiffNewTab",
      title: "Show Diff in a New Tab",
      category: "Git",
      when: VCS,
      run: ({ arg }) => showShelfDiff(arg, false, true),
    },
    {
      id: "vcs.shelf.compareLocal",
      title: "Compare Shelved Changes with Local",
      category: "Git",
      when: VCS,
      run: ({ arg }) => showShelfDiff(arg, true),
    },
    {
      id: "vcs.shelf.createPatch",
      title: "Create Patch from Shelved Changes…",
      category: "Git",
      when: VCS,
      run: ({ arg }) => createShelfPatch(arg),
    },
    {
      id: "vcs.shelf.copyPatch",
      title: "Copy as Patch to Clipboard",
      category: "Git",
      when: VCS,
      run: async ({ arg }) => {
        const t = shelfTarget(arg);
        if (t) await copyShelfPatch(t.entry, t.path);
      },
    },
    {
      id: "vcs.shelf.importPatches",
      title: "Import Patches…",
      category: "Git",
      when: VCS,
      run: ({ arg }) => importShelfPatches(Array.isArray(arg) ? arg : undefined),
    },

    // --- patches ---
    {
      id: "vcs.createPatch",
      title: "Create Patch…",
      category: "Git",
      icon: "file-patch",
      when: VCS,
      run: ({ arg }) => showCreatePatchForChanges(patchSelection(arg)),
    },
    {
      id: "vcs.copyPatch",
      title: "Copy as Patch to Clipboard",
      category: "Git",
      when: VCS,
      run: ({ arg }) => copyChangesAsPatch(patchSelection(arg)),
    },
    {
      id: "vcs.applyPatch",
      title: "Apply Patch…",
      category: "Git",
      icon: "file-patch",
      when: VCS,
      run: ({ arg }) => void showApplyPatch("file", typeof arg === "string" ? arg : undefined),
    },
    {
      id: "vcs.applyPatchFromClipboard",
      title: "Apply Patch from Clipboard…",
      category: "Git",
      when: VCS,
      run: () => void showApplyPatch("clipboard"),
    },
    {
      id: "vcs.patch.showDiff",
      title: "Show Diff",
      category: "Git",
      icon: "diff",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => !!arg,
      run: ({ arg }) => {
        const request = arg as PatchDiffRequest;
        if (Array.isArray(request?.paths) && typeof request.patch === "string" && typeof request.path === "string") {
          return import("./patchDiff").then(({ showPatchDiff }) => showPatchDiff(request));
        }
      },
    },
  ];
  return registerActions(gateByVcsKind(actions));
}
