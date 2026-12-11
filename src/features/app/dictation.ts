/** Edit › Start Dictation: the system's speech-to-text, typing into the focused text field. */
import { t } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { isWebMode } from "@/platform/webBridge";
import { notifications } from "@/workbench/contributions";

/** macOS Dictation and Windows voice typing; nothing to start on Linux or in a browser. */
export function canDictate(): boolean {
  const os = usePlatform.getState().os;
  return isTauri() && !isWebMode() && (os === "macos" || os === "windows");
}

export async function startDictation(): Promise<void> {
  try {
    await call(commands.windowStartDictation());
  } catch (e) {
    notifications().notify({
      level: "error",
      title: t("app.dictation.failed"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}
