/** Keep of pending hunks: what was shown is accepted as it is; no file is written. */
import type { EditorView } from "@codemirror/view";
import type { AgentReviewKeep } from "@/bindings";
import { activeEditor, whenSynced, type EditorDocContext } from "@/editor/api";
import { useDocMeta } from "@/editor/core/model/document";
import { isSvgPath } from "@/platform/fileTypes";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import type { Mark } from "./answers";
import { reviewField, reviewHunks, setReview, type ReviewHunk } from "./hunks";
import { planAfter } from "./navigation";
import { keepTargets, queuedFile, queueFiles, queuePath, useReview } from "./store";

const warn = (title: string, body?: string) => notifications().notify({ level: "warning", title, body });
const failed = (e: unknown) =>
  warn("Couldn't keep the agent's changes", (e as { message?: string }).message ?? String(e));

/** Keeps `hunk`, or every hunk of the file without one, as the editor shows them. */
export async function keepInEditor(view: EditorView, ctx: EditorDocContext, hunk?: ReviewHunk): Promise<void> {
  const file = queuedFile(ctx.path);
  if (!file) return;
  // Of the answer on screen: a file that moved on since is refused.
  const { revision } = view.state.field(reviewField);
  const target = { path: file.path, revision, hunk: hunk ? { start: hunk.start, lines: hunk.lines } : null };
  const after = planAfter(view, ctx.path, hunk);
  try {
    await whenSynced(view);
    const refused = await keepTargets([target]);
    if (!refused.length) return await after.go();
    warn("This change is no longer the same; review it again");
    view.dispatch({ effects: setReview.of(await call(commands.agentReviewHunks(queuePath(ctx.path)))) });
  } catch (e) {
    failed(e);
  } finally {
    after.stop();
  }
}

/** Keeps every file as the queue lists it. */
export async function keepFiles(targets: readonly AgentReviewKeep[]): Promise<void> {
  if (!targets.length) return;
  try {
    const refused = await keepTargets(targets);
    if (refused.length) warn("Some changes are new since they were shown; they still wait");
  } catch (e) {
    failed(e);
  }
}

/**
 * Keeps the whole queue. Nothing takes Keep back, so it is confirmed first where no change is on
 * screen: always with `unseen`, else when the active editor shows none.
 */
export async function keepAll(unseen = false): Promise<void> {
  // As listed when asked: what the agent edits behind the question still waits.
  const targets = [...useReview.getState().files.values()].map(({ path, revision }) => ({
    path,
    revision,
    hunk: null,
  }));
  const count = queueFiles().length;
  const editor = activeEditor();
  if (count && (unseen || !editor || !reviewHunks(editor.view.state).length)) {
    const confirmed = await confirm({
      title: "Keep All Agent Changes",
      message:
        count === 1
          ? tx`The agent's changes in ${count} file will be kept. They are not shown here, and Keep can't be undone.`
          : tx`The agent's changes in ${count} files will be kept. They are not shown here, and Keep can't be undone.`,
      ok: "Keep All",
      focusCancel: true,
    });
    if (!confirmed) return;
  }
  await keepFiles(targets);
}

/**
 * Keeps the file at `path` with every change, as a view without the review's marks showed it:
 * `shown` is its text there, `null` when it has none to show (a binary file, an image). In the
 * queue, or only for that view's task when the queue doesn't hold it; nothing when refused.
 */
export async function keepShown(path: string, shown: string | null, deleted: boolean): Promise<Mark | undefined> {
  const refuse = (title = "This change is no longer the same; review it again") => {
    warn(title);
    return undefined;
  };
  try {
    if (queuedFile(path)) {
      if (shown === null) return refuse("The text of this file isn't shown here; open it to keep its changes");
      const { pending, text, path: real, revision } = await call(commands.agentReviewHunks(queuePath(path)));
      if (pending || shown !== text) return refuse();
      const refused = await keepTargets([{ path: real, revision, hunk: null }]);
      return refused.length ? refuse() : { by: "queue", text };
    }
    if (!deleted && shown !== null) {
      // The buffer on screen may be the user's, not saved yet.
      if (useDocMeta.getState()[path]?.dirty) return { by: "tab", text: shown };
      const [now] = await call(commands.fsDiffTexts([{ path, text: shown }]));
      if (now?.kind === "changes" && !now.changes.length) return { by: "tab", text: shown };
      // Too large to compare, it goes by its stamp as well.
      if (now?.kind !== "noText") return refuse();
    }
    const [stamp = null] = await call(commands.fsStamps([path]));
    if (deleted !== (stamp === null)) return refuse();
    if (deleted) return { by: "tab", stamp };
    // A stamp of the replacement must not answer for a different kind of file on screen.
    const { binary } = await call(commands.fsProbe(path));
    if (shown !== null && binary) return refuse();
    if (shown === null && !binary && !isSvgPath(path)) return refuse();
    return { by: "tab", stamp };
  } catch (e) {
    failed(e);
  }
}
