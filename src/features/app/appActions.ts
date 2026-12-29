import { executeAction, isActionKeyEnabled, type Action } from "@/platform/actions";
import { actionForShortcut } from "@/platform/keymap";
import { shortcutFamilies } from "@/platform/keymaps/shortcutInheritance";
import { revealInFileManager } from "@/platform/fileManager";
import { t } from "@/platform/i18n";
import { call, callDesktop, commands, isTauri } from "@/platform/ipc";
import { selectReadingPane } from "@/ui";
import { maybeEditorService, notifications, runUndoHandlers } from "@/workbench/contributions";
import { showAbout } from "./AboutDialog";
import { canDictate, startDictation } from "./dictation";
import { quitApp } from "./closeGuard";
import { guessOs } from "./host";
import { showKeymapReference } from "./KeymapReference";
import { checkForUpdates } from "./updates";
import { readClipboardPlainText } from "@/platform/clipboard";

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** The scene assistant passes explicit HKLs as its `arg`: `EN=<hkl>,CN=<hkl>`. */
function inputLayouts(arg: unknown): { english: string; chinese: string } {
  const raw = typeof arg === "string" ? arg : "";
  let english = "";
  let chinese = "";
  for (const part of raw.split(",")) {
    const [key, value] = part.split("=");
    if (key === "EN" && value) english = value;
    if (key === "CN" && value) chinese = value;
  }
  return { english, chinese };
}

async function switchInputMethod(language: "EN" | "CN" | "TOGGLE", arg: unknown, navigation?: string): Promise<void> {
  if (navigation) {
    await callDesktop("input_ordering_execute", { navigation, action: language });
    return;
  }
  const layouts = inputLayouts(arg);
  if (language === "TOGGLE") {
    await callDesktop("input_method_toggle", {
      englishLayout: layouts.english,
      chineseLayout: layouts.chinese,
    });
  } else {
    await callDesktop("input_method_set", {
      language,
      englishLayout: layouts.english,
      chineseLayout: layouts.chinese,
    });
  }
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
  return async () => {
    if (command === "undo" || command === "redo") {
      const focused = document.activeElement;
      if (
        focused instanceof Element &&
        focused.closest("[data-editor-area], [data-pane-id]") &&
        maybeEditorService()?.documentHistory?.(command)
      )
        return;
      const [{ redo, undo }, { EditorView }] = await Promise.all([
        import("@codemirror/commands"),
        import("@codemirror/view"),
      ]);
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
      const { EditorView } = await import("@codemirror/view");
      const view = focused instanceof HTMLElement ? EditorView.findFromDOM(focused) : null;
      const selection = view && view.contentDOM === focused ? view.state.selection : undefined;
      return readClipboardPlainText().then((text) => {
        // A Windows clipboard's "\r\n" becomes two line breaks through insertText, and one
        // transaction per line through the editor: paste the line feeds alone.
        const plain = text.replace(/\r\n?/g, "\n");
        if (view && selection) {
          // CodeMirror owns the caret, including Vim's Insert mode and its Visual range.
          // Replace it in one transaction so any cursor update sees the finished paste.
          if (plain && focused === document.activeElement && view.state.selection.eq(selection) && !view.state.readOnly)
            view.dispatch(view.state.replaceSelection(plain), { userEvent: "input.paste", scrollIntoView: true });
        } else {
          document.execCommand("insertText", false, plain);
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
  const actions: Action[] = [
    {
      id: "view.jumpToSource",
      title: "Jump to Source",
      category: "View",
      icon: "edit-source",
      hidden: true,
      keymap: true,
      run: () => {
        // Direct invocations (e.g. IdeaVim's EditSource) also target the focused view.
        const target = shortcutFamilies.get("view.jumpToSource")!.findLast((id) => {
          const action = actionForShortcut(id);
          return action && isActionKeyEnabled(action);
        });
        if (target) void executeAction(target);
      },
    },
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
    {
      id: "inputMethod.switchToEnglish",
      title: t("app.action.inputMethodEnglish"),
      category: t("app.category.edit"),
      keywords: ["ime", "input method", "english", "英文", "输入法"],
      hidden: true,
      run: (c) => switchInputMethod("EN", c.arg, c.inputOrderingNavigation),
    },
    {
      id: "inputMethod.switchToChinese",
      title: t("app.action.inputMethodChinese"),
      category: t("app.category.edit"),
      keywords: ["ime", "input method", "chinese", "中文", "输入法"],
      hidden: true,
      run: (c) => switchInputMethod("CN", c.arg, c.inputOrderingNavigation),
    },
    {
      id: "inputMethod.toggle",
      title: t("app.action.inputMethodToggle"),
      category: t("app.category.edit"),
      keywords: ["ime", "input method", "toggle", "切换", "输入法"],
      hidden: true,
      run: (c) => switchInputMethod("TOGGLE", c.arg, c.inputOrderingNavigation),
    },
  ];
  if (!import.meta.env.VITE_OPENIDEA_PHONE) {
    actions.push({
      id: "edit.startDictation",
      title: t("app.action.startDictation"),
      category: t("app.category.edit"),
      icon: "microphone",
      keywords: ["voice", "speech", "speak", "talk", "microphone", "voice typing", "speech to text"],
      // macOS Dictation and Windows voice typing type into the focused text field.
      enabled: () => canDictate(),
      run: startDictation,
    });
  }
  return actions;
}
