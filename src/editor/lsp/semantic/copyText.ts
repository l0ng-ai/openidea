import { recordClipboard } from "@/editor/core/clipboardHistory";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";

/** Puts `text` on the clipboard and in Paste from History, for an intention that copies. */
export async function copyText(text: string): Promise<void> {
  try {
    await writeClipboardText(text);
    recordClipboard(text);
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot access the clipboard"),
      body: error instanceof Error ? error.message : String(error),
    });
  }
}
