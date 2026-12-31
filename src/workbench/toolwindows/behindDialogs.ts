import type { Window as NativeWindow } from "@tauri-apps/api/window";
import { Window } from "@tauri-apps/api/window";
import { windowLabel } from "@/platform/auxWindow";
import { call, commands } from "@/platform/ipc";
import { isDialogShown, onDialogsChange } from "@/ui/popupState";

/**
 * Dialogs open in the project window, and the system keeps a detached tool window above it. While a
 * dialog is shown the tool window goes behind; one that had the focus gets it back afterwards.
 * Returns a function that stops it.
 */
export function keepBehindDialogs(tool: NativeWindow, floating: boolean, child: { document: Document }): () => void {
  let behind = false;
  let hadFocus = false;
  const sync = () => {
    const shown = isDialogShown();
    if (shown === behind) return;
    behind = shown;
    if (shown) hadFocus = child.document.hasFocus();
    const focus = hadFocus;
    void call(commands.windowToolWindowBehind(tool.label, floating, shown))
      .then(async () => {
        if (!focus || behind !== shown) return;
        const target = shown ? await Window.getByLabel(windowLabel()) : tool;
        await target?.setFocus();
      })
      .catch((e) => console.warn("cannot reorder the tool window", e));
  };
  const stop = onDialogsChange(sync);
  sync();
  return stop;
}
