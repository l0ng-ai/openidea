/** Keep of pending hunks: what was shown is accepted as it is; no file is written. */
import type { EditorView } from "@codemirror/view";
import type { AgentReviewKeep } from "@/bindings";
import { whenSynced, type EditorDocContext } from "@/editor/api";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { reviewField, setReview, type ReviewHunk } from "./hunks";
import { planAfter } from "./navigation";
import { queuedFile, queuePath } from "./store";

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
    const refused = await call(commands.agentReviewKeep([target]));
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
    const refused = await call(commands.agentReviewKeep([...targets]));
    if (refused.length) warn("Some changes are new since they were shown; they still wait");
  } catch (e) {
    failed(e);
  }
}
