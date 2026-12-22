/** Python Packages: the project interpreter's packages, with PyPI lookup, in a tool window. */
import { registerActions } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { registerEditorContribution } from "@/editor/api";
import { registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { missingImportFixes } from "./missingImport";

const ID = "pythonPackages";

export function activate(): () => void {
  const disposers = [
    registerToolWindow({
      id: ID,
      title: "Python Packages",
      icon: "toolwindow-python-packages",
      anchor: "bottom",
      // Listed under the stripe's "…" until first opened: most projects are not Python ones.
      stripe: "onUse",
      order: 28,
      component: lazyComponent(() => import("./PackagesView").then((m) => m.PackagesView)),
    }),
    registerEditorContribution({ id: "python.missingImports", extensions: missingImportFixes }),
    registerActions([
      {
        id: "python.packages.show",
        title: "Python Packages",
        category: "Tools",
        when: "projectOpen",
        run: () => toolWindowService().show(ID, true),
      },
    ]),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
