/** Single-file download from the paired host to the phone's Downloads folder. */
import { commandsRunElsewhere } from "./choosePath";
import { hostSupports, usePairedHost } from "./hostCommands";
import { IpcError, isTauri, type IdeError } from "./ipc";
import { Channel, invokeRuntime } from "./tauriCore";

export interface PhoneDownloadProgress {
  done: number;
  total: number;
}

export interface PhoneDownloadResult {
  name: string;
  location: string;
  bytes: number;
}

function asIpcError(error: unknown): Error {
  if (error instanceof IpcError || error instanceof Error) return error;
  if (error && typeof error === "object" && "kind" in error && "message" in error) {
    const e = error as { kind: IdeError["kind"]; message: unknown };
    return new IpcError({ kind: e.kind, message: String(e.message) });
  }
  return new Error(String(error));
}

/** Whether the paired phone backend can stream a file into the phone's Downloads folder. */
export function canPhoneDownload(): boolean {
  const host = usePairedHost.getState();
  return (
    isTauri() &&
    commandsRunElsewhere() &&
    host?.connection !== undefined &&
    hostSupports("fs_probe") &&
    hostSupports("fs_read_range")
  );
}

/** Reactive variant of {@link canPhoneDownload} for viewer toolbars. */
export function useCanPhoneDownload(): boolean {
  const host = usePairedHost();
  return (
    isTauri() &&
    commandsRunElsewhere() &&
    host?.connection !== undefined &&
    hostSupports("fs_probe") &&
    hostSupports("fs_read_range")
  );
}

/** Streams remote file `path` into Downloads on this phone via the native mobile backend. */
export async function phoneDownloadFile(
  path: string,
  request: number,
  onProgress?: (progress: PhoneDownloadProgress) => void,
): Promise<PhoneDownloadResult> {
  const session = usePairedHost.getState();
  if (session?.connection === undefined) {
    throw new IpcError({ kind: "unavailable", message: "Server disconnected" });
  }
  const channel = new Channel<PhoneDownloadProgress>();
  if (onProgress) channel.onmessage = onProgress;
  try {
    return await invokeRuntime<PhoneDownloadResult>("phone_download_file", {
      connection: session.connection,
      view: session.view ?? 0,
      path,
      request,
      onProgress: channel,
    });
  } catch (error) {
    throw asIpcError(error);
  }
}

/** Cancels an active download started by {@link phoneDownloadFile}. */
export function cancelPhoneDownload(request: number): Promise<void> {
  return invokeRuntime<null>("phone_cancel_download", { request }).then(() => undefined);
}
