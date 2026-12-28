/** File › Export to HTML… (IDEA's Files or Selection to HTML): the active editor's file or selection, and Project view files and folders. */
import { activeEditor, focusedCellEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { registerMenuGroup, registerOverlay } from "@/workbench/contributions";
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
        run: () => useExportHtml.setState({ editor: activeEditor(), targets: null }),
      },
    ]),
    registerMenuGroup({
      // Project view: the files and folders selected there, with progress and cancellation.
      id: "file.exportToHtml.projectItems",
      menus: ["projectView"],
      items: (_menu, { paths, dirs }) =>
        paths.length
          ? [
              {
                label: "Export to HTML…",
                icon: "export",
                run: () =>
                  useExportHtml.setState({
                    editor: null,
                    targets: { paths: [...paths], dirs: paths.map((_, i) => dirs?.[i] ?? false) },
                  }),
              },
            ]
          : [],
    }),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
