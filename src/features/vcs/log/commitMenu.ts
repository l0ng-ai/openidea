import type { Commit } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import type { MenuItem } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { branchMenu, inRepo } from "../branchMenu";
import { confirmDialog, promptText } from "../dialogs";
import { reloadLog } from "../logStore";
import { canApplyCommits, commitKey, commitRepo, type RepoCommit } from "../multiRoot";
import { runOp } from "../ops";
import { undoCommitProblem } from "../rebasePlan";
import { browseRepositoryAt } from "../RevisionBrowser";
import { currentRepoRoot, refreshNow, repoKind, useVcs } from "../store";
import { openSvnBranchOrTagDialog, openSvnMergeDialog } from "../svn/dialogs";
import { logSvnCommand, svnChannel } from "../svn/shared";
import type { FileHistoryCommitArg, FileHistoryCommitsArg } from "../historyActions";

/**
 * The commit context menu in Git Log and File History, in the order of the IDE's Git Log menu.
 * The selection is ordered newest first. For several commits, actions that edit one commit are hidden
 * and the other single-commit actions are disabled.
 */
export function commitMenu(c: Commit, selection: Commit[] = [c], fileHistoryTarget?: string | null): MenuItem[] {
  const actionCommit: Commit | FileHistoryCommitArg = fileHistoryTarget
    ? { kind: "file-history-commit", commit: c, target: fileHistoryTarget }
    : c;
  if ((c as RepoCommit).readOnly)
    return [
      { kind: "action", action: "vcs.log.copyRevision", arg: c },
      { kind: "action", action: "vcs.log.maximizeCommitMessage", arg: selection },
      { kind: "separator" },
      { label: "Show Repository at Revision", run: () => browseRepositoryAt(c) },
      ...(fileHistoryTarget
        ? [{ kind: "action" as const, action: "vcs.log.showFileAtRevision", arg: actionCommit }]
        : []),
      { kind: "separator" },
      { kind: "action", action: "vcs.log.goToChild", arg: c, icon: null },
      { kind: "action", action: "vcs.log.goToParent", arg: c, icon: null },
    ];
  const many = selection.length > 1 && selection.some((x) => commitKey(x) === commitKey(c));
  const commits = many ? selection : [c];
  const repo = commitRepo(c);
  const checkoutRepo = repo ?? currentRepoRoot();
  const compareArg: Commit[] | FileHistoryCommitsArg = fileHistoryTarget
    ? { kind: "file-history-commits", commits: selection, target: fileHistoryTarget }
    : selection;
  const single = (action: string, extra: Partial<Extract<MenuItem, { kind: "action" }>> = {}): MenuItem => ({
    kind: "action",
    action,
    arg: c,
    icon: null,
    ...extra,
    disabled: many || !!extra.disabled,
  });
  if (repoKind(checkoutRepo) === "svn") {
    const revNum = c.id.replace(/^r/, "");
    return [
      { kind: "action", action: "vcs.log.copyRevision", arg: many ? selection : c },
      { kind: "action", action: "vcs.log.maximizeCommitMessage", arg: many ? selection : c },
      { kind: "action", action: "vcs.log.createPatch", arg: many ? selection : c, icon: "patch" },
      { kind: "separator" },
      ...(fileHistoryTarget
        ? [
            {
              label: "Get",
              disabled: many,
              run: () => {
                logSvnCommand(`cat -r ${revNum} ${fileHistoryTarget}`);
                void runOp(tx`Get ${c.shortId}`, async () => {
                  await call(commands.vcsSvnGetFileRevision(fileHistoryTarget, revNum));
                  notifications().notify({
                    group: "vcs",
                    level: "info",
                    title: tx`Replaced file with ${c.shortId}`,
                  });
                });
              },
            } satisfies MenuItem,
          ]
        : []),
      {
        label: "Update Working Copy to Revision",
        disabled: many || !checkoutRepo,
        run: () => {
          if (!checkoutRepo) return;
          logSvnCommand(`update -r ${revNum} ${checkoutRepo}`);
          void runOp(tx`Update Working Copy to ${c.shortId}`, async () => {
            await call(
              commands.vcsSvnUpdate(
                checkoutRepo,
                nextRequestId(),
                { revision: revNum, depth: null, ignoreExternals: null, force: false, paths: null },
                svnChannel(),
              ),
            );
            await refreshNow();
          });
        },
      },
      {
        label: "Merge Revision into Working Copy…",
        disabled: many || !checkoutRepo,
        run: () => {
          if (!checkoutRepo) return;
          const url = useVcs.getState().svnInfos[checkoutRepo]?.url ?? "";
          openSvnMergeDialog(checkoutRepo, url, revNum);
        },
      },
      {
        label: "Revert Changes from This Revision",
        disabled: many || !checkoutRepo,
        run: () => {
          if (!checkoutRepo) return;
          void confirmDialog({
            title: "Revert Revision Changes",
            message: tx`Reverse-merge changes from revision ${c.shortId} into working copy?`,
            okLabel: "Revert",
          }).then((ok) => {
            if (!ok) return;
            logSvnCommand(`merge -c -${revNum} ${checkoutRepo}`);
            void runOp(tx`Revert changes from ${c.shortId}`, async () => {
              await call(commands.vcsSvnRevertRevision(checkoutRepo, nextRequestId(), revNum, svnChannel()));
              await refreshNow();
            });
          });
        },
      },
      {
        label: "Branch or Tag from Revision…",
        disabled: many || !checkoutRepo,
        run: () => checkoutRepo && openSvnBranchOrTagDialog(checkoutRepo, revNum),
      },
      {
        label: "Edit Revision Comment…",
        disabled: many || !checkoutRepo,
        run: () => {
          if (!checkoutRepo) return;
          void promptText({
            title: "Edit Revision Comment",
            label: "Comment:",
            initial: c.summary,
            okLabel: "Save",
          }).then((res) => {
            if (!res) return;
            logSvnCommand(`propset --revprop -r ${revNum} svn:log`);
            void runOp(tx`Edit comment for ${c.shortId}`, async () => {
              await call(commands.vcsSvnEditRevMessage(checkoutRepo, revNum, res.value));
              await reloadLog();
            });
          });
        },
      },
      { kind: "separator" },
      { label: "Show Repository at Revision", disabled: many, run: () => browseRepositoryAt(c) },
      ...(fileHistoryTarget ? [single("vcs.log.showFileAtRevision", { arg: actionCommit })] : []),
      ...(selection.length === 2 && many
        ? [{ kind: "action" as const, action: "vcs.log.compareVersions", arg: compareArg, icon: null }]
        : []),
      single("vcs.log.compareWithLocal", { arg: actionCommit }),
      ...(fileHistoryTarget ? [single("vcs.showCommit", { label: "Show in Subversion Log" })] : []),
      { kind: "separator" },
      single("vcs.log.goToChild"),
      single("vcs.log.goToParent", { disabled: !c.parents.length }),
    ];
  }
  const vcs = useVcs.getState();
  const branchInfo = repo ? vcs.heads[repo] : vcs.branch;
  const head = branchInfo?.head ?? null;
  const operation = repo ? vcs.operations[repo] : vcs.branch?.operation;
  const cannotApply = !canApplyCommits(commits);

  const branches = ((c as RepoCommit).refBranches ?? []).filter(
    (branch) => !branch.current && (branch.remote || branch.name !== head),
  );
  const local = branches.filter((branch) => !branch.remote).sort((a, b) => a.name.localeCompare(b.name));
  const revision = c.shortId;
  const checkout: MenuItem[] = many
    ? []
    : local.length
      ? [
          {
            label: "Checkout",
            submenu: [
              ...local.map((branch): MenuItem => ({
                label: branch.name,
                verbatim: true,
                run: () => void executeAction("vcs.log.checkoutBranch", { branch, repo: checkoutRepo }),
              })),
              { kind: "action", action: "vcs.log.checkoutRevision", label: tx`Revision '${revision}'`, arg: c },
            ],
          },
        ]
      : [{ kind: "action", action: "vcs.log.checkoutRevision", label: tx`Checkout Revision '${revision}'`, arg: c }];
  const branchActions: MenuItem[] = many
    ? []
    : branches.map((branch) => {
        const menu = branchMenu(branch, head, undefined, {
          headCommit: branchInfo?.headCommit ?? null,
          repo: checkoutRepo,
        });
        return {
          label: tx`Branch '${branch.name}'`,
          submenu: repo ? inRepo(repo, menu) : menu,
        };
      });
  if (!many && !branchActions.length)
    branchActions.push({
      kind: "action",
      action: "vcs.log.rebaseOntoCommit",
      arg: c,
      label: tx`Rebase '${head ?? "HEAD"}' onto Selected Commit`,
      disabled: !head,
    });

  return [
    { kind: "action", action: "vcs.log.copyRevision", arg: many ? selection : c },
    { kind: "action", action: "vcs.log.maximizeCommitMessage", arg: many ? selection : c },
    { kind: "action", action: "vcs.log.createPatch", arg: many ? selection : c, icon: "patch" },
    {
      kind: "action",
      action: "vcs.log.cherryPick",
      arg: many ? selection : c,
      icon: "cherry-pick",
      disabled: cannotApply,
    },
    { kind: "separator" },
    ...checkout,
    { label: "Show Repository at Revision", disabled: many, run: () => browseRepositoryAt(c) },
    ...(fileHistoryTarget ? [single("vcs.log.showFileAtRevision", { arg: actionCommit })] : []),
    ...(selection.length === 2 && many
      ? [{ kind: "action" as const, action: "vcs.log.compareVersions", arg: compareArg, icon: null }]
      : []),
    single("vcs.log.compareWithLocal", { arg: actionCommit }),
    ...(fileHistoryTarget ? [single("vcs.showCommit", { label: "Show in Git Log" })] : []),
    { kind: "separator" },
    single("vcs.log.resetToHere", { icon: "revert" }),
    { kind: "action", action: "vcs.log.revert", arg: many ? selection : c, icon: null, disabled: cannotApply },
    // Editing one commit is hidden, not disabled, for a multiple selection.
    ...(many
      ? []
      : [
          single("vcs.log.undoCommit", {
            disabled: !!branchInfo && !!undoCommitProblem(c, { ...branchInfo, operation }),
          }),
        ]),
    { kind: "separator" },
    ...(many ? [] : [single("vcs.log.editMessage"), single("vcs.log.fixup"), single("vcs.log.squashInto")]),
    { kind: "action", action: "vcs.log.dropCommit", arg: many ? selection : c, label: "Drop Commits" },
    ...(many ? [{ kind: "action" as const, action: "vcs.log.squashCommits", arg: selection }] : []),
    ...(many ? [] : [single("vcs.log.interactiveRebase")]),
    single("vcs.log.pushUpToHere"),
    { kind: "separator" },
    ...(branchActions.length > 2 ? [{ label: "Branches", submenu: branchActions }] : branchActions),
    single("vcs.log.newBranch"),
    single("vcs.log.newTag"),
    { kind: "separator" },
    single("vcs.log.goToChild"),
    single("vcs.log.goToParent", { disabled: !c.parents.length }),
    { kind: "separator" },
    { kind: "action", action: "vcs.log.openInBrowser", arg: c, disabled: many },
  ];
}
