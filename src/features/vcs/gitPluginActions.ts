import type { Branch, Commit } from "@/bindings";
import { isActionEnabled, isActionVisible, useActions, type Action } from "@/platform/actions";
import { evaluateWhen, getContext, type ContextKeys } from "@/platform/context";
import type { MenuItem } from "@/ui";
import {
  gitBranchActions,
  type GitActionArgument,
  type GitActionCommit,
  type GitActionContext,
  type GitBranchAction,
} from "@/workbench/gitActions";
import { branchRef } from "./branchOps";
import type { PopupAction } from "./branches";
import { commitRepo, type RepoCommit } from "./multiRoot";
import { currentRepoRoot, vcsKindOf } from "./store";

const gitContext = { vcsKind: "git", vcsAnyGit: true } as const;
const FULL_COMMIT_HASH = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

function availableGitActions(
  repositories: readonly string[],
  branch: GitActionContext["branch"],
  contributions: readonly GitBranchAction[],
  actions: ReadonlyMap<string, Action>,
  context: ContextKeys,
) {
  if (!repositories.length) return [];
  const arg: GitActionArgument = { gitAction: { repositories: [...repositories], branch } };
  const scoped = { ...context, ...gitContext };
  return contributions.flatMap(({ id, title, icon, when }) => {
    const action = actions.get(id);
    if (!action || !evaluateWhen(when ?? undefined, scoped) || !isActionVisible(action, scoped, arg)) return [];
    return [
      {
        id,
        label: title ?? action.title,
        icon: icon ?? action.icon,
        arg,
        verbatim: true,
        disabled: !isActionEnabled(action, scoped, arg),
      },
    ];
  });
}

export function gitBranchPopupActions(
  repositories: readonly string[],
  contributions: readonly GitBranchAction[],
  actions: ReadonlyMap<string, Action>,
  context: ContextKeys,
): PopupAction[] {
  return availableGitActions(repositories, null, contributions, actions, context).map((action) => ({
    ...action,
    group: "plugin-git",
  }));
}

export function gitBranchContextActions(
  { name, remote }: Pick<Branch, "name" | "remote">,
  repositories: readonly string[],
  done: () => void,
): MenuItem[] {
  const actions = availableGitActions(
    repositories,
    { name, remote, fullRef: branchRef(name, remote) },
    gitBranchActions("git.branch.context"),
    useActions.getState().actions,
    getContext(),
  );
  if (!actions.length) return [];
  return [
    { kind: "separator" },
    ...actions.map(({ id, ...item }): MenuItem => ({
      kind: "action",
      action: id,
      ...item,
      context: gitContext,
      before: done,
    })),
  ];
}

/**
 * Plugin items of `git.log.context` for the selected Git commits (display order, newest first).
 * Entries of one plugin sharing `submenu` are grouped; a submenu with one visible entry is flattened.
 */
export function gitLogContextActions(commits: readonly Commit[]): MenuItem[] {
  if (!commits.length) return [];
  const actionCommits: GitActionCommit[] = [];
  const repositories: string[] = [];
  const seenCommits = new Set<string>();
  const seenRepos = new Set<string>();
  for (const commit of commits) {
    if ((commit as RepoCommit).readOnly) return [];
    const repo = commitRepo(commit) ?? currentRepoRoot();
    if (!repo || vcsKindOf(repo) !== "git" || !FULL_COMMIT_HASH.test(commit.id)) return [];
    const hash = commit.id.toLowerCase();
    const key = `${repo}\u0000${hash}`;
    if (seenCommits.has(key)) continue;
    seenCommits.add(key);
    if (!seenRepos.has(repo)) {
      seenRepos.add(repo);
      repositories.push(repo);
    }
    actionCommits.push({ repository: repo, hash, subject: commit.summary });
  }
  if (!actionCommits.length) return [];
  const arg: GitActionArgument = { gitAction: { repositories, branch: null, commits: actionCommits } };
  const scoped = { ...getContext(), ...gitContext };
  const actions = useActions.getState().actions;
  const out: MenuItem[] = [];
  const groups = new Map<string, MenuItem[]>();
  for (const { id, pluginId, title, icon, when, submenu } of gitBranchActions("git.log.context")) {
    const action = actions.get(id);
    if (!action || !evaluateWhen(when ?? undefined, scoped) || !isActionVisible(action, scoped, arg)) continue;
    const item: MenuItem = {
      kind: "action",
      action: id,
      label: title ?? action.title,
      icon: icon ?? action.icon,
      arg,
      verbatim: true,
      disabled: !isActionEnabled(action, scoped, arg),
      context: gitContext,
    };
    if (!submenu) {
      out.push(item);
      continue;
    }
    const groupKey = `${pluginId ?? id}\u0000${submenu}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = [];
      groups.set(groupKey, group);
      out.push({ kind: "item", label: submenu, verbatim: true, submenu: group });
    }
    group.push(item);
  }
  if (!out.length) return [];
  const items = out.map((item) =>
    item.kind !== "action" && "submenu" in item && item.submenu?.length === 1 ? item.submenu[0]! : item,
  );
  return [{ kind: "separator" }, ...items];
}
