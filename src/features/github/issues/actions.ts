import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { pickItems } from "@/workbench/inputDialogs";
import { useGhRepository, repositoryKey } from "../data/repository";
import { openInBrowser } from "../data/local";
import { issueBranchName, issueData, rememberIssueBranch } from "./input";

export function newIssue() {
  const connection = useGhRepository.getState().connection;
  if (connection) return openInBrowser(`${connection.repository.url}/issues/new/choose`);
}

export async function createIssueBranch() {
  const input = maybeEditorService()?.activeInput?.();
  const issue = input && issueData(input);
  const connection = useGhRepository.getState().connection;
  if (!connection || !issue || repositoryKey(connection.coordinates) !== issue.repository) return;
  const branches = await call(commands.vcsBranches(connection.root));
  if (connection !== useGhRepository.getState().connection) return;
  const choices = branches
    .filter((b) => !b.remote || !b.name.endsWith("/HEAD"))
    .sort((a, b) => Number(b.current) - Number(a.current));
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
