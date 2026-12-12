import { commands, IpcError, isTauri } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";

/**
 * `trash`: Delete moves items to the Trash and asks before deleting permanently. `none`: the host
 * has no Trash (Android); deletes are permanent. `unknown`: the host can't say (an older server,
 * whose Delete may still fall back to a permanent delete without asking).
 */
export type TrashSupport = "trash" | "none" | "unknown";

let known: Promise<TrashSupport> | null = null;

// A window attaches to (or leaves) a remote server in place: the files are then another host's.
useRemote.subscribe((state, previous) => {
  if (state.session !== previous.session) known = null;
});

/** The Trash of the host that runs this window's file commands (the server in a remote window). */
export function hostTrash(): Promise<TrashSupport> {
  // Plain-browser development keeps its files in memory (`projectFs`), where Undo brings them back.
  if (!isTauri()) return Promise.resolve("trash");
  const pending = (known ??= Promise.resolve()
    .then(() => commands.fsHasTrash())
    .then((has): TrashSupport => (has ? "trash" : "none"))
    .catch(() => {
      known = null;
      return "unknown";
    }));
  return pending;
}

/** The item is still in place: it could not go to the Trash, and the message says why. */
export function isTrashUnavailable(e: unknown): e is IpcError {
  return e instanceof IpcError && e.data?.type === "trashUnavailable";
}
