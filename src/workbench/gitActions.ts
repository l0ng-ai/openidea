import { create } from "zustand";
import { tx } from "@/platform/i18n";

export type GitBranchActionPlace = "git.branches.popup" | "git.branch.context" | "git.log.context";

export interface GitActionCommit {
  repository: string;
  hash: string;
  subject: string;
}

export interface GitActionContext {
  repositories: string[];
  branch: { name: string; fullRef: string; remote: boolean } | null;
  commits?: GitActionCommit[];
}

export interface GitActionArgument {
  gitAction: GitActionContext;
}

export function isGitActionArgument(arg: unknown): arg is GitActionArgument {
  const context = (arg as Partial<GitActionArgument> | undefined | null)?.gitAction;
  return (
    !!context &&
    Array.isArray(context.repositories) &&
    context.repositories.every((repo) => typeof repo === "string") &&
    (context.branch === null ||
      (typeof context.branch?.name === "string" &&
        typeof context.branch.fullRef === "string" &&
        typeof context.branch.remote === "boolean")) &&
    (context.commits === undefined ||
      (Array.isArray(context.commits) &&
        context.commits.every(
          (commit) =>
            !!commit &&
            typeof commit.repository === "string" &&
            typeof commit.hash === "string" &&
            typeof commit.subject === "string",
        )))
  );
}

export interface GitBranchAction {
  id: string;
  pluginId?: string;
  title?: string;
  icon?: string;
  when?: string | null;
  submenu?: string | null;
}

export const useGitBranchActions = create<Record<GitBranchActionPlace, readonly GitBranchAction[]>>(() => ({
  "git.branches.popup": [],
  "git.branch.context": [],
  "git.log.context": [],
}));

export function gitBranchActions(place: GitBranchActionPlace): readonly GitBranchAction[] {
  return useGitBranchActions.getState()[place];
}

export function registerGitBranchAction(place: GitBranchActionPlace, action: GitBranchAction): () => void {
  useGitBranchActions.setState((s) => ({ [place]: [...s[place].filter((item) => item.id !== action.id), action] }));
  return () => useGitBranchActions.setState((s) => ({ [place]: s[place].filter((item) => item !== action) }));
}

export interface RevisionComparison {
  repository: string;
  left: string;
  right: string;
  leftLabel?: string | null;
  rightLabel?: string | null;
}

type RevisionComparisonService = (comparison: RevisionComparison) => void;
let comparisonService: RevisionComparisonService | undefined;

export function provideRevisionComparisonService(open: RevisionComparisonService): () => void {
  comparisonService = open;
  return () => {
    if (comparisonService === open) comparisonService = undefined;
  };
}

/** Opens the IDE's comparison of two commits, as Compare Versions does. */
export function openRevisionComparison(comparison: RevisionComparison): void {
  if (!comparisonService) throw new Error(tx("Could not open comparison"));
  comparisonService(comparison);
}
