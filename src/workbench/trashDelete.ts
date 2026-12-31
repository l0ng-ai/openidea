import { commandSession } from "@/platform/hostCommands";
import { isCancelled } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { isTrashUnavailable, type TrashSupport } from "@/platform/trash";
import { ask } from "@/workbench/messages";

const olderServer = () =>
  tx("This server's version may delete permanently if the Trash is unavailable. Update the server to be asked first.");

/** What a Delete confirmation says happens to the items, one line each. */
export function deleteNotice(support: TrashSupport): string[] {
  if (support === "none") return [tx("Items are deleted permanently.")];
  if (support === "trash") return [tx("Items are moved to the Trash.")];
  return [tx("Items are moved to the Trash."), olderServer()];
}

/** The extra line of an Overwrite question on a host without a Trash, or one that can't say. */
export function overwriteNotice(support: TrashSupport): string | null {
  if (support === "none") return tx("This host has no Trash: the existing file is deleted permanently.");
  if (support === "unknown") return olderServer();
  return null;
}

export interface TrashDeleteResult<T> {
  /** Deleted items, in the order of the paths given. */
  deleted: Array<{ path: string; value: T }>;
  /** Items that failed for another reason. Items the user kept when asked are in neither list. */
  failed: Array<{ path: string; error: unknown }>;
}

const nameOf = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

/**
 * Deletes `paths` in order through `remove`, to the Trash unless `permanently` (the user already
 * agreed to a permanent delete). Items the Trash refused stay in place until one question —
 * Delete Permanently, Cancel being the default — and only those are deleted again, permanently.
 * A cancellation thrown by `remove` stops before that item.
 */
export async function deleteToTrash<T>(
  paths: readonly string[],
  remove: (path: string, permanently: boolean) => Promise<T>,
  permanently = false,
  // null means the host lacks batch support. A short reply means cancellation after the reported items.
  removeMany?: (paths: string[], permanently: boolean) => Promise<({ value: T } | { error: unknown })[] | null>,
): Promise<TrashDeleteResult<T>> {
  // Never continue a confirmed deletion on a different connection.
  const session = commandSession();
  const deleted: TrashDeleteResult<T>["deleted"] = [];
  const failed: TrashDeleteResult<T>["failed"] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  const attempt = async (items: readonly string[], permanent: boolean) => {
    if (session !== commandSession()) return false;
    const reject = (path: string, error: unknown) => {
      if (!permanent && isTrashUnavailable(error)) refused.push({ path, reason: error.message });
      else failed.push({ path, error });
    };
    const batch = items.length > 1 && removeMany ? await removeMany([...items], permanent) : null;
    if (batch) {
      batch.forEach((result, i) => {
        if ("error" in result) reject(items[i]!, result.error);
        else deleted.push({ path: items[i]!, value: result.value });
      });
      return batch.length === items.length;
    }
    for (const path of items) {
      if (session !== commandSession()) return false;
      try {
        // oxlint-disable-next-line no-await-in-loop -- deletes run in selection order
        deleted.push({ path, value: await remove(path, permanent) });
      } catch (error) {
        if (isCancelled(error)) return false;
        reject(path, error);
      }
    }
    return true;
  };
  const completed = await attempt(paths, permanently);
  if (completed && refused.length && session === commandSession()) {
    const reason = refused[0]!.reason.trim().replace(/\.+$/, "");
    const count = refused.length;
    const name = nameOf(refused[0]!.path);
    const { button } = await ask({
      title: "Delete Permanently",
      icon: "warning",
      body:
        count === 1
          ? tx`Can't move '${name}' to the Trash: ${reason}. Delete it permanently?`
          : tx`Can't move ${count} items to the Trash: ${reason}. Delete them permanently?`,
      buttons: [
        { id: "delete", label: "Delete Permanently" },
        { id: "cancel", label: "Cancel", primary: true },
      ],
    });
    if (button === "delete") {
      const retry = refused.map(({ path }) => path);
      try {
        await attempt(retry, true);
      } catch (error) {
        // A transport error on the retry must not hide the files already moved to the Trash.
        for (const path of retry) failed.push({ path, error });
      }
    }
  }
  const order = new Map(paths.map((p, i) => [p, i]));
  deleted.sort((a, b) => order.get(a.path)! - order.get(b.path)!);
  return { deleted, failed };
}
