/** Writing the file an Export dialog produces, and showing it in the browser. */
import { toBase64 } from "@/platform/base64";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { notifications } from "./contributions";
import { confirm } from "./messages";
import { deleteToTrash } from "./trashDelete";

async function exists(path: string): Promise<"file" | "dir" | null> {
  try {
    const kind = await call(commands.fsEntryKind(path));
    return kind === "dir" ? "dir" : "file";
  } catch {
    return null;
  }
}

interface ExportedFileOptions {
  /** Title of the Overwrite question. */
  title: string;
  /** Title of the notification when the file can't be written. */
  failed: string;
  /** Notification key and group. */
  key: string;
  group?: string;
  /** The user already agreed to replace this exact path. */
  confirmed?: boolean;
}

/** Writes `text` to `path`; false when the user kept an existing file or the write failed. */
export async function writeExportedFile(path: string, text: string, options: ExportedFileOptions): Promise<boolean> {
  const name = path.split(/[\\/]/).pop() ?? path;
  try {
    const kind = await exists(path);
    if (kind === "dir") throw new Error(tx`${path} is a directory`);
    if (kind === "file") {
      if (
        !options.confirmed &&
        !(await confirm({
          title: options.title,
          message: tx`File '${name}' already exists. Do you want to overwrite it?`,
          ok: "Overwrite",
        }))
      )
        return false;
      // The replaced file goes to the Trash; without one, the user decides.
      const { deleted, failed } = await deleteToTrash([path], (p, permanently) =>
        call(commands.fsDelete(p, permanently)),
      );
      if (failed[0]) throw failed[0].error;
      if (!deleted.length) return false;
    }
    await call(commands.fsCreateFileBytes(path, toBase64(new TextEncoder().encode(text))));
    return true;
  } catch (e) {
    notifications().notify({
      group: options.group,
      level: "error",
      title: options.failed,
      body: e instanceof Error ? e.message : String(e),
      key: options.key,
    });
    return false;
  }
}

/**
 * Opens an exported file with the system's browser as a file; a file outside the project (which that refuses)
 * goes through the built-in server instead. Never saves open editors.
 */
export async function openExportedFile(path: string): Promise<void> {
  try {
    await call(commands.fsOpenWithSystem(path));
    return;
  } catch {
    // Through the server below.
  }
  try {
    await call(commands.webOpen(await call(commands.webUrl(path)), null));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot open the browser",
      body: e instanceof Error ? e.message : String(e),
      key: "web-open",
    });
  }
}
