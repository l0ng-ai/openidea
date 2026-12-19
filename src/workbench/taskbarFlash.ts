/**
 * The attention request on this window's taskbar button (macOS: the Dock icon). The features that
 * flash it share one native request, so it is stopped only when none of them holds it any more.
 */
import { call, commands } from "@/platform/ipc";

type Holder = "breakpoint" | "agent";

const holders = new Set<Holder>();

export const holdsTaskbarFlash = (holder: Holder) => holders.has(holder);

/** `request` asks the shell for attention; a failed one holds nothing. */
export function holdTaskbarFlash(holder: Holder, request: () => Promise<unknown>) {
  holders.add(holder);
  void request().catch(() => holders.delete(holder));
}

/** Stops the flash unless something else still holds it (no-op when `holder` holds none: no extra IPC). */
export function releaseTaskbarFlash(holder: Holder) {
  if (!holders.delete(holder) || holders.size) return;
  void call(commands.windowFlashTaskbar(false)).catch(() => undefined);
}
