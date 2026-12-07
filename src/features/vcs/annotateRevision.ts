/**
 * Annotating a file as of an earlier revision (IDEA's annotate family): the file at the first
 * parent of the annotated line's commit, or at a revision the user picks. Shown as a diff so the
 * change stays visible; the left pane is annotated by the viewer provider in
 * `annotateRevisionProvider`.
 */
import type { ChangedFile, Commit } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { relativePath } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import type { DiffData } from "./diffInput";
import { commitFileDiffData, openDiff } from "./diffInput";
import { repositoryPath } from "./repositoryPaths";
import { currentRepoRoot, repoOf } from "./store";

/** The diff that shows `commit` against its first parent; `null` for a root commit. */
export function previousRevisionDiffData(
  path: string,
  commit: Pick<Commit, "id" | "shortId" | "parents">,
): DiffData | null {
  const parent = commit.parents[0];
  if (!parent) return null;
  return {
    path,
    left: { type: "rev", rev: parent, label: parent.slice(0, 8) },
    right: { type: "rev", rev: commit.id, label: commit.shortId },
    annotateLeft: true,
  };
}

/**
 * The diff of `commit` (or any revision) against the working file, annotated on the left.
 * `historyPath` follows a rename: the file had another name at that revision.
 */
export function revisionDiffData(
  path: string,
  repo: string | null,
  commit: Pick<Commit, "id" | "shortId"> & { historyPath?: string | null },
): DiffData {
  const history = commit.historyPath ? repositoryPath(repo, commit.historyPath) : path;
  return {
    path,
    left: { type: "rev", rev: commit.id, label: commit.shortId, path: history },
    right: { type: "worktree" },
    annotateLeft: true,
  };
}

function notifyFailure(e: unknown, title = tx("Cannot annotate")): void {
  notifications().notify({
    group: "vcs",
    level: "error",
    title,
    body: e instanceof Error ? e.message : String(e),
  });
}

/** Opens `commit` against the working file, annotated on that side. */
export async function annotateAtRevision(
  path: string,
  commit: Pick<Commit, "id" | "shortId"> & { historyPath?: string | null },
): Promise<void> {
  try {
    await openDiff(revisionDiffData(path, repoOf(path), commit), { preview: false });
  } catch (e) {
    notifyFailure(e);
  }
}

/**
 * The annotate gutter's Annotate Revision (IDEA's): the file as of the line's commit, annotated.
 * `origin` is the file's path at that commit when it had another name.
 */
export async function annotateLineRevision(path: string, commit: string, origin?: string | null): Promise<void> {
  const data: DiffData = {
    path,
    left: { type: "rev", rev: commit, label: commit.slice(0, 8), path: origin ?? path },
    right: { type: "worktree" },
    annotateLeft: true,
  };
  try {
    await openDiff(data, { preview: false });
  } catch (e) {
    notifyFailure(e);
  }
}

/**
 * Opens the previous revision of `commit`, annotated: the line's history before the change. The
 * diff opens at its first change: the annotated line's number belongs to the working copy, not to
 * either revision.
 */
export async function annotatePreviousRevision(path: string, commit: string): Promise<void> {
  const repo = repoOf(path);
  try {
    const [found] = await call(
      commands.vcsLog(repo, { branch: commit, path: null, author: null, text: null, skip: 0, limit: 1 }),
    );
    const data = found ? previousRevisionDiffData(path, found) : null;
    if (!data) {
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx("No Previous Revision"),
        body: tx`${commit.slice(0, 8)} is the first commit of the file.`,
      });
      return;
    }
    await openDiff(data, { preview: false });
  } catch (e) {
    notifyFailure(e);
  }
}

/**
 * The annotate gutter's Show Diff (IDEA's): what `commit` changed in the file, against its first
 * parent, so a file the commit added or renamed shows as such. The file's history gives its name
 * at that commit when it was renamed later. `line` (0-based, in that commit's version of the file)
 * is where the diff opens: the change the clicked line came from, as IDEA scrolls to it.
 * `pathAtCommit` says `path` already is the file's name at `commit` (the blame's origin): its
 * history would only repeat that name, after walking all of it, so the commit is read directly.
 */
export async function showRevisionDiff(
  path: string,
  commit: string,
  line?: number | null,
  { pathAtCommit = false }: { pathAtCommit?: boolean } = {},
): Promise<void> {
  const repo = repoOf(path) ?? currentRepoRoot();
  if (!repo) return;
  const relative = relativePath(ipcPath(repo).replace(/\/$/, ""), ipcPath(path));
  const log = (file: string | null) =>
    call(
      commands.vcsLog(repo, {
        branch: commit,
        path: file,
        follow: !!file,
        author: null,
        text: null,
        skip: 0,
        limit: 1,
      }),
    );
  // Only this file's change: listing a large commit's changes would make Show Diff wait for all of them.
  const change = (name: string) => call(commands.vcsCommitFileChange(repo, commit, name));
  const show = (found: Commit, changed: ChangedFile) => {
    const data = commitFileDiffData({ ...found, repo }, changed);
    return openDiff(line == null ? data : { ...data, line, lineSide: "right" }, { preview: false });
  };
  try {
    if (pathAtCommit) {
      const [found] = await log(null);
      // The blamed line exists at `commit`, so the file can't be absent there. No change, or a
      // deletion, means Git spells the name otherwise (NFC against NFD, a case-only rename on a
      // case-insensitive disk): the history lookup below finds Git's spelling.
      const changed = found && (await change(relative));
      if (found && changed && changed.kind !== "deleted") return await show(found, changed);
    }
    const [inHistory] = await log(path);
    // A line's commit is in its file's history; a merge commit may not be, so read it directly then.
    const found = inHistory?.id === commit ? inHistory : (await log(null))[0];
    if (!found) return;
    const name = (found === inHistory && found.historyPath) || relative;
    await show(found, (await change(name)) ?? { path: name, kind: "modified", oldPath: null });
  } catch (e) {
    notifyFailure(e, tx("Could not show diff"));
  }
}
