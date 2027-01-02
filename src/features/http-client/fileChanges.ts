import { call, commands, isErrorKind } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { maybeEditorService } from "@/workbench/contributions";

/** Read the file again, or drop it: a deleted file isn't read, as an editor may still hold its unsaved text. */
export type FileChange = "read" | "gone";

/** What an `fsChanged` event says of each file `isSource` accepts. One deleted and created again is read. */
export function fileChanges(
  e: { created: readonly string[]; modified: readonly string[]; removed: readonly string[] },
  isSource: (path: string) => boolean,
): Map<string, FileChange> {
  const changes = new Map<string, FileChange>();
  const add = (paths: readonly string[], change: FileChange) => {
    for (const path of paths.map(ipcPath)) if (isSource(path)) changes.set(path, change);
  };
  add(e.removed, "gone");
  add(e.created, "read");
  add(e.modified, "read");
  return changes;
}

/**
 * Which of `paths` are open in the editor but no longer on disk: reading one returns its unsaved text.
 * Only a definite answer counts: a check that fails or times out says nothing of the file.
 */
export async function deletedDrafts(paths: string[]): Promise<Set<string>> {
  const open = new Set(maybeEditorService()?.openPaths?.().map(ipcPath));
  const gone = await Promise.all(
    paths.map(
      (path) =>
        open.has(path) &&
        call(commands.fsEntryKind(path)).then(
          (kind) => kind !== "file",
          // `invalidInput`: a parent folder was replaced by a file.
          (e: unknown) => isErrorKind(e, "notFound") || isErrorKind(e, "invalidInput"),
        ),
    ),
  );
  return new Set(paths.filter((_, i) => gone[i]));
}
