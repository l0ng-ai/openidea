/** IDEA keeps editors on files that a refactoring moves or renames: they reopen at the new paths. */
import type { FileMove } from "@/bindings";
import { openEditorPaths } from "@/editor/api";
import { offsetsToRange } from "@/editor/lsp/positions";
import { movedPath, notifyFilesMoved, trackFileMove } from "@/platform/fileOps";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { maybeEditorService } from "@/workbench/contributions";

export async function saveAllQuietly(editor: { saveAll(): Promise<void> }) {
  try {
    await editor.saveAll();
  } catch {
    /* unsaved files are reported by the editor */
  }
}

/** Moves in the opposite direction, last first: what Undo of `moves` does. */
export function reversedMoves(moves: readonly FileMove[]): FileMove[] {
  return [...moves].reverse().map((m) => ({ from: m.to, to: m.from }));
}

/**
 * Runs `run`, which moves the files `done` names, with the editors following: unsaved changes
 * are saved first (unless `save` is false), tabs reopen at the new paths.
 */
export async function withEditorsFollowing<T>(
  run: () => Promise<T>,
  done: (r: T) => readonly FileMove[],
  { save = true }: { save?: boolean } = {},
): Promise<T> {
  const projectRoot = () => useProject.getState().project?.root ?? null;
  const root = projectRoot();
  const editor = maybeEditorService();
  const openBefore = editor ? openEditorPaths() : [];
  if (editor && save) await saveAllQuietly(editor);
  const active = editor?.activePath() ?? null;
  const last = editor?.lastTextEditor?.();
  const range = last?.state.selection.main;
  const selected = last && range && !range.empty ? offsetsToRange(last.state.doc, range.from, range.to) : null;
  const { result, applied } = await trackFileMove(root, async () => {
    const result = await run();
    const applied = done(result);
    if (root === projectRoot()) await notifyFilesMoved(applied);
    return { result, applied };
  });
  if (root !== projectRoot()) return result;
  const open = openBefore.filter((p) => applied.some((m) => isSameOrInside(p, m.from)));
  if (applied.length)
    emitLocalIdeEvent({
      type: "fsChanged",
      created: applied.map((m) => m.to),
      modified: [],
      removed: applied.map((m) => m.from),
    });
  if (!editor || !open.length) return result;
  // The tabs only reopen at the new paths: Back / Forward keeps the places it had (moved above).
  const reopen = async () => {
    // The editor closes tabs of removed files in a queue; an open that starts before an
    // active tab's close counts as superseded and stays in the background.
    // oxlint-disable-next-line no-await-in-loop -- queued closes must finish before any open starts
    for (const p of open) await editor.closePath?.(p).catch(() => false);
    const context = active ?? last?.path;
    const ordered = context && open.includes(context) ? [...open.filter((p) => p !== context), context] : open;
    for (const p of ordered) {
      const selection =
        p === last?.path && selected
          ? { ...selected.start, endLine: selected.end.line, endCol: selected.end.col }
          : undefined;
      // oxlint-disable-next-line no-await-in-loop -- opens follow closes; the context tab is deliberately last
      await editor
        .openFile(movedPath(p, applied), {
          focus: false,
          selection,
          selectionDoc: selection ? last?.state.doc : undefined,
        })
        .catch(() => {});
    }
    if (active && !open.includes(active)) await editor.openFile(active, { focus: false }).catch(() => {});
  };
  await (editor.withoutNavigationHistory ? editor.withoutNavigationHistory(reopen) : reopen());
  return result;
}

/**
 * Editors follow `moves` that a workspace edit already made (a server's rename, Move, a quick
 * fix): called when the backend reports the edit, before the file watcher closes their tabs.
 */
export function editorsFollowAppliedMoves(moves: readonly FileMove[]): Promise<void> {
  if (!moves.length) return Promise.resolve();
  return withEditorsFollowing(
    () => Promise.resolve(),
    () => moves,
    { save: false },
  );
}
