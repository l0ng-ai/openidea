/**
 * Files created / deleted by an explicit IDE action (New File, Copy, Delete,
 * file templates), as opposed to changes seen by the file watcher. VCS uses
 * this for Settings › Version Control › Confirmation.
 */
import type { FileMove } from "./ipc";
import { isSameOrInside } from "./paths";

export interface FileOperation {
  kind: "created" | "deleted";
  paths: string[];
  /** Companion files eligible for deletion confirmation, restricted by the operation's snapshot. */
  deletedSidecars?: string[];
}

type Listener = (op: FileOperation) => void;
const listeners = new Set<Listener>();

export function notifyFileOperation(op: FileOperation) {
  for (const l of listeners) {
    try {
      l(op);
    } catch (e) {
      console.warn("file operation listener failed", e);
    }
  }
}

export function onFileOperation(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `path` after `moves`. */
export function movedPath(path: string, moves: readonly FileMove[]): string {
  let p = path;
  for (const m of moves) if (isSameOrInside(p, m.from)) p = m.to + p.slice(m.from.length);
  return p;
}

const moveListeners = new Set<(moves: readonly FileMove[]) => void | Promise<void>>();
const pendingMoves = new Map<Promise<unknown>, string | null>();

/** Tracks the move from before disk changes until the successful mappings have been published. */
export async function trackFileMove<T>(root: string | null, run: () => Promise<T>): Promise<T> {
  const move = Promise.resolve().then(run);
  pendingMoves.set(move, root);
  try {
    return await move;
  } finally {
    pendingMoves.delete(move);
  }
}

/** Watcher notifications can precede the result of an explicit move in the same project. */
export function pendingFileMoves(root: string | null) {
  const moves = [...pendingMoves].filter(([, project]) => project === root).map(([move]) => move);
  return moves.length ? Promise.allSettled(moves) : null;
}

/** Explicit moves (including Undo), before editors reopen at their new paths. */
export async function notifyFilesMoved(moves: readonly FileMove[]): Promise<void> {
  for (const listener of moveListeners) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- listeners run in registration order before editors reopen; failures stay in sequence
      await listener(moves);
    } catch (e) {
      console.warn("file move listener failed", e);
    }
  }
}

export function onFilesMoved(listener: (moves: readonly FileMove[]) => void | Promise<void>): () => void {
  moveListeners.add(listener);
  return () => moveListeners.delete(listener);
}
