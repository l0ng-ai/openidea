/** Undo of pending hunks: in the editor as one of its own edits, elsewhere by the backend. */
import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import type { AgentReviewFile } from "@/bindings";
import { whenAllSynced, whenSynced, workspaceEditHistory, type EditorDocContext } from "@/editor/api";
import { useDocMeta } from "@/editor/core/model/document";
import { tx, useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { relativePath, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { holdingCaretLine, place, reviewField, setReview, type ReviewHunk } from "./hunks";
import { planAfter } from "./navigation";
import { loadReview, queuedFile } from "./store";

const warn = (title: string, body?: string) => notifications().notify({ level: "warning", title, body });
const failed = (e: unknown) =>
  warn("Couldn't undo the agent's changes", (e as { message?: string }).message ?? String(e));

function matches(a: ReviewHunk, b: ReviewHunk) {
  return a.from === b.from && a.to === b.to && a.oldText === b.oldText && a.newText === b.newText;
}

/**
 * Undoes `hunk`, or every pending hunk of the file without one, as a single edit of the
 * editor that Cmd/Ctrl+Z takes back.
 */
export async function undoInEditor(view: EditorView, ctx: EditorDocContext, hunk?: ReviewHunk): Promise<void> {
  const file = queuedFile(ctx.path);
  if (!file || file.pending || view.state.readOnly) return;
  const { doc } = view.state;
  const { revision, hunks, since, external } = view.state.field(reviewField);
  // Without the agent there was no file: only the backend can delete it.
  if (file.newFile) {
    if (revision !== file.revision) {
      warn("This change is no longer the same; review it again");
      return;
    }
    const after = planAfter(view, ctx.path);
    // Answering the confirmation is part of this Undo.
    if (await undoFiles([file], false, after.restart)) await after.go();
    after.stop();
    return;
  }
  const after = planAfter(view, ctx.path, hunk);
  try {
    await whenSynced(view);
    // Asked by the buffer's own path, which it is saved by: a folder replaced by a link may
    // lead it to another file by now.
    const answer = await call(commands.agentReviewHunks(ctx.path));
    const current = queuedFile(ctx.path);
    if (
      !current ||
      current.pending ||
      current.newFile ||
      current.path !== file.path ||
      current.revision > answer.revision ||
      view.state.readOnly
    ) {
      warn("This change is no longer the same; review it again");
      return;
    }
    const inPlace = answer.path === file.path;
    // Hunks of another text than the buffer's would replace the wrong lines.
    const same = inPlace && view.state.doc === doc && answer.text === doc.toString();
    if (same && !answer.exact) {
      warn(
        "Couldn't undo the agent's changes",
        tx("The encoding, BOM or line endings changed, or the earlier text can't be read in full"),
      );
      return;
    }
    const fresh = same ? answer.hunks.map((h) => place(h, doc)) : [];
    // Typing beside a hunk advances the revision before the next debounced answer.
    // Accept that only if every displayed hunk still matches at its mapped position.
    const allMatch = fresh.length === hunks.length && fresh.every((h, i) => matches(h, hunks[i]!));
    const localEdit = since && !external && allMatch;
    const chosen = hunk ? [hunk] : hunks;
    const shown = hunk ? fresh.some((h) => matches(h, hunk)) : allMatch;
    if (answer.pending || (answer.revision !== revision && !localEdit) || !shown || !chosen.length) {
      if (same) view.dispatch({ effects: setReview.of(answer) });
      warn("This change is no longer the same; review it again");
      return;
    }
    const unsaved = useDocMeta.getState()[ctx.path]?.dirty;
    const revert = () => {
      view.dispatch({
        changes: chosen.map((h) => ({ from: h.from, to: h.to, insert: h.oldText })),
        annotations: isolateHistory.of("full"),
        userEvent: "input.rollback",
      });
      after.accept();
    };
    // Holding the caret's line would take back the move to the next hunk.
    if (after.here) revert();
    else holdingCaretLine(view, revert);
    if (!unsaved) {
      await whenSynced(view);
      // Written as it is: no save participant may reformat the lines beside the hunk.
      if (!(await call(commands.docAutosave(ctx.doc)))) {
        warn(
          "The file was changed or deleted on disk after you edited it. Save it, or load the changes from disk, then try again.",
        );
        return;
      }
    }
    await after.go(chosen.reduce((shift, h) => shift + h.oldText.length - (h.to - h.from), 0));
  } catch (e) {
    failed(e);
  } finally {
    after.stop();
  }
}

function Confirmation({ files }: { files: readonly AgentReviewFile[] }) {
  const tx = useTx();
  const root = useProject((s) => s.project?.root) ?? "";
  const made = files.filter((f) => f.newFile && !f.unconfirmed);
  const unsure = files.filter((f) => f.newFile && f.unconfirmed);
  const changed = files.filter((f) => !f.newFile && f.unconfirmed);
  const list = (of: readonly AgentReviewFile[]) => (
    <ul>
      {of.map((f) => (
        <li key={f.path}>{relativePath(root, f.path)}</li>
      ))}
    </ul>
  );
  return (
    <>
      {/* Nothing goes back when every file is only deleted. */}
      {files.some((f) => !f.newFile) && (
        <p>{tx("The files go back to what they held before the agent. Your changes beside them stay.")}</p>
      )}
      {changed.length > 0 && (
        <>
          <p>{tx("OpenIDEA does not know whether the agent changed these files. Their changes will be undone too:")}</p>
          {list(changed)}
        </>
      )}
      {made.length > 0 && (
        <>
          <p>{tx("These files the agent created will be deleted:")}</p>
          {list(made)}
        </>
      )}
      {unsure.length > 0 && (
        <>
          <p>{tx("OpenIDEA does not know whether the agent made these files. They will be deleted too:")}</p>
          {list(unsure)}
        </>
      )}
    </>
  );
}

/**
 * Undoes whole files through the backend, as one operation that can be taken back. Deleting a
 * file, and undoing `all` of the queue, are confirmed first.
 */
export async function undoFiles(
  files: readonly AgentReviewFile[],
  all = false,
  confirmedByUser?: () => void,
): Promise<boolean> {
  if (!files.length) return false;
  if (all || files.some((f) => f.newFile)) {
    // Named by what it does: "Undo" beside "Cancel" reads as the same word in some languages.
    const deletesOnly = files.every((f) => f.newFile);
    const ok = !deletesOnly ? "Undo Changes" : files.length > 1 ? "Delete Files" : "Delete File";
    const confirmed = await confirm({
      title: tx(all ? "Undo All Agent Changes" : "Undo Agent Changes"),
      message: <Confirmation files={files} />,
      ok: tx(ok),
      focusCancel: true,
    });
    if (!confirmed) return false;
    confirmedByUser?.();
  }
  try {
    await whenAllSynced();
    // The revisions the user was asked about: a file that moved on since stops the whole edit.
    const id = await call(commands.agentReviewUndoFiles(files.map(({ path, revision }) => ({ path, revision }))));
    if (id == null) return false;
    notifications().notify({
      level: "info",
      title: "Agent changes undone",
      actions: [{ label: "Undo", run: () => workspaceEditHistory(id).catch(failed) }],
    });
    return true;
  } catch (e) {
    failed(e);
    await loadReview();
    return false;
  }
}
