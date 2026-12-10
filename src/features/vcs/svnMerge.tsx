/** Subversion Reverse Merge of a revision (Log › Revert Revision). */
import { Channel } from "@tauri-apps/api/core";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { groupOf } from "./changes";
import { rootOf } from "./model";
import { errorMessage, logConsole, saveAll } from "./ops";
import { refreshNow, useVcs } from "./store";

async function confirmLocalChangesBeforeSvnMerge(repo: string | null): Promise<boolean> {
  await saveAll();
  await refreshNow();
  const { status, roots, repo: activeRepo } = useVcs.getState();
  const targetRepo = repo ?? activeRepo ?? roots[0] ?? null;
  const dirtyPaths = status
    .filter((file) => {
      if (groupOf(file) !== "changes") return false;
      if (!targetRepo) return true;
      return rootOf(file.path, roots) === targetRepo;
    })
    .map((file) => file.relPath);
  if (dirtyPaths.length === 0) return true;
  const { reviewLocalChanges } = await import("./LocalChangesReviewDialog");
  const decision = await reviewLocalChanges("svnMerge", [[targetRepo, dirtyPaths]], false);
  return decision !== null;
}

export async function svnRevertRevision(repo: string | null, revisionRaw: string) {
  const rev = Number.parseInt(revisionRaw.trim().replace(/^[rR]/, ""), 10);
  if (!Number.isFinite(rev) || rev <= 0) {
    notifications().notify({ group: "vcs", level: "error", title: tx`Invalid Subversion revision: ${revisionRaw}` });
    return;
  }
  if (!(await confirmLocalChangesBeforeSvnMerge(repo))) return;
  const req = nextRequestId();
  const channel = new Channel<string>();
  logConsole("cmd", `svn merge -c -${rev}`);
  channel.onmessage = (line) => {
    const trimmed = line.trimEnd();
    if (trimmed) logConsole("out", trimmed);
  };
  try {
    const res = await call(commands.svnRevertRevision(repo, req, rev, channel));
    await refreshNow();
    if (res.conflicted > 0) {
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: tx`Reverse merge of r${rev} left ${res.conflicted} conflicts`,
        actions: repo
          ? [{ label: tx("Resolve…"), run: () => void executeAction("vcs.resolveConflicts", { repositories: [repo] }) }]
          : undefined,
      });
    } else {
      notifications().notify({ group: "vcs", level: "info", title: tx`Reverse-merged r${rev} into working copy` });
    }
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: tx("Reverse Merge failed"),
      body: errorMessage(e),
    });
  }
}
