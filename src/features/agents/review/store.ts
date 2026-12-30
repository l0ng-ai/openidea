/** The project's review queue: files with agent edits still waiting for Keep or Undo. */
import { create } from "zustand";
import type { AgentReviewFile } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";

export const useReview = create<{ files: ReadonlyMap<string, AgentReviewFile> }>(() => ({ files: new Map() }));

/** The real path of each file opened by another name, a symbolic link: the queue uses it. */
const realPaths = new Map<string, string>();

export function setRealPath(opened: string, real: string) {
  if (opened !== real) realPaths.set(opened, real);
}

export const queuePath = (path: string) => realPaths.get(path) ?? path;

/** The queue's entry for the file an editor shows. */
export const queuedFile = (path: string, files = useReview.getState().files) => files.get(queuePath(path));

let generation = 0;

export function receiveReview(files: readonly AgentReviewFile[]) {
  generation++;
  useReview.setState({ files: new Map(files.map((f) => [f.path, f])) });
}

/** The queue is full: without this a file with no marks would read as one the agent left alone. */
export function warnLeftOut() {
  notifications().notify({
    level: "warning",
    title: "Some agent changes aren't marked for review",
    body: "The changes waiting for Keep or Undo already take up 64 MB. Keep or undo some to make room for the next turn. Show changes in the task lists every file.",
    group: "tools",
  });
}

export function resetReview() {
  receiveReview([]);
}

/** The queue as it stands on connecting: the backend announces only changes. */
export async function loadReview() {
  const at = generation;
  try {
    const files = await call(commands.agentReviewFiles());
    // An event that arrived meanwhile is newer than this answer.
    if (at === generation) receiveReview(files);
  } catch {
    // A server without review has no queue.
  }
}
