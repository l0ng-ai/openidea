import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { pickItems } from "@/workbench/inputDialogs";
import { useGhRepository, repositoryKey } from "../data/repository";
import { openInBrowser } from "../data/local";
import { issueBranchName, issueData, rememberIssueBranch, type IssueInput } from "./input";

export function newIssue() {
  const connection = useGhRepository.getState().connection;
  if (connection) return openInBrowser(`${connection.repository.url}/issues/new/choose`);
}

function asIssueInput(arg: unknown): IssueInput | null {
  if (!arg || typeof arg !== "object") return null;
  const d = arg as Partial<IssueInput>;
  return typeof d.number === "number" && typeof d.repository === "string" && typeof d.title === "string"
    ? (d as IssueInput)
    : null;
}

export async function createIssueBranch(arg?: unknown) {
  const input = maybeEditorService()?.activeInput?.();
  const issue = asIssueInput(arg) ?? (input && issueData(input));
  const connection = useGhRepository.getState().connection;
  if (!connection || !issue || repositoryKey(connection.coordinates) !== issue.repository) return;
  const branches = await call(commands.vcsBranches(connection.root));
  if (connection !== useGhRepository.getState().connection) return;
  const choices = branches
    .filter((b) => !b.remote || !b.name.endsWith("/HEAD"))
    .sort((a, b) => Number(b.current) - Number(a.current));
  if (!choices.length) return;
  const picked = await pickItems({
    title: "Choose Base Branch",
    multiple: false,
    filter: true,
    items: choices.map((b, i) => ({ key: String(i), label: b.name })),
  });
  if (!picked?.length || connection !== useGhRepository.getState().connection) return;
  const base = choices[Number(picked[0])]!;
  await executeAction("vcs.newBranch", {
    repo: connection.root,
    from: { name: base.name, remote: base.remote },
    suggestedName: issueBranchName(issue),
    onCreated: (branch: string) =>
      rememberIssueBranch({ ...connection.coordinates, root: connection.root }, branch, issue.number),
  });
}
