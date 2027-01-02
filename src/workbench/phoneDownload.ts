/** Single-file download into the phone's Downloads folder, with progress and notifications. */
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { isCancelled, nextRequestId } from "@/platform/ipc";
import { canPhoneDownload, cancelPhoneDownload, phoneDownloadFile } from "@/platform/phoneDownload";
import { notifications } from "./contributions";
import { upsertTask } from "./tasks";

export interface ActivePhoneDownload {
  request: number;
  name: string;
  done: number;
  /** `null` until the host reports the file size. */
  total: number | null;
  cancelling: boolean;
}

export const usePhoneDownloads = create<{ items: ActivePhoneDownload[] }>(() => ({ items: [] }));

function updateDownload(request: number, patch: Partial<ActivePhoneDownload>) {
  usePhoneDownloads.setState((s) => ({
    items: s.items.map((item) => (item.request === request ? { ...item, ...patch } : item)),
  }));
}

function removeDownload(request: number) {
  usePhoneDownloads.setState((s) => ({ items: s.items.filter((item) => item.request !== request) }));
}

export function cancelActivePhoneDownload(request: number): void {
  updateDownload(request, { cancelling: true });
  void cancelPhoneDownload(request).catch(() => {});
}

function displayName(path: string): string {
  const entry = path.includes("!/") ? path.slice(path.lastIndexOf("!/") + 2) : path;
  const parts = entry.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Downloads one remote file into the phone's Downloads folder. */
export async function downloadFileToPhone(path: string): Promise<boolean> {
  if (!path || !canPhoneDownload()) return false;
  const name = displayName(path);
  const request = nextRequestId();
  const task = {
    id: `phone-download-${request}`,
    title: tx("Downloading file"),
    message: name as string | null,
    fraction: null as number | null,
    cancel: () => cancelActivePhoneDownload(request),
  };
  usePhoneDownloads.setState((s) => ({
    items: [...s.items, { request, name, done: 0, total: null, cancelling: false }],
  }));
  upsertTask({ ...task, done: false });
  try {
    const result = await phoneDownloadFile(path, request, (progress) => {
      updateDownload(request, { done: progress.done, total: progress.total });
      upsertTask({
        ...task,
        fraction: progress.total > 0 ? Math.min(1, progress.done / progress.total) : null,
        done: false,
      });
    });
    notifications().notify({
      level: "info",
      title: tx`Downloaded ${result.name} to ${result.location}`,
      key: "phone.download",
      userInitiated: true,
      system: false,
    });
    return true;
  } catch (error) {
    if (isCancelled(error)) return false;
    notifications().notify({
      level: "error",
      title: tx`Cannot download ${name}`,
      body: error instanceof Error ? error.message : String(error),
      key: "phone.download",
      userInitiated: true,
      system: false,
    });
    return false;
  } finally {
    removeDownload(request);
    upsertTask({ ...task, done: true });
  }
}
