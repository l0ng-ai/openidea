import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { editorService, maybeEditorService } from "@/workbench/contributions";
import { pickItems } from "@/workbench/inputDialogs";
import { refreshConnection, repositoryKey, useGhRepository } from "../data/repository";
import { copyUrl, openInBrowser } from "../data/local";
import type { IssueRow } from "./api";
import { issueBranchName, issueData, issueInput, rememberIssueBranch, type IssueInput } from "./input";
import { reloadIssues, useGhIssueList } from "./list";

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

function resolveIssueRow(arg?: unknown): IssueRow | null {
  if (typeof arg === "number") {
    return useGhIssueList.getState().items.find((i) => i.number === arg) ?? null;
  }
  if (arg && typeof arg === "object") {
    const d = arg as Partial<IssueRow>;
    if (typeof d.number === "number" && typeof d.title === "string" && (d.state === "OPEN" || d.state === "CLOSED"))
      return d as IssueRow;
    if (typeof d.number === "number") {
      return useGhIssueList.getState().items.find((i) => i.number === d.number) ?? null;
    }
  }
  const s = useGhIssueList.getState();
  if (s.selectedNumber !== null) {
    return s.items.find((i) => i.number === s.selectedNumber) ?? null;
  }
  const active = maybeEditorService()?.activeInput?.();
  const data = active ? issueData(active) : null;
  return data ? { number: data.number, title: data.title, state: data.state } : null;
}

function fallbackIssueUrl(arg?: unknown): string | null {
  if (!arg || typeof arg !== "object") return null;
  const url = (arg as { fallbackUrl?: unknown }).fallbackUrl;
  return typeof url === "string" && url.length > 0 ? url : null;
}

function resolveIssueUrl(arg?: unknown): string | null {
  const connection = useGhRepository.getState().connection;
  if (!connection) return null;
  const row = resolveIssueRow(arg);
  if (row) return row.url ?? `${connection.repository.url}/issues/${row.number}`;
  if (typeof arg === "number") return `${connection.repository.url}/issues/${arg}`;
  return null;
}

export async function openIssue(arg?: unknown) {
  const connection = useGhRepository.getState().connection;
  const row = resolveIssueRow(arg);
  if (!connection || !row) {
    const fallback = fallbackIssueUrl(arg);
    if (fallback) await openInBrowser(fallback);
    return;
  }
  await editorService().openInput(issueInput(repositoryKey(connection.coordinates), row), { focus: true });
}

export async function openIssueInBrowser(arg?: unknown) {
  const url = resolveIssueUrl(arg);
  if (url) await openInBrowser(url);
}

export async function copyIssueUrl(arg?: unknown) {
  const url = resolveIssueUrl(arg);
  if (url) await copyUrl(url);
}

export async function refreshIssues() {
  if (!useGhRepository.getState().connection) await refreshConnection();
  if (useGhRepository.getState().connection) await reloadIssues();
}

export async function createIssueBranch(arg?: unknown) {
  const input = maybeEditorService()?.activeInput?.();
  const connection = useGhRepository.getState().connection;
  if (!connection) return;
  const repoKey = repositoryKey(connection.coordinates);
  const direct = asIssueInput(arg);
  const row = !direct && arg !== undefined ? resolveIssueRow(arg) : null;
  const issue =
    direct ??
    (row ? { repository: repoKey, number: row.number, title: row.title, state: row.state } : null) ??
    (input && issueData(input));
  if (!issue || repoKey !== issue.repository) return;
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
