import { commands, IpcError, isTauri } from "@/platform/ipc";
import { hostOs, useRemote } from "@/platform/remote";

let known: Promise<boolean> | null = null;

// A window attaches to (or leaves) a remote server in place: the files are then another host's.
useRemote.subscribe((state, previous) => {
  if (state.session !== previous.session) known = null;
});

/**
 * Whether the host that runs this window's file commands (the server in a remote window) has a
 * Trash that Delete moves items to. Android has none: deletes there are permanent.
 */
export function hostHasTrash(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(true);
  const pending = (known ??= commands.fsHasTrash().catch(() => {
    known = null;
    return hostOs() !== "android";
  }));
  return pending;
}

/** The item is still in place: it could not go to the Trash, and the message says why. */
export function isTrashUnavailable(e: unknown): e is IpcError {
  return e instanceof IpcError && e.data?.type === "trashUnavailable";
}
