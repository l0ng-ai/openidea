import { useProject } from "@/platform/project";
import type { EditorInput } from "@/workbench/contributions";
import type { GHRepositoryCoordinates } from "../api/types";
import type { IssueRow } from "./api";

export const ISSUE_KIND = "github.issue";

export interface IssueInput extends IssueRow {
  repository: string;
}

export function issueInput(repository: string, row: IssueRow): EditorInput {
  const data: IssueInput = { repository, number: row.number, title: row.title, state: row.state };
  return { kind: ISSUE_KIND, key: `${ISSUE_KIND}:${repository}#${row.number}`, data };
}

export function issueData(input: EditorInput): IssueInput | null {
  const d = input.data as Partial<IssueInput> | undefined;
  return input.kind === ISSUE_KIND &&
    typeof d?.number === "number" &&
    typeof d.repository === "string" &&
    typeof d.title === "string"
    ? (d as IssueInput)
    : null;
}

export function issueBranchName(issue: IssueRow) {
  const normalized = issue.title
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const slug = [...normalized].slice(0, 48).join("").replace(/-+$/, "");
  return [`issue-${issue.number}`, slug].filter(Boolean).join("-");
}

export function hasClosingReference(description: string, number: number): boolean {
  return new RegExp(`(?:^|[\\s(])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${number}(?:$|[^\\d])`, "i").test(
    description,
  );
}

type Checkout = GHRepositoryCoordinates & { root?: string | null };

function branchKey(repo: Checkout, branch: string) {
  const root = repo.root ?? useProject.getState().project?.root ?? "";
  const host = (repo.host ?? "github.com").toLowerCase();
  const owner = repo.owner.toLowerCase();
  const name = repo.name.toLowerCase();
  return `openidea.github.issueBranch.v1:${root}:${host}/${owner}/${name}:${branch}`;
}

export function rememberIssueBranch(repo: Checkout, branch: string, number: number) {
  try {
    localStorage.setItem(branchKey(repo, branch), String(number));
  } catch {
    /* storage unavailable */
  }
}

export function issueForBranch(repo: Checkout, branch: string): number | null {
  try {
    return Number(localStorage.getItem(branchKey(repo, branch))) || null;
  } catch {
    return null;
  }
}
