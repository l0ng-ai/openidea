/** Python Console: an interactive interpreter of the project's Python, fed from the editor too. */
import { activeEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { lazyComponent } from "@/ui";
import { editorService, registerMenuGroup, registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { selectionCode } from "./selection";
import { clearOutput, execute, executeFile, installConsole, toggleShowVariables, useShowVariables } from "./store";

const ID = "pythonConsole";

export function activate(): () => void {
  const disposers = [
    installConsole(),
    registerToolWindow({
      id: ID,
      title: "Python Console",
      icon: "toolwindow-python-console",
      anchor: "bottom",
      // Listed under the stripe's "…" until first opened: most projects are not Python ones.
      stripe: "onUse",
      order: 27,
      component: lazyComponent(() => import("./ConsoleView").then((m) => m.ConsoleView)),
    }),
    registerActions([
      {
        id: "python.console.show",
        title: "Python Console",
        category: "Tools",
        when: "projectOpen",
        run: () => toolWindowService().show(ID, true),
      },
      {
        id: "python.console.clear",
        title: "Clear Console",
        category: "Tools",
        icon: "trash",
        when: "projectOpen",
        run: () => clearOutput(),
      },
      {
        id: "python.console.showVariables",
        title: "Show Variables",
        category: "Tools",
        icon: "variable",
        when: "projectOpen",
        toggled: () => useShowVariables.getState(),
        run: () => toggleShowVariables(),
      },
      {
        id: "python.console.executeSelection",
        title: "Execute Selection in Python Console",
        category: "Tools",
        when: "editorLangId == python",
        keyWhen: "editorTextFocus",
        run: () => {
          const state = activeEditor()?.view.state;
          const code = state && selectionCode(state);
          if (!code?.trim()) return;
          toolWindowService().show(ID, false);
          execute(code);
        },
      },
      {
        id: "python.console.runFile",
        title: "Run File in Python Console",
        category: "Tools",
        when: "editorLangId == python",
        keyWhen: "editorTextFocus",
        run: async () => {
          const editor = activeEditor();
          if (!editor || editor.ctx.virtual || editor.ctx.language !== "python") return;
          const path = editor.ctx.path;
          if (!path) return;
          // The console reads the file from disk.
          await editorService().saveAll();
          toolWindowService().show(ID, false);
          executeFile(path);
        },
      },
    ]),
    registerMenuGroup({
      id: "pythonConsole.editor",
      menus: ["editor"],
      order: 45,
      items: () =>
        getContext().editorLangId === "python"
          ? [
              { kind: "action", action: "python.console.executeSelection" },
              { kind: "action", action: "python.console.runFile" },
            ]
          : [],
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
