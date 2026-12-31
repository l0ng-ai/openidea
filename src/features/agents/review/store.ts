/** The project's review queue: files with agent edits still waiting for Keep or Undo. */
import { create } from "zustand";
import type { AgentReviewFile, AgentReviewKeep } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";

export const useReview = create<{
  files: ReadonlyMap<string, AgentReviewFile>;
  /** Files kept since the last turn began. */
  answered: ReadonlySet<string>;
}>(() => ({ files: new Map(), answered: new Set() }));

/** The real path of each file opened by another name, a symbolic link: the queue uses it. */
const realPaths = new Map<string, string>();

export function setRealPath(opened: string, real: string) {
  if (opened !== real) realPaths.set(opened, real);
}

export const queuePath = (path: string) => realPaths.get(path) ?? path;

/** The queue's entry for the file an editor shows. */
export const queuedFile = (path: string, files = useReview.getState().files) => files.get(queuePath(path));

/** The files of the queue that have something to show, in the order they are walked. */
export const queueFiles = (files = useReview.getState().files) =>
  [...files.values()]
    .filter((f) => f.hunks > 0)
    .map((f) => f.path)
    .sort();

/** Whether a file other than the one an editor shows has something to show. */
export const queuedElsewhere = (path: string) => queueFiles().some((f) => f !== queuePath(path));

let generation = 0;
/** Counts the projects: an answer about an earlier one is not for this queue. */
let project = 0;

export function receiveReview(files: readonly AgentReviewFile[]) {
  generation++;
  const next = new Map(files.map((f) => [f.path, f]));
  useReview.setState((s) => ({ files: next, answered: new Set([...s.answered].filter((path) => !next.has(path))) }));
}

/**
 * Every Keep goes through here, as only it answers a file: Undo and a rollback take one out of
 * the queue too. Returns the files refused.
 */
export async function keepTargets(targets: readonly AgentReviewKeep[]): Promise<string[]> {
  const at = project;
  // Of a single change, only the last one answers the file.
  const whole = targets.filter((t) => !t.hunk || queuedFile(t.path)?.hunks === 1);
  const refused = await call(commands.agentReviewKeep([...targets]));
  if (at !== project) return refused;
  // The queue without them may have come before this answer, or even with a newer edit.
  const { files } = useReview.getState();
  const kept = whole.filter(
    ({ path, revision }) => !refused.includes(path) && (files.get(path)?.revision ?? revision) === revision,
  );
  if (kept.length) useReview.setState((s) => ({ answered: new Set([...s.answered, ...kept.map((t) => t.path)]) }));
  return refused;
}

/** A turn begins: with review off, or in a mode without it, what it edits again would not come back. */
export function forgetAnswered() {
  if (useReview.getState().answered.size) useReview.setState({ answered: new Set() });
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
  generation++;
  project++;
  useReview.setState({ files: new Map(), answered: new Set() });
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
