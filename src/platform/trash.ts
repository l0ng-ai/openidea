import { commands, IpcError, isTauri } from "@/platform/ipc";
import { commandSession } from "@/platform/hostCommands";

/**
 * `trash`: Delete moves items to the Trash and asks before deleting permanently. `none`: the host
 * has no Trash (Android); deletes are permanent. `unknown`: the host can't say (an older server,
 * whose Delete may still fall back to a permanent delete without asking).
 */
export type TrashSupport = "trash" | "none" | "unknown";

let known: { session: ReturnType<typeof commandSession>; result: Promise<TrashSupport> } | null = null;

/** The Trash of the host that runs this window's file commands (the server in a remote window). */
export function hostTrash(): Promise<TrashSupport> {
  // Plain-browser development keeps its files in memory (`projectFs`), where Undo brings them back.
  if (!isTauri()) return Promise.resolve("trash");
  const session = commandSession();
  if (known?.session === session) return known.result;
  const result = Promise.resolve()
    .then(() => commands.fsHasTrash())
    .then((has): TrashSupport => (has ? "trash" : "none"))
    .catch((): TrashSupport => {
      if (known?.result === result) known = null;
      return "unknown";
    });
  known = { session, result };
  return result;
}

/** The item is still in place: it could not go to the Trash, and the message says why. */
export function isTrashUnavailable(e: unknown): e is IpcError {
  return e instanceof IpcError && e.data?.type === "trashUnavailable";
}
