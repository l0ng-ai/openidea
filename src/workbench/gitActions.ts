import { create } from "zustand";
import type { RevisionComparisonLocation } from "@/bindings";
import { tx } from "@/platform/i18n";

export type GitBranchActionPlace = "git.branches.popup" | "git.branch.context";

export interface GitActionContext {
  repositories: string[];
  branch: { name: string; fullRef: string; remote: boolean } | null;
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
        typeof context.branch.remote === "boolean"))
  );
}

export interface GitBranchAction {
  id: string;
  title?: string;
  icon?: string;
  when?: string | null;
}

export const useGitBranchActions = create<Record<GitBranchActionPlace, readonly GitBranchAction[]>>(() => ({
  "git.branches.popup": [],
  "git.branch.context": [],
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

type RevisionComparisonService = (
  comparison: RevisionComparison,
  location: RevisionComparisonLocation,
) => Promise<void>;
let comparisonService: RevisionComparisonService | undefined;

export function provideRevisionComparisonService(open: RevisionComparisonService): () => void {
  comparisonService = open;
  return () => {
    if (comparisonService === open) comparisonService = undefined;
  };
}

export async function openRevisionComparison(
  comparison: RevisionComparison,
  location: RevisionComparisonLocation = "window",
): Promise<void> {
  if (!comparisonService) throw new Error(tx("Could not open comparison"));
  await comparisonService(comparison, location);
}
