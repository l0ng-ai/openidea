import { redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { Action } from "@/platform/actions";
import { revealInFileManager } from "@/platform/fileManager";
import { t } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { pasteEditorText } from "@/editor/core/cm/clipboard";
import { selectReadingPane } from "@/ui";
import { maybeEditorService, notifications, runUndoHandlers } from "@/workbench/contributions";
import { showAbout } from "./AboutDialog";
import { quitApp } from "./closeGuard";
import { guessOs } from "./host";
import { showKeymapReference } from "./KeymapReference";
import { checkForUpdates } from "./updates";
import { readClipboardPlainText } from "@/platform/clipboard";

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export async function showLog(): Promise<void> {
  if (!isTauri()) return;
  try {
    const loc = await call(commands.appLogLocation());
    await revealInFileManager(loc.file ?? loc.dir, null);
  } catch (e) {
    notifications().notify({ level: "error", title: t("app.log.failed"), body: errorText(e) });
  }
}

/**
 * Edit menu items on Windows/Linux (macOS uses native roles). They act on the
 * focused element like the native commands would. Undo / Redo in an editor go
 * to its own history: the native stack misses programmatic edits (templates,
 * completion, refactorings).
 */
export function editCommand(command: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") {
  return () => {
    if (command === "undo" || command === "redo") {
      const focused = document.activeElement;
      if (
        focused instanceof Element &&
        focused.closest("[data-editor-area], [data-pane-id]") &&
        maybeEditorService()?.documentHistory?.(command)
      )
        return;
      const view = focused instanceof HTMLElement ? EditorView.findFromDOM(focused) : null;
      if (view) {
        (command === "undo" ? undo : redo)(view);
        return;
      }
      if (focused instanceof Element && runUndoHandlers(command, focused)) return;
    }
    if (command === "selectAll" && selectReadingPane(document.activeElement)) return;
    if (command === "paste") {
      const focused = document.activeElement;
      const view = focused instanceof HTMLElement ? EditorView.findFromDOM(focused) : null;
      const selection = view && view.contentDOM === focused ? view.state.selection : undefined;
      return readClipboardPlainText().then((text) => {
        if (view && selection?.ranges.some((range) => !range.empty)) {
          // CodeMirror owns the selection, including Vim's Visual range. Replace it in
          // one transaction so any cursor update sees the finished paste.
          if (text && focused === document.activeElement && view.state.selection.eq(selection) && !view.state.readOnly)
            view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
        } else if (view && selection && focused === document.activeElement) {
          // Empty selection in the focused editor: use the editor's own paste pipeline,
          // so large text inserts as one transaction instead of a slow DOM edit, and
          // CodeMirror splits CRLF itself instead of reading duplicate line breaks back.
          pasteEditorText(view, text);
        } else {
          document.execCommand("insertText", false, text);
        }
      });
    }
    document.execCommand(command);
  };
}

/** Registered only when the build has an update endpoint (`BuildInfo.updates`). */
export function updateActions(): Action[] {
  return [
    {
      id: "app.checkForUpdates",
      title: t("app.action.checkForUpdates"),
      category: t("app.category.help"),
      keywords: ["update", "upgrade", "version"],
      run: checkForUpdates,
    },
  ];
}

export function appActions(): Action[] {
  const os = guessOs();
  const edit = (id: string, command: Parameters<typeof editCommand>[0], key: string): Action => ({
    id,
    title: t(key),
    category: t("app.category.edit"),
    // The native ⌘C / Ctrl+C keep working unbound; listed so another key can be added (IDEA's $Copy…).
    hidden: true,
    keymap: true,
    run: editCommand(command),
  });
  return [
    { id: "app.about", title: t("app.action.about"), category: t("app.category.help"), icon: "info", run: showAbout },
    { id: "app.quit", title: t("app.action.quit", { os }), category: t("app.category.file"), run: () => quitApp() },
    {
      id: "help.keymapReference",
      title: t("app.action.keymapReference"),
      category: t("app.category.help"),
      icon: "keyboard",
      keywords: ["shortcuts", "keyboard", "keymap", "cheat sheet"],
      run: showKeymapReference,
    },
    {
      id: "help.showLog",
      title: t("app.action.showLog", { os }),
      category: t("app.category.help"),
      keywords: ["log", "logs", "openidea.log"],
      run: showLog,
    },
    edit("edit.undo", "undo", "app.action.undo"),
    edit("edit.redo", "redo", "app.action.redo"),
    edit("edit.cut", "cut", "app.action.cut"),
    edit("edit.copy", "copy", "app.action.copy"),
    edit("edit.paste", "paste", "app.action.paste"),
    edit("edit.selectAll", "selectAll", "app.action.selectAll"),
  ];
}
