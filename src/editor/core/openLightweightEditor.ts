import { getCurrentWindow } from "@tauri-apps/api/window";
import { EDITOR_READY, type EditorReadyResult } from "@/platform/auxWindow";
import { tx } from "@/platform/i18n";
import { call, commands, type EditorLaunch } from "@/platform/ipc";

const READY_MS = 30_000;

/** Opens a lightweight editor window; resolves to its report once it shows the file or tab. */
export async function openLightweightEditor(
  launch: EditorLaunch,
  background: string | null,
): Promise<EditorReadyResult> {
  const request = crypto.randomUUID();
  const parent = getCurrentWindow();
  let off: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<EditorReadyResult>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(tx("Timed out opening the editor window"))), READY_MS);
      void parent
        .listen<EditorReadyResult>(EDITOR_READY, ({ payload }) => {
          // A window of an earlier request that timed out can still report. A window that failed
          // before reading its launch has no request to echo.
          if (payload.request && payload.request !== request) return;
          if (payload.ok) resolve(payload);
          else reject(new Error(payload.error || tx("Could not open the editor window")));
        })
        .then((unlisten) => {
          off = unlisten;
          return call(commands.windowOpenEditor({ ...launch, request }, background));
        })
        .catch(reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    off?.();
  }
}
