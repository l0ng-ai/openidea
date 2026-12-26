import type { ByteRange } from "@/bindings";
import { fromBase64, toBase64 } from "./base64";
import { commandSession, hostSupports } from "./hostCommands";
import { tx } from "./i18n";
import { call, callDesktop, commands, IpcError, isErrorKind } from "./ipc";
import { basename } from "./project";
import { isRemoteWindow } from "./remote";

/** Text selected in the desktop's file dialog, including in a remote window. */
export function readDesktopText(path: string): Promise<string> {
  return isRemoteWindow() ? callDesktop<string>("fs_read_text", { path }) : call(commands.fsReadText(path));
}

/** `fs_read_range` returns at most this much per call (`ide_vfs::MAX_RANGE_LEN`). */
const RANGE_BYTES = 1024 * 1024;

/** A file of this computer, also from a remote window; null when it is over `maxBytes`. */
export async function readDesktopFile(path: string, maxBytes: number): Promise<File | null> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let total: number;
  do {
    // oxlint-disable-next-line no-await-in-loop -- the first range tells the size, the rest follow in order
    const range = await callDesktop<ByteRange>("fs_read_range", { path, offset, len: RANGE_BYTES });
    total = range.total;
    if (total > maxBytes) return null;
    const bytes = new Uint8Array(fromBase64(range.data));
    if (!bytes.length && offset < total) throw new Error(`${path} changed while reading`);
    chunks.push(bytes);
    offset += bytes.length;
  } while (offset < total);
  return new File(chunks, basename(path));
}

/** Write UTF-8 to a path already confirmed in the desktop's save dialog. */
export function writeDesktopText(path: string, text: string): Promise<void> {
  return writeDesktopBase64(path, toBase64(new TextEncoder().encode(text)));
}

/**
 * Write base64-encoded bytes to a path already confirmed in the desktop's save dialog. An existing
 * file is replaced in one step: it is still there when the write fails.
 */
export async function writeDesktopBase64(path: string, data: string): Promise<void> {
  if (isRemoteWindow()) return callDesktop("fs_replace_file_bytes", { path, data });
  const session = commandSession();
  if (hostSupports("fs_replace_file_bytes")) {
    try {
      await call(commands.fsReplaceFileBytes(path, data));
      return;
    } catch (e) {
      // A paired desktop advertises its own commands, not those of the server its project is on.
      const missing =
        e instanceof IpcError &&
        (e.kind === "protocol" || e.kind === "unavailable") &&
        e.message.includes("command fs_replace_file_bytes is not available remotely");
      if (!missing || commandSession() !== session) throw e;
    }
  }
  // A phone's host built before `fs_replace_file_bytes`.
  const sameHost = () => {
    if (commandSession() !== session) throw new Error(tx("Server disconnected"));
  };
  const kind = await call(commands.fsEntryKind(path)).catch((e: unknown) => {
    if (!isErrorKind(e, "notFound")) throw e;
    return null;
  });
  if (kind === "dir") throw new Error(tx`${path} is a directory`);
  sameHost();
  if (kind) {
    await call(commands.fsDelete(path, true));
    sameHost();
  }
  await call(commands.fsCreateFileBytes(path, data));
}
