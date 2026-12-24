/** File › Export to HTML… (IDEA's Files or Selection to HTML), for the active editor's file or selection. */
import { activeEditor, focusedCellEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { registerOverlay } from "@/workbench/contributions";
import { useExportHtml } from "./request";

export function activate(): () => void {
  const disposers = [
    registerOverlay({
      id: "file.exportToHtml",
      component: lazyComponent(() => import("./ExportHtmlDialog").then((m) => m.ExportHtmlDialogHost)),
    }),
    registerActions([
      {
        id: "file.exportToHtml",
        title: "Export to HTML…",
        category: "File",
        icon: "export",
        when: "textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus",
        keywords: ["html", "syntax colors", "print", "save"],
        // A notebook cell has no text tab of its own.
        enabled: () => !!activeEditor() && !focusedCellEditor(),
        run: () => useExportHtml.setState({ editor: activeEditor() }),
      },
    ]),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
