import type { Branch } from "@/bindings";
import { isActionEnabled, isActionVisible, useActions, type Action } from "@/platform/actions";
import { evaluateWhen, getContext, type ContextKeys } from "@/platform/context";
import type { MenuItem } from "@/ui";
import {
  gitBranchActions,
  type GitActionArgument,
  type GitActionContext,
  type GitBranchAction,
} from "@/workbench/gitActions";
import { branchRef } from "./branchOps";
import type { PopupAction } from "./branches";

const gitContext = { vcsKind: "git", vcsAnyGit: true } as const;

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
