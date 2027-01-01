/** Python Packages: the project interpreter's packages, with PyPI lookup, in a tool window. */
import { registerActions } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { lazyEditorExtension, registerEditorContribution } from "@/editor/api";
import { projectFolder, useProject } from "@/platform/project";
import { isRequirementsFile } from "@/platform/pythonManifests";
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
    registerEditorContribution({
      id: "python.requirementsCompletion",
      extensions: lazyEditorExtension(
        (ctx) => {
          if (ctx.virtual || ctx.readOnly) return false;
          const state = useProject.getState();
          const root = projectFolder(state.project, ctx.path)?.root ?? state.project?.root ?? "";
          return isRequirementsFile(ctx.path, root);
        },
        () => import("./requirementsCompletion").then((m) => m.requirementsCompletionExtension),
      ),
    }),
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
